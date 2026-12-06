import { sourcePageKey } from '../../../../core/source-url.ts';
import type { SearchProvider, SearchResult } from './bing-rss.ts';
import { htmlToText } from './page-text.ts';

const SEARCH_URL = 'https://search.sh.gov.cn/searchResult';
const SHANGHAI_SCOPE = /上海|沪上|沪[\p{Script=Han}]?(?:高铁|铁路)/u;
const RESULT_CARD = /<div\b[^>]*\bclass=["'][^"']*\bsearch-result-card\b[^"']*["'][^>]*>/i;
const TITLE = /<a\b[^>]*\bclass=["'][^"']*\brestitle\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i;
const SUMMARY = /<div\b[^>]*\bclass=["'][^"']*\bsearch-result-summary\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i;
const PUBLIC_URL_LINK = /<a\b[^>]*\bclass=["'][^"']*\burl\b[^"']*["'][^>]*>/i;

function resultText(html: string): string {
  return htmlToText(html.replace(/<\/?em\b[^>]*>/gi, ''));
}

function readResults(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const card of html.split(RESULT_CARD).slice(1)) {
    const title = resultText(TITLE.exec(card)?.[1] ?? '');
    const link = PUBLIC_URL_LINK.exec(card)?.[0] ?? '';
    const href = /\shref=["']([^"']+)["']/i.exec(link)?.[1] ?? '';
    const url = URL.parse(htmlToText(href));
    if (!title || !url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
        !/(?:^|\.)(?:shanghai\.gov\.cn|sh\.gov\.cn)$/.test(url.hostname)) continue;
    url.protocol = 'https:';
    const key = sourcePageKey(url.href);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const snippet = resultText(SUMMARY.exec(card)?.[1] ?? '').slice(0, 600);
    const publishedAt = /\bmobile-result-date["'][^>]*>\s*(\d{4}-\d{2}-\d{2})/.exec(card)?.[1];
    results.push({ title, snippet, url: url.href, publishedAt });
    if (results.length === 8) break;
  }
  return results;
}

/** 走公开站内检索，只取卡片已列出的政府原文链接。 */
export class ShanghaiGovSearchProvider implements SearchProvider {
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  async search(query: string): Promise<SearchResult[]> {
    if (!SHANGHAI_SCOPE.test(query)) return [];
    const response = await this.fetchImpl(SEARCH_URL, {
      method: 'POST',
      body: new URLSearchParams({ text: query, pageNo: '1', newsPageNo: '1', pageSize: '10' }),
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error(`上海政务检索 HTTP ${response.status}`);
    const html = await response.text();
    if (!html.trim()) throw new Error('上海政务检索暂不可用');
    return readResults(html);
  }
}
