import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AI_DISCLAIMER,
  CompliancePolicy,
  FixedWindowRateLimiter,
  redactSensitive,
  summarizeSnapshot,
} from '../../../src/modules/compliance/index.ts';
import { AnnotationService } from '../../../src/modules/api/annotation-service.ts';
import { createInMemoryStore } from '../../../src/modules/storage/index.ts';
import { VerdictEngine } from '../../../src/modules/verdict/index.ts';
import { DomainError } from '../../../src/core/errors.ts';
import { createSeqId, fakeChecker, fixedClock, greenOfficial } from '../../helpers/fixtures.ts';

describe('redaction', () => {
  it('masks phone numbers', () => {
    assert.equal(redactSensitive('联系我 13800138000 谢谢'), '联系我 138****8000 谢谢');
  });

  it('masks emails', () => {
    assert.equal(redactSensitive('邮箱 a.b+c@example.com'), '邮箱 ***@***.***');
  });

  it('masks id cards and bank cards keeping last digits', () => {
    const masked = redactSensitive('身份证 110101199001011234 卡号 6222020200112233445');
    assert.ok(!masked.includes('110101199001011234'));
    assert.ok(!masked.includes('6222020200112233445'));
    assert.match(masked, /\*{4}1234/);
    assert.match(masked, /\*{4}3445/);
  });

  it('leaves normal text unchanged', () => {
    assert.equal(redactSensitive('课程售价 199 元'), '课程售价 199 元');
  });

  it('summarizes long snapshots', () => {
    const summary = summarizeSnapshot('a'.repeat(300), 100);
    assert.equal(summary.length, 101);
    assert.ok(summary.endsWith('…'));
  });
});

describe('FixedWindowRateLimiter', () => {
  it('allows up to limit then blocks until next window', () => {
    let now = 0;
    const limiter = new FixedWindowRateLimiter({ maxRequests: 2, windowMs: 1000, clock: () => now });

    assert.equal(limiter.tryAcquire('k'), true);
    assert.equal(limiter.tryAcquire('k'), true);
    assert.equal(limiter.tryAcquire('k'), false);

    now = 1000;
    assert.equal(limiter.tryAcquire('k'), true);
  });

  it('tracks keys independently and throws on assert', () => {
    const limiter = new FixedWindowRateLimiter({ maxRequests: 1, windowMs: 1000, clock: () => 0 });
    assert.equal(limiter.tryAcquire('a'), true);
    assert.equal(limiter.tryAcquire('b'), true);
    assert.throws(
      () => limiter.assertAcquire('a'),
      (err: unknown) => err instanceof DomainError && err.code === 'RATE_LIMITED',
    );
  });

  it('rejects invalid configuration', () => {
    assert.throws(() => new FixedWindowRateLimiter({ maxRequests: 0, windowMs: 1000 }), RangeError);
  });
});

describe('CompliancePolicy', () => {
  const policy = new CompliancePolicy({ rateLimit: false });

  it('blocks non-http protocols and malformed urls', () => {
    assert.throws(
      () => policy.assertPageUrl('chrome://extensions'),
      (err: unknown) => err instanceof DomainError && err.code === 'URL_PROTOCOL_BLOCKED',
    );
    assert.throws(
      () => policy.assertPageUrl('not-a-url'),
      (err: unknown) => err instanceof DomainError && err.code === 'URL_INVALID',
    );
    assert.doesNotThrow(() => policy.assertPageUrl('https://zhihu.com/question/1'));
  });

  it('rejects oversized page text', () => {
    const small = new CompliancePolicy({ maxTextChars: 10, rateLimit: false });
    assert.throws(
      () => small.assertTextSize('x'.repeat(11)),
      (err: unknown) => err instanceof DomainError && err.code === 'TEXT_TOO_LARGE',
    );
  });

  it('truncates clue text and redacts it', () => {
    const p = new CompliancePolicy({ maxClueChars: 12, rateLimit: false });
    assert.equal(p.sanitizeClue('联系电话13800138000').length, 12);
    assert.ok(!p.sanitizeClue('联系电话13800138000').includes('8000'));
  });
});

describe('compliance wired into annotation service', () => {
  function makeService(policy?: CompliancePolicy) {
    const id = createSeqId();
    const deps = { id, clock: fixedClock };
    const store = createInMemoryStore();
    const engine = new VerdictEngine({ deps }).register(fakeChecker(['link'], greenOfficial()));
    const service = new AnnotationService({ store, engine, policy, deps });
    return { service, store };
  }

  it('attaches AI disclaimer to every response', async () => {
    const { service } = makeService(new CompliancePolicy({ rateLimit: false }));
    const result = await service.annotate({
      url: 'https://zhihu.com/p/disclaimer',
      text: '官方文档：https://example.com/docs 。',
    });
    assert.equal(result.disclaimer, AI_DISCLAIMER);
    assert.match(result.disclaimer, /AI/);
  });

  it('redacts phone numbers inside stored clues', async () => {
    const { service, store } = makeService(new CompliancePolicy({ rateLimit: false }));
    const result = await service.annotate({
      url: 'https://zhihu.com/p/privacy',
      text: '官方文档：https://example.com/docs 。',
      comments: [{ content: '我电话 13800138000，这个链接已经失效了' }],
    });
    const linkItem = result.items.find((item) => item.entityType === 'link');
    assert.ok(linkItem);
    const clues = store.clues.listByClaim(linkItem.claimId);
    assert.equal(clues.length, 1);
    assert.ok(clues[0]?.rawText.includes('138****8000'));
    assert.ok(!clues[0]?.rawText.includes('13800138000'));
  });

  it('rejects blocked protocols before doing any work', async () => {
    const { service, store } = makeService(new CompliancePolicy({ rateLimit: false }));
    await assert.rejects(
      () => service.annotate({ url: 'file:///etc/passwd', text: '官方文档：https://example.com 。' }),
      (err: unknown) => err instanceof DomainError && err.code === 'URL_PROTOCOL_BLOCKED',
    );
    assert.equal(store.claims.count(), 0);
  });

  it('enforces per-page rate limits', async () => {
    const { service } = makeService(
      new CompliancePolicy({ rateLimit: { maxRequests: 2, windowMs: 60_000, clock: () => 0 } }),
    );
    const request = { url: 'https://zhihu.com/p/limited', text: '官方文档：https://example.com/docs 。' };

    await service.annotate(request);
    await service.annotate(request);
    await assert.rejects(
      () => service.annotate(request),
      (err: unknown) => err instanceof DomainError && err.code === 'RATE_LIMITED',
    );
  });

  it('redacts feedback text before storing', async () => {
    const { service, store } = makeService(new CompliancePolicy({ rateLimit: false }));
    const result = await service.annotate({
      url: 'https://zhihu.com/p/feedback',
      text: '官方文档：https://example.com/docs 。',
    });
    const item = result.items[0];
    assert.ok(item);
    const feedback = service.submitFeedback({
      verdictId: item.verdictId,
      correction: '我的邮箱 a@b.com，这条其实还有效',
    });
    assert.equal(feedback.correction, '我的邮箱 ***@***.***，这条其实还有效');
    assert.deepEqual(store.feedbacks.listPending().length, 1);
  });
});
