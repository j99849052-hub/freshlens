import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnnotationService } from '../../src/modules/api/annotation-service.ts';
import { createInMemoryStore } from '../../src/modules/storage/index.ts';
import { createDefaultEngine, type SearchResult } from '../../src/modules/verdict/checkers/index.ts';

const source = 'https://example.gov.cn/source';
const distractor = 'https://example.gov.cn/overview';

function audit(results: SearchResult[], body?: string) {
  return new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({
      search: { async search() { return results; } },
      fetchPageText: body ? async url => url === source ? body : undefined : undefined,
    }),
  });
}

test('uses a source cited in the same paragraph even when web search misses it', async () => {
  const text = '12月6日，北京午后降雪骤然增强，房山等地出现明显积雪。';
  const input = {
    url: 'https://www.zhihu.com/question/110',
    title: '北京城区迎来今冬首场降雪',
    publishedAt: '2026-12-06',
    text,
  };
  const service = audit([], text);
  const missed = await service.annotate(input);
  assert.equal(missed.items[0]?.evidence.length, 0);
  const unrelated = await audit([], '12月6日，北京举行了室内摄影展。')
    .annotate({ ...input, paragraphSources: { 0: [source] } });
  assert.equal(unrelated.items[0]?.evidence.length, 0);
  const cited = await service.annotate({ ...input, paragraphSources: { 0: [source] } });
  assert.deepEqual(cited.items[0]?.evidence.map(item => item.sourceUrl), [source]);
  assert.match(cited.items[0]?.evidence[0]?.snapshot ?? '', /房山等地出现明显积雪/);
});

test('the same subject is a lead until the source verifies the weekday and exception', async () => {
  const request = {
    url: 'https://zhuanlan.zhihu.com/p/107',
    title: '故宫参观指南',
    text: '故宫博物院每周一闭馆，法定节假日除外。',
  };
  const candidates = [
    { url: distractor, title: '故宫博物院简介', snippet: '介绍故宫博物院的历史和馆藏。' },
    { url: source, title: '故宫博物院预约说明', snippet: '故宫博物院每周一闭馆。' },
  ];
  const unrelated = await audit(candidates.slice(0, 1)).annotate(request);
  assert.equal(unrelated.items[0]?.evidence.length, 0);
  const partial = await audit(candidates).annotate(request);
  assert.equal(partial.items[0]?.level, 'gray');
  assert.match(partial.items[0]?.reason ?? '', /例外仍待核对/);
  assert.deepEqual(partial.items[0]?.evidence.map(item => item.sourceUrl), [source]);

  const supplied = await audit(candidates, '故宫博物院每周一闭馆（法定节假日除外）。').annotate(request);
  assert.deepEqual(supplied.items[0]?.evidence.map(item => item.sourceUrl), [source]);
  assert.match(supplied.items[0]?.evidence[0]?.snapshot ?? '', /周一闭馆.*法定节假日除外/);
});

test('an institution homepage does not substantiate an exact booking window', async () => {
  const text = '可预约日期范围为参观前第12天至第2天。';
  const result = await audit([{
    url: distractor, title: '云杉展馆参观预约', snippet: '在线预约展馆参观，并查看开放时间。',
  }]).annotate({
    url: 'https://www.zhihu.com/question/111',
    title: '云杉展馆预约参观',
    text,
  });
  assert.equal(result.items[0]?.assertion, '前第12天至第2天');
  assert.equal(result.items[0]?.evidence.length, 0);
});

test('one sentence yields separate annual production, sales and growth facts', async () => {
  const original = '根据中国汽车工业协会数据，2024全年，我国新能源汽车产销分别完成1288.8万辆和1286.6万辆，同比分别增长34.4%和35.5%。';
  const report = '2024年我国新能源汽车产销量分别完成1288.8万辆和1286.6万辆，同比分别增长34.4%和35.5%。';
  const candidates = [{ url: source, title: '新能源汽车产销简报', snippet: report }];
  const response = await audit(candidates).annotate({ url: 'https://www.zhihu.com/question/108', text: original });
  const facts = response.items.filter(item => item.entityType === 'measurement');
  assert.deepEqual(facts.map(item => item.assertion), ['1288.8万辆', '销量 1286.6万辆', '产量同比 34.4%', '销量同比 35.5%']);
  assert.equal(new Set(facts.map(item => item.claimId)).size, 4);
  assert.equal(new Set(facts.map(item => item.verdictId)).size, 4);
  assert.ok(facts.slice(1).every(item => item.evidence[0]?.sourceUrl === source));
});

test('statistical evidence keeps period, metric and percentage-point basis together', async () => {
  const original = '2026年1-2月，国内新能源汽车累计销量达102.3万辆，市场渗透率攀升至45.2%，较2025年同期提升8.6个百分点。';
  const request = { url: 'https://www.zhihu.com/question/109', text: original };
  const wrongPeriod = '2025年1-2月，国内新能源汽车累计销量为102.3万辆，市场渗透率为45.2%，较2024年同期提升8.6个百分点。';
  const wrongBasis = '2026年1-2月，国内新能源汽车市场渗透率为45.2%，较2025年同期提升8.6%。';
  const found = await audit([
    { url: distractor, title: '往年数据', snippet: wrongPeriod },
    { url: 'https://example.org/ratio', title: '涨幅', snippet: wrongBasis },
    { url: source, title: '汽车市场月度数据', snippet: original },
  ]).annotate(request);
  const facts = found.items.filter(item => item.entityType === 'measurement');
  assert.deepEqual(facts.map(item => item.assertion), [
    '销量 102.3万辆', '市场渗透率 45.2%', '市场渗透率同比 8.6个百分点',
  ]);
  assert.deepEqual(facts[0]?.evidence.map(item => item.sourceUrl), [source]);
  assert.deepEqual(facts[2]?.evidence.map(item => item.sourceUrl), [source]);
});

test('extracts a reported amount and growth after an introductory clause', async () => {
  const text = '事实上，今年以来，服饰消费的热度居高不下，国家统计局数据显示，2026年1至7月，我国服装、鞋帽、针纺织品类零售额达8628亿元，同比增长5.8%，在主要消费品类中增速位居前列。';
  const report = '2026年1至7月，我国服装、鞋帽、针纺织品类零售额为86280000万元，同比增长5.8%。';
  const { items } = await audit([
    { url: distractor, title: '同期另一类数据', snippet: report.replace('零售额', '成交额') },
    { url: source, title: '零售统计', snippet: report },
  ]).annotate({ text, url: 'https://www.zhihu.com/question/211' });
  assert.deepEqual(items.map(item => item.assertion), ['零售额 8628亿元', '零售额同比 5.8%']);
  assert.ok(items.every(item => item.evidence[0]?.sourceUrl === source));
});

test('recognizes inline periods for reported statistics and skips explicitly forecast figures', async () => {
  const service = audit([]);
  const url = 'https://www.zhihu.com/question/212';
  const reported = await service.annotate({
    url, text: '进入暑期后需求上升，行业协会数据显示，2026年7月，家用电扇销量达27万台，同比增长6%。',
  });
  assert.deepEqual(reported.items.map(item => item.assertion), ['销量 27万台', '销量同比 6%']);
  assert.ok(reported.items.every(item => item.visible));
  for (const text of [
    '机构预计，2026年7月，影院票房达6亿元，同比增长8%。',
    '据机构预测，2026年7月，影院票房达6亿元，同比增长8%。',
    '周报显示，2026年7月预计影院票房达6亿元，同比增长8%。',
    '2026年7月，影院票房预计达6亿元，同比增长8%。',
  ]) {
    assert.equal((await service.annotate({ url, text })).items.length, 0);
  }
});

test('an equal number from a national total does not stop the search for domestic sales', async () => {
  let searches = 0;
  const request = {
    url: 'https://www.zhihu.com/question/201',
    text: '2026年1-3月，国内家用空调累计销量为140万辆。',
  };
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({ search: { async search() {
      searches++;
      return searches === 1
        ? [{ url: distractor, title: '行业总量', snippet: '2026年1-3月，全国家用空调累计销量为140万辆。' }]
        : [{ url: source, title: '国内销售', snippet: request.text }];
    } } }),
  });
  const { items } = await service.annotate(request);
  assert.ok(searches >= 2);
  assert.deepEqual(items[0]?.evidence.map(item => item.sourceUrl), [source]);
});

test('a stated survey basis must travel with a sales claim', async () => {
  const text = '按线上零售口径，2026年1-3月，国内家用平板销量为120万台。';
  const { items } = await audit([
    { url: distractor, title: '线下零售', snippet: text.replace('线上', '线下') },
    { url: source, title: '线上零售', snippet: '2026年1—3月，按线上零售口径，国内家用平板销售量为120万台。' },
    { url: 'https://example.gov.cn/unknown', title: '统计简报', snippet: '2026年1-3月，国内家用平板销量为120万台。' },
  ]).annotate({ text, url: 'https://www.zhihu.com/question/202' });
  assert.deepEqual(items[0]?.evidence.map(item => item.sourceUrl), [source]);
});

test('the denominator must match for both a share and its year-over-year change', async () => {
  const text = '2026年1-3月，线上门票占全部门票销量的40%，同比上升5个百分点。';
  const { items } = await audit([
    { url: distractor, title: '同样的数值', snippet: text.replace('全部门票销量', '周末门票销量') },
    { url: 'https://example.gov.cn/aggregate', title: '增长率', snippet: text.replace('个百分点', '%') },
    { url: source, title: '所有门票', snippet: text },
  ]).annotate({ text, url: 'https://www.zhihu.com/question/203' });
  assert.deepEqual(items.map(item => item.assertion), ['占比 40%', '占比同比 5个百分点']);
  assert.deepEqual(items.map(item => item.evidence.map(evidence => evidence.sourceUrl)), [
    ['https://example.gov.cn/aggregate', source], [source],
  ]);
  const wrongDenominator = await audit([
    { url: distractor, title: '周末门票', snippet: text.replace('全部门票销量', '周末门票销量') },
  ]).annotate({ text, url: 'https://www.zhihu.com/question/203' });
  assert.ok(wrongDenominator.items.every(item => item.evidence.length === 0 && item.reason.includes('口径')));
});

test('a share at the end of a sentence matches a report that spells out its denominator', async () => {
  const text = '2026年1—4月份，网上商品零售额占社会消费品零售总额的比重为25.0%。';
  const { items } = await audit([
    { url: distractor, title: '统计简报', snippet: text.replace('社会消费品零售总额', '商品零售总额') },
    { url: source, title: '统计简报', snippet: '2026年1-4月，网上商品零售额占社会消费品零售总额的25.0%。' },
  ]).annotate({ text, url: 'https://www.zhihu.com/question/204' });
  assert.deepEqual(items.map(item => item.assertion), ['占比 25.0%']);
  assert.deepEqual(items[0]?.evidence.map(evidence => evidence.sourceUrl), [source]);
});

test('a share inherits the nearby measured subject across a growth clause only', async () => {
  const text = '2025年，全国可再生能源发电量3.99万亿千瓦时，同比增长15%，约占全部发电量的38%。';
  const { items } = await audit([
    { url: distractor, title: '用电报告', snippet: text.replace('全部发电量', '全社会用电量') },
    { url: source, title: '发电报告', snippet: text },
  ]).annotate({ text, url: 'https://www.zhihu.com/question/205' });
  assert.deepEqual(items.map(item => item.assertion), ['占比 38%']);
  assert.deepEqual(items[0]?.evidence.map(evidence => evidence.sourceUrl), [source]);
  const interveningTopic = text.replace('同比增长15%', '本月另有多项水电工程完工');
  const withoutSubject = await audit([]).annotate({ text: interveningTopic, url: 'https://www.zhihu.com/question/206' });
  assert.equal(withoutSubject.items.length, 0);
});

test('a statistical report can put the year in its title and the share in a continuation', async () => {
  const text = '2026年1—4月，网上商品零售额占社会消费品零售总额的25.0%。';
  const snippet = '1—4月份，全国网上商品和服务零售额增长6.6%。其中，网上商品零售额41185亿元，增长5.7%，占社会消费品零售总额的比重为25.0%。';
  const items = await audit([
    { url: distractor, title: '2025年1—4月份社会消费品零售总额', snippet },
    { url: 'https://example.gov.cn/another-period', title: '2026年1—4月份社会消费品零售总额',
      snippet: snippet.replace('1—4月', '1—3月') },
    { url: 'https://example.gov.cn/different-paragraph', title: '2026年1—4月份社会消费品零售总额',
      snippet: snippet.replace('。其中', '。\n其中') },
    { url: source, title: '2026年1—4月份社会消费品零售总额', snippet },
  ]).annotate({ text, url: 'https://www.zhihu.com/question/207' });
  assert.deepEqual(items.items[0]?.evidence.map(evidence => evidence.sourceUrl), [source]);
});

test('a topical homepage does not substantiate a dated announcement or a start time', async () => {
  const url = 'https://example.gov.cn/';
  const notice = '2026年6月13日，英语四级笔试9:00开考。';
  const result = await audit([{
    url, title: '大学英语四级笔试与成绩查询', snippet: '提供大学英语四级笔试公告、辅导资料及成绩查询。',
  }]).annotate({
    text: notice, title: '大学英语四级笔试', url: 'https://www.zhihu.com/question/208',
  });
  assert.equal(result.items.length, 2);
  assert.ok(result.items.every(item => item.evidence.length === 0));
});

test('a public release catalogue recovers a missed report only after its figures are checked', async () => {
  const text = '2026年1—4月，设备升级投资占固定资产投资的18%。';
  const unrelated = 'https://stats.example.gov.cn/another';
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({
      search: { async search() { return []; } },
      async statisticalArchiveSearch() {
        const title = '2026年4月份固定资产投资情况';
        return [{ title, url: unrelated, snippet: '' }, { title, url: source, snippet: '' }];
      },
      async fetchPageText(url) {
        return url === source
          ? '1—4月份，设备升级投资占固定资产投资的比重为18%。'
          : '1—4月份，设备升级投资占工业投资的比重为18%。';
      },
    }),
  });
  const response = await service.annotate({ text, url: 'https://www.zhihu.com/question/209' });
  assert.deepEqual(response.items[0]?.evidence.map(evidence => evidence.sourceUrl), [source]);
  assert.match(response.items[0]?.evidence[0]?.snapshot ?? '', /固定资产投资.*18%/);
});
