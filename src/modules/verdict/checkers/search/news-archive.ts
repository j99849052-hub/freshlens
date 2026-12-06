import type { SearchResult } from './bing-rss.ts';
import { htmlToText } from './page-text.ts';
import { readPublicHtml } from './public-page-request.ts';

interface NewsCatalog {
  name: string;
  indexUrl: string;
  domain: string;
}

const CATALOGS: readonly NewsCatalog[] = [
  { name: '中国天气网', indexUrl: 'https://hainan.weather.com.cn/zyqxxx/', domain: 'weather.com.cn' },
  { name: '新华网', indexUrl: 'https://www.news.cn/', domain: 'news.cn' },
];
const INDEX_TTL_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface NewsArchiveQuery {
  headline: string;
  nearbyText?: string;
}

export type NewsArchiveSearch = (query: NewsArchiveQuery) => Promise<SearchResult[]>;

function headlineKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function headlineLead(value: string): string {
  const text = value.trim().replace(/^(?:如何|怎么|怎样)(?:看待|评价|看|理解)\s*/, '');
  return headlineKey(text.split(/[，,。！？?!；;｜|]/)[0] ?? '');
}

function readIndexLinks(html: string, catalog: NewsCatalog): SearchResult[] {
  const markup = html.replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const anchor of markup.matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a>/gi)) {
    const attributes = anchor[1] ?? '';
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1]?.replace(/&amp;/g, '&');
    const title = htmlToText(anchor[2] ?? '') || htmlToText(/\btitle\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1] ?? '');
    const url = href && URL.parse(href, catalog.indexUrl);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || url.search ||
        (url.hostname !== catalog.domain && !url.hostname.endsWith('.' + catalog.domain)) ||
        headlineKey(title).length < 10) continue;
    url.protocol = 'https:';
    url.hash = '';
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    results.push({ url: url.href, title: title.slice(0, 180), snippet: '' });
  }
  return results;
}

/** A small set of publishers' continuously updated public indexes, scoped by headline. */
export function createNewsArchiveSearch(options: {
  catalogs?: readonly NewsCatalog[];
  readIndex?: (url: string) => Promise<string | undefined>;
} = {}): NewsArchiveSearch {
  const catalogs = options.catalogs ?? CATALOGS;
  const readIndex = options.readIndex ?? readPublicHtml;
  const cache = new Map<string, { expiresAt: number; request: Promise<SearchResult[]> }>();
  function links(catalog: NewsCatalog): Promise<SearchResult[]> {
    const cached = cache.get(catalog.indexUrl);
    if (cached && Date.now() < cached.expiresAt) return cached.request;
    const request = readIndex(catalog.indexUrl).then(
      html => html ? readIndexLinks(html, catalog) : [],
    ).catch(() => []);
    cache.set(catalog.indexUrl, { expiresAt: Date.now() + INDEX_TTL_MS, request });
    return request;
  }
  return async ({ headline, nearbyText }) => {
    const lead = headlineLead(headline);
    if (lead.length < 10 || lead.length > 80) return [];
    const sourceHint = (nearbyText ?? '').replaceAll('新华社', '新华网');
    const ordered = [...catalogs].sort((a, b) =>
      Number(sourceHint.includes(b.name)) - Number(sourceHint.includes(a.name)));
    const results = await Promise.all(ordered.map(links));
    return results.flat().filter(item => {
      const title = headlineKey(item.title);
      return title.includes(lead) || (title.length >= 12 && lead.includes(title));
    }).slice(0, 2);
  };
}

export function chinaCalendarDay(timestamp: number): string | undefined {
  return Number.isFinite(timestamp) ? new Date(timestamp + 8 * 60 * 60_000).toISOString().slice(0, 10) : undefined;
}

function calendarDay(year: string, month: string, day: string): string | undefined {
  const iso = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
  const timestamp = Date.parse(iso);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === iso ? iso : undefined;
}

export function recentEventDay(markers: readonly string[], publication: string | undefined, now: Date): string | undefined {
  const days = markers.filter(marker => marker.endsWith('日')).map(marker => {
    const parts = /^(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日$/.exec(marker);
    const year = parts?.[1] ?? publication?.slice(0, 4);
    return parts && year ? calendarDay(year, parts[2]!, parts[3]!) : undefined;
  });
  const event = days[0];
  if (!event || days.some(day => day !== event)) return undefined;
  const today = chinaCalendarDay(now.getTime());
  const age = today ? Date.parse(today) - Date.parse(event) : NaN;
  return age >= 0 && age <= 7 * DAY_MS ? event : undefined;
}

export function archivedPublicationDay(result: SearchResult, text: string): string | undefined {
  const lines = text.slice(0, 2400).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const heading = lines.findIndex(line => headlineKey(line).includes(headlineKey(result.title)));
  const header = heading === -1 ? lines.slice(0, 12) : lines.slice(Math.max(0, heading - 3), heading + 7);
  const stamp = header.map(line => /^(?:(?:发布时间|发布日期|发稿时间|时间)\s*[:：]?\s*)?(20\d{2})[年./-](\d{1,2})[月./-](\d{1,2})(?=[日\sT]|$)/.exec(line))
    .find(match => match !== null);
  const path = URL.parse(result.url)?.pathname.match(/\/(20\d{2})(\d{2})(\d{2})\//);
  const headerDay = stamp && calendarDay(stamp[1]!, stamp[2]!, stamp[3]!);
  const pathDay = path && calendarDay(path[1]!, path[2]!, path[3]!);
  if (headerDay && pathDay && headerDay !== pathDay) return undefined;
  return headerDay ?? pathDay ?? undefined;
}
