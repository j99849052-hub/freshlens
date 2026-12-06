import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SeasonalContentChecker } from '../../../src/modules/verdict/checkers/index.ts';
import { createClaim } from '../../../src/core/domain.ts';
import type { Claim } from '../../../src/core/types.ts';

const fixedNow = () => new Date('2026-12-01T00:00:00.000Z');
const deps = {
  id: (() => {
    let seq = 0;
    return () => String(++seq);
  })(),
  clock: fixedNow,
};

function claim(text: string): Claim {
  return createClaim(
    {
      pageId: 'page_1',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text,
      entityType: 'seasonal',
      assertion: text,
    },
    deps,
  );
}

describe('SeasonalContentChecker', () => {
  it('marks last-year seasonal content orange with date evidence', async () => {
    const checker = new SeasonalContentChecker({ now: fixedNow });
    const outcome = await checker.check(claim('各大商场的圣诞氛围已经直接拉满，整理了圣诞打卡全攻略。'), {
      publishedAt: '2025-12-20T00:00:00.000Z',
    });

    assert.equal(outcome.level, 'orange');
    assert.match(outcome.reason, /往年季节性内容/);
    assert.match(outcome.reason, /2025/);
    assert.equal(outcome.evidence?.sourceType, 'measurement');
  });

  it('prefers an explicit year inside the claim', async () => {
    const checker = new SeasonalContentChecker({ now: fixedNow });
    const outcome = await checker.check(claim('2024年冬春季每周五、周六都有灯光秀。'), {
      publishedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(outcome.level, 'orange');
    assert.match(outcome.reason, /2024/);
  });

  it('stays gray for current-season content', async () => {
    const checker = new SeasonalContentChecker({ now: fixedNow });
    const outcome = await checker.check(claim('今年的圣诞市集已经开放。'), {
      publishedAt: '2026-12-01T00:00:00.000Z',
    });
    assert.equal(outcome.level, 'gray');
  });

  it('stays gray when no date is available', async () => {
    const checker = new SeasonalContentChecker({ now: fixedNow });
    const outcome = await checker.check(claim('公园里樱花开了。'));
    assert.equal(outcome.level, 'gray');
  });
});
