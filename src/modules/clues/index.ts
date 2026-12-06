export { ClueCollector } from './collector.ts';
export { aggregateClues, filterSignalTexts } from './aggregate.ts';
export { detectSignal, normalizeClueText } from './signal.ts';
export type {
  AggregateOptions,
  ClueAggregate,
  ClueSignal,
  RawComment,
  RawDanmaku,
  SignalStrength,
} from './types.ts';
