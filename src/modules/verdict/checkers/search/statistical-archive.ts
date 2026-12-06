import type { Measurement } from '../../../../core/measurement.ts';
import type { SearchResult } from './bing-rss.ts';
import { htmlToText } from './page-text.ts';
import { readPublicHtml } from './public-page-request.ts';

const DIRECTORY = 'https://www.stats.gov.cn/sj/zxfb/';
const ORIGIN = new URL(DIRECTORY).origin;
const MAX_PAGES = 12;
const PAGE_BATCH = 3;
const CACHE_MS = 15 * 60_000;

export type StatisticalArchiveSearch = (measurement: Measurement) => Promise<SearchResult[]>;

function reportLinks(html: string, page: string): SearchResult[] {
  const links = new Map<string, SearchResult>();
  for (const match of html.replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '')
    .matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a>/gi)) {
    const attributes = match[1] ?? '';
    const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(' ' + attributes)?.[1];
    const url = href && URL.parse(href, page);
    const publication = url && /^\/sj\/zxfb\/20\d{4}\/t(20\d{2})(\d{2})(\d{2})_\d+\.html$/.exec(url.pathname);
    if (!url || url.origin !== ORIGIN || url.username || url.password || !publication) continue;
    const title = htmlToText(/\btitle\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1] ?? match[2] ?? '');
    if (title.length < 8) continue;
    const publishedAt = publication.slice(1).join('-');
    links.set(url.pathname, { title, url: ORIGIN + url.pathname, snippet: '', publishedAt });
  }
  return [...links.values()];
}

function normalizedPeriod(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '').replace(/[—–~至到]/g, '-').replace('月份', '月');
}

function reportRelevance(title: string, phrase: string): number {
  if (phrase.length < 5) return 0;
  if (title.includes(phrase)) return 2 * phrase.length;
  for (let length = Math.min(phrase.length - 1, 12); length >= 5; length--) {
    for (let start = 0; start + length <= phrase.length; start++) {
      if (title.includes(phrase.slice(start, start + length))) return length;
    }
  }
  return 0;
}

/** Look up links in the public release archive by report period and subject, then let the checker read the evidence. */
export function createStatisticalArchiveSearch(
  readIndex: (url: string) => Promise<string | undefined> = readPublicHtml,
): StatisticalArchiveSearch {
  const pages = new Map<number, { expires: number; rows: Promise<SearchResult[]> }>();
  function pageRows(index: number) {
    const cached = pages.get(index);
    if (cached && Date.now() < cached.expires) return cached.rows;
    const url = DIRECTORY + (index === 0 ? '' : `index_${index}.html`);
    const rows = readIndex(url).then(html => html ? reportLinks(html, url) : []).catch(() => []);
    const entry = { expires: Date.now() + CACHE_MS, rows };
    pages.set(index, entry);
    void rows.then(found => {
      if (found.length === 0 && pages.get(index) === entry) entry.expires = Date.now() + 30_000;
    });
    return rows;
  }

  return async measurement => {
    if (measurement.kind !== 'statistic' || !measurement.period) return [];
    const period = normalizedPeriod(measurement.period);
    const parsed = /^(20\d{2})年(?:\d{1,2}-)?(1[0-2]|[1-9])月$/.exec(period);
    const phrases = [measurement.denominator ?? '', measurement.subject]
      .map(value => value.replace(/^(?:国内|我国|全国|中国)/, '').replace(/\s+/g, ''))
      .filter(value => value.length >= 5);
    if (!parsed || phrases.length === 0) return [];
    const earliest = parsed[1] + '-' + parsed[2]!.padStart(2, '0') + '-01';
    const endMonth = parsed[1] + '年' + parsed[2] + '月';
    const candidates = new Map<string, { result: SearchResult; score: number }>();
    for (let offset = 0; offset < MAX_PAGES; offset += PAGE_BATCH) {
      const rows = (await Promise.all(Array.from({ length: PAGE_BATCH }, (_, i) => pageRows(offset + i)))).flat();
      for (const result of rows) {
        const title = normalizedPeriod(result.title);
        if ((!title.includes(period) && !title.includes(endMonth)) || (result.publishedAt ?? '') < earliest) continue;
        const score = Math.max(...phrases.map(phrase => reportRelevance(title, phrase)));
        if (score > 0) candidates.set(result.url, { result, score });
      }
      if (candidates.size >= 4 || rows.some(row => row.publishedAt && row.publishedAt < earliest)) break;
    }
    return [...candidates.values()].sort((a, b) => b.score - a.score)
      .slice(0, 3).map(candidate => candidate.result);
  };
}
