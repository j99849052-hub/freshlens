import { DomainError, invariant } from './errors.ts';
import { prefixedId, systemClock, uuidFactory, type Clock, type IdFactory } from './id.ts';
import {
  LEVEL_META,
  type Claim,
  type ClaimAnchor,
  type Clue,
  type EntityType,
  type Evidence,
  type Feedback,
  type Level,
  type SourceType,
  type Verdict,
} from './types.ts';

export interface FactoryDeps {
  id?: IdFactory;
  clock?: Clock;
}

const LEVELS: ReadonlySet<string> = new Set(Object.keys(LEVEL_META));
const ENTITY_TYPES: ReadonlySet<string> = new Set<EntityType>([
  'price',
  'policy',
  'link',
  'version',
  'date',
  'product',
  'measurement',
  'schedule',
  'venue',
  'transit',
  'parking',
  'seasonal',
  'other',
]);
const SOURCE_TYPES: ReadonlySet<string> = new Set<SourceType>([
  'official',
  'measurement',
  'manual',
  'comment',
  'danmaku',
  'search',
]);

/** 可作为「已变化」判据的来源：仅官方源与实测 */
const VERIFIABLE_SOURCES: ReadonlySet<SourceType> = new Set(['official', 'measurement', 'manual']);

export interface CreateClaimInput {
  pageId: string;
  anchor: ClaimAnchor;
  text: string;
  entityType: EntityType;
  assertion: string;
}

export function createClaim(input: CreateClaimInput, deps: FactoryDeps = {}): Claim {
  const idFactory = deps.id ?? uuidFactory;
  const clock = deps.clock ?? systemClock;

  invariant(input.pageId.trim().length > 0, 'PAGE_ID_REQUIRED', 'claim 必须归属某个 page');
  invariant(input.text.trim().length > 0, 'CLAIM_TEXT_REQUIRED', 'claim 文本不能为空');
  invariant(
    ENTITY_TYPES.has(input.entityType),
    'ENTITY_TYPE_INVALID',
    `未知的实体类型: ${String(input.entityType)}`,
  );
  invariant(
    input.anchor.paragraphIndex >= 0 && input.anchor.sentenceIndex >= 0,
    'ANCHOR_INVALID',
    '锚点索引必须为非负整数',
  );
  invariant(
    input.anchor.fingerprint.trim().length > 0,
    'ANCHOR_FINGERPRINT_REQUIRED',
    '锚点必须包含文本指纹',
  );

  return {
    id: prefixedId('claim', idFactory),
    pageId: input.pageId,
    anchor: { ...input.anchor },
    text: input.text,
    entityType: input.entityType,
    assertion: input.assertion,
    createdAt: clock().toISOString(),
  };
}

export interface CreateEvidenceInput {
  verdictId?: string | null;
  sourceType: SourceType;
  sourceUrl?: string;
  snapshot: string;
  diff?: string;
}

export function createEvidence(input: CreateEvidenceInput, deps: FactoryDeps = {}): Evidence {
  const idFactory = deps.id ?? uuidFactory;
  const clock = deps.clock ?? systemClock;

  invariant(
    SOURCE_TYPES.has(input.sourceType),
    'SOURCE_TYPE_INVALID',
    `未知的证据来源: ${String(input.sourceType)}`,
  );
  invariant(
    input.snapshot.trim().length > 0,
    'EVIDENCE_SNAPSHOT_REQUIRED',
    '证据必须包含快照摘要',
  );

  return {
    id: prefixedId('evd', idFactory),
    verdictId: input.verdictId ?? null,
    sourceType: input.sourceType,
    sourceUrl: input.sourceUrl,
    snapshot: input.snapshot,
    diff: input.diff,
    capturedAt: clock().toISOString(),
  };
}

export interface CreateVerdictInput {
  claimId: string;
  level: Level;
  confidence: number;
  reason: string;
  evidenceIds?: string[];
}

export function createVerdict(input: CreateVerdictInput, deps: FactoryDeps = {}): Verdict {
  const idFactory = deps.id ?? uuidFactory;
  const clock = deps.clock ?? systemClock;

  invariant(input.claimId.trim().length > 0, 'CLAIM_ID_REQUIRED', '判定必须关联 claim');
  invariant(LEVELS.has(input.level), 'LEVEL_INVALID', `未知的标注级别: ${String(input.level)}`);
  assertConfidence(input.confidence);
  invariant(input.reason.trim().length > 0, 'REASON_REQUIRED', '判定必须给出来由');

  return {
    id: prefixedId('vrd', idFactory),
    claimId: input.claimId,
    level: input.level,
    confidence: input.confidence,
    reason: input.reason,
    verifiedAt: clock().toISOString(),
    evidenceIds: [...(input.evidenceIds ?? [])],
  };
}

export interface CreateClueInput {
  claimId: string;
  source: Clue['source'];
  rawText: string;
  timestampSec?: number;
  weight?: number;
}

export function createClue(input: CreateClueInput, deps: FactoryDeps = {}): Clue {
  const idFactory = deps.id ?? uuidFactory;
  const clock = deps.clock ?? systemClock;
  const weight = input.weight ?? 0.5;

  invariant(input.claimId.trim().length > 0, 'CLAIM_ID_REQUIRED', '线索必须关联 claim');
  invariant(
    input.source === 'comment' || input.source === 'danmaku',
    'CLUE_SOURCE_INVALID',
    '线索来源只允许 comment 或 danmaku',
  );
  invariant(input.rawText.trim().length > 0, 'CLUE_TEXT_REQUIRED', '线索内容不能为空');
  assertUnit(weight, 'CLUE_WEIGHT_INVALID', '线索权重必须在 [0,1]');

  if (input.source === 'danmaku') {
    invariant(
      typeof input.timestampSec === 'number' && input.timestampSec >= 0,
      'DANMAKU_TIMESTAMP_REQUIRED',
      '弹幕线索必须携带非负时间戳',
    );
  } else {
    invariant(
      input.timestampSec === undefined,
      'COMMENT_TIMESTAMP_INVALID',
      '评论线索不应携带时间戳',
    );
  }

  return {
    id: prefixedId('clue', idFactory),
    claimId: input.claimId,
    source: input.source,
    rawText: input.rawText,
    timestampSec: input.timestampSec,
    weight,
    createdAt: clock().toISOString(),
  };
}

export interface CreateFeedbackInput {
  verdictId: string;
  correction: string;
  note?: string;
}

export function createFeedback(input: CreateFeedbackInput, deps: FactoryDeps = {}): Feedback {
  const idFactory = deps.id ?? uuidFactory;
  const clock = deps.clock ?? systemClock;

  invariant(input.verdictId.trim().length > 0, 'VERDICT_ID_REQUIRED', '反馈必须关联判定');
  invariant(input.correction.trim().length > 0, 'CORRECTION_REQUIRED', '反馈必须包含纠错内容');

  return {
    id: prefixedId('fbk', idFactory),
    verdictId: input.verdictId,
    correction: input.correction,
    note: input.note,
    status: 'pending',
    createdAt: clock().toISOString(),
  };
}

export function assertConfidence(confidence: number): void {
  assertUnit(confidence, 'CONFIDENCE_INVALID', '置信度必须在 [0,1] 且为有限数');
}

function assertUnit(value: number, code: string, message: string): void {
  invariant(Number.isFinite(value) && value >= 0 && value <= 1, code, message);
}

/**
 * 判定证据策略校验：
 * 1) 红/橙/绿必须携带证据；
 * 2) evidenceIds 必须都能在传入证据集合中找到；
 * 3) 红/橙的「已变化」结论必须至少有一条官方源或实测证据——
 *    评论/弹幕线索不能单独把句子判红（策划书红线规则）。
 */
export function assertVerdictEvidence(verdict: Verdict, evidences: readonly Evidence[]): void {
  const meta = LEVEL_META[verdict.level];
  const byId = new Map(evidences.map((e) => [e.id, e] as const));

  for (const evidenceId of verdict.evidenceIds) {
    invariant(
      byId.has(evidenceId),
      'EVIDENCE_NOT_FOUND',
      `判定引用了不存在的证据: ${evidenceId}`,
    );
  }

  if (meta.requiresEvidence) {
    invariant(
      verdict.evidenceIds.length > 0,
      'EVIDENCE_REQUIRED',
      `级别「${meta.label}」必须至少携带一条证据`,
    );
  }

  if (meta.indicatesStale) {
    const hasVerifiable = verdict.evidenceIds.some((id) => {
      const evidence = byId.get(id);
      return evidence !== undefined && VERIFIABLE_SOURCES.has(evidence.sourceType);
    });
    if (!hasVerifiable) {
      throw new DomainError(
        'CLUE_ONLY_EVIDENCE',
        `级别「${meta.label}」不能仅凭评论/弹幕线索判定，必须经官方源或实测二次确认`,
      );
    }
  }
}

/** 线索只能触发复查，不能直接改变标注颜色 */
export function assertClueCannotDecide(clueSource: SourceType): void {
  invariant(
    VERIFIABLE_SOURCES.has(clueSource),
    'CLUE_CANNOT_DECIDE',
    '评论/弹幕只能作为复查线索，不能直接作为判定依据',
  );
}
