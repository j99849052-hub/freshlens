import type { ClaimAnchor, EntityType, Level, Platform, SourceType } from '../../core/types.ts';
import type { RawComment, RawDanmaku } from '../clues/index.ts';

export interface AnnotateRequest {
  url: string;
  platform?: Platform;
  pageType?: string;
  /** 页面标题，用于识别主题并限定官方检索域名 */
  title?: string;
  /** 页面发布时间（ISO 字符串），用于判断旧帖时效 */
  publishedAt?: string;
  text: string;
  /** 用户主动划选的文字，可补查自动提取跳过的内容。 */
  selection?: boolean;
  /** 正文段落索引对应的小节标题，例如商品型号。 */
  paragraphHeadings?: Record<number, string>;
  /** 正文段落显式标注的来源链接。 */
  paragraphSources?: Record<number, string[]>;
  /** 同一小节、上一批的末段，仅用于补足批首报价的上下文。 */
  previousParagraphInSection?: string;
  /** 页面评论（知乎等） */
  comments?: RawComment[];
  /** 页面弹幕（B 站） */
  danmakus?: RawDanmaku[];
}

export interface EvidenceSummary {
  id: string;
  sourceType: SourceType;
  sourceUrl?: string;
  snapshot: string;
  diff?: string;
  capturedAt: string;
}

/** 被相关性过滤挡掉的来源，前端默认折叠 */
export interface SourcePreview {
  sourceType: SourceType;
  sourceUrl?: string;
  snapshot: string;
}

export type GrayReason = 'search-limited' | 'source-unavailable' | 'no-match' | 'needs-evidence' | 'privacy' | 'unresolved';

export interface AnnotationItem {
  claimId: string;
  verdictId: string;
  anchor: ClaimAnchor;
  /** 句子原文，供客户端定位高亮 */
  text: string;
  entityType: EntityType;
  assertion?: string;
  level: Level;
  confidence: number;
  reason: string;
  grayReason?: GrayReason;
  /** 是否默认展示高亮（绿色/无色默认不展示） */
  visible: boolean;
  evidence: EvidenceSummary[];
  needsRecheck: boolean;
  /** 若该事实点有弹幕线索，给出最晚时间戳，用于片段级时间轴 */
  latestTimestampSec?: number;
  /** 本次核验使用的检索词，方便用户复现 */
  searchQuery?: string;
  /** 更适合手动搜索的检索词（无 site: 限定） */
  manualQuery?: string;
  /** 因与主题不相关被折叠的来源 */
  filteredSources?: SourcePreview[];
  filteredSourceCount?: number;
}

export interface AnnotateResponse {
  pageId: string;
  items: AnnotationItem[];
  /** 防误导：标注必须附带来源说明 */
  disclaimer: string;
  stats: {
    claims: number;
    red: number;
    orange: number;
    green: number;
    gray: number;
    grayReasons: Record<GrayReason, number>;
    cached: number;
  };
}

export interface FeedbackRequest {
  verdictId: string;
  correction: string;
  note?: string;
}

export interface ClueIngestRequest {
  claimId: string;
  comments?: RawComment[];
  danmakus?: RawDanmaku[];
}

export interface ClueIngestResponse {
  claimId: string;
  added: number;
  aggregates: Array<{
    claimId: string;
    clueCount: number;
    strongCount: number;
    combinedWeight: number;
    latestTimestampSec?: number;
    action: 'recheck' | 'observe';
  }>;
}

export interface PreAnnotateRequest {
  pages: AnnotateRequest[];
}
