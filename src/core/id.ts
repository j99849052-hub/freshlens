import { randomUUID } from 'node:crypto';

export type IdFactory = () => string;

export const uuidFactory: IdFactory = () => randomUUID();

export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

/** 生成带前缀的稳定可读 ID */
export function prefixedId(prefix: string, factory: IdFactory = uuidFactory): string {
  return `${prefix}_${factory()}`;
}
