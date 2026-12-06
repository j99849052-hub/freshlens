import type { SearchResult } from './bing-rss.ts';
import { htmlToText } from './page-text.ts';
import { readPublicHtml } from './public-page-request.ts';

const EXAM_INDEXES = ['https://cet.neea.edu.cn/html1/category/16093/1124-1.htm'];
const EXHIBITION_INDEXES = ['/exhibition', '/exhibitionwill', '/exhibitionpast']
  .map(path => 'https://www.museumofartpd.org.cn' + path);
const CACHE_MS = 15 * 60_000;
const MD = '(\\d{1,2})月(\\d{1,2})日';
const ISO_DAY = '(20\\d{2})-(\\d{1,2})-(\\d{1,2})';
const EXHIBITION_DATES = new RegExp('^\\s*' + ISO_DAY + '\\s*[-—–~至]\\s*' + ISO_DAY + '(?!\\d)');
const CLOCK_RANGE = /^(\d{1,2}:\d{2})\s*[-—–~至]\s*(\d{1,2}:\d{2})$/;

export interface ScheduleArchiveRequest {
  headline: string;
  text: string;
  dates: readonly string[];
  clocks: readonly string[];
}

export type ScheduleArchiveSearch = (request: ScheduleArchiveRequest) => Promise<SearchResult[] | undefined>;

function plain(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function labelKey(text: string): string {
  return text.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

function articleLinks(html: string, indexUrl: string, accepts: (url: URL) => boolean): SearchResult[] {
  const index = new URL(indexUrl);
  const results: SearchResult[] = [];
  const markup = html.replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  for (const match of markup.matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a>/gi)) {
    const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(' ' + match[1])?.[1]?.replaceAll('&amp;', '&');
    const url = href && URL.parse(href, index);
    if (!url || url.origin !== index.origin || url.username || url.password || !accepts(url)) continue;
    const [title, ...details] = htmlToText(match[2] ?? '').split(/\r?\n/).map(plain).filter(Boolean);
    if (!title) continue;
    url.hash = '';
    results.push({ title, url: url.href, snippet: details.join(' ') });
  }
  return results;
}

function exhibitionDays(text: string): string[] {
  const match = EXHIBITION_DATES.exec(text);
  if (!match) return [];
  return [match.slice(1, 4), match.slice(4, 7)]
    .map(([year, month, day]) => `${year}年${Number(month)}月${Number(day)}日`);
}

function exhibitExcerpt(html: string, title: string, dates: readonly string[]): string | undefined {
  const lines = htmlToText(html).split(/\r?\n/).map(plain).filter(Boolean);
  const heading = lines.findIndex(line => labelKey(line) === labelKey(title));
  if (heading < 0) return undefined;
  const range = lines.slice(heading + 1, heading + 3).join(' ');
  const actual = exhibitionDays(range);
  return actual.length === 2 && dates.every((day, index) => day === actual[index])
    ? `${title} · 展期 ${actual.join('至')}` : undefined;
}

function examExcerpt(html: string, level: string, monthDay: string, fullDay: string, request: ScheduleArchiveRequest): string | undefined {
  for (const table of html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    const rows = [...table[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(row =>
      [...(row[1] ?? '').matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(cell => plain(htmlToText(cell[1] ?? ''))));
    const header = rows[0]?.join(' ') ?? '';
    if (!header.includes('考试种类') || !header.includes('考试时间') ||
        ![...header.matchAll(new RegExp(MD, 'g'))].some(date => `${Number(date[1])}月${Number(date[2])}日` === monthDay)) continue;
    for (const row of rows.slice(1)) {
      const course = row.find(cell => cell.startsWith(`英语${level}级考试`));
      const clock = row.map(cell => CLOCK_RANGE.exec(cell)).find(match => match !== null);
      if (!course || !clock) continue;
      const [start, end] = clock.slice(1).map(value => value.replace(/^0(?=\d:)/, ''));
      const allowed = request.clocks.length === 1
        ? /开考|开始/.test(request.text) ? [start] : /结束|收卷/.test(request.text) ? [end] : []
        : [start, end];
      if (!request.clocks.every((time, index) => allowed[index] === time)) continue;
      return `${fullDay} · ${course}（笔试） · ${start}–${end}`;
    }
  }
  return undefined;
}

export function createScheduleArchiveSearch(
  readHtml: (url: string) => Promise<string | undefined> = readPublicHtml,
): ScheduleArchiveSearch {
  const pages = new Map<string, { expires: number; result: Promise<string | undefined> }>();
  function page(url: string) {
    const cached = pages.get(url);
    if (cached && Date.now() < cached.expires) return cached.result;
    const result = readHtml(url).catch(() => undefined);
    const entry = { expires: Date.now() + CACHE_MS, result };
    if (pages.size >= 30) pages.delete(pages.keys().next().value!);
    pages.set(url, entry);
    void result.then(html => { if (!html && pages.get(url) === entry) entry.expires = Date.now() + 30_000; });
    return result;
  }

  async function candidates(indexes: readonly string[], accepts: (url: URL) => boolean): Promise<SearchResult[]> {
    const listings = await Promise.all(indexes.map(async url => articleLinks((await page(url)) ?? '', url, accepts)));
    return [...new Map(listings.flat().map(item => [item.url, item])).values()];
  }

  return async request => {
    const heading = labelKey(request.headline);
    if (request.dates.length === 2 && request.clocks.length === 0 &&
        heading.includes('浦东美术馆') && /展期|展出|展览|开展/.test(request.text)) {
      const exhibits = await candidates(EXHIBITION_INDEXES, url =>
        url.pathname === '/exhibitiondetail' && /^\?id=\d+$/.test(url.search));
      const match = exhibits.filter(item => labelKey(item.title).length >= 4 && heading.includes(labelKey(item.title)) &&
        exhibitionDays(item.snippet).join() === request.dates.join());
      const item = match[0];
      if (!item || match.length !== 1) return [];
      const snippet = exhibitExcerpt((await page(item.url)) ?? '', item.title, request.dates);
      return snippet ? [{ ...item, snippet }] : [];
    }

    const namedExam = /英语\s*([四六])\s*级|\bCET[- ]?([46])\b/i.exec(plain(request.text));
    const day = new RegExp('^(20\\d{2})年' + MD + '$').exec(request.dates[0] ?? '');
    if (!namedExam || !day || request.dates.length !== 1 || !/笔试|开考/.test(request.text) ||
        /口试|口语|报名|缴费|准考证|成绩|模拟|补考|入场/.test(request.text)) return undefined;
    const level = namedExam[1] ?? (namedExam[2] === '4' ? '四' : '六');
    const year = day[1]!;
    const monthDay = `${Number(day[2])}月${Number(day[3])}日`;
    const term = Number(day[2]) <= 6 ? '上半年' : '下半年';
    const notices = await candidates(EXAM_INDEXES, url => /^\/html1\/report\/\d{4}\/\d+(?:-\d+)?\.htm$/.test(url.pathname) && !url.search);
    const termNotices = notices.filter(item => item.title.startsWith(year + '年' + term) &&
      /英语四、六级考试.*(?:报名|考试安排)/.test(item.title)).slice(0, 3);
    const matches = await Promise.all(termNotices.map(async item => {
      const body = (await page(item.url)) ?? '';
      const snippet = examExcerpt(body, level, monthDay, request.dates[0]!, request);
      return snippet ? { ...item, snippet } : undefined;
    }));
    return matches.filter(item => item !== undefined);
  };
}
