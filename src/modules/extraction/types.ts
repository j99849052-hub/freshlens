import type { Claim, ClaimAnchor, EntityType, Platform } from '../../core/types.ts';

/** 抽取出的候选单元（判定前的中间形态） */
export interface ExtractedUnit {
  anchor: ClaimAnchor;
  text: string;
  entityType: EntityType;
  assertion: string;
  /** verifiable 进入判定流程；opinion 标为无色、不判定 */
  kind: 'verifiable' | 'opinion';
}

export interface ExtractInput {
  pageId: string;
  text: string;
  platform?: Platform;
}

export interface ExtractionResult {
  units: ExtractedUnit[];
  /** 仅可验证事实点转成的 claim */
  claims: Claim[];
  stats: {
    paragraphs: number;
    sentences: number;
    verifiable: number;
    opinion: number;
  };
}

/** 句子输入（供 LLM 增强器使用） */
export interface SentenceInput {
  paragraphIndex: number;
  sentenceIndex: number;
  sentence: string;
}

/**
 * LLM 增强器接口：规则引擎做兜底，大模型负责补充语义抽取。
 * 生产环境接入真实 LLM；测试使用 fake 实现。
 */
export interface ClaimEnhancer {
  enhance(sentences: readonly SentenceInput[]): Promise<ExtractedUnit[]>;
}
