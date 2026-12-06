import { createHash } from 'node:crypto';
import { createClaim, type FactoryDeps } from '../../core/domain.ts';
import type { Claim } from '../../core/types.ts';
import {
  detectEntities,
  isOpinion,
  normalizeText,
  splitParagraphs,
  splitSentences,
} from './rules.ts';
import type {
  ClaimEnhancer,
  ExtractInput,
  ExtractionResult,
  ExtractedUnit,
  SentenceInput,
} from './types.ts';

export interface ExtractionEngineOptions {
  deps?: FactoryDeps;
  /** 可选的 LLM 增强器；失败时降级为纯规则结果 */
  enhancer?: ClaimEnhancer;
  /** 短句过滤阈值（字符数） */
  minSentenceLength?: number;
}

/** 内容指纹：仅依赖文本内容，DOM 变化后仍可用于回退定位 */
export function fingerprintOf(text: string): string {
  return createHash('sha1').update(normalizeText(text)).digest('hex').slice(0, 16);
}

function unitKey(unit: Pick<ExtractedUnit, 'anchor' | 'entityType' | 'assertion'>): string {
  const kind = unit.entityType === 'measurement' ? unit.entityType + ':' + unit.assertion : unit.entityType;
  return `${unit.anchor.paragraphIndex}:${unit.anchor.sentenceIndex}:${kind}`;
}

export class ExtractionEngine {
  private readonly deps: FactoryDeps;
  private readonly enhancer?: ClaimEnhancer;
  private readonly minSentenceLength: number;

  constructor(options: ExtractionEngineOptions = {}) {
    this.deps = options.deps ?? {};
    this.enhancer = options.enhancer;
    this.minSentenceLength = options.minSentenceLength ?? 4;
  }

  async extract(input: ExtractInput): Promise<ExtractionResult> {
    const paragraphs = splitParagraphs(input.text);
    const sentences: SentenceInput[] = [];

    for (let p = 0; p < paragraphs.length; p += 1) {
      const paragraph = paragraphs[p] ?? '';
      const parts = splitSentences(paragraph);
      for (let s = 0; s < parts.length; s += 1) {
        sentences.push({ paragraphIndex: p, sentenceIndex: s, sentence: parts[s] ?? '' });
      }
    }

    const ruleUnits: ExtractedUnit[] = [];
    for (const item of sentences) {
      if (item.sentence.length < this.minSentenceLength) continue;
      const matches = detectEntities(item.sentence);
      // 一句多个关键信息（出口/时间/场次/价格）逐条成断言；指纹带类型区分，避免共用缓存
      const fingerprintBase = matches.length > 1
        ? (entityType: string, assertion: string) => fingerprintOf(`${item.sentence}|${entityType}:${assertion}`)
        : () => fingerprintOf(item.sentence);
      for (const match of matches) {
        ruleUnits.push({
          anchor: {
            paragraphIndex: item.paragraphIndex,
            sentenceIndex: item.sentenceIndex,
            fingerprint: fingerprintBase(match.entityType, match.assertion),
          },
          text: item.sentence,
          entityType: match.entityType,
          assertion: match.assertion,
          kind: 'verifiable',
        });
      }
      if (matches.length === 0 && isOpinion(item.sentence)) {
        ruleUnits.push({
          anchor: {
            paragraphIndex: item.paragraphIndex,
            sentenceIndex: item.sentenceIndex,
            fingerprint: fingerprintOf(item.sentence),
          },
          text: item.sentence,
          entityType: 'other',
          assertion: item.sentence,
          kind: 'opinion',
        });
      }
    }

    const enhanced = await this.safeEnhance(sentences);
    const units = this.mergeUnits(ruleUnits, enhanced);

    const claims: Claim[] = units
      .filter((unit) => unit.kind === 'verifiable')
      .map((unit) =>
        createClaim(
          {
            pageId: input.pageId,
            anchor: unit.anchor,
            text: unit.text,
            entityType: unit.entityType,
            assertion: unit.assertion,
          },
          this.deps,
        ),
      );

    return {
      units,
      claims,
      stats: {
        paragraphs: paragraphs.length,
        sentences: sentences.length,
        verifiable: units.filter((u) => u.kind === 'verifiable').length,
        opinion: units.filter((u) => u.kind === 'opinion').length,
      },
    };
  }

  private async safeEnhance(sentences: SentenceInput[]): Promise<ExtractedUnit[]> {
    if (!this.enhancer) return [];
    try {
      return await this.enhancer.enhance(sentences);
    } catch {
      // LLM 不可用时不影响规则引擎产出
      return [];
    }
  }

  /** 规则结果优先；LLM 只补充规则未覆盖的句子 */
  private mergeUnits(
    ruleUnits: ExtractedUnit[],
    enhanced: ExtractedUnit[],
  ): ExtractedUnit[] {
    const merged = new Map<string, ExtractedUnit>();
    for (const unit of ruleUnits) merged.set(unitKey(unit), unit);
    for (const unit of enhanced) {
      const key = unitKey(unit);
      if (!merged.has(key)) merged.set(key, unit);
    }
    return [...merged.values()].sort(
      (a, b) =>
        a.anchor.paragraphIndex - b.anchor.paragraphIndex ||
        a.anchor.sentenceIndex - b.anchor.sentenceIndex,
    );
  }
}
