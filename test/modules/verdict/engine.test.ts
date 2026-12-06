import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CheckerRouter, VerdictEngine } from '../../../src/modules/verdict/index.ts';
import type { CheckOutcome, Checker } from '../../../src/modules/verdict/index.ts';
import { createClaim, createClue } from '../../../src/core/domain.ts';
import type { Claim, EntityType } from '../../../src/core/types.ts';

const fixedClock = () => new Date('2026-12-01T00:00:00.000Z');
let seq = 0;
const seqId = () => String(++seq);
const deps = { id: seqId, clock: fixedClock };

function makeClaim(entityType: EntityType = 'link'): Claim {
  return createClaim(
    {
      pageId: 'page_1',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text: '示例事实点',
      entityType,
      assertion: '示例',
    },
    deps,
  );
}

function checkerFor(entityTypes: EntityType[], result: CheckOutcome | null | Error): Checker {
  return {
    name: 'fake',
    entityTypes,
    async check() {
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function redOutcome(overrides: Partial<CheckOutcome> = {}): CheckOutcome {
  return {
    level: 'red',
    confidence: 0.95,
    reason: '链接返回 404',
    evidence: { sourceType: 'measurement', sourceUrl: 'https://example.com', snapshot: 'HTTP 404' },
    ...overrides,
  };
}

describe('CheckerRouter', () => {
  it('routes by entity type and returns undefined when unregistered', () => {
    const router = new CheckerRouter();
    const linkChecker = checkerFor(['link'], redOutcome());
    router.register(linkChecker);
    assert.equal(router.resolve('link'), linkChecker);
    assert.equal(router.resolve('price'), undefined);
    assert.equal(router.size(), 1);
  });
});

describe('VerdictEngine', () => {
  it('produces red verdict with bound evidence', async () => {
    const engine = new VerdictEngine({ deps }).register(checkerFor(['link'], redOutcome()));
    const result = await engine.judge(makeClaim('link'));

    assert.equal(result.verdict.level, 'red');
    assert.equal(result.verdict.confidence, 0.95);
    assert.equal(result.evidences.length, 1);
    assert.deepEqual(result.verdict.evidenceIds, [result.evidences[0]?.id]);
    assert.equal(result.evidences[0]?.sourceType, 'measurement');
  });

  it('produces orange verdict for partial invalidation', async () => {
    const outcome = redOutcome({ level: 'orange', confidence: 0.8, reason: '部分字段失效' });
    const engine = new VerdictEngine({ deps }).register(checkerFor(['price'], outcome));
    const result = await engine.judge(makeClaim('price'));
    assert.equal(result.verdict.level, 'orange');
    assert.equal(result.evidences.length, 1);
  });

  it('keeps green verdict but does not require visibility', async () => {
    const outcome = redOutcome({
      level: 'green',
      confidence: 0.9,
      reason: '仍在售',
      evidence: { sourceType: 'official', snapshot: '官方页面仍显示在售' },
    });
    const engine = new VerdictEngine({ deps }).register(checkerFor(['price'], outcome));
    const result = await engine.judge(makeClaim('price'));
    assert.equal(result.verdict.level, 'green');
    assert.equal(result.evidences[0]?.sourceType, 'official');
  });

  it('downgrades to gray when confidence below threshold', async () => {
    const outcome = redOutcome({ confidence: 0.4 });
    const engine = new VerdictEngine({ deps, minConfidence: 0.6 }).register(
      checkerFor(['link'], outcome),
    );
    const result = await engine.judge(makeClaim('link'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /低于阈值/);
    assert.equal(result.evidences.length, 0);
  });

  it('downgrades to gray when only comment evidence backs a red verdict', async () => {
    const outcome = redOutcome({
      evidence: { sourceType: 'comment', snapshot: '评论区：链接失效了' },
    });
    const engine = new VerdictEngine({ deps }).register(checkerFor(['link'], outcome));
    const result = await engine.judge(makeClaim('link'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /缺少官方源或实测证据/);
  });

  it('accepts consensus green from two distinct search sources', async () => {
    const outcome: CheckOutcome = {
      level: 'green',
      confidence: 0.62,
      reason: '2 个独立来源与原文一致（非官方）',
      evidences: [
        { sourceType: 'search', sourceUrl: 'https://a.example.com/1', snapshot: '来源 A' },
        { sourceType: 'search', sourceUrl: 'https://b.example.com/2', snapshot: '来源 B' },
      ],
    };
    const engine = new VerdictEngine({ deps }).register(checkerFor(['price'], outcome));
    const result = await engine.judge(makeClaim('price'));
    assert.equal(result.verdict.level, 'green');
    assert.equal(result.evidences.length, 2);
  });

  it('rejects consensus green for one page with reordered parameters and different tracking', async () => {
    const outcome: CheckOutcome = {
      level: 'green',
      confidence: 0.8,
      reason: '两个检索结果一致',
      evidences: [
        { sourceType: 'search', sourceUrl: 'https://example.com/guide?id=42&lang=zh&utm_source=feed', snapshot: '甲' },
        { sourceType: 'search', sourceUrl: 'https://example.com/guide/?lang=zh&id=42&gclid=ad#hours', snapshot: '乙' },
      ],
    };
    const engine = new VerdictEngine({ deps }).register(checkerFor(['price'], outcome));
    const result = await engine.judge(makeClaim('price'));
    assert.equal(result.verdict.level, 'gray');
  });

  it('treats reposted pages with the same title as one source', async () => {
    const outcome: CheckOutcome = {
      level: 'green',
      confidence: 0.8,
      reason: '两个转载页一致',
      evidences: [
        {
          sourceType: 'search',
          sourceUrl: 'https://site-a.example.com/news/1',
          snapshot: '深圳湾公园开放时间调整为6:00-23:00｜园区公告',
        },
        {
          sourceType: 'search',
          sourceUrl: 'https://site-b.example.com/copy/2',
          snapshot: '深圳湾公园开放时间调整为6:00-23:00｜转载',
        },
      ],
    };
    const engine = new VerdictEngine({ deps }).register(checkerFor(['price'], outcome));
    const result = await engine.judge(makeClaim('price'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /单一检索线索|未形成多来源一致/);
  });

  it('downgrades green to a reviewable lead when only a single search source backs it', async () => {
    const outcome: CheckOutcome = {
      level: 'green',
      confidence: 0.62,
      reason: '单一来源',
      evidences: [
        { sourceType: 'search', sourceUrl: 'https://a.example.com/1', snapshot: '来源 A' },
      ],
    };
    const engine = new VerdictEngine({ deps }).register(checkerFor(['price'], outcome));
    const result = await engine.judge(makeClaim('price'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /单一检索线索/);
    assert.deepEqual(result.evidences.map(evidence => evidence.sourceUrl), ['https://a.example.com/1']);
  });

  it('returns gray when no checker registered', async () => {
    const engine = new VerdictEngine({ deps });
    const result = await engine.judge(makeClaim('version'));
    assert.equal(result.verdict.level, 'gray');
    assert.equal(result.evidences.length, 0);
  });

  it('returns gray when checker throws', async () => {
    const engine = new VerdictEngine({ deps }).register(
      checkerFor(['link'], new Error('network down')),
    );
    const result = await engine.judge(makeClaim('link'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /核验/);
  });

  it('returns gray for invalid confidence from checker', async () => {
    const engine = new VerdictEngine({ deps }).register(
      checkerFor(['link'], redOutcome({ confidence: Number.NaN })),
    );
    const result = await engine.judge(makeClaim('link'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /非法置信度/);
  });

  it('clues never change the color but escalate recheck priority', async () => {
    const green = redOutcome({
      level: 'green',
      confidence: 0.9,
      reason: '官方仍在售',
      evidence: { sourceType: 'official', snapshot: '官方在售' },
    });
    const engine = new VerdictEngine({ deps }).register(checkerFor(['price'], green));
    const claim = makeClaim('price');

    const clue = createClue(
      { claimId: claim.id, source: 'danmaku', rawText: '价格已经失效了', timestampSec: 42, weight: 0.9 },
      deps,
    );
    const result = await engine.judge(claim, [clue]);

    assert.equal(result.verdict.level, 'green', '线索不得改变颜色');
    assert.equal(result.needsRecheck, true);
    assert.equal(result.recheckPriority, 0.9);
  });

  it('ignores clues belonging to other claims', async () => {
    const engine = new VerdictEngine({ deps });
    const claim = makeClaim('price');
    const foreign = createClue(
      { claimId: 'other_claim', source: 'comment', rawText: '已失效', weight: 0.9 },
      deps,
    );
    const result = await engine.judge(claim, [foreign]);
    assert.equal(result.needsRecheck, false);
    assert.equal(result.recheckPriority, 0);
  });

  it('passes through checker gray outcome', async () => {
    const outcome: CheckOutcome = {
      level: 'gray',
      confidence: 0.3,
      reason: '官方源页面结构变化，无法解析',
    };
    const engine = new VerdictEngine({ deps }).register(checkerFor(['policy'], outcome));
    const result = await engine.judge(makeClaim('policy'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /无法解析/);
  });
});
