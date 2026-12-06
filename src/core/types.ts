/**
 * 核心领域模型（全模块共享）
 * 对应开发计划第五节「核心数据模型」
 */

/** 五级标注语言：红/橙/绿/灰/无色 */
export type Level = 'red' | 'orange' | 'green' | 'gray' | 'none';

/** 可独立验证的时效敏感实体类型 */
export type EntityType =
  | 'price'
  | 'policy'
  | 'link'
  | 'version'
  | 'date'
  | 'product'
  | 'measurement'
  /** 开放时间 / 每周固定时段 */
  | 'schedule'
  /** 观赏点 / 场馆 / 地址 */
  | 'venue'
  /** 交通方式（地铁、公交、出口） */
  | 'transit'
  /** 停车场与停车规则 */
  | 'parking'
  /** 季节性活动（灯光秀、圣诞布置、花期等） */
  | 'seasonal'
  | 'other';

/** 站点平台 */
export type Platform = 'zhihu' | 'bilibili' | 'wechat' | 'generic';

/** 证据来源类型；评论/弹幕只能是线索，不能是判据 */
export type SourceType =
  | 'official'
  | 'measurement'
  | 'manual'
  | 'comment'
  | 'danmaku'
  /** 检索结果：只作为核对来源展示，不能单独作为判据 */
  | 'search';

/** 线索来源，仅知乎评论与 B 站弹幕 */
export type ClueSource = 'comment' | 'danmaku';

/** 判定级别元信息 */
export interface LevelMeta {
  label: string;
  /** 是否默认在页面上显示高亮 */
  defaultVisible: boolean;
  /** 是否强制要求携带证据 */
  requiresEvidence: boolean;
  /** 是否可用作「已变化」的判据（红/橙） */
  indicatesStale: boolean;
}

export const LEVEL_META: Readonly<Record<Level, LevelMeta>> = Object.freeze({
  red: {
    label: '已失效',
    defaultVisible: true,
    requiresEvidence: true,
    indicatesStale: true,
  },
  orange: {
    label: '部分失效',
    defaultVisible: true,
    requiresEvidence: true,
    indicatesStale: true,
  },
  green: {
    label: '仍有效',
    defaultVisible: false,
    requiresEvidence: true,
    indicatesStale: false,
  },
  gray: {
    label: '无法核验',
    defaultVisible: true,
    requiresEvidence: false,
    indicatesStale: false,
  },
  none: {
    label: '观点/经验',
    defaultVisible: false,
    requiresEvidence: false,
    indicatesStale: false,
  },
});

/** 句子锚点：用于在页面上精确定位时效单元 */
export interface ClaimAnchor {
  /** 段落序号（0 起） */
  paragraphIndex: number;
  /** 段内句子序号（0 起） */
  sentenceIndex: number;
  /** 文本指纹，用于 DOM 变化后回退定位 */
  fingerprint: string;
}

export interface Claim {
  id: string;
  pageId: string;
  anchor: ClaimAnchor;
  /** 句子原文 */
  text: string;
  entityType: EntityType;
  /** 断言内容，如「价格 199 元」 */
  assertion: string;
  createdAt: string;
}

export interface Evidence {
  id: string;
  verdictId: string | null;
  sourceType: SourceType;
  sourceUrl?: string;
  /** 证据快照（摘要，不转存原文全文） */
  snapshot: string;
  /** 原文与最新的差异说明 */
  diff?: string;
  capturedAt: string;
}

export interface Verdict {
  id: string;
  claimId: string;
  level: Level;
  /** 置信度 [0,1] */
  confidence: number;
  reason: string;
  verifiedAt: string;
  evidenceIds: string[];
}

export interface Clue {
  id: string;
  claimId: string;
  source: ClueSource;
  rawText: string;
  /** B 站弹幕时间戳（秒），评论为空 */
  timestampSec?: number;
  /** 线索权重 [0,1]，用于复查排队而非直接判定 */
  weight: number;
  createdAt: string;
}

export interface Feedback {
  id: string;
  verdictId: string;
  correction: string;
  note?: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
}

export interface PageRef {
  id: string;
  url: string;
  platform: Platform;
  pageType: string;
  lastCrawledAt?: string;
}
