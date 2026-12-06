import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CachingSearchProvider,
  classifySearchError,
} from '../../../src/modules/verdict/checkers/index.ts';
import type { SearchProvider, SearchResult } from '../../../src/modules/verdict/checkers/index.ts';

function countingProvider(results: SearchResult[]): SearchProvider & { calls: number } {
  const provider: SearchProvider & { calls: number } = {
    calls: 0,
    async search() {
      provider.calls += 1;
      return results;
    },
  };
  return provider;
}

describe('classifySearchError', () => {
  it('distinguishes quota, rate limit, auth, network and unknown errors', () => {
    assert.equal(classifySearchError(new Error('QUOTA: 额度已用完')), 'quota');
    assert.equal(classifySearchError(new Error('RATE_LIMIT: 请求过于频繁')), 'rate-limit');
    assert.equal(classifySearchError(new Error('HTTP 401 凭证失效')), 'auth');
    assert.equal(classifySearchError(new Error('fetch failed: ECONNRESET')), 'network');
    assert.equal(classifySearchError(new Error('unexpected body')), 'unknown');
  });
});

describe('CachingSearchProvider', () => {
  it('shares one overlapping request and releases it when the search fails', async () => {
    let calls = 0;
    const provider = new CachingSearchProvider({
      async search() {
        calls += 1;
        if (calls === 1) throw new Error('source offline');
        return [];
      },
    });
    const result = await Promise.allSettled([provider.search('same query'), provider.search('same query')]);
    assert.deepEqual(result.map(entry => entry.status), ['rejected', 'rejected']);
    assert.equal(calls, 1);
    assert.deepEqual(await provider.search('same query'), []);
    assert.equal(calls, 2);
  });

  it('reuses results for the same query within the TTL', async () => {
    let clock = 1_000;
    const inner = countingProvider([
      { title: '深圳湾公园开放时间', url: 'https://example.com/park', snippet: '6:00-23:00' },
    ]);
    const provider = new CachingSearchProvider(inner, { ttlMs: 10_000, now: () => clock });

    const first = await provider.search('深圳湾公园');
    const second = await provider.search('深圳湾公园');
    assert.equal(inner.calls, 1);
    assert.deepEqual(second, first);

    clock += 10_001;
    await provider.search('深圳湾公园');
    assert.equal(inner.calls, 2);
  });

  it('evicts the oldest query when the cache is full', async () => {
    const inner = countingProvider([]);
    const provider = new CachingSearchProvider(inner, { maxEntries: 2, now: () => 1_000 });
    await provider.search('a');
    await provider.search('b');
    await provider.search('c');
    await provider.search('a');
    assert.equal(inner.calls, 4);
  });
});
