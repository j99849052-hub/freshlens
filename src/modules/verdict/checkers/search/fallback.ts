import type { SearchProvider, SearchResult } from './bing-rss.ts';

export type SearchErrorKind = 'rate-limit' | 'quota' | 'auth' | 'network' | 'unknown';

/** 把不同搜索源的错误归为稳定类别，供判定层决定是否继续重试。 */
export function classifySearchError(error: unknown): SearchErrorKind {
  const message = error instanceof Error ? error.message : String(error);
  if (/RATE_LIMIT|\b429\b/i.test(message)) return 'rate-limit';
  if (/QUOTA|INSUFFICIENT|额度|30002/i.test(message)) return 'quota';
  if (/\b401\b|\b403\b|AUTH|凭证|密钥|secret/i.test(message)) return 'auth';
  if (/ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network|timeout|aborted|不可用/i.test(message)) {
    return 'network';
  }
  return 'unknown';
}

/**
 * 按顺序尝试多个搜索源：前一个失败或返回空时自动使用下一个。
 * 全部失败时抛出最后一个错误，便于上层区分“额度用完”和“真的没有结果”。
 */
export class FallbackSearchProvider implements SearchProvider {
  private readonly providers: readonly SearchProvider[];

  constructor(providers: readonly SearchProvider[]) {
    this.providers = providers;
  }

  async search(query: string): Promise<SearchResult[]> {
    let lastError: unknown;
    for (const provider of this.providers) {
      try {
        const results = await provider.search(query);
        if (results.length > 0) return results;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError !== undefined) throw lastError;
    return [];
  }
}

export interface CachingSearchProviderOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/** 同一检索词在短时间内复用结果，减少多句子/重复刷新带来的额度消耗。 */
export class CachingSearchProvider implements SearchProvider {
  private readonly inner: SearchProvider;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; results: SearchResult[] }>();
  private readonly inFlight = new Map<string, Promise<SearchResult[]>>();

  constructor(inner: SearchProvider, options: CachingSearchProviderOptions = {}) {
    this.inner = inner;
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 200;
    this.now = options.now ?? Date.now;
  }

  async search(query: string): Promise<SearchResult[]> {
    const hit = this.cache.get(query);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.results;

    const pending = this.inFlight.get(query);
    if (pending) return pending;

    const request = this.inner.search(query);
    this.inFlight.set(query, request);
    try {
      const results = await request;
      if (this.cache.size >= this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(query, { at: this.now(), results });
      return results;
    } finally {
      this.inFlight.delete(query);
    }
  }
}
