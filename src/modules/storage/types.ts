import type {
  Claim,
  Clue,
  Evidence,
  Feedback,
  PageRef,
  Verdict,
} from '../../core/types.ts';

export interface PageRepository {
  save(page: PageRef): PageRef;
  findById(id: string): PageRef | undefined;
  findByUrl(url: string): PageRef | undefined;
}

export interface ClaimRepository {
  save(claim: Claim): Claim;
  saveMany(claims: readonly Claim[]): Claim[];
  findById(id: string): Claim | undefined;
  listByPage(pageId: string): Claim[];
  findByPageAndFingerprint(pageId: string, fingerprint: string): Claim | undefined;
  count(): number;
}

export interface VerdictRepository {
  /** 保存判定与证据，并回写证据的 verdictId */
  save(verdict: Verdict, evidences?: readonly Evidence[]): Verdict;
  saveEvidence(evidence: Evidence): Evidence;
  findById(id: string): Verdict | undefined;
  /** 按 verifiedAt 取最新判定 */
  findLatestByClaim(claimId: string): Verdict | undefined;
  listByClaim(claimId: string): Verdict[];
  listEvidenceByVerdict(verdictId: string): Evidence[];
  findEvidenceById(id: string): Evidence | undefined;
}

export interface ClueRepository {
  saveMany(clues: readonly Clue[]): Clue[];
  listByClaim(claimId: string): Clue[];
  count(): number;
}

export interface FeedbackRepository {
  save(feedback: Feedback): Feedback;
  listByVerdict(verdictId: string): Feedback[];
  listPending(): Feedback[];
}

/** 数据服务层门面 */
export interface DataStore {
  pages: PageRepository;
  claims: ClaimRepository;
  verdicts: VerdictRepository;
  clues: ClueRepository;
  feedbacks: FeedbackRepository;
}
