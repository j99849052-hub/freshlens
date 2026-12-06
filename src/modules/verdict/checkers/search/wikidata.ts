import type { SearchResult } from './bing-rss.ts';
import { STANDARD_PRESSURE, type Measurement } from '../../../../core/measurement.ts';

const EVENT_PROPERTIES = [
  { pattern: /^发射/, property: 'P619', label: '发射日期' },
  { pattern: /^开幕/, property: 'P580', label: '开始日期' },
  { pattern: /^(?:正式)?(?:开园|开业|开馆)/, property: 'P1619', label: '正式开放日期' },
  { pattern: /^(?:被)?列入[《「“]?世界遗产名录/, property: 'P1435', label: '列入世界遗产的时间' },
] as const;

type EventProperty = (typeof EVENT_PROPERTIES)[number];
export type WikidataEvent = Pick<EventProperty, 'property' | 'label'> & { subject: string };

export function wikidataEvent(text: string): WikidataEvent | undefined {
  const sentence = /^([^，,。！？；]{2,36}?)\s*于\s*20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*(.+)/.exec(text.trim());
  if (!sentence?.[1] || !sentence[2] || /(?:早已|已|将|可|定|原定)$/.test(sentence[1].trim())) return undefined;
  const event = EVENT_PROPERTIES.find(item => item.pattern.test(sentence[2] ?? ''));
  return event && { subject: sentence[1].trim(), property: event.property, label: event.label };
}

interface Snak {
  datavalue?: { value?: {
    id?: string; time?: string; precision?: number; calendarmodel?: string; amount?: string; unit?: string;
  } };
}

interface Statement {
  rank?: string;
  mainsnak?: Snak;
  qualifiers?: Record<string, Snak[]>;
}

async function readWikidataStatements(subjectText: string, property: string, allowMultiple: boolean, fetchImpl: typeof fetch) {
  const signal = AbortSignal.timeout(4500);
  const api = async (params: Record<string, string>) => {
    const url = 'https://www.wikidata.org/w/api.php?' + new URLSearchParams({ format: 'json', ...params });
    const response = await fetchImpl(url, {
      signal,
      headers: { 'User-Agent': 'FreshLens/0.8 (educational source verification)' },
    });
    if (!response.ok) throw new Error('Wikidata HTTP ' + response.status);
    return response.json();
  };

  try {
    const results = await api({
      action: 'wbsearchentities', search: subjectText, language: 'zh', uselang: 'zh', limit: '6',
    }) as { search?: { id: string; label?: string; match?: { text?: string } }[] };
    const normalize = (value?: string) => (value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const subject = normalize(subjectText);
    const ids = [...new Set(results.search?.filter(item =>
      /^Q\d+$/.test(item.id) &&
      [item.label, item.match?.text].some(value => normalize(value) === subject),
    ).map(item => item.id))];
    if (!ids.length || (!allowMultiple && ids.length !== 1)) return [];

    const entity = await api({ action: 'wbgetentities', ids: ids.join('|'), props: 'claims' }) as {
      entities?: Record<string, { claims?: Record<string, Statement[]> }>;
    };
    return ids.map(id => ({
      id,
      statements: (entity.entities?.[id]?.claims?.[property] ?? []).filter(item => item.rank !== 'deprecated'),
    }));
  } catch {
    return [];
  }
}

function preferredStatements(statements: Statement[]): Statement[] {
  const preferred = statements.filter(item => item.rank === 'preferred');
  return preferred.length > 0 ? preferred : statements;
}

/** Search labels and aliases, then read only the property that describes the stated event. */
export async function readWikidataEvent(
  event: WikidataEvent,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchResult | undefined> {
  const [entity] = await readWikidataStatements(event.subject, event.property, false, fetchImpl);
  if (!entity) return undefined;
  const statements = entity.statements.filter(item =>
    event.property !== 'P1435' || item.mainsnak?.datavalue?.value?.id === 'Q9259');
  const dates = new Set(preferredStatements(statements).flatMap(item => {
    const snaks = event.property === 'P1435' ? item.qualifiers?.P580 ?? [] : [item.mainsnak];
    return snaks.map(readDate).filter((date): date is string => date !== undefined);
  }));
  const [date] = dates;
  if (dates.size !== 1 || !date) return undefined;
  return {
    title: event.subject + '（维基数据）',
    url: 'https://www.wikidata.org/wiki/' + entity.id + '#' + event.property,
    snippet: event.label + '：' + date,
  };
}

const LENGTH_UNITS: Readonly<Record<string, string>> = { Q828224: '公里', Q11573: '米' };
const CELSIUS_UNITS: Readonly<Record<string, string>> = { Q25267: '摄氏度' };
const KPA_UNITS: Readonly<Record<string, string>> = { Q21064807: '千帕' };

export async function readWikidataMeasurement(
  measurement: Measurement,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchResult | undefined> {
  // An undated property cannot verify a value stated for a particular year.
  if (measurement.year) return undefined;
  const isLength = measurement.kind === 'length';
  if (!isLength && (measurement.kind !== 'boilingPoint' || measurement.condition !== STANDARD_PRESSURE)) return undefined;
  const property = isLength ? 'P2043' : 'P2102';
  const entities = await readWikidataStatements(measurement.subject, property, !isLength, fetchImpl);
  const matches = entities.flatMap(entity => {
    const values = new Set(preferredStatements(entity.statements).flatMap(statement => {
      if (isLength && Object.keys(statement.qualifiers ?? {}).length > 0) return [];
      if (!isLength && !(statement.qualifiers?.P2077 ?? []).some(pressure =>
        readQuantity(pressure, KPA_UNITS) === '101.325千帕')) return [];
      const value = readQuantity(statement.mainsnak, isLength ? LENGTH_UNITS : CELSIUS_UNITS);
      return value ? [value] : [];
    }));
    const [value] = values;
    return values.size === 1 && value ? [{ id: entity.id, value }] : [];
  });
  const [match] = matches;
  if (matches.length !== 1 || !match) return undefined;
  return {
    title: measurement.subject + '（维基数据）',
    url: 'https://www.wikidata.org/wiki/' + match.id + '#' + property,
    snippet: measurement.label + '：' + match.value + (isLength ? '' : '（101.325千帕，标准大气压）'),
  };
}

function readQuantity(snak: Snak | undefined, units: Readonly<Record<string, string>>): string | undefined {
  const value = snak?.datavalue?.value;
  const id = value?.unit?.match(/\/(Q\d+)$/)?.[1];
  const unit = id ? units[id] : undefined;
  const amount = value?.amount;
  return unit && amount && /^[+-]?\d+(?:\.\d+)?$/.test(amount)
    ? amount.replace(/^\+/, '') + unit
    : undefined;
}

function readDate(snak?: Snak): string | undefined {
  const value = snak?.datavalue?.value;
  if (!value?.time || !value.precision || value.precision < 9 ||
      !value.calendarmodel?.endsWith('/Q1985727')) return undefined;
  const match = /^\+(\d{4})-(\d{2})-(\d{2})T/.exec(value.time);
  if (!match) return undefined;
  const [, year, month, day] = match;
  if (value.precision === 9) return year + '年';
  if (!Number(month)) return undefined;
  if (value.precision === 10) return year + '年' + Number(month) + '月';
  return Number(day) ? year + '年' + Number(month) + '月' + Number(day) + '日' : undefined;
}
