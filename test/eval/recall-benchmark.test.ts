import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExtractionEngine } from '../../src/modules/extraction/index.ts';
import {
  buildOfficialQuery,
  SourceVerificationChecker,
} from '../../src/modules/verdict/checkers/index.ts';
import type { SearchProvider, SearchResult } from '../../src/modules/verdict/checkers/index.ts';
import { createClaim } from '../../src/core/domain.ts';
import type { Claim, EntityType } from '../../src/core/types.ts';
import type { CheckOutcome, ClaimContext } from '../../src/modules/verdict/types.ts';

/**
 * 召回率评测集：来自用户人工测试中真实失败/成功的案例，固化为离线回归。
 * 每个案例考核三个指标：
 *  1. 搜到正确对象 —— 发出的检索词必须包含真正的主对象（而不是泛化关键词）；
 *  2. 搜到直接证据 —— 最终证据列表必须包含目标来源 URL（证据在标题/摘要里可核对）；
 *  3. 可靠判定 —— 判定等级有依据（绿=多来源/官方确认；灰=附上证据），不能是“无来源的泛灰”。
 */
const fixedNow = () => new Date('2026-12-01T00:00:00.000Z');
const deps = { id: (() => {
  let seq = 0;
  return () => String(++seq);
})(), clock: fixedNow };

const extraction = new ExtractionEngine();

async function claimOf(text: string, type: EntityType): Promise<Claim> {
  const result = await extraction.extract({ pageId: `recall_${type}`, text });
  const claim = result.claims.find((item) => item.entityType === type);
  assert.ok(claim, `应识别出 ${type}：${text}`);
  return claim;
}

function manualClaim(text: string, entityType: EntityType, assertion: string): Claim {
  return createClaim(
    {
      pageId: 'recall_manual',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text,
      entityType,
      assertion,
    },
    deps,
  );
}

interface CaseMetric {
  caseName: string;
  foundObject: boolean;
  foundEvidence: boolean;
  reliable: boolean;
}

const metrics: CaseMetric[] = [];

function recordingProvider(
  results: () => SearchResult[],
): SearchProvider & { queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    async search(query: string) {
      queries.push(query);
      return results();
    },
  };
}

async function evaluate(
  caseName: string,
  claim: Claim,
  context: ClaimContext | undefined,
  results: () => SearchResult[],
  expect: {
    queryPattern: RegExp;
    evidenceUrlPattern: RegExp;
    reliable: (outcome: CheckOutcome) => boolean;
  },
): Promise<void> {
  const provider = recordingProvider(results);
  const checker = new SourceVerificationChecker({ now: fixedNow, search: provider });
  const outcome = await checker.check(claim, context);

  const foundObject = provider.queries.some(query => expect.queryPattern.test(query));
  const foundEvidence = (outcome.evidences ?? []).some(
    evidence => evidence.sourceUrl !== undefined && expect.evidenceUrlPattern.test(evidence.sourceUrl),
  );
  const reliable = expect.reliable(outcome);
  metrics.push({ caseName, foundObject, foundEvidence, reliable });

  assert.ok(foundObject, `${caseName}：检索词未包含主对象，发出的查询：${provider.queries.join(' ｜ ')}`);
  assert.ok(foundEvidence, `${caseName}：证据列表缺少目标来源，等级 ${outcome.level}，理由：${outcome.reason}`);
  assert.ok(reliable, `${caseName}：判定不可靠，等级 ${outcome.level}，理由：${outcome.reason}`);
}

describe('recall benchmark（真实案例回归）', () => {
  it('铁路 12306 预约购票调整：搜到 12306 公告并给出有依据的判定', async () => {
    const claim = await claimOf('7月20日起，铁路部门将在京沪高铁试点预约购票。', 'date');
    await evaluate(
      '铁路预约购票',
      claim,
      {
        pageTitle: '这些新增的火车票预约购票服务，你都知道吗？',
        pageUrl: 'https://zhuanlan.zhihu.com/p/12306-booking',
      },
      () => [
        { title: '火车票改签退票规则大全', url: 'https://www.example-travel.cn/gaiqian', snippet: '开车前可免费改签一次，具体以车站公告为准。' },
        {
          title: '关于京沪高铁试点火车票预约购票服务的公告',
          url: 'https://www.12306.cn/mgxx/detail/booking-2026.html',
          snippet: '自7月20日起，铁路部门在京沪高铁试点火车票预约购票服务。',
          publishedAt: '2026-06-30',
        },
        {
          title: '京沪高铁预约购票试点7月20日启动',
          url: 'https://www.news.cn/railway/2026-booking.html',
          snippet: '7月20日起京沪高铁列车试点预约购票，旅客可在12306提交需求。',
          publishedAt: '2026-07-01',
        },
      ],
      {
        queryPattern: /京沪高铁.*预约|预约.*京沪高铁/,
        evidenceUrlPattern: /12306\.cn/,
        reliable: outcome => outcome.level === 'green' && (outcome.evidences?.length ?? 0) >= 2,
      },
    );
  });

  it('万荟汇营业时间：检索词聚焦具体商场并找到官方来源', async () => {
    const claim = await claimOf('万荟汇开放时间为10:00-22:00。', 'schedule');
    await evaluate(
      '万荟汇营业时间',
      claim,
      { pageTitle: '深圳商场营业时间汇总', pageUrl: 'https://mp.weixin.qq.com/s/shop-hours' },
      () => [
        { title: '亲子乐园周末遛娃好去处', url: 'https://www.example-family.com/hot', snippet: '多个乐园推荐，周末正常营业。' },
        {
          title: '万荟汇购物中心开放时间公告',
          url: 'https://www.sz.gov.cn/cn/gzw/mwanhui.html',
          snippet: '万荟汇营业时间：周一至周日 10:00-22:00。',
          publishedAt: '2026-09-01',
        },
      ],
      {
        queryPattern: /万荟汇/,
        evidenceUrlPattern: /sz\.gov\.cn/,
        reliable: outcome => outcome.level === 'green' &&
          outcome.evidences?.[0]?.sourceType === 'official',
      },
    );
  });

  it('博物馆开放时间：前五条没有官方资料时仍能定位官方页面', async () => {
    const claim = await claimOf('上海博物馆开放时间为9:00-17:00，周一闭馆。', 'schedule');
    await evaluate(
      '博物馆开放时间',
      claim,
      { pageTitle: '2026 上海看展指南', pageUrl: 'https://mp.weixin.qq.com/s/museum-guide' },
      () => [
        { title: '上海博物馆_百度百科', url: 'https://baike.baidu.com/item/shbwg', snippet: '上海博物馆简介。' },
        { title: '上海酒店推荐', url: 'https://www.example-hotel.cn/shanghai', snippet: '近人民广场，交通便利，含早餐。' },
        {
          title: '上海博物馆参观指南（开放时间）',
          url: 'https://www.shanghai.gov.cn/bwg/open-time.html',
          snippet: '上海博物馆开放时间：周二至周日9:00-17:00（17:00停止入场），周一闭馆。',
          publishedAt: '2026-08-15',
        },
      ],
      {
        queryPattern: /上海博物馆/,
        evidenceUrlPattern: /shanghai\.gov\.cn/,
        reliable: outcome => outcome.level === 'green' &&
          outcome.evidences?.[0]?.sourceType === 'official',
      },
    );
  });

  it('GitHub 免费方案额度：搜到官方文档并标注具体上限', async () => {
    const claim = manualClaim('GitHub 免费方案的构建次数最多为2000。', 'product', '2000');
    await evaluate(
      'GitHub 免费方案',
      claim,
      { pageTitle: 'GitHub Actions 免费额度说明', pageUrl: 'https://example.com/blog/ci-limits' },
      () => [
        { title: 'GitHub 企业版定价', url: 'https://github.com/enterprise', snippet: '团队版支持无限构建。' },
        {
          title: 'GitHub 免费方案构建次数上限说明',
          url: 'https://docs.github.com/billing/free-plan',
          snippet: 'GitHub 免费方案的构建次数最多为2000次/月，超出后按用量计费。',
          publishedAt: '2026-10-01',
        },
      ],
      {
        queryPattern: /GitHub.*免费|免费.*GitHub/,
        evidenceUrlPattern: /docs\.github\.com/,
        reliable: outcome => outcome.level === 'gray' &&
          /构建次数/.test(outcome.reason) &&
          (outcome.evidences?.length ?? 0) >= 1,
      },
    );
  });

  it('NASA 发射计划：搜到 nasa.gov 直接证据而不是零来源', async () => {
    // 说明：抽取引擎目前对“将于2026年发射”这类未来事件句不产出断言（已知召回缺口，
    // 后续改进抽取规则）；本例手工构造断言，先考核“检索→证据→判定”链路本身。
    const claim = manualClaim('NASA 将于2026年发射Artemis IV登月任务。', 'date', '2026');
    await evaluate(
      'NASA 发射计划',
      claim,
      { pageTitle: '2026 航天大事记', pageUrl: 'https://example.com/space-2026' },
      () => [
        { title: '2026年天文日历', url: 'https://www.rili.com.cn/2026', snippet: '2026 年历法与节气。' },
        {
          title: 'NASA Artemis IV',
          url: 'https://www.nasa.gov/mission/artemis-iv',
          snippet: 'NASA will launch the Artemis IV mission in 2026.',
          publishedAt: '2026-03-01',
        },
        {
          title: 'Artemis IV 发射时间',
          url: 'https://www.space.com/artemis-iv-launch',
          snippet: 'NASA Artemis IV 任务计划于 2026 年发射。',
          publishedAt: '2026-05-20',
        },
      ],
      {
        queryPattern: /NASA|Artemis/i,
        evidenceUrlPattern: /nasa\.gov/,
        reliable: outcome => outcome.level === 'green' && (outcome.evidences?.length ?? 0) >= 1,
      },
    );
  });

  it('召回率汇总：正确对象 / 直接证据 / 可靠判定三比例均为 100%', () => {
    assert.ok(metrics.length >= 5, '应至少收集 5 个案例指标');
    const rate = (pick: (metric: CaseMetric) => boolean) =>
      metrics.filter(pick).length / metrics.length;
    const objectRate = rate(metric => metric.foundObject);
    const evidenceRate = rate(metric => metric.foundEvidence);
    const reliableRate = rate(metric => metric.reliable);
    // eslint-disable-next-line no-console
    console.log(
      `[recall] 案例 ${metrics.length} 个｜搜到正确对象 ${objectRate.toFixed(2)}｜搜到直接证据 ${evidenceRate.toFixed(2)}｜可靠判定 ${reliableRate.toFixed(2)}`,
    );
    assert.equal(objectRate, 1, '存在“未搜到正确对象”的案例');
    assert.equal(evidenceRate, 1, '存在“未搜到直接证据”的案例');
    assert.equal(reliableRate, 1, '存在“判定不可靠”的案例');
  });
});
