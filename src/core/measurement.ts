const NUMBER = /[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/;
const PRODUCTION_SCALES = Object.fromEntries(
  ['辆', '吨', '台', '部', '套', '块', '个'].flatMap(unit => [[unit, 0], ['万' + unit, 4], ['亿' + unit, 8]]),
);
const UNIT_SCALES = {
  length: { 公里: 3, 千米: 3, km: 3, 米: 0, m: 0 },
  boilingPoint: { 摄氏度: 0, '°c': 0 },
  production: PRODUCTION_SCALES,
} as const;

const METRICS = [
  { kind: 'length', label: '长度', pattern: /全长|总长|长度/ },
  { kind: 'boilingPoint', label: '沸点', pattern: /沸点/ },
  { kind: 'production', label: '产量', pattern: /产销量\s*分别|产量/ },
] as const;

export const STANDARD_PRESSURE = '标准大气压';
const PRESSURE_CLAUSE = /^在?([^，,]{1,28}?)下\s*[,，]?\s*/;
const YEAR_PREFIX = /^(20\d{2})\s*年(?:全年|度)?\s*[,，]?\s*/;
const ATTRIBUTION = /^[^,，]{1,38}(?:显示|统计|指出|公布|称)\s*[,，]\s*(?=20\d{2}\s*年)/;
const ASSOCIATION_ATTRIBUTION = /^(?:据|根据)?(?:中国汽车工业协会|中汽协)(?:统计数据|数据显示|发布的数据|数据|统计)\s*[,，]\s*(?=20\d{2}\s*年)/;
const BULLETIN_ATTRIBUTION = /^(?:据|根据)?国家统计局(?:发布的|的)?(?:年度)?统计公报\s*[,，]\s*(?=20\d{2}\s*年)/;
const ABOVE_SCALE_ATTRIBUTION = /^(?:按|以)(?:国家统计局)?规模以上工业(?:统计口径|口径(?:统计)?|统计)\s*[,，]\s*(?=20\d{2}\s*年)/;
const METRIC_JOIN = '(?:\\s*[:：=]\\s*|\\s*(?:大约为|约为|大约|为约|约|为|是|达到|达|完成)\\s*)?';

type Kind = keyof typeof UNIT_SCALES | 'statistic';
export type ProductionScope = 'association' | 'above-scale' | 'bulletin';
export interface Measurement {
  kind: Kind;
  label: string;
  subject: string;
  year?: string;
  period?: string;
  condition?: string;
  statisticalScope?: string;
  denominator?: string;
  quantity: string;
  baseUnit: string;
  productionScope?: ProductionScope;
  value: number;
  excerpt: string;
}

const PATTERNS = METRICS.map(metric => {
  const scales: Readonly<Record<string, number>> = UNIT_SCALES[metric.kind];
  const units = Object.keys(scales).join('|');
  const pattern = new RegExp(
    '^(.{1,95}?)\\s*(' + metric.pattern.source + ')' + METRIC_JOIN +
    '(' + NUMBER.source + ')\\s*(' + units + ')(?![a-z0-9])', 'i',
  );
  return { ...metric, pattern, scales };
});

function normalizeSubject(text: string, chineseGovernmentSource: boolean): string {
  const subject = text.toLowerCase().replace(/[“”「」《》\s]/g, '');
  return chineseGovernmentSource ? subject.replace(/^(?:我国|全国|国内)/, '中国') : subject;
}

function normalizePressure(text: string): string {
  const compact = text.replace(/\s+/g, '').toLowerCase();
  return /^(?:(?:1(?:个)?|一个)?标准(?:大)?气压|常压|101\.325(?:kpa|千帕))$/.test(compact)
    ? STANDARD_PRESSURE
    : compact;
}

function singleMeasurementIn(text: string): Measurement | undefined {
  const original = text.normalize('NFKC').trim();
  const normalized = original
    .replace(ASSOCIATION_ATTRIBUTION, '')
    .replace(BULLETIN_ATTRIBUTION, '')
    .replace(ABOVE_SCALE_ATTRIBUTION, '')
    .replace(ATTRIBUTION, '');
  for (const metric of PATTERNS) {
    const match = metric.pattern.exec(normalized);
    if (!match?.[1] || !match[2] || !match[3] || !match[4]) continue;
    const rawPrefix = match[1];
    const metricText = match[2];
    const amount = match[3];
    const unit = match[4];
    const suffix = normalized.slice(match[0].length);
    if (/^\s*(?:以上|以下|以内|左右至|起步|起算|每|\/|[~～—至到-]\s*[+-]?\d)/.test(suffix)) continue;
    if (/产销量/.test(metricText) && !/^\s*(?:和|及|、)\s*\d/.test(suffix)) continue;

    const pressure = metric.kind === 'boilingPoint' ? PRESSURE_CLAUSE.exec(rawPrefix) : null;
    const prefix = pressure ? rawPrefix.slice(pressure[0].length) : rawPrefix;
    const year = YEAR_PREFIX.exec(prefix.trim());
    const name = (year ? prefix.trim().slice(year[0].length) : prefix).trim().replace(/的$/, '');
    if (!name || /[,，]|推荐的|^(?:这[条座种个]|该|其|此)|(?:预计|可能|至少|不超过|不到|仅|多于|少于)$/.test(name)) continue;
    if (metric.kind === 'production' &&
        (!year || /^(?:[0-9一二三四五六七八九十]+(?:\s*[-—–~至到]\s*\d+)?月|第?[一二三四1-4]季度|[上下前]半年|[前三后两]+季度)/.test(name))) continue;

    const value = Number(amount.replaceAll(',', '') + 'e' + metric.scales[unit.toLowerCase()]);
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER ||
        (value < 0 && metric.kind !== 'boilingPoint')) continue;
    let productionScope: ProductionScope | undefined;
    if (metric.kind === 'production') {
      if (/^(?:(?:中国|全国|我国)\s*)?规模以上工业/.test(name) || ABOVE_SCALE_ATTRIBUTION.test(original)) {
        productionScope = 'above-scale';
      } else if (ASSOCIATION_ATTRIBUTION.test(original)) {
        productionScope = 'association';
      } else if (BULLETIN_ATTRIBUTION.test(original)) {
        productionScope = 'bulletin';
      }
    }
    return {
      kind: metric.kind, label: metric.label, subject: name,
      year: year?.[1], condition: pressure?.[1] ? normalizePressure(pressure[1]) : undefined,
      quantity: amount + unit,
      baseUnit: metric.kind === 'production' ? unit.replace(/^[万亿]/, '') : metric.kind === 'length' ? '米' : '摄氏度',
      productionScope, value, excerpt: normalized,
    };
  }
  return undefined;
}

const DATA_PERIOD = /^(20\d{2})(?:\s*年(?:\s*(?:(\d{1,2})(?:\s*[-—–~至到]\s*(\d{1,2}))?\s*月份?|全年|度))?|全年)\s*[,，]?\s*/;
const DATA_ATTRIBUTION = /(?:^|[,，])\s*(?:(?:据|根据)[^,，]{2,64}|[^,，]{1,48}(?:显示|公布|统计))[,，]\s*(?=20\d{2})/;
const DATA_SCOPE = /^按(?:照)?\s*([^,，。；;]{2,35}?)\s*口径(?:统计|计算)?\s*[,，]\s*/;
const COUNT = '(' + NUMBER.source + ')\\s*((?:万|亿)?(?:辆|吨|台|部|套|块|个))';
const RATE = '(' + NUMBER.source + ')\\s*(个百分点|%)';
const PAIRED_COUNTS = new RegExp('^(.{2,45}?)(?:产销量|产销)\\s*分别\\s*(?:完成|达到|达|为)?\\s*' + COUNT + '\\s*(?:和|及|、)\\s*' + COUNT);
const SALE = new RegExp('^(.*?)\\s*(?:累计)?(?:销售量|销量)' + METRIC_JOIN + COUNT);
const MONEY_SCALES: Readonly<Record<string, number>> = { 万亿元: 12, 亿元: 8, 万元: 4, 元: 0 };
const MONEY_TOTAL = new RegExp('^(.{2,45}?)\\s*(零售额|销售额|成交额|交易额|营业收入|营收|票房)' + METRIC_JOIN +
  '(' + NUMBER.source + ')\\s*(' + Object.keys(MONEY_SCALES).join('|') + ')\\s*$');
const SHARE = new RegExp('^(.*?)\\s*(市场渗透率|市场份额|渗透率|占比|市场占有率)\\s*(?:攀升至|提升至|增长至|下降至|降至|升至|达到|达|为|是|约)?\\s*' + RATE);
const SHARE_OF = new RegExp(
  '^(.{2,45}?)?\\s*约?占(?:到|据)?\\s*([^,，%]{2,45}?)' +
  '(?:的?(?:比重|比例)(?:为|达(?:到)?|是)?|的)?\\s*(' + NUMBER.source + ')\\s*%$',
);
const REPORTED_AMOUNT = new RegExp(
  '^(.{2,45}?)(?:\\s*(?:约为|达到|约|为|达))?\\s*' + NUMBER.source +
  '\\s*(?:万亿|亿|万)?(?:千瓦时|千瓦|元|吨|人(?:次)?|辆|台|套|件|个)$',
);
const GROWTH_ONLY = /^(?:同比|环比)?(?:增长|增加|上升|提升|提高|下降|减少)\s*\d+(?:\.\d+)?\s*(?:%|个百分点)$/;
const PAIRED_CHANGE = new RegExp('^同比\\s*(?:分别\\s*)?(增长|增加|上升|提升|下降|减少)\\s*' + RATE + '\\s*(?:和|及|、)\\s*' + RATE);
const CHANGE = new RegExp('^(?:同比|较(?:上年|(20\\d{2})年)同期|比(?:上年|(20\\d{2})年)同期)\\s*(增长|增加|上升|提升|下降|减少)\\s*' + RATE);

function statisticsIn(text: string): Measurement[] {
  const original = text.normalize('NFKC').trim();
  const leadingScope = DATA_SCOPE.exec(original)?.[1];
  const withoutScope = original.replace(DATA_SCOPE, '').replace(/[。！？!?]+$/, '');
  const attribution = DATA_PERIOD.test(withoutScope) ? null : DATA_ATTRIBUTION.exec(withoutScope);
  if (attribution && /预测|预计|预期|预估|展望/.test(attribution[0])) return [];
  const normalized = attribution ? withoutScope.slice(attribution.index + attribution[0].length) : withoutScope;
  const time = DATA_PERIOD.exec(normalized);
  if (!time?.[1]) return [];
  const year = time[1];
  const startMonth = Number(time[2]);
  const endMonth = Number(time[3] ?? time[2]);
  if (time[2] && (startMonth < 1 || endMonth > 12 || endMonth < startMonth)) return [];
  const period = time[2] ? year + '年' + startMonth + (endMonth !== startMonth ? '-' + endMonth : '') + '月' : undefined;
  const content = normalized.slice(time[0].length);
  if (/^(?:\d|截至|上半年|下半年|第?[一二三四1-4]季度|前[一二三四五六七八九十\d]+个月)/.test(content)) return [];
  const statisticalScope = (DATA_SCOPE.exec(content)?.[1] ?? leadingScope)?.trim();
  const clauses = content.replace(DATA_SCOPE, '').split(/[，]|(?<!\d),|,(?!\d)/).map(clause => clause.trim());
  const results: Measurement[] = [];
  let subject = '';
  let previousLabel = '';
  let reportedSubject = '';
  let denominator: string | undefined;
  let paired = false;
  const comparison = String(Number(year) - 1) + '年同期';
  const add = (label: string, amount: string, unit: string, kind: Kind = 'statistic', condition?: string, falling = false) => {
    if (!subject || subject.length > 45 || /预计|预测|或将|至少|不到|[：:]/.test(subject)) return;
    const scale = MONEY_SCALES[unit] ?? PRODUCTION_SCALES[unit] ?? 0;
    const numeric = Number(amount.replaceAll(',', '') + 'e' + scale);
    if (!Number.isFinite(numeric) || Math.abs(numeric) > Number.MAX_SAFE_INTEGER) return;
    const value = falling ? -Math.abs(numeric) : numeric;
    results.push({
      kind, label, subject, year, period, condition, statisticalScope, denominator, value,
      quantity: (falling && !amount.startsWith('-') ? '-' : '') + amount + unit,
      baseUnit: unit in MONEY_SCALES ? '元' : unit.replace(/^[万亿]/, ''),
      productionScope: kind === 'production' && ASSOCIATION_ATTRIBUTION.test(original.replace(/(20\d{2})全年/, '$1年全年'))
        ? 'association' : undefined,
      excerpt: original,
    });
    previousLabel = label;
  };

  for (const clause of clauses) {
    const pair = PAIRED_COUNTS.exec(clause);
    if (pair) {
      subject = pair[1]!.trim();
      reportedSubject = '';
      denominator = undefined;
      add('产量', pair[2]!, pair[3]!, period ? 'statistic' : 'production');
      add('销量', pair[4]!, pair[5]!);
      paired = true;
      continue;
    }
    const pairChange = paired ? PAIRED_CHANGE.exec(clause) : null;
    paired = false;
    if (pairChange) {
      const falling = /下降|减少/.test(pairChange[1]!);
      add('产量同比', pairChange[2]!, pairChange[3]!, 'statistic', comparison, falling);
      add('销量同比', pairChange[4]!, pairChange[5]!, 'statistic', comparison, falling);
      continue;
    }
    const sales = SALE.exec(clause);
    const money = MONEY_TOTAL.exec(clause);
    const share = SHARE.exec(clause);
    const shareOf = share ? null : SHARE_OF.exec(clause);
    if (sales) {
      subject = sales[1]!.trim() || subject;
      reportedSubject = subject ? subject + '销量' : '';
      denominator = undefined;
      add('销量', sales[2]!, sales[3]!);
    } else if (money) {
      subject = money[1]!.trim();
      const label = money[2] === '营收' ? '营业收入' : money[2]!;
      reportedSubject = subject + label;
      denominator = undefined;
      add(label, money[3]!, money[4]!);
    } else if (share && /%/.test(share[4]!)) {
      subject = share[1]!.trim() || subject;
      reportedSubject = '';
      denominator = undefined;
      const label = /渗透率/.test(share[2]!) ? '市场渗透率' : share[2] === '市场占有率' ? '市场份额' : share[2]!;
      add(label, share[3]!, '%');
    } else if (shareOf) {
      subject = shareOf[1]?.trim() || reportedSubject;
      denominator = shareOf[2]!.trim();
      add('占比', shareOf[3]!, '%');
      reportedSubject = '';
    } else {
      const change = CHANGE.exec(clause);
      const baseline = change?.[1] ?? change?.[2];
      if (change && previousLabel && (!baseline || Number(baseline) < Number(year))) {
        const basis = baseline ? baseline + '年同期' : comparison;
        add(previousLabel + (basis === comparison ? '同比' : '变化'), change[4]!, change[5]!,
          'statistic', basis, /下降|减少/.test(change[3]!));
      }
      if (!GROWTH_ONLY.test(clause)) reportedSubject = REPORTED_AMOUNT.exec(clause)?.[1]?.trim() ?? '';
      previousLabel = '';
    }
  }
  return results;
}

export function measurementsIn(text: string): Measurement[] {
  const first = singleMeasurementIn(text);
  const statistics = statisticsIn(text);
  return first ? [first, ...statistics.filter(fact => fact.kind !== first.kind || fact.label !== first.label)] : statistics;
}

export function measurementIn(text: string): Measurement | undefined {
  return measurementsIn(text)[0];
}

export function measurementAssertion(fact: Measurement): string {
  return fact.kind === 'statistic' ? fact.label + ' ' + fact.quantity : fact.quantity;
}

export function measurementForAssertion(text: string, assertion: string): Measurement | undefined {
  const facts = measurementsIn(text);
  return facts.find(fact => measurementAssertion(fact) === assertion) ?? (facts.length === 1 ? facts[0] : undefined);
}

export function nationalProductionProduct(measurement: Measurement): string | undefined {
  if (measurement.kind !== 'production') return undefined;
  const subject = measurement.subject.replace(/\s+/g, '');
  if (subject.startsWith('我国') && !measurement.productionScope) return undefined;
  return /^(?:中国|全国|我国)(?:规模以上工业)?(.+)$/.exec(subject)?.[1];
}

export function mentionsMeasurementSubject(text: string, measurement: Measurement, chineseGovernmentSource = false): boolean {
  const candidate = normalizeSubject(text.normalize('NFKC'), false);
  const subject = normalizeSubject(measurement.subject, chineseGovernmentSource);
  return candidate.includes(subject) || (chineseGovernmentSource && subject.startsWith('中国') &&
    ['我国', '全国', '国内'].some(prefix => candidate.includes(prefix + subject.slice(2))));
}

function statisticalReportLines(text: string, title: string): string[] {
  const heading = DATA_PERIOD.exec(title.normalize('NFKC').trim());
  return text.split(/\r?\n/).flatMap(paragraph => {
    let previousPeriod = '';
    return paragraph.split(/[。！？；;]+/).map(part => {
      let line = part.normalize('NFKC').trim();
      const months = /^(\d{1,2})(?:\s*[-—–~至到]\s*(\d{1,2}))?\s*月份?\s*,/.exec(line);
      if (months && heading?.[2] &&
          Number(months[2] ?? months[1]) === Number(heading[3] ?? heading[2])) {
        line = heading[1] + '年' + line;
      }
      // “其中” can inherit the immediately preceding statistic's period within this paragraph.
      if (previousPeriod && /^其中\s*,/.test(line)) line = previousPeriod + line;
      previousPeriod = DATA_PERIOD.exec(line)?.[0] ?? '';
      return line;
    });
  });
}

/** Match a complete statement in one clause, without borrowing a year or condition from a nearby claim. */
export function matchingMeasurement(text: string, original: Measurement, chineseGovernmentSource = false, sourceTitle = ''): Measurement | undefined {
  const subjectKey = (fact: Measurement) => {
    const subject = normalizeSubject(fact.subject, false);
    return normalizeSubject(subject, chineseGovernmentSource && !(fact.kind === 'statistic' && subject.startsWith('国内')));
  };
  const scopeKey = (value: string | undefined) => normalizeSubject(value ?? '', false);
  const lines = original.kind === 'statistic'
    ? statisticalReportLines(text, sourceTitle) : text.split(/[。！？；;\n]+/);
  for (const line of lines) {
    const matched = measurementsIn(line).find(fact => fact.kind === original.kind &&
      fact.label === original.label && fact.baseUnit === original.baseUnit &&
      subjectKey(fact) === subjectKey(original) &&
      scopeKey(fact.statisticalScope) === scopeKey(original.statisticalScope) &&
      scopeKey(fact.denominator) === scopeKey(original.denominator) &&
      fact.year === original.year && fact.period === original.period && fact.condition === original.condition);
    if (matched) return matched;
  }
  return undefined;
}
