import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSogouWeb, SogouWebSearchProvider } from '../../../src/modules/verdict/checkers/search/sogou-web.ts';

test('returns published result links and ignores unrendered templates and search links', async () => {
  const html = '<script><a id="sogou_vr_42_title_1" href="https://example.com/script">hidden</a></script>' +
    '<a id="sogou_vr_42_title_2" href="https://www.sogou.com/link?url=internal">tracking</a>' +
    '<a id="sogou_vr_42_title_3" href="https://example.gov.cn/notice?a=1&amp;b=2">正式<em>公告</em></a>' +
    '<div class="base card_normal_result__summary_123">公告<em>详情</em></div><span>2026-07-16</span>';
  const expected = [{ title: '正式 公告', url: 'https://example.gov.cn/notice?a=1&b=2', snippet: '公告 详情', publishedAt: '2026-07-16' }];
  assert.deepEqual(parseSogouWeb(html), expected);
  const provider = new SogouWebSearchProvider(async input => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://www.sogou.com');
    assert.equal(url.searchParams.get('query'), '设备标准 浙江');
    return new Response(html);
  });
  assert.deepEqual(await provider.search('设备标准 浙江'), expected);
});
