/** 检索到的候选来源 */
export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface SearchProvider {
  search(query: string): Promise<SearchResult[]>;
}

function decodeEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(block: string, name: string): string {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return match?.[1] ? decodeEntities(match[1]) : '';
}

export function parseBingRss(xml: string, limit = 8): SearchResult[] {
  const blocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
  return blocks
    .slice(0, limit)
    .map((match) => {
      const block = match[1] ?? '';
      return {
        title: tag(block, 'title'),
        url: tag(block, 'link'),
        snippet: tag(block, 'description'),
        publishedAt: tag(block, 'pubDate') || undefined,
      };
    })
    .filter((item) => item.title.length > 0 && /^https?:\/\//i.test(item.url));
}

/**
 * Bing RSS 检索实现：无需 API Key，返回标题/链接/摘要，作为“来源发现”使用。
 * 结果只用于给用户提供核对入口，不能单独作为判定依据。
 */
export class BingRssSearchProvider implements SearchProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(fetchImpl: typeof fetch = fetch, timeoutMs = 6000) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async search(query: string): Promise<SearchResult[]> {
    try {
      return await this.fetchFeed(query, 'https://www.bing.com');
    } catch {
      // www 域被拦截或区域跳转失败时，回退 cn.bing.com 再试一次
      return this.fetchFeed(query, 'https://cn.bing.com');
    }
  }

  private async fetchFeed(query: string, host: string): Promise<SearchResult[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = `${host}/search?q=${encodeURIComponent(query)}&format=rss`;
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; FreshLens/0.2)' },
      });
      if (!response.ok) {
        throw new Error(`检索失败：HTTP ${response.status}`);
      }
      return parseBingRss(await response.text());
    } finally {
      clearTimeout(timer);
    }
  }
}
