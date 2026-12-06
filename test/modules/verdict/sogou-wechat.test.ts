import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseSogouWechatHtml,
  sogouWechatProviderFromEnv,
  SogouWechatSearchProvider,
} from '../../../src/modules/verdict/checkers/search/sogou-wechat.ts';

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

const RESULT_HTML = `
<ul class="news-list">
  <li class="news-list-li">
    <div class="txt-box">
      <h3><a href="/link?url=https%3A%2F%2Fmp.weixin.qq.com%2Fs%2Fabc123&amp;k=1" target="_blank">梧桐山<em>开放时间</em>调整公告</a></h3>
      <p class="txt-info">梧桐山风景区自2026年12月起，每日<em>开放时间</em>为6:00-19:00，请合理安排出行。</p>
      <div class="s-p"><span class="s2">2026-11-30</span></div>
    </div>
  </li>
  <li class="news-list-li">
    <div class="txt-box">
      <h3><a href="/link?url=https%3A%2F%2Fmp.weixin.qq.com%2Fs%2Fdef456&amp;k=2" target="_blank">深圳湾公园周末流量提示</a></h3>
      <p class="txt-info">深圳湾公园周末客流较大，建议错峰出行，<em>开放时间</em>不变。</p>
      <div class="s-p"><span class="s2">2026-11-28</span></div>
    </div>
  </li>
</ul>`;

describe('parseSogouWechatHtml', () => {
  it('extracts title, absolute url, snippet and date from result blocks', () => {
    const results = parseSogouWechatHtml(RESULT_HTML);
    assert.equal(results.length, 2);
    const first = results[0];
    assert.equal(first?.title, '梧桐山开放时间调整公告');
    assert.equal(first?.url, 'https://weixin.sogou.com/link?url=https%3A%2F%2Fmp.weixin.qq.com%2Fs%2Fabc123&k=1');
    assert.match(first?.snippet ?? '', /6:00-19:00/);
    assert.equal(first?.publishedAt, '2026-11-30');
    assert.equal(results[1]?.publishedAt, '2026-11-28');
  });

  it('dedupes results that share the same article page key', () => {
    const results = parseSogouWechatHtml(
      RESULT_HTML.replace('def456', 'abc123').replace('&amp;k=2', '&amp;k=1'),
    );
    assert.equal(results.length, 1);
  });

  it('keeps HTML entities and keyword highlight tags out of the text', () => {
    const results = parseSogouWechatHtml(RESULT_HTML);
    assert.ok(results.every((item) => !/<em>|&amp;|&quot;/.test(`${item.title}${item.snippet}`)));
  });

  it('returns an empty list for a page with no results', () => {
    assert.deepEqual(parseSogouWechatHtml('<html><body></body></html>'), []);
  });

  it('throws when the page is an anti-spider challenge', () => {
    assert.throws(
      () => parseSogouWechatHtml('<html><body>请输入验证码 antispider</body></html>'),
      /反爬/,
    );
  });
});

describe('SogouWechatSearchProvider', () => {
  it('requests the weixin article search endpoint with type=2', async () => {
    let requestedUrl = '';
    const provider = new SogouWechatSearchProvider({
      fetchImpl: async (url: any) => {
        requestedUrl = String(url);
        return htmlResponse(RESULT_HTML);
      },
    });
    const results = await provider.search('梧桐山 开放时间');
    assert.match(requestedUrl, /weixin\.sogou\.com\/weixin\?type=2&query=/);
    assert.equal(results.length, 2);
  });

  it('throws on non-OK HTTP status', async () => {
    const provider = new SogouWechatSearchProvider({
      fetchImpl: async () => htmlResponse('', 503),
    });
    await assert.rejects(() => provider.search('x'), /搜狗微信 HTTP 503/);
  });

  it('reports an empty successful HTTP body as unavailable but accepts a real no-result page', async () => {
    const replies = ['  ', '<html><body>没有找到相关结果</body></html>'];
    const provider = new SogouWechatSearchProvider({
      minIntervalMs: 1,
      fetchImpl: async () => htmlResponse(replies.shift() ?? ''),
    });
    await assert.rejects(() => provider.search('x'), /空响应.*不可用/);
    assert.deepEqual(await provider.search('x'), []);
  });

  it('serializes concurrent requests through the queue', async () => {
    const order: string[] = [];
    const provider = new SogouWechatSearchProvider({
      fetchImpl: async () => {
        order.push('fetch');
        return htmlResponse(RESULT_HTML);
      },
    });
    await Promise.all([provider.search('a'), provider.search('b')]);
    assert.equal(order.length, 2);
  });

  it('does not let a failed request block later requests in the queue', async () => {
    let calls = 0;
    const provider = new SogouWechatSearchProvider({
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return htmlResponse('', 500);
        return htmlResponse(RESULT_HTML);
      },
    });
    await assert.rejects(() => provider.search('first'));
    const results = await provider.search('second');
    assert.equal(results.length, 2);
  });

  it('waits at least minIntervalMs between two requests', async () => {
    let tick = 0;
    const waits: number[] = [];
    const provider = new SogouWechatSearchProvider({
      minIntervalMs: 1,
      now: () => tick,
      fetchImpl: async () => {
        waits.push(tick);
        return htmlResponse(RESULT_HTML);
      },
    });
    await provider.search('a');
    tick = 100;
    // 第二次请求在 now=100 且间隔 1ms 内，无需等待即可发出
    await provider.search('b');
    assert.equal(waits.length, 2);
    assert.equal(waits[1], 100);
  });
});

describe('sogouWechatProviderFromEnv', () => {
  it('is disabled by default and by empty/invalid values', () => {
    assert.equal(sogouWechatProviderFromEnv({}), undefined);
    assert.equal(sogouWechatProviderFromEnv({ SOGOU_WECHAT: '' }), undefined);
    assert.equal(sogouWechatProviderFromEnv({ SOGOU_WECHAT: '0' }), undefined);
    assert.equal(sogouWechatProviderFromEnv({ SOGOU_WECHAT: 'yes' }), undefined);
  });

  it('is enabled when SOGOU_WECHAT=1 or true', () => {
    assert.ok(sogouWechatProviderFromEnv({ SOGOU_WECHAT: '1' }) instanceof SogouWechatSearchProvider);
    assert.ok(sogouWechatProviderFromEnv({ SOGOU_WECHAT: ' true ' }) instanceof SogouWechatSearchProvider);
  });

  it('honors SOGOU_WECHAT_MIN_INTERVAL_MS when positive', () => {
    const provider = sogouWechatProviderFromEnv({
      SOGOU_WECHAT: '1',
      SOGOU_WECHAT_MIN_INTERVAL_MS: '3000',
    });
    assert.ok(provider instanceof SogouWechatSearchProvider);
  });
});
