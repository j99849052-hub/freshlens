import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildOfficialQuery } from '../../../src/modules/verdict/checkers/index.ts';
import { freeQueryVariants } from '../../../src/modules/verdict/checkers/search/query-variants.ts';
import { SourceVerificationChecker } from '../../../src/modules/verdict/checkers/index.ts';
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
      pageId: 'page_variants',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text,
      entityType,
      assertion: text,
    },
    deps,
  );
}

describe('freeQueryVariants', () => {
  it('swaps synonyms and completes the year for the free tier', () => {
    const built = buildOfficialQuery(makeClaim('深圳湾公园开放时间为6:00-23:00。', 'schedule'), {
      pageTitle: '2026 深圳免费漫游清单',
    });
    const variants = freeQueryVariants(built, 2026);
    assert.ok(variants.length >= 2);
    assert.ok(variants.some(v => v.includes('营业时间')), `应有营业时间变体：${variants.join(' ｜ ')}`);
    assert.ok(variants.every(v => v.includes('深圳湾公园')), '变体必须保留主对象');
  });

  it('never returns the original queries and caps at 3 variants', () => {
    const built = buildOfficialQuery(makeClaim('万荟汇开放时间为10:00-22:00。', 'schedule'), {
      pageTitle: '深圳商场营业时间汇总',
    });
    const originals = new Set([built.query, built.webQuery, built.fallbackQuery ?? '']);
    const variants = freeQueryVariants(built, 2026);
    assert.ok(variants.length <= 3);
    assert.ok(variants.every(v => !originals.has(v)));
  });

  it('adds the current year when the base query has none', () => {
    const built = {
      query: 'site:gov.cn 万荟汇 开放时间',
      webQuery: '万荟汇 开放时间 门票 交通',
      fallbackQuery: '万荟汇 开放时间',
    };
    const variants = freeQueryVariants(built, 2026);
    assert.ok(variants.some(v => /2026$/.test(v)), `应有补年份变体：${variants.join(' ｜ ')}`);
  });
});

describe('query expansion integration', () => {
  it('free tier retries with a synonym variant after the standard queries miss', async () => {
    const queries: string[] = [];
    const matching: SearchResult = {
      title: '万荟汇营业时间公告',
      url: 'https://www.sz.gov.cn/cn/gzw/mwanhui.html',
      snippet: '万荟汇营业时间：周一至周日 10:00-22:00。',
    };
    const search: SearchProvider = {
      async search(query) {
        queries.push(query);
        return query.includes('营业时间') ? [matching] : [];
      },
    };
    const checker = new SourceVerificationChecker({ now: fixedNow, search });
    const outcome = await checker.check(makeClaim('万荟汇开放时间为10:00-22:00。', 'schedule'), {
      pageTitle: '深圳商场营业时间汇总',
    });
    assert.ok(queries.some(q => q.includes('营业时间')), `应发出同义变体查询：${queries.join(' ｜ ')}`);
    assert.equal(outcome.evidences?.[0]?.sourceUrl, matching.url);
  });

  it('paid primary search keeps a single best query even when it finds nothing', async () => {
    const primaryQueries: string[] = [];
    const primary: SearchProvider = {
      async search(query) {
        primaryQueries.push(query);
        return [];
      },
    };
    const freeQueries: string[] = [];
    const free: SearchProvider = {
      async search(query) {
        freeQueries.push(query);
        return [];
      },
    };
    const checker = new SourceVerificationChecker({
      now: fixedNow,
      primarySearch: primary,
      search: free,
    });
    await checker.check(makeClaim('深圳湾公园开放时间为6:00-23:00。', 'schedule'), {
      pageTitle: '2026 深圳免费漫游清单',
    });
    assert.equal(primaryQueries.length, 1, '付费主源应只发一条最优查询');
    assert.ok(freeQueries.length > primaryQueries.length, '免费源应发出更多同义变体查询');
  });
});
