export { ExtractionEngine, fingerprintOf } from './engine.ts';
export type { ExtractionEngineOptions } from './engine.ts';
export {
  detectEntity,
  isOpinion,
  normalizeText,
  splitParagraphs,
  splitSentences,
} from './rules.ts';
export type {
  ClaimEnhancer,
  ExtractInput,
  ExtractionResult,
  ExtractedUnit,
  SentenceInput,
} from './types.ts';
