import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ClueCollector,
  aggregateClues,
  detectSignal,
} from '../../../src/modules/clues/index.ts';
import { createClue } from '../../../src/core/domain.ts';

const fixedClock = () => new Date('2026-12-01T00:00:00.000Z');
let seq = 0;
const seqId = () => String(++seq);
const deps = { id: seqId, clock: fixedClock };

describe('detectSignal', () => {
  it('detects strong invalidation signal', () => {
    const s = detectSignal('这个链接已经失效了');
    assert.equal(s?.strength, 'strong');
    assert.equal(s?.category, 'invalid');
    assert.equal(s?.weight, 0.9);
  });

  it('detects moderate update signal', () => {
    const s = detectSignal('价格已经调整为 299 元');
    assert.equal(s?.strength, 'moderate');
    assert.equal(s?.category, 'updated');
  });

  it('detects weak correction signal', () => {
    const s = detectSignal('这里的数据有误');
    assert.equal(s?.strength, 'weak');
    assert.equal(s?.category, 'correction');
  });

  it('drops noise and empty text', () => {
    assert.equal(detectSignal('哈哈哈哈哈'), null);
    assert.equal(detectSignal('前排'), null);
    assert.equal(detectSignal('   '), null);
  });

  it('drops text without any signal', () => {
    assert.equal(detectSignal('这个视频讲得真详细'), null);
  });
});

describe('ClueCollector', () => {
  const collector = new ClueCollector(deps);

  it('collects only signal comments', () => {
    const clues = collector.collectFromComments('claim_1', [
      { content: '价格已经调整为 299 元' },
      { content: '哈哈哈哈哈' },
      { content: '链接已经失效了' },
    ]);
    assert.equal(clues.length, 2);
    assert.ok(clues.every((c) => c.source === 'comment'));
    assert.ok(clues.every((c) => c.timestampSec === undefined));
  });

  it('deduplicates identical comments', () => {
    const clues = collector.collectFromComments('claim_1', [
      { content: '链接已经失效了' },
      { content: '链接已经失效了 ' },
    ]);
    assert.equal(clues.length, 1);
  });

  it('keeps danmaku timestamps and sorts by time', () => {
    const clues = collector.collectFromDanmaku('claim_1', [
      { content: '这里价格变了', timeSec: 120 },
      { content: '链接失效了', timeSec: 30 },
      { content: '哈哈', timeSec: 60 },
    ]);
    assert.equal(clues.length, 2);
    assert.deepEqual(
      clues.map((c) => c.timestampSec),
      [30, 120],
    );
    assert.ok(clues.every((c) => c.source === 'danmaku'));
  });

  it('never produces verdict-like fields', () => {
    const clues = collector.collect('claim_1', {
      comments: [{ content: '已失效' }],
      danmakus: [{ content: '更新了', timeSec: 5 }],
    });
    for (const clue of clues) {
      assert.equal(Object.hasOwn(clue, 'level'), false);
      assert.equal(Object.hasOwn(clue, 'confidence'), false);
    }
  });
});

describe('aggregateClues', () => {
  function clue(claimId: string, weight: number, timestampSec?: number) {
    return createClue(
      timestampSec === undefined
        ? { claimId, source: 'comment', rawText: '已失效', weight }
        : { claimId, source: 'danmaku', rawText: '已失效', weight, timestampSec },
      deps,
    );
  }

  it('marks single strong clue as recheck', () => {
    const [agg] = aggregateClues([clue('c1', 0.9)]);
    assert.equal(agg?.action, 'recheck');
    assert.equal(agg?.strongCount, 1);
  });

  it('keeps a single weak clue at observe', () => {
    const [agg] = aggregateClues([clue('c1', 0.5)]);
    assert.equal(agg?.action, 'observe');
  });

  it('escalates multiple moderate clues to recheck', () => {
    const [agg] = aggregateClues([clue('c1', 0.7), clue('c1', 0.7)]);
    assert.equal(agg?.action, 'recheck');
    assert.equal(agg?.combinedWeight, 0.91);
    assert.equal(agg?.clueCount, 2);
  });

  it('filters clues below minWeight', () => {
    const aggs = aggregateClues([clue('c1', 0.2)]);
    assert.equal(aggs.length, 0);
  });

  it('reports latest danmaku timestamp', () => {
    const [agg] = aggregateClues([
      clue('c1', 0.9, 10),
      clue('c1', 0.9, 300),
    ]);
    assert.equal(agg?.latestTimestampSec, 300);
  });

  it('groups by claim and sorts by weight', () => {
    const aggs = aggregateClues([clue('c1', 0.5), clue('c2', 0.9), clue('c2', 0.9)]);
    assert.equal(aggs.length, 2);
    assert.equal(aggs[0]?.claimId, 'c2');
  });
});
