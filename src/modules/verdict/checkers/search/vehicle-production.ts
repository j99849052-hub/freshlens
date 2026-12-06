import { matchingMeasurement, nationalProductionProduct, type Measurement } from '../../../../core/measurement.ts';
import type { ProductionRecord } from './annual-production.ts';
import { htmlToText } from './page-text.ts';

const ORIGIN = 'https://www.miit.gov.cn';
const CATEGORY = '/gxsj/tjfx/zbgy/qc/';
const LIST_ENDPOINT = '/api-gateway/jpaas-publish-server/front/page/build/unit';
const LIST_KEYS = ['webId', 'pageId', 'tplSetId', 'parseType', 'pageType', 'tagId'] as const;
const MAX_CATALOG_PAGES = 5;

function catalogQuery(html: string): URLSearchParams | undefined {
  const script = [...html.matchAll(/<script\b[^>]+>/gi)].find(item => item[0].includes('url="' + LIST_ENDPOINT + '"'));
  const raw = /\bqueryData="([^"]+)"/i.exec(script?.[0] ?? '')?.[1];
  if (!raw) return undefined;
  const values: Record<string, unknown> = JSON.parse(raw.replaceAll("'", '"'));
  const params = new URLSearchParams();
  for (const key of LIST_KEYS) {
    const value = values[key];
    if (typeof value !== 'string' || !value || value.length > 70) return undefined;
    params.set(key, value);
  }
  return params;
}

function reportLink(html: string, title: string): string | undefined {
  for (const item of html.matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a>/gi)) {
    if (htmlToText(item[2] ?? '') !== title) continue;
    const href = /\shref=["']([^"']+)["']/i.exec(' ' + item[1])?.[1];
    const url = href && URL.parse(href, ORIGIN);
    if (url && url.origin === ORIGIN && !url.username && !url.password &&
        url.pathname.startsWith(CATEGORY) && /^art\/20\d{2}\/art_[a-f0-9]{32}\.html$/i.test(url.pathname.slice(CATEGORY.length))) {
      return ORIGIN + url.pathname;
    }
  }
  return undefined;
}

interface VehicleReport {
  title: string;
  url: string;
  statements: string[];
}

async function readReport(year: string, month: string, fetchImpl: typeof fetch): Promise<VehicleReport | undefined> {
  const title = year + '年' + month + '月汽车工业经济运行情况';
  const signal = AbortSignal.timeout(8500);
  const get = (url: string) => fetchImpl(url, { redirect: 'error', signal });
  try {
    const index = await get(ORIGIN + CATEGORY + 'index.html');
    if (!index.ok) return undefined;
    const params = catalogQuery(await index.text());
    if (!params) return undefined;

    let pageSize = '';
    let pageCount = 1;
    let url: string | undefined;
    for (let page = 1; page <= pageCount && !url; page += 1) {
      if (page > 1) params.set('paramJson', JSON.stringify({ pageNo: page, pageSize }));
      const response = await get(ORIGIN + LIST_ENDPOINT + '?' + params);
      if (!response.ok) return undefined;
      const payload = await response.json() as { success?: boolean; data?: { html?: string } };
      const list = payload.success && payload.data?.html;
      if (typeof list !== 'string') return undefined;
      url = reportLink(list, title);
      if (page === 1 && !url) {
        const pagination = /<div\b[^>]+class=["']pagination["'][^>]*>/i.exec(list)?.[0] ?? '';
        pageSize = /\brows=["'](\d+)["']/i.exec(pagination)?.[1] ?? '';
        const count = Number(/\bcount=["'](\d+)["']/i.exec(pagination)?.[1]);
        if (Number(pageSize) > 0 && Number.isFinite(count)) {
          pageCount = Math.min(MAX_CATALOG_PAGES, Math.ceil(count / Number(pageSize)));
        }
      }
    }
    if (!url) return undefined;
    const report = await get(url);
    if (!report.ok) return undefined;
    const html = await report.text();
    if (htmlToText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '') !== title) return undefined;
    const text = htmlToText(html).normalize('NFKC');
    if (!/数据\s*(?:来自|来源(?:于)?)\s*:?\s*中国汽车工业协会/.test(text)) return undefined;

    const annualPrefix = new RegExp('^(?:' + year + '年)?(?:全年|1\\s*[-–—至]\\s*12\\s*月)\\s*,?\\s*');
    const monthlyPrefix = new RegExp('^(?:' + year + '年)?((?:1\\s*[-–—至]\\s*)?' + month + '\\s*月)\\s*,?\\s*');
    const statements = text.split(/[。\n]/).flatMap(line => {
      const statement = line.trim();
      const period = monthlyPrefix.exec(statement);
      const datePrefixes = month === '12' && annualPrefix.test(statement)
        ? [[year + '年', annualPrefix]] as const : [];
      const dated = period
        ? [...datePrefixes, [year + '年' + period[1], monthlyPrefix] as const] : datePrefixes;
      return dated.map(([date, prefix]) => date + '中国' +
        statement.replace(prefix, '').replace(/^(?:我国|中国|全国)/, '')
          .replace(/产销(?=\s*分别)/, '产销量')
          .replace(/[,;]\s*新能源汽车新车销量(?:达到|占)汽车新车总销量的(?=\s*\d)/g, ',中国新能源汽车市场渗透率为'));
    });
    return { title, url, statements };
  } catch {
    return undefined;
  }
}

/** A report covers several related measures. Keep the document shared across concurrent claims. */
export function createVehicleReportReader(fetchImpl: typeof fetch = fetch) {
  const reports = new Map<string, { at: number; promise: Promise<VehicleReport | undefined> }>();
  return async (measurement: Measurement): Promise<ProductionRecord | undefined> => {
    if (measurement.kind === 'production' && measurement.baseUnit !== '辆') return undefined;
    const year = measurement.year;
    const product = measurement.kind === 'production' ? nationalProductionProduct(measurement)
      : measurement.kind === 'statistic' && /^(产量|销量|产量同比|销量同比|市场份额|市场渗透率)$/.test(measurement.label)
        ? /^(?:中国|全国|我国|国内)(.+)$/.exec(measurement.subject.replace(/\s+/g, ''))?.[1]
        : undefined;
    if (!product || !year || !/(?:汽车|乘用车|商用车)$/.test(product)) return undefined;
    const month = measurement.period
      ? /^(20\d{2})年(?:1-)?(1[0-2]|[1-9])月$/.exec(measurement.period)
      : undefined;
    if (measurement.period && month?.[1] !== year) return undefined;
    const reportMonth = month?.[2] ?? '12';
    const reportKey = year + '-' + reportMonth;

    let entry = reports.get(reportKey);
    if (!entry || Date.now() - entry.at > 15 * 60_000) {
      if (reports.size >= 12) {
        const oldest = reports.keys().next().value;
        if (oldest !== undefined) reports.delete(oldest);
      }
      entry = { at: Date.now(), promise: readReport(year, reportMonth, fetchImpl) };
      reports.set(reportKey, entry);
    }
    const report = await entry.promise;
    if (!report) {
      if (reports.get(reportKey) === entry) reports.delete(reportKey);
      return undefined;
    }

    const records = new Map<number, ProductionRecord>();
    for (const statement of report.statements) {
      const fact = matchingMeasurement(statement, { ...measurement, subject: '中国' + product });
      if (!fact) continue;
      const periodLabel = measurement.period ?? year + '年全年';
      const metricLabel = fact.label === '市场渗透率' ? '新车销量占全部汽车新车销量' : fact.label;
      records.set(fact.value, {
        title: report.title, url: report.url, quantity: fact.quantity, value: fact.value, scope: 'association',
        snippet: periodLabel + ' · 中国汽车工业协会行业总量 · ' + product + metricLabel + ' ' + fact.quantity,
      });
    }
    return records.size === 1 ? [...records.values()][0] : undefined;
  };
}

export function readVehicleProduction(measurement: Measurement, fetchImpl: typeof fetch = fetch): Promise<ProductionRecord | undefined> {
  return createVehicleReportReader(fetchImpl)(measurement);
}
