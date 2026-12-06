import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SourceVerificationChecker } from '../../../src/modules/verdict/checkers/index.ts';
import type { SearchProvider, SearchResult } from '../../../src/modules/verdict/checkers/index.ts';
import { createClaim } from '../../../src/core/domain.ts';
import type { Claim } from '../../../src/core/types.ts';

const fixedNow = () => new Date('2026-12-01T00:00:00.000Z');
const deps = { id: (() => {
  let seq = 0;
  return () => String(++seq);
})(), clock: fixedNow };

function makeClaim(text: string, entityType: 'date' | 'schedule' | 'version', assertion: string): Claim {
  return createClaim(
    {
      pageId: 'page_enrich',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text,
      entityType,
      assertion,
    },
    deps,
  );
}

describe('candidate page-text enrichment（证据在正文里的漏判修复）', () => {
  it('keeps a strongly matching snippet as a lead when the body cannot be read', async () => {
    const source = 'https://example.org/metro';
    const description = '站台换乘通道将进行封闭施工';
    const claim = makeClaim('7月20日，' + description + '。', 'date', '7月20日');
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() {
        return [
          { title: '站台换乘通道封闭安排', url: source, snippet: description + '，请查看车站公告。' },
          { title: '城市轨道交通知识', url: 'https://example.org/wiki', snippet: '关于城市轨道交通建设的介绍。' },
        ];
      } },
      fetchPageText: async () => undefined,
    });
    const outcome = await checker.check(claim);
    assert.equal(outcome.level, 'gray');
    assert.equal(outcome.meta?.sourceUnavailable, undefined);
    assert.deepEqual(outcome.evidences?.map(evidence => evidence.sourceUrl), [source]);
    assert.equal(outcome.evidences?.[0]?.diff, '资料来自检索摘要');
  });

  it('re-checks the body text when the snippet lacks the claimed date', async () => {
    const fetched: string[] = [];
    const results: SearchResult[] = [
      {
        title: '关于京沪高铁试点火车票预约购票服务的公告',
        url: 'https://www.12306.cn/mgxx/detail/booking-2026.html',
        snippet: '为进一步提升购票体验，铁路部门在京沪高铁试点火车票预约购票服务，具体安排如下。',
        publishedAt: '2026-06-30',
      },
    ];
    const provider: SearchProvider = { async search() { return results; } };
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: provider,
      fetchPageText: async (url) => {
        fetched.push(url);
        return '试点范围：7月20日起，京沪高铁列车分阶段试点预约购票，旅客可提交需求。';
      },
    });
    const claim = makeClaim('7月20日起，京沪高铁试点预约购票。', 'date', '7月20日');
    const outcome = await checker.check(claim, {
      pageTitle: '火车票购票新变化',
      pageUrl: 'https://zhuanlan.zhihu.com/p/1',
    });
    assert.deepEqual(fetched, ['https://www.12306.cn/mgxx/detail/booking-2026.html']);
    // 12306.cn 已纳入官方域名白名单：官方公告正文里的 7月20日 与原文一致即可判绿
    assert.equal(outcome.level, 'green');
    assert.equal(outcome.evidences?.[0]?.sourceUrl, results[0]?.url);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
    assert.match(outcome.evidences?.[0]?.snapshot ?? '', /7月20日/);
  });

  it('stays gray without evidence when the body text also misses the detail', async () => {
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() {
        return [{
          title: '关于京沪高铁试点预约购票服务的公告',
          url: 'https://www.12306.cn/mgxx/x.html',
          snippet: '铁路部门在京沪高铁试点预约购票服务。',
        }];
      } },
      fetchPageText: async () => '本公告自发布之日起施行。',
    });
    const claim = makeClaim('7月20日起，京沪高铁试点预约购票。', 'date', '7月20日');
    const outcome = await checker.check(claim, { pageTitle: '火车票购票新变化' });
    assert.equal(outcome.level, 'gray');
    assert.equal(outcome.evidences?.length ?? 0, 0);
    assert.equal(outcome.meta?.sourceUnavailable, undefined);
  });

  it('still reads the first promising source after a later query returns unrelated pages', async () => {
    const official = 'https://www.12306.cn/mgxx/detail/booking.html';
    const fetched: string[] = [];
    let calls = 0;
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() {
        calls += 1;
        return calls === 1
          ? [{ title: '京沪高铁试点预约购票服务', url: official, snippet: '京沪高铁试点火车票预约购票，详细安排见公告。' }]
          : [{ title: '冬季水果选购指南', url: 'https://example.org/fruit', snippet: '当季水果营养信息。' }];
      } },
      fetchPageText: async url => {
        fetched.push(url);
        return '7月20日起，京沪高铁试点预约购票。';
      },
    });
    const outcome = await checker.check(makeClaim('7月20日起，京沪高铁试点预约购票。', 'date', '7月20日'), {
      pageTitle: '火车票购票新变化',
    });
    assert.ok(calls > 1);
    assert.deepEqual(fetched, [official]);
    assert.deepEqual(outcome.evidences?.map(evidence => evidence.sourceUrl), [official]);
  });

  it('finds a release date next to the exact version even after a long index introduction', async () => {
    const url = 'https://www.python.org/downloads/';
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() {
        return [{ title: 'Download Python', url, snippet: 'Browse earlier Python releases. '.repeat(8) }];
      } },
      fetchPageText: async () => 'Introductory navigation.\n'.repeat(150) +
        'Python 3.13.0\nOct. 7, 2024\nPython 3.14.0\nOct. 7, 2025\nDownload\nPython 3.15.0\nOct. 11, 2026',
    });
    const outcome = await checker.check(makeClaim('Python 3.14.0 于 2025 年 10 月 7 日正式发布。', 'version', '3.14.0'));
    assert.equal(outcome.level, 'green');
    assert.equal(outcome.evidences?.[0]?.sourceUrl, url);
    assert.match(outcome.evidences?.[0]?.snapshot ?? '', /3\.14\.0[\s\S]*Oct\. 7, 2025/);
  });

  it('keeps the fetch budget to 3 candidates and prefers official pages', async () => {
    const fetched: string[] = [];
    const mk = (host: string, index: number): SearchResult => ({
      title: `京沪高铁预约购票相关页面 ${index}`,
      url: `https://${host}/p${index}`,
      snippet: '京沪高铁预约购票服务介绍。',
    });
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: { async search() {
        return [mk('news-a.cn', 1), mk('news-b.cn', 2), mk('news-c.cn', 3), mk('news-d.cn', 4)];
      } },
      fetchPageText: async (url) => {
        fetched.push(url);
        return undefined; // 全部抓取失败，验证预算上限与官方优先级
      },
    });
    const claim = makeClaim('7月20日起，京沪高铁试点预约购票。', 'date', '7月20日');
    await checker.check(claim, { pageTitle: '火车票购票新变化' });
    assert.equal(fetched.length, 3);
    assert.deepEqual(fetched, [
      'https://news-a.cn/p1',
      'https://news-b.cn/p2',
      'https://news-c.cn/p3',
    ]);
  });

  it('recovers compound details that only appear in the page body', async () => {
    const provider: SearchProvider = { async search() {
      return [{
        title: '火车票预约购票服务试点公告',
        url: 'https://www.12306.cn/mgxx/detail/compound.html',
        snippet: '铁路部门在京沪高铁等线路试点火车票预约购票服务。',
      }];
    } };
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      search: provider,
      fetchPageText: async () =>
        '旅客可在开车前第60天至第17天填报预约需求，铁路12306系统将于开车前第20天至第16天兑现预约订单，200多趟列车纳入试点。',
    });
    const claim = makeClaim(
      '京沪高铁的200多趟列车试点新增火车票预约购票服务，在列车开车前第60天至第17天填报预约需求，铁路12306系统将于开车前第20天至第16天兑现预约订单。',
      'date',
      '200多趟',
    );
    const outcome = await checker.check(claim, {
      pageTitle: '这些新增的火车票预约购票服务，你都知道吗？',
      pageUrl: 'https://zhuanlan.zhihu.com/p/1',
    });
    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /3 \/ 3/);
    assert.equal(outcome.evidences?.length, 1);
    assert.match(outcome.evidences?.[0]?.diff ?? '', /第60天至第17天|第20天至第16天|200多趟/);
  });
});
