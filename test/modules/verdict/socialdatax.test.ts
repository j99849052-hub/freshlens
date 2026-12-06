import assert from 'node:assert/strict';
import { it } from 'node:test';
import { SocialDataXProvider } from '../../../src/modules/verdict/checkers/search/socialdatax.ts';

it('authenticates server-side, maps supplier fields and coalesces identical paid searches', async () => {
  let calls = 0;
  const client = new SocialDataXProvider('test-credential', (async (url, init) => {
    calls++;
    assert.equal(url, 'https://mcp.socialdatax.com/socialdatax/api/v1/wechat/mp/article/search');
    assert.equal((init!.headers as Record<string, string>).authorization, 'Bearer test-credential');
    assert.equal(JSON.parse(init!.body as string).keyword, '公园 开放时间');
    return Response.json({ items: [
      { title: '公园公告', summary: '开放时间9:00—18:00', article_url: 'https://mp.weixin.qq.com/s/test', publish_time: 1796515200 },
      { title: '无效链接', summary: '资料', article_url: 'https://evil.example/s/test' },
    ] });
  }) as typeof fetch);
  const [a, b] = await Promise.all([client.search('site:gov.cn 公园 开放时间'), client.search('site:gov.cn 公园 开放时间')]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.equal(a.length, 1);
  assert.equal(a[0]!.snippet, '开放时间9:00—18:00');
  assert.match(a[0]!.publishedAt!, /^2026-/);
});

it('does not retry paid failures or leak supplier response text and permits a later retry', async () => {
  for (const status of [401, 402, 429, 500, 200]) {
    let calls = 0;
    const client = new SocialDataXProvider('private-key', (async () => {
      calls++;
      return Response.json({ code: 1401, message: 'private-key' }, { status });
    }) as typeof fetch);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(client.search('公园'), error => !String(error).includes('private-key'));
      assert.equal(calls, attempt + 1);
    }
  }
});

it('reads article plain text and refuses non-WeChat detail requests', async () => {
  let calls = 0;
  const client = new SocialDataXProvider('test', (async (url, init) => {
    calls++;
    assert.match(String(url), /article\/detail$/);
    assert.equal(JSON.parse(init!.body as string).url, 'https://mp.weixin.qq.com/s/test');
    return Response.json({ content_text: '南门施工，请走北门。' });
  }) as typeof fetch);
  assert.equal(await client.articleText('http://127.0.0.1/secret'), undefined);
  assert.equal(calls, 0);
  assert.equal(await client.articleText('https://mp.weixin.qq.com/s/test'), '南门施工，请走北门。');
});

it('coalesces full-text requests for WeChat URL aliases without sending tracking parameters', async () => {
  let calls = 0;
  const client = new SocialDataXProvider('test', (async (_url, init) => {
    calls++;
    const url = new URL(JSON.parse(String(init!.body)).url);
    assert.equal(url.searchParams.get('__biz'), 'example');
    assert.equal(url.searchParams.get('mid'), '42');
    assert.equal(url.searchParams.has('scene'), false);
    assert.equal(url.searchParams.has('session'), false);
    return Response.json({ content_text: '展馆参观说明。' });
  }) as typeof fetch);
  const first = 'https://mp.weixin.qq.com/s?__biz=example&mid=42&idx=1&scene=9';
  const second = 'https://mp.weixin.qq.com/s?mid=42&__biz=example&session=example';
  assert.deepEqual(await Promise.all([client.articleText(first), client.articleText(second)]), ['展馆参观说明。', '展馆参观说明。']);
  assert.equal(calls, 1);
});
