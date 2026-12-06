import type { Clue } from '../../core/types.ts';
import { detectSignal } from './signal.ts';
import type { AggregateOptions, ClueAggregate } from './types.ts';

const STRONG_WEIGHT = 0.85;
const RECHECK_COMBINED_THRESHOLD = 0.8;

/**
 * 聚合同一 claim 下的线索，给出「是否触发复查」的排队信号。
 * 注意：recheck 只是排队优先级，不代表判定结论。
 */
export function aggregateClues(
  clues: readonly Clue[],
  options: AggregateOptions = {},
): ClueAggregate[] {
  const minWeight = options.minWeight ?? 0.4;
  const groups = new Map<string, Clue[]>();

  for (const clue of clues) {
    if (clue.weight < minWeight) continue;
    const list = groups.get(clue.claimId) ?? [];
    list.push(clue);
    groups.set(clue.claimId, list);
  }

  const result: ClueAggregate[] = [];
  for (const [claimId, list] of groups) {
    let remaining = 1;
    let strongCount = 0;
    let latestTimestampSec: number | undefined;

    for (const clue of list) {
      remaining *= 1 - clue.weight;
      if (clue.weight >= STRONG_WEIGHT) strongCount += 1;
      if (typeof clue.timestampSec === 'number') {
        latestTimestampSec =
          latestTimestampSec === undefined
            ? clue.timestampSec
            : Math.max(latestTimestampSec, clue.timestampSec);
      }
    }

    const combinedWeight = 1 - remaining;
    const shouldRecheck =
      strongCount >= 1 ||
      (list.length >= 2 && combinedWeight >= RECHECK_COMBINED_THRESHOLD);

    result.push({
      claimId,
      clueCount: list.length,
      strongCount,
      combinedWeight: Number(combinedWeight.toFixed(4)),
      latestTimestampSec,
      action: shouldRecheck ? 'recheck' : 'observe',
    });
  }

  return result.sort((a, b) => b.combinedWeight - a.combinedWeight);
}

/** 过滤掉非信号内容，返回可入库的线索文本 */
export function filterSignalTexts(texts: readonly string[]): string[] {
  return texts.filter((text) => detectSignal(text) !== null);
}
