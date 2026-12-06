export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export type CacheClock = () => number;

/** 标注结果缓存：降低重复核验成本，支持按页面+句子指纹失效 */
export class AnnotationCache<T = unknown> {
  protected readonly entries = new Map<string, CacheEntry<T>>();
  private readonly ttlMs: number;
  protected readonly now: CacheClock;

  constructor(ttlMs = 5 * 60 * 1000, now: CacheClock = Date.now) {
    if (ttlMs <= 0) throw new RangeError('ttlMs 必须大于 0');
    this.ttlMs = ttlMs;
    this.now = now;
  }

  keyFor(pageId: string, fingerprint: string): string {
    return `${pageId}::${fingerprint}`;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs = this.ttlMs): void {
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  invalidate(key: string): boolean {
    return this.entries.delete(key);
  }

  invalidatePage(pageId: string): number {
    const prefix = `${pageId}::`;
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }
}
