import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BingRssSearchProvider,
  buildOfficialQuery,
  claimHint,
  cleanTitle,
  extractCity,
  extractStation,
  extractTransitLine,
  extractVenue,
  isOfficialUrl,
  isRelevant,
  keywordTokens,
  parseBingRss,
  productModels,
  SourceVerificationChecker,
} from '../../../src/modules/verdict/checkers/index.ts';
import { VerdictEngine } from '../../../src/modules/verdict/index.ts';
import type { SearchProvider, SearchResult } from '../../../src/modules/verdict/checkers/index.ts';
import { createClaim } from '../../../src/core/domain.ts';
import type { Claim, EntityType } from '../../../src/core/types.ts';
import { readWindowsLifecycle } from '../../../src/modules/verdict/checkers/search/windows-lifecycle.ts';

const fixedNow = () => new Date('2026-12-01T00:00:00.000Z');
const deps = { id: (() => {
  let seq = 0;
  return () => String(++seq);
})(), clock: fixedNow };

function makeClaim(text: string, entityType: EntityType = 'date'): Claim {
  return createClaim(
    {
      pageId: 'page_1',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text,
      entityType,
      assertion: /20\d{2}/.exec(text)?.[0] ?? text,
    },
    deps,
  );
}

function providerReturning(results: SearchResult[]): SearchProvider & { lastQuery?: string } {
  const provider: SearchProvider & { lastQuery?: string } = {
    async search(query: string) {
      provider.lastQuery = query;
      return results;
    },
  };
  return provider;
}

const RSS_FIXTURE = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel>
<item>
  <title><![CDATA[2026年下半年全国大学英语四、六级考试报名工作启动]]></title>
  <link>https://cet.neea.edu.cn/xhtml1/report/2609/1-1.htm</link>
  <description><![CDATA[2026年下半年考试报名提示：报名未开始前，考生可进行注册及学籍信息验证操作。]]></description>
  <pubDate>周一, 01 12月 2026 00:00:00 GMT</pubDate>
</item>
<item>
  <title>某培训机构 &amp; 报名解读</title>
  <link>https://example.com/blog/cet</link>
  <description>2020 年的报名经验分享</description>
</item>
</channel></rss>`;

it('searches separately for numeric details and labels partial evidence', async () => {
  const queries: string[] = [];
  const correct = 'https://example.gov.cn/booking-update';
  const checker = new SourceVerificationChecker({
    now: fixedNow,
    search: { async search(query) {
      queries.push(query);
      return [
        { title: '热门商品预约下单', url: 'https://example.net/unrelated', snippet: '第60天至第17天填报预约需求。' },
        { title: '火车票预约购票试点调整', url: correct, snippet: '京沪高铁试点预约购票。可预约范围从开车前60—17天调整为30—17天。' },
      ];
    } },
  });
  const result = await checker.check(makeClaim('7月20日起，京沪高铁、京沪铁路的200多趟列车试点新增火车票预约购票服务，在列车开车前第60天至第17天填报预约需求，铁路12306系统将于开车前第20天至第16天兑现预约订单。'), {
    pageTitle: '这些新增的火车票预约购票服务，你都知道吗？',
    pageUrl: 'https://zhuanlan.zhihu.com/p/1',
  });
  assert.equal(queries.length, 3);
  assert.ok(queries.every(query => query.includes('火车票预约购票') && query.length <= 65));
  assert.ok(queries.some(query => query.includes('200多趟')));
  assert.ok(queries.some(query => query.includes('填报预约需求')));
  assert.ok(queries.some(query => query.includes('兑现预约订单')));
  assert.equal(result.level, 'gray');
  assert.match(result.reason, /1 \/ 3/);
  assert.deepEqual(result.evidences?.map(evidence => evidence.sourceUrl), [correct]);
  assert.match(result.evidences?.[0]?.diff ?? '', /第60天至第17天填报预约需求/);
  assert.match(result.evidences?.[0]?.snapshot ?? '', /调整为30—17天/);
});

describe('verification of ongoing day ranges', () => {
  const original = '自7月20日起，京沪高铁试点火车票预约购票服务，旅客可在开车前第60天至第17天填报预约需求。';
  const context = {
    pageTitle: '这些新增的火车票预约购票服务，你都知道吗？',
    pageUrl: 'https://zhuanlan.zhihu.com/p/42',
    publishedAt: '2026-07-21',
  };
  const old = {
    title: '京沪高铁试点火车票预约购票服务',
    url: 'https://example.gov.cn/20260720/start',
    snippet: original,
  };
  const notice = {
    title: '京沪高铁火车票预约购票范围调整',
    url: 'https://example.gov.cn/20260926/update',
    snippet: '9月26日起，京沪高铁火车票预约购票范围从开车前第60天至第17天调整为第30天至第17天。10月27日起，可常态化预约开车前第30天至第17天的车票。',
  };

  it('uses an official notice search to recover a real update when general web search misses', async () => {
    const calls: string[] = [];
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { return []; } },
      officialNoticeSearch: { async search(query) {
        calls.push(query);
        return [{ ...notice, snippet: '范围调整的具体安排见正文。' }];
      } },
      fetchPageText: async url => url === notice.url ? notice.snippet : undefined,
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'orange');
    assert.deepEqual(calls, ['京沪高铁 火车票预约购票 范围 调整']);
    assert.equal(result.evidences?.[0]?.sourceUrl, notice.url);
  });

  it('finds an official update even when it no longer matches the original date', async () => {
    const queries: string[] = [];
    const checker = new SourceVerificationChecker({ now: fixedNow, search: { async search(query) {
      queries.push(query);
      return query.includes('范围 调整') ? [notice] : [old];
    } } });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'orange');
    assert.equal(result.evidences?.[0]?.sourceUrl, notice.url);
    assert.match(result.evidences?.[0]?.diff ?? '', /第60天至第17天.*第30天至第17天/);
    assert.equal(queries.filter(query => query.includes('范围 调整')).length, 1);
    assert.doesNotMatch(queries[0] ?? '', /第60天|7月20日/);
  });

  it('reads a relevant update whose search snippet leaves out the new range and effective date', async () => {
    const fetched: string[] = [];
    const unrelated = { title: '展馆预约时间调整', url: 'https://example.gov.cn/20260926/museum', snippet: '' };
    const brief = { ...notice, title: '火车票预约购票试点服务调整', snippet: '有关调整安排详见正文。' };
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search(query) { return query.includes('范围 调整') ? [unrelated, brief] : [old]; } },
      fetchPageText: async (url) => {
        fetched.push(url);
        return '网站导航'.repeat(130) + '\n' + notice.snippet;
      },
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'orange');
    assert.deepEqual(fetched, [brief.url]);
    assert.match(result.reason, /2026-10-27/);
    assert.match(result.evidences?.[0]?.snapshot ?? '', /第60天至第17天.*第30天至第17天/);
    assert.doesNotMatch(result.evidences?.[0]?.snapshot ?? '', /网站导航/);
  });

  it('does not exhaust the small body-read budget ahead of an official update', async () => {
    const brief = { ...notice, snippet: '有关调整安排详见正文。' };
    const reports = [1, 2, 3].map(index => ({ ...brief, url: `https://example.org/news/${index}` }));
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search(query) { return query.includes('范围 调整') ? [...reports, brief] : []; } },
      fetchPageText: async url => url === brief.url ? notice.snippet : undefined,
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'orange');
    assert.equal(result.evidences?.[0]?.sourceUrl, brief.url);
  });

  it('keeps the old report gray if the only updates concern a different rule or route', async () => {
    const checker = new SourceVerificationChecker({ now: fixedNow, search: { async search(query) {
      return query.includes('范围 调整')
        ? [
          { ...notice, snippet: '9月26日起，京沪高铁火车票预约购票的兑现范围从第60天至第17天调整为第30天至第17天。' },
          { ...notice, title: '京广高铁火车票预约购票范围调整', snippet: notice.snippet.replaceAll('京沪', '京广') },
          { ...notice, url: 'https://example.gov.cn/20261202/future', snippet: '12月2日起，京沪高铁火车票预约购票范围从第60天至第17天调整为第30天至第17天。' },
        ]
        : [old];
    } } });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'gray');
    assert.deepEqual(result.evidences?.map(item => item.sourceUrl), [old.url]);
  });

  it('keeps a matching reported update visible without treating it as an official decision', async () => {
    const report = { ...notice, url: 'https://example.org/news/update' };
    const checker = new SourceVerificationChecker({
      now: fixedNow, search: { async search() { return [report]; } },
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'gray');
    assert.equal(result.evidences?.[0]?.sourceUrl, report.url);
    assert.match(result.evidences?.[0]?.diff ?? '', /第60天至第17天.*第30天至第17天/);
  });

  it('applies to a different service and a different interval without a topic mapping', async () => {
    const checker = new SourceVerificationChecker({ now: fixedNow, search: { async search(query) {
      return query.includes('范围 调整') ? [{
        title: '云杉展馆预约参观范围调整',
        url: 'https://example.gov.cn/20260925/venue',
        snippet: '9月25日起，云杉展馆预约参观范围由参观前第12天至第2天变更为第8天至第2天。',
      }] : [];
    } } });
    const result = await checker.check(makeClaim('自8月10日起，云杉展馆预约参观服务允许参观前第12天至第2天提交预约。'), {
      pageTitle: '云杉展馆预约参观服务', publishedAt: '2026-08-10',
    });
    assert.equal(result.level, 'orange');
    assert.match(result.evidences?.[0]?.diff ?? '', /第12天至第2天.*第8天至第2天/);
  });

  it('does not mark the zhihu update search as used when it fails, so the main cascade still queries zhihu', async () => {
    let zhihuCalls = 0;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { return []; } },
      zhihuSearch: { async search() { zhihuCalls += 1; throw new Error('QUOTA_EXHAUSTED'); } },
    });
    const result = await checker.check(makeClaim(original), {
      pageTitle: '这些新增的火车票预约购票服务，你都知道吗？',
      pageUrl: 'https://zhuanlan.zhihu.com/p/42',
      publishedAt: '2026-07-21',
    });
    assert.equal(result.level, 'gray');
    assert.match(result.reason, /搜索额度已用完/);
    // 更新通道尝试过一次、主级联又调用了一次：失败不得把知乎层标记成已用。
    assert.equal(zhihuCalls, 2);
  });

  it('detects an official update delivered by the wechat search layer', async () => {
    let wechatCalls = 0;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { return [old]; } },
      wechatSearch: { async search(query) {
        wechatCalls += 1;
        return query.includes('范围 调整') ? [notice] : [];
      } },
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'orange');
    assert.equal(result.evidences?.[0]?.sourceUrl, notice.url);
    assert.match(result.evidences?.[0]?.diff ?? '', /第60天至第17天.*第30天至第17天/);
    assert.equal(wechatCalls, 1);
  });

  it('gives the configured final fallback one query for the new rule after free results show only the old rule', async () => {
    const paidQueries: string[] = [];
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { return [old]; } },
      primarySearch: { async search(query) {
        paidQueries.push(query);
        return query.includes('范围 调整') ? [notice] : [];
      } },
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'orange');
    assert.equal(result.evidences?.[0]?.sourceUrl, notice.url);
    assert.deepEqual(paidQueries, ['京沪高铁 火车票预约购票 范围 调整']);
  });

  it('does not query the paid fallback again for the old rule when update lookup returns nothing', async () => {
    const paidQueries: string[] = [];
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { return []; } },
      primarySearch: { async search(query) { paidQueries.push(query); return []; } },
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'gray');
    assert.deepEqual(paidQueries, ['京沪高铁 火车票预约购票 范围 调整']);
  });

  it('skips the wechat layer in the main cascade when the update search already used it without notices', async () => {
    let wechatCalls = 0;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { return [old]; } },
      wechatSearch: { async search() { wechatCalls += 1; return []; } },
    });
    const result = await checker.check(makeClaim(original), context);
    assert.equal(result.level, 'gray');
    assert.deepEqual(result.evidences?.map(item => item.sourceUrl), [old.url]);
    // 更新通道用过一次微信额度且无通知时，主级联不再重复消耗微信层。
    assert.equal(wechatCalls, 1);
  });

  it('caches the update query result so a repeat sentence does not re-query within the TTL', async () => {
    const queries: string[] = [];
    let currentNow = new Date('2026-12-01T00:00:00.000Z');
    const checker = new SourceVerificationChecker({
      now: () => currentNow,
      search: { async search(query) {
        queries.push(query);
        return query.includes('范围 调整') ? [] : [old];
      } },
    });
    await checker.check(makeClaim(original), context);
    await checker.check(makeClaim(`${original}目前仍然有效。`), context);
    // 第二句在 30 分钟缓存窗口内：更新通道不再重复查询。
    assert.equal(queries.filter(query => query.includes('范围 调整')).length, 1);
    currentNow = new Date('2026-12-01T00:31:00.000Z');
    await checker.check(makeClaim(`${original}目前仍然有效。`), context);
    // 过了缓存窗口：更新通道重新查询一次。
    assert.equal(queries.filter(query => query.includes('范围 调整')).length, 2);
  });

  it('rechecks the update search after temporary quota failure even when old material was found', async () => {
    let restricted = true;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { return [old]; } },
      zhihuSearch: { async search(query) {
        if (!query.includes('范围 调整')) return [];
        if (restricted) throw new Error('QUOTA_EXHAUSTED');
        return [notice];
      } },
    });
    const first = await checker.check(makeClaim(original), context);
    assert.equal(first.level, 'gray');
    restricted = false;
    const second = await checker.check(makeClaim(original), context);
    assert.equal(second.level, 'orange');
    assert.equal(second.evidences?.[0]?.sourceUrl, notice.url);
    assert.equal(first.meta?.searchUnavailable, true);
  });

  it('does not cache matching failures when an update search did return documents', async () => {
    const checker = new SourceVerificationChecker({ now: fixedNow, search: { async search(query) {
      return query.includes('范围 调整') ? [notice] : [];
    } } });
    assert.equal((await checker.check(makeClaim(original.replace('第60天', '第40天')), context)).level, 'gray');
    assert.equal((await checker.check(makeClaim(original), context)).level, 'orange');
  });

  it('never sends a sentence with private contact info to any search layer, including the update channel', async () => {
    let searches = 0;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { searches += 1; return []; } },
      zhihuSearch: { async search() { searches += 1; return []; } },
      wechatSearch: { async search() { searches += 1; return []; } },
    });
    const result = await checker.check(
      makeClaim('自8月10日起，云杉展馆预约参观服务允许参观前第12天至第2天提交预约，联系电话 13800138000。'),
      {
        pageTitle: '云杉展馆预约参观服务',
        pageUrl: 'https://zhuanlan.zhihu.com/p/99',
        publishedAt: '2026-08-10',
      },
    );
    assert.equal(result.level, 'gray');
    assert.match(result.reason, /个人信息/);
    assert.equal(result.meta?.privacySkipped, true);
    // 隐私守卫必须先于更新通道：任何一层都不得发起检索。
    assert.equal(searches, 0);
  });
});

describe('parseBingRss', () => {
  it('parses titles, links, snippets and pubDate', () => {
    const results = parseBingRss(RSS_FIXTURE);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.url, 'https://cet.neea.edu.cn/xhtml1/report/2609/1-1.htm');
    assert.match(results[0]?.title ?? '', /2026年下半年/);
    assert.match(results[0]?.snippet ?? '', /报名未开始前/);
    assert.equal(results[0]?.publishedAt, '周一, 01 12月 2026 00:00:00 GMT');
    assert.equal(results[1]?.title, '某培训机构 & 报名解读');
  });

  it('drops items without valid links', () => {
    const xml = '<rss><channel><item><title>x</title><link></link></item></channel></rss>';
    assert.equal(parseBingRss(xml).length, 0);
  });

  it('respects the result limit', () => {
    assert.equal(parseBingRss(RSS_FIXTURE, 1).length, 1);
  });
});

describe('official source helpers', () => {
  it('takes the searchable facts from the sentence and uses the title for implied subjects', () => {
    const explicit = buildOfficialQuery(
      makeClaim('在2023年的全球个人电脑市场中，Windows系统的设备占据了90%左右的市场份额。'),
      { pageTitle: '2024年电脑节有哪些电脑推荐？' },
    );
    assert.match(explicit.webQuery, /全球.*Windows.*市场份额/);
    assert.match(explicit.webQuery, /2023/);
    assert.doesNotMatch(explicit.webQuery, /电脑节|2024/);
    const implicit = buildOfficialQuery(makeClaim('每周一闭馆。', 'schedule'), { pageTitle: '故宫博物院' });
    assert.match(implicit.webQuery, /故宫博物院/);
  });

  it('searches the operating system version and lifecycle, independent of the post title', () => {
    const claim = makeClaim('因为Windows 10系统将在2025年停止更新。');
    const built = buildOfficialQuery(claim, { pageTitle: '2024年电脑节有哪些电脑推荐？' });
    assert.match(built.query, /Windows 10.*(end of support|终止支持).*2025/i);
    assert.doesNotMatch(built.query, /电脑节|2024/);
  });

  it('retains the exact software version in both queries', () => {
    const claim = { ...makeClaim('Python 已经更新至 3.14 版本。', 'version'), assertion: '3.14' };
    const query = buildOfficialQuery(claim, { pageTitle: 'Python 版本' });
    assert.match(query.query, /\b3\.14\b/);
    assert.match(query.webQuery, /\b3\.14\b/);
  });

  it('uses the full paragraph to recover the event name lost by sentence splitting', () => {
    const claim = makeClaim('户外设置专属圣诞装置，免费对外开放打卡。', 'price');
    const query = buildOfficialQuery(claim, {
      pageTitle: '广州这7处圣诞点位，请收好',
      sectionHeading: '天河·万荟汇',
      paragraphText: '今年是STAYREAL「MOJO HOLIDAY」主题快闪！户外设置专属圣诞装置，免费对外开放打卡。',
    });
    assert.match(query.webQuery, /STAYREAL/);
    assert.match(query.webQuery, /MOJO HOLIDAY/);
  });

  it('detects government and education domains', () => {
    assert.equal(isOfficialUrl('https://cet.neea.edu.cn/'), true);
    assert.equal(isOfficialUrl('https://www.gov.cn/zhengce'), true);
    assert.equal(isOfficialUrl('https://zhuanlan.zhihu.com/p/1'), false);
    assert.equal(isOfficialUrl('not a url'), false);
  });

  it('recognizes the railway customer service center as an official source', () => {
    assert.equal(isOfficialUrl('https://www.12306.cn/mgxx/'), true);
    assert.equal(isOfficialUrl('https://kyfw.12306.cn/otn/'), true);
    assert.equal(isOfficialUrl('https://www.12306.com.cn/'), false, '近似域名不应放行');
    assert.equal(isOfficialUrl('https://12306.example.com/'), false, '他站子域不应放行');
  });

  it('builds site-scoped queries from page title topic', () => {
    const claim = makeClaim('2020年下半年的报名已经开始了，现在可进行注册。');
    const built = buildOfficialQuery(claim, { pageTitle: '四六级考试报名经验' });
    assert.match(built.query, /site:neea\.edu\.cn/);
    assert.match(built.query, /四六级/);
    assert.equal(built.rule?.name, '四六级');
  });

  it('falls back to plain query without a topic', () => {
    const claim = makeClaim('这款课程售价 199 元。', 'price');
    const built = buildOfficialQuery(claim, { pageTitle: '随便一篇文章' });
    assert.ok(!built.query.includes('site:'));
    assert.match(built.query, /价格/);
    assert.doesNotMatch(built.query, /门票/);
  });

  it('puts the product model from the section heading ahead of generic price terms', () => {
    const claim = makeClaim('这个配置目前只要3399元就能拿下。', 'price');
    const built = buildOfficialQuery(claim, {
      pageTitle: '2024年电脑节有哪些电脑推荐？',
      sectionHeading: '联想拯救者 i5-12500H RTX3050',
    });
    assert.match(built.query, /i5-12500H/);
    assert.match(built.query, /rtx-3050/);
    assert.match(built.query, /价格|3399/);
  });

  it('strips colloquial filler so the query stays on the facts', () => {
    const claim = makeClaim('这个套餐真的超级值得，仅售30元。', 'price');
    const built = buildOfficialQuery(claim, { pageTitle: '随便一篇文章' });
    assert.doesNotMatch(built.webQuery, /超级|真的|值得/);
    assert.match(built.webQuery, /套餐/);
  });

  it('uses the nearest earlier named venue for a sentence without a venue', () => {
    const text = '这里的灯光秀每周五 20:00 开始。';
    const claim = makeClaim(text, 'schedule');
    const built = buildOfficialQuery(claim, {
      pageTitle: '深圳周末去哪',
      paragraphText: `深圳湾公园适合散步。深圳人才公园有灯光秀。${text}莲花山公园景色很好。`,
    });
    assert.match(built.webQuery, /人才公园/);
    assert.doesNotMatch(built.webQuery, /深圳湾公园|莲花山公园/);
    assert.doesNotMatch(buildOfficialQuery(claim, {
      paragraphText: `${text}深圳人才公园也值得去。`,
    }).webQuery, /人才公园/);
  });

  it('treats a metro station in a travel verb phrase as a station, not a venue', () => {
    const claim = makeClaim('深圳地铁11号线经过机场站。', 'transit');
    const query = buildOfficialQuery(claim, { pageTitle: '深圳地铁11号线线路说明' });
    assert.match(query.query, /site:szmc\.net/);
    assert.match(query.webQuery, /11号线/);
    assert.match(query.webQuery, /机场站/);
    assert.doesNotMatch(query.webQuery, /深圳经过机场/);
  });

  it('cleans marketing words from page titles', () => {
    const cleaned = cleanTitle('深圳人才公园灯光秀攻略｜必看打卡指南 - 某网站');
    assert.match(cleaned, /深圳人才公园灯光秀/);
    assert.ok(!cleaned.includes('攻略'));
    assert.ok(!cleaned.includes('某网站'));
  });

  it('covers more cities, named transit lines and venue suffixes', () => {
    assert.equal(extractCity('无锡市太湖鼋头渚樱花开了'), '无锡');
    assert.equal(extractCity('东莞松山湖骑行路线'), '东莞');
    assert.equal(extractTransitLine('深圳机场线恢复运营'), '机场线');
    assert.equal(extractTransitLine('广州地铁18号线首班车'), '18号线');
    assert.equal(extractVenue('深圳湾体育中心停车指引'), '深圳湾体育中心');
    assert.equal(extractVenue('上海图书馆开放时间'), '上海图书馆');
    assert.equal(extractVenue('番禺·四海城圣诞装置'), '四海城');
    assert.equal(extractVenue('天河·万荟汇主题快闪'), '万荟汇');
    assert.equal(extractVenue('每周一闭馆'), undefined, '“闭馆”不是场所');
    assert.equal(extractVenue('扬州城区迎来今冬首场降雪'), undefined, '“城区”不是场所后缀');
    assert.equal(extractStation('地铁7/18号线 南村万博站B口，步行约5分钟'), '南村万博站');
  });

  it('recognizes models beyond Intel CPUs for price matching', () => {
    assert.deepEqual(productModels('R7 7840HS 与 RTX 4060 独显'), ['r7-7840hs', 'rtx-4060']);
    assert.deepEqual(productModels('M3 Pro 芯片，iPhone 15 Pro'), ['m3-pro', 'iphone-15-pro']);
    assert.deepEqual(productModels('骁龙 8 Gen 3'), ['骁龙8gen3']);
  });

  it('resolves relative dates against the post published date', async () => {
    const claim = makeClaim('下周三起开放预约。', 'schedule');
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '深圳湾公园预约通知',
          url: 'https://www.gov.cn/notice/123',
          snippet: '12月11日起开放预约。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(claim, {
      pageTitle: '深圳湾公园预约通知',
      publishedAt: '2024-12-02T00:00:00.000Z',
    });
    assert.ok(
      outcome.evidences?.some((evidence) => /12月11日/.test(evidence.snapshot)),
      '相对时间应换算成具体日期并匹配到来源',
    );
  });

  it('matches numeric date ranges such as 11.20 — 次年 1.10', async () => {
    const claim = makeClaim('展期：11月20日—2027年1月10日。', 'date');
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '广州天环巨型水晶球回归！实景图曝光',
          url: 'https://news.qq.com/rain/a/20261122A04NZP00',
          snippet: '展期:11.20 — 次年 1.10，门票免费。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(claim, {
      pageTitle: '广州这7处圣诞点位，请收好',
      sectionHeading: '天河·天环广场',
    });
    assert.ok(
      outcome.evidences?.some((evidence) => /水晶球/.test(evidence.snapshot)),
      '数字日期写法也应匹配到当前年份的展期新闻',
    );
  });

  it('scores relevance by shared keywords', () => {
    const targets = ['深圳人才公园灯光秀攻略', '亮灯时间为19:00'];
    assert.equal(
      isRelevant(
        { title: '深圳人才公园灯光秀时间安排', url: 'https://cgj.sz.gov.cn/a', snippet: '灯光秀每晚亮灯' },
        targets,
      ),
      true,
    );
    assert.equal(
      isRelevant(
        { title: 'Time.is - 北京时间', url: 'https://time.is/Beijing', snippet: '显示北京时间' },
        targets,
      ),
      false,
    );
  });

  it('ignores stop-word-only overlaps', () => {
    const tokens = keywordTokens('的了是在和与');
    assert.equal(tokens.length, 0);
  });

  it('searches the venue found inside the sentence', () => {
    const claim = makeClaim(
      '深圳湾公园（9号线深圳湾公园站 D2口直达）：6:00—23:00，15公里滨海绿道，10月到次年4月是候鸟季。',
      'venue',
    );
    const built = buildOfficialQuery(claim, {
      pageTitle: '2026 深圳免费漫游清单:12 个不要门票、不用预约的地方(按地铁线整理)',
    });

    assert.equal(extractVenue(claim.text), '深圳湾公园');
    assert.equal(claimHint(claim), '开放时间');
    assert.match(built.webQuery, /深圳湾公园/);
    assert.match(built.webQuery, /开放时间/);
    assert.ok(!built.webQuery.includes('灯光秀'), '不应沿用泛主题灯光秀');
    assert.ok(!built.webQuery.includes('漫游清单'), '不应把整页标题当成检索对象');
    assert.match(built.query, /site:gov\.cn/);
  });

  it('prepends the city when the venue omits it', () => {
    const claim = makeClaim('梧桐山（2/8号线梧桐山南站 D口，步行约900米）：6:00—19:00。', 'schedule');
    const built = buildOfficialQuery(claim, { pageTitle: '2026 深圳免费漫游清单' });

    assert.equal(extractVenue(claim.text), '梧桐山');
    assert.equal(extractCity('2026 深圳免费漫游清单'), '深圳');
    assert.match(built.webQuery, /深圳梧桐山/);
    assert.match(built.webQuery, /开放时间/);
  });

  it('falls back to the venue in the page title when the sentence has none', () => {
    const claim = makeClaim('灯光秀免费观看，无需购买门票。', 'price');
    const built = buildOfficialQuery(claim, { pageTitle: '深圳人才公园灯光秀攻略' });

    assert.equal(extractVenue('深圳人才公园灯光秀攻略'), '深圳人才公园');
    assert.match(built.webQuery, /深圳人才公园/);
    assert.match(built.webQuery, /门票/);
  });

  it('searches the metro line when the sentence is about a line', () => {
    const claim = makeClaim(
      '11 号线是深圳第一条时速 120 公里的快线，2016 年 6 月 28 日开通福田到碧头，后来一路东延，2022 年 10 月到岗厦北，2025 年 12 月到红岭南，现在全长约 57.5 公里、22 座车站。',
      'transit',
    );
    const built = buildOfficialQuery(claim, {
      pageTitle: '2026 深圳免费漫游清单:12 个不要门票、不用预约的地方(按地铁线整理)',
    });

    assert.equal(extractTransitLine(claim.text), '11号线');
    assert.match(built.webQuery, /深圳地铁11号线/);
    assert.match(built.webQuery, /开通/);
    assert.match(built.query, /site:szmc\.net/);
    assert.ok(!built.webQuery.includes('灯光秀'));
    assert.ok(!built.webQuery.includes('漫游清单'));
  });

  it('prefers the venue over the metro line when both appear', () => {
    const claim = makeClaim(
      '深圳湾公园（9号线深圳湾公园站 D2口直达）：6:00—23:00，15公里滨海绿道。',
      'venue',
    );
    const built = buildOfficialQuery(claim, { pageTitle: '2026 深圳免费漫游清单' });

    assert.match(built.webQuery, /深圳湾公园/);
    assert.ok(!built.webQuery.includes('深圳地铁9号线'));
  });
});

describe('Windows lifecycle evidence', () => {
  it('reads the official lifecycle table for the release named in the claim', async () => {
    const documents = new Map([
      ['release-information', [
        '# Windows 10 版本信息',
        'Windows 10 将于 2025 年 10 月 14 日[终止支持](/windows-10-end-of-support)。这是常规支持。',
        '[Windows 10 扩展安全更新 (ESU)](/extended-security-updates) 计划允许已加入的设备接收安全更新。',
      ].join('\n')],
      ['windows11-release-information', [
        '# Windows 11 版本信息',
        '| 24H2 | 正式发布频道 | 2024-10-01 | 2026-10-13 | 2027-10-12 |',
        '| 23H2 | 正式发布频道 | 2023-10-31 | 更新终止 | 更新终止 |',
      ].join('\n')],
    ]);
    const fetchOfficial: typeof fetch = async input => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'learn.microsoft.com');
      const markdown = documents.get(url.pathname.split('/').at(-1) ?? '');
      assert.ok(markdown);
      return new Response(markdown, { headers: { 'content-type': 'text/markdown' } });
    };
    const win10 = await readWindowsLifecycle({ version: '10' }, fetchOfficial);
    assert.match(win10?.snippet ?? '', /2025 年 10 月 14 日终止支持.*扩展安全更新/);
    const win11 = await readWindowsLifecycle({ version: '11', release: '23H2' }, fetchOfficial);
    assert.match(win11?.title ?? '', /Windows 11 23H2/);
    assert.match(win11?.snippet ?? '', /家庭版和专业版 更新终止；企业版和教育版 更新终止/);
    assert.equal(await readWindowsLifecycle({ version: '11', release: '99H2' }, fetchOfficial), undefined);
  });

  it('keeps the matching Microsoft lifecycle source and drops different releases and downloads', async () => {
    const search = providerReturning([
      { title: 'Windows 11 24H2 end of updates', url: 'https://learn.microsoft.com/windows/24h2', snippet: '24H2 end of support in 2025.' },
      { title: 'Download Windows 11', url: 'https://www.microsoft.com/software-download/windows11', snippet: 'Download Windows 11 23H2 installation media.' },
      { title: 'Windows 11, version 23H2 reaching end of updates (Home, Pro)', url: 'https://learn.microsoft.com/en-us/lifecycle/announcements/windows-11-23h2-end-of-updates-home-pro', snippet: 'Windows 11 Home and Pro, version 23H2 will reach the end of updates in November 2025.' },
    ]);
    const checker = new SourceVerificationChecker({ search, now: fixedNow });
    const outcome = await checker.check(
      makeClaim('Windows 11 23H2 将在 2025 年停止支持。'),
      { pageTitle: '旧电脑升级经验' },
    );
    assert.equal(outcome?.level, 'gray', '来源有版本和版本类型的适用范围');
    assert.deepEqual(outcome?.evidences?.map(source => source.sourceUrl), [
      'https://learn.microsoft.com/en-us/lifecycle/announcements/windows-11-23h2-end-of-updates-home-pro',
    ]);
  });
});

describe('SourceVerificationChecker', () => {
  it('does not let a positive model response override a mismatched date or time', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([{
        title: '四六级考试相关事宜通知',
        url: 'https://www.hbun.edu.cn/info/1059/7848.htm',
        snippet: '9月19日9:00举行英语四级考试。请携带准考证。',
      }]),
      semanticVerifier: {
        async verify() { return { relation: 'supports', confidence: 0.9, reason: '均提到考试和准考证' }; },
      },
      now: fixedNow,
    });
    const claim = makeClaim('准考证9月14日9:00后开放打印！');
    const outcome = await checker.check(claim, { pageTitle: '四六级耳机挑选及注意事项' });
    assert.equal(outcome.level, 'gray');
    assert.equal(outcome.evidences?.length, 1);
  });

  it('requires the official source to match the actual print date, time and subject before turning green', async () => {
    const claim = makeClaim('准考证9月14日9:00后开放打印，大家一定要及时打印！');
    const context = { pageTitle: '四六级耳机挑选及注意事项' };
    const url = 'https://www.hbun.edu.cn/info/1059/7848.htm';
    for (const [snippet, expected] of [
      ['9月19日9:00举行英语四级考试。请携带准考证。', 'gray'],
      ['9月14日9:00举行英语四级考试。请携带准考证。', 'gray'],
      ['四六级准考证9月14日10时起可下载。', 'gray'],
      ['四六级准考证2020年9月14日9时起可打印。', 'green'],
    ]) {
      const search = providerReturning([{ title: '四六级考试相关事宜通知', url, snippet: snippet! }]);
      const checker = new SourceVerificationChecker({ search, now: fixedNow });
      assert.equal((await checker.check(claim, context)).level, expected, snippet);
    }
  });

  const officialResult: SearchResult = {
    title: '2026年下半年全国大学英语四、六级考试报名工作启动',
    url: 'https://cet.neea.edu.cn/xhtml1/report/2609/1-1.htm',
    snippet: '2026年下半年考试报名提示：报名未开始前，考生可进行注册及学籍信息验证操作。',
  };
  const blogResult: SearchResult = {
    title: '2020年四六级报名经验',
    url: 'https://example.com/blog/cet',
    snippet: '2020 年下半年报名流程记录',
  };

  it('marks stale time-bound claims red when official source points to current year', async () => {
    const provider = providerReturning([officialResult, blogResult]);
    const checker = new SourceVerificationChecker({ search: provider, now: fixedNow });
    const outcome = await checker.check(
      makeClaim('2020年下半年的报名已经开始了，现在可进行注册及学籍信息验证操作。'),
      { pageTitle: '四六级考试报名经验' },
    );

    assert.equal(outcome.level, 'red');
    assert.equal(outcome.confidence, 0.9);
    assert.match(outcome.reason, /2020/);
    assert.match(outcome.reason, /2026/);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
    assert.ok((outcome.evidences?.length ?? 0) >= 2, '应同时附上官方来源与检索来源');
    assert.match(provider.lastQuery ?? '', /site:neea\.edu\.cn/);
    assert.match(provider.lastQuery ?? '', /2026/, '旧帖应优先用当前年份检索');
    assert.doesNotMatch(provider.lastQuery ?? '', /2020/);
  });

  it('uses consensus green when two independent non-official sources agree', async () => {
    const provider = providerReturning([
      {
        title: '深圳人才公园灯光秀每晚19:00开始',
        url: 'https://news.example.com/light-show',
        snippet: '深圳人才公园灯光秀每晚19:00开始，免费观看。',
        publishedAt: '2026-09-12',
      },
      {
        title: '深圳人才公园灯光秀观赏攻略',
        url: 'https://life.example.org/sz-park',
        snippet: '深圳人才公园灯光秀每晚19:00开始，建议提前到场。',
        publishedAt: '2026-11-02',
      },
    ]);
    const checker = new SourceVerificationChecker({ search: provider, now: fixedNow });
    const outcome = await checker.check(makeClaim('深圳人才公园灯光秀每晚19:00开始。', 'schedule'), {
      pageTitle: '深圳人才公园灯光秀攻略',
    });

    assert.equal(outcome.level, 'green');
    assert.equal(outcome.confidence, 0.62);
    assert.match(outcome.reason, /2 个独立来源/);
    assert.match(outcome.reason, /非官方/);
    assert.ok(outcome.evidences?.every((evidence) => evidence.sourceType === 'search'));
  });

  it('does not give consensus green when every dated source is stale', async () => {
    const provider = providerReturning([
      {
        title: '深圳人才公园灯光秀每晚19:00开始',
        url: 'https://news.example.com/light-show',
        snippet: '深圳人才公园灯光秀每晚19:00开始，免费观看。',
        publishedAt: '2019-01-01',
      },
      {
        title: '深圳人才公园灯光秀观赏攻略',
        url: 'https://life.example.org/sz-park',
        snippet: '深圳人才公园灯光秀每晚19:00开始，建议提前到场。',
        publishedAt: '2019-02-01',
      },
    ]);
    const checker = new SourceVerificationChecker({ search: provider, now: fixedNow });
    const outcome = await checker.check(makeClaim('深圳人才公园灯光秀每晚19:00开始。', 'schedule'), {
      pageTitle: '深圳人才公园灯光秀攻略',
    });

    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /以下是找到的相关资料/);
  });

  it('does not use consensus green when only one source supports the claim', async () => {    const provider = providerReturning([
      {
        title: '深圳人才公园灯光秀每晚19:00开始',
        url: 'https://news.example.com/light-show?utm_source=feed',
        snippet: '深圳人才公园灯光秀每晚19:00开始，免费观看。',
      },
      {
        title: '深圳人才公园灯光秀每晚19:00开始（转载）',
        url: 'https://news.example.com/light-show?utm_source=search#opening-hours',
        snippet: '深圳人才公园灯光秀每晚19:00开始，免费观看。',
      },
    ]);
    const checker = new SourceVerificationChecker({ search: provider, now: fixedNow });
    const outcome = await checker.check(makeClaim('深圳人才公园灯光秀每晚19:00开始。', 'schedule'), {
      pageTitle: '深圳人才公园灯光秀攻略',
    });

    assert.notEqual(outcome.level, 'green');
    assert.equal(outcome.level, 'gray');
  });

  it('falls back to date arithmetic when no official source is found', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([blogResult]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2020年下半年的报名已经开始了，现在可进行注册。'));

    assert.equal(outcome.level, 'red');
    assert.match(outcome.reason, /距今 6 年/);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'measurement');
    assert.ok(outcome.evidences?.some((item) => item.sourceType === 'search'));
  });

  it('uses page publishedAt when the claim has no explicit year', async () => {
    const checker = new SourceVerificationChecker({ now: fixedNow });
    const outcome = await checker.check(makeClaim('报名已经开始了，现在可进行注册。'), {
      publishedAt: '2020-09-23T00:00:00.000Z',
    });
    assert.equal(outcome.level, 'red');
    assert.match(outcome.reason, /帖子发布于 2020 年/);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'measurement');
  });

  it('requires evidence for a version claim from an older post', async () => {
    const queries: string[] = [];
    const checker = new SourceVerificationChecker({
      now: fixedNow, search: { async search(query) { queries.push(query); return []; } },
    });
    for (const [text, version] of [
      ['时间飞逝，不知不觉中，Python 已经更新至 3.14 版本。', '3.14'],
      ['Node.js 当前最新版本是 v22.4.0。', '22.4.0'],
    ] as const) {
      const outcome = await checker.check(
        { ...makeClaim(text, 'version'), assertion: version },
        { publishedAt: '2025-05-18' },
      );
      assert.equal(outcome.level, 'gray');
      assert.ok(!outcome.evidences?.some(item => item.sourceType === 'measurement'));
      assert.doesNotMatch(outcome.meta?.webQuery ?? '', /2025|2026/);
    }
    assert.ok(queries.length > 0 && queries.every(query => !/2025|2026/.test(query)));
  });

  it('does not mark narrative past-year sentences red', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([blogResult]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2018年刚上大学时回答的问题，没想到获得了这么多赞。'));
    assert.notEqual(outcome.level, 'red');
    assert.equal(outcome.level, 'gray');
  });

  it('does not mark historical event narration red just because the year is old', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([]),
      now: fixedNow,
    });
    const outcome = await checker.check(
      makeClaim(
        '11 号线是深圳第一条时速 120 公里的快线，2016 年 6 月 28 日开通福田到碧头，后来一路东延，2022 年 10 月到岗厦北，2025 年 12 月到红岭南，现在全长约 57.5 公里、22 座车站。',
        'transit',
      ),
      { pageTitle: '2026 深圳免费漫游清单' },
    );

    assert.notEqual(outcome.level, 'red', '客观历史事实不应因为年份旧被判红');
    assert.match(outcome.reason, /历史信息/);
    assert.match(outcome.reason, /通常不会随时间变化/);
  });

  it('filters out sources about a different venue', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '深圳改革开放展览馆开放时间',
          url: 'https://example.com/other-venue',
          snippet: '开放时间 10:30-17:30，位于福田区。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(
      makeClaim('清平古墟街区全天开放，铺子展馆多 10:00—21:00。', 'venue'),
      { pageTitle: '2026 深圳免费漫游清单' },
    );

    assert.equal(outcome.evidences?.length ?? 0, 0, '不同景点的来源必须过滤');
    assert.equal(outcome.level, 'gray');
  });

  it('keeps sources that mention the same venue', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '清平古墟游玩攻略',
          url: 'https://a.example.com/qingping',
          snippet: '清平古墟街区全天开放，铺子展馆多 10:00—21:00。',
          publishedAt: '2026-10-05',
        },
        {
          title: '清平古墟历史街区',
          url: 'https://b.example.com/qingping-2',
          snippet: '清平古墟是深圳历史街区，全天开放。',
          publishedAt: '2026-11-18',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(
      makeClaim('清平古墟街区全天开放，铺子展馆多 10:00—21:00。', 'venue'),
      { pageTitle: '2026 深圳免费漫游清单' },
    );

    assert.equal(outcome.level, 'green');
    assert.match(outcome.reason, /2 个独立来源/);
  });

  it('confirms with an official source and marks the claim green', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([officialResult, blogResult]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '四六级考试报名经验',
    });

    assert.equal(outcome.level, 'green');
    assert.match(outcome.reason, /官方来源仍显示/);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
    assert.ok(outcome.evidences?.some((item) => item.sourceType === 'search'));
  });

  it('degrades gracefully when search throws', async () => {
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          throw new Error('network down');
        },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2020年下半年的报名已经开始了，现在可进行注册。'));
    assert.equal(outcome.level, 'red');
    assert.equal(outcome.evidences?.[0]?.sourceType, 'measurement');
  });

  it('treats topic-registry vendor domains as official sources', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: 'Node.js Previous Releases',
          url: 'https://nodejs.org/en/about/previous-releases',
          snippet: 'Node.js v18.17.0 is available for download.',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(
      makeClaim('请使用 Node.js v18.17.0 及以上版本运行本项目。', 'version'),
      { pageTitle: 'Node.js 版本说明' },
    );

    assert.equal(outcome.level, 'green');
    assert.match(outcome.reason, /官方来源仍显示/);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
    assert.equal(outcome.evidences?.[0]?.sourceUrl, 'https://nodejs.org/en/about/previous-releases');
  });

  it('stays gray when an official page exists but does not confirm the claim', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '深圳人才公园开放时间调整公告 - 深圳市城市管理和综合执法局',
          url: 'https://cgj.sz.gov.cn/xwzx/tzgg/content/post_1.html',
          snippet: '深圳人才公园开放时间调整为每日 6:00-23:00。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('停车场需提前预约。', 'parking'), {
      pageTitle: '深圳人才公园灯光秀攻略',
    });

    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /找到 1 个官方来源/);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
  });

  it('filters out irrelevant search results instead of showing them as sources', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '今日天气查询',
          url: 'https://example.com/weather',
          snippet: '今天天气晴朗，适合出门。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('亮灯时间为19:00、20:00、21:00。', 'schedule'), {
      pageTitle: '深圳人才公园灯光秀攻略',
    });

    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /暂时没有找到与这句话直接相关/);
    assert.equal(outcome.evidences?.length ?? 0, 0);
  });

  it('keeps filtered results separately so the panel can fold them', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '2026年大事、要事、重要节日一览表（附放假安排）',
          url: 'https://news.qq.com/rain/a/20260101A00000',
          snippet: '2026 年节假日与放假安排一览',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /暂时没有找到与这句话直接相关/);
    assert.equal(outcome.evidences?.length ?? 0, 0);
    assert.equal(outcome.meta?.filtered?.length, 1);
    assert.match(outcome.meta?.query ?? '', /四六级/);
  });

  it('drops low-quality encyclopedia sources even when keywords match', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '四六级考试-百度百科',
          url: 'https://baike.baidu.com/item/四六级',
          snippet: '四六级考试报名时间介绍。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.evidences?.length ?? 0, 0);
    assert.equal(outcome.meta?.filtered?.length ?? 0, 0);
  });

  it('falls back to the secondary provider when the primary has no relevant results', async () => {
    const primary = providerReturning([
      {
        title: '完全无关的文章',
        url: 'https://example.com/irrelevant',
        snippet: '一些与主题无关的内容。',
      },
    ]);
    const secondary = providerReturning([officialResult]);

    const checker = new SourceVerificationChecker({
      primarySearch: primary,
      search: secondary,
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'green');
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
    assert.match(outcome.meta?.query ?? '', /site:neea\.edu\.cn/);
  });

  it('reads publisher release records for exact Python and Node.js versions before general search', async () => {
    const samples = [
      {
        claim: 'Python 3.14.0 于 2025 年 10 月 7 日正式发布。',
        version: '3.14.0',
        url: 'https://www.python.org/downloads/release/python-3140/',
        text: 'Download\nPython 3.14.0\nRelease date: Oct. 7, 2025\nChanges',
      },
      {
        claim: 'Node.js 22.0.0 于 2024 年 4 月 24 日正式发布。',
        version: '22.0.0',
        url: 'https://nodejs.org/en/blog/release/v22.0.0',
        text: 'Node.js\n2024-04-24, Version 22.0.0 (Current), Release Team\nChanges',
      },
    ];
    for (const sample of samples) {
      let searches = 0;
      const checker = new SourceVerificationChecker({
        now: fixedNow,
        search: { async search() { searches += 1; return []; } },
        fetchPageText: async (url) => url === sample.url ? sample.text : undefined,
      });
      const claim = { ...makeClaim(sample.claim, 'version'), assertion: sample.version };
      const outcome = await checker.check(claim);
      assert.equal(outcome.level, 'green');
      assert.equal(outcome.evidences?.[0]?.sourceUrl, sample.url);
      assert.equal(searches, 0);
    }
  });

  it('looks inside a matching city and route page when its summary omits the station', async () => {
    const other = 'https://example.net/other-city';
    const route = 'https://example.net/route';
    const reads: string[] = [];
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: providerReturning([
        { title: '其他城市地铁11号线', url: other, snippet: '沿途站点一览。' },
        { title: '深圳地铁11号线', url: route, snippet: '深圳地铁线路图。' },
      ]),
      fetchPageText: async url => {
        reads.push(url);
        return '简介\n' + '线路介绍'.repeat(450) + '\n站点表：碧海湾站、机场站、机场北站。';
      },
    });
    const outcome = await checker.check(makeClaim('深圳地铁11号线经过机场站。', 'transit'), {
      pageTitle: '深圳地铁11号线线路说明',
    });
    assert.deepEqual(reads, [route]);
    assert.equal(outcome.evidences?.[0]?.sourceUrl, route);
    assert.match(outcome.evidences?.[0]?.snapshot ?? '', /站点表.*机场站/);
  });

  it('attaches a structured event source after web search misses and keeps the verdict gray', async () => {
    const source = 'https://www.wikidata.org/wiki/Q123#P619';
    const checker = new SourceVerificationChecker({
      search: providerReturning([{ title: '本周火箭发射计划', url: 'https://example.net/rockets', snippet: '发射时间表。' }]),
      readWikidataEvent: async event => {
        assert.equal(event.subject, '示例号探测器');
        assert.equal(event.property, 'P619');
        return { title: '示例号探测器（维基数据）', url: source, snippet: '发射日期：2020年7月23日' };
      },
    });
    const outcome = await checker.check(makeClaim('示例号探测器于2020年7月23日发射升空。'));
    assert.equal(outcome.level, 'gray');
    assert.equal(outcome.evidences?.[0]?.sourceUrl, source);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'search');
  });

  it('checks numeric evidence against the exact object and scope, comparing equivalent units', async () => {
    const wrongScope = 'https://example.net/bridge-section';
    const matching = 'https://example.net/bridge-overview';
    const outcome = await new SourceVerificationChecker({
      search: providerReturning([
        { title: '甲江大桥工程', url: wrongScope, snippet: '甲江大桥主桥全长55公里。' },
        { title: '甲江大桥工程', url: matching, snippet: '桥梁建设项目概况。' },
      ]),
      fetchPageText: async url => url === matching ? '简介\n' + '工程介绍'.repeat(320) + '\n甲江大桥全长55,000米。' : undefined,
    }).check({ ...makeClaim('甲江大桥全长约55公里。'), entityType: 'measurement', assertion: '55公里' });
    assert.equal(outcome.level, 'gray');
    assert.deepEqual(outcome.evidences?.map(item => item.sourceUrl), [matching]);
    assert.match(outcome.evidences?.[0]?.snapshot ?? '', /55,000米/);
    assert.match(outcome.reason, /数值一致/);
  });

  it('rejects cross-year, part-year and sales statistics when verifying annual production', async () => {
    const matching = 'https://example.gov.cn/production';
    const outcome = await new SourceVerificationChecker({
      search: providerReturning([
        { title: '前一年汽车统计', url: 'https://example.net/2023', snippet: '2023年我国新能源汽车产量为1288.8万辆。' },
        { title: '季度汽车统计', url: 'https://example.net/quarter', snippet: '2024年第一季度我国新能源汽车产量为1288.8万辆。' },
        { title: '首月汽车统计', url: 'https://example.net/january', snippet: '2024年1月我国新能源汽车产量为1288.8万辆。' },
        { title: '当年汽车销量', url: 'https://example.net/sales', snippet: '2024年我国新能源汽车销量为1288.8万辆。' },
        { title: '外国汽车产销', url: 'https://example.net/abroad', snippet: '2024年我国新能源汽车产量为1288.8万辆。' },
        { title: '当年汽车产销', url: matching, snippet: '最新数据同时显示，2024年，我国新能源汽车产销量分别完成1288.8万辆和1286.6万辆。' },
      ]),
    }).check({ ...makeClaim('2024年中国新能源汽车产量为1288.8万辆。'), entityType: 'measurement', assertion: '1288.8万辆' });
    assert.equal(outcome.level, 'gray');
    assert.deepEqual(outcome.evidences?.map(item => item.sourceUrl), [matching]);
  });

  it('requires the boiling-point pressure to match the stated condition', async () => {
    const outcome = await new SourceVerificationChecker({
      search: providerReturning([
        { title: '水的沸点', url: 'https://example.net/pressure', snippet: '在高压下，水的沸点为100摄氏度。' },
        { title: '水的沸点', url: 'https://example.net/unspecified', snippet: '水的沸点为100摄氏度。' },
      ]),
    }).check({ ...makeClaim('在标准大气压下，水的沸点为100摄氏度。'), entityType: 'measurement', assertion: '100摄氏度' });
    assert.equal(outcome.level, 'gray');
    assert.ok(!outcome.evidences?.length);
  });

  it('links the official annual table as a scoped reference when web search found no number', async () => {
    const url = 'https://www.stats.gov.cn/sj/zxfb/202502/t20250228_1958817.html';
    const checker = new SourceVerificationChecker({
      search: providerReturning([{ title: '新能源汽车', url: 'https://example.net/cars', snippet: '新能源汽车发展情况。' }]),
      readAnnualProduction: async claim => {
        assert.equal(claim.year, '2024');
        return {
          title: '2024年国民经济和社会发展统计公报',
          url,
          snippet: '2024年规模以上工业主要产品产量｜新能源汽车 1316.8万辆',
          quantity: '1316.8万辆',
          value: 13168000,
          scope: 'above-scale',
        };
      },
    });
    const outcome = await checker.check({ ...makeClaim('2024年中国新能源汽车产量为1288.8万辆。'), entityType: 'measurement', assertion: '1288.8万辆' });
    assert.equal(outcome.level, 'gray');
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
    assert.equal(outcome.evidences?.[0]?.sourceUrl, url);
    assert.match(outcome.reason, /统计口径/);
    assert.match(outcome.evidences?.[0]?.diff ?? '', /1288\.8万辆.*1316\.8万辆/);
  });

  it('prioritizes the declared statistical scope even if a different scope has the same number as the claim', async () => {
    const bulletinUrl = 'https://www.stats.gov.cn/sj/bulletin.html';
    const associationUrl = 'https://www.miit.gov.cn/gxsj/full-year.html';
    const checker = new SourceVerificationChecker({
      search: providerReturning([]),
      readAnnualProduction: async () => ({
        url: bulletinUrl, title: '年度公报', snippet: '规模以上工业产量1316.8万辆',
        quantity: '1316.8万辆', value: 13168000, scope: 'above-scale',
      }),
      readVehicleProduction: async () => ({
        url: associationUrl, title: '行业报告', snippet: '中国汽车工业协会产量1288.8万辆',
        quantity: '1288.8万辆', value: 12888000, scope: 'association',
      }),
    });
    const outcome = await checker.check({
      ...makeClaim('据中国汽车工业协会统计，2024年我国新能源汽车产量为1316.8万辆。'),
      entityType: 'measurement', assertion: '1316.8万辆',
    });
    assert.equal(outcome.level, 'gray');
    assert.deepEqual(outcome.evidences?.map(item => item.sourceUrl), [associationUrl, bulletinUrl]);
    assert.match(outcome.reason, /同口径.*差异/);

    const bulletinClaim = await checker.check({
      ...makeClaim('据国家统计局年度统计公报，2024年我国新能源汽车产量为1288.8万辆。'),
      entityType: 'measurement', assertion: '1288.8万辆',
    });
    assert.deepEqual(bulletinClaim.evidences?.map(item => item.sourceUrl), [bulletinUrl, associationUrl]);
    assert.match(bulletinClaim.reason, /同口径.*差异/);
  });

  it('falls back to search when the publisher page does not identify the claimed release', async () => {
    let searches = 0;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() { searches += 1; return []; } },
      fetchPageText: async () => 'Python 3.1.40\nRelease date: Oct. 7, 2025',
    });
    const claim = {
      ...makeClaim('Python 3.14.0 于 2025 年 10 月 7 日正式发布。', 'version'),
      assertion: '3.14.0',
    };
    const outcome = await checker.check(claim);
    assert.equal(outcome.level, 'gray');
    assert.ok(searches > 0);
    assert.ok(!outcome.evidences?.length);
  });

  it('preserves historical dates and tries an open query when scoped results concern a different version', async () => {
    const queries: string[] = [];
    const officialUrl = 'https://www.python.org/downloads/release/python-3140/';
    const checker = new SourceVerificationChecker({
      search: {
        async search(query) {
          queries.push(query);
          return query.startsWith('site:') ? [
            { title: 'Python 3.13.0 发布', url: 'https://www.python.org/downloads/release/python-3130/', snippet: 'Python 3.13.0 于 2024 年 10 月 7 日发布。' },
          ] : [
            { title: 'Python 3.14.0', url: officialUrl, snippet: 'Release date: Oct. 7, 2025.' },
          ];
        },
      },
      now: fixedNow,
    });
    const claim = { ...makeClaim('Python 3.14.0 于 2025 年 10 月 7 日正式发布。', 'version'), assertion: '3.14.0' };
    const outcome = await checker.check(claim, { pageTitle: '编程语言迁移记录' });
    assert.equal(queries.length, 2);
    assert.ok(queries.every(query => query.includes('2025') && !query.includes('2026')));
    assert.match(queries[0] ?? '', /site:python\.org Python 3\.14\.0 release date 2025/);
    assert.ok(!queries[1]?.startsWith('site:'));
    assert.deepEqual(outcome.evidences?.map(source => source.sourceUrl), [officialUrl]);
    assert.equal(outcome.level, 'green');
  });

  it('does not substitute the same month and day from a different explicit year', async () => {
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: providerReturning([{
        title: 'Python 3.14.0 release notes (2025 catalogue)',
        url: 'https://www.python.org/downloads/release/python-3140/',
        snippet: 'Release date: 7 October 2024.',
      }]),
    });
    const claim = { ...makeClaim('Python 3.14.0 于 2025 年 10 月 7 日正式发布。', 'version'), assertion: '3.14.0' };
    const outcome = await checker.check(claim);
    assert.equal(outcome.level, 'gray');
  });

  it('does not borrow another version date from a release index', async () => {
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: providerReturning([{
        title: 'Download Python',
        url: 'https://www.python.org/downloads/',
        snippet: 'Python 3.14.0\nOct. 8, 2025\nPython 3.13.0\nOct. 7, 2025',
      }]),
    });
    const claim = { ...makeClaim('Python 3.14.0 于 2025 年 10 月 7 日正式发布。', 'version'), assertion: '3.14.0' };
    const outcome = await checker.check(claim);
    assert.equal(outcome.level, 'gray');
  });

  it('keeps the full release-date snippet when two queries return the same page', async () => {
    const url = 'https://www.python.org/downloads/';
    let calls = 0;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: {
        async search() {
          calls += 1;
          return [{
            title: 'Python 3.14.0', url,
            snippet: calls === 1 ? 'Downloads for Python 3.14.0 in 2025.' : 'Release date: Oct. 7, 2025.',
          }];
        },
      },
    });
    const claim = { ...makeClaim('Python 3.14.0 于 2025 年 10 月 7 日正式发布。', 'version'), assertion: '3.14.0' };
    const outcome = await checker.check(claim);
    assert.equal(outcome.level, 'green');
    assert.match(outcome.evidences?.[0]?.snapshot ?? '', /Oct\. 7, 2025/);
  });

  it('keeps a station exit claim gray when sources name the station but omit the exit', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        { title: '珠江新城地铁站换乘', url: 'https://example.org/station', snippet: '珠江新城站属于地铁3号线和5号线。', publishedAt: '2026-07-08' },
        { title: '广州地铁5号线站点', url: 'https://example.net/line5', snippet: '5号线设有珠江新城站。', publishedAt: '2026-09-12' },
      ]),
      now: fixedNow,
    });
    const result = await checker.check(makeClaim('交通：地铁3/5号线 珠江新城站D出口', 'transit'));
    assert.equal(result.level, 'gray');
  });

  it('does not support opening hours based only on event times inside that range', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([{
        title: '深圳人才公园灯光秀春节场次安排',
        url: 'https://park.sz.gov.cn/lightshow',
        snippet: '春节期间深圳人才公园每晚 19:00、20:00、21:00 三场灯光秀。',
      }]),
      semanticVerifier: {
        async verify() { return { relation: 'supports', confidence: 0.8, reason: '这些场次都在开放范围内' }; },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('深圳人才公园 6:00—23:00 开放。', 'schedule'));
    assert.equal(outcome.level, 'gray');
  });

  it('does not offer a dated announcement from the same organization about a different event', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        { title: '中国铁路12306网站', url: 'https://www.12306.cn/index/', snippet: '10月29日铁路客运启用数字发票。4月19日候补购票操作说明。' },
        { title: '京沪高铁试点预约购票', url: 'https://example.org/rail/booking', snippet: '7月20日起，京沪高铁试点新增火车票预约购票服务。' },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('7月20日起，京沪高铁试点新增火车票预约购票服务。'));
    assert.deepEqual(outcome.evidences?.map(source => source.sourceUrl), ['https://example.org/rail/booking']);
  });

  it('tries the actual schedule wording when the shorter lookup returns no results', async () => {
    const queries: string[] = [];
    const url = 'https://www.dpm.org.cn/Visit.html';
    const checker = new SourceVerificationChecker({
      search: {
        async search(query) {
          queries.push(query);
          return /周一\s*闭馆/.test(query)
            ? [{ title: '故宫博物院导览', url, snippet: '除法定节假日外，故宫博物院每周一闭馆。' }]
            : [];
        },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('故宫博物院每周一闭馆。', 'schedule'));
    assert.ok(queries.includes('故宫博物院 周一 闭馆'), '应使用实际排期措辞重试');
    assert.ok(queries.some(query => /故宫博物院 开放时间/.test(query)), '先尝试短查询');
    assert.deepEqual(outcome.evidences?.map(source => source.sourceUrl), [url]);
  });

  it('does not confirm a percentage based on shared topic words or a quoted year', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        { title: 'Arm 在 Windows 中的市场份额', url: 'https://example.com/arm', snippet: '未来五年，Arm 在 Windows 设备中的市场份额可能达到 50%。' },
        { title: '全球个人电脑操作系统市场份额', url: 'https://example.org/global', snippet: '2023 年底 Windows 约占全球桌面端网页访问量的 72.72%。' },
        { title: 'Windows 电脑的市场份额', url: 'https://example.net/tutorial', snippet: '2023 年 Windows 个人电脑市场份额相关内容，介绍设备如何安装系统。' },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('在2023年的全球个人电脑市场中，Windows系统的设备占据了90%左右的市场份额。'));
    assert.equal(outcome.level, 'gray');
    assert.deepEqual(outcome.evidences?.map(source => source.sourceUrl), ['https://example.org/global']);
    assert.match(outcome.reason, /统计口径/);
  });

  it('reports missing provider for non-stale claims', async () => {
    const checker = new SourceVerificationChecker({ now: fixedNow });
    const outcome = await checker.check(makeClaim('这款课程售价 199 元。', 'price'));
    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /未配置检索来源/);
  });

  it('does not mark an old quote invalid from the post date alone', async () => {
    const checker = new SourceVerificationChecker({ search: providerReturning([]), now: fixedNow });
    const outcome = await checker.check(
      makeClaim('目前只要3399元就能拿下。', 'price'),
      { pageTitle: '2024年电脑节有哪些电脑推荐？', sectionHeading: 'Redmi Book 14（i5-12500H版）', publishedAt: '2024-02-29' },
    );
    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /2024.*当前报价/);
    assert.equal(outcome.evidences?.some(evidence => evidence.sourceType === 'measurement') ?? false, false);
  });

  it('explains quota exhaustion instead of pretending there are no results', async () => {
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          throw new Error('INSUFFICIENT_QUOTA: 额度已用完');
        },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /额度已用完/);
  });

  it('keeps the frequency failure distinct when another search provider also fails', async () => {
    const checker = new SourceVerificationChecker({
      primarySearch: { async search() { throw new Error('RATE_LIMIT: 知乎搜索请求过于频繁'); } },
      search: { async search() { throw new Error('network unavailable'); } },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('Python 3.14.0 在 2025 年发布。', 'version'));
    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /频率|频繁/);
    assert.doesNotMatch(outcome.reason, /额度已用完/);
  });

  it('reports network failures as unavailable instead of no results', async () => {
    const checker = new SourceVerificationChecker({
      search: { async search() { throw new Error('fetch failed: ECONNRESET'); } },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });
    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /网络连接失败/);
    assert.equal(outcome.meta?.searchUnavailable, true);
  });

  it('skips external search when the sentence contains personal information', async () => {
    let called = false;
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          called = true;
          return [];
        },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('联系人 13800138000，微信同号。'), {
      pageTitle: '报名通知',
    });
    assert.equal(called, false, '含个人信息的句子不应联网检索');
    assert.match(outcome.reason, /包含个人信息/);
    assert.equal(outcome.meta?.privacySkipped, true);
  });

  it('does not accept metro-line news for a station exit claim', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '广州K11购物艺术中心 地铁5号线新进展',
          url: 'https://news.example.com/metro',
          snippet: '广州地铁5号线有望迎来减压新帮手，13号线二期年底开通。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('交通：地铁3/5号线 珠江新城站D出口', 'transit'), {
      pageTitle: '广州这7处圣诞点位',
      sectionHeading: '天河·广州K11购物艺术中心',
    });
    assert.equal(outcome.level, 'gray');
    assert.equal(outcome.evidences?.length ?? 0, 0, '没有提到珠江新城站的结果不算交通依据');
  });

  it('explains pending announcements without searching', async () => {
    let called = false;
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          called = true;
          return [];
        },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('📅 展期：2026年圣诞布置待公布', 'date'), {
      pageTitle: '广州这7处圣诞点位',
      sectionHeading: '天河·广州K11购物艺术中心',
    });
    assert.match(outcome.reason, /官方尚未公布/);
    assert.equal(called, false);
  });

  it('filters wholesale pages even when the venue name appears', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '万荟汇圣诞装置',
          url: 'https://www.ctoy.com.cn/christmas-tree',
          snippet: '圣诞树厂家，支持定制，免费报价。',
        },
      ]),
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('户外设置专属圣诞装置，免费对外开放打卡。', 'price'), {
      pageTitle: '广州这7处圣诞点位',
      sectionHeading: '天河·万荟汇',
    });
    assert.equal(outcome.evidences?.length ?? 0, 0);
  });

  it('uses quota-managed Zhihu search only for Zhihu answers and articles', async () => {
    const evidenceUrl = 'https://www.example.org/rail/notice';
    const official = providerReturning([{
      title: '京沪高铁试点预约购票',
      url: evidenceUrl,
      snippet: '7月20日起，京沪高铁试点新增火车票预约购票服务。',
    }]);
    const backup = providerReturning([]);
    const checker = new SourceVerificationChecker({ zhihuSearch: official, search: backup, now: fixedNow });
    const claim = makeClaim('7月20日起，京沪高铁试点新增火车票预约购票服务。');
    await checker.check(claim, { pageUrl: 'https://www.zhihu.com.example.org/question/1' });
    await checker.check(claim, { pageUrl: 'https://www.zhihu.com/inbox' });
    assert.equal(official.lastQuery, undefined);
    assert.ok(backup.lastQuery);
    const result = await checker.check(claim, { pageUrl: 'https://zhuanlan.zhihu.com/p/42' });
    assert.equal(result.evidences?.[0]?.sourceUrl, evidenceUrl);
  });

  it('provides a precise product link if a quoted time allowance has no direct evidence', async () => {
    const claim = { ...makeClaim('GitHub Free 私有仓库每月包含 2000 分钟 GitHub Actions 运行时间。', 'product'), assertion: '运行时间' };
    const doc = 'https://docs.github.com/zh/actions';
    const checker = new SourceVerificationChecker({
      search: { async search(query) {
        return query.startsWith('Actions GitHub') ? [
          { title: 'GitHub Actions 文档', url: doc, snippet: '自动化工作流程入门。' },
          { title: 'GitHub Copilot 免费版', url: 'https://docs.github.com/copilot', snippet: 'Copilot 使用说明。' },
        ] : [{ title: 'GitHub 首页', url: 'https://github.com/', snippet: '软件开发平台。' }];
      } },
    });
    const result = await checker.check(claim, { pageTitle: 'GitHub Actions 计费说明' });
    assert.equal(result.level, 'gray');
    assert.match(result.reason, /仍缺少.*额度.*证据/);
    assert.deepEqual(result.evidences?.map(evidence => evidence.sourceUrl), [doc]);
  });

  it('never marks quantity-limit sentences green even with multiple confirming sources', async () => {
    const confirming: SearchResult[] = [
      {
        title: 'GitHub 免费方案构建次数上限说明',
        url: 'https://docs.github.com/billing/free-plan',
        snippet: 'GitHub 免费方案的构建次数最多为2000次/月，超出后按用量计费。',
      },
      {
        title: 'GitHub 免费方案额度解读',
        url: 'https://example.org/github-free',
        snippet: 'GitHub 免费方案的构建次数最多为2000，与官方文档一致。',
      },
    ];
    const checker = new SourceVerificationChecker({
      search: providerReturning(confirming),
      semanticVerifier: {
        async verify() {
          return { relation: 'supports', confidence: 0.9, reason: '来源一致' };
        },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(
      makeClaim('GitHub 免费方案的构建次数最多为2000。', 'product'),
      { pageTitle: 'GitHub Actions 免费额度说明' },
    );

    assert.notEqual(outcome.level, 'green', '数量限制句一律不判绿，按误标风险处理');
    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /构建次数/);
    assert.ok((outcome.evidences?.length ?? 0) >= 1, '仍应附上资料供人工核对');
  });

  it('keeps quantity sentences gray even when the model confirms the free-plan limit', async () => {
    const checker = new SourceVerificationChecker({
      search: providerReturning([
        {
          title: '云帆手记 免费版 批量导出次数 说明',
          url: 'https://docs.yunfan.example.com/free',
          snippet: '云帆手记免费版的批量导出次数不限，企业版另计。',
        },
        {
          title: '云帆手记 免费方案 额度',
          url: 'https://example.org/yunfan-free',
          snippet: '云帆手记免费版的批量导出次数不限。',
        },
      ]),
      semanticVerifier: {
        async verify() {
          return { relation: 'supports', confidence: 0.9, reason: '多个来源一致' };
        },
      },
      now: fixedNow,
    });
    const outcome = await checker.check(
      makeClaim('云帆手记免费版的批量导出次数不限。', 'product'),
      { pageTitle: '云帆手记 免费方案额度说明' },
    );

    assert.notEqual(outcome.level, 'green');
    assert.equal(outcome.level, 'gray');
  });
});

describe('verdict engine with multiple evidences', () => {
  it('persists all evidence drafts and links them to the verdict', async () => {
    const engine = new VerdictEngine({ deps }).register(
      new SourceVerificationChecker({
        search: providerReturning([
          {
            title: '2026年下半年报名启动',
            url: 'https://cet.neea.edu.cn/x.html',
            snippet: '2026 年下半年报名提示',
          },
          {
            title: '四六级报名经验帖',
            url: 'https://example.com/post',
            snippet: '2020 年报名经验与时间安排',
          },
        ]),
        now: fixedNow,
      }),
    );

    const result = await engine.judge(
      makeClaim('2020年下半年的报名已经开始了，现在可进行注册。'),
      [],
      { pageTitle: '四六级考试报名经验' },
    );

    assert.equal(result.verdict.level, 'red');
    assert.equal(result.evidences.length, 2);
    assert.equal(result.verdict.evidenceIds.length, 2);
    assert.deepEqual(
      result.evidences.map((evidence) => evidence.sourceType),
      ['official', 'search'],
    );
  });

  it('rejects red outcome that only carries search evidence', async () => {
    const engine = new VerdictEngine({ deps }).register({
      name: 'bad',
      entityTypes: ['date'],
      async check() {
        return {
          level: 'red' as const,
          confidence: 0.9,
          reason: '仅检索结果',
          evidences: [{ sourceType: 'search' as const, snapshot: '来自搜索结果' }],
        };
      },
    });

    const result = await engine.judge(makeClaim('2020年报名已经开始了。'));
    assert.equal(result.verdict.level, 'gray');
    assert.match(result.verdict.reason, /缺少官方源或实测证据/);
  });

  it('passes page context to the checker', async () => {
    let received: { pageTitle?: string; publishedAt?: string } | undefined;
    const engine = new VerdictEngine({ deps }).register({
      name: 'capture',
      entityTypes: ['date'],
      async check(_claim, context) {
        received = context;
        return { level: 'gray' as const, confidence: 0.2, reason: 'captured' };
      },
    });

    await engine.judge(makeClaim('2020年报名已经开始了。'), [], {
      pageTitle: '四六级',
      publishedAt: '2020-09-23',
    });

    assert.deepEqual(received, { pageTitle: '四六级', publishedAt: '2020-09-23' });
  });
});

describe('BingRssSearchProvider', () => {
  it('requests the RSS endpoint and parses results', async () => {
    let requested = '';
    const fakeFetch = (async (url: string | URL | Request) => {
      requested = String(url);
      return { ok: true, status: 200, text: async () => RSS_FIXTURE };
    }) as unknown as typeof fetch;

    const provider = new BingRssSearchProvider(fakeFetch);
    const results = await provider.search('site:neea.edu.cn 四六级 报名时间');

    assert.match(requested, /^https:\/\/www\.bing\.com\/search\?q=/);
    assert.match(decodeURIComponent(requested), /四六级/);
    assert.match(requested, /format=rss/);
    assert.equal(results.length, 2);
  });

  it('throws on non-ok responses', async () => {
    const fakeFetch = (async () => ({ ok: false, status: 503, text: async () => '' })) as unknown as typeof fetch;
    const provider = new BingRssSearchProvider(fakeFetch);
    await assert.rejects(() => provider.search('x'), /HTTP 503/);
  });

  it('falls back to cn.bing.com when the www domain fails', async () => {
    const requested: string[] = [];
    let calls = 0;
    const fakeFetch = (async (url: string | URL | Request) => {
      calls += 1;
      requested.push(String(url));
      if (calls === 1) throw new Error('network down');
      return { ok: true, status: 200, text: async () => RSS_FIXTURE };
    }) as unknown as typeof fetch;

    const provider = new BingRssSearchProvider(fakeFetch);
    const results = await provider.search('门票 开放时间');

    assert.equal(calls, 2);
    assert.match(requested[0] ?? '', /^https:\/\/www\.bing\.com\/search\?q=/);
    assert.match(requested[1] ?? '', /^https:\/\/cn\.bing\.com\/search\?q=/);
    assert.equal(results.length, 2);
  });

  it('rejects when both domains fail', async () => {
    const fakeFetch = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    const provider = new BingRssSearchProvider(fakeFetch);
    await assert.rejects(() => provider.search('x'), /network down/);
  });
});
