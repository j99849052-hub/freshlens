import { measurementIn, nationalProductionProduct, type Measurement, type ProductionScope } from '../../../../core/measurement.ts';
import type { SearchResult } from './bing-rss.ts';
import { htmlToText } from './page-text.ts';

const DIRECTORY = 'https://www.stats.gov.cn/sj/tjgb/ndtjgb/qgndtjgb/';
const STATS_ORIGIN = new URL(DIRECTORY).origin;

interface ProductionRow {
  snippet: string;
  quantity: string;
  value: number;
  scope: ProductionScope;
}
export type ProductionRecord = SearchResult & ProductionRow;

function compact(html: string): string {
  return htmlToText(html).normalize('NFKC').replace(/\s+/g, '');
}

function reportLinks(html: string): Map<string, Set<string>> {
  const links = new Map<string, Set<string>>();
  for (const link of html.matchAll(/<a\b[^>]*?\shref=["']([^"']+)["'][^>]*>\s*(20\d{2})年\s*<\/a>/gi)) {
    const [, href, year] = link;
    if (!href || !year) continue;
    const url = URL.parse(href, DIRECTORY);
    if (url?.origin !== STATS_ORIGIN || url.username || url.password ||
        !/^\/(?:sj|tjsj)\/(?:zxfb|tjgb)\/[\w/]*t\d{8}_\d+\.html$/.test(url.pathname)) continue;
    const urls = links.get(year) ?? new Set<string>();
    urls.add(STATS_ORIGIN + url.pathname);
    links.set(year, urls);
  }
  return links;
}

function productionRow(html: string, year: string, product: string, measurement: Measurement): ProductionRow | undefined {
  const candidates = new Map<string, ProductionRow>();
  for (const table of html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    // The caption precedes the table as a paragraph in the bureau's reports.
    const preceding = compact(html.slice(Math.max(0, table.index - 2200), table.index)).slice(-200);
    const caption = [...preceding.matchAll(/(20\d{2})年(规模以上工业主要产品产量|主要工业产品产量)/g)].at(-1);
    if (caption?.[1] !== year) continue;
    const rows = [...table[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(row =>
      [...(row[1] ?? '').matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(cell => compact(cell[1] ?? '')));
    const headings = rows[0] ?? [];
    const productColumn = headings.indexOf('产品名称');
    const unitColumn = headings.indexOf('单位');
    const productionColumn = headings.indexOf('产量');
    if ([productColumn, unitColumn, productionColumn].includes(-1)) continue;
    for (const row of rows.slice(1)) {
      if (row.length !== headings.length || row[productColumn]?.replace(/^其中:/, '') !== product) continue;
      const amount = row[productionColumn] ?? '';
      const unit = row[unitColumn] ?? '';
      if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(amount) || !unit) continue;
      const parsed = measurementIn(year + '年中国' + product + '产量为' + amount + unit);
      if (parsed?.baseUnit === measurement.baseUnit && parsed.quantity === amount + unit) {
        const snippet = year + '年' + caption[2] + ' · ' + product + '产量 ' + parsed.quantity;
        candidates.set(snippet, {
          snippet, quantity: parsed.quantity, value: parsed.value,
          scope: caption[2]?.startsWith('规模以上工业') ? 'above-scale' : 'bulletin',
        });
      }
    }
  }
  return candidates.size === 1 ? [...candidates.values()][0] : undefined;
}

/** Use the bulletin archive for national production, keeping the scope from the table caption. */
export async function readAnnualProduction(
  measurement: Measurement,
  fetchImpl: typeof fetch = fetch,
): Promise<ProductionRecord | undefined> {
  const year = measurement.year;
  const product = nationalProductionProduct(measurement);
  if (!year || !product) return undefined;

  const readPage = async (url: string) => {
    const result = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(5500) });
    return result.ok ? await result.text() : '';
  };
  try {
    let links = reportLinks(await readPage(DIRECTORY));
    const oldest = [...links.keys()].sort()[0];
    if (!links.has(year) && oldest && year < oldest) {
      links = reportLinks(await readPage(DIRECTORY + 'index_1.html'));
    }
    const urls = links.get(year);
    const [url] = urls ?? [];
    if (urls?.size !== 1 || !url) return undefined;
    const html = await readPage(url);
    const title = htmlToText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
    if (!title.replace(/\s+/g, '').includes(year + '年国民经济和社会发展统计公报')) return undefined;
    const row = productionRow(html, year, product, measurement);
    return row ? { title, url, ...row } : undefined;
  } catch {
    return undefined;
  }
}
