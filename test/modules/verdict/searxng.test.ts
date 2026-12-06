import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { searxngProviderFromEnv, SearXNGSearchProvider } from '../../../src/modules/verdict/checkers/search/searxng.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('SearXNGSearchProvider', () => {
  const results = [
    {
      title: '京沪高铁试点预约购票公告',
      url: 'https://www.12306.cn/mgxx/detail/booking.html',
      content: '自7月20日起，京沪高铁试点预约购票。',
      publishedDate: '2026-06-30T00:00:00+08:00',
    },
  ];

  it('maps JSON results into SearchResult entries', async () => {
    const provider = new SearXNGSearchProvider({
      baseUrl: 'http://127.0.0.1:8888',
      fetchImpl: async (url: any) => {
        assert.match(String(url), /\/search\?format=json&language=zh-CN&q=/);
        assert.match(String(url), /%E9%A2%84%E7%BA%A6/);
        return jsonResponse({ results });
      },
    });
    const found = await provider.search('预约购票');
    assert.equal(found.length, 1);
    assert.equal(found[0]?.title, '京沪高铁试点预约购票公告');
    assert.equal(found[0]?.url, 'https://www.12306.cn/mgxx/detail/booking.html');
    assert.match(found[0]?.snippet ?? '', /7月20日/);
    assert.match(found[0]?.publishedAt ?? '', /^2026-06-30/);
  });

  it('dedupes pages that only differ by tracking params, anchors or m/www hosts', async () => {
    const provider = new SearXNGSearchProvider({
      baseUrl: 'http://127.0.0.1:8888',
      fetchImpl: async () =>
        jsonResponse({
          results: [
            { title: '同一篇文章的标题', url: 'https://example.com/a?utm_source=google', content: '内容一' },
            { title: '同一篇文章的标题', url: 'https://example.com/a?utm_source=bing', content: '内容二' },
            { title: '同一篇文章的标题', url: 'https://example.com/a#section', content: '内容三' },
            { title: '另一篇不同文章', url: 'https://example.com/b', content: '内容四' },
          ],
        }),
    });
    const found = await provider.search('去重');
    assert.equal(found.length, 2);
    assert.equal(found[1]?.url, 'https://example.com/b');
  });

  it('dedupes the same title re-hosted by different engines', async () => {
    const provider = new SearXNGSearchProvider({
      baseUrl: 'http://127.0.0.1:8888',
      fetchImpl: async () =>
        jsonResponse({
          results: [
            { title: '完全相同的长标题会出现在多个引擎里', url: 'https://engine-a.com/page', content: 'a' },
            { title: '完全相同的长标题会出现在多个引擎里', url: 'https://engine-b.com/page', content: 'b' },
          ],
        }),
    });
    const found = await provider.search('标题去重');
    assert.equal(found.length, 1);
  });

  it('respects the maxResults limit', async () => {
    const provider = new SearXNGSearchProvider({
      baseUrl: 'http://127.0.0.1:8888',
      maxResults: 2,
      fetchImpl: async () =>
        jsonResponse({
          results: [1, 2, 3].map(index => ({
            title: `结果 ${index}`,
            url: `https://example.com/r${index}`,
            content: '内容',
          })),
        }),
    });
    assert.equal((await provider.search('限额')).length, 2);
  });

  it('caches the same query within the TTL window', async () => {
    let calls = 0;
    let tick = 0;
    const provider = new SearXNGSearchProvider({
      baseUrl: 'http://127.0.0.1:8888',
      now: () => tick,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ results });
      },
    });
    await provider.search('预约购票');
    tick = 60_000;
    await provider.search('预约购票');
    assert.equal(calls, 1);
    tick = 11 * 60_000;
    await provider.search('预约购票');
    assert.equal(calls, 2);
  });

  it('throws with a clear message when the instance blocks JSON output (403)', async () => {
    const provider = new SearXNGSearchProvider({
      baseUrl: 'http://127.0.0.1:8888',
      fetchImpl: async () => jsonResponse({ error: 'Forbidden' }, 403),
    });
    await assert.rejects(() => provider.search('x'), /SearXNG HTTP 403.*JSON API/);
  });

  it('returns empty list when the instance has no results', async () => {
    const provider = new SearXNGSearchProvider({
      baseUrl: 'http://127.0.0.1:8888',
      fetchImpl: async () => jsonResponse({ results: [] }),
    });
    assert.deepEqual(await provider.search('冷门词'), []);
  });
});

describe('searxngProviderFromEnv', () => {
  it('is disabled when SEARXNG_BASE_URL is not configured', () => {
    assert.equal(searxngProviderFromEnv({}), undefined);
    assert.equal(searxngProviderFromEnv({ SEARXNG_BASE_URL: '  ' }), undefined);
  });

  it('is disabled without an error when the URL is invalid', () => {
    assert.equal(searxngProviderFromEnv({ SEARXNG_BASE_URL: 'not a url' }), undefined);
  });

  it('creates the provider from a valid base URL', () => {
    const provider = searxngProviderFromEnv({ SEARXNG_BASE_URL: 'http://127.0.0.1:8888/' });
    assert.ok(provider instanceof SearXNGSearchProvider);
  });
});
