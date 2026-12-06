import { sourcePageKey, sourceTitleKey } from '../../../../core/source-url.ts';
import type { SearchProvider, SearchResult } from './bing-rss.ts';

export interface SearXNGSearchProviderOptions {
  /** SearXNG 实例地址，如 http://127.0.0.1:8888 或公共实例 */
  baseUrl: string;
  timeoutMs?: number;
  maxResults?: number;
  language?: string;
  fetchImpl?: typeof fetch;
  /** 同一查询在实例侧的短期缓存，避免刷新页面重复打满实例 */
  cacheTtlMs?: number;
  now?: () => number;
}

interface SearXNGItem {
  title?: string;
  url?: string;
  content?: string;
  publishedDate?: string;
}

interface SearXNGResponse {
  results?: SearXNGItem[];
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * SearXNG 元搜索（自托管/公共实例，聚合 Bing、Google、DuckDuckGo 等多引擎）。
 * 免费、可自部署，是“博查额度不可用”时的聚合兜底来源。
 * 只负责取回网页结果；判断交给上层核验器。
 */
export class SearXNGSearchProvider implements SearchProvider {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxResults: number;
  private readonly language: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; results: SearchResult[] }>();

  constructor(options: SearXNGSearchProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.maxResults = options.maxResults ?? 10;
    this.language = options.language ?? 'zh-CN';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
  }

  async search(query: string): Promise<SearchResult[]> {
    const cached = this.cache.get(query);
    if (cached && this.now() - cached.at < this.cacheTtlMs) return cached.results;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url =
        `${this.baseUrl}/search?format=json&language=${encodeURIComponent(this.language)}` +
        `&q=${encodeURIComponent(query)}`;
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        const hint = response.status === 403 ? '（实例未开放 JSON API）' : '';
        throw new Error(`SearXNG HTTP ${response.status}${hint}`);
      }
      const payload = (await response.json()) as SearXNGResponse;

      // SearXNG 聚合了多个底层引擎，同一页面会以不同参数/锚点重复出现，
      // 用统一的 sourcePageKey 归一化去重，再用标题做第二重去重。
      const results: SearchResult[] = [];
      const seenPages = new Set<string>();
      const seenTitles = new Set<string>();
      for (const item of payload.results ?? []) {
        const urlText = typeof item.url === 'string' ? item.url.trim() : '';
        const title = typeof item.title === 'string' ? stripHtml(item.title).slice(0, 200) : '';
        const snippet = typeof item.content === 'string' ? stripHtml(item.content).slice(0, 360) : '';
        if (!urlText || !title) continue;

        const pageKey = sourcePageKey(urlText);
        if (!pageKey || seenPages.has(pageKey)) continue;
        const titleKey = sourceTitleKey(title);
        if (titleKey && seenTitles.has(titleKey)) continue;

        seenPages.add(pageKey);
        if (titleKey) seenTitles.add(titleKey);
        results.push({ title, url: urlText, snippet, publishedAt: item.publishedDate });
        if (results.length >= this.maxResults) break;
      }

      this.cache.set(query, { at: this.now(), results });
      return results;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 从环境读取 SearXNG 配置；未配置（或地址不合法）时返回 undefined，
 * 上层自动回退到 Bing RSS，不报错。
 */
export function searxngProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: typeof fetch,
): SearXNGSearchProvider | undefined {
  const baseUrl = env.SEARXNG_BASE_URL?.trim();
  if (!baseUrl) return undefined;
  try {
    new URL(baseUrl);
  } catch {
    return undefined;
  }
  return new SearXNGSearchProvider({ baseUrl, fetchImpl });
}
