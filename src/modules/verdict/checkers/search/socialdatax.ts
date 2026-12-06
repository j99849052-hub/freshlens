import { publicWeChatArticleUrl, sourcePageKey } from '../../../../core/source-url.ts';
import type { SearchProvider, SearchResult } from './bing-rss.ts';
import { CachingSearchProvider } from './fallback.ts';

const API = 'https://mcp.socialdatax.com/socialdatax/api/v1/wechat/mp/article/';
const CACHE_MS = 10 * 60_000;

/** The configured provider is billable. Duplicate lookups share one request. */
export class SocialDataXProvider implements SearchProvider {
  private readonly key: string;
  private readonly request: typeof fetch;
  private readonly searchCache: CachingSearchProvider;
  private readonly articles = new Map<string, { expiresAt: number; request: Promise<string | undefined> }>();
  private tail = Promise.resolve();
  private lastRequestAt = 0;

  constructor(key: string, request: typeof fetch = fetch) {
    this.key = key;
    this.request = request;
    this.searchCache = new CachingSearchProvider({ search: query => this.searchOnce(query) }, { ttlMs: CACHE_MS });
  }

  private async requestOnce(path: 'search' | 'detail', body: object): Promise<Record<string, unknown>> {
    const wait = this.lastRequestAt + 250 - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    this.lastRequestAt = Date.now();
    const response = await this.request(API + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + this.key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
    }).catch(() => { throw new Error('SocialDataX network failure'); });
    if (!response.ok) {
      const reason = response.status === 402 ? 'quota' : response.status >= 500 ? 'network' : 'HTTP';
      throw new Error('SocialDataX ' + reason + ' ' + response.status);
    }
    const value: unknown = await response.json().catch(() => undefined);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SocialDataX malformed response');
    const data = value as Record<string, unknown>;
    if (data.code !== undefined && data.code !== 0) throw new Error('SocialDataX business error');
    return data;
  }

  private post(path: 'search' | 'detail', body: object): Promise<Record<string, unknown>> {
    const request = this.tail.then(() => this.requestOnce(path, body));
    this.tail = request.then(() => undefined, () => undefined);
    return request;
  }

  async search(query: string): Promise<SearchResult[]> {
    const keyword = Array.from(query.replace(/\bsite:\S+/g, '').replace(/\s+/g, ' ').trim()).slice(0, 100).join('');
    return keyword ? this.searchCache.search(keyword) : [];
  }

  private async searchOnce(keyword: string): Promise<SearchResult[]> {
    const data = await this.post('search', { keyword, sort_type: 'general', publish_time_range: 'all' });
    if (!Array.isArray(data.items)) throw new Error('SocialDataX malformed search response');
    const seen = new Set<string>();
    const results: SearchResult[] = [];
    for (const item of data.items) {
      if (!item || typeof item.title !== 'string' || typeof item.article_url !== 'string') continue;
      const url = publicWeChatArticleUrl(item.article_url);
      const identity = url && sourcePageKey(url.href);
      if (!url || !identity || seen.has(identity)) continue;
      seen.add(identity);
      const date = typeof item.publish_time === 'number' ? new Date(item.publish_time * 1_000) : undefined;
      results.push({
        title: item.title.slice(0, 200),
        url: url.href,
        snippet: typeof item.summary === 'string' ? item.summary.slice(0, 1600) : '',
        publishedAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined,
      });
      if (results.length === 8) break;
    }
    return results;
  }

  async articleText(value: string): Promise<string | undefined> {
    const url = publicWeChatArticleUrl(value);
    const identity = url && sourcePageKey(url.href);
    if (!url || !identity) return undefined;
    const cached = this.articles.get(identity);
    if (cached && Date.now() < cached.expiresAt) return cached.request;
    if (this.articles.size >= 100) {
      const oldest = this.articles.keys().next().value;
      if (oldest) this.articles.delete(oldest);
    }
    const request = this.post('detail', { url: url.href }).then(data =>
      typeof data.content_text === 'string' ? data.content_text.trim().slice(0, 12_000) || undefined : undefined,
    );
    this.articles.set(identity, { expiresAt: Date.now() + CACHE_MS, request });
    try {
      return await request;
    } catch (error) {
      if (this.articles.get(identity)?.request === request) this.articles.delete(identity);
      throw error;
    }
  }
}
