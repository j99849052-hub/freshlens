import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LinkProbeChecker, createFetchProber, extractUrl } from '../../../src/modules/verdict/checkers/index.ts';
import type { Claim } from '../../../src/core/types.ts';

function makeLinkClaim(url: string): Claim {
  return {
    id: 'claim_link',
    pageId: 'page_1',
    anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
    text: `官方文档：${url} 。`,
    entityType: 'link',
    assertion: url,
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

describe('extractUrl', () => {
  it('extracts first http(s) url', () => {
    assert.equal(extractUrl('见 https://example.com/a?b=1 。'), 'https://example.com/a?b=1');
    assert.equal(extractUrl('没有链接'), undefined);
  });
});

describe('LinkProbeChecker', () => {
  it('marks 2xx links green with measurement evidence', async () => {
    const checker = new LinkProbeChecker({ probe: async () => 200 });
    const outcome = await checker.check(makeLinkClaim('https://example.com/ok'));
    assert.equal(outcome?.level, 'green');
    assert.equal(outcome?.evidence?.sourceType, 'measurement');
    assert.equal(outcome?.evidence?.snapshot, 'HTTP 200');
  });

  it('marks 404 links red', async () => {
    const checker = new LinkProbeChecker({ probe: async () => 404 });
    const outcome = await checker.check(makeLinkClaim('https://example.com/gone'));
    assert.equal(outcome?.level, 'red');
    assert.equal(outcome?.confidence, 0.95);
  });

  it('marks 5xx links gray', async () => {
    const checker = new LinkProbeChecker({ probe: async () => 503 });
    const outcome = await checker.check(makeLinkClaim('https://example.com/err'));
    assert.equal(outcome?.level, 'gray');
  });

  it('explains 403 as blocked automation instead of invalid', async () => {
    const checker = new LinkProbeChecker({ probe: async () => 403 });
    const outcome = await checker.check(makeLinkClaim('https://cet-bm.neea.edu.cn/'));
    assert.equal(outcome?.level, 'gray');
    assert.match(outcome?.reason ?? '', /拒绝自动访问/);
    assert.match(outcome?.reason ?? '', /未必失效/);
    assert.equal(outcome?.evidence?.snapshot, 'HTTP 403（拒绝自动访问）');
  });

  it('uses GET with browser headers instead of HEAD first', async () => {
    let method = '';
    let userAgent = '';
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      method = String(init?.method ?? '');
      userAgent = String((init?.headers as Record<string, string> | undefined)?.['user-agent'] ?? '');
      return { status: 200 };
    }) as unknown as typeof fetch;

    const probe = createFetchProber(fakeFetch);
    assert.equal(await probe('https://example.com/'), 200);
    assert.equal(method, 'GET');
    assert.match(userAgent, /Chrome/);
  });

  it('degrades to gray when probe throws', async () => {
    const checker = new LinkProbeChecker({
      probe: async () => {
        throw new Error('ECONNRESET');
      },
    });
    const outcome = await checker.check(makeLinkClaim('https://example.com/down'));
    assert.equal(outcome?.level, 'gray');
    assert.match(outcome?.reason ?? '', /探测失败/);
  });

  it('returns gray when no url present', async () => {
    const checker = new LinkProbeChecker({ probe: async () => 200 });
    const claim = { ...makeLinkClaim('https://x.com'), assertion: '没有链接', text: '没有链接' };
    const outcome = await checker.check(claim);
    assert.equal(outcome?.level, 'gray');
  });

  it('is accepted by verdict engine for link claims', async () => {
    // 确保证据合规：red 判定只依赖实测证据
    const { VerdictEngine } = await import('../../../src/modules/verdict/index.ts');
    const engine = new VerdictEngine().register(new LinkProbeChecker({ probe: async () => 410 }));
    const result = await engine.judge(makeLinkClaim('https://example.com/410'));
    assert.equal(result.verdict.level, 'red');
  });
});
