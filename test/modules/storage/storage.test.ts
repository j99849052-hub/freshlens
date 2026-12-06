import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AnnotationCache,
  createInMemoryStore,
  findSimilar,
  jaccardSimilarity,
} from '../../../src/modules/storage/index.ts';
import { createClaim, createClue, createEvidence, createFeedback, createVerdict } from '../../../src/core/domain.ts';

const fixedClock = () => new Date('2026-12-01T00:00:00.000Z');
let seq = 0;
const seqId = () => String(++seq);
const deps = { id: seqId, clock: fixedClock };

describe('memory repositories', () => {
  it('stores pages by id and url', () => {
    const store = createInMemoryStore();
    const page = store.pages.save({
      id: 'page_1',
      url: 'https://zhihu.com/q/1',
      platform: 'zhihu',
      pageType: 'article',
    });
    assert.equal(store.pages.findById('page_1')?.url, page.url);
    assert.equal(store.pages.findByUrl('https://zhihu.com/q/1')?.id, 'page_1');
    assert.equal(store.pages.findByUrl('https://none'), undefined);
  });

  it('lists claims by page in anchor order and finds by fingerprint', () => {
    const store = createInMemoryStore();
    const base = { pageId: 'page_1', text: 'x', entityType: 'price' as const, assertion: 'x' };
    const c2 = createClaim(
      { ...base, anchor: { paragraphIndex: 1, sentenceIndex: 0, fingerprint: 'fp2' } },
      deps,
    );
    const c1 = createClaim(
      { ...base, anchor: { paragraphIndex: 0, sentenceIndex: 2, fingerprint: 'fp1' } },
      deps,
    );
    store.claims.saveMany([c2, c1]);

    assert.deepEqual(
      store.claims.listByPage('page_1').map((c) => c.anchor.fingerprint),
      ['fp1', 'fp2'],
    );
    assert.equal(store.claims.findByPageAndFingerprint('page_1', 'fp2')?.id, c2.id);
    assert.equal(store.claims.count(), 2);
  });

  it('returns copies so callers cannot mutate stored data', () => {
    const store = createInMemoryStore();
    const claim = createClaim(
      {
        pageId: 'p',
        anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
        text: 'x',
        entityType: 'price',
        assertion: 'x',
      },
      deps,
    );
    store.claims.save(claim);
    const loaded = store.claims.findById(claim.id);
    if (loaded) loaded.text = 'hacked';
    assert.equal(store.claims.findById(claim.id)?.text, 'x');
  });

  it('links evidences to verdict and finds latest by claim', () => {
    const store = createInMemoryStore();
    const claim = createClaim(
      {
        pageId: 'p',
        anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
        text: 'x',
        entityType: 'link',
        assertion: 'x',
      },
      deps,
    );
    const evidence = createEvidence({ sourceType: 'measurement', snapshot: 'HTTP 404' }, deps);
    const verdict = createVerdict(
      {
        claimId: claim.id,
        level: 'red',
        confidence: 0.9,
        reason: '链接失效',
        evidenceIds: [evidence.id],
      },
      deps,
    );

    const saved = store.verdicts.save(verdict, [evidence]);
    assert.deepEqual(saved.evidenceIds, [evidence.id]);
    assert.equal(saved.evidenceIds.length, 1);

    const evidences = store.verdicts.listEvidenceByVerdict(saved.id);
    assert.equal(evidences.length, 1);
    assert.equal(evidences[0]?.verdictId, saved.id);

    const older = createVerdict(
      {
        claimId: claim.id,
        level: 'gray',
        confidence: 0.2,
        reason: '证据不足',
      },
      { ...deps, clock: () => new Date('2026-11-01T00:00:00.000Z') },
    );
    store.verdicts.save(older);

    assert.equal(store.verdicts.findLatestByClaim(claim.id)?.id, saved.id);
    assert.equal(store.verdicts.listByClaim(claim.id).length, 2);
  });

  it('stores clues per claim and counts them', () => {
    const store = createInMemoryStore();
    const clues = [
      createClue({ claimId: 'c1', source: 'comment', rawText: '已失效' }, deps),
      createClue({ claimId: 'c2', source: 'danmaku', rawText: '价格变了', timestampSec: 8 }, deps),
    ];
    store.clues.saveMany(clues);
    assert.equal(store.clues.count(), 2);
    assert.equal(store.clues.listByClaim('c2')[0]?.timestampSec, 8);
  });

  it('lists pending feedback', () => {
    const store = createInMemoryStore();
    store.feedbacks.save(createFeedback({ verdictId: 'v1', correction: '价格应为 299' }, deps));
    store.feedbacks.save(createFeedback({ verdictId: 'v2', correction: '链接未失效' }, deps));
    assert.equal(store.feedbacks.listPending().length, 2);
    assert.equal(store.feedbacks.listByVerdict('v1').length, 1);
  });
});

describe('AnnotationCache', () => {
  it('hits before ttl and expires after', () => {
    let now = 1000;
    const cache = new AnnotationCache<string>(100, () => now);
    cache.set('k', 'v');
    assert.equal(cache.get('k'), 'v');
    now += 99;
    assert.equal(cache.get('k'), 'v');
    now += 2;
    assert.equal(cache.get('k'), undefined);
    assert.equal(cache.size(), 0);
  });

  it('builds stable keys and invalidates by page', () => {
    const cache = new AnnotationCache<number>();
    const k1 = cache.keyFor('page_1', 'fp1');
    const k2 = cache.keyFor('page_1', 'fp2');
    const k3 = cache.keyFor('page_2', 'fp1');
    cache.set(k1, 1);
    cache.set(k2, 2);
    cache.set(k3, 3);
    assert.equal(cache.invalidatePage('page_1'), 2);
    assert.equal(cache.get(k1), undefined);
    assert.equal(cache.get(k3), 3);
  });

  it('rejects non-positive ttl', () => {
    assert.throws(() => new AnnotationCache(0), RangeError);
  });
});

describe('similarity', () => {
  it('returns 1 for identical text', () => {
    assert.equal(jaccardSimilarity('价格 199 元', '价格 199 元'), 1);
  });

  it('scores reworded fact points higher than unrelated text', () => {
    const close = jaccardSimilarity('本课程售价 199 元', '该课程价格为 199 元');
    const far = jaccardSimilarity('本课程售价 199 元', '今天天气晴朗适合出门');
    assert.ok(close > far, `close=${close} far=${far}`);
    assert.ok(close > 0.2);
  });

  it('finds similar candidates above threshold sorted desc', () => {
    const candidates = [
      { id: 'a', text: '本课程售价 199 元' },
      { id: 'b', text: '今天天气晴朗' },
      { id: 'c', text: '本课程售价 199 元，有效期一年' },
    ];
    const result = findSimilar('本课程售价 199 元', candidates, 0.5);
    assert.equal(result[0]?.item.id, 'a');
    assert.ok(result.every((r) => r.score >= 0.5));
    assert.ok(result.every((r, i) => i === 0 || result[i - 1]!.score >= r.score));
  });

  it('handles empty strings', () => {
    assert.equal(jaccardSimilarity('', ''), 1);
    assert.equal(jaccardSimilarity('abc', ''), 0);
  });
});
