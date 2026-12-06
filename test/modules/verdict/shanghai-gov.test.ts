import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ShanghaiGovSearchProvider } from '../../../src/modules/verdict/checkers/search/shanghai-gov.ts';

function card(url: string): string {
  return `<div class="result result-elm search-result-card">
    <a href="/detail?token=opaque" class="restitle wl-link">铁路<em>预约</em>调整</a>
    <span class="mobile-result-date">2026-09-26</span>
    <div class="content search-result-summary">京沪铁路<em>预约</em>业务有调整。</div>
    <a href="${url}" class="url">文章发布方</a>
  </div>`;
}

describe('ShanghaiGovSearchProvider', () => {
  it('posts a scoped query and uses the original government link from each card', async () => {
    const query = '京沪铁路 火车票预约购票 范围 调整';
    const original = 'www.shanghai.gov.cn/news/notice.html';
    const provider = new ShanghaiGovSearchProvider(async (url, init) => {
      assert.equal(url, 'https://search.sh.gov.cn/searchResult');
      assert.equal(init?.method, 'POST');
      assert.equal((init?.body as URLSearchParams).get('text'), query);
      return new Response([
        card('http://' + original), card('https://' + original),
        card('https://www.shanghai.gov.cn.example.org/a'), card('/detail?token=other'),
      ].join(''));
    });
    assert.deepEqual(await provider.search(query), [{
      title: '铁路预约调整',
      snippet: '京沪铁路预约业务有调整。',
      publishedAt: '2026-09-26',
      url: 'https://' + original,
    }]);
  });

  it('leaves unrelated regions to the general search', async () => {
    const provider = new ShanghaiGovSearchProvider(async () => assert.fail('no request expected'));
    assert.deepEqual(await provider.search('深圳展馆 预约参观 范围 调整'), []);
  });
});
