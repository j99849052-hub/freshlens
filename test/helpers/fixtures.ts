import type { CheckOutcome, Checker } from '../../src/modules/verdict/index.ts';
import { VerdictEngine } from '../../src/modules/verdict/index.ts';
import { AnnotationService } from '../../src/modules/api/annotation-service.ts';
import { createInMemoryStore, type DataStore } from '../../src/modules/storage/index.ts';
import type { EntityType } from '../../src/core/types.ts';

export const fixedClock = () => new Date('2026-12-01T00:00:00.000Z');

export function createSeqId(): () => string {
  let seq = 0;
  return () => String(++seq);
}

export function fakeChecker(
  entityTypes: readonly EntityType[],
  outcome: CheckOutcome | null | Error,
): Checker {
  return {
    name: 'fake',
    entityTypes,
    async check() {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
}

export function greenOfficial(): CheckOutcome {
  return {
    level: 'green',
    confidence: 0.9,
    reason: '官方源显示仍然有效',
    evidence: { sourceType: 'official', sourceUrl: 'https://example.com', snapshot: '官方仍有效' },
  };
}

export interface TestService {
  service: AnnotationService;
  store: DataStore;
  deps: { id: () => string; clock: typeof fixedClock };
}

export function makeService(checker?: Checker): TestService {
  const id = createSeqId();
  const deps = { id, clock: fixedClock };
  const store = createInMemoryStore();
  const engine = new VerdictEngine({ deps }).register(
    checker ?? fakeChecker(['link'], greenOfficial()),
  );
  const service = new AnnotationService({ store, engine, deps });
  return { service, store, deps };
}
