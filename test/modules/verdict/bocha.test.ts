import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BochaSearchProvider,
  FallbackSearchProvider,
} from '../../../src/modules/verdict/checkers/index.ts';

const PAYLOAD = {
  code: 200,
  data: {
    webPages: {
      value: [
        {
          name: '<em>深圳湾公园</em>开放时间',
          url: 'https://www.sz.gov.cn/szzt2010/gysz/csgy/content/post_1.html',
          snippet: '城市公园 开放时间:6:00-23:00 详细地址:深圳市西南部深圳湾沿岸',
          datePublished: '2023-09-12T01:24:36+08:00',
        },
        {
          name: '深圳湾公园开放时间',
          url: 'https://www.sz.gov.cn/szzt2010/gysz/csgy/content/mpost_1.html',
          snippet: '城市公园 开放时间:6:00-23:00 详细地址:深圳市西南部深圳湾沿岸',
          datePublished: '2023-09-12T01:24:36+08:00',
        },
        {
          name: '2025深圳湾公园开放时间- 深圳本地宝',
          url: 'https://m.bendibao.com/show895767.html',
          snippet: '深圳湾公园开放时间及交通指引',
          datePublished: '2025-06-23T23:13:00+08:00',
        },
      ],
    },
  },
};

function fakeFetch(payload: unknown) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => payload };
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('BochaSearchProvider', () => {
  it('calls the web-search endpoint and maps results', async () => {
    const { impl, calls } = fakeFetch(PAYLOAD);
    const provider = new BochaSearchProvider({ apiKey: 'test-key', fetchImpl: impl });
    const results = await provider.search('深圳湾公园 开放时间');

    assert.equal(calls.length, 1);
    assert.match(calls[0]?.url ?? '', /api\.bochaai\.com\/v1\/web-search/);
    assert.equal(calls[0]?.init?.method, 'POST');

    const headers = calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer test-key');
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    assert.equal(body.query, '深圳湾公园 开放时间');
    assert.equal(body.summary, true);

    assert.equal(results.length, 2, 'www/m 重复页面应去重');
    assert.equal(results[0]?.url, 'https://www.sz.gov.cn/szzt2010/gysz/csgy/content/post_1.html');
    assert.match(results[0]?.title ?? '', /深圳湾公园开放时间/);
    assert.match(results[0]?.snippet ?? '', /6:00-23:00/);
    assert.equal(results[0]?.publishedAt, '2023-09-12T01:24:36+08:00');
  });

  it('throws on http errors', async () => {
    const impl = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    const provider = new BochaSearchProvider({
      apiKey: 'test-key',
      fetchImpl: impl,
      minIntervalMs: 0,
      retryDelayMs: 0,
    });
    await assert.rejects(() => provider.search('x'), /Bocha HTTP 503/);
  });

  it('retries once after a 429 rate limit', async () => {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => PAYLOAD };
    }) as unknown as typeof fetch;
    const provider = new BochaSearchProvider({
      apiKey: 'test-key',
      fetchImpl: impl,
      minIntervalMs: 0,
      retryDelayMs: 0,
    });
    const results = await provider.search('深圳湾公园 开放时间');
    assert.equal(calls, 2);
    assert.ok(results.length > 0);
  });

  it('throws when the API returns a non-zero code', async () => {
    const { impl } = fakeFetch({ code: 403, msg: 'invalid api key' });
    const provider = new BochaSearchProvider({ apiKey: 'test-key', fetchImpl: impl });
    await assert.rejects(() => provider.search('x'), /Bocha 403: invalid api key/);
  });

  it('caches identical queries', async () => {
    const { impl, calls } = fakeFetch(PAYLOAD);
    const provider = new BochaSearchProvider({ apiKey: 'test-key', fetchImpl: impl });
    await provider.search('深圳湾公园 开放时间');
    await provider.search('深圳湾公园 开放时间');
    assert.equal(calls.length, 1);
  });
});

describe('FallbackSearchProvider', () => {
  it('falls back when the first provider throws', async () => {
    const provider = new FallbackSearchProvider([
      { async search() { throw new Error('quota'); } },
      { async search() { return [{ title: '备用', url: 'https://b.example.com', snippet: 'ok' }]; } },
    ]);
    const results = await provider.search('x');
    assert.equal(results[0]?.url, 'https://b.example.com');
  });

  it('falls back when the first provider returns empty', async () => {
    const provider = new FallbackSearchProvider([
      { async search() { return []; } },
      { async search() { return [{ title: '备用', url: 'https://b.example.com', snippet: 'ok' }]; } },
    ]);
    assert.equal((await provider.search('x')).length, 1);
  });

  it('throws the last error when all providers fail', async () => {
    const provider = new FallbackSearchProvider([
      { async search() { throw new Error('first'); } },
      { async search() { throw new Error('second'); } },
    ]);
    await assert.rejects(() => provider.search('x'), /second/);
  });

  it('returns empty when all providers return empty', async () => {
    const provider = new FallbackSearchProvider([
      { async search() { return []; } },
      { async search() { return []; } },
    ]);
    assert.deepEqual(await provider.search('x'), []);
  });
});
