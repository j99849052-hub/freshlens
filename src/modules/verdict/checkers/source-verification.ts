import type { Claim, EntityType } from '../../../core/types.ts';
import { independentSources, isSameArticle, sourcePageKey, sourceTitleKey } from '../../../core/source-url.ts';
import { mentionsQuantityLimit, quantityLimitMetrics } from '../../../core/quantity-limit.ts';
import { matchingMeasurement, measurementForAssertion, mentionsMeasurementSubject } from '../../../core/measurement.ts';
import { matchesWeeklySchedule, weeklyScheduleIn } from '../../../core/weekly-schedule.ts';
import { matchingVenueHours, venueHoursIn } from '../../../core/venue-hours.ts';
import { redactSensitive } from '../../compliance/index.ts';
import { hasSensitiveInfo } from '../../compliance/index.ts';
import type { Checker, CheckOutcome, ClaimContext, EvidenceDraft } from '../types.ts';
import type { SearchProvider, SearchResult } from './search/bing-rss.ts';
import type { ProductionRecord, readAnnualProduction } from './search/annual-production.ts';
import type { readVehicleProduction } from './search/vehicle-production.ts';
import type { StatisticalArchiveSearch } from './search/statistical-archive.ts';
import type { ScheduleArchiveSearch } from './search/schedule-archive.ts';
import { archivedPublicationDay, chinaCalendarDay, recentEventDay, type NewsArchiveSearch } from './search/news-archive.ts';
import { compoundDetails, compoundPriceDetails, detailMentions, mentionsCompoundTopic, type CompoundDetails } from './search/compound-details.ts';
import { hasDayRangeUpdateLead, matchesRelativeDayRules, ongoingDayRange, readDayRangeUpdate } from './search/day-range-update.ts';
import { classifySearchError } from './search/fallback.ts';
import { freeQueryVariants } from './search/query-variants.ts';
import { isZhihuContentPage } from './search/zhihu.ts';
import { wikidataEvent, type readWikidataEvent, type readWikidataMeasurement } from './search/wikidata.ts';
import {
  matchesWindowsLifecycleSource,
  windowsLifecycleClaim,
  type readWindowsLifecycle,
} from './search/windows-lifecycle.ts';
import type { SemanticVerifier } from './semantic/types.ts';
import {
  buildOfficialQuery,
  contextSubject,
  contextTransitLine,
  directedOfficialQueries,
  extractCity,
  extractStation,
  extractTransitLine,
  extractVenue,
  productModels,
  isLowQualityUrl,
  isOfficialUrl,
  isRelevant,
  keywordTokens,
  matchesTopicDomain,
  venueHoursSubject,
} from './search/official.ts';

export interface SourceVerificationOptions {
  secondaryWebSearch?: SearchProvider;
  /** 主搜索（付费兜底，如博查），最后才尝试 */
  primarySearch?: SearchProvider;
  /** 知乎免费额度搜索，知乎内容页优先使用 */
  zhihuSearch?: SearchProvider;
  /** 搜狗微信搜索（免费额度层），公众号文章里的本地时效信息质量较高 */
  wechatSearch?: SearchProvider;
  /** 免费聚合搜索（SearXNG/Bing RSS 等），最先尝试 */
  search?: SearchProvider;
  /** 官方门户的公告检索，用于规则更新。 */
  officialNoticeSearch?: SearchProvider;
  /** 可选的语义核验器（DeepSeek），用于判断官方来源与原文是否一致 */
  semanticVerifier?: SemanticVerifier;
  /** 可选的候选原文抓取器：摘要对不上数字/日期时，抓前几条候选的正文再比对 */
  fetchPageText?: (url: string) => Promise<string | undefined>;
  readWindowsLifecycle?: typeof readWindowsLifecycle;
  readWikidataEvent?: typeof readWikidataEvent;
  readWikidataMeasurement?: typeof readWikidataMeasurement;
  readAnnualProduction?: typeof readAnnualProduction;
  readVehicleProduction?: typeof readVehicleProduction;
  newsArchiveSearch?: NewsArchiveSearch;
  statisticalArchiveSearch?: StatisticalArchiveSearch;
  scheduleArchiveSearch?: ScheduleArchiveSearch;
  now?: () => Date;
  entityTypes?: readonly EntityType[];
  maxSources?: number;
}

/** 表示“当前状态”的时效性表述，只有这类句子才适合用年份判断过期 */
const TIME_BOUND =
  /(开始|截止|报名|生效|实施|施行|执行|到期|进行|开放|有效|申请|考试|目前|现在|最新|当前|已开放|已开始|时间|每周|每天|活动|举办|期间)/;

/** 已发生的历史事件，不应仅因年份旧而判“过期” */
const HISTORICAL_EVENT =
  /(开通|建成|成立|发布|上线|开园|开工|落成|启用|通车|开业|举办|举行|诞生|创立|投入运营)/;
const PERCENT_VALUE = /\d+(?:\.\d+)?\s*%/;
const HEADING_ANCHOR = /(广场|公园|景区|展馆|博物馆|美术馆|中心|商场|大厦|酒店|餐厅|市集|乐园|寺|山|湾|街|古镇|古村|古城|码头|机场|口岸|站|城|汇|里|坊|港|园|馆|厦|楼)/;
/** 非官方来源判绿时，至少要有 18 个月内的资料，避免一组旧文互相印证。 */
const GREEN_FRESH_WINDOW_MS = 18 * 30 * 24 * 60 * 60 * 1000;
/** 更新通道查询缓存窗口：同一 updateQuery 在窗口内无通知时不再重复查询各搜索源。 */
const UPDATE_QUERY_CACHE_MS = 30 * 60_000;
const MAX_UPDATE_PAGE_READS = 3;

function hasFreshSource(results: readonly SearchResult[], now: Date): boolean {
  return results.some((result) => {
    if (!result.publishedAt) return false;
    const time = Date.parse(result.publishedAt);
    return !Number.isNaN(time) && now.getTime() - time <= GREEN_FRESH_WINDOW_MS;
  });
}

/** 年份附近是否出现“当前状态”表述；历史叙述（2016 年开通）不算过期 */
function isTimeBoundNear(text: string, year: number): boolean {
  const token = String(year);
  let index = text.indexOf(token);
  while (index !== -1) {
    const window = text.slice(Math.max(0, index - 12), index + token.length + 12);
    if (TIME_BOUND.test(window)) return true;
    index = text.indexOf(token, index + token.length);
  }
  return false;
}

function extractYears(text: string): number[] {
  return [...text.matchAll(/20\d{2}/g)]
    .map((match) => Number(match[0]))
    .filter((year) => year >= 2000 && year <= 2100);
}

const ENGLISH_MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

function normalizeEnglishDates(text: string): string {
  const toDate = (original: string, rawMonth: string, day: string, year: string): string => {
    const monthName = rawMonth.toLowerCase();
    const month = ENGLISH_MONTHS.findIndex(name =>
      name === monthName || name.slice(0, 3) === monthName || (name === 'september' && monthName === 'sept')) + 1;
    if (!month) return original;
    const parsed = new Date(Date.UTC(Number(year), month - 1, Number(day)));
    if (parsed.getUTCMonth() !== month - 1) return original;
    return year + '年' + month + '月' + Number(day) + '日';
  };
  return text
    .replace(/\b([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(20\d{2})\b/gi, toDate)
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\.?\s+(20\d{2})\b/gi,
      (original, day: string, month: string, year: string) => toDate(original, month, day, year));
}

function dateTimeMarkers(text: string): string[] {
  return normalizeEnglishDates(text).replace(/\s+/g, '')
    .replace(/(20\d{2})-(\d{1,2})-(\d{1,2})/g, '$1年$2月$3日')
    .replace(/(\d{1,2})[时点](?:(\d{1,2})分)?/g, (_, hour: string, minute?: string) =>
      `${hour}:${(minute ?? '0').padStart(2, '0')}`)
    .replace(/：/g, ':')
    .match(/(?:20\d{2}年)?\d{1,2}月\d{1,2}日|\d{1,2}:\d{2}/g)
    ?.map(marker => marker.replace(/(^|年|月)0(\d)(?=[月日:])/g, '$1$2')) ?? [];
}

/** 把“11.20”“1/10”这类日期写法归一化，避免节假日文章里的展期被漏掉 */
function normalizeNumericDates(text: string): string {
  return text.replace(/\b(\d{1,2})[.\/](\d{1,2})\b/g, '$1月$2日');
}

const WEEKDAYS: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };

/** 把“明天/下周三/月底”等相对时间按帖子发布时间换算成具体日期 */
function relativeDateMarkers(text: string, publishedAt?: string): string[] {
  if (!publishedAt) return [];
  const parsed = new Date(publishedAt);
  if (Number.isNaN(parsed.getTime())) return [];
  const base = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
  const format = (date: Date): string =>
    `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月${date.getUTCDate()}日`;
  const addDays = (days: number): Date => {
    const date = new Date(base);
    date.setUTCDate(date.getUTCDate() + days);
    return date;
  };

  const markers: string[] = [];
  const offsets: Array<[RegExp, number]> = [
    [/大后天/, 3],
    [/后天/, 2],
    [/明天|明日/, 1],
    [/今天|今日/, 0],
  ];
  for (const [pattern, days] of offsets) {
    if (pattern.test(text)) markers.push(format(addDays(days)));
  }

  const weekdayOfBase = base.getUTCDay() || 7;
  const monday = addDays(1 - weekdayOfBase);
  for (const match of text.matchAll(/(下周|下星期|本周|这周|这星期|本星期)([一二三四五六日天])/g)) {
    const weekday = WEEKDAYS[match[2] ?? ''] ?? 1;
    const weekOffset = (match[1] ?? '').startsWith('下') ? 7 : 0;
    const target = new Date(monday);
    target.setUTCDate(monday.getUTCDate() + weekOffset + (weekday === 0 ? 6 : weekday - 1));
    markers.push(format(target));
  }

  if (/月底|月末/.test(text)) {
    const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0));
    markers.push(format(lastDay));
  }
  if (/月初/.test(text)) {
    markers.push(format(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), 1))));
  }
  return markers;
}

function sameTime(left: string, right: string): boolean {
  if (/^20\d{2}年/.test(left) && /^20\d{2}年/.test(right)) return left === right;
  return left === right ||
    left.replace(/^20\d{2}年/, '') === right.replace(/^20\d{2}年/, '');
}

const VERSIONS = /\bv?(\d+(?:\.\d+)+)(?![\w.+-])/gi;
const TENTATIVE_RELEASE = /计划|预计|拟于|将于|预览|测试版|候选版|\b(?:planned|tentative|expected|scheduled|alpha|beta|release candidate|pre-?release|preview)\b/i;

function versionsIn(text: string): string[] {
  return [...text.matchAll(VERSIONS)].map(match => match[1] ?? '');
}

function releaseDateEvidence(title: string, snippet: string, version: string, dates: string[]): string | undefined {
  const parts = snippet.split(/[。！？；\n]/).map(part => part.trim()).filter(Boolean);
  const matches = (part: string) => !TENTATIVE_RELEASE.test(part) &&
    dates.every(date => dateTimeMarkers(part).some(sourceDate => sameTime(sourceDate, date)));
  const titles = versionsIn(title);
  const titleIdentifiesRelease = titles.length > 0 && titles.every(value => value === version) &&
    !TENTATIVE_RELEASE.test(title);
  if (titleIdentifiesRelease && matches(title)) return title;
  for (const [index, part] of parts.entries()) {
    const versions = versionsIn(part);
    if (versions.length > 0 && versions.every(value => value === version)) {
      if (matches(part)) return part;
      const next = parts[index + 1] ?? '';
      if (versionsIn(next).length === 0 && matches(part + ' ' + next)) return part + ' ' + next;
    }
    if (titleIdentifiesRelease && versions.length === 0 &&
        /release\s+date|released\s+on|正式发布|发行日期|发布日期/i.test(part) && matches(part)) return part;
  }
  return undefined;
}

async function publisherRelease(
  publisher: string,
  version: string,
  readPage: (url: string) => Promise<string | undefined>,
): Promise<SearchResult | undefined> {
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version)) return undefined;
  const title = `${publisher} ${version}`;
  const url = publisher === 'Python'
    ? `https://www.python.org/downloads/release/python-${version.replaceAll('.', '')}/`
    : `https://nodejs.org/en/blog/release/v${version}`;
  const lines = (await readPage(url))?.split('\n').map(line => line.trim()) ?? [];
  const snippet = publisher === 'Python'
    ? (lines.includes(title) ? lines.find(line => /^release date:/i.test(line)) : undefined)
    : lines.find(line => /^\d{4}-\d{2}-\d{2}, Version /.test(line) && versionsIn(line)[0] === version);
  return snippet ? { title, url, snippet } : undefined;
}

function matchesExplicitTimes(result: SearchResult, claim: Claim, publishedAt?: string): boolean {
  if (claim.entityType !== 'date' && claim.entityType !== 'schedule' &&
      !(claim.entityType === 'version' && HISTORICAL_EVENT.test(claim.text))) return true;
  const claimed = [...dateTimeMarkers(claim.text), ...relativeDateMarkers(claim.text, publishedAt)];
  if (claimed.length === 0) return true;
  const version = claim.entityType === 'version' ? versionsIn(claim.assertion)[0] : undefined;
  if (version) return releaseDateEvidence(result.title, result.snippet, version, claimed) !== undefined;
  const subjects = claim.text.match(/准考证|打印|口试|笔试|报名|缴费|成绩/g) ?? [];
  return `${result.title}\n${result.snippet}`.split(/[。！？；\n]/).some(part => {
    const normalized = /(展期|日期|时间|截止|至|到|活动|开放)/.test(part)
      ? normalizeNumericDates(part)
      : part;
    const times = dateTimeMarkers(normalized);
    return claimed.every(time => times.some(sourceTime => sameTime(sourceTime, time))) &&
      subjects.every(subject => part.includes(subject));
  });
}

function noticeDateExcerpt(title: string, body: string, document: string, date: string, publication: boolean): string | undefined {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const name = normalizeQuote(document);
  const namesDocument = (line: string): boolean => normalizeQuote(line).includes(name);
  const heading = namesDocument(title) ? title : lines.slice(0, 35).find(namesDocument);
  if (!heading) return undefined;
  const label = publication ? /^(?:发布日期|发布时间)\s*[:：]/ : /^(?:印发日期|成文日期|生成日期)\s*[:：]/;
  const wanted = lines.find(line => label.test(line) && dateTimeMarkers(line).includes(date));
  if (wanted) return `${heading}\n${wanted}`;
  if (publication) return undefined;
  const signature = lines.find((line, position) => /^20\d{2}年\s*\d{1,2}月\s*\d{1,2}日$/.test(line) &&
    dateTimeMarkers(line).includes(date) && /(?:委员会|办公室|政府|局|厅|部)$/.test(lines[position - 1] ?? ''));
  return signature ? `${heading}\n成文日期：${signature}` : undefined;
}

function normalizeQuote(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function quoteParts(text: string): string[] {
  return text.split(/[，,。！？；;、\n]/).map(part => part.trim()).filter(part => normalizeQuote(part).length >= 10);
}

function matchesQuote(result: SearchResult, text: string): boolean {
  const fields = [result.title, result.snippet].map(normalizeQuote);
  return quoteParts(text).some(part => {
    const quote = normalizeQuote(part);
    const fragments = quote.length <= 16 ? [quote] : [quote.slice(0, 16), quote.slice(-16)];
    return fragments.some(fragment => fields.some(field => field.includes(fragment)));
  });
}

function matchesExplicitDetails(result: SearchResult, claim: Claim, publishedAt?: string): boolean {
  if (!matchesExplicitTimes(result, claim, publishedAt)) return false;
  if (claim.entityType === 'date' && /^[前后]/.test(claim.assertion)) {
    return matchesRelativeDayRules(result, claim.text);
  }
  if (claim.entityType !== 'transit') return true;
  const exitCodes = (text: string) => [...text.normalize('NFKC').toUpperCase()
    .matchAll(/([A-Z]\d?)\s*(?:出入口|出口|口)|(?:出入口|出口)\s*([A-Z]\d?)(?![A-Z0-9])/g)]
    .map(match => match[1] ?? match[2]);
  const expected = exitCodes(claim.text);
  if (expected.length === 0) return true;
  const station = extractStation(claim.text);
  return `${result.title}\n${result.snippet}`.split(/[。！？；\n]/).some(part =>
    (!station || part.includes(station)) && expected.every(code => exitCodes(part).includes(code)));
}

function mentionsYear(result: SearchResult, year: number): boolean {
  const haystack = `${result.title} ${result.snippet} ${result.publishedAt ?? ''}`;
  return haystack.includes(String(year));
}

function dedupe(drafts: EvidenceDraft[]): EvidenceDraft[] {
  const seen = new Set<string>();
  const seenTitles = new Set<string>();
  return drafts.filter((draft) => {
    const key = draft.sourceUrl
      ? sourcePageKey(draft.sourceUrl) ?? draft.sourceUrl
      : `${draft.sourceType}|${draft.snapshot}`;
    if (seen.has(key)) return false;
    // 同一篇文章被不同站点转载时，URL 不同但标题一致，仍算一份证据。
    const titleKey = sourceTitleKey(draft.snapshot.split('｜')[0]?.replace(/（\d{4}-\d{2}-\d{2}）$/, ''));
    if (titleKey && seenTitles.has(titleKey)) return false;
    seen.add(key);
    if (titleKey) seenTitles.add(titleKey);
    return true;
  });
}

/** 来源快照带上发布日期，方便用户判断“最新”是否真的新 */
function snapshotOf(result: SearchResult, maxSnippet = 140): string {
  const date = result.publishedAt ? result.publishedAt.slice(0, 10) : '';
  return `${result.title}${date ? `（${date}）` : ''}｜${result.snippet.slice(0, maxSnippet)}`;
}

/**
 * 多来源核验器（日期 / 政策 / 价格 / 版本 / 产品状态）：
 * 1) 优先检索官方来源（可按主题 site: 限定），并把来源附在证据里供用户核对；
 * 2) 原文明确写了过去的年份、且句子是“现在/开始/报名”等时效表述 → 判红；
 * 3) 找到官方来源但无法自动确认是否仍适用 → 判灰，但附上来源，节省用户检索时间；
 * 4) 检索不可用时退化为纯时间计算，绝不编造来源。
 */
export class SourceVerificationChecker implements Checker {
  readonly name = 'source-verification';
  readonly entityTypes: readonly EntityType[];
  /** 主搜索（付费兜底，如博查），无免费结果时才调用 */
  private readonly primarySearch?: SearchProvider;
  private readonly zhihuSearch?: SearchProvider;
  /** 搜狗微信搜索（免费额度层） */
  private readonly wechatSearch?: SearchProvider;
  /** 备用搜索（如 Bing RSS / SearXNG 聚合，免费层） */
  private readonly search?: SearchProvider;
  private readonly secondaryWebSearch?: SearchProvider;
  private readonly officialNoticeSearch?: SearchProvider;
  private readonly semanticVerifier?: SemanticVerifier;
  private readonly fetchPageText?: (url: string) => Promise<string | undefined>;
  private readonly readWindowsLifecycle?: typeof readWindowsLifecycle;
  private readonly readWikidataEvent?: typeof readWikidataEvent;
  private readonly readWikidataMeasurement?: typeof readWikidataMeasurement;
  private readonly readAnnualProduction?: typeof readAnnualProduction;
  private readonly readVehicleProduction?: typeof readVehicleProduction;
  private readonly newsArchiveSearch?: NewsArchiveSearch;
  private readonly statisticalArchiveSearch?: StatisticalArchiveSearch;
  private readonly scheduleArchiveSearch?: ScheduleArchiveSearch;
  private readonly now: () => Date;
  private readonly maxSources: number;
  /** 只缓存通道正常响应且没有返回候选的查询。 */
  private readonly emptyUpdateQueries = new Map<string, number>();

  constructor(options: SourceVerificationOptions = {}) {
    this.primarySearch = options.primarySearch;
    this.zhihuSearch = options.zhihuSearch;
    this.wechatSearch = options.wechatSearch;
    this.search = options.search;
    this.officialNoticeSearch = options.officialNoticeSearch;
    this.semanticVerifier = options.semanticVerifier;
    this.fetchPageText = options.fetchPageText;
    this.readWindowsLifecycle = options.readWindowsLifecycle;
    this.readWikidataEvent = options.readWikidataEvent;
    this.readWikidataMeasurement = options.readWikidataMeasurement;
    this.readAnnualProduction = options.readAnnualProduction;
    this.readVehicleProduction = options.readVehicleProduction;
    this.newsArchiveSearch = options.newsArchiveSearch;
    this.secondaryWebSearch = options.secondaryWebSearch;
    this.statisticalArchiveSearch = options.statisticalArchiveSearch;
    this.scheduleArchiveSearch = options.scheduleArchiveSearch;
    this.now = options.now ?? (() => new Date());
    this.entityTypes =
      options.entityTypes ??
      ['date', 'policy', 'price', 'version', 'product', 'schedule', 'venue', 'transit', 'parking', 'measurement', 'other'];
    this.maxSources = options.maxSources ?? 5;
  }

  private rememberEmptyUpdateQuery(query: string, at: Date): void {
    if (this.emptyUpdateQueries.size >= 64) {
      const oldest = this.emptyUpdateQueries.keys().next().value;
      if (oldest !== undefined) this.emptyUpdateQueries.delete(oldest);
    }
    this.emptyUpdateQueries.set(query, at.getTime());
  }

  async check(claim: Claim, context?: ClaimContext): Promise<CheckOutcome> {
    const originalText = claim.text;
    const policyHeadline = originalText.match(/《([^《》]{6,75})》/)?.[1];
    const noticeStamp = claim.entityType === 'date' && policyHeadline && /印发|发布|公布/.test(originalText)
      ? dateTimeMarkers(originalText).find(time => /^20\d{2}年/.test(time)) : undefined;
    const isPublication = /发布|公布/.test(originalText) && !/印发/.test(originalText);
    const origin = { url: context?.pageUrl, title: context?.pageTitle };
    const fromAnotherArticle = (result: SearchResult) => !isSameArticle(result, origin);
    if (context?.focusedText) claim = { ...claim, text: context.focusedText };
    const now = this.now();
    const currentYear = now.getFullYear();
    const today = now.toISOString().slice(0, 10);

    const claimYears = [...new Set(extractYears(`${claim.text} ${claim.assertion}`))];
    const publishedYear = context?.publishedAt ? extractYears(context.publishedAt)[0] : undefined;
    const years = claimYears.length > 0 ? claimYears : publishedYear ? [publishedYear] : [];
    const staleYear = years.find((year) => year < currentYear);
    // 句子里写了年份时，只在该年份附近有“当前状态”表述才判过期；
    // 这样“2016 年开通”这类历史事实不会被标红。
    const lifecycle = windowsLifecycleClaim(claim.text);
    const measurement = claim.entityType === 'measurement' ? measurementForAssertion(originalText, claim.assertion) : undefined;
    const weeklySchedule = claim.entityType === 'schedule' ? weeklyScheduleIn(claim.text) : [];
    const openingHours = claim.entityType === 'schedule' ? venueHoursIn(claim.text) : [];
    const scheduleHasTime = claim.entityType === 'schedule' && dateTimeMarkers(originalText).some(time => time.includes(':'));
    const hoursSubject = openingHours.length > 1 ? venueHoursSubject(claim.text, context) : undefined;
    const structuredEvent = claim.entityType === 'date' ? wikidataEvent(claim.text) : undefined;
    const historicalEvent = claimYears.length > 0 && (structuredEvent !== undefined || HISTORICAL_EVENT.test(claim.text));
    const hasPercentage = PERCENT_VALUE.test(claim.text.normalize('NFKC'));
    const timeBound = claim.entityType !== 'version' && !measurement && !lifecycle && !historicalEvent && !hasPercentage &&
      (claimYears.length > 0 && staleYear !== undefined
        ? isTimeBoundNear(claim.text, staleYear)
        : TIME_BOUND.test(claim.text));

    const quoteOnly = claim.entityType === 'other';
    const headline = (context?.pageTitle ?? '').split(/[，,。！？?｜|]/)[0]?.trim().slice(0, 34) ?? '';
    const phrases = quoteOnly ? quoteParts(claim.text).sort((left, right) => right.length - left.length) : [];
    const quoteQuery = (phrases[0] ?? claim.text).slice(0, 32);
    const built = quoteOnly
      ? { query: quoteQuery, webQuery: quoteQuery, fallbackQuery: [headline, phrases[1]?.slice(0, 24)].filter(Boolean).join(' '), rule: undefined }
      : buildOfficialQuery(claim, context);
    const topicRule = built.rule;
    const isOfficialResult = (result: SearchResult): boolean =>
      isOfficialUrl(result.url) || (topicRule !== undefined && matchesTopicDomain(result.url, topicRule));

    // 含手机号/邮箱/证件号的句子只做本地处理，不把个人信息发给搜索服务。
    if (hasSensitiveInfo(`${originalText} ${context?.pageTitle ?? ''}`)) {
      return {
        level: 'gray',
        confidence: 0.2,
        reason: '这句话包含个人信息，已跳过联网核验；可以在本机保存后自行核对。',
        meta: { query: built.query, privacySkipped: true },
      };
    }

    // “待公布/暂未公布”本身就是结论：官方还没给出可核对的信息。
    if (/(待公布|暂未公布|尚未公布|未官宣)/.test(claim.text)) {
      return {
        level: 'gray',
        confidence: 0.2,
        reason: '官方尚未公布具体信息；可以关注官方账号或稍后再查。',
        meta: { query: built.query },
      };
    }

    if (lifecycle && this.readWindowsLifecycle) {
      const official = await this.readWindowsLifecycle(lifecycle);
      if (official && fromAnotherArticle(official)) {
        return {
          level: 'gray',
          confidence: 0.4,
          reason: '已找到微软官方版本表。常规支持、扩展安全更新和长期服务版本的适用范围需分别核对。',
          evidences: [{ sourceType: 'official', sourceUrl: official.url, snapshot: snapshotOf(official) }],
          meta: { query: built.query },
        };
      }
    }

    if (measurement?.kind === 'statistic' && !measurement.period && this.readVehicleProduction) {
      const record = await this.readVehicleProduction(measurement);
      if (record && fromAnotherArticle(record)) {
        return {
          level: 'gray',
          confidence: 0.4,
          reason: record.value === measurement.value
            ? '同一年度报告中，这项指标的数值与原文一致。'
            : '年度报告与原文数值有差异，请核对统计口径。',
          evidences: [{
            sourceType: 'official',
            sourceUrl: record.url,
            snapshot: snapshotOf(record),
            diff: `原文 ${measurement.quantity} · 报告 ${record.quantity}`,
          }],
          meta: { query: built.query, searchCompleted: true },
        };
      }
    }

    const title = context?.sectionHeading ?? context?.pageTitle ?? '';
    let pageReadFailed = false;
    const fetchPageText = this.fetchPageText;
    const pageReads = new Map<string, string | undefined>();
    const readCandidate = fetchPageText && (async (url: string) => {
      if (pageReads.has(url)) return pageReads.get(url);
      let text: string | undefined;
      try {
        text = (await fetchPageText(url))?.trim() || undefined;
      } catch {
        // 候选网页读取失败时，仍可使用其他来源。
      }
      pageReads.set(url, text);
      if (!text) pageReadFailed = true;
      return text;
    });
    const withSourceReadStatus = (outcome: CheckOutcome): CheckOutcome => {
      if (!pageReadFailed || outcome.level !== 'gray') return outcome;
      if (outcome.evidences?.length || outcome.evidence || outcome.meta?.searchUnavailable) return outcome;
      return {
        ...outcome,
        reason: '部分检索页面暂时读不到正文，目前没有可核对的资料。',
        meta: { ...outcome.meta, sourceUnavailable: true },
      };
    };
    const ongoingRange = measurement || quoteOnly ? undefined : ongoingDayRange(claim.text, title, context?.precedingText);
    let updateQuery: string | undefined;
    let updateSearchFailed = false;
    let zhihuUsedForUpdate = false;
    let wechatUsedForUpdate = false;
    let primaryUsedForUpdate = false;
    if (ongoingRange && context?.publishedAt) {
      updateQuery = redactSensitive(ongoingRange.query);
      const zhihu = isZhihuContentPage(context.pageUrl) ? this.zhihuSearch : undefined;
      const cacheKey = JSON.stringify([updateQuery, Boolean(zhihu)]);
      const cachedAt = this.emptyUpdateQueries.get(cacheKey);
      const skipUpdateChannel = cachedAt !== undefined && now.getTime() - cachedAt <= UPDATE_QUERY_CACHE_MS;
      primaryUsedForUpdate = skipUpdateChannel && this.primarySearch !== undefined;
      if (!skipUpdateChannel) {
        let sawUpdateCandidates = false;
        let searchedForUpdates = false;
        const candidates: EvidenceDraft[] = [];
        const readPages = new Set<string>();
        for (const provider of new Set([
          this.officialNoticeSearch, this.search, zhihu, this.wechatSearch, this.primarySearch,
        ])) {
          if (!provider) continue;
          if (provider === this.primarySearch) {
            if (candidates.length > 0) break;
            primaryUsedForUpdate = true;
          }
          let found: SearchResult[];
          try {
            found = (await provider.search(updateQuery)).filter(fromAnotherArticle);
          } catch {
            // 更新查询失败（额度耗尽/网络错误）时不标记该源已用：
            // 主级联会再试一次并如实上报失败原因，而不是整层被跳过。
            updateSearchFailed = true;
            continue;
          }
          searchedForUpdates = true;
          if (found.length > 0) sawUpdateCandidates = true;
          if (provider === zhihu) zhihuUsedForUpdate = true;
          if (provider === this.wechatSearch) wechatUsedForUpdate = true;
          const notices: Array<{ change: NonNullable<ReturnType<typeof readDayRangeUpdate>>; evidence: EvidenceDraft }> = [];
          const ranked = [...found].sort((a, b) => Number(isOfficialResult(b)) - Number(isOfficialResult(a)));
          for (const result of ranked) {
            const url = sourcePageKey(result.url);
            if (!url || isLowQualityUrl(result.url)) continue;
            let change = readDayRangeUpdate(result, ongoingRange, context.publishedAt, now);
            if (!change?.effective && readCandidate && readPages.size < MAX_UPDATE_PAGE_READS &&
                !readPages.has(url) && hasDayRangeUpdateLead(result, ongoingRange.topic)) {
              readPages.add(url);
              const body = await readCandidate(result.url);
              if (body) {
                change = readDayRangeUpdate({ ...result, snippet: body }, ongoingRange, context.publishedAt, now) ?? change;
              }
            }
            if (!change) continue;
            notices.push({ change, evidence: {
              sourceType: isOfficialResult(result) ? 'official' : 'search',
              sourceUrl: result.url,
              snapshot: snapshotOf({ ...result, snippet: change.excerpt }, 410),
              diff: `原文：${change.before}；更新：${change.after}`,
            } });
          }
          notices.sort((a, b) => (b.change.effective ?? '').localeCompare(a.change.effective ?? ''));
          const latest = notices.find(({ change, evidence }) => change.effective && evidence.sourceType === 'official');
          if (latest && !notices.some(({ change, evidence }) => evidence.sourceType === 'official' &&
              change.effective === latest.change.effective && change.after !== latest.change.after)) {
            const { change, evidence } = latest;
            return {
              level: 'orange',
              confidence: 0.88,
              reason: `更新通知显示，${change.effective} 起，范围由${change.before}调整为${change.after}。`,
              evidences: [evidence],
              meta: { query: updateQuery, webQuery: updateQuery },
            };
          }
          candidates.push(...notices.map(({ evidence }) => evidence));
        }
        if (candidates.length > 0) {
          return withSourceReadStatus({
            level: 'gray',
            confidence: 0.4,
            reason: '找到报道提到这个范围已调整，请点开来源核对生效日期和适用条件。',
            evidences: dedupe(candidates).slice(0, this.maxSources),
            meta: { query: updateQuery, webQuery: updateQuery, searchUnavailable: updateSearchFailed },
          });
        }
        if (searchedForUpdates && !sawUpdateCandidates && !updateSearchFailed) {
          this.rememberEmptyUpdateQuery(cacheKey, now);
        }
      }
    }

    const compound = measurement ? undefined : claim.entityType === 'price'
      ? compoundPriceDetails(claim.text, context?.sectionHeading)
      : compoundDetails(claim.text, title);
    if (compound) {
      const providers = [
        ...(this.search ? [this.search] : []),
        ...(isZhihuContentPage(context?.pageUrl) && this.zhihuSearch && !zhihuUsedForUpdate ? [this.zhihuSearch] : []),
        ...(this.wechatSearch && !wechatUsedForUpdate ? [this.wechatSearch] : []),
        ...(this.primarySearch && !primaryUsedForUpdate ? [this.primarySearch] : []),
      ];
      if (providers.length > 0) {
        const result = await this.checkCompound(compound, providers, fromAnotherArticle, readCandidate);
        if (updateQuery && result.meta?.query) {
          result.meta.query = `${updateQuery} ｜ ${result.meta.query}`;
          result.meta.webQuery = updateQuery;
        }
        if (updateSearchFailed && result.level === 'gray') {
          result.meta = { ...result.meta, searchUnavailable: true };
        }
        return withSourceReadStatus(result);
      }
    }

    let results: SearchResult[] = [];

    const targets = [
      context?.pageTitle ?? '',
      context?.sectionHeading ?? '',
      claim.text,
      claim.assertion,
    ].filter((value) => value.length > 0);
    const titleText = (context?.pageTitle ?? '').trim();
    const minOverlap = claim.text.length < 8 ? 1 : 2;
    const titleMinOverlap = titleText.length < 6 ? 1 : 2;
    const expectedVersion = claim.entityType === 'version'
      ? versionsIn(claim.assertion)[0]
      : undefined;
    const releaseDates = expectedVersion && historicalEvent ? dateTimeMarkers(claim.text) : [];
    const datedRelease = releaseDates.length > 0;
    const relativeDayClaim = claim.entityType === 'date' && /^[前后]/.test(claim.assertion);
    const priceHeading = claim.entityType === 'price' && !/^(?:免费|免票|票价)$/.test(claim.assertion)
      ? context?.sectionHeading : undefined;
    const priceCpus = priceHeading ? productModels(priceHeading) : [];
    const priceModelTokens = priceHeading?.toLowerCase().match(/\b(?:[a-z]+\d+-\d+[a-z]*|\d{2,})\b/g) ?? [];

    // 对象锚点：句子讲的是哪个景点/哪条线路，结果必须真的提到它
    const headingText = context?.sectionHeading ?? '';
    // A short heading repeated as the subject of the sentence identifies what the numbers describe.
    const normalizeSubject = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    const sentence = normalizeSubject(claim.text);
    const namedSubject = [headingText, titleText].map(normalizeSubject).find(s =>
      /^[\p{L}\p{N}-]{4,24}$/u.test(s) && sentence.length > s.length && sentence.startsWith(s));
    const normalizedHeading = headingText.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, '').trim();
    const headingAnchor = normalizedHeading && normalizedHeading.length <= 24 &&
      HEADING_ANCHOR.test(normalizedHeading) ? normalizedHeading : undefined;
    const venue = extractVenue(claim.text) ?? contextSubject(context?.paragraphText, claim.text) ??
      extractVenue(context?.pageTitle ?? '') ??
      extractVenue(headingText) ?? headingAnchor;
    const line = venue
      ? undefined
      : (extractTransitLine(claim.text) ?? contextTransitLine(context?.paragraphText, claim.text) ??
        extractTransitLine(context?.pageTitle ?? '') ?? extractTransitLine(headingText));
    const anchor = venue ?? line;
    const routeCity = extractCity(claim.text) ?? extractCity(title);
    const routeStation = claim.entityType === 'transit' && line && routeCity &&
      /(?:途经|经过|经停|停靠)/.test(claim.text) ? extractStation(claim.text) : undefined;
    // 有明确对象（场所/线路）时，具体日期必须吻合才收来源；
    // 纯主题题（如四六级）仍保留来源，由 confirmsClaim 决定是否判绿。
    const dateNeedsEvidence = (claim.entityType === 'date' || claim.entityType === 'schedule') &&
      (topicRule === undefined || anchor !== undefined || structuredEvent !== undefined) &&
      [...dateTimeMarkers(claim.text), ...relativeDateMarkers(claim.text, context?.publishedAt)]
        .some(marker => marker.endsWith('日'));
    const datedFactText = (text: string): string => {
      const detail = normalizeNumericDates(text).normalize('NFKC')
        .replace(/(?:20\d{2}年)?\s*\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-年]|\d{1,2}:\d{2}/g, ' ')
        .replace(/今天|今日|明天|明日|上午|下午|中午|凌晨|傍晚|当天|当日|前后|左右|举行|举办|开始|出现/g, ' ');
      return routeCity ? detail.replaceAll(routeCity, ' ') : detail;
    };
    const dateDetail = dateNeedsEvidence && !anchor ? datedFactText(claim.text) : '';
    const dateDetailOverlap = Math.min(2, keywordTokens(dateDetail).filter(token => !/^\d+$/.test(token)).length);
    const anchorCore = (value: string): string =>
      value.replace(
        /(公园|景区|植物园|动物园|博物馆|美术馆|展览馆|展馆|广场|湿地|自然保护区|古镇|古城|古墟|古村|街区|旧址|遗址|步行街|车站|机场|口岸|海滨|沙滩|体育中心|体育馆|图书馆|剧院|音乐厅|科技馆|艺术馆|会展中心|中心|码头|渡口|温泉|滑雪场|度假区|农场|庄园|风景区|城|汇|里|坊|港|馆|厦|楼|山|湖|湾|寺|塔|桥)$/,
        '',
      );
    const mentionsAnchor = (result: SearchResult): boolean => {
      if (!anchor) return true;
      const text = `${result.title} ${result.snippet}`;
      if (text.includes(anchor)) return true;
      if (anchor.endsWith('号线')) {
        // 线路必须精确到“11号线”，避免把“11号专线”或其他城市的线路当成同一条
        return text.includes(anchor);
      }
      const core = anchorCore(anchor);
      if (core.length < 2) return false;
      const suffix = anchor.slice(core.length);
      if (!suffix) return text.includes(core);
      // “天环广场”常被新闻简写为“天环”，允许这种核心名写法；
      // 其他场所要求核心名和后缀相邻，避免“深圳湾口岸…海洋公园”被当成深圳湾公园。
      if (suffix === '广场' && text.includes(core)) return true;
      const near = new RegExp(`${core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^。！？\\n]{0,4}${suffix}`);
      return near.test(text);
    };

    // 主题锚点：结果提到具体场所/线路时直接通过；否则再按主题关键词校验
    const scheduleSubject = weeklySchedule[0]?.subject ?? '';
    const matchesScheduleSubject = (result: SearchResult): boolean =>
      /^[\p{L}\p{N}]{2,24}$/u.test(scheduleSubject) && !/^(这里|该|其|此)/.test(scheduleSubject) &&
      normalizeSubject(result.title + ' ' + result.snippet).includes(normalizeSubject(scheduleSubject));
    const matchesHoursSubject = (result: SearchResult): boolean =>
      Boolean(hoursSubject && normalizeSubject(result.title + ' ' + result.snippet).replace(/[（）()·]/g, '')
        .includes(normalizeSubject(hoursSubject).replace(/[（）()·]/g, '')));
    const matchesTopic = (result: SearchResult): boolean =>
      (anchor !== undefined && mentionsAnchor(result)) ||
      matchesScheduleSubject(result) ||
      topicRule === undefined ||
      matchesTopicDomain(result.url, topicRule) ||
      topicRule.keywords.test(`${result.title} ${result.snippet}`);

    const page = URL.parse(context?.pageUrl ?? '');
    const chineseGovernmentSource = (url: string): boolean =>
      /(?:^|\.)gov\.cn$/.test(URL.parse(url)?.hostname ?? '');
    const numericMatch = (result: SearchResult) => {
      if (!measurement) return undefined;
      const fact = matchingMeasurement(result.snippet + '\n' + result.title, measurement, chineseGovernmentSource(result.url), result.title);
      return measurement.productionScope && fact?.productionScope !== measurement.productionScope ? undefined : fact;
    };
    const quantityMetric = quantityLimitMetrics(claim.text)[0];
    const freeTier = /免费版|免费方案|\bFree\b/i;
    const quantityStrength = (result: SearchResult): number => {
      const matchesMetric = (text: string) => quantityMetric !== undefined &&
        mentionsQuantityLimit(text, quantityMetric) &&
        !(freeTier.test(claim.text) &&
          /付费版|专业版|企业版|团队版|\b(?:Pro|Enterprise)\b/i.test(text) &&
          !freeTier.test(text));
      if (result.snippet.split(/[。！？；\n]/).some(matchesMetric)) return 2;
      return matchesMetric(result.title) ? 1 : 0;
    };

    const usableSource = (result: SearchResult): boolean => {
      return Boolean(sourcePageKey(result.url)) && fromAnotherArticle(result) && !isLowQualityUrl(result.url);
    };
    const weeklyLead = (result: SearchResult): boolean =>
      weeklySchedule.some(fact => fact.exceptions.length > 0) && usableSource(result) &&
      (anchor ? mentionsAnchor(result) : matchesScheduleSubject(result)) &&
      matchesWeeklySchedule(result.title + ' ' + result.snippet, weeklySchedule, false);

    const matchesClaim = (result: SearchResult): boolean => {
      if (!usableSource(result)) return false;
      if (noticeStamp && policyHeadline) {
        return isOfficialResult(result) && Boolean(noticeDateExcerpt(result.title, result.snippet, policyHeadline, noticeStamp, isPublication));
      }
      if (quoteOnly) {
        return matchesQuote(result, claim.text) ||
          (normalizeQuote(claim.text).length < 10 && normalizeQuote(result.snippet).includes(normalizeQuote(claim.text)) &&
            headline.length >= 6 && isRelevant(result, [headline], 2));
      }
      if (measurement) return numericMatch(result) !== undefined;
      if (lifecycle) return matchesWindowsLifecycleSource(result, lifecycle);
      if (hoursSubject) return matchesHoursSubject(result) &&
        matchingVenueHours(result.title + '\n' + result.snippet, openingHours).length === openingHours.length;
      if (namedSubject && ![result.title, result.snippet].some(s => normalizeSubject(s).includes(namedSubject))) return false;
      if (quantityMetric && quantityStrength(result) === 0) return false;
      if (priceHeading) {
        const titleModels = productModels(result.title);
        if (priceCpus.length > 0 && titleModels.some(model => !priceCpus.includes(model))) return false;
        const candidateText = `${result.title} ${result.snippet}`;
        const models = productModels(candidateText);
        const resultTokens = new Set(candidateText.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g));
        for (const model of models) resultTokens.add(model.toLowerCase());
        return isRelevant(result, [priceHeading]) && priceCpus.every(model => models.includes(model)) &&
          priceModelTokens.every(token => resultTokens.has(token));
      }
      if (!matchesTopic(result)) return false;
      if (!mentionsAnchor(result)) return false;
      const isHomepage = URL.parse(result.url)?.pathname === '/';
      if (isHomepage && (claim.entityType === 'date' || claim.entityType === 'schedule') &&
          !matchesExplicitTimes(result, { ...claim, text: originalText }, context?.publishedAt)) return false;
      const resultText = `${result.title} ${result.snippet}`;
      if (scheduleHasTime && !dateTimeMarkers(resultText).some(time => time.includes(':'))) return false;
      if (weeklySchedule.length > 0 && !matchesWeeklySchedule(resultText, weeklySchedule)) return false;
      if (relativeDayClaim && !matchesRelativeDayRules(result, claim.text)) return false;
      if (structuredEvent && !normalizeSubject(resultText).includes(normalizeSubject(structuredEvent.subject))) return false;
      // 交通类事实必须真的在讲交通，且必须提到原句里的站点。
      if (claim.entityType === 'transit') {
        const station = extractStation(claim.text);
        if (station && !resultText.includes(station)) return false;
        if (routeStation && routeCity && !resultText.includes(routeCity)) return false;
        if (!/(地铁|号线|公交|出口|车站|站|步行|交通)/.test(resultText)) return false;
      }
      if (historicalEvent && !claimYears.some(year => resultText.includes(String(year)))) return false;
      if (hasPercentage && (!PERCENT_VALUE.test(resultText.normalize('NFKC')) ||
          !claimYears.every(year => resultText.includes(String(year))))) return false;
      if (dateNeedsEvidence) {
        if (!matchesExplicitTimes(result, claim, context?.publishedAt)) return false;
        if (anchor !== undefined) return true;
        if (dateDetailOverlap === 0) return isRelevant(result, [datedFactText(titleText)], 2);
        // 来源在同一段说清事件与日期，不能把城市名或另一个事件的日期拿来印证原句。
        return `${result.title}\n${result.snippet}`.split(/[。！？；\n]/).some(snippet =>
          matchesExplicitTimes({ ...result, title: '', snippet }, claim, context?.publishedAt) &&
          isRelevant({ ...result, title: '', snippet: datedFactText(snippet) }, [dateDetail], dateDetailOverlap));
      }
      if (expectedVersion) {
        return versionsIn(resultText).includes(expectedVersion) && isRelevant(result, [claim.text], 1);
      }
      if (!isRelevant(result, targets, minOverlap)) return false;
      if (titleText.length === 0) return true;
      if (isRelevant(result, [titleText], titleMinOverlap)) return true;
      // 标题词重合不足时，允许“与事实点高度重合”的结果通过，避免漏掉官方页面
      return isRelevant(result, [claim.text, claim.assertion], Math.max(3, minOverlap + 1));
    };

    const uniqueQueries = (list: string[]): string[] => [...new Set(list.filter(Boolean))];
    const fresh = (query: string): string => {
      if (!timeBound || staleYear === undefined) return query;
      const replaced = query.split(String(staleYear)).join(String(currentYear));
      // 时效句没有写明年份时，把当前年份补进检索词，优先找最新通知
      if (!timeBound || replaced.includes(String(currentYear))) return replaced;
      return `${replaced} ${currentYear}`.trim();
    };

    // 旧帖优先按“当前年份”检索最新通知，再回退到原文查询
    const fallbackQuery = built.fallbackQuery && built.fallbackQuery !== hoursSubject
      ? fresh(built.fallbackQuery) : built.fallbackQuery ?? '';
    const webQueries = uniqueQueries([fresh(built.webQuery), built.webQuery, fallbackQuery].map(redactSensitive));
    // 免费源：常规查询全部落空后，再用同义写法各补一轮（每事实点 2–3 个变体）；
    // 付费主源只发第一条最优查询，避免把额度花在同一事实的多种写法上。
    const baseSiteQueries = uniqueQueries([fresh(built.query), built.query, webQueries[0] ?? '', fallbackQuery]
      .map(redactSensitive)).slice(0, 3);
    // 定向官方源通道：对铁路/地铁/场馆等有官方站点的主题，用 site: 白名单直查
    const directedQueries = quoteOnly ? [] : uniqueQueries(
      directedOfficialQueries(claim, context).map(redactSensitive),
    ).slice(0, 3);
    const synonymQueries = quoteOnly ? [] : uniqueQueries(
      freeQueryVariants(built, claim.entityType === 'version' ? undefined : currentYear).map(redactSensitive),
    ).slice(0, 3);
    const siteQueries = [...baseSiteQueries, ...directedQueries, ...synonymQueries];
    const policyTopic = policyHeadline?.replace(/^(?:关于|印发)+/, '').replace(/^(?:有序|进一步)?(?:推动|推进|开展)/, '')
      .replace(/(?:发展)?(?:有关|相关)?(?:事项|事宜)(?:的)?(?:通知|公告|意见|通告)$/, '').trim();
    const province = /([\p{Script=Han}]{2,6})(?:省|自治区)(?=发展|能源|人民|政府|教育|人力)/u.exec(originalText)?.[1];
    const observedAmount = measurement?.label === '占比'
      ? originalText.match(/\d+(?:\.\d+)?\s*(?:万亿|亿|万)?(?:千瓦时|吨|元|辆|台|人次)/)?.[0]
      : undefined;
    const compactSubject = measurement?.subject.replace(/^(?:全国|国内|中国|我国)/, '')
      .replace(/(?:发电量|产量|销量|零售额|销售量)$/, '');
    const alternateQuery = policyTopic && policyTopic.length >= 5
      ? [policyTopic, province].filter(Boolean).join(' ')
      : measurement?.year && observedAmount && compactSubject && compactSubject.length >= 4
        ? [measurement.period ?? measurement.year + '年', compactSubject, observedAmount, measurement.quantity].join(' ')
        : built.webQuery;

    let query = siteQueries[0] ?? built.query;
    let searchFailure: string | undefined;
    let lastSearchError: string | undefined;
    let searchCompleted = false;
    let readQuantityBody = false;
    const quantityCandidates = new Map<string, SearchResult>();
    const quantityBodyMatches = new Set<string>();
    const addQuantityCandidates = (batch: readonly SearchResult[]): void => {
      for (const result of batch) {
        const key = sourcePageKey(result.url);
        if (!key) continue;
        const previous = quantityCandidates.get(key);
        if (!previous || quantityStrength(result) > quantityStrength(previous)) {
          quantityCandidates.set(key, result);
        }
      }
      results = [...quantityCandidates.values()];
    };
    const directlyMatches = (result: SearchResult) =>
      matchesClaim(result) && (!quantityMetric || quantityStrength(result) === 2) &&
      (!(datedRelease || relativeDayClaim) ||
        matchesExplicitDetails(result, claim, context?.publishedAt));
    const releasePublisher = topicRule?.name;
    const release = readCandidate && expectedVersion && datedRelease &&
      (releasePublisher === 'Python' || releasePublisher === 'Node.js') &&
      topicRule?.keywords.test(claim.text) && /发布|发行|released/i.test(claim.text) &&
      !TENTATIVE_RELEASE.test(claim.text)
      ? await publisherRelease(releasePublisher, expectedVersion, readCandidate)
      : undefined;
    const publisherMatch = release && directlyMatches(release);
    if (publisherMatch) {
      results.push(release);
      searchCompleted = true;
    }

    const currentPage = page ? sourcePageKey(page.href) : undefined;
    const readCitations = new Set<string>();
    if (!publisherMatch && readCandidate && context?.citedSources?.length) {
      const cited = await Promise.all(context.citedSources.slice(0, 2).map(async url => {
        const key = sourcePageKey(url);
        if (!key || key === currentPage || isLowQualityUrl(url)) return undefined;
        const body = await readCandidate(url);
        if (!body) return undefined;
        const title = URL.parse(url)?.hostname ?? '';
        const full = { title, url, snippet: body };
        const match = directlyMatches(full) ? directlyMatches : weeklyLead;
        if (!match(full)) return undefined;
        const excerpt = noticeStamp && policyHeadline
          ? noticeDateExcerpt(title, body, policyHeadline, noticeStamp, isPublication)
          : body.split(/[。！？；\n]+/).find(part => match({ ...full, snippet: part }));
        readCitations.add(url);
        return { ...full, snippet: excerpt ?? body.slice(0, 1600) };
      }));
      results.push(...cited.filter((result): result is SearchResult => result !== undefined));
      searchCompleted ||= results.length > 0;
    }
    // 检索级联：免费聚合层（SearXNG/Bing + 定向官方源）→ 免费额度层（知乎 + 搜狗微信）
    // → 付费兜底（博查）。免费层给出可确认来源前，不消耗付费额度。
    const providerPlans = [
      { provider: this.search, queries: siteQueries },
      { provider: this.secondaryWebSearch, queries: uniqueQueries([alternateQuery, built.webQuery].map(redactSensitive)).slice(0, 2) },
      {
        provider: isZhihuContentPage(context?.pageUrl) && !zhihuUsedForUpdate ? this.zhihuSearch : undefined,
        queries: webQueries.slice(0, 1).map(redactSensitive),
      },
      {
        provider: this.wechatSearch && !wechatUsedForUpdate ? this.wechatSearch : undefined,
        queries: webQueries.slice(0, 1).map(redactSensitive),
      },
      { provider: primaryUsedForUpdate ? undefined : this.primarySearch, queries: webQueries.slice(0, 1) },
    ];

    const citedMatch = results.some(directlyMatches) && !timeBound && !ongoingRange;
    search: for (const plan of publisherMatch || citedMatch ? [] : providerPlans) {
      if (!plan.provider) continue;
      let afterTitleMatch = false;
      for (const candidateQuery of plan.queries) {
        try {
          const found = (await plan.provider.search(candidateQuery)).filter(fromAnotherArticle);
          searchCompleted = true;
          if (found.length > 0) {
            if (quantityMetric) addQuantityCandidates(found);
            else results.push(...found);
            query = candidateQuery;
            const directMatch = found.find(directlyMatches);
            if (directMatch) {
              // 同一网页在前一轮可能只有通用摘要，去重时优先保留带日期的版本。
              if (datedRelease) results.unshift(directMatch);
              break search;
            }

            const titleMatches = quantityMetric ? found.filter(matchesClaim) : [];
            if (titleMatches.length > 0 && readCandidate && !readQuantityBody) {
              readQuantityBody = true;
              const enriched = await this.enrichWithPageText(titleMatches, directlyMatches, matchesClaim, readCandidate);
              for (const result of enriched) quantityBodyMatches.add(result.url);
              if (enriched.length > 0) {
                addQuantityCandidates(enriched);
                break search;
              }
            }
            if (afterTitleMatch) break;
            afterTitleMatch = titleMatches.length > 0;
          } else if (afterTitleMatch) {
            break;
          }
        } catch (error) {
          const message = redactSensitive(error instanceof Error ? error.message : String(error));
          lastSearchError = message;
          const kind = classifySearchError(error);
          if (kind === 'network') break;
          if (kind === 'rate-limit' || kind === 'quota' || kind === 'auth') {
            searchFailure = message;
            break;
          }
        }
      }
    }

    // 所有搜索源都因网络/未知错误失败时，也如实提示“检索不可用”，
    // 而不是把它当成“确实没有相关结果”。
    if (!searchFailure && !searchCompleted && lastSearchError) {
      searchFailure = lastSearchError;
    }

    const uniquePages = (list: SearchResult[], seenPages: Set<string>): SearchResult[] => list.filter(result => {
      const key = sourcePageKey(result.url);
      if (!key || isLowQualityUrl(result.url) || seenPages.has(key)) return false;
      seenPages.add(key);
      return true;
    });
    const seenPages = new Set<string>();
    let relevant = uniquePages(results.filter(matchesClaim), seenPages);

    // 摘要级没对上数字/日期时，对“在讲这个对象”的前几条候选抓取正文再比对一次，
    // 解决“证据在正文里、摘要没写”的漏判（如铁路公告把起止日期写在正文）。
    const detailSensitive = measurement !== undefined || Boolean(noticeStamp) || hoursSubject !== undefined || weeklySchedule.length > 0 || dateNeedsEvidence || relativeDayClaim || quantityMetric !== undefined ||
      expectedVersion !== undefined || routeStation !== undefined || hasPercentage ||
      (historicalEvent && claimYears.length > 0);
    const needsBody = relevant.length === 0 || ((datedRelease || relativeDayClaim) && !relevant.some(directlyMatches));
    if (readCandidate && !readQuantityBody && detailSensitive && needsBody && results.length > 0) {
      const routeHosts = new Set<string>();
      const candidates = routeStation && routeCity
        ? results.filter(result => result.title.includes(routeCity) && extractTransitLine(result.title) === line)
          .sort((a, b) => Number(b.url.startsWith('https:')) - Number(a.url.startsWith('https:')))
          .filter(result => {
            const host = URL.parse(result.url)?.hostname;
            if (!host || routeHosts.has(host) || isLowQualityUrl(result.url)) return false;
            routeHosts.add(host);
            return true;
          })
        : results;
      const enriched = await this.enrichWithPageText(
        candidates,
        directlyMatches,
        (result) => noticeStamp && policyHeadline
          ? isOfficialResult(result) && normalizeQuote(result.title).includes(normalizeQuote(policyHeadline))
          : hoursSubject ? matchesHoursSubject(result)
          : measurement
          ? mentionsMeasurementSubject(result.title + ' ' + result.snippet, measurement, chineseGovernmentSource(result.url))
          : routeStation !== undefined || (topicRule !== undefined && matchesTopicDomain(result.url, topicRule)) ||
            (matchesTopic(result) && mentionsAnchor(result) && isRelevant(result, targets, 1)),
        readCandidate,
        noticeStamp && policyHeadline ? (candidate, text) => noticeDateExcerpt(candidate.title, text, policyHeadline, noticeStamp, isPublication)
          : hoursSubject ? (_candidate, text) => [...new Set(matchingVenueHours(text, openingHours).map(hour => hour.excerpt))].join('；') || undefined
          : measurement ? (candidate, text) => matchingMeasurement(text, measurement, chineseGovernmentSource(candidate.url), candidate.title)?.excerpt.slice(0, 360)
          : datedRelease && expectedVersion
          ? (candidate, text) => releaseDateEvidence(candidate.title, text, expectedVersion, releaseDates)
          : routeStation ? (_, text) => {
            const index = text.indexOf(routeStation);
            return index < 0 ? undefined : text.slice(Math.max(0, index - 48), index + 60).trim();
          } : undefined,
      );
      if (enriched.length > 0) {
        if (quantityMetric) {
          for (const result of enriched) quantityBodyMatches.add(result.url);
          addQuantityCandidates(enriched);
        } else {
          results = [...enriched, ...results];
        }
        seenPages.clear();
        relevant = uniquePages(results.filter(matchesClaim), seenPages);
      }
    }
    let archiveChecked = false;
    if (relevant.length === 0 && this.scheduleArchiveSearch && !ongoingRange && !relativeDayClaim &&
        (claim.entityType === 'date' || claim.entityType === 'schedule')) {
      const markers = [...new Set(dateTimeMarkers(originalText))];
      const dates = markers.filter(marker => marker.endsWith('日'));
      const clocks = markers.filter(marker => marker.includes(':'));
      if (dates.length > 0) {
        const matches = await this.scheduleArchiveSearch({
          headline: context?.pageTitle ?? '',
          text: originalText,
          dates,
          clocks,
        }).catch(() => []);
        archiveChecked = matches !== undefined;
        const furtherReading = (matches ?? []).filter(match => usableSource({ ...match, title: '' })).slice(0, this.maxSources);
        if (furtherReading.length > 0) {
          return {
            level: 'gray',
            confidence: 0.4,
            reason: '在发布方的公开目录找到了可核对的日程。',
            evidences: furtherReading.map(report => ({
              sourceType: 'official',
              sourceUrl: report.url,
              snapshot: snapshotOf(report, 340),
              diff: '发布方日程正文',
            })),
            meta: { query, webQuery: built.webQuery, searchCompleted: true, archiveChecked: true },
          };
        }
      }
    }

    if (relevant.length === 0 && readCandidate && this.newsArchiveSearch &&
        (claim.entityType === 'date' || quoteOnly) && !ongoingRange && !relativeDayClaim) {
      const publication = chinaCalendarDay(Date.parse(context?.publishedAt ?? ''));
      const markers = [...dateTimeMarkers(claim.text), ...relativeDateMarkers(claim.text, publication)];
      if (quoteOnly && publication && !markers.some(marker => marker.endsWith('日'))) {
        markers.push(publication.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$1年$2月$3日'));
      }
      const eventDay = recentEventDay(markers, publication, now);
      if (eventDay && context?.pageTitle) {
        archiveChecked = true;
        const localToday = chinaCalendarDay(now.getTime()) ?? today;
        const articles = await this.newsArchiveSearch({
          headline: context.pageTitle,
          nearbyText: [context.precedingText, context.paragraphText, context.followingText].filter(Boolean).join('\n').slice(0, 1400),
        }).catch(() => []);
        const checkedArticles = await Promise.all(articles.filter(article => usableSource({ ...article, title: '' }))
          .slice(0, 2).map(async article => {
            const body = await readCandidate(article.url);
            if (!body) return undefined;
            const day = archivedPublicationDay(article, body);
            if (!day || day < eventDay || day > localToday ||
                Date.parse(day) - Date.parse(eventDay) > 2 * 86400_000) return undefined;
            const headline = normalizeQuote(article.title);
            const excerpt = body.split(/[。！？；\n]/).map(part => part.trim()).find(snippet => {
              if (headline.includes(normalizeQuote(snippet))) return false;
              const entry = { ...article, title: '', snippet };
              return matchesQuote(entry, claim.text) && matchesClaim(entry);
            });
            return excerpt ? { ...article, snippet: excerpt, publishedAt: day } : undefined;
          }));
        const recovered = checkedArticles.filter(article => article !== undefined);
        if (recovered.length > 0) {
          return {
            level: 'gray',
            confidence: 0.4,
            reason: '在发布方的近期报道里找到了可和原句对照的正文。',
            evidences: recovered.map(article => ({
              sourceType: isOfficialResult(article) ? 'official' : 'search',
              sourceUrl: article.url,
              snapshot: snapshotOf(article, 260),
              diff: '近期报道正文',
            })),
            meta: { query, webQuery: built.webQuery, searchCompleted: true, archiveChecked },
          };
        }
      }
    }
    const filtered = uniquePages(results, seenPages);
    const candidateCount = relevant.length + filtered.length;

    const filteredDrafts: EvidenceDraft[] = filtered
      .slice(0, 5)
      .map((result) => ({
        sourceType: 'search' as const,
        sourceUrl: result.url,
        snapshot: snapshotOf(result, 100),
      }));
    const meta = {
      query: updateQuery && updateQuery !== query ? `${updateQuery} ｜ ${query}` : query,
      webQuery: updateQuery ?? built.webQuery,
      filtered: filteredDrafts,
      searchCompleted,
      archiveChecked: archiveChecked || undefined,
    };
    const finish = (outcome: CheckOutcome): CheckOutcome => withSourceReadStatus({
      ...outcome,
      meta: { ...meta, ...outcome.meta, ...(updateSearchFailed && outcome.level === 'gray' ? { searchUnavailable: true } : {}) },
    });

    if (quoteOnly) {
      const cited = relevant.some(result => readCitations.has(result.url));
      return finish({
        level: 'gray',
        confidence: relevant.length > 0 ? 0.35 : 0.2,
        reason: relevant.length > 0 ? (cited ? '引用来源的正文提到了所选内容，可以打开对照。'
          : '检索摘要提到了所选内容，可以打开来源对照原文。')
          : searchFailure ? '在线检索暂时不可用，请稍后重试。' : '暂未找到能对照所选文字的资料。',
        evidences: relevant.slice(0, this.maxSources).map(result => ({
          sourceType: 'search',
          sourceUrl: result.url,
          snapshot: snapshotOf(result, 240),
          diff: readCitations.has(result.url) ? '资料摘自引用来源正文' : '资料来自检索摘要',
        })),
        ...(searchFailure && !searchCompleted ? { meta: { ...meta, searchUnavailable: true } } : {}),
      });
    }

    if (hoursSubject) {
      const options = relevant.length > 0 ? relevant : filtered.filter(result => usableSource(result) && matchesHoursSubject(result));
      const checked = options.map(result => {
        const body = pageReads.get(result.url) ?? result.snippet;
        return { result, hours: matchingVenueHours(body, openingHours) };
      }).filter(option => option.hours.length > 0).sort((a, b) => b.hours.length - a.hours.length);
      const first = checked[0];
      if (first) {
        return finish({
          level: 'gray',
          confidence: 0.4,
          reason: first.hours.length === openingHours.length
            ? '同一场馆的来源写明了各项时刻，请核对适用日期和参观条件。'
            : `来源对上了 ${first.hours.length}/${openingHours.length} 项时刻，其余安排仍待核对。`,
          evidences: checked.slice(0, this.maxSources).map(({ result, hours }) => ({
            sourceType: isOfficialResult(result) ? 'official' : 'search',
            sourceUrl: result.url,
            snapshot: snapshotOf({ ...result, snippet: [...new Set(hours.map(hour => hour.excerpt))].join('；') }, 300),
            diff: `对上 ${hours.length}/${openingHours.length} 项时刻`,
          })),
        });
      }
    }

    if (relevant.length === 0 && weeklySchedule.some(fact => fact.exceptions.length > 0)) {
      const incomplete = filtered.map(result => {
        const body = pageReads.get(result.url);
        if (!body || readCitations.has(result.url)) return result;
        const part = body.split(/[。！？；\n]+/).find(snippet => weeklyLead({ ...result, snippet }));
        return part ? { ...result, snippet: part } : result;
      }).filter(weeklyLead);
      if (incomplete.length > 0) {
        return finish({
          level: 'gray',
          confidence: 0.35,
          reason: '来源提到了同一场所的每周安排，原文所列例外仍待核对。',
          evidences: incomplete.slice(0, this.maxSources).map(result => ({
            sourceType: isOfficialResult(result) ? 'official' : 'search',
            sourceUrl: result.url,
            snapshot: snapshotOf(result, 240),
            diff: '每周安排吻合，例外条件待核对',
          })),
        });
      }
    }

    if (measurement && relevant.length > 0) {
      const facts = relevant.flatMap(result => {
        const fact = numericMatch(result);
        if (!fact) return [];
        return [{
          value: fact.value,
          evidence: {
            sourceType: isOfficialResult(result) ? 'official' as const : 'search' as const,
            sourceUrl: result.url,
            snapshot: snapshotOf({ ...result, snippet: fact.excerpt }, 360),
            diff: '原文 ' + measurement.quantity + ' · 来源 ' + fact.quantity,
          },
        }];
      });
      return finish({
        level: 'gray',
        confidence: 0.4,
        reason: facts.every(fact => fact.value === measurement.value)
          ? '对照来源后数值一致，请查看原文的测量或统计口径。'
          : '来源记录的数值有差异，请核对测量精度或统计口径。',
        evidences: dedupe(facts.map(fact => fact.evidence)).slice(0, this.maxSources),
      });
    }

    if (measurement?.kind === 'statistic' && measurement.period) {
      const record = await this.readVehicleProduction?.(measurement);
      if (record && fromAnotherArticle(record)) {
        return finish({
          level: 'gray',
          confidence: 0.4,
          reason: '已找到同一统计期间的行业报告供对照，原文统计口径仍待核对。',
          evidences: [{
            sourceType: 'official',
            sourceUrl: record.url,
            snapshot: snapshotOf(record),
            diff: `原文 ${measurement.quantity} · 中汽协行业报告 ${record.quantity}`,
          }],
          meta: { searchCompleted: true, searchUnavailable: false },
        });
      }
    }

    if (measurement?.kind === 'statistic' && measurement.period && readCandidate && this.statisticalArchiveSearch) {
      meta.archiveChecked = true;
      const reports = await this.statisticalArchiveSearch(measurement).catch(() => []);
      const checked = await Promise.all(reports.filter(report => usableSource({ ...report, title: '' })).slice(0, 3)
        .map(async report => {
          const body = await readCandidate(report.url);
          const fact = body && matchingMeasurement(body, measurement, chineseGovernmentSource(report.url), report.title);
          return fact ? { report, fact } : undefined;
        }));
      const verified = checked.filter(entry => entry !== undefined);
      if (verified.length > 0) {
        return finish({
          level: 'gray',
          confidence: 0.4,
          reason: verified.every(({ fact }) => fact.value === measurement.value)
            ? '在官方发布目录找到正文，报告所列数值与原文一致。'
            : '在官方发布目录找到正文，报告所列数值有差异，请对照统计口径。',
          evidences: verified.map(({ report, fact }) => ({
            sourceType: isOfficialResult(report) ? 'official' : 'search',
            sourceUrl: report.url,
            snapshot: snapshotOf({ ...report, snippet: fact.excerpt }, 360),
            diff: `原文 ${measurement.quantity} · 报告 ${fact.quantity}`,
          })),
          meta: { searchCompleted: true, searchUnavailable: false },
        });
      }
    }

    if (measurement?.kind === 'production') {
      const requestedScope = measurement.productionScope;
      const records = (await Promise.all([
        this.readVehicleProduction?.(measurement),
        this.readAnnualProduction?.(measurement),
      ])).filter((record): record is ProductionRecord => Boolean(record && fromAnotherArticle(record)));
      const scopeMatches = (record: ProductionRecord) => requestedScope === 'bulletin'
        ? record.scope === 'bulletin' || record.scope === 'above-scale'
        : record.scope === requestedScope;
      const betterMatch = (record: ProductionRecord) =>
        Number(requestedScope ? scopeMatches(record) : record.value === measurement.value);
      const first = records.sort((a, b) => betterMatch(b) - betterMatch(a))[0];
      if (first) {
        let reason = first.value === measurement.value
          ? '公开报告中的产量与原文数值一致，可以点开核对统计口径。'
          : '公开报告与原文的产量数值有差异，请核对两者的统计口径。';
        if (requestedScope) {
          reason = !scopeMatches(first) ? '已找到可对照的年度数据，原文注明的统计口径仍待核验。'
            : first.value === measurement.value ? '同口径的公开报告与原文数值一致。'
              : '同口径的公开报告与原文数值有差异，请查看原文。';
        } else if (records.length > 1) {
          reason = '找到不同统计口径的年度资料，可以对照各自的产量和原文。';
        }
        return {
          level: 'gray',
          confidence: 0.4,
          reason,
          evidences: records.slice(0, this.maxSources).map(record => ({
            sourceType: 'official',
            sourceUrl: record.url,
            snapshot: snapshotOf(record, 250),
            diff: '原文 ' + measurement.quantity + ' · ' +
              (record.scope === 'association' ? '中汽协 ' : '统计公报 ') + record.quantity,
          })),
          meta: { ...meta, searchCompleted: true },
        };
      }
    }

    if (relevant.length === 0 && (structuredEvent || measurement)) {
      const record = structuredEvent
        ? await this.readWikidataEvent?.(structuredEvent)
        : measurement && await this.readWikidataMeasurement?.(measurement);
      if (record && fromAnotherArticle(record)) {
        return {
          level: 'gray',
          confidence: 0.4,
          reason: measurement
            ? '找到维基数据中的所测数值，请核对单位、适用条件及引用来源。'
            : '找到维基数据中的相关记录，可以查看日期和引用来源。',
          evidences: [{ sourceType: 'search', sourceUrl: record.url, snapshot: snapshotOf(record) }],
          meta: { ...meta, searchCompleted: true },
        };
      }
    }

    if (quantityMetric && relevant.length === 0 && built.quantitySubject) {
      const product = built.quantitySubject.toLowerCase().replace(/\s+/g, ' ');
      const related = filtered.filter(result =>
        sourcePageKey(result.url) !== (page ? sourcePageKey(page.href) : undefined) &&
        result.title.toLowerCase().replace(/\s+/g, ' ').includes(product));
      if (related.length > 0) {
        return finish({
          level: 'gray',
          confidence: 0.3,
          reason: `找到 ${built.quantitySubject} 的相关资料，仍缺少核对具体额度的证据。`,
          evidences: dedupe(related.map(result => ({
            sourceType: isOfficialResult(result) ? 'official' : 'search',
            sourceUrl: result.url,
            snapshot: snapshotOf(result),
          }))).slice(0, this.maxSources),
        });
      }
    }

    if (quantityMetric && relevant.length > 0) {
      const ranked = relevant.map(result => ({
        result, strength: quantityStrength(result), official: isOfficialResult(result),
      })).sort((a, b) => b.strength - a.strength || Number(b.official) - Number(a.official));
      return finish({
        level: 'gray',
        confidence: 0.4,
        reason: ranked[0]?.strength === 2
          ? `找到讨论「${quantityMetric}」的资料，请核对适用套餐及具体上限。`
          : `目前仅在标题中找到「${quantityMetric}」，可以打开来源核对具体规则。`,
        evidences: dedupe(ranked.map(({ result, strength, official }) => ({
          sourceType: official ? 'official' : 'search',
          sourceUrl: result.url,
          snapshot: snapshotOf(result, 360),
          diff: `${quantityBodyMatches.has(result.url) ? '正文' : strength === 2 ? '摘要' : '标题'}提到：${quantityMetric}`,
        }))).slice(0, this.maxSources),
      });
    }

    const official = relevant.filter(isOfficialResult);
    const unofficial = relevant.filter((result) => !isOfficialResult(result));

    const originalPage = page ? sourcePageKey(page.href) : undefined;
    const leads = relevant.length === 0 && !measurement && weeklySchedule.length === 0 && !quantityMetric && !relativeDayClaim && !ongoingRange
      ? filtered.filter(result => sourcePageKey(result.url) !== originalPage &&
          pageReads.has(result.url) && pageReads.get(result.url) === undefined &&
          matchesTopic(result) && mentionsAnchor(result) && matchesQuote(result, claim.text))
      : [];
    if (leads.length > 0) {
      return finish({
        level: 'gray',
        confidence: 0.35,
        reason: '摘要提到了原文的关键信息，具体日期、范围和适用条件仍待核对。',
        evidences: leads.slice(0, this.maxSources).map(result => ({
          sourceType: 'search',
          sourceUrl: result.url,
          snapshot: snapshotOf(result, 240),
          diff: '资料来自检索摘要',
        })),
      });
    }

    const drafts: EvidenceDraft[] = [];
    for (const result of official.slice(0, this.maxSources)) {
      drafts.push({
        sourceType: 'official',
        sourceUrl: result.url,
        snapshot: snapshotOf(result),
      });
    }
    for (const result of unofficial.slice(0, Math.max(0, this.maxSources - drafts.length))) {
      drafts.push({
        sourceType: 'search',
        sourceUrl: result.url,
        snapshot: snapshotOf(result),
      });
    }

    if (ongoingRange && drafts.length > 0) {
      return finish({
        level: 'gray',
        confidence: 0.35,
        reason: '找到了与原文相关的资料，暂时无法确认这个范围目前是否仍适用。',
        evidences: dedupe(drafts),
      });
    }

    if (hasPercentage && drafts.length > 0) {
      return finish({
        level: 'gray',
        confidence: 0.4,
        reason: '找到了涉及相关比例的资料，具体数值和统计口径仍需核对。',
        evidences: dedupe(drafts),
      });
    }

    if (priceHeading && drafts.length > 0) {
      return finish({
        level: 'gray',
        confidence: 0.4,
        reason: '找到了该型号的参考页面。原文报价仍需结合商家、配置和活动时间核对。',
        evidences: dedupe(drafts),
      });
    }

    if (staleYear !== undefined && timeBound) {
      if (claim.entityType === 'price' && claimYears.length === 0) {
        return finish({
          level: 'gray',
          confidence: 0.25,
          reason: `这是 ${staleYear} 年帖子中的报价，当前报价仍需结合商家、配置和活动时间核对。`,
          evidences: dedupe(drafts),
        });
      }
      const officialCurrent = official.find((result) => mentionsYear(result, currentYear));
      if (officialCurrent) {
        return finish({
          level: 'red',
          confidence: 0.9,
          reason: `原文所述 ${staleYear} 年已过期；官方来源最新信息指向 ${currentYear} 年`,
          evidences: dedupe([
            {
              sourceType: 'official',
              sourceUrl: officialCurrent.url,
              snapshot: snapshotOf(officialCurrent),
            },
            ...drafts,
          ]).slice(0, this.maxSources),
        });
      }

      const sourceLabel = claimYears.length > 0 ? `文中时间 ${staleYear} 年` : `帖子发布于 ${staleYear} 年`;
      return finish({
        level: 'red',
        confidence: 0.8,
        reason: `${sourceLabel}，距今 ${currentYear - staleYear} 年；“现在/开始”等时效表述已不适用于当前时间`,
        evidences: dedupe([
          {
            sourceType: 'measurement',
            snapshot: `${sourceLabel}；系统当前日期 ${today}，已过期 ${currentYear - staleYear} 年`,
          },
          ...drafts,
        ]).slice(0, this.maxSources),
      });
    }

    if (noticeStamp && !isPublication && official.length > 0 &&
        official.every(result => /(?:^|\n)生成日期\s*[:：]/.test(result.snippet) &&
          !/(?:^|\n)(?:印发日期|成文日期)\s*[:：]/.test(result.snippet))) {
      return finish({
        level: 'gray',
        confidence: 0.4,
        reason: '官网列出了生成日期，请打开文件核对正式印发日期。',
        evidences: dedupe(drafts).slice(0, this.maxSources),
      });
    }

    if (!lifecycle && this.semanticVerifier && official.length > 0) {
      const semantic = await this.semanticVerifier.verify({
        claimText: claim.text,
        assertion: claim.assertion,
        currentDate: today,
        sources: official.slice(0, 3).map((source) => ({
          title: source.title,
          url: source.url,
          snippet: source.snippet,
          publishedAt: source.publishedAt,
        })),
      });

      const confirmedByTime = official.slice(0, 3).find(source =>
        matchesExplicitDetails(source, claim, context?.publishedAt));
      if (semantic?.relation === 'supports' && confirmedByTime) {
        const top = confirmedByTime;
        return finish({
          level: 'green',
          confidence: Math.min(0.9, Math.max(0.72, semantic.confidence)),
          reason: `官方来源与原文一致：${semantic.reason}`,
          evidences: dedupe([
            {
              sourceType: 'official',
              sourceUrl: top.url,
              snapshot: snapshotOf(top),
            },
            ...drafts,
          ]).slice(0, this.maxSources),
        });
      }

      if (semantic?.relation === 'contradicts') {
        const top = official[0] as SearchResult;
        return finish({
          level: timeBound ? 'red' : 'orange',
          confidence: Math.min(0.9, Math.max(0.7, semantic.confidence)),
          reason: `官方来源与原文不一致：${semantic.reason}`,
          evidences: dedupe([
            {
              sourceType: 'official',
              sourceUrl: top.url,
              snapshot: snapshotOf(top),
            },
            ...drafts,
          ]).slice(0, this.maxSources),
        });
      }
    }

    const confirmed = official.find((result) => this.confirmsClaim(result, claim, context));
    if (confirmed) {
      return finish({
        level: 'green',
        confidence: 0.72,
        reason: `官方来源仍显示与原文一致的信息：${confirmed.title.slice(0, 40)}（请以官方最新发布为准）`,
        evidences: dedupe([
          {
            sourceType: 'official',
            sourceUrl: confirmed.url,
            snapshot: snapshotOf(confirmed),
          },
          ...drafts,
        ]).slice(0, this.maxSources),
      });
    }

    if (official.length > 0) {
      return finish({
        level: 'gray',
        confidence: 0.4,
        reason: `找到 ${official.length} 个官方来源，已附在证据中，请点击核对（系统无法自动确认原文是否仍适用）`,
        evidences: dedupe(drafts).slice(0, this.maxSources),
      });
    }

    // 没有官方来源时，让模型基于多个检索来源判断“现在是否仍然成立”
    const corroborating = independentSources(relevant);
    if (this.semanticVerifier && corroborating.length >= 2) {
        const semantic = await this.semanticVerifier.verify({
          claimText: claim.text,
          assertion: claim.assertion,
          currentDate: today,
          sources: corroborating.slice(0, 3).map((source) => ({
            title: source.title,
            url: source.url,
            snippet: source.snippet,
            publishedAt: source.publishedAt,
          })),
        });

        const matching = corroborating.slice(0, 3).filter(source =>
          matchesExplicitDetails(source, claim, context?.publishedAt));
        if (semantic?.relation === 'supports' && semantic.confidence >= 0.65 &&
            matching.length >= 2 && hasFreshSource(matching, now)) {
          const top = matching[0] as SearchResult;
          return finish({
            level: 'green',
            confidence: Math.min(0.82, Math.max(0.66, semantic.confidence)),
            reason: `多个检索来源与原文一致（非官方，模型核验）：${semantic.reason}`,
            evidences: dedupe([
              {
                sourceType: 'search',
                sourceUrl: top.url,
                snapshot: snapshotOf(top),
              },
              ...drafts,
            ]).slice(0, this.maxSources),
          });
        }

        if (semantic?.relation === 'contradicts') {
          return finish({
            level: 'gray',
            confidence: 0.35,
            reason: `检索来源显示原文可能已变化：${semantic.reason}（非官方，请点开核对）`,
            evidences: dedupe(drafts).slice(0, this.maxSources),
          });
        }
        // unrelated 只代表模型无法确认，不否决多个来源的关键词一致性；
        // 继续走下面的“多来源一致”判断。
    }

    const supporting = independentSources(relevant.filter(result => this.confirmsClaim(result, claim, context)));
    if (official.length === 0 && supporting.length >= 2 && hasFreshSource(supporting, now)) {
      const top = supporting[0] as SearchResult;
      return finish({
        level: 'green',
        confidence: 0.62,
        reason: `${supporting.length} 个独立来源与原文一致（非官方，建议点开核对）`,
        evidences: dedupe([
          {
            sourceType: 'search',
            sourceUrl: top.url,
            snapshot: snapshotOf(top),
          },
          ...drafts,
        ]).slice(0, this.maxSources),
      });
    }

    if (drafts.length > 0) {
      return finish({
        level: 'gray',
        confidence: 0.3,
        reason: historicalEvent
          ? `这是 ${claimYears.join('、')} 年的历史信息，通常不会随时间变化；以下是当时的资料，可点开核对。`
          : '以下是找到的相关资料，可点开核对原文。',
        evidences: dedupe(drafts).slice(0, this.maxSources),
      });
    }

    if (searchFailure) {
      const kind = classifySearchError(searchFailure);
      let reason = '搜索服务暂时不可用';
      if (kind === 'rate-limit') reason = '搜索请求过于频繁';
      if (kind === 'quota') reason = '搜索额度已用完';
      if (kind === 'auth') reason = '搜索凭证已失效';
      if (kind === 'network') reason = '网络连接失败';
      if (searchFailure.startsWith('QUOTA_CHECK:')) reason = '暂时无法确认搜索额度';
      if (searchFailure.startsWith('QUOTA_RESERVE:')) reason = '搜索额度已到预留线';
      return {
        level: 'gray',
        confidence: 0.2,
        reason: `${reason}，还没有找到可核对的来源；可以稍后重试或用手动搜索。`,
        meta: { ...meta, searchUnavailable: true },
      };
    }

    if (measurement?.kind === 'statistic' && candidateCount > 0) {
      return finish({
        level: 'gray',
        confidence: 0.25,
        reason: '暂未找到能同时对应原文统计期间、指标和口径的资料。',
      });
    }

    if (candidateCount > 0) {
      return finish({
        level: 'gray',
        confidence: 0.25,
        reason: historicalEvent
          ? '这是历史信息，通常不会随时间变化；暂未找到与原文年份一致的资料。'
          : '暂时没有找到与这句话直接相关的最新来源。',
      });
    }

    return finish({
      level: 'gray',
      confidence: 0.2,
      reason: historicalEvent
        ? '这是历史信息，通常不会随时间变化；暂未找到可附上的资料。'
        : this.search
          ? '暂时没有找到可核对的最新来源。'
          : '未配置检索来源，无法核验。',
    });
  }

  /** 抓前 3 条候选（官方优先）的正文，拼进摘要后重试一遍来源过滤 */
  private async enrichWithPageText(
    results: readonly SearchResult[],
    matchesClaim: (result: SearchResult) => boolean,
    isObjectCandidate: (result: SearchResult) => boolean,
    readCandidate: NonNullable<SourceVerificationOptions['fetchPageText']>,
    excerpt?: (candidate: SearchResult, text: string) => string | undefined,
  ): Promise<SearchResult[]> {
    const seen = new Set<string>();
    const candidates = results.filter((result) => {
      if (matchesClaim(result) || isLowQualityUrl(result.url)) return false;
      const key = sourcePageKey(result.url);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return isObjectCandidate(result);
    });
    const ranked = [...candidates].sort(
      (a, b) => Number(isOfficialUrl(b.url)) - Number(isOfficialUrl(a.url)),
    );
    const enriched: SearchResult[] = [];
    for (const candidate of ranked.slice(0, 3)) {
      const text = await readCandidate(candidate.url);
      if (!text) continue;
      const snippet = excerpt
        ? excerpt(candidate, text)
        : `${candidate.snippet}\n${text.slice(0, 1200)}`;
      if (!snippet) continue;
      const merged: SearchResult = {
        ...candidate,
        snippet: snippet.slice(0, 1600),
      };
      if (matchesClaim(merged)) enriched.push(merged);
    }
    return enriched;
  }

  private async checkCompound(
    input: CompoundDetails,
    providers: readonly SearchProvider[],
    fromAnotherArticle: (result: SearchResult) => boolean,
    readCandidate?: SourceVerificationOptions['fetchPageText'],
  ): Promise<CheckOutcome> {
    const found = new Map<string, EvidenceDraft>();
    const mentionsByPage = new Map<string, Map<string, string>>();
    const covered = new Set<string>();
    const queries = input.details.map(detail => redactSensitive(`${input.topic} ${detail.terms}`));
    let triedPriceFallback: string | undefined;
    let hadError = false;
    let searchCompleted = false;
    const allResults: SearchResult[] = [];

    const absorb = (result: SearchResult): void => {
      const key = sourcePageKey(result.url);
      if (!key || isLowQualityUrl(result.url)) return;
      const mentions = detailMentions(result, input);
      if (mentions.length === 0) return;
      const previous = mentionsByPage.get(key) ?? new Map<string, string>();
      for (const { detail, excerpt } of mentions) {
        if (!previous.has(detail.label)) previous.set(detail.label, excerpt);
        covered.add(detail.label);
      }
      mentionsByPage.set(key, previous);
      const details = [...previous.keys()];
      found.set(key, {
        sourceType: isOfficialUrl(result.url) ? 'official' : 'search',
        sourceUrl: result.url,
        snapshot: snapshotOf({ ...result, snippet: [...new Set(previous.values())].join('。') }, 320),
        diff: (input.price ? '来源提到的报价：' : '摘要出现这些片段中的数字：') + details.join('；'),
      });
    };

    const searchDetails = async (provider: SearchProvider, searchQueries: string[]): Promise<void> => {
      const results = await Promise.allSettled(searchQueries.map(query => provider.search(query)));
      for (const response of results) {
        if (response.status === 'rejected') {
          hadError = true;
          continue;
        }
        searchCompleted = true;
        const independent = response.value.filter(fromAnotherArticle);
        allResults.push(...independent);
        for (const result of independent) absorb(result);
      }
    };

    for (const provider of providers) {
      const outstanding = queries.filter((_, index) => !covered.has(input.details[index]!.label));
      await searchDetails(provider, outstanding);
      if (input.price && provider === this.search && covered.size < input.details.length && !triedPriceFallback) {
        triedPriceFallback = redactSensitive(input.price.fallbackQuery);
        await searchDetails(provider, [triedPriceFallback]);
      }
      if (covered.size === input.details.length) break;
    }

    // 摘要里没出现剩余数字细节时，抓“提到该主题”的前几条候选正文再试一遍；
    // 铁路公告这类页面常把“第60天至第17天”等细节写在正文而非摘要里。
    if (readCandidate && covered.size < input.details.length) {
      const usedKeys = new Set(input.price ? [] : found.keys());
      const candidates = allResults.filter((result) => {
        if (isLowQualityUrl(result.url) || !mentionsCompoundTopic(result, input)) return false;
        const key = sourcePageKey(result.url);
        if (!key || usedKeys.has(key)) return false;
        usedKeys.add(key);
        return true;
      });
      const ranked = [...candidates].sort(
        (a, b) => Number(isOfficialUrl(b.url)) - Number(isOfficialUrl(a.url)),
      );
      for (const candidate of ranked.slice(0, 3)) {
        const text = await readCandidate(candidate.url);
        if (!text) continue;
        absorb({ ...candidate, snippet: `${candidate.snippet}\n${text.slice(0, 1200)}` });
        if (covered.size === input.details.length) break;
      }
    }

    const rankedSources = [...found.entries()].sort(([, a], [, b]) =>
      Number(b.sourceType === 'official') - Number(a.sourceType === 'official'));
    const firstPerPrice = input.price ? input.details.flatMap(detail => {
      const source = rankedSources.find(([key]) => mentionsByPage.get(key)?.has(detail.label));
      return source ? [source[1]] : [];
    }) : [];
    const evidences = dedupe([...firstPerPrice, ...rankedSources.map(([, source]) => source)])
      .slice(0, this.maxSources);
    const visibleDetails = input.details.filter(detail =>
      evidences.some(evidence => evidence.diff?.includes(detail.label)));
    const manualQuery = input.price?.query ?? (input.topic + ' 最新规定');
    return {
      level: 'gray',
      confidence: evidences.length > 0 ? 0.4 : 0.2,
      reason: evidences.length > 0
        ? (input.price
          ? '找到 ' + visibleDetails.length + ' / ' + input.details.length + ' 种报价的资料，请核对报价日期和活动条件。'
          : '找到提及 ' + visibleDetails.length + ' / ' + input.details.length + ' 项细节的资料，请核对发布日期和适用范围。')
        : hadError
          ? '部分检索请求暂不可用，暂未找到这些细节的来源。'
          : input.price ? '已按各类报价分别检索，暂未找到对应机型、配置和价格的资料。'
            : '已按句中的数字和时间范围分别检索，暂未找到对应资料。',
      evidences,
      meta: {
        query: [...queries, triedPriceFallback].filter(Boolean).join(' ｜ '),
        webQuery: manualQuery,
        searchUnavailable: hadError && visibleDetails.length < input.details.length,
        searchCompleted,
      },
    };
  }

  /** 官方来源是否仍出现与断言、上下文一致的关键词 */
  private confirmsClaim(result: SearchResult, claim: Claim, context?: ClaimContext): boolean {
    if (windowsLifecycleClaim(claim.text)) return false;
    if (!matchesExplicitDetails(result, claim, context?.publishedAt)) return false;
    const assertionTokens = keywordTokens(claim.assertion);
    const contextTokens = keywordTokens(`${context?.pageTitle ?? ''} ${claim.text}`);
    const resultTokens = new Set(keywordTokens(`${result.title} ${result.snippet}`));
    const resultText = `${result.title} ${result.snippet}`;

    // 历史事件（“2016 年开通”）必须由来源提到对应年份，避免用泛化页面冒充确认
    const years = extractYears(claim.text);
    const historical = years.length > 0 && HISTORICAL_EVENT.test(claim.text);
    if (historical && !years.some((year) => resultText.includes(String(year)))) {
      return false;
    }

    const hasAssertion =
      assertionTokens.length === 0 || assertionTokens.some((token) => resultTokens.has(token));
    const hasContext =
      contextTokens.length === 0 || contextTokens.some((token) => resultTokens.has(token));
    return hasAssertion && hasContext;
  }
}
