export { AnnotationCache } from './cache.ts';
export type { CacheClock, CacheEntry } from './cache.ts';
export { FileAnnotationCache } from './file-cache.ts';
export { InMemoryStore, createInMemoryStore } from './memory.ts';
export { findSimilar, jaccardSimilarity, tokenize } from './similarity.ts';
export type { SimilarCandidate, SimilarResult } from './similarity.ts';
export type {
  ClaimRepository,
  ClueRepository,
  DataStore,
  FeedbackRepository,
  PageRepository,
  VerdictRepository,
} from './types.ts';
