import type {
  Claim,
  Clue,
  Evidence,
  Feedback,
  PageRef,
  Verdict,
} from '../../core/types.ts';
import type {
  ClaimRepository,
  ClueRepository,
  DataStore,
  FeedbackRepository,
  PageRepository,
  VerdictRepository,
} from './types.ts';

class MemoryPageRepository implements PageRepository {
  private readonly byId = new Map<string, PageRef>();
  private readonly byUrl = new Map<string, string>();

  save(page: PageRef): PageRef {
    const copy = { ...page };
    this.byId.set(copy.id, copy);
    this.byUrl.set(copy.url, copy.id);
    return copy;
  }

  findById(id: string): PageRef | undefined {
    const page = this.byId.get(id);
    return page ? { ...page } : undefined;
  }

  findByUrl(url: string): PageRef | undefined {
    const id = this.byUrl.get(url);
    return id === undefined ? undefined : this.findById(id);
  }
}

class MemoryClaimRepository implements ClaimRepository {
  private readonly byId = new Map<string, Claim>();

  save(claim: Claim): Claim {
    const copy = { ...claim, anchor: { ...claim.anchor } };
    this.byId.set(copy.id, copy);
    return copy;
  }

  saveMany(claims: readonly Claim[]): Claim[] {
    return claims.map((claim) => this.save(claim));
  }

  findById(id: string): Claim | undefined {
    const claim = this.byId.get(id);
    return claim ? { ...claim, anchor: { ...claim.anchor } } : undefined;
  }

  listByPage(pageId: string): Claim[] {
    return [...this.byId.values()]
      .filter((claim) => claim.pageId === pageId)
      .sort(
        (a, b) =>
          a.anchor.paragraphIndex - b.anchor.paragraphIndex ||
          a.anchor.sentenceIndex - b.anchor.sentenceIndex,
      )
      .map((claim) => ({ ...claim, anchor: { ...claim.anchor } }));
  }

  findByPageAndFingerprint(pageId: string, fingerprint: string): Claim | undefined {
    for (const claim of this.byId.values()) {
      if (claim.pageId === pageId && claim.anchor.fingerprint === fingerprint) {
        return { ...claim, anchor: { ...claim.anchor } };
      }
    }
    return undefined;
  }

  count(): number {
    return this.byId.size;
  }
}

class MemoryVerdictRepository implements VerdictRepository {
  private readonly verdicts = new Map<string, Verdict>();
  private readonly evidences = new Map<string, Evidence>();

  save(verdict: Verdict, evidences: readonly Evidence[] = []): Verdict {
    const evidenceIds = new Set(verdict.evidenceIds);
    for (const evidence of evidences) {
      const stored = { ...evidence, verdictId: verdict.id };
      this.evidences.set(stored.id, stored);
      evidenceIds.add(stored.id);
    }

    const copy: Verdict = { ...verdict, evidenceIds: [...evidenceIds] };
    for (const id of copy.evidenceIds) {
      const evidence = this.evidences.get(id);
      if (evidence && evidence.verdictId !== copy.id) {
        this.evidences.set(id, { ...evidence, verdictId: copy.id });
      }
    }

    this.verdicts.set(copy.id, copy);
    return { ...copy, evidenceIds: [...copy.evidenceIds] };
  }

  saveEvidence(evidence: Evidence): Evidence {
    const copy = { ...evidence };
    this.evidences.set(copy.id, copy);
    return { ...copy };
  }

  findById(id: string): Verdict | undefined {
    const verdict = this.verdicts.get(id);
    return verdict ? { ...verdict, evidenceIds: [...verdict.evidenceIds] } : undefined;
  }

  findLatestByClaim(claimId: string): Verdict | undefined {
    const list = this.listByClaim(claimId);
    return list.length === 0 ? undefined : list[list.length - 1];
  }

  listByClaim(claimId: string): Verdict[] {
    return [...this.verdicts.values()]
      .filter((verdict) => verdict.claimId === claimId)
      .sort((a, b) => a.verifiedAt.localeCompare(b.verifiedAt))
      .map((verdict) => ({ ...verdict, evidenceIds: [...verdict.evidenceIds] }));
  }

  listEvidenceByVerdict(verdictId: string): Evidence[] {
    return [...this.evidences.values()]
      .filter((evidence) => evidence.verdictId === verdictId)
      .map((evidence) => ({ ...evidence }));
  }

  findEvidenceById(id: string): Evidence | undefined {
    const evidence = this.evidences.get(id);
    return evidence ? { ...evidence } : undefined;
  }
}

class MemoryClueRepository implements ClueRepository {
  private readonly byClaim = new Map<string, Clue[]>();

  saveMany(clues: readonly Clue[]): Clue[] {
    const stored: Clue[] = [];
    for (const clue of clues) {
      const list = this.byClaim.get(clue.claimId) ?? [];
      list.push({ ...clue });
      this.byClaim.set(clue.claimId, list);
      stored.push({ ...clue });
    }
    return stored;
  }

  listByClaim(claimId: string): Clue[] {
    return (this.byClaim.get(claimId) ?? []).map((clue) => ({ ...clue }));
  }

  count(): number {
    let total = 0;
    for (const list of this.byClaim.values()) total += list.length;
    return total;
  }
}

class MemoryFeedbackRepository implements FeedbackRepository {
  private readonly byVerdict = new Map<string, Feedback[]>();

  save(feedback: Feedback): Feedback {
    const list = this.byVerdict.get(feedback.verdictId) ?? [];
    list.push({ ...feedback });
    this.byVerdict.set(feedback.verdictId, list);
    return { ...feedback };
  }

  listByVerdict(verdictId: string): Feedback[] {
    return (this.byVerdict.get(verdictId) ?? []).map((feedback) => ({ ...feedback }));
  }

  listPending(): Feedback[] {
    const result: Feedback[] = [];
    for (const list of this.byVerdict.values()) {
      for (const feedback of list) {
        if (feedback.status === 'pending') result.push({ ...feedback });
      }
    }
    return result;
  }
}

export class InMemoryStore implements DataStore {
  readonly pages: PageRepository = new MemoryPageRepository();
  readonly claims: ClaimRepository = new MemoryClaimRepository();
  readonly verdicts: VerdictRepository = new MemoryVerdictRepository();
  readonly clues: ClueRepository = new MemoryClueRepository();
  readonly feedbacks: FeedbackRepository = new MemoryFeedbackRepository();
}

export function createInMemoryStore(): DataStore {
  return new InMemoryStore();
}
