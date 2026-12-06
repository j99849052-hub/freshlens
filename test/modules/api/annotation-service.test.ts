import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DomainError } from '../../../src/core/errors.ts';
import { AnnotationService, verdictTtlMs, type CachedVerdict } from '../../../src/modules/api/annotation-service.ts';
import { CompliancePolicy } from '../../../src/modules/compliance/index.ts';
import { fingerprintOf } from '../../../src/modules/extraction/index.ts';
import { AnnotationCache, createInMemoryStore } from '../../../src/modules/storage/index.ts';
import { VerdictEngine } from '../../../src/modules/verdict/index.ts';
import { createDefaultEngine } from '../../../src/modules/verdict/checkers/index.ts';
import type { CheckMeta } from '../../../src/modules/verdict/index.ts';
import type { Checker } from '../../../src/modules/verdict/index.ts';
import { createSeqId, fakeChecker, fixedClock, greenOfficial, makeService } from '../../helpers/fixtures.ts';

const PAGE_TEXT = `官方文档：https://example.com/docs 。
本课程当前售价 199 元。`;

describe('AnnotationService.annotate', () => {
  it('lets an explicit selection look up an otherwise unmarked sentence', async () => {
    const text = '强冷空气抵达城区后雪势突然增强。';
    const url = 'https://www.zhihu.com/question/107';
    const source = 'https://example.org/local-report';
    const queries: string[] = [];
    const service = new AnnotationService({
      store: createInMemoryStore(),
      engine: createDefaultEngine({ search: { async search(query) {
        queries.push(query);
        return [
          { url, title: '当前知乎原帖', snippet: text },
          { url: 'https://example.org/map', title: '城区地图', snippet: '城区常用交通路线。' },
          { url: source, title: '当地天气报道', snippet: text },
        ];
      } } }),
    });

    assert.equal((await service.annotate({ url, text })).items.length, 0);
    assert.deepEqual(queries, []);
    const selected = await service.annotate({ url, text, selection: true });
    assert.equal(selected.items[0]?.level, 'gray');
    assert.equal(selected.items[0]?.text, text);
    assert.deepEqual(selected.items[0]?.evidence.map(evidence => evidence.sourceUrl), [source]);
    assert.match(selected.items[0]?.reason ?? '', /打开来源对照/);
    assert.ok(queries.length > 0);
  });

  it('finds the update for a range-only follow-up in the same section as the railway pilot', async () => {
    const queries: string[] = [];
    const original = '旅客可通过铁路12306手机客户端首页“预约购票”服务专区填写预约需求，可预约日期范围为列车开车前第60天至第17天，每日8时起可提交开车前第60天的预约订单。';
    const context = '火车票预约购票服务此前已上线，在京沪高铁、京沪铁路两条繁忙干线开展试点工作。';
    const engine = createDefaultEngine({
      search: { async search() { return []; } },
      officialNoticeSearch: { async search(query) {
        queries.push(query);
        return [{
          title: '火车票预约购票试点服务调整', url: 'https://example.gov.cn/20260926/notice',
          snippet: '2026年10月27日起，京沪铁路火车票预约购票范围由开车前第60天至第17天调整为第30天至第17天。',
        }];
      } },
    });
    const service = new AnnotationService({ store: createInMemoryStore(), engine });
    const request = {
      url: 'https://zhuanlan.zhihu.com/p/48',
      title: '这些新增的火车票预约购票服务，你都知道吗？',
      publishedAt: '2026-07-21',
      text: context + '\n目前试点新增的火车票预约购票服务仅面向普通旅客。' + original,
    };
    const result = await service.annotate(request);
    const item = result.items.find(value => value.text === original);
    assert.equal(item?.level, 'orange');
    assert.equal(item?.assertion, '前第60天至第17天');
    assert.match(item?.reason ?? '', /第60天至第17天.*第30天至第17天/);
    assert.deepEqual(queries, ['京沪铁路 火车票预约购票 范围 调整']);

    const separateSections = await service.annotate({
      ...request, paragraphHeadings: { 0: '京沪试点', 1: '其他服务' },
    });
    assert.equal(separateSections.items.find(value => value.text === original)?.level, 'gray');
    assert.equal(queries.length, 1, '不能从上一小节套用线路');
  });

  it('keeps the evidence and cache for each fact in a marked sentence independent', async () => {
    const request = {
      url: 'https://example.com/park',
      title: '深圳周末出游',
      text: '深圳人才公园（后海站G口出）：6:00—23:00开放，周五周六有灯光秀。',
      paragraphHeadings: { 0: '深圳人才公园' },
    };
    const engine = createDefaultEngine({
      search: { async search() { return [{
        url: 'https://park.sz.gov.cn/hours', title: '深圳人才公园开放时间',
        snippet: '深圳人才公园开放时间为6:00—23:00。',
      }]; } },
    });
    const service = new AnnotationService({ store: createInMemoryStore(), engine });
    const response = await service.annotate(request);
    assert.equal(response.items.length, 3);
    assert.equal(new Set(response.items.map(item => item.anchor.fingerprint)).size, 3);
    assert.equal(response.items.find(item => item.entityType === 'schedule')?.level, 'green');
    assert.equal(response.items.find(item => item.entityType === 'seasonal')?.level, 'gray');
    assert.equal(response.items.find(item => item.entityType === 'transit')?.level, 'gray');
    assert.equal((await service.annotate(request)).stats.cached, 3);
  });
  it('uses a nearby product label for a standalone price under a broad section heading', async () => {
    const queries: string[] = [];
    const search = {
      async search(query: string) {
        queries.push(query);
        return [
          { title: '红米 Note13 Pro 报价', url: 'https://example.com/note13', snippet: '8GB+256GB 日常价 1499 元。' },
          { title: '红米 Note13 Pro 直播场', url: 'https://example.com/note13-live', snippet: '8+256GB 直播价1299元。' },
          { title: 'Redmi Note 12T Pro 报价', url: 'https://example.com/note12', snippet: '12+256GB 日常价1499元，直播价1299元。' },
          { title: '红米 Note13 Pro+ 报价', url: 'https://example.com/wrong-model', snippet: '8+256GB 直播价1299元。' },
          { title: '红米 Note13 Pro 报价', url: 'https://example.com/wrong-config', snippet: '12+256GB 日常价1499元，直播价1299元。' },
          { title: '红米 Note13 Pro 报价', url: 'https://example.com/swapped', snippet: '8+256GB 日常价1299元，直播价1499元。' },
          { title: '红米 Note13 Pro 多种配置', url: 'https://example.com/other-tier', snippet: '8+256GB 日常价1599元，12+256GB 直播价1299元。' },
        ];
      },
    };
    const sortingHeading = '第一部分：每日好价榜';
    const service = new AnnotationService({ store: createInMemoryStore(), engine: createDefaultEngine({ search }) });
    const result = await service.annotate({
      url: 'https://example.com/phone-prices',
      title: '手机推荐攻略',
      paragraphHeadings: { 0: sortingHeading, 1: sortingHeading, 2: sortingHeading, 3: sortingHeading },
      text: '红米 Note13 Pro：综合表现不错。\n8+256GB：日常价1499 元，今日直播价 1299元\nRedmi Note 12T Pro：适合通勤。\n12+256GB：日常价1499 元，今日直播价 1299元',
    });
    const prices = result.items.filter(item => item.entityType === 'price');
    assert.equal(prices.length, 2);
    assert.match(prices[0]?.manualQuery ?? '', /红米 Note13 Pro/);
    assert.match(prices[1]?.manualQuery ?? '', /Redmi Note 12T Pro/);
    assert.deepEqual(prices.map(item => item.evidence.map(source => source.sourceUrl).sort()), [
      ['https://example.com/note13', 'https://example.com/note13-live'],
      ['https://example.com/note12'],
    ]);
    assert.ok(queries.some(query => /红米 Note13 Pro.*8\+256GB.*常价.*1499/.test(query) && !query.includes('1299')));
    assert.ok(queries.some(query => /红米 Note13 Pro.*8\+256GB.*直播价.*1299/.test(query) && !query.includes('1499')));
    assert.match(prices[0]?.evidence.find(source => source.sourceUrl?.endsWith('-live'))?.diff ?? '', /直播价.*1299/);
    assert.equal(prices[0]?.grayReason, 'needs-evidence');
    assert.equal(result.stats.grayReasons['needs-evidence'], 2);
    assert.ok(prices.every(item => item.level === 'gray' && item.visible));
    const nextBatch = await service.annotate({
      url: 'https://example.com/phone-prices',
      title: '手机推荐攻略',
      paragraphHeadings: { 0: sortingHeading },
      previousParagraphInSection: '红米 Note13 Pro：综合表现不错。',
      text: '8+256GB：日常价1499 元，今日直播价 1299元',
    });
    assert.equal(nextBatch.items[0]?.claimId, prices[0]?.claimId);
    assert.equal(nextBatch.items[0]?.anchor.paragraphIndex, 0);
    assert.match(nextBatch.items[0]?.manualQuery ?? '', /红米 Note13 Pro/);
  });

  it('limits concurrent verdict checks instead of running claims serially', async () => {
    let active = 0;
    let maxActive = 0;
    const slow: Checker = {
      name: 'slow',
      entityTypes: ['price'],
      async check() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return { level: 'gray', confidence: 0.4, reason: '延迟测试' };
      },
    };
    const store = createInMemoryStore();
    const engine = new VerdictEngine({ deps: { id: createSeqId(), clock: fixedClock } }).register(slow);
    const service = new AnnotationService({ store, engine });
    const text = Array.from({ length: 6 }, (_, index) => `第${index + 1}款售价 ${199 + index * 100} 元。`).join('\n');

    const result = await service.annotate({ url: 'https://example.com/concurrency', text });

    assert.equal(result.stats.claims, 6);
    assert.ok(maxActive > 1, `应并发执行，实际最大并发 ${maxActive}`);
    assert.ok(maxActive <= 4, `并发应限制在 4 以内，实际 ${maxActive}`);
  });

  it('uses one free search fallback for still missing prices without relaxing evidence matching', async () => {
    const queries: string[] = [];
    const paidQueries: string[] = [];
    const service = new AnnotationService({
      store: createInMemoryStore(),
      engine: createDefaultEngine({
        search: { async search(query) {
          queries.push(query);
          if (/售价|日常价|直播价/.test(query)) return [];
          return [
            { title: '云杉 Note13 Pro 报价', url: 'https://example.org/real',
              snippet: '8+256GB 日常价1499元，直播价1299元。' },
            { title: '云杉 Note13 Pro 报价', url: 'https://example.org/other',
              snippet: '8+256GB 日常价1299元，直播价1499元。' },
          ];
        } },
        primarySearch: { async search(query) { paidQueries.push(query); return []; } },
      }),
    });
    const outcome = await service.annotate({
      url: 'https://example.org/price-review',
      text: '8+256GB：日常价1499 元，今日直播价 1299元',
      paragraphHeadings: { 0: '云杉 Note13 Pro' },
    });
    assert.equal(queries.length, 3);
    assert.match(queries[2] ?? '', /云杉 Note13 Pro 8\+256GB 价格$/);
    assert.equal(paidQueries.length, 0);
    assert.deepEqual(outcome.items[0]?.evidence.map(source => source.sourceUrl), ['https://example.org/real']);
    assert.match(outcome.items[0]?.evidence[0]?.diff ?? '', /日常价.*1499.*直播价.*1299/);
  });

  it('searches two identical prices with their own product headings and preserves separate verdicts', async () => {
    const queries: string[] = [];
    const search = {
      async search(query: string) {
        queries.push(query);
        return [
          { title: 'Redmi Book 14 i3 1005G1', url: 'https://example.com/other-redmi', snippet: '文中也提到 i5-12500H。' },
          { title: 'Redmi Book 14 i5 12500H 产品页', url: 'https://example.com/redmi14', snippet: '查看配置。' },
          { title: '宏碁非凡 Go 16 i5-1335U 产品页', url: 'https://example.com/other-acer', snippet: '第13代。' },
          { title: '宏碁非凡 Go 16 i5-13500H 产品页', url: 'https://example.com/acer16', snippet: '查看配置。' },
        ];
      },
    };
    const service = new AnnotationService({ store: createInMemoryStore(), engine: createDefaultEngine({ search }) });
    const result = await service.annotate({
      url: 'https://www.zhihu.com/question/11/answer/21',
      title: '2024 年电脑节推荐',
      text: '目前只要3399元就能拿下。\n其使用的是酷睿处理器i5-13500H。\n目前只要3399元就能拿下。',
      paragraphHeadings: { 0: '4.1 小米 Redmi Book 14 i5-12500H', 1: '4.2 宏碁非凡 Go 16', 2: '4.2 宏碁非凡 Go 16' },
    });
    assert.ok(queries.some(query => /Redmi Book 14 i5-12500H/.test(query)));
    assert.ok(queries.some(query => /宏碁非凡 Go 16/.test(query) && /i5-13500H/.test(query)));
    assert.ok(queries.every(query => !query.includes('门票')));
    assert.notEqual(result.items[0]?.verdictId, result.items[1]?.verdictId);
    assert.deepEqual(result.items.map(item => [item.level, item.evidence[0]?.sourceUrl]), [
      ['gray', 'https://example.com/redmi14'],
      ['gray', 'https://example.com/acer16'],
    ]);
  });

  it('does not use a different subject with identical prices, limits or opening days as evidence', async () => {
    for (const [subject, other, detail] of [
      ['青禾市图书馆', '青禾市美术馆', '每周三闭馆。'],
      ['星桥羽毛球馆', '星桥游泳馆', '每小时收费80元。'],
      ['云帆手记', '云帆相册', '免费版每月最多导出3次。'],
    ] as const) {
      const search = { async search() { return [
        { title: other, url: 'https://example.org/wrong', snippet: other + detail },
        { title: subject, url: 'https://example.org/match', snippet: subject + detail },
      ]; } };
      const service = new AnnotationService({ store: createInMemoryStore(), engine: createDefaultEngine({ search }) });
      const result = await service.annotate({ url: 'https://example.net/article', title: subject, text: subject + detail });
      assert.equal(result.items.length, 1, subject);
      assert.deepEqual(result.items[0]?.evidence.map(e => e.sourceUrl), ['https://example.org/match'], subject);
      assert.equal(result.items[0]?.level, 'gray', subject);
    }
  });

  it('uses the metric in the sentence to rank sources and reject a neighbouring metric', async () => {
    for (const [subject, metric, neighbour] of [
      ['GitHub', '私有仓库数量', '私有仓库协作者人数'],
      ['云帆手记', '批量导出次数', '单条导出次数'],
    ] as const) {
      const queries: string[] = [];
      const search = { async search(query: string) {
        queries.push(query);
        return [
          { title: subject + '使用说明', url: 'https://example.gov.cn/wrong', snippet: `${subject} 免费版的${neighbour}不限。` },
          { title: `${subject} 免费版${metric}不限`, url: 'https://example.gov.cn/title-only', snippet: '查看产品简介。' },
          { title: subject + '企业套餐', url: 'https://example.org/paid', snippet: `${subject} 企业版的${metric}不限。` },
          { title: subject + '套餐说明', url: 'https://example.org/detail', snippet: `${subject} 免费版的${metric}最多为 10。` },
        ];
      } };
      const service = new AnnotationService({ store: createInMemoryStore(), engine: createDefaultEngine({ search }) });
      const result = await service.annotate({
        url: 'https://example.net/posts/123', title: subject, text: `${subject} 免费版的${metric}不限。`,
      });
      assert.ok(queries[0]?.includes(metric), subject);
      assert.equal(result.items[0]?.level, 'gray', subject);
      assert.deepEqual(result.items[0]?.evidence.map(e => e.sourceUrl), [
        'https://example.org/detail', 'https://example.gov.cn/title-only',
      ], subject);
      assert.match(result.items[0]?.evidence[0]?.snapshot ?? '', /最多为 10/);
      assert.deepEqual(result.items[0]?.filteredSources?.map(e => e.sourceUrl), [
        'https://example.gov.cn/wrong', 'https://example.org/paid',
      ]);
    }
  });

  it('annotates extracted claims and returns level/visibility', async () => {
    const { service } = makeService();
    const result = await service.annotate({ url: 'https://zhihu.com/p/1', text: PAGE_TEXT });

    assert.equal(result.stats.claims, 2);
    assert.equal(result.stats.green, 1);
    assert.equal(result.stats.gray, 1);

    const linkItem = result.items.find((item) => item.entityType === 'link');
    assert.equal(linkItem?.level, 'green');
    assert.equal(linkItem?.visible, false, '绿色默认不显示');
    assert.equal(linkItem?.evidence.length, 1);
    assert.equal(linkItem?.evidence[0]?.sourceType, 'official');

    const priceItem = result.items.find((item) => item.entityType === 'price');
    assert.equal(priceItem?.level, 'gray', '未注册核验器的类型降级为灰');
    assert.equal(priceItem?.visible, true);
    assert.equal(priceItem?.evidence.length, 0);
  });

  it('rejects requests without url or text', async () => {
    const { service } = makeService();
    await assert.rejects(
      () => service.annotate({ url: '', text: PAGE_TEXT }),
      (err: unknown) => err instanceof DomainError && err.code === 'URL_REQUIRED',
    );
    await assert.rejects(
      () => service.annotate({ url: 'https://x.com', text: '   ' }),
      (err: unknown) => err instanceof DomainError && err.code === 'TEXT_REQUIRED',
    );
  });

  it('reuses cached verdicts and does not duplicate claims', async () => {
    const { service, store } = makeService();
    const first = await service.annotate({ url: 'https://zhihu.com/p/2', text: PAGE_TEXT });
    const claimsAfterFirst = store.claims.count();

    const second = await service.annotate({ url: 'https://zhihu.com/p/2', text: PAGE_TEXT });

    assert.equal(second.stats.cached, second.stats.claims);
    assert.equal(store.claims.count(), claimsAfterFirst, '重复标注不应新增 claim');
    assert.deepEqual(
      second.items.map((item) => item.verdictId),
      first.items.map((item) => item.verdictId),
    );
  });

  it('reuses a source-backed sentence verdict in the full page after five minutes', async () => {
    const sentence = 'Python 已更新至 3.14。';
    const url = 'https://zhuanlan.zhihu.com/p/2001';
    const source = {
      title: 'Python 3.14 release',
      url: 'https://www.python.org/downloads/release/python-3140/',
      snippet: 'Python 已更新至 3.14。查看 Python 3.14 正式版。',
    };
    let now = 0;
    let limited = false;
    const service = new AnnotationService({
      store: createInMemoryStore(),
      cache: new AnnotationCache<{ verdictId: string; meta?: CheckMeta }>(5 * 60_000, () => now),
      engine: createDefaultEngine({
        zhihuSearch: { async search() {
          if (limited) throw new Error('QUOTA_RESERVE: free search quota reserved');
          return [source];
        } },
        search: { async search() { return []; } },
      }),
    });
    const first = await service.annotate({ url, text: sentence });
    assert.equal(first.items[0]?.evidence[0]?.sourceUrl, source.url);

    now = 6 * 60_000;
    limited = true;
    const paragraph = await service.annotate({ url, text: `来看看最新消息！${sentence}` });
    assert.equal(paragraph.stats.cached, 1);
    assert.equal(paragraph.items[0]?.evidence[0]?.sourceUrl, source.url);
  });

  it('rechecks a quota-limited sentence after a short cooldown', async () => {
    const sentence = 'Python 已更新至 3.14。';
    const url = 'https://zhuanlan.zhihu.com/p/2002';
    const source = {
      title: 'Python 3.14 release',
      url: 'https://www.python.org/downloads/release/python-3140/',
      snippet: 'Python 已更新至 3.14。查看 Python 3.14 正式版。',
    };
    let now = 0;
    let limited = true;
    const service = new AnnotationService({
      store: createInMemoryStore(),
      cache: new AnnotationCache<{ verdictId: string; meta?: CheckMeta }>(5 * 60_000, () => now),
      engine: createDefaultEngine({
        zhihuSearch: { async search() {
          if (limited) throw new Error('QUOTA_RESERVE: free search quota reserved');
          return [source];
        } },
        search: { async search() { return []; } },
      }),
    });
    const first = await service.annotate({ url, text: sentence });
    assert.equal(first.items[0]?.level, 'gray');
    assert.deepEqual(first.items[0]?.evidence, []);
    assert.equal(first.items[0]?.grayReason, 'search-limited');
    assert.equal(first.stats.grayReasons['search-limited'], 1);

    limited = false;
    const immediate = await service.annotate({ url, text: sentence });
    assert.equal(immediate.stats.cached, 1);

    now = 31_000;
    const retried = await service.annotate({ url, text: sentence });
    assert.equal(retried.items[0]?.evidence[0]?.sourceUrl, source.url);
  });

  it('distinguishes empty results from claims skipped for privacy', async () => {
    const service = new AnnotationService({
      store: createInMemoryStore(),
      engine: createDefaultEngine({ search: { async search() { return []; } } }),
    });
    const result = await service.annotate({
      url: 'https://example.org/versions',
      text: 'Python 已经更新至 3.14 版本。\nNode.js 已更新至 22.4 版本，邮件地址 fixture@example.org。',
    });
    assert.deepEqual(result.items.map(item => item.grayReason), ['no-match', 'privacy']);
  });

  it('rechecks a dated claim after a candidate page becomes readable', async () => {
    let time = 0;
    let readable = false;
    const reads: string[] = [];
    const publisherReleaseUrl = 'https://www.python.org/downloads/release/python-3140/';
    const candidate = {
      title: 'Download Python', url: 'https://www.python.org/downloads/', snippet: 'Browse prior Python releases.',
    };
    const service = new AnnotationService({
      store: createInMemoryStore(),
      cache: new AnnotationCache<CachedVerdict>(5 * 60_000, () => time),
      engine: createDefaultEngine({
        search: { async search() { return [candidate]; } },
        fetchPageText: async (url) => {
          reads.push(url);
          if (readable && url === candidate.url) return 'Python 3.14.0\nOct. 7, 2025';
          return undefined;
        },
      }),
    });
    const request = {
      url: 'https://example.org/python-release',
      title: 'Python 版本记录',
      text: 'Python 3.14.0 于 2025 年 10 月 7 日正式发布。',
    };
    const first = await service.annotate(request);
    assert.equal(first.items[0]?.level, 'gray');
    assert.equal(first.items[0]?.grayReason, 'source-unavailable');
    assert.equal(first.stats.grayReasons['source-unavailable'], 1);
    assert.match(first.items[0]?.reason ?? '', /暂时读不到正文/);
    assert.deepEqual(reads, [publisherReleaseUrl, candidate.url]);

    readable = true;
    assert.equal((await service.annotate(request)).stats.cached, 1);
    assert.deepEqual(reads, [publisherReleaseUrl, candidate.url]);
    time = 31_000;
    const retried = await service.annotate(request);
    assert.equal(retried.stats.cached, 0);
    assert.equal(retried.items[0]?.level, 'green');
    assert.equal(retried.items[0]?.evidence[0]?.sourceUrl, candidate.url);
    assert.deepEqual(reads, [publisherReleaseUrl, candidate.url, publisherReleaseUrl, candidate.url]);
  });

  it('caches gray/green verdicts for 24h but rechecks red/orange after 12h', async () => {
    let calls = 0;
    let current: { level: 'gray' | 'red'; confidence: number; reason: string } = {
      level: 'gray',
      confidence: 0.5,
      reason: '无法确认',
    };
    const checker: Checker = {
      name: 'tiered-ttl',
      entityTypes: ['price'],
      async check() {
        calls += 1;
        return current;
      },
    };
    let now = 0;
    const engine = new VerdictEngine({ deps: { id: createSeqId(), clock: fixedClock } }).register(checker);
    const service = new AnnotationService({
      store: createInMemoryStore(),
      cache: new AnnotationCache<CachedVerdict>(5 * 60_000, () => now),
      engine,
    });
    const request = { url: 'https://example.com/tiered-ttl', text: '本课程当前售价 199 元。' };

    await service.annotate(request);
    assert.equal(calls, 1);

    now = 23 * 60 * 60_000;
    await service.annotate(request);
    assert.equal(calls, 1, '灰判定在 24 小时内应命中缓存');

    now = 25 * 60 * 60_000;
    await service.annotate(request);
    assert.equal(calls, 2, '灰判定超过 24 小时应重新核验');

    // 灰缓存重新计时 24 小时；推进到其过期后切换为红判定（带官方证据避免被降级），验证红判定只有 12 小时缓存
    current = {
      level: 'red',
      confidence: 0.9,
      reason: '已过期',
      evidence: { sourceType: 'official', sourceUrl: 'https://example.gov.cn/x', snapshot: '官方公告显示已过期' },
    } as typeof current;
    now = 49 * 60 * 60_000 + 1_000;
    await service.annotate(request);
    assert.equal(calls, 3);
    const redAt = now;

    now = redAt + 11 * 60 * 60_000;
    await service.annotate(request);
    assert.equal(calls, 3, '红判定在 12 小时内应命中缓存');

    now = redAt + 12 * 60 * 60_000 + 1_000;
    await service.annotate(request);
    assert.equal(calls, 4, '红判定超过 12 小时应重新核验');
  });

  it('rechecks an old green cache entry for a rule with an ongoing day range', async () => {
    const cache = new AnnotationCache<CachedVerdict>();
    const request = {
      url: 'https://example.org/venue',
      title: '云杉展馆预约参观服务',
      text: '自8月10日起，云杉展馆预约参观服务允许参观前第12天至第2天提交预约。',
      publishedAt: '2026-08-10',
    };
    const old = new AnnotationService({
      store: createInMemoryStore(), cache,
      engine: new VerdictEngine().register(fakeChecker(['date'], greenOfficial())),
    });
    assert.equal((await old.annotate(request)).items[0]?.level, 'green');

    const upgraded = new AnnotationService({
      store: createInMemoryStore(), cache,
      engine: createDefaultEngine({ search: { async search() { return []; } } }),
    });
    const result = await upgraded.annotate(request);
    assert.equal(result.stats.cached, 0);
    assert.equal(result.items[0]?.level, 'gray');
    assert.equal((await upgraded.annotate(request)).stats.cached, 1);
  });

  it('invalidates a restored verdict after feedback across two service instances', async () => {
    const cache = new AnnotationCache<CachedVerdict>();
    const createService = () => new AnnotationService({
      store: createInMemoryStore(), cache, engine: createDefaultEngine({ search: false }),
    });
    const request = { url: 'https://example.com/tickets', text: '本课程当前售价 199 元。' };
    await createService().annotate(request);
    const restarted = createService();
    const restored = await restarted.annotate(request);
    assert.equal(restored.stats.cached, 1);
    restarted.submitFeedback({ verdictId: restored.items[0]!.verdictId, correction: '学费已调整' });
    assert.equal((await restarted.annotate(request)).stats.cached, 0);
  });

  it('rechecks a gray verdict written before the evidence cache revision', async () => {
    const cache = new AnnotationCache<CachedVerdict>();
    const request = {
      url: 'https://example.org/releases',
      text: 'Python 3.14.0 于 2025 年 10 月 7 日正式发布。',
    };
    const old = new AnnotationService({
      store: createInMemoryStore(), cache, engine: createDefaultEngine({ search: false }),
    });
    assert.equal((await old.annotate(request)).items[0]?.level, 'gray');
    const key = cache.keyFor(request.url, fingerprintOf(request.text));
    const legacy = cache.get(key);
    assert.ok(legacy);
    cache.set(key, {
      verdictId: legacy.verdictId, verdict: legacy.verdict, evidences: legacy.evidences, meta: legacy.meta,
    });

    const upgraded = new AnnotationService({
      store: createInMemoryStore(), cache,
      engine: new VerdictEngine().register(fakeChecker(['version'], greenOfficial())),
    });
    const result = await upgraded.annotate(request);
    assert.equal(result.stats.cached, 0);
    assert.equal(result.items[0]?.level, 'green');
    assert.equal((await upgraded.annotate(request)).stats.cached, 1);
  });

  it('rechecks an old version verdict based only on the post year', async () => {
    const cache = new AnnotationCache<CachedVerdict>();
    const request = {
      url: 'https://example.org/release-notes',
      publishedAt: '2025-05-18',
      text: '时间飞逝，不知不觉中，Python 已经更新至 3.14 版本。',
    };
    const old = new AnnotationService({
      store: createInMemoryStore(),
      cache,
      engine: new VerdictEngine().register(fakeChecker(['version'], {
        level: 'red',
        confidence: 0.8,
        reason: '帖子发布于 2025 年，距今 1 年；“现在/开始”等时效表述已不适用于当前时间',
        evidence: { sourceType: 'measurement', snapshot: '帖子发布于 2025 年' },
      })),
    });
    assert.equal((await old.annotate(request)).items[0]?.level, 'red');

    const upgraded = new AnnotationService({
      store: createInMemoryStore(), cache, engine: createDefaultEngine({ search: false }),
    });
    const result = await upgraded.annotate(request);
    assert.equal(result.stats.cached, 0);
    assert.equal(result.items[0]?.level, 'gray');
    assert.equal((await upgraded.annotate(request)).stats.cached, 1);
  });

  it('invalidates cache after feedback so the claim is re-verified', async () => {
    const { service } = makeService();
    const first = await service.annotate({ url: 'https://zhihu.com/p/3', text: PAGE_TEXT });
    const linkItem = first.items.find((item) => item.entityType === 'link');
    assert.ok(linkItem);

    const feedback = service.submitFeedback({
      verdictId: linkItem.verdictId,
      correction: '这个链接其实已经失效了',
    });
    assert.equal(feedback.status, 'pending');

    const second = await service.annotate({ url: 'https://zhihu.com/p/3', text: PAGE_TEXT });
    assert.ok(second.stats.cached < second.stats.claims, '反馈后应至少重新核验被反馈的事实点');

    const newLinkItem = second.items.find((item) => item.entityType === 'link');
    assert.notEqual(newLinkItem?.verdictId, linkItem.verdictId);
  });

  it('attaches comment clues to the matching claim without changing color', async () => {
    const { service } = makeService();
    const result = await service.annotate({
      url: 'https://zhihu.com/p/4',
      text: PAGE_TEXT,
      comments: [{ content: '这个页面的资料链接已经失效了' }, { content: '哈哈哈哈哈' }],
    });
    const linkItem = result.items.find((item) => item.entityType === 'link');
    assert.equal(linkItem?.level, 'green', '线索不得改变颜色');
    assert.equal(linkItem?.needsRecheck, true, '强线索应触发复查');
  });

  it('attaches danmaku clues with timestamps', async () => {
    const { service, store } = makeService();
    const result = await service.annotate({
      url: 'https://bilibili.com/video/1',
      platform: 'bilibili',
      text: PAGE_TEXT,
      danmakus: [{ content: '这里价格已经涨价了', timeSec: 65 }],
    });
    const claims = store.claims.listByPage(store.pages.findByUrl('https://bilibili.com/video/1')!.id);
    const priceClaim = claims.find((claim) => claim.entityType === 'price');
    assert.ok(priceClaim);
    const clues = store.clues.listByClaim(priceClaim.id);
    assert.equal(clues.length, 1);
    assert.equal(clues[0]?.timestampSec, 65);
    assert.equal(clues[0]?.source, 'danmaku');

    const priceItem = result.items.find((item) => item.entityType === 'price');
    assert.equal(priceItem?.latestTimestampSec, 65, '时间轴定位信息应回传给客户端');
  });

  it('serves evidence by verdict id', async () => {
    const { service } = makeService();
    const result = await service.annotate({ url: 'https://zhihu.com/p/5', text: PAGE_TEXT });
    const linkItem = result.items.find((item) => item.entityType === 'link');
    assert.ok(linkItem);
    const sources = service.getEvidence(linkItem.verdictId);
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.snapshot, '官方仍有效');
  });

  it('throws NOT_FOUND for unknown verdict evidence', () => {
    const { service } = makeService();
    assert.throws(
      () => service.getEvidence('vrd_missing'),
      (err: unknown) => err instanceof DomainError && err.code === 'VERDICT_NOT_FOUND',
    );
  });

  it('degrades unsupported entity types to gray', async () => {
    const { service } = makeService(fakeChecker(['link'], greenOfficial()));
    const result = await service.annotate({
      url: 'https://zhihu.com/p/6',
      text: '从 v1.2.0 开始，接口改为 GET 请求。',
    });
    assert.equal(result.items[0]?.level, 'gray');
  });

  it('ingests clues, dedupes repeats and reports aggregates', async () => {
    const { service, store } = makeService();
    const result = await service.annotate({ url: 'https://zhihu.com/p/ingest', text: PAGE_TEXT });
    const linkItem = result.items.find((item) => item.entityType === 'link');
    assert.ok(linkItem);

    const first = service.ingestClues({
      claimId: linkItem.claimId,
      comments: [{ content: '这个链接已经失效了' }],
    });
    assert.equal(first.added, 1);
    assert.equal(first.aggregates[0]?.action, 'recheck');

    const second = service.ingestClues({
      claimId: linkItem.claimId,
      comments: [{ content: '这个链接已经失效了' }],
    });
    assert.equal(second.added, 0, '重复线索不应重复入库');
    assert.equal(store.clues.listByClaim(linkItem.claimId).length, 1);
  });

  it('rejects clue ingestion for unknown claim', () => {
    const { service } = makeService();
    assert.throws(
      () => service.ingestClues({ claimId: 'claim_missing', comments: [{ content: '已失效' }] }),
      (err: unknown) => err instanceof DomainError && err.code === 'CLAIM_NOT_FOUND',
    );
  });

  it('pre-annotates multiple pages', async () => {
    const { service } = makeService();
    const { results } = await service.preAnnotate({
      pages: [
        { url: 'https://zhihu.com/p/pre-1', text: PAGE_TEXT },
        { url: 'https://zhihu.com/p/pre-2', text: PAGE_TEXT },
      ],
    });
    assert.equal(results.length, 2);
    assert.ok(results.every((result) => result.disclaimer.length > 0));
  });

  it('rejects empty pre-annotation batch', async () => {
    const { service } = makeService();
    await assert.rejects(
      () => service.preAnnotate({ pages: [] }),
      (err: unknown) => err instanceof DomainError && err.code === 'PAGES_REQUIRED',
    );
  });

  it('preserves the search query and folded sources on cached annotations', async () => {
    const id = createSeqId();
    const deps = { id, clock: fixedClock };
    const store = createInMemoryStore();
    const engine = new VerdictEngine({ deps }).register({
      name: 'meta-checker',
      entityTypes: ['link'],
      async check() {
        return {
          level: 'gray' as const,
          confidence: 0.3,
          reason: '检索到结果，但都不相关',
          meta: {
            query: '四六级 报名时间',
            filtered: [
              {
                sourceType: 'search' as const,
                sourceUrl: 'https://example.com/irrelevant',
                snapshot: '无关结果｜与本文主题无关',
              },
            ],
          },
        };
      },
    });
    const service = new AnnotationService({
      store,
      engine,
      deps,
      policy: new CompliancePolicy({ rateLimit: false }),
    });

    const request = {
      url: 'https://zhihu.com/p/meta',
      title: '四六级报名经验',
      text: '官方文档：https://example.com/docs 。',
    };
    const result = await service.annotate(request);

    const item = result.items[0];
    assert.ok(item);
    assert.equal(item.searchQuery, '四六级 报名时间');
    assert.equal(item.filteredSourceCount, 1);
    assert.equal(item.filteredSources?.[0]?.sourceUrl, 'https://example.com/irrelevant');
    const cached = await service.annotate(request);
    assert.equal(cached.stats.cached, 1);
    assert.deepEqual(cached.items[0], item);
  });
});

describe('verdictTtlMs', () => {
  it('uses 24h for stable levels (green/gray) and 12h for risk levels (red/orange)', () => {
    assert.equal(verdictTtlMs('green'), 24 * 60 * 60_000);
    assert.equal(verdictTtlMs('gray'), 24 * 60 * 60_000);
    assert.equal(verdictTtlMs('red'), 12 * 60 * 60_000);
    assert.equal(verdictTtlMs('orange'), 12 * 60 * 60_000);
  });
});
