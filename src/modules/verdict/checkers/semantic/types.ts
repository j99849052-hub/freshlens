export interface SemanticSource {
  title: string;
  url?: string;
  snippet: string;
  /** 来源发布日期（ISO 字符串），供语义核验判断资料新旧 */
  publishedAt?: string;
}

export interface SemanticVerificationInput {
  claimText: string;
  assertion: string;
  currentDate: string;
  sources: SemanticSource[];
}

export type SemanticRelation = 'supports' | 'contradicts' | 'unrelated';

export interface SemanticVerdict {
  relation: SemanticRelation;
  confidence: number;
  reason: string;
}

/** 语义核验器：判断官方来源与原文是否一致；无法判断时返回 undefined */
export interface SemanticVerifier {
  verify(input: SemanticVerificationInput): Promise<SemanticVerdict | undefined>;
}

export interface SemanticVerifierOptions {
  maxSources?: number;
}
