import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ZhihuGlobalSearchProvider } from '../../../src/modules/verdict/checkers/index.ts';

function fakeFetch(status: number, payload: unknown): typeof fetch {
  return (async (url: string | URL) => ({
    ...(String(url).includes('/api/v1/quota') ? {
      ok: true,
      status: 200,
      json: async () => ({ Code: 0, Data: [{ APIID: 'global_search', RemainingQuota: 2 }] }),
    } : {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    }),
  })) as unknown as typeof fetch;
}

describe('ZhihuGlobalSearchProvider', () => {
  it('maps global search items into results', async () => {
    const provider = new ZhihuGlobalSearchProvider(
      'secret',
      fakeFetch(200, {
        Code: 0,
        Data: {
          Items: [
            {
              Title: '<em>四六级</em>报名流程',
              Url: 'https://zhuanlan.zhihu.com/p/1',
              ContentText: '报名入口与时间说明',
              AuthorName: '考试君',
            },
            { Title: '无链接条目', Url: 'javascript:alert(1)' },
          ],
        },
      }),
    );

    const results = await provider.search('四六级 报名时间');
    assert.equal(results.length, 1);
    assert.equal(results[0]?.title, '四六级报名流程（作者：考试君）');
    assert.equal(results[0]?.url, 'https://zhuanlan.zhihu.com/p/1');
    assert.equal(results[0]?.snippet, '报名入口与时间说明');
  });

  it('distinguishes request frequency from quota exhaustion', async () => {
    const provider = new ZhihuGlobalSearchProvider(
      'secret',
      fakeFetch(200, { Code: 30001, Data: {} }),
    );
    await assert.rejects(() => provider.search('x'), /RATE_LIMIT/);
    const exhausted = new ZhihuGlobalSearchProvider('secret', fakeFetch(200, { Code: 30002 }));
    await assert.rejects(() => exhausted.search('x'), /QUOTA/);
  });

  it('throws on http errors', async () => {
    const provider = new ZhihuGlobalSearchProvider('secret', fakeFetch(500, {}));
    await assert.rejects(() => provider.search('x'), /知乎全网搜索暂时不可用/);
  });

  it('holds queued searches after a rate-limit response and resumes after Retry-After', async () => {
    let clock = 10_000;
    let searches = 0;
    const fetchImpl: typeof fetch = async input => {
      if (new URL(String(input)).pathname.endsWith('/quota')) {
        return Response.json({ Code: 0, Data: [{ APIID: 'global_search', RemainingQuota: 5 }] });
      }
      searches += 1;
      return searches === 1
        ? Response.json({ Code: 30001 }, { headers: { 'Retry-After': '50' } })
        : Response.json({ Code: 0, Data: { Items: [] } });
    };
    const provider = new ZhihuGlobalSearchProvider('secret', fetchImpl, { now: () => clock });
    const first = provider.search('first');
    const queued = provider.search('queued');
    await Promise.all([
      assert.rejects(first, /RATE_LIMIT/),
      assert.rejects(queued, /RATE_LIMIT/),
    ]);
    clock += 49_000;
    await assert.rejects(provider.search('early'), /RATE_LIMIT/);
    assert.equal(searches, 1);
    clock += 1_000;
    assert.deepEqual(await provider.search('retry'), []);
    assert.equal(searches, 2);
  });

  it('checks the official quota before search and stops with only the reserved call left', async () => {
    for (const remaining of [1, 0, undefined, '2']) {
      const calls: string[] = [];
      const fetchImpl: typeof fetch = async input => {
        const url = new URL(String(input));
        calls.push(url.pathname);
        return Response.json({ Code: 0, Data: [{ APIID: 'global_search', RemainingQuota: remaining }] });
      };
      const provider = new ZhihuGlobalSearchProvider('secret', fetchImpl);
      await assert.rejects(() => provider.search('rail'), /QUOTA/);
      assert.deepEqual(calls, ['/api/v1/quota']);
    }
  });

  it('serializes simultaneous requests and reuses the quota reading', async () => {
    const paths: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let searches = 0;
    const fetchImpl: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      paths.push(pathname);
      if (pathname.endsWith('/quota')) {
        return Response.json({ Code: 0, Data: [{ APIID: 'global_search', RemainingQuota: 3 }] });
      }
      searches += 1;
      if (searches === 1) await gate;
      return Response.json({ Code: 0, Data: { Items: [] } });
    };
    const provider = new ZhihuGlobalSearchProvider('secret', fetchImpl);
    const first = provider.search('first');
    const second = provider.search('second');
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, []);
    assert.deepEqual(b, []);
    assert.equal(searches, 2);
    assert.deepEqual(paths, [
      '/api/v1/quota',
      '/api/v1/content/global_search',
      '/api/v1/content/global_search',
    ]);
  });

  it('reuses the quota reading within the cache window', async () => {
    let clock = 1_000;
    let quotaCalls = 0;
    const fetchImpl: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith('/quota')) {
        quotaCalls += 1;
        return Response.json({ Code: 0, Data: [{ APIID: 'global_search', RemainingQuota: 5 }] });
      }
      return Response.json({ Code: 0, Data: { Items: [] } });
    };
    const provider = new ZhihuGlobalSearchProvider('secret', fetchImpl, {
      now: () => clock,
      quotaCacheMs: 60_000,
    });
    await provider.search('a');
    await provider.search('b');
    assert.equal(quotaCalls, 1);
    clock += 61_000;
    await provider.search('c');
    assert.equal(quotaCalls, 2);
  });
});
