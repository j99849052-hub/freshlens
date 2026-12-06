import {
  assertVerdictEvidence,
  createEvidence,
  createVerdict,
  type FactoryDeps,
} from '../../core/domain.ts';
import type { Claim, Clue, SourceType } from '../../core/types.ts';
import { independentSources, sourceSnapshotTitle } from '../../core/source-url.ts';
import { aggregateClues } from '../clues/index.ts';
import { CheckerRouter } from './router.ts';
import type {
  CheckOutcome,
  Checker,
  ClaimContext,
  EvidenceDraft,
  VerdictEngineOptions,
  VerdictResult,
} from './types.ts';

/** 只有这些来源能作为「已变化 / 仍有效」的判据 */
const VERIFIABLE_SOURCES: ReadonlySet<SourceType> = new Set(['official', 'measurement', 'manual']);

/** 绿色允许的非官方通道：至少两个独立发布主体互相印证 */
function hasConsensusSearch(drafts: readonly EvidenceDraft[]): boolean {
  return independentSources(drafts.flatMap(draft =>
    draft.sourceType === 'search' && draft.sourceUrl
      ? [{ url: draft.sourceUrl, title: sourceSnapshotTitle(draft.snapshot) }]
      : [],
  )).length >= 2;
}

interface EngineConfig extends VerdictEngineOptions {
  deps?: FactoryDeps;
  router?: CheckerRouter;
}

/**
 * 判定引擎：
 * - 按实体类型路由到核验器；
 * - 置信度不足或证据不合规时降级为灰（宁可不标）；
 * - 评论/弹幕线索只影响复查优先级，绝不影响颜色。
 */
export class VerdictEngine {
  private readonly deps: FactoryDeps;
  private readonly router: CheckerRouter;
  readonly minConfidence: number;

  constructor(config: EngineConfig = {}) {
    this.deps = config.deps ?? {};
    this.router = config.router ?? new CheckerRouter();
    this.minConfidence = config.minConfidence ?? 0.6;
  }

  register(checker: Checker): this {
    this.router.register(checker);
    return this;
  }

  async judge(
    claim: Claim,
    clues: readonly Clue[] = [],
    context?: ClaimContext,
  ): Promise<VerdictResult> {
    const outcome = await this.runChecker(claim, context);
    const { verdict, evidences } = this.buildVerdict(claim, outcome);
    const { needsRecheck, recheckPriority } = this.evaluateClues(claim, clues);

    return { verdict, evidences, needsRecheck, recheckPriority, meta: outcome?.meta };
  }

  private async runChecker(claim: Claim, context?: ClaimContext): Promise<CheckOutcome | null> {
    const checker = this.router.resolve(claim.entityType);
    if (!checker) return null;
    try {
      return await checker.check(claim, context);
    } catch {
      return null;
    }
  }

  private buildVerdict(
    claim: Claim,
    outcome: CheckOutcome | null,
  ): { verdict: ReturnType<typeof createVerdict>; evidences: ReturnType<typeof createEvidence>[] } {
    if (!outcome) {
      return this.gray(claim, '暂无可用核验源或核验执行失败');
    }

    if (!Number.isFinite(outcome.confidence) || outcome.confidence < 0 || outcome.confidence > 1) {
      return this.gray(claim, '核验器返回非法置信度，已降级');
    }

    if (outcome.level !== 'gray' && outcome.confidence < this.minConfidence) {
      return this.gray(
        claim,
        `置信度 ${outcome.confidence} 低于阈值 ${this.minConfidence}，宁可不标`,
      );
    }

    const drafts = outcome.evidences ?? (outcome.evidence ? [outcome.evidence] : []);

    const needsVerifiable = outcome.level === 'red' || outcome.level === 'orange';
    if (needsVerifiable) {
      const hasVerifiable = drafts.some((draft) => VERIFIABLE_SOURCES.has(draft.sourceType));
      if (!hasVerifiable) {
        return this.gray(claim, '仅有评论/弹幕/检索线索，缺少官方源或实测证据，需二次确认');
      }
    } else if (outcome.level === 'green') {
      const hasVerifiable = drafts.some((draft) => VERIFIABLE_SOURCES.has(draft.sourceType));
      if (!hasVerifiable && !hasConsensusSearch(drafts)) {
        const reason = drafts.length === 1 ? '仅有单一检索线索，可点开资料核对。'
          : drafts.length > 1 ? '未形成多来源一致，可点开资料核对。'
            : '缺少可相互核对的检索来源。';
        outcome = { ...outcome, level: 'gray', confidence: 0.35, reason };
      }
    }

    const evidences = drafts.map((draft) =>
      createEvidence(
        {
          sourceType: draft.sourceType,
          sourceUrl: draft.sourceUrl,
          snapshot: draft.snapshot,
          diff: draft.diff,
        },
        this.deps,
      ),
    );

    const verdict = createVerdict(
      {
        claimId: claim.id,
        level: outcome.level,
        confidence: outcome.confidence,
        reason: outcome.reason,
        evidenceIds: evidences.map((evidence) => evidence.id),
      },
      this.deps,
    );

    assertVerdictEvidence(verdict, evidences);
    return { verdict, evidences };
  }

  private gray(claim: Claim, reason: string) {
    const verdict = createVerdict(
      {
        claimId: claim.id,
        level: 'gray',
        confidence: 0.1,
        reason,
      },
      this.deps,
    );
    return { verdict, evidences: [] };
  }

  private evaluateClues(
    claim: Claim,
    clues: readonly Clue[],
  ): { needsRecheck: boolean; recheckPriority: number } {
    const ownClues = clues.filter((clue) => clue.claimId === claim.id);
    const aggregates = aggregateClues(ownClues);
    return {
      needsRecheck: aggregates.some((agg) => agg.action === 'recheck'),
      recheckPriority: aggregates[0]?.combinedWeight ?? 0,
    };
  }
}
