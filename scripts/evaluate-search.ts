import { ExtractionEngine } from '../src/modules/extraction/index.ts';
import {
  BingRssSearchProvider,
  createPageTextFetcher,
  searxngProviderFromEnv,
  ShanghaiGovSearchProvider,
  SogouWechatSearchProvider,
  SourceVerificationChecker,
} from '../src/modules/verdict/checkers/index.ts';
import type { SearchProvider, SearchResult } from '../src/modules/verdict/checkers/index.ts';
import type { ClaimContext } from '../src/modules/verdict/types.ts';
import { readWikidataEvent, readWikidataMeasurement } from '../src/modules/verdict/checkers/search/wikidata.ts';
import { readAnnualProduction } from '../src/modules/verdict/checkers/search/annual-production.ts';
import { readVehicleProduction } from '../src/modules/verdict/checkers/search/vehicle-production.ts';

interface SearchSample {
  name: string;
  text: string;
  context: ClaimContext;
  subject: RegExp;
  details: readonly RegExp[];
}

const samples: SearchSample[] = [
  {
    name: '铁路预约范围',
    text: '自7月20日起，京沪高铁试点火车票预约购票服务，旅客可在开车前第60天至第17天填报预约需求。',
    context: { pageUrl: 'https://zhuanlan.zhihu.com/p/2062818534410004180',
      pageTitle: '这些新增的火车票预约购票服务，你都知道吗？', publishedAt: '2026-07-21' },
    subject: /京沪.*(预约|预订)|(?:预约|预订).*京沪/,
    details: [/第?30\s*天?\s*(?:至|到|—|-)\s*第?17\s*天/],
  },
  {
    name: 'Python 正式发行',
    text: 'Python 3.14.0 于 2025 年 10 月 7 日正式发布。',
    context: { pageTitle: 'Python 版本记录' },
    subject: /Python/i,
    details: [/3\.14\.0/, /2025[年/-]\s*10[月/-]\s*0?7|(?:oct(?:ober)?\.?\s+7|7\s+oct(?:ober)?)\s*,?\s+2025/i],
  },
  {
    name: '上海博物馆人民广场馆开放时间',
    text: '上海博物馆人民广场馆每周二至周日9:00—17:00开放，周一闭馆。',
    context: { pageTitle: '上海博物馆人民广场馆参观指南' },
    subject: /上海博物馆|Shanghai Museum/i,
    details: [/人民广场|People(?:['’]s)?\s+Square/i, /0?9:00\s*[–—~至-]\s*17:00/],
  },
  {
    name: '红米历史报价',
    text: '8+256GB：日常价1499 元，今日直播价 1299元',
    context: { pageUrl: 'https://zhuanlan.zhihu.com/p/667431355',
      pageTitle: '2024 年手机推荐攻略', sectionHeading: '红米 Note13 Pro', publishedAt: '2024-06-07' },
    subject: /(?:红米|Redmi)\s*Note\s*13\s*Pro/i,
    details: [/日常价\s*1499/, /直播价\s*1299/],
  },
  {
    name: 'Redmi 历史报价',
    text: '12+256GB：日常价 1349 元，今日直播价1199 元',
    context: { pageUrl: 'https://zhuanlan.zhihu.com/p/667431355',
      pageTitle: '2024 年手机推荐攻略', sectionHeading: 'Redmi Note 12T Pro', publishedAt: '2024-06-07' },
    subject: /(?:红米|Redmi)\s*Note\s*12T\s*Pro/i,
    details: [/日常价\s*1349/, /直播价\s*1199/],
  },
  {
    name: 'Node.js 正式发行',
    text: 'Node.js 22.0.0 于 2024 年 4 月 24 日正式发布。',
    context: { pageTitle: 'Node.js 版本记录' },
    subject: /node\.?js/i,
    details: [/22\.0\.0/, /2024[年/-]\s*0?4[月/-]\s*24|apr(?:il)?\.?\s+24|24\s+apr(?:il)?/i],
  },
  {
    name: '故宫周一闭馆',
    text: '故宫博物院每周一闭馆，法定节假日除外。',
    context: { pageTitle: '故宫博物院参观指南' },
    subject: /故宫博物院|Palace Museum/i,
    details: [/周一|Monday/i, /闭馆|closed/i],
  },
  {
    name: '阿波罗11号首次登月',
    text: '阿波罗11号于1969年7月20日登陆月球。',
    context: { pageTitle: '阿波罗11号首次登月' },
    subject: /阿波罗\s*11|Apollo\s*11/i,
    details: [/1969/, /7月20日|July\s+20|20\s+July/i],
  },
  {
    name: '深圳地铁机场站',
    text: '深圳地铁11号线经过机场站。',
    context: { pageTitle: '深圳地铁11号线线路说明' },
    subject: /深圳.*地铁.*11|深圳.*11号线/,
    details: [/11\s*号线/, /机场站/],
  },
  {
    name: 'GitHub 免费额度',
    text: 'GitHub Free 私有仓库每月包含 2000 分钟 GitHub Actions 运行时间。',
    context: { pageTitle: 'GitHub Actions 计费说明' },
    subject: /GitHub.*Actions/i,
    details: [/2,?000/, /minutes|分钟/i],
  },
];

const blindSamples: SearchSample[] = [
  {
    name: '天问一号发射',
    text: '天问一号于2020年7月23日发射升空。',
    context: { pageTitle: '中国首次火星探测任务' },
    subject: /天问一号|Tianwen.?1/i,
    details: [/2020/, /7月\s*23日|07-23|July\s+23|23\s+July/i],
  },
  {
    name: '北京中轴线列入世界遗产',
    text: '北京中轴线于2024年7月27日被列入《世界遗产名录》。',
    context: { pageTitle: '北京中轴线申遗历程' },
    subject: /北京中轴线|Beijing Central Axis/i,
    details: [/2024/, /7月\s*27日|07-27|July\s+27|27\s+July/i, /世界遗产|World Heritage/i],
  },
  {
    name: '苏州博物馆本馆闭馆日',
    text: '苏州博物馆本馆每周一闭馆，法定节假日除外。',
    context: { pageTitle: '苏州博物馆本馆参观指南' },
    subject: /苏州博物馆|Suzhou Museum/i,
    details: [/本馆|main museum/i, /周一|Monday/i, /闭馆|closed/i],
  },
  {
    name: '北京地铁天安门东站',
    text: '北京地铁1号线经过天安门东站。',
    context: { pageTitle: '北京地铁1号线线路说明' },
    subject: /北京地铁|Beijing Subway/i,
    details: [/(?:北京.*)?1\s*号线|Line 1/i, /天安门东站|Tian.?anmen East/i],
  },
  {
    name: '常压下水的沸点',
    text: '在标准大气压下，水的沸点为100摄氏度。',
    context: { pageTitle: '物理常识中的气压与沸点' },
    subject: /水的沸点|boiling point of water/i,
    details: [/标准大气压|standard atmospheric pressure/i, /100\s*(?:摄氏度|°\s*C|℃)/i],
  },
  {
    name: '巴黎奥运会开幕',
    text: '2024年巴黎奥运会于2024年7月26日开幕。',
    context: { pageTitle: '巴黎奥运会时间线' },
    subject: /巴黎奥运|Paris 2024/i,
    details: [/2024/, /7月\s*26日|07-26|July\s+26|26\s+July/i, /开幕|opening/i],
  },
  {
    name: 'Django 5.0 发布',
    text: 'Django 5.0 于2023年12月4日正式发布。',
    context: { pageTitle: 'Django 发行历史' },
    subject: /Django/i,
    details: [/5\.0/, /2023/, /12月\s*4日|12-04|December\s+4|4\s+December/i],
  },
  {
    name: '港珠澳大桥全长',
    text: '港珠澳大桥全长约55公里。',
    context: { pageTitle: '港珠澳大桥工程概况' },
    subject: /港珠澳大桥|Hong Kong.Zhuhai.Macao Bridge/i,
    details: [/全长|总长|长度|length|long/i, /55\s*(?:公里|千米|km|kilomet)/i],
  },
  {
    name: '上海迪士尼乐园开园',
    text: '上海迪士尼乐园于2016年6月16日正式开园。',
    context: { pageTitle: '上海迪士尼乐园发展历程' },
    subject: /上海迪[士斯]尼|Shanghai Disney/i,
    details: [/2016/, /6月\s*16日|06-16|June\s+16|16\s+June/i, /开园|正式开放日期|open/i],
  },
  {
    name: '新能源汽车年度产量',
    text: '2024年中国新能源汽车产量为1288.8万辆。',
    context: { pageTitle: '中国新能源汽车年度统计' },
    subject: /新能源汽车|new energy vehicle/i,
    details: [/2024/, /产量|production/i, /1[,]?288\.8\s*万|12\.888\s*million/i],
  },
];

const annualSamples: SearchSample[] = [
  {
    name: '2024年新能源汽车产量（协会口径）',
    text: '2024年中国新能源汽车产量为1288.8万辆。',
    context: { pageTitle: '2024年汽车产量' },
    subject: /新能源汽车/,
    details: [/2024/, /产量/, /1[,]?288\.8\s*万辆/],
  },
  {
    name: '2023年新能源汽车产量（统计公报口径）',
    text: '2023年中国新能源汽车产量为944.3万辆。',
    context: { pageTitle: '2023年新能源汽车产量' },
    subject: /新能源汽车/,
    details: [/2023/, /产量/, /944\.3\s*万辆/],
  },
  {
    name: '2024年粗钢产量',
    text: '2024年中国粗钢产量为100509.1万吨。',
    context: { pageTitle: '2024年工业产品产量' },
    subject: /粗钢/,
    details: [/2024/, /产量/, /100[,]?509\.1\s*万吨/],
  },
  {
    name: '2025年汽车产量',
    text: '2025年中国汽车产量为3477.8万辆。',
    context: { pageTitle: '2025年工业产品产量' },
    subject: /汽车/,
    details: [/2025/, /产量/, /3[,]?477\.8\s*万辆/],
  },
];

const providers = {
  bing: new BingRssSearchProvider(fetch, 4000),
  wechat: new SogouWechatSearchProvider({ timeoutMs: 4000 }),
  searxng: searxngProviderFromEnv(),
};
type ProviderName = keyof typeof providers;
const isProvider = (name: string): name is ProviderName => Object.hasOwn(providers, name);
const readPageText = createPageTextFetcher();
const officialNotices = new ShanghaiGovSearchProvider();

async function evaluate(providerName: ProviderName, sample: SearchSample, wikidata: boolean, annualStats: boolean, industry: boolean) {
  const searchProvider = providers[providerName];
  if (!searchProvider) throw new Error('实测 SearXNG 需要配置有效的 SEARXNG_BASE_URL');
  const candidates = new Map<string, SearchResult>();
  let requests = 0;
  let failures = 0;
  let pagesRead = 0;
  const fetchPageText = async (url: string) => {
    const text = await readPageText(url);
    if (text) pagesRead += 1;
    return text;
  };
  const provider: SearchProvider = {
    async search(query) {
      requests += 1;
      try {
        const results = await searchProvider.search(query);
        for (const result of results) candidates.set(result.url, result);
        return results;
      } catch (error) {
        failures += 1;
        throw error;
      }
    },
  };
  const checker = new SourceVerificationChecker(providerName === 'wechat'
    ? { wechatSearch: provider, fetchPageText }
    : {
        search: provider,
        fetchPageText,
        readWikidataEvent: wikidata ? readWikidataEvent : undefined,
        readWikidataMeasurement: wikidata ? readWikidataMeasurement : undefined,
        readAnnualProduction: annualStats ? readAnnualProduction : undefined,
        readVehicleProduction: industry ? readVehicleProduction : undefined,
        officialNoticeSearch: {
          async search(query) {
            const results = await officialNotices.search(query);
            for (const result of results) candidates.set(result.url, result);
            return results;
          },
        },
      });
  const extracted = await new ExtractionEngine().extract({ pageId: sample.name, text: sample.text });
  const claim = extracted.claims[0];
  const verdict = claim && await checker.check(claim, sample.context);
  const evidence = (verdict?.evidences ?? []).filter(item => item.sourceUrl);
  const excerpts = evidence.map(item => item.snapshot + ' ' + (item.diff ?? ''));
  const directEvidence = claim?.entityType === 'price'
    ? sample.details.every(detail => excerpts.some(excerpt => detail.test(excerpt)))
    : excerpts.some(excerpt => sample.details.every(detail => detail.test(excerpt)));
  const subjects = [...candidates.values()].filter(candidate => sample.subject.test(candidate.title + ' ' + candidate.snippet));
  return {
    sample: sample.name,
    extracted: claim !== undefined,
    requests,
    failures,
    candidates: candidates.size,
    subjectCandidates: subjects.length,
    pagesRead,
    sources: evidence.map(item => item.sourceUrl),
    directEvidence,
    sourceUnavailable: verdict?.meta?.sourceUnavailable === true,
    level: verdict?.level ?? 'not-extracted',
  };
}

const args = process.argv.slice(2);
const blind = args.includes('--blind');
const annual = args.includes('--annual');
const wikidata = args.includes('--wikidata');
const annualStats = args.includes('--stats');
const industry = args.includes('--industry');
const selectedSamples = annual ? annualSamples : blind ? blindSamples : samples;
const requested = args.filter(value => !['--blind', '--annual', '--wikidata', '--stats', '--industry'].includes(value));
if (requested.some(name => !isProvider(name))) throw new Error('检索源可选 bing、wechat、searxng；选项为 --blind、--annual、--wikidata、--stats、--industry');
const selected = requested.length ? [...new Set(requested.filter(isProvider))] : ['bing', 'wechat'] as const;
await Promise.all(selected.map(async provider => {
  // 每个检索源逐样本测试，沿用提供方自己的限流规则。
  const rows = [];
  for (const sample of selectedSamples) rows.push(await evaluate(provider, sample, wikidata, annualStats, industry));
  const summary = {
    provider,
    samples: rows.length,
    extracted: rows.filter(row => row.extracted).length,
    gotCandidates: rows.filter(row => row.candidates > 0).length,
    gotSubject: rows.filter(row => row.subjectCandidates > 0).length,
    gotAttachedLinks: rows.filter(row => row.sources.length > 0).length,
    gotDirectEvidence: rows.filter(row => row.directEvidence).length,
    sourceUnavailable: rows.filter(row => row.sourceUnavailable).length,
    rows,
  };
  console.log(JSON.stringify(summary));
}));
