import type { Clue } from '../../core/types.ts';

/** 原始知乎评论 */
export interface RawComment {
  content: string;
  likeCount?: number;
  createdAt?: string;
}

/** 原始 B 站弹幕（带时间戳） */
export interface RawDanmaku {
  content: string;
  /** 视频时间轴上的秒数 */
  timeSec: number;
}

export type SignalStrength = 'strong' | 'moderate' | 'weak';

export interface ClueSignal {
  strength: SignalStrength;
  weight: number;
  category: 'invalid' | 'updated' | 'correction';
}

export interface ClueAggregate {
  claimId: string;
  clueCount: number;
  strongCount: number;
  /** 概率型合并权重 1 - Π(1 - w) */
  combinedWeight: number;
  latestTimestampSec?: number;
  action: 'recheck' | 'observe';
}

export interface AggregateOptions {
  /** 低于该权重的线索不参与聚合 */
  minWeight?: number;
}
