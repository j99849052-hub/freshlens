import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOfficialQuery,
  directedOfficialQueries,
  SourceVerificationChecker,
} from '../../../src/modules/verdict/checkers/index.ts';
import type { SearchProvider, SearchResult } from '../../../src/modules/verdict/checkers/index.ts';
import { createClaim } from '../../../src/core/domain.ts';
import type { Claim } from '../../../src/core/types.ts';

const fixedNow = () => new Date('2026-12-01T00:00:00.000Z');
const deps = { id: (() => {
  let seq = 0;
  return () => String(++seq);
})(), clock: fixedNow };

function makeClaim(text: string, entityType: 'date' | 'schedule' = 'date'): Claim {
  return createClaim(
    {
      pageId: 'page_directed',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text,
      entityType,
      assertion: text,
    },
    deps,
  );
}

describe('directedOfficialQueries（定向官方源白名单直查）', () => {
  it('directs railway claims to 12306.cn and gov.cn', () => {
    const claim = makeClaim('7月20日起，京沪高铁试点预约购票。');
    const queries = directedOfficialQueries(claim, { pageTitle: '火车票购票新变化' });
    assert.ok(queries.some(q => q.startsWith('site:12306.cn')), queries.join(' ｜ '));
    assert.ok(queries.some(q => q.startsWith('site:gov.cn') && q.includes('铁路')), queries.join(' ｜ '));
  });

  it('directs metro lines to the city metro operator domain', () => {
    const claim = makeClaim('深圳11号线开通于2016年。');
    const queries = directedOfficialQueries(claim, { pageTitle: '深圳出行指南' });
    assert.ok(
      queries.some(q => q.startsWith('site:szmc.net') && q.includes('11号线')),
      queries.join(' ｜ '),
    );
  });

  it('directs museum venues to gov.cn announcements', () => {
    const claim = makeClaim('上海博物馆开放时间为9:00-17:00。', 'schedule');
    const queries = directedOfficialQueries(claim, { pageTitle: '2026 上海看展指南' });
    assert.ok(
      queries.some(q => q.startsWith('site:gov.cn') && q.includes('上海博物馆') && q.includes('开放')),
      queries.join(' ｜ '),
    );
  });

  it('returns nothing for claims without a known official channel', () => {
    const claim = makeClaim('这款产品已经停产。');
    assert.deepEqual(directedOfficialQueries(claim, { pageTitle: '产品公告' }), []);
  });

  it('free tier fires the directed query and finds the official announcement', async () => {
    const queries: string[] = [];
    const official: SearchResult = {
      title: '关于京沪高铁试点火车票预约购票服务的公告',
      url: 'https://www.12306.cn/mgxx/detail/booking-2026.html',
      snippet: '自7月20日起，铁路部门在京沪高铁试点火车票预约购票服务。',
      publishedAt: '2026-06-30',
    };
    const search: SearchProvider = {
      async search(query) {
        queries.push(query);
        return query.startsWith('site:12306.cn') ? [official] : [];
      },
    };
    const checker = new SourceVerificationChecker({ now: fixedNow, search });
    const outcome = await checker.check(makeClaim('7月20日起，京沪高铁试点预约购票。'), {
      pageTitle: '火车票购票新变化',
      pageUrl: 'https://zhuanlan.zhihu.com/p/1',
    });
    assert.ok(queries.some(q => q.startsWith('site:12306.cn')), queries.join(' ｜ '));
    assert.equal(outcome.evidences?.[0]?.sourceUrl, official.url);
    assert.match(outcome.evidences?.[0]?.snapshot ?? '', /7月20日/);
  });
});
