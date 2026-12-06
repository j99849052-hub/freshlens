import type { Claim, EntityType } from '../../../core/types.ts';
import type { Checker, CheckOutcome, ClaimContext } from '../types.ts';

export interface SeasonalContentOptions {
  now?: () => Date;
}

function yearsOf(text: string | undefined): number[] {
  if (!text) return [];
  return [...text.matchAll(/20\d{2}/g)].map((match) => Number(match[0]));
}

/**
 * 季节性内容核验器（灯光秀、圣诞布置、花期、庙会等）：
 * 往年内容里的场景与布置通常每年都会变化，判橙而不是直接判红——
 * 原文的门票、交通等信息仍然可能成立。
 */
export class SeasonalContentChecker implements Checker {
  readonly name = 'seasonal-content';
  readonly entityTypes: readonly EntityType[] = ['seasonal'];
  private readonly now: () => Date;

  constructor(options: SeasonalContentOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async check(claim: Claim, context?: ClaimContext): Promise<CheckOutcome> {
    const now = this.now();
    const currentYear = now.getFullYear();
    const today = now.toISOString().slice(0, 10);
    const claimYears = yearsOf(context?.focusedText ?? claim.text);
    const publishedYear = yearsOf(context?.publishedAt)[0];
    const year = claimYears[0] ?? publishedYear;

    if (year !== undefined && year < currentYear) {
      return {
        level: 'orange',
        confidence: 0.7,
        reason: `往年季节性内容（${year} 年），场景、布置与活动时间可能已变化；建议查看今年最新发布`,
        evidence: {
          sourceType: 'measurement',
          snapshot: `内容时间 ${year} 年；系统当前日期 ${today}；季节性场景每年会更新，门票/交通等信息可能仍然有效`,
        },
      };
    }

    return {
      level: 'gray',
      confidence: 0.35,
      reason: '季节性内容，建议以活动官方当期发布为准',
    };
  }
}
