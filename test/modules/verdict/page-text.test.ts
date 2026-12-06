import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { requestPage } from '../../../src/modules/verdict/checkers/search/public-page-request.ts';
import {
  createPageTextFetcher as createFetcher,
  fetchPageText as readPage,
  htmlToText,
  pageTextFetcherFromEnv,
  type PageTextCacheOptions,
  type PageTextFetcherOptions,
} from '../../../src/modules/verdict/checkers/search/page-text.ts';

const resolvePublic = async () => [{ address: '93.184.216.34', family: 4 }];
const fetchPageText = (url: string, options: PageTextFetcherOptions) =>
  readPage(url, { resolveAddresses: resolvePublic, ...options });
const createPageTextFetcher = (options: PageTextCacheOptions) =>
  createFetcher({ resolveAddresses: resolvePublic, ...options });

function htmlResponse(html: string, contentType = 'text/html; charset=utf-8'): Response {
  return new Response(html, { status: 200, headers: { 'content-type': contentType } });
}

describe('htmlToText', () => {
  it('strips script/style content and keeps readable text', () => {
    const html = `
      <html><head><style>.a{color:red}</style><script>var x = 1;</script></head>
      <body><h1>公告</h1><p>自7月20日起试点预约购票。</p>
      <script>console.log('noise')</script></body></html>`;
    const text = htmlToText(html);
    assert.match(text, /公告/);
    assert.match(text, /7月20日/);
    assert.doesNotMatch(text, /color:red|var x|console\.log/);
  });

  it('decodes common entities and keeps line breaks', () => {
    const text = htmlToText('<p>A &amp; B</p><p>C &lt;tag&gt; &#20013;&#25991;</p>');
    assert.match(text, /A & B/);
    assert.match(text, /C <tag>/);
    assert.match(text, /中文/);
    assert.match(text.replace(/\n/g, '|'), /A & B\|\s*C/);
  });

  it('collapses blank lines and trims', () => {
    const text = htmlToText('<div>  </div><p>正文</p><div>\n\n\n</div>');
    assert.equal(text, '正文');
  });

  it('drops the contents of a script cut off by the read limit', () => {
    assert.equal(htmlToText('<p>公告正文</p><script>var notice = "示例脚本'), '公告正文');
  });
});

it('retains the start of an oversized HTML response within the byte limit', async () => {
  const beginning = '<p>官方公告正文</p>';
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(beginning + ' '.repeat(800_000) + '界限之后的内容');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await requestPage(new URL(`http://127.0.0.1:${port}/`),
      { address: '127.0.0.1', family: 4 }, {}, AbortSignal.timeout(3000));
    const text = await response.text();
    assert.ok(text.startsWith(beginning));
    assert.equal(Buffer.byteLength(text), 768 * 1024);
    assert.doesNotMatch(text, /界限之后的内容/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe('fetchPageText', () => {
  it('rejects a DNS answer containing a non-public address before connecting or using Jina', async () => {
    const results = await fetchPageText('https://example.com/announcement', {
      resolveAddresses: async () => [...await resolvePublic(), { address: '192.168.1.10', family: 4 }],
      jinaApiKey: 'test-key',
      fetchImpl: async () => assert.fail('Requests must be blocked before connecting'),
    });
    assert.equal(results, undefined);
  });

  it('fetches a public URL that carries an explicit port', async () => {
    const requests: string[] = [];
    const text = await fetchPageText('https://example.com:8443/announcement', {
      fetchImpl: async input => {
        requests.push(String(input));
        return htmlResponse('<p>带端口站点的公告正文。</p>');
      },
    });
    assert.deepEqual(requests, ['https://example.com:8443/announcement']);
    assert.equal(text, '带端口站点的公告正文。');
  });

  it('still rejects URLs with userinfo credentials', async () => {
    const text = await fetchPageText('https://user:pass@example.com/a', {
      jinaApiKey: 'test-key',
      fetchImpl: async () => assert.fail('Requests must be blocked before connecting'),
    });
    assert.equal(text, undefined);
  });

  it('follows a public redirect with manual validation for each destination', async () => {    const resolved: string[] = [];
    const calls: string[] = [];
    const text = await fetchPageText('https://example.com/start', {
      resolveAddresses: async host => { resolved.push(host); return resolvePublic(); },
      fetchImpl: async (input, options) => {
        assert.equal(options?.redirect, 'manual');
        const url = String(input);
        calls.push(url);
        return url.endsWith('/start')
          ? Response.redirect('https://example.org/notice', 302)
          : htmlResponse('<p>公告正文</p>');
      },
    });
    assert.deepEqual(resolved, ['example.com', 'example.org']);
    assert.deepEqual(calls, ['https://example.com/start', 'https://example.org/notice']);
    assert.equal(text, '公告正文');
  });

  it('drops the fragment carried by a redirect target', async () => {
    const calls: string[] = [];
    const text = await fetchPageText('https://example.com/start', {
      fetchImpl: async input => {
        const url = String(input);
        calls.push(url);
        return url.endsWith('/start')
          ? Response.redirect('https://example.org/notice#sec', 302)
          : htmlResponse('<p>公告正文</p>');
      },
    });
    assert.deepEqual(calls, ['https://example.com/start', 'https://example.org/notice']);
    assert.equal(text, '公告正文');
  });

  it('ends the read when a redirected hostname does not resolve publicly', async () => {
    const requests: string[] = [];
    const text = await fetchPageText('https://example.com/start', {
      resolveAddresses: async host => host === 'example.com'
        ? resolvePublic()
        : [{ address: 'fc00::1', family: 6 }],
      jinaApiKey: 'test-key',
      fetchImpl: async input => {
        requests.push(String(input));
        return Response.redirect('https://example.org/notice', 302);
      },
    });
    assert.equal(text, undefined);
    assert.deepEqual(requests, ['https://example.com/start']);
  });
  it('returns extracted text for an HTML page', async () => {
    const text = await fetchPageText('https://example.gov.cn/a', {
      fetchImpl: async () => htmlResponse('<body><p>第60天至第17天填报预约需求。</p></body>'),
    });
    assert.match(text ?? '', /第60天至第17天/);
  });

  it('returns undefined for non-HTML content types', async () => {
    const text = await fetchPageText('https://example.com/a.png', {
      fetchImpl: async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    });
    assert.equal(text, undefined);
  });

  it('returns undefined when the request fails', async () => {
    const text = await fetchPageText('https://unreachable.example.com/a', {
      fetchImpl: async () => new Response('oops', { status: 502 }),
    });
    assert.equal(text, undefined);
  });

  it('returns undefined when fetch throws', async () => {
    const text = await fetchPageText('https://unreachable.example.com/a', {
      fetchImpl: async () => { throw new Error('fetch failed'); },
    });
    assert.equal(text, undefined);
  });

  it('falls back to Jina Reader when the direct fetch fails', async () => {
    const calls: string[] = [];
    const text = await fetchPageText('https://anti-bot.example.com/a', {
      jinaApiKey: 'test-key',
      fetchImpl: async (url: any) => {
        calls.push(String(url));
        if (String(url).startsWith('https://r.jina.ai/')) {
          return new Response('正文：7月20日起试点。', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
        return new Response('Forbidden', { status: 403 });
      },
    });
    assert.equal(calls.length, 2);
    assert.match(text ?? '', /7月20日/);
  });

  it('respects the maxChars limit', async () => {
    const long = '长'.repeat(5000);
    const text = await fetchPageText('https://example.com/long', {
      maxChars: 100,
      fetchImpl: async () => htmlResponse(`<p>${long}</p>`),
    });
    assert.equal(text?.length, 100);
  });
});

describe('createPageTextFetcher', () => {
  it('caches the same URL within the TTL window', async () => {
    let calls = 0;
    let tick = 0;
    const fetcher = createPageTextFetcher({
      now: () => tick,
      fetchImpl: async () => {
        calls += 1;
        return htmlResponse('<p>正文</p>');
      },
    });
    await fetcher('https://example.com/a');
    tick = 10 * 60_000;
    await fetcher('https://example.com/a');
    assert.equal(calls, 1);
    tick = 31 * 60_000;
    await fetcher('https://example.com/a');
    assert.equal(calls, 2);
  });

  it('does not cache failures beyond a retry', async () => {
    let tick = 0;
    let fail = true;
    const fetcher = createPageTextFetcher({
      now: () => tick,
      fetchImpl: async () => {
        if (fail) return new Response('boom', { status: 500 });
        return htmlResponse('<p>正文</p>');
      },
    });
    assert.equal(await fetcher('https://example.com/a'), undefined);
    fail = false;
    tick = 60_000;
    assert.match((await fetcher('https://example.com/a')) ?? '', /正文/);
  });
});

describe('pageTextFetcherFromEnv', () => {
  it('creates a fetcher regardless of Jina configuration', () => {
    assert.ok(typeof pageTextFetcherFromEnv({}) === 'function');
    assert.ok(typeof pageTextFetcherFromEnv({ JINA_API_KEY: 'k' }) === 'function');
  });
});
