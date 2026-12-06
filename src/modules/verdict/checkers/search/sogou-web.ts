import { sourcePageKey } from '../../../../core/source-url.ts';
import type { SearchProvider, SearchResult } from './bing-rss.ts';
import { htmlToText } from './page-text.ts';

export function parseSogouWeb(html: string): SearchResult[] {
  const markup = html.replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const matches = [...markup.matchAll(/<a\b([^>]*\bid=["']sogou_vr_\d+_title_\d+["'][^>]*)>([\s\S]*?)<\/a>/gi)];
  const results = new Map<string, SearchResult>();
  for (const [index, match] of matches.entries()) {
    const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(' ' + match[1])?.[1]?.replaceAll('&amp;', '&');
    const url = href && URL.parse(href);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port ||
        /(?:^|\.)sogou\.com$/i.test(url.hostname)) continue;
    const key = sourcePageKey(url.href);
    const title = htmlToText(match[2] ?? '');
    if (!key || !title || results.has(key)) continue;
    const start = match.index! + match[0].length;
    const card = markup.slice(start, Math.min(matches[index + 1]?.index ?? markup.length, start + 4000));
    const summary = /<div\b[^>]*class=["'][^"']*card_normal_result__summary[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(card)?.[1];
    const date = /<span>\s*(20\d{2}-\d{2}-\d{2})\s*<\/span>/.exec(card)?.[1];
    results.set(key, { title, url: url.href, snippet: htmlToText(summary ?? '').slice(0, 600), publishedAt: date });
    if (results.size === 8) break;
  }
  return [...results.values()];
}

/** An optional secondary route using links already visible on a public results page. */
export class SogouWebSearchProvider implements SearchProvider {
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  async search(query: string): Promise<SearchResult[]> {
    const url = 'https://www.sogou.com/web?query=' + encodeURIComponent(query);
    const response = await this.fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(4500) });
    if (!response.ok) throw new Error(`备用检索 HTTP ${response.status}`);
    return parseSogouWeb(await response.text());
  }
}
