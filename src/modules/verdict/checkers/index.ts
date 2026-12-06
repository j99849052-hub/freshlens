import { VerdictEngine } from '../engine.ts';
import { createFetchProber, LinkProbeChecker, type LinkProber } from './link-probe.ts';
import { BingRssSearchProvider, type SearchProvider } from './search/bing-rss.ts';
import { CachingSearchProvider } from './search/fallback.ts';
import type { readAnnualProduction } from './search/annual-production.ts';
import type { readVehicleProduction } from './search/vehicle-production.ts';
import type { StatisticalArchiveSearch } from './search/statistical-archive.ts';
import type { ScheduleArchiveSearch } from './search/schedule-archive.ts';
import type { NewsArchiveSearch } from './search/news-archive.ts';
import { readWindowsLifecycle } from './search/windows-lifecycle.ts';
import type { readWikidataEvent, readWikidataMeasurement } from './search/wikidata.ts';
import { ZhihuGlobalSearchProvider } from './search/zhihu.ts';
import { SeasonalContentChecker } from './seasonal.ts';
import type { SemanticVerifier } from './semantic/types.ts';
import { SourceVerificationChecker } from './source-verification.ts';

export { LinkProbeChecker, createFetchProber, extractUrl } from './link-probe.ts';
export type { LinkProbeCheckerOptions, LinkProber } from './link-probe.ts';
export { SourceVerificationChecker } from './source-verification.ts';
export type { SourceVerificationOptions } from './source-verification.ts';
export { SeasonalContentChecker } from './seasonal.ts';
export type { SeasonalContentOptions } from './seasonal.ts';
export {
  DeepSeekClient,
  DeepSeekSemanticVerifier,
  parseSemanticJson,
  selectRelevantExcerpt,
} from './semantic/deepseek.ts';
export type { DeepSeekClientOptions } from './semantic/deepseek.ts';
export type {
  SemanticRelation,
  SemanticSource,
  SemanticVerificationInput,
  SemanticVerifier,
  SemanticVerifierOptions,
  SemanticVerdict,
} from './semantic/types.ts';
export { ZhihuGlobalSearchProvider } from './search/zhihu.ts';
export {
  ZhihuCliSearchProvider,
  defaultZhihuCliPath,
  isZhihuCliAuthenticated,
  parseZhihuCliResults,
  runCli,
} from './search/zhihu-cli.ts';
export type { CliRunner, ZhihuCliSearchProviderOptions } from './search/zhihu-cli.ts';
export { BingRssSearchProvider, parseBingRss } from './search/bing-rss.ts';
export type { SearchProvider, SearchResult } from './search/bing-rss.ts';
export { BochaSearchProvider } from './search/bocha.ts';
export type { BochaSearchProviderOptions } from './search/bocha.ts';
export { SearXNGSearchProvider, searxngProviderFromEnv } from './search/searxng.ts';
export { ShanghaiGovSearchProvider } from './search/shanghai-gov.ts';
export type { SearXNGSearchProviderOptions } from './search/searxng.ts';
export {
  SogouWechatSearchProvider,
  parseSogouWechatHtml,
  sogouWechatProviderFromEnv,
} from './search/sogou-wechat.ts';
export type { SogouWechatSearchProviderOptions } from './search/sogou-wechat.ts';
export { FallbackSearchProvider } from './search/fallback.ts';
export {
  CachingSearchProvider,
  classifySearchError,
} from './search/fallback.ts';
export type { CachingSearchProviderOptions, SearchErrorKind } from './search/fallback.ts';
export {
  createPageTextFetcher,
  fetchPageText,
  htmlToText,
  pageTextFetcherFromEnv,
} from './search/page-text.ts';
export type { PageTextCacheOptions, PageTextFetcherOptions } from './search/page-text.ts';
export {
  DEFAULT_TOPIC_RULES,
  buildOfficialQuery,
  claimHint,
  cleanTitle,
  contextSubject,
  contextTransitLine,
  directedOfficialQueries,
  extractCity,
  extractStation,
  extractTransitLine,
  extractVenue,
  isOfficialUrl,
  isRelevant,
  keywordTokens,
  matchTopic,
  matchesTopicDomain,
  overlapCount,
  productModels,
} from './search/official.ts';
export type { OfficialQuery, OfficialTopicRule } from './search/official.ts';

export interface DefaultEngineOptions {
  secondaryWebSearch?: SearchProvider;
  probe?: LinkProber;
  minConfidence?: number;
  /** 检索来源；false 表示关闭联网检索（仅用时间计算核验） */
  search?: SearchProvider | false;
  officialNoticeSearch?: SearchProvider;
  readWindowsLifecycle?: typeof readWindowsLifecycle;
  readWikidataEvent?: typeof readWikidataEvent;
  readWikidataMeasurement?: typeof readWikidataMeasurement;
  readAnnualProduction?: typeof readAnnualProduction;
  readVehicleProduction?: typeof readVehicleProduction;
  newsArchiveSearch?: NewsArchiveSearch;
  statisticalArchiveSearch?: StatisticalArchiveSearch;
  scheduleArchiveSearch?: ScheduleArchiveSearch;
  /** 主搜索（付费兜底，如博查），免费层无结果时才调用 */
  primarySearch?: SearchProvider;
  /** 核对知乎问题页和专栏时使用的免费额度搜索。 */
  zhihuSearch?: SearchProvider;
  /** 搜狗微信搜索（免费额度层），需显式启用 */
  wechatSearch?: SearchProvider;
  /** 可选的语义核验器（DeepSeek） */
  semanticVerifier?: SemanticVerifier;
  /** 可选的候选原文抓取器：摘要对不上数字/日期时抓正文比对 */
  fetchPageText?: (url: string) => Promise<string | undefined>;
}

/**
 * 生产默认引擎：
 * - 链接：真实 HTTP 实测；
 * - 日期/政策/价格/版本/产品：官方来源检索 + 时间计算；
 * - 检索不可用时自动退化为时间判断，不编造来源。
 */
export function createDefaultEngine(options: DefaultEngineOptions = {}): VerdictEngine {
  const probe = options.probe ?? createFetchProber();
  const search =
    options.search === false
      ? undefined
      : new CachingSearchProvider(options.search ?? new BingRssSearchProvider());

  return new VerdictEngine({ minConfidence: options.minConfidence })
    .register(new LinkProbeChecker({ probe }))
    .register(
      new SourceVerificationChecker({
        search,
        secondaryWebSearch: options.search === false || !options.secondaryWebSearch
          ? undefined : new CachingSearchProvider(options.secondaryWebSearch),
        officialNoticeSearch: options.search !== false && options.officialNoticeSearch
          ? new CachingSearchProvider(options.officialNoticeSearch) : undefined,
        primarySearch: options.search === false ? undefined : options.primarySearch,
        zhihuSearch: options.search === false ? undefined : options.zhihuSearch,
        wechatSearch: options.search === false ? undefined : options.wechatSearch,
        semanticVerifier: options.semanticVerifier,
        fetchPageText: options.fetchPageText,
        readWindowsLifecycle: options.search === false ? undefined :
          options.readWindowsLifecycle ?? (options.search === undefined ? readWindowsLifecycle : undefined),
        readWikidataEvent: options.search === false ? undefined : options.readWikidataEvent,
        readWikidataMeasurement: options.search === false ? undefined : options.readWikidataMeasurement,
        readAnnualProduction: options.search === false ? undefined : options.readAnnualProduction,
        readVehicleProduction: options.search === false ? undefined : options.readVehicleProduction,
        newsArchiveSearch: options.search === false ? undefined : options.newsArchiveSearch,
        statisticalArchiveSearch: options.search === false ? undefined : options.statisticalArchiveSearch,
        scheduleArchiveSearch: options.search === false ? undefined : options.scheduleArchiveSearch,
      }),
    )
    .register(new SeasonalContentChecker());
}
