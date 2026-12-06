import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AnnotationService, type CachedVerdict } from './modules/api/annotation-service.ts';
import { createApiServer } from './modules/api/server.ts';
import { redactForLog, UsageMeter } from './modules/compliance/index.ts';
import { createInMemoryStore, FileAnnotationCache } from './modules/storage/index.ts';
import {
  createDefaultEngine,
  BingRssSearchProvider,
  BochaSearchProvider,
  DeepSeekClient,
  DeepSeekSemanticVerifier,
  defaultZhihuCliPath,
  FallbackSearchProvider,
  isZhihuCliAuthenticated,
  pageTextFetcherFromEnv,
  searxngProviderFromEnv,
  ShanghaiGovSearchProvider,
  sogouWechatProviderFromEnv,
  ZhihuCliSearchProvider,
  ZhihuGlobalSearchProvider,
} from './modules/verdict/checkers/index.ts';
import type { SearchProvider, SemanticVerifier } from './modules/verdict/checkers/index.ts';
import { readWindowsLifecycle } from './modules/verdict/checkers/search/windows-lifecycle.ts';
import { readAnnualProduction } from './modules/verdict/checkers/search/annual-production.ts';
import { createVehicleReportReader } from './modules/verdict/checkers/search/vehicle-production.ts';
import { readWikidataEvent, readWikidataMeasurement } from './modules/verdict/checkers/search/wikidata.ts';
import { SocialDataXProvider } from './modules/verdict/checkers/search/socialdatax.ts';
import { createNewsArchiveSearch } from './modules/verdict/checkers/search/news-archive.ts';
import { createStatisticalArchiveSearch } from './modules/verdict/checkers/search/statistical-archive.ts';
import { createScheduleArchiveSearch } from './modules/verdict/checkers/search/schedule-archive.ts';
import { SogouWebSearchProvider } from './modules/verdict/checkers/search/sogou-web.ts';

const port = Number(process.env.PORT ?? 8787);
const zhihuSecret = process.env.ZHIHU_ACCESS_SECRET?.trim();

function logInfo(message: string): void {
  console.log(redactForLog(message));
}

function meteredSearch(provider: SearchProvider, meter: UsageMeter): SearchProvider {
  return {
    async search(query: string) {
      try {
        return await provider.search(query);
      } finally {
        meter.recordSearch();
      }
    },
  };
}

function meteredVerifier(verifier: SemanticVerifier, meter: UsageMeter): SemanticVerifier {
  return {
    async verify(input) {
      meter.recordLlm();
      return verifier.verify(input);
    },
  };
}

function resolvePrimarySearch(): SearchProvider | undefined {
  const bochaKey = resolveBochaKey();
  if (!bochaKey) return undefined;
  console.log(redactForLog('已启用博查搜索（付费兜底层，免费层无结果时才调用）'));
  return new BochaSearchProvider({ apiKey: bochaKey });
}

/**
 * 知乎检索优先用 Access Secret；没有时回退到官方 CLI（全网 → 社区），
 * 这样已有的 CLI 凭证不会被白白闲置。
 */
async function resolveZhihuSearch(): Promise<SearchProvider | undefined> {
  if (zhihuSecret) {
    console.log(redactForLog('知乎全网搜索已启用，每次调用前核对免费额度'));
    return new ZhihuGlobalSearchProvider(zhihuSecret);
  }

  const cliPath = defaultZhihuCliPath();
  if (!cliPath || !(await isZhihuCliAuthenticated(cliPath))) return undefined;

  console.log(redactForLog(`已启用知乎官方 CLI 搜索：${cliPath}`));
  const globalSearch = new ZhihuCliSearchProvider({ binaryPath: cliPath });
  const communitySearch = new ZhihuCliSearchProvider({ binaryPath: cliPath, mode: 'zhihu' });
  return {
    async search(query: string) {
      try {
        return await globalSearch.search(query);
      } catch {
        return communitySearch.search(query);
      }
    },
  };
}

/** 读取博查密钥：环境变量优先，其次用户目录下的本地密钥文件（不进仓库） */
function resolveBochaKey(): string | undefined {
  const fromEnv = process.env.BOCHA_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const keyFile = join(homedir(), '.freshlens', 'bocha.key');
  if (existsSync(keyFile)) {
    const key = readFileSync(keyFile, 'utf8').trim();
    if (key) return key;
  }
  return undefined;
}

/** 读取 DeepSeek 密钥：环境变量优先，其次用户目录下的本地密钥文件（不进仓库） */
function resolveDeepSeekKey(): string | undefined {
  const fromEnv = process.env.DEEPSEEK_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const keyFile = join(homedir(), '.freshlens', 'deepseek.key');
  if (existsSync(keyFile)) {
    const key = readFileSync(keyFile, 'utf8').trim();
    if (key) return key;
  }
  return undefined;
}

function resolveSemanticVerifier(): SemanticVerifier | undefined {
  const apiKey = resolveDeepSeekKey();
  if (!apiKey) {
    console.log(
      redactForLog(
        '未检测到 DeepSeek 密钥，语义核验关闭。可设置 DEEPSEEK_API_KEY 或写入 ~/.freshlens/deepseek.key。',
      ),
    );
    return undefined;
  }

  console.log(redactForLog('已启用 DeepSeek 语义核验（官方来源 vs 原文）'));
  return new DeepSeekSemanticVerifier(
    new DeepSeekClient({
      apiKey,
      model: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
    }),
  );
}

/** 免费检索层：配置了 SearXNG 实例时用聚合搜索，否则退回 Bing RSS */
function resolveFreeSearch(searxng: SearchProvider | undefined): SearchProvider {
  if (searxng) {
    console.log(redactForLog('已启用 SearXNG 聚合搜索（免费层），失败时自动回退 Bing RSS'));
    return new FallbackSearchProvider([searxng, new BingRssSearchProvider()]);
  }
  return new BingRssSearchProvider();
}

async function main(): Promise<void> {
  // 检索级联：免费聚合层（SearXNG/Bing RSS）→ 免费额度层（知乎 + 搜狗微信）→ 付费兜底（博查）
  const primarySearch = resolvePrimarySearch();
  const semanticVerifier = resolveSemanticVerifier();
  const zhihuSearch = await resolveZhihuSearch();
  const searxng = searxngProviderFromEnv();
  const freeSearch = resolveFreeSearch(searxng);
  const sogou = sogouWechatProviderFromEnv();
  const socialKeyFile = join(homedir(), '.freshlens', 'socialdatax.key');
  const socialKey = process.env.SOCIALDATAX_API_KEY?.trim() ||
    (existsSync(socialKeyFile) ? readFileSync(socialKeyFile, 'utf8').trim() : undefined);
  const meter = new UsageMeter();
  const meteredFetch: typeof fetch = (input, init) => {
    meter.recordSearch();
    return fetch(input, init);
  };
  const social = socialKey ? new SocialDataXProvider(socialKey, meteredFetch) : undefined;
  const wechatProviders = [...(sogou ? [meteredSearch(sogou, meter)] : []), ...(social ? [social] : [])];
  const wechatSearch = wechatProviders.length > 1 ? new FallbackSearchProvider(wechatProviders) : wechatProviders[0];
  if (sogou) {
    console.log(redactForLog('已启用搜狗微信搜索（免费额度层，SOGOU_WECHAT=1）'));
  }
  if (!zhihuSearch && !primarySearch && !searxng && !wechatSearch) {
    console.log(redactForLog(
      '全网检索将使用 Bing RSS，上海相关规则更新另查上海政务门户，历史事件可补查维基数据。' +
      '可启用增强层：npm run connect:zhihu（知乎）、SOGOU_WECHAT=1（公众号）、' +
      'SEARXNG_BASE_URL（聚合搜索）、~/.freshlens/bocha.key（博查兜底）。' +
      '启动后访问 /health 的 layers 字段可确认实际启用的层。',
    ));
  }

  // 判定落盘缓存：TTL 按判定等级分级（绿/灰 24h、红/橙 12h），见 annotation-service.verdictTtlMs
  const cache = new FileAnnotationCache<CachedVerdict>(
    process.env.FRESHLENS_CACHE_FILE?.trim() || join(homedir(), '.freshlens', 'verdicts.json'),
  );

  const officialNoticeSearch = new ShanghaiGovSearchProvider(async (input, init) => {
    meter.recordSearch();
    return fetch(input, init);
  });
  const readPublicPage = pageTextFetcherFromEnv();
  const fetchPageText = async (url: string) => {
    const text = await readPublicPage(url);
    if (!social || text || URL.parse(url)?.hostname !== 'mp.weixin.qq.com') return text;
    return social.articleText(url).catch(() => undefined);
  };
  if (process.env.JINA_API_KEY?.trim()) {
    console.log(redactForLog('候选原文抓取已启用（直连失败时回退 Jina Reader）'));
  }

  // /health 诊断层：列出当前装配的核验层，方便确认哪些检索/语义能力已启用
  const layers: string[] = [];
  if (searxng) layers.push('search:searxng');
  layers.push('search:bing-rss');
  layers.push('search:sogou-web-secondary');
  layers.push('search:shanghai-gov-notices');
  layers.push('search:wikidata-events');
  layers.push('search:wikidata-measurements');
  layers.push('search:nbs-annual-production');
  layers.push('search:nbs-release-index');
  layers.push('search:publisher-schedule-index');
  layers.push('search:miit-vehicle-production');
  layers.push('search:recent-publisher-index');
  if (zhihuSearch) layers.push('search:zhihu');
  if (sogou) layers.push('search:sogou-wechat');
  if (social) layers.push('search:socialdatax', 'page-text:socialdatax');
  if (primarySearch) layers.push('search:bocha');
  if (semanticVerifier) layers.push('semantic:deepseek');
  layers.push('page-text-fetch');
  if (process.env.JINA_API_KEY?.trim()) layers.push('page-text:jina');
  console.log(redactForLog(`当前核验层：${layers.join('、')}`));
  const engine = createDefaultEngine({
    search: meteredSearch(freeSearch, meter),
    secondaryWebSearch: meteredSearch(new SogouWebSearchProvider(), meter),
    officialNoticeSearch,
    newsArchiveSearch: createNewsArchiveSearch(),
    statisticalArchiveSearch: createStatisticalArchiveSearch(),
    scheduleArchiveSearch: createScheduleArchiveSearch(),
    fetchPageText,
    readWindowsLifecycle,
    readWikidataEvent: event => readWikidataEvent(event, meteredFetch),
    readWikidataMeasurement: measurement => readWikidataMeasurement(measurement, meteredFetch),
    readAnnualProduction: measurement => readAnnualProduction(measurement, meteredFetch),
    readVehicleProduction: createVehicleReportReader(meteredFetch),
    primarySearch: primarySearch ? meteredSearch(primarySearch, meter) : undefined,
    zhihuSearch: zhihuSearch ? meteredSearch(zhihuSearch, meter) : undefined,
    wechatSearch,
    semanticVerifier: semanticVerifier ? meteredVerifier(semanticVerifier, meter) : undefined,
  });

  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine,
    cache,
  });

  const server = createApiServer({
    service,
    protectSearchQuota: zhihuSearch !== undefined || social !== undefined,
    usage: () => meter.snapshot(),
    layers,
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(redactForLog(`时效镜标注服务已启动 http://127.0.0.1:${port}/health`));
  });

  function shutdown(): void {
    cache.flush();
    server.close(() => process.exit(0));
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();
