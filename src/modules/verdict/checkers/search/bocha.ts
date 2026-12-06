import type { SearchProvider, SearchResult } from './bing-rss.ts';

export interface BochaSearchProviderOptions {
  apiKey: string;
  baseUrl?: string;
  count?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 两次请求的最小间隔，避免一页多句时触发 429 */
  minIntervalMs?: number;
  /** 429/503 后的重试等待 */
  retryDelayMs?: number;
  maxRetries?: number;
}

interface BochaItem {
  name?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  datePublished?: string;
  dateLastCrawled?: string;
}

interface BochaResponse {
  code?: number | string;
  msg?: string;
  message?: string;
  data?: {
    webPages?: { value?: BochaItem[] } | BochaItem[];
  };
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function parseItems(payload: BochaResponse): BochaItem[] {
  const pages = payload.data?.webPages;
  if (Array.isArray(pages)) return pages;
  if (pages && Array.isArray(pages.value)) return pages.value;
  return [];
}

/**
 * 博查（Bocha）Web Search API：中文全网检索，作为首选来源。
 * 只负责取回网页结果，不做真伪判断；判断交给 DeepSeek。
 */
export class BochaSearchProvider implements SearchProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly count: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly minIntervalMs: number;
  private readonly retryDelayMs: number;
  private readonly maxRetries: number;
  private readonly cache = new Map<string, { at: number; results: SearchResult[] }>();
  private tail: Promise<void> = Promise.resolve();
  private lastRequestAt = 0;

  constructor(options: BochaSearchProviderOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://api.bochaai.com').replace(/\/$/, '');
    this.count = options.count ?? 8;
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.minIntervalMs = options.minIntervalMs ?? 250;
    this.retryDelayMs = options.retryDelayMs ?? 900;
    this.maxRetries = options.maxRetries ?? 1;
  }

  async search(query: string): Promise<SearchResult[]> {
    const cached = this.cache.get(query);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
      return cached.results;
    }

    // 同一页面的多句检索串行执行，避免瞬间打出大量请求。
    const task = this.tail.then(
      () => this.performSearch(query),
      () => this.performSearch(query),
    );
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }

  private async performSearch(query: string): Promise<SearchResult[]> {
    for (let attempt = 0; ; attempt += 1) {
      const wait = this.lastRequestAt + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastRequestAt = Date.now();

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(`${this.baseUrl}/v1/web-search`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            query,
            count: this.count,
            summary: true,
            freshness: 'noLimit',
          }),
          signal: controller.signal,
        });

        if ((response.status === 429 || response.status === 503) && attempt < this.maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
          continue;
        }

        if (!response.ok) {
          throw new Error(`Bocha HTTP ${response.status}`);
        }

        const payload = (await response.json()) as BochaResponse;
        const code = Number(payload.code ?? 200);
        if (code !== 200) {
          throw new Error(`Bocha ${code}: ${payload.msg ?? payload.message ?? '搜索失败'}`);
        }

        const results: SearchResult[] = [];
        const seen = new Set<string>();
        for (const item of parseItems(payload)) {
          const url = typeof item.url === 'string' ? item.url.trim() : '';
          const title = typeof item.name === 'string' ? stripHtml(item.name).slice(0, 200) : '';
          if (!url || !title) continue;
          try {
            new URL(url);
          } catch {
            continue;
          }

          // 同一篇文章的 www/m 版本会重复出现，按标题+日期去重
          const dedupeKey = `${title}|${item.datePublished ?? ''}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);

          const rawSnippet =
            typeof item.snippet === 'string' && item.snippet.trim().length > 0
              ? item.snippet
              : typeof item.summary === 'string'
                ? item.summary
                : '';

          results.push({
            title,
            url,
            snippet: stripHtml(rawSnippet).slice(0, 360),
            publishedAt: item.datePublished,
          });
          if (results.length >= this.count) break;
        }

        this.cache.set(query, { at: Date.now(), results });
        return results;
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
