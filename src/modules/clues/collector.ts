import { createClue, type FactoryDeps } from '../../core/domain.ts';
import type { Clue } from '../../core/types.ts';
import { detectSignal, normalizeClueText } from './signal.ts';
import type { RawComment, RawDanmaku } from './types.ts';

/**
 * 评论 / 弹幕线索采集器。
 * 只产出 Clue，绝不产出 Verdict —— 线索不能直接改变标注颜色。
 */
export class ClueCollector {
  private readonly deps: FactoryDeps;

  constructor(deps: FactoryDeps = {}) {
    this.deps = deps;
  }

  collectFromComments(claimId: string, comments: readonly RawComment[]): Clue[] {
    const seen = new Set<string>();
    const clues: Clue[] = [];
    for (const comment of comments) {
      const signal = detectSignal(comment.content);
      if (!signal) continue;
      const key = `comment:${normalizeClueText(comment.content)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      clues.push(
        createClue(
          {
            claimId,
            source: 'comment',
            rawText: comment.content,
            weight: signal.weight,
          },
          this.deps,
        ),
      );
    }
    return clues;
  }

  collectFromDanmaku(claimId: string, danmakus: readonly RawDanmaku[]): Clue[] {
    const seen = new Set<string>();
    const clues: Clue[] = [];
    for (const danmaku of [...danmakus].sort((a, b) => a.timeSec - b.timeSec)) {
      const signal = detectSignal(danmaku.content);
      if (!signal) continue;
      const key = `danmaku:${normalizeClueText(danmaku.content)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      clues.push(
        createClue(
          {
            claimId,
            source: 'danmaku',
            rawText: danmaku.content,
            timestampSec: danmaku.timeSec,
            weight: signal.weight,
          },
          this.deps,
        ),
      );
    }
    return clues;
  }

  collect(
    claimId: string,
    input: { comments?: readonly RawComment[]; danmakus?: readonly RawDanmaku[] },
  ): Clue[] {
    return [
      ...this.collectFromComments(claimId, input.comments ?? []),
      ...this.collectFromDanmaku(claimId, input.danmakus ?? []),
    ];
  }
}
