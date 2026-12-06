import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertClueCannotDecide,
  assertVerdictEvidence,
  createClaim,
  createClue,
  createEvidence,
  createVerdict,
} from '../../src/core/domain.ts';
import { DomainError } from '../../src/core/errors.ts';

const fixedClock = () => new Date('2026-12-01T00:00:00.000Z');
let seq = 0;
const seqId = () => String(++seq);
const deps = { id: seqId, clock: fixedClock };

function claim() {
  return createClaim(
    {
      pageId: 'page_1',
      anchor: { paragraphIndex: 0, sentenceIndex: 1, fingerprint: 'fp-001' },
      text: '该课程价格 199 元，有效期至 2026 年底。',
      entityType: 'price',
      assertion: '价格 199 元',
    },
    deps,
  );
}

describe('core domain factories', () => {
  it('creates a claim with deterministic id and timestamp', () => {
    const c = claim();
    assert.match(c.id, /^claim_/);
    assert.equal(c.createdAt, '2026-12-01T00:00:00.000Z');
    assert.equal(c.entityType, 'price');
  });

  it('rejects empty claim text', () => {
    assert.throws(
      () =>
        createClaim(
          {
            pageId: 'p',
            anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
            text: '   ',
            entityType: 'price',
            assertion: 'x',
          },
          deps,
        ),
      (err: unknown) => err instanceof DomainError && err.code === 'CLAIM_TEXT_REQUIRED',
    );
  });

  it('rejects invalid confidence', () => {
    assert.throws(
      () =>
        createVerdict(
          { claimId: 'claim_1', level: 'red', confidence: 1.5, reason: 'x' },
          deps,
        ),
      (err: unknown) => err instanceof DomainError && err.code === 'CONFIDENCE_INVALID',
    );
  });

  it('requires evidence snapshot', () => {
    assert.throws(
      () => createEvidence({ sourceType: 'official', snapshot: ' ' }, deps),
      (err: unknown) => err instanceof DomainError && err.code === 'EVIDENCE_SNAPSHOT_REQUIRED',
    );
  });
});

describe('clue rules', () => {
  it('requires timestamp for danmaku clue', () => {
    assert.throws(
      () =>
        createClue(
          { claimId: 'claim_1', source: 'danmaku', rawText: '这里价格变了' },
          deps,
        ),
      (err: unknown) => err instanceof DomainError && err.code === 'DANMAKU_TIMESTAMP_REQUIRED',
    );
  });

  it('rejects timestamp on comment clue', () => {
    assert.throws(
      () =>
        createClue(
          { claimId: 'claim_1', source: 'comment', rawText: '已更新', timestampSec: 10 },
          deps,
        ),
      (err: unknown) => err instanceof DomainError && err.code === 'COMMENT_TIMESTAMP_INVALID',
    );
  });

  it('clamps weight to unit range', () => {
    assert.throws(
      () =>
        createClue(
          { claimId: 'claim_1', source: 'comment', rawText: '已更新', weight: 2 },
          deps,
        ),
      (err: unknown) => err instanceof DomainError && err.code === 'CLUE_WEIGHT_INVALID',
    );
  });
});

describe('verdict evidence policy', () => {
  it('red verdict requires at least one evidence', () => {
    const v = createVerdict(
      { claimId: 'claim_1', level: 'red', confidence: 0.9, reason: '链接 404' },
      deps,
    );
    assert.throws(
      () => assertVerdictEvidence(v, []),
      (err: unknown) => err instanceof DomainError && err.code === 'EVIDENCE_REQUIRED',
    );
  });

  it('comment clue alone cannot turn a claim red', () => {
    const v = createVerdict(
      { claimId: 'claim_1', level: 'red', confidence: 0.9, reason: '评论区说失效', evidenceIds: ['evd_1'] },
      deps,
    );
    const clueOnly = createEvidence(
      { sourceType: 'comment', snapshot: '评论区：这个链接早失效了' },
      deps,
    );
    const evd = { ...clueOnly, id: 'evd_1' };
    assert.throws(
      () => assertVerdictEvidence(v, [evd]),
      (err: unknown) => err instanceof DomainError && err.code === 'CLUE_ONLY_EVIDENCE',
    );
  });

  it('red verdict passes with official evidence', () => {
    const evd = {
      ...createEvidence({ sourceType: 'measurement', snapshot: 'HTTP 404' }, deps),
      id: 'evd_1',
    };
    const v = createVerdict(
      { claimId: 'claim_1', level: 'red', confidence: 0.95, reason: '链接 404', evidenceIds: ['evd_1'] },
      deps,
    );
    assert.doesNotThrow(() => assertVerdictEvidence(v, [evd]));
  });

  it('green verdict also requires evidence', () => {
    const v = createVerdict(
      { claimId: 'claim_1', level: 'green', confidence: 0.8, reason: '仍在售' },
      deps,
    );
    assert.throws(
      () => assertVerdictEvidence(v, []),
      (err: unknown) => err instanceof DomainError && err.code === 'EVIDENCE_REQUIRED',
    );
  });

  it('gray verdict does not require evidence', () => {
    const v = createVerdict(
      { claimId: 'claim_1', level: 'gray', confidence: 0.2, reason: '证据不足' },
      deps,
    );
    assert.doesNotThrow(() => assertVerdictEvidence(v, []));
  });

  it('references unknown evidence id', () => {
    const v = createVerdict(
      { claimId: 'claim_1', level: 'gray', confidence: 0.2, reason: 'x', evidenceIds: ['missing'] },
      deps,
    );
    assert.throws(
      () => assertVerdictEvidence(v, []),
      (err: unknown) => err instanceof DomainError && err.code === 'EVIDENCE_NOT_FOUND',
    );
  });
});

describe('clue cannot decide', () => {
  it('rejects comment source as decision basis', () => {
    assert.throws(
      () => assertClueCannotDecide('comment'),
      (err: unknown) => err instanceof DomainError && err.code === 'CLUE_CANNOT_DECIDE',
    );
  });

  it('allows official source', () => {
    assert.doesNotThrow(() => assertClueCannotDecide('official'));
  });
});
