import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SourceVerificationChecker } from '../../../src/modules/verdict/checkers/index.ts';
import type { SearchProvider, SearchResult } from '../../../src/modules/verdict/checkers/index.ts';
import { createClaim } from '../../../src/core/domain.ts';
import type { Claim, EntityType } from '../../../src/core/types.ts';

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

/** 记录调用顺序的 provider：按 query 返回预设结果或抛错 */
function recordingProvider(
  name: string,
  behavior: (query: string) => SearchResult[] | never,
): SearchProvider & { name: string; calls: string[] } {
  const calls: string[] = [];
  return {
    name,
    calls,
    async search(query: string) {
      calls.push(query);
      return behavior(query);
    },
  };
}

const officialResult: SearchResult = {
  title: '2026年下半年四六级考试报名启动',
  url: 'https://cet.neea.edu.cn/xhtml1/report/2609/1-1.htm',
  snippet: '2026年下半年考试报名已开始，考生可进行注册及学籍信息验证。',
};

const irrelevantResult: SearchResult = {
  title: '完全无关的文章',
  url: 'https://example.com/irrelevant',
  snippet: '一些与主题无关的内容。',
};

describe('search cascade ordering', () => {
  it('keeps a title match and continues to a source with the actual limit', async () => {
    const headline = { title: 'GitHub 免费版私有仓库数量不限', url: 'https://example.org/headline', snippet: '产品简介。' };
    const detail = { title: 'GitHub 套餐说明', url: 'https://example.org/details', snippet: 'GitHub 免费版的私有仓库数量不限。' };
    const zhihu = recordingProvider('zhihu', () => [detail]);
    const checker = new SourceVerificationChecker({
      search: recordingProvider('free', () => [headline]),
      zhihuSearch: zhihu,
      fetchPageText: async () => undefined,
    });
    const outcome = await checker.check(makeClaim('GitHub 免费版的私有仓库数量不限。', 'product'), {
      pageTitle: 'GitHub',
      pageUrl: 'https://zhuanlan.zhihu.com/p/42',
    });
    assert.equal(zhihu.calls.length, 1);
    assert.deepEqual(outcome.evidences?.map(evidence => evidence.sourceUrl), [detail.url, headline.url]);
  });

  it('uses a title match to read the original page before spending search quota', async () => {
    const headline = { title: 'GitHub 免费版私有仓库数量不限', url: 'https://example.org/headline', snippet: '产品简介。' };
    const zhihu = recordingProvider('zhihu', () => []);
    const bodyReads: string[] = [];
    const checker = new SourceVerificationChecker({
      search: recordingProvider('free', () => [headline]), zhihuSearch: zhihu,
      fetchPageText: async url => {
        bodyReads.push(url);
        return 'GitHub 免费版的私有仓库数量不限。';
      },
    });
    const outcome = await checker.check(makeClaim('GitHub 免费版的私有仓库数量不限。', 'product'), {
      pageTitle: 'GitHub',
      pageUrl: 'https://zhuanlan.zhihu.com/p/42',
    });
    assert.deepEqual(bodyReads, [headline.url]);
    assert.equal(zhihu.calls.length, 0);
    assert.match(outcome.evidences?.[0]?.snapshot ?? '', /免费版的私有仓库数量不限/);
  });

  it('uses the free tier first and skips the paid provider when it already confirms the claim', async () => {
    const free = recordingProvider('free', () => [officialResult]);
    const paid = recordingProvider('paid', () => [officialResult]);
    const checker = new SourceVerificationChecker({
      search: free,
      primarySearch: paid,
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'green');
    assert.ok(free.calls.length > 0, '免费层应被优先调用');
    assert.equal(paid.calls.length, 0, '免费层确认后不应消耗付费额度');
  });

  it('tries the wechat tier after the free tier fails and before the paid provider', async () => {
    const order: string[] = [];
    const free = recordingProvider('free', () => {
      order.push('free');
      return [];
    });
    const wechat = recordingProvider('wechat', () => {
      order.push('wechat');
      return [officialResult];
    });
    const paid = recordingProvider('paid', () => {
      order.push('paid');
      return [officialResult];
    });
    const checker = new SourceVerificationChecker({
      search: free,
      wechatSearch: wechat,
      primarySearch: paid,
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'green');
    assert.ok(order.indexOf('free') < order.indexOf('wechat'), '免费层先于搜狗微信');
    assert.equal(paid.calls.length, 0, '搜狗微信层确认后不应调用付费兜底');
    assert.equal(wechat.calls.length, 1, '免费额度层只发一条最优查询');
  });

  it('falls back to the paid provider only after the free and wechat tiers miss', async () => {
    const order: string[] = [];
    const free = recordingProvider('free', () => {
      order.push('free');
      return [irrelevantResult];
    });
    const wechat = recordingProvider('wechat', () => {
      order.push('wechat');
      return [irrelevantResult];
    });
    const paid = recordingProvider('paid', () => {
      order.push('paid');
      return [officialResult];
    });
    const checker = new SourceVerificationChecker({
      search: free,
      wechatSearch: wechat,
      primarySearch: paid,
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'green');
    assert.deepEqual(order, ['free', 'free', 'wechat', 'paid'], '级联顺序：免费 → 搜狗微信 → 付费');
    assert.equal(paid.calls.length, 1, '付费兜底只发一条最优查询');
  });

  it('keeps zhihu quota tier before wechat and paid tiers on zhihu pages', async () => {
    const order: string[] = [];
    const free = recordingProvider('free', () => {
      order.push('free');
      return [];
    });
    const zhihu = recordingProvider('zhihu', () => {
      order.push('zhihu');
      return [officialResult];
    });
    const wechat = recordingProvider('wechat', () => {
      order.push('wechat');
      return [officialResult];
    });
    const paid = recordingProvider('paid', () => {
      order.push('paid');
      return [officialResult];
    });
    const checker = new SourceVerificationChecker({
      search: free,
      zhihuSearch: zhihu,
      wechatSearch: wechat,
      primarySearch: paid,
      now: fixedNow,
    });
    const outcome = await checker.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageUrl: 'https://zhuanlan.zhihu.com/p/42',
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'green');
    assert.equal(order[0], 'free', '免费聚合层最先');
    assert.ok(order.includes('zhihu'), '知乎免费额度层应被调用');
    assert.ok(order.indexOf('zhihu') === order.length - 1, '知乎层确认后级联停止');
    assert.equal(wechat.calls.length, 0, '知乎层确认后不应再调用搜狗微信');
    assert.equal(paid.calls.length, 0, '不应消耗付费额度');
  });
});
