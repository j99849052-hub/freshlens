import type { Claim, Clue, EntityType, Level, SourceType, Verdict, Evidence } from '../../core/types.ts';

/** 证据草稿（尚未落库，由判定引擎创建正式证据） */
export interface EvidenceDraft {
  sourceType: SourceType;
  sourceUrl?: string;
  snapshot: string;
  diff?: string;
}

/** 页面上下文：帮助核验器构造检索词、判断发布时间 */
export interface ClaimContext {
  pageUrl?: string;
  pageTitle?: string;
  sectionHeading?: string;
  /** 事实点所在段落的完整文本，用于补全被切句丢掉的上下文 */
  paragraphText?: string;
  /** 本句之前且属于同一小节的文字。 */
  precedingText?: string;
  /** 同一小节下一段的简短正文，用于辨认图注里的来源。 */
  followingText?: string;
  citedSources?: readonly string[];
  /** 同句有不同事实时，仅核验当前事实所在的分句。 */
  focusedText?: string;
  /** 页面发布时间（ISO 字符串） */
  publishedAt?: string;
}

/** 核验过程的附加信息（不落库，用于前端解释“为什么没有来源”） */
export interface CheckMeta {
  /** 本次使用的检索词 */
  query?: string;
  /** 更适合用户手动搜索的检索词（不含 site: 限定） */
  webQuery?: string;
  /** 因不相关被过滤的来源 */
  filtered?: EvidenceDraft[];
  /** 检索暂受限，结果只适合短期缓存 */
  searchUnavailable?: boolean;
  /** 相关候选的正文未能读取，灰色结果仅短期缓存。 */
  sourceUnavailable?: boolean;
  /** 至少一个检索请求正常返回，或已读取可用于核对的原文。 */
  searchCompleted?: boolean;
  /** 已查询发布目录，暂无证据时应较快重试。 */
  archiveChecked?: boolean;
  /** 句子含个人信息，已跳过联网检索 */
  privacySkipped?: boolean;
}

/** 单个核验器的输出；null 表示核验器无法对该 claim 下结论 */
export interface CheckOutcome {
  level: Extract<Level, 'red' | 'orange' | 'green' | 'gray'>;
  confidence: number;
  reason: string;
  /** 单条证据（兼容字段） */
  evidence?: EvidenceDraft;
  /** 多条证据（官方来源 + 检索来源） */
  evidences?: EvidenceDraft[];
  meta?: CheckMeta;
}

export interface Checker {
  readonly name: string;
  /** 该核验器负责的实体类型 */
  readonly entityTypes: readonly EntityType[];
  check(claim: Claim, context?: ClaimContext): Promise<CheckOutcome | null>;
}

export interface VerdictResult {
  verdict: Verdict;
  evidences: Evidence[];
  /** 线索是否触发复查队列（与颜色无关） */
  needsRecheck: boolean;
  /** 复查优先级 [0,1] */
  recheckPriority: number;
  /** 核验过程的附加信息 */
  meta?: CheckMeta;
}

export interface VerdictEngineOptions {
  minConfidence?: number;
}
