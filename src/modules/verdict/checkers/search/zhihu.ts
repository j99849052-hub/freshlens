import type { SearchProvider, SearchResult } from './bing-rss.ts';

interface SearchResponse {
  Code?: number;
  Data?: {
    Items?: Array<{
      Title?: unknown;
      Url?: unknown;
      ContentText?: unknown;
      AuthorName?: unknown;
    }>;
  };
}

interface QuotaResponse {
  Code?: number;
  Data?: Array<{ APIID?: string; RemainingQuota?: number }>;
}

const DEFAULT_RATE_LIMIT_PAUSE_MS = 30_000;

export function isZhihuContentPage(value: string | undefined): boolean {
  const url = URL.parse(value ?? '');
  if (url?.protocol !== 'https:' || url.username || url.password || url.port) return false;
  if (url.hostname === 'zhuanlan.zhihu.com') return /^\/p\/\d+\/?$/.test(url.pathname);
  return (url.hostname === 'www.zhihu.com' || url.hostname === 'zhihu.com') &&
    /^\/question\/\d+(?:\/answer\/\d+)?\/?$/.test(url.pathname);
}

function parseHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export interface ZhihuGlobalSearchOptions {
  /** 额度查询结果复用时间，避免每次搜索都多消耗一次额度查询 */
  quotaCacheMs?: number;
  now?: () => number;
}

/**
 * 知乎开放平台全网搜索（可选增强）。
 * 需要个人 Access Secret；额度不足或失败时由调用方回退到 Bing。
 */
export class ZhihuGlobalSearchProvider implements SearchProvider {
  private readonly accessSecret: string;
  private readonly request: typeof fetch;
  private readonly quotaCacheMs: number;
  private readonly now: () => number;
  private tail: Promise<void> = Promise.resolve();
  private quotaRemaining?: number;
  private quotaCheckedAt = 0;
  private rateLimitedUntil = 0;

  constructor(accessSecret: string, request: typeof fetch = fetch, options: ZhihuGlobalSearchOptions = {}) {
    this.accessSecret = accessSecret;
    this.request = request;
    this.quotaCacheMs = options.quotaCacheMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  /** 串行执行，避免并发请求同时读到同一份额度 */
  async search(query: string): Promise<SearchResult[]> {
    const task = this.tail.then(() => this.searchNow(query), () => this.searchNow(query));
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }

  private async searchNow(query: string): Promise<SearchResult[]> {
    if (this.now() < this.rateLimitedUntil) {
      throw new Error('RATE_LIMIT: 知乎全网搜索已暂缓，请稍后重试');
    }
    await this.requireFreeQuota();
    const results = await this.searchWithQuota(query);
    if (this.quotaRemaining !== undefined) {
      this.quotaRemaining = Math.max(0, this.quotaRemaining - 1);
    }
    return results;
  }

  private async requireFreeQuota(): Promise<void> {
    if (this.quotaRemaining !== undefined && this.now() - this.quotaCheckedAt < this.quotaCacheMs) {
      // 额度属于账号，给同账号的其他客户端留一次余量。
      if (this.quotaRemaining < 2) throw new Error('QUOTA_RESERVE: 知乎全网搜索已到免费额度预留线');
      return;
    }

    const url = new URL('https://developer.zhihu.com/api/v1/quota');
    url.searchParams.set('APIIDs', 'global_search');
    const response = await this.fetchZhihu(url).catch(() => undefined);
    const payload = await response?.json().catch(() => null) as QuotaResponse | undefined | null;
    if (payload?.Code === 30001 || response?.status === 429) {
      this.pauseAfterRateLimit(response);
      throw new Error('RATE_LIMIT: 知乎免费额度查询请求过于频繁');
    }
    const remaining = Array.isArray(payload?.Data)
      ? payload.Data.find(item => item?.APIID === 'global_search')?.RemainingQuota
      : undefined;
    if (!response?.ok || payload?.Code !== 0 || typeof remaining !== 'number' ||
        !Number.isSafeInteger(remaining) || remaining < 0) {
      throw new Error('QUOTA_CHECK: 暂时无法确认知乎全网搜索的免费额度');
    }
    this.quotaRemaining = remaining;
    this.quotaCheckedAt = this.now();
    // 额度属于账号，给同账号的其他客户端留一次余量。
    if (remaining < 2) throw new Error('QUOTA_RESERVE: 知乎全网搜索已到免费额度预留线');
  }

  private fetchZhihu(url: URL): Promise<Response> {
    return this.request(url, {
      headers: {
        Authorization: `Bearer ${this.accessSecret}`,
        'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
        'Content-Type': 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
  }

  private pauseAfterRateLimit(response?: Response): void {
    const now = this.now();
    const retryAfter = response?.headers?.get('retry-after')?.trim() ?? '';
    const delay = /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - now;
    this.rateLimitedUntil = now + (Number.isFinite(delay) && delay > 0 ? delay : DEFAULT_RATE_LIMIT_PAUSE_MS);
  }

  private async searchWithQuota(query: string): Promise<SearchResult[]> {
    const url = new URL('https://developer.zhihu.com/api/v1/content/global_search');
    url.search = new URLSearchParams({ Query: query, Count: '5' }).toString();

    const response = await this.fetchZhihu(url);

    const payload = (await response.json().catch(() => null)) as SearchResponse | null;
    if (payload?.Code === 30001 || response.status === 429) {
      this.pauseAfterRateLimit(response);
      throw new Error('RATE_LIMIT: 知乎全网搜索请求过于频繁');
    }
    if (payload?.Code === 30002) {
      throw new Error('QUOTA: 知乎全网搜索额度已用完');
    }
    if (!response.ok || payload?.Code !== 0 || !Array.isArray(payload.Data?.Items)) {
      throw new Error('知乎全网搜索暂时不可用');
    }

    return payload.Data.Items.slice(0, 5).flatMap((item) => {
      if (typeof item?.Title !== 'string' || typeof item.Url !== 'string') return [];
      const href = parseHttpUrl(item.Url);
      if (!href) return [];

      const title = item.Title.replace(/<\/?em>/gi, '').trim().slice(0, 200);
      if (!title) return [];

      const author = typeof item.AuthorName === 'string' ? item.AuthorName.trim().slice(0, 50) : '';
      const snippet =
        typeof item.ContentText === 'string'
          ? item.ContentText.replace(/<\/?em>/gi, '').slice(0, 360)
          : '';

      return [
        {
          title: author ? `${title}（作者：${author}）` : title,
          url: href,
          snippet,
        },
      ];
    });
  }
}
