import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import type { AnnotateRequest, AnnotationItem } from '../../src/modules/api/types.ts';

const ROOT = new URL('../../extension/', import.meta.url);
const CONTENT_SCRIPT = readFileSync(new URL('content/content-script.js', ROOT), 'utf8');

interface FreshLensApi {
  detectPlatform(url: string): string;
  getContentRoot(doc: Document, platform: string): Element;
  collectBlocks(root: Element): Element[];
  collectPageText(root: Element): string;
  splitSentences(text: string): string[];
  readPublishedDate(): string | undefined;
  applyAnnotations(items: AnnotationItem[], options?: Record<string, unknown>): number;
  clearAnnotations(): number;
  showPanel(item: AnnotationItem, options?: Record<string, unknown>): HTMLElement;
  getStatus(): {
    code: string;
    count: number;
    message: string;
    hiddenGreen: number;
    grayReasons: Partial<Record<NonNullable<AnnotationItem['grayReason']>, number>>;
  };
  LEVEL_LABEL: Record<string, string>;
}

function loadPage(url: string, body: string) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    url,
    runScripts: 'dangerously',
  });
  dom.window.eval(CONTENT_SCRIPT);
  const api = (dom.window as unknown as { FreshLens: FreshLensApi }).FreshLens;
  assert.ok(api, '内容脚本应暴露 FreshLens API');
  return { dom, api };
}

function item(overrides: Partial<AnnotationItem>): AnnotationItem {
  const base: AnnotationItem = {
    claimId: 'claim_1',
    verdictId: 'vrd_1',
    anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
    text: '该链接已经失效。',
    entityType: 'link',
    level: 'red',
    confidence: 0.95,
    reason: '链接返回 404',
    visible: true,
    evidence: [
      {
        id: 'evd_1',
        sourceType: 'measurement',
        sourceUrl: 'https://example.com/gone',
        snapshot: 'HTTP 404',
        capturedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    needsRecheck: false,
  };
  return { ...base, ...overrides };
}

const BODY = `
<article>
  <p>该链接已经失效。</p>
  <p>这段内容目前仍然有效，可以放心参考。</p>
  <p>这段文字没有任何时效标注信息。</p>
</article>`;

it('reads the Zhihu question and multiple answer bodies without scanning comments', () => {
  const { dom, api } = loadPage('https://www.zhihu.com/question/107', `
    <main class="QuestionPage">
      <div class="QuestionHeader-detail"><div class="RichText"><p>这是问题描述里可以核对的话。</p></div></div>
      <div class="AnswerItem"><div class="RichContent-inner"><div class="RichText"><p>这是第一条知乎回答的正文。</p></div></div>
        <div class="CommentsV2 RichContent-inner"><div class="RichText"><p>这个评论文本不应该被提取。</p></div></div>
      </div>
      <div class="AnswerItem"><div class="RichContent-inner"><div class="RichText"><p>这是第二条知乎回答的正文。</p></div></div>
    </main>`);
  const root = api.getContentRoot(dom.window.document, 'zhihu');
  assert.equal(api.collectPageText(root), '这是问题描述里可以核对的话。\n这是第一条知乎回答的正文。\n这是第二条知乎回答的正文。');
  dom.window.close();
});

it('offers a selection review for an unmarked sentence and opens its evidence panel', async () => {
  const original = '强冷空气抵达城区后雪势突然增强。';
  const requests: AnnotateRequest[] = [];
  const dom = new JSDOM('<article><p>' + original + '</p></article>', {
    url: 'https://www.zhihu.com/question/107',
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, { chrome: { runtime: {
        id: 'freshlens',
        onMessage: { addListener() {} },
        sendMessage(message: { payload: AnnotateRequest }, callback: (value: unknown) => void) {
          requests.push(message.payload);
          callback({ ok: true, data: { items: message.payload.selection ?
            [item({ text: original, level: 'gray', evidence: [], reason: '已处理划选内容' })] : [] } });
        },
      } } });
    },
  });
  dom.window.eval(CONTENT_SCRIPT);
  try {
    await new Promise<void>(resolve => dom.window.document.addEventListener('DOMContentLoaded', () => resolve()));
    const range = dom.window.document.createRange();
    range.selectNodeContents(dom.window.document.querySelector('article p')!);
    dom.window.getSelection()?.addRange(range);
    dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
    const button = dom.window.document.querySelector<HTMLButtonElement>('#freshlens-selection-review');
    assert.equal(button?.textContent, '核验选中文字');
    assert.ok(requests.every(request => !request.selection));
    button?.click();
    assert.equal(requests.find(request => request.selection)?.text, original);
    assert.match(dom.window.document.querySelector('#freshlens-panel.fl-open')?.textContent ?? '', /已处理划选内容/);
  } finally {
    dom.window.close();
  }
});

describe('platform adapters', () => {
  it('passes only public source links explicitly cited next to the claim', async () => {
    const payloads: AnnotateRequest[] = [];
    const dom = new JSDOM(`<article>
      <p>此规则从7月20日开始执行。<a href="https://valid.gov.cn/notice?tracking=private#schedule">来源原文</a><a href="https://shop.example.com/">推荐商品</a><a href="http://127.0.0.1:8787/health">官方说明</a></p>
      <p>这是另一条独立的正文。<a href="https://data.gov.cn/report">参考资料</a></p>
    </article>`, {
      url: 'https://www.zhihu.com/question/112',
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, { chrome: { runtime: {
          id: 'freshlens',
          onMessage: { addListener() {} },
          sendMessage(message: { payload: AnnotateRequest }, callback: (value: unknown) => void) {
            payloads.push(message.payload);
            callback({ ok: true, data: { items: [] } });
          },
        } } });
      },
    });
    try {
      dom.window.eval(CONTENT_SCRIPT);
      await new Promise<void>(resolve => dom.window.document.addEventListener('DOMContentLoaded', () => resolve()));
      assert.deepEqual(JSON.parse(JSON.stringify(payloads[0]?.paragraphSources ?? {})), {
        0: ['https://valid.gov.cn/notice'],
        1: ['https://data.gov.cn/report'],
      });
    } finally {
      dom.window.close();
    }
  });

  it('restores the saved green setting when a Zhihu page loads', async () => {
    const green = item({
      text: '7月20日起，将在京沪高铁试点预约购票。',
      level: 'green',
      visible: false,
    });
    let completed!: () => void;
    const analyzed = new Promise<void>(resolve => { completed = resolve; });
    const dom = new JSDOM('<div class="RichText"><p>7月20日起，将在<a href="/rail">京沪高铁</a>试点预约购票。</p></div>', {
      url: 'https://zhuanlan.zhihu.com/p/123',
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, {
          chrome: {
            storage: { local: { get(_defaults: unknown, callback: (settings: object) => void) {
              queueMicrotask(() => callback({ enabled: true, showGreen: true }));
            } } },
            runtime: {
              id: 'test-extension',
              sendMessage(_message: unknown, callback: (data: unknown) => void) {
                callback({ ok: true, data: { items: [green] } });
                completed();
              },
              onMessage: { addListener() {} },
            },
          },
        });
      },
    });
    try {
      dom.window.eval(CONTENT_SCRIPT);
      await analyzed;
      const mark = dom.window.document.querySelector('mark.fl-green');
      assert.equal(mark?.textContent, green.text);
      assert.ok(mark?.querySelector('a'));
    } finally {
      dom.window.close();
    }
  });

  it('includes the closest Zhihu heading in the analysis request without changing paragraph indices', async () => {
    let capture!: (value: AnnotateRequest) => void;
    const request = new Promise<AnnotateRequest>(resolve => { capture = resolve; });
    const dom = new JSDOM(
      '<div class="RichText"><p>这是一段普通的开头内容。</p><h2>第一款电脑</h2><p>目前只要3399元就能拿下。\n这里只是补充说明。</p><h2>第二款电脑</h2><p>目前只要3999元就能拿下。</p></div>',
      {
        url: 'https://www.zhihu.com/question/1/answer/2',
        runScripts: 'dangerously',
        beforeParse(window) {
          Object.assign(window, {
            chrome: { runtime: {
              id: 'test-extension',
              sendMessage(message: { payload: AnnotateRequest }) { capture(message.payload); },
              onMessage: { addListener() {} },
            } },
          });
        },
      },
    );
    try {
      dom.window.eval(CONTENT_SCRIPT);
      const payload = await request;
      assert.deepEqual(JSON.parse(JSON.stringify(payload.paragraphHeadings)), {
        1: '第一款电脑', 2: '第一款电脑', 3: '第二款电脑',
      });
      assert.match(payload.text, /补充说明。\n目前只要3999元/);
    } finally {
      dom.window.close();
    }
  });

  it('detects zhihu / wechat / generic', () => {
    const { api } = loadPage('https://www.zhihu.com/question/1', BODY);
    assert.equal(api.detectPlatform('https://www.zhihu.com/question/1'), 'zhihu');
    assert.equal(api.detectPlatform('https://mp.weixin.qq.com/s/abc'), 'wechat');
    assert.equal(api.detectPlatform('https://www.bilibili.com/video/BV1'), 'generic');
    assert.equal(api.detectPlatform('https://example.com/post'), 'generic');
  });

  it('prefers platform content root and falls back to body', () => {
    const { dom, api } = loadPage(
      'https://www.zhihu.com/question/2',
      '<div class="RichText"><p>知乎正文内容，长度足够。</p></div><article><p>外层文章</p></article>',
    );
    const root = api.getContentRoot(dom.window.document, 'zhihu');
    assert.equal(root.className, 'RichText');
  });

  it('reads wechat article body from #js_content', () => {
    const { dom, api } = loadPage(
      'https://mp.weixin.qq.com/s/abc',
      '<div id="js_content"><p>微信公众号正文内容，长度足够。</p></div><article><p>外层文章</p></article>',
    );
    const root = api.getContentRoot(dom.window.document, 'wechat');
    assert.equal(root.id, 'js_content');
  });

  it('collects page text as newline separated blocks', () => {
    const { dom, api } = loadPage('https://example.com/a', BODY);
    const text = api.collectPageText(api.getContentRoot(dom.window.document, 'generic'));
    assert.equal(
      text,
      '该链接已经失效。\n这段内容目前仍然有效，可以放心参考。\n这段文字没有任何时效标注信息。',
    );
  });

  it('keeps sentence splitting consistent with backend rules', () => {
    const { api } = loadPage('https://example.com/b', BODY);
    assert.equal(api.splitSentences('你好。世界！真的吗？').join('|'), '你好。|世界！|真的吗？');
  });

  it('reads the page published date from meta tags', () => {
    const { api } = loadPage(
      'https://www.zhihu.com/question/9',
      '<meta property="article:published_time" content="2020-09-23T00:00:00.000Z" /><article><p>正文内容长度足够。</p></article>',
    );
    assert.equal(api.readPublishedDate(), '2020-09-23T00:00:00.000Z');
  });

  it('returns undefined when the page has no published date', () => {
    const { api } = loadPage('https://example.com/c', BODY);
    assert.equal(api.readPublishedDate(), undefined);
  });

  it('reads the published date from JSON-LD', () => {
    const { api } = loadPage(
      'https://example.com/d',
      '<script type="application/ld+json">{"datePublished":"2025-12-20T00:00:00Z"}</script><article><p>正文内容长度足够。</p></article>',
    );
    assert.equal(api.readPublishedDate(), '2025-12-20T00:00:00Z');
  });

  it('reads the published date from a visible date element', () => {
    const { api } = loadPage(
      'https://example.com/e',
      '<span class="article-date">2025-12-20</span><article><p>正文内容长度足够。</p></article>',
    );
    assert.equal(api.readPublishedDate(), '2025-12-20');
  });

  it('reads the wechat published time from #publish_time', () => {
    const { api } = loadPage(
      'https://mp.weixin.qq.com/s/abc',
      '<em id="publish_time">2025-12-20</em><div id="js_content"><p>微信公众号正文内容，长度足够。</p></div>',
    );
    assert.equal(api.readPublishedDate(), '2025-12-20');
  });
});

describe('progressive batching', () => {
  interface CapturedRequest {
    payload: AnnotateRequest;
    callback: (response: unknown) => void;
  }

  async function loadProgressivePage(body: string, url = 'https://zhuanlan.zhihu.com/p/progressive') {
    const requests: CapturedRequest[] = [];
    const dom = new JSDOM(body, {
      url,
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, {
          chrome: { runtime: {
            id: 'test-extension',
            sendMessage(message: { payload: AnnotateRequest }, callback: (response: unknown) => void) {
              requests.push({ payload: message.payload, callback });
            },
            onMessage: { addListener() {} },
          } },
        });
      },
    });
    dom.window.eval(CONTENT_SCRIPT);
    // 等 DOMContentLoaded 触发 bootstrap，保证第一批请求已发出
    await new Promise<void>(resolve => {
      if (dom.window.document.readyState === 'complete') resolve();
      else dom.window.document.addEventListener('DOMContentLoaded', () => resolve());
    });
    return { dom, requests };
  }

  it('renders each batch as it returns and shifts anchors back to page-level indexes', async () => {
    const paragraphs = Array.from({ length: 8 }, (_, index) => {
      if (index === 0) return '该链接已经失效。';
      if (index === 7) return '课程价格为 199 元整。';
      return `第${index}段普通介绍内容，长度足够参与分析。`;
    });
    const body = '<div class="RichText">' +
      paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join('') +
      '</div>';

    const { dom, requests } = await loadProgressivePage(body);
    try {
      assert.equal(requests.length, 1, '应先发出第一批请求');
      assert.equal(
        requests[0]?.payload.text,
        paragraphs.slice(0, 6).join('\n'),
        '第一批应只包含前 6 段',
      );

      requests[0]?.callback({
        ok: true,
        data: { items: [item({ text: '该链接已经失效。' })] },
      });

      // 第一批返回即渲染，同时发出第二批请求
      assert.equal(requests.length, 2, '第一批返回后应继续请求第二批');
      assert.equal(requests[1]?.payload.text, paragraphs.slice(6).join('\n'));
      assert.equal(
        dom.window.document.querySelectorAll('mark.fl-red').length,
        1,
        '首批标注应已渲染',
      );
      const api = (dom.window as unknown as { FreshLens: FreshLensApi }).FreshLens;
      const progress = api.getStatus();
      assert.equal(progress.code, 'loading');
      assert.match(progress.message, /正在核验 2\/2 批/);
      const firstMark = dom.window.document.querySelector<HTMLElement>('mark.fl-red');
      assert.ok(firstMark);
      firstMark.click();

      // 第二批批内索引 1 → 全页索引 6 + 1 = 7，应落在第 8 个段落上
      requests[1]?.callback({
        ok: true,
        data: {
          items: [item({
            text: '课程价格为 199 元整。',
            entityType: 'price',
            level: 'orange',
            anchor: { paragraphIndex: 1, sentenceIndex: 0, fingerprint: 'fp-batch2' },
          })],
        },
      });

      const mark = dom.window.document.querySelector('mark.fl-orange');
      assert.equal(dom.window.document.querySelector('mark.fl-red'), firstMark);
      assert.equal(firstMark.getAttribute('aria-current'), 'true');
      assert.ok(dom.window.document.querySelector('#freshlens-panel.fl-open'));
      assert.equal(progress.count, 1);
      assert.ok(mark, '第二批标注应已渲染');
      assert.equal(mark?.textContent, '课程价格为 199 元整。');
      assert.equal(mark?.closest('p')?.textContent, paragraphs[7]);
      const finalStatus = api.getStatus();
      assert.equal(finalStatus.code, 'ok');
      assert.equal(finalStatus.count, 2);
    } finally {
      dom.window.close();
    }
  });

  it('remaps zhihu section headings to batch-local paragraph indexes', async () => {
    const paragraphs = Array.from({ length: 8 }, (_, index) =>
      `第${index}段普通介绍内容，长度足够参与分析。`);
    // 第二个标题位于第 6 段之前：全局段落 6、7 属于该小节，第一批 0-5 段没有标题
    const body = '<div class="RichText">' +
      paragraphs.slice(0, 6).map((paragraph) => `<p>${paragraph}</p>`).join('') +
      '<h2>第二章标题</h2>' +
      paragraphs.slice(6).map((paragraph) => `<p>${paragraph}</p>`).join('') +
      '</div>';

    const { dom, requests } = await loadProgressivePage(body);
    try {
      assert.equal(requests.length, 1);
      assert.deepEqual(
        JSON.parse(JSON.stringify(requests[0]?.payload.paragraphHeadings ?? {})),
        {},
        '第一批没有小节标题',
      );
      // 触发第一批返回，让第二批请求发出
      requests[0]?.callback({ ok: true, data: { items: [] } });
      assert.equal(requests.length, 2);
      // 全局段落 6、7 应映射为第二批内的本地索引 0、1
      assert.deepEqual(JSON.parse(JSON.stringify(requests[1]?.payload.paragraphHeadings)), {
        0: '第二章标题',
        1: '第二章标题',
      });
      assert.equal(requests[1]?.payload.previousParagraphInSection, undefined);
    } finally {
      dom.window.close();
    }
  });

  it('passes the previous paragraph as context without including it in the new batch text', async () => {
    const label = '红米 Note13 Pro：综合表现不错。';
    const price = '8+256GB：日常价1499 元，今日直播价 1299元';
    const body = '<div class="RichText"><h2>每日好价榜</h2>' +
      '<p>这段文字没有需要核验的内容。</p>'.repeat(5) +
      '<p>' + label + '</p><p>' + price + '</p></div>';
    const { dom, requests } = await loadProgressivePage(body);
    try {
      requests[0]?.callback({ ok: true, data: { items: [] } });
      assert.equal(requests[1]?.payload.previousParagraphInSection, label);
      assert.equal(requests[1]?.payload.text, price);
    } finally {
      dom.window.close();
    }
  });

  it('sends a single request when the page fits in one batch', async () => {
    const { dom, requests } = await loadProgressivePage(
      '<div class="RichText"><p>该链接已经失效。</p><p>这段文字没有任何时效标注信息。</p></div>',
    );
    try {
      assert.equal(requests.length, 1);
      requests[0]?.callback({ ok: true, data: { items: [item({})] } });
      assert.equal(requests.length, 1, '单批页面不应追加请求');
    } finally {
      dom.window.close();
    }
  });
});

describe('highlight rendering', () => {
  it('leaves host controls untouched and lets ordinary article links handle their own clicks', () => {
    const control = '确认购买支付金额50元。';
    const text = '游览须知请先查看票务说明。';
    const { dom, api } = loadPage('https://example.com/article', `<article>
      <p><a href="/checkout">${control}</a></p>
      <div role="button"><p>${control}</p></div>
      <p>游览须知请先<a href="/tickets">查看票务说明</a>。</p>
    </article>`);
    try {
      let propagated = 0;
      dom.window.document.addEventListener('click', event => {
        propagated++;
        event.preventDefault();
      });
      api.applyAnnotations([item({ text: control }), item({ text, claimId: 'inline-link' })]);
      assert.equal(dom.window.document.querySelectorAll('mark').length, 1);
      dom.window.document.querySelector<HTMLAnchorElement>('a[href="/tickets"]')?.click();
      assert.equal(propagated, 1);
      assert.equal(dom.window.document.querySelector('#freshlens-panel.fl-open'), null);
    } finally {
      dom.window.close();
    }
  });

  it('pauses only the tab and ignores the shortcut in editable fields', () => {
    const text = '景区门票50元，开放时间全天。';
    const { dom, api } = loadPage('https://example.com/article', `<article><p>${text}</p><textarea></textarea></article>`);
    try {
      const fact = item({ text });
      api.applyAnnotations([fact]);
      const press = (target: EventTarget) => target.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        bubbles: true, code: 'KeyF', altKey: true, shiftKey: true,
      }));
      press(dom.window.document.querySelector('textarea')!);
      assert.equal(dom.window.document.querySelectorAll('mark').length, 1);
      press(dom.window.document);
      assert.equal(api.getStatus().code, 'disabled');
      api.applyAnnotations([fact]);
      assert.equal(dom.window.document.querySelectorAll('mark').length, 0);
      press(dom.window.document);
      assert.equal(dom.window.document.querySelectorAll('mark').length, 1);
    } finally {
      dom.window.close();
    }
  });

  it('uses one highlight and switches between facts extracted from the same sentence', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    const main = item({ entityType: 'link' });
    const second = item({
      claimId: 'claim_2', verdictId: 'vrd_2',
      anchor: { ...main.anchor, fingerprint: 'second' },
      entityType: 'schedule', level: 'gray', grayReason: 'source-unavailable', reason: '排期尚待核对', evidence: [],
    });
    assert.equal(api.applyAnnotations([main, second]), 1);
    assert.equal(dom.window.document.querySelectorAll('mark.fl-mark').length, 1);
    assert.equal(api.getStatus().grayReasons['source-unavailable'], 1);
    dom.window.document.querySelector<HTMLElement>('mark.fl-mark')?.click();
    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.match(panel?.textContent ?? '', /链接返回 404/);
    const choices = panel?.querySelectorAll<HTMLButtonElement>('.fl-fact');
    assert.equal(choices?.length, 2);
    choices?.[1]?.click();
    assert.match(panel?.textContent ?? '', /排期尚待核对/);
    assert.doesNotMatch(panel?.textContent ?? '', /链接返回 404/);
    assert.equal(panel?.querySelectorAll('.fl-fact')[1]?.getAttribute('aria-pressed'), 'true');
  });

  it('renders red highlight with verdict metadata', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    const applied = api.applyAnnotations([item({})]);
    assert.equal(applied, 1);

    const mark = dom.window.document.querySelector('mark.fl-mark');
    assert.ok(mark);
    assert.ok(mark.classList.contains('fl-red'));
    assert.equal(mark.textContent, '该链接已经失效。');
    assert.equal((mark as HTMLElement).dataset.verdictId, 'vrd_1');
    assert.equal((mark as HTMLElement).dataset.level, 'red');
  });

  it('hides green by default and shows it when requested', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    const green = item({
      text: '这段内容目前仍然有效，可以放心参考。',
      level: 'green',
      visible: false,
      anchor: { paragraphIndex: 1, sentenceIndex: 0, fingerprint: 'fp2' },
      evidence: [{ id: 'e2', sourceType: 'official', snapshot: '官方仍有效', capturedAt: '' }],
    });

    assert.equal(api.applyAnnotations([green]), 0, '绿色默认不渲染');
    assert.equal(dom.window.document.querySelectorAll('mark').length, 0);
    assert.match(api.getStatus().message, /绿色标注.*隐藏/);

    assert.equal(api.applyAnnotations([green], { showGreen: true }), 1);
    assert.ok(dom.window.document.querySelector('mark.fl-green'));
  });

  it('wraps a sentence split across inline nodes', () => {
    const { dom, api } = loadPage(
      'https://example.com/post',
      '<article><p>课程价格为 <b>199</b> 元整。</p></article>',
    );
    const applied = api.applyAnnotations([
      item({
        text: '课程价格为 199 元整。',
        entityType: 'price',
        level: 'orange',
      }),
    ]);
    assert.equal(applied, 1);
    const mark = dom.window.document.querySelector('mark.fl-orange');
    assert.ok(mark);
    assert.equal(mark.textContent, '课程价格为 199 元整。');
    assert.ok(mark.querySelector('b'), '跨节点高亮应保留原有内联元素');
  });

  it('falls back to text search when anchor index is stale', () => {
    const { api } = loadPage('https://example.com/post', BODY);
    const applied = api.applyAnnotations([
      item({
        text: '这段文字没有任何时效标注信息。',
        anchor: { paragraphIndex: 99, sentenceIndex: 0, fingerprint: 'stale' },
      }),
    ]);
    assert.equal(applied, 1);
  });

  it('skips items whose text is not found', () => {
    const { api } = loadPage('https://example.com/post', BODY);
    assert.equal(api.applyAnnotations([item({ text: '页面上不存在的句子。' })]), 0);
  });

  it('clears highlights and restores original text', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    const article = dom.window.document.querySelector('article') as HTMLElement;
    const original = article.textContent;

    api.applyAnnotations([item({})]);
    assert.ok(dom.window.document.querySelector('mark.fl-mark'));

    const removed = api.clearAnnotations();
    assert.equal(removed, 1);
    assert.equal(article.textContent, original);
    assert.equal(dom.window.document.querySelectorAll('mark').length, 0);
  });

  it('reports empty status when the page has no time-sensitive claims', () => {
    const { api } = loadPage('https://www.zhihu.com/question/3', BODY);
    assert.equal(api.applyAnnotations([]), 0);
    const status = api.getStatus();
    assert.equal(status.code, 'empty');
    assert.match(status.message, /未识别到可核验的时效信息/);
  });

  it('reports empty status when claims cannot be located in the page', () => {
    const { api } = loadPage('https://example.com/post', BODY);
    api.applyAnnotations([item({ text: '页面上不存在的句子。' })]);
    assert.equal(api.getStatus().code, 'empty');
    assert.match(api.getStatus().message, /无法定位/);
  });

  it('reports ok status with the number of annotations', () => {
    const { api } = loadPage('https://example.com/post', BODY);
    api.applyAnnotations([item({})]);
    const status = api.getStatus();
    assert.equal(status.code, 'ok');
    assert.equal(status.count, 1);
    assert.match(status.message, /已标注 1 处/);
  });

  it('reports how many green annotations are hidden', () => {
    const { api } = loadPage('https://example.com/post', BODY);
    api.applyAnnotations([
      item({ text: '这段内容目前仍然有效，可以放心参考。', level: 'green', visible: false }),
    ]);
    const status = api.getStatus();
    assert.equal(status.hiddenGreen, 1);
    assert.match(status.message, /绿色标注.*隐藏/);
  });

  it('summarizes the displayed gray annotations separately by reason', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.applyAnnotations([
      item({ level: 'gray', grayReason: 'search-limited' }),
      item({ level: 'gray', grayReason: 'no-match', text: '这段内容目前仍然有效，可以放心参考。' }),
      item({ level: 'gray', grayReason: 'needs-evidence', text: '这句话不在页面里。' }),
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(api.getStatus().grayReasons)), {
      'search-limited': 1, 'no-match': 1,
    });
    dom.window.close();
  });
});

describe('floating panel', () => {
  it('explains when a candidate page could not be read', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(item({ level: 'gray', grayReason: 'source-unavailable', evidence: [] }));
    const conclusion = dom.window.document.querySelector('#freshlens-panel .fl-conclusion');
    assert.match(conclusion?.textContent ?? '', /部分检索页面.*暂时读不到正文/);
  });
  it('shows the timing and action from a closure notice', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(item({
      level: 'gray',
      evidence: [{
        id: 'road_notice', sourceType: 'search', sourceUrl: 'https://example.org/road',
        snapshot: '公园临时管理｜公园将于2026年5月13日9:00至20:00期间对部分路段实施封闭。',
        capturedAt: '2026-12-01T00:00:00.000Z',
      }],
    }));
    const event = dom.window.document.querySelector('.fl-event');
    assert.match(event?.textContent ?? '', /5月13日.*9:00至20:00.*封闭/);
  });

  it('restores a clickable highlight and keeps its panel open after Zhihu replaces the answer DOM', async () => {
    const markedItem = item({});
    const answer = '<div class="RichText"><p>该链接已经失效。</p></div>';
    let requests = 0;
    const dom = new JSDOM(`<!doctype html><main>${answer}</main>`, {
      url: 'https://www.zhihu.com/question/1/answer/2',
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, {
          chrome: {
            runtime: {
              id: 'test-extension',
              sendMessage(message: { type: string }, done: (response: unknown) => void) {
                assert.equal(message.type, 'freshlens:analyze');
                requests += 1;
                done({ ok: true, data: { items: [markedItem] } });
              },
              onMessage: { addListener() {} },
            },
          },
        });
      },
    });
    const doc = dom.window.document;
    async function waitForMark() {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const mark = doc.querySelector<HTMLElement>('mark.fl-mark');
        if (mark) return mark;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('知乎重绘后没有恢复原文标记');
    }
    try {
      dom.window.eval(CONTENT_SCRIPT);
      const firstMark = await waitForMark();
      firstMark.click();
      const panel = doc.getElementById('freshlens-panel');
      assert.ok(panel);
      assert.ok(panel.classList.contains('fl-open'));
      doc.querySelector('main')!.innerHTML = answer;
      assert.equal(firstMark.isConnected, false);
      const restoredMark = await waitForMark();
      assert.equal(doc.querySelectorAll('mark.fl-mark').length, 1);
      assert.equal(requests, 1, '重绘相同的原句无需再次请求后端');
      assert.ok(panel.classList.contains('fl-open'));
      panel.querySelector<HTMLButtonElement>('.fl-close')!.click();
      restoredMark.click();
      assert.ok(panel.classList.contains('fl-open'));
      assert.match(panel.textContent ?? '', /链接返回 404/);

      doc.querySelector('main')!.replaceChildren();
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.ok(panel.classList.contains('fl-open'));
      doc.querySelector('main')!.innerHTML = answer;
      assert.notEqual(await waitForMark(), restoredMark);
      assert.equal(requests, 1, '异步恢复正文也无需重新请求后端');
    } finally {
      dom.window.close();
    }
  });

  it('restores a highlight after WeChat replaces the article body', async () => {
    const markedItem = item({});
    const article = '<div id="js_content"><p>该链接已经失效。</p></div>';
    let requests = 0;
    const dom = new JSDOM(`<!doctype html><main>${article}</main>`, {
      url: 'https://mp.weixin.qq.com/s/abc',
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.assign(window, {
          chrome: {
            runtime: {
              id: 'test-extension',
              sendMessage(_message: unknown, done: (response: unknown) => void) {
                requests += 1;
                done({ ok: true, data: { items: [markedItem] } });
              },
              onMessage: { addListener() {} },
            },
          },
        });
      },
    });
    const doc = dom.window.document;
    async function waitForMark() {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const mark = doc.querySelector<HTMLElement>('mark.fl-mark');
        if (mark) return mark;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('微信重绘后没有恢复原文标记');
    }
    try {
      dom.window.eval(CONTENT_SCRIPT);
      const firstMark = await waitForMark();
      doc.querySelector('#js_content')!.innerHTML = '<p>该链接已经失效。</p>';
      assert.equal(firstMark.isConnected, false);
      await waitForMark();
      assert.equal(doc.querySelectorAll('mark.fl-mark').length, 1);
      assert.equal(requests, 1, '微信重绘相同的原句无需再次请求后端');
    } finally {
      dom.window.close();
    }
  });

  it('keeps the selected underline in sync with the panel when neighbouring sentences share a level', () => {
    const first = '7月20日起，旅客可在京沪高铁试点预约购票。';
    const second = '7月20日至8月29日为过渡期，可依次预约9月15日及以后的车票。';
    const { dom, api } = loadPage('https://zhuanlan.zhihu.com/p/4',
      '<div class="RichText"><p>7月20日起，旅客可在<a>京沪高铁</a>试点预约购票。' + second + '</p></div>');
    api.applyAnnotations([item({ text: first, level: 'gray' }), item({ text: second, level: 'gray', claimId: 'claim_2', verdictId: 'vrd_2' })]);
    const doc = dom.window.document;
    const marks = doc.querySelectorAll<HTMLElement>('mark.fl-mark');
    for (const index of [0, 1, 0, 1]) {
      marks[index]!.click();
      assert.equal(doc.querySelector('.fl-original-text')?.textContent, [first, second][index]);
      assert.deepEqual([...doc.querySelectorAll('mark[aria-current="true"]')], [marks[index]]);
    }
    doc.querySelector<HTMLButtonElement>('.fl-close')!.click();
    assert.equal(doc.querySelector('mark[aria-current="true"]'), null);
  });

  it('opens evidence panel on mark click', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.applyAnnotations([item({ needsRecheck: true })]);

    const mark = dom.window.document.querySelector('mark.fl-mark');
    assert.ok(mark);
    mark.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.ok(panel.classList.contains('fl-open'));
    assert.match(panel.textContent ?? '', /链接返回 404/);
    assert.match(panel.textContent ?? '', /HTTP 404/);
    assert.match(panel.textContent ?? '', /实测结果/, '证据来源应转成中文标签');
    assert.match(panel.textContent ?? '', /复查队列/);
    assert.match(panel.textContent ?? '', /已失效/);
  });

  it('renders evidence list and supports correction callback', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    let submitted: { verdictId: string; text: string } | undefined;

    api.applyAnnotations(
      [item({})],
      {
        onSubmitCorrection: (target: AnnotationItem, text: string) => {
          submitted = { verdictId: target.verdictId, text };
        },
      },
    );

    const mark = dom.window.document.querySelector('mark.fl-mark');
    assert.ok(mark);
    mark.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    const textarea = dom.window.document.querySelector('.fl-correction') as HTMLTextAreaElement;
    textarea.value = '这个链接其实还能打开';
    (dom.window.document.querySelector('.fl-submit') as HTMLButtonElement).click();

    assert.deepEqual(submitted, { verdictId: 'vrd_1', text: '这个链接其实还能打开' });
  });

  it('does not submit empty corrections', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    let called = false;
    api.applyAnnotations([item({})], {
      onSubmitCorrection: () => {
        called = true;
      },
    });
    const mark = dom.window.document.querySelector('mark.fl-mark');
    mark?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    (dom.window.document.querySelector('.fl-submit') as HTMLButtonElement).click();
    assert.equal(called, false);
  });

  it('shows official latest info block for red annotations', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(
      item({
        evidence: [
          {
            id: 'e1',
            sourceType: 'official',
            sourceUrl: 'https://cet.neea.edu.cn/x.html',
            snapshot: '2026年下半年报名启动｜2026 年下半年报名工作已经启动。',
            capturedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
    );

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.match(panel.textContent ?? '', /官方最新信息/);
    assert.match(panel.textContent ?? '', /2026年下半年报名启动/);
    assert.match(panel.textContent ?? '', /cet\.neea\.edu\.cn/);
    assert.ok(panel.querySelector('.fl-keyinfo-link'));
    assert.match(panel.querySelector('.fl-keyinfo-text')?.textContent ?? '', /2026 年下半年报名工作已经启动/);
    assert.equal(panel.querySelectorAll('.fl-source').length, 0, '关键来源不在下方重复出现');
    const fallback = panel.querySelector<HTMLButtonElement>('.fl-source-fallback');
    assert.equal(fallback, null);
    assert.ok(panel.querySelector('.fl-manual a'));
  });

  it('does not show a stale official link as the latest info', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(
      item({
        evidence: [
          {
            id: 'e1',
            sourceType: 'official',
            sourceUrl: 'https://www.sz.gov.cn/old.html',
            snapshot: '2024年灯光秀时间安排｜每周五晚演出。',
            capturedAt: '2024-12-01T00:00:00.000Z',
          },
        ],
      }),
    );

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.doesNotMatch(panel.textContent ?? '', /官方最新信息/);
    assert.equal(panel.querySelector('.fl-keyinfo'), null, '没有当年官方来源时不展示最新信息');
  });

  it('shows current-year search results as non-official latest info', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(
      item({
        evidence: [
          {
            id: 'e1',
            sourceType: 'official',
            sourceUrl: 'https://www.sz.gov.cn/old.html',
            snapshot: '2024年灯光秀时间安排｜每周五晚演出。',
            capturedAt: '2024-12-01T00:00:00.000Z',
          },
          {
            id: 'e2',
            sourceType: 'search',
            sourceUrl: 'https://news.example.com/new.html',
            snapshot: '2026年灯光秀最新安排｜演出时间以官方公告为准。',
            capturedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
    );

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.match(panel.textContent ?? '', /最新相关信息（非官方）/);
    assert.match(panel.textContent ?? '', /2026年灯光秀最新安排/);
    assert.equal(panel.querySelectorAll('.fl-source').length, 1, '只保留另一条来源，避免重复');
  });

  it('shows key facts prominently and does not duplicate the key source', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(
      item({
        level: 'green',
        confidence: 0.82,
        reason: '多个来源一致',
        evidence: [
          {
            id: 'e1',
            sourceType: 'search',
            sourceUrl: 'https://a.example.com/park',
            snapshot: '深圳湾公园开放时间｜开放时间 6:00—23:00，门票免费。',
            capturedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'e2',
            sourceType: 'search',
            sourceUrl: 'https://b.example.com/park',
            snapshot: '深圳湾公园攻略｜深圳湾公园 6:00-23:00 开放。',
            capturedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
    );

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    const keyinfo = panel.querySelector('.fl-keyinfo');
    assert.ok(keyinfo);
    assert.ok(keyinfo.classList.contains('fl-keyinfo-green'));
    assert.match(keyinfo.textContent ?? '', /支持该结论的关键信息/);
    assert.match(keyinfo.querySelector('.fl-keyinfo-text')?.textContent ?? '', /6:00—23:00/);
    assert.ok(keyinfo.querySelector('.fl-keyinfo-text em'), '关键数字应被高亮');
    assert.equal(panel.querySelectorAll('.fl-source').length, 1, '关键来源不再重复');
    assert.match(panel.textContent ?? '', /其他来源/);
    const fallback = panel.querySelector<HTMLButtonElement>('.fl-source-fallback');
    assert.equal(fallback?.textContent, '查看其他来源');
    assert.match(panel.querySelector('.fl-source-count')?.textContent ?? '', /共找到 2 条来源/);
    fallback?.click();
    assert.equal(dom.window.document.activeElement, panel.querySelector('.fl-source-link'));
  });

  it('collapses long source lists and expands on demand', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    const evidence = Array.from({ length: 4 }, (_value, index) => ({
      id: `e${index}`,
      sourceType: 'search' as const,
      sourceUrl: `https://example.com/source-${index}`,
      snapshot: `来源标题 ${index}｜来源摘要 ${index}`,
      capturedAt: '2026-12-01T00:00:00.000Z',
    }));

    api.showPanel(item({ evidence }));
    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);

    assert.equal(panel.querySelectorAll('.fl-source.fl-hidden').length, 2, '默认折叠多余来源');
    const more = panel.querySelector('.fl-more') as HTMLButtonElement;
    assert.match(more.textContent ?? '', /展开全部 4 条来源/);

    more.click();
    assert.equal(panel.querySelectorAll('.fl-source.fl-hidden').length, 0);
    assert.equal(panel.querySelector('.fl-more'), null);
  });

  it('keeps the scoped production source first and displays both published figures with links', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    try {
      const panel = api.showPanel(item({
        text: '据中国汽车工业协会统计，2024年我国新能源汽车产量为1316.8万辆。',
        entityType: 'measurement', level: 'gray', reason: '同口径的公开报告与原文数值有差异，请查看原文。',
        evidence: [
          {
            id: 'industry', sourceType: 'official', sourceUrl: 'https://www.miit.gov.cn/report',
            snapshot: '工信部运行报告｜中国汽车工业协会产量 1288.8万辆',
            diff: '原文 1316.8万辆 · 中汽协 1288.8万辆', capturedAt: '',
          },
          {
            id: 'bulletin', sourceType: 'official', sourceUrl: 'https://www.stats.gov.cn/bulletin',
            snapshot: '年度公报｜规模以上工业产量 1316.8万辆',
            diff: '原文 1316.8万辆 · 统计公报 1316.8万辆', capturedAt: '',
          },
        ],
      }));
      assert.match(panel.querySelector('.fl-keyinfo')?.textContent ?? '', /中国汽车工业协会产量\s*1288\.8万辆/);
      assert.match(panel.querySelector('.fl-source')?.textContent ?? '', /规模以上工业产量\s*1316\.8万辆/);
      assert.ok(panel.querySelector('a[href="https://www.miit.gov.cn/report"]'));
      assert.ok(panel.querySelector('a[href="https://www.stats.gov.cn/bulletin"]'));
    } finally {
      dom.window.close();
    }
  });

  it('shows the search query in details and manual search links without filtered noise', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(
      item({
        searchQuery: '四六级 报名时间',
        filteredSources: [
          {
            sourceType: 'search',
            sourceUrl: 'https://news.qq.com/rain/a/1',
            snapshot: '2026年节日一览｜与报名无关的日历内容',
          },
        ],
        filteredSourceCount: 1,
      }),
    );

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.match(panel.textContent ?? '', /检索词：/);
    assert.match(panel.textContent ?? '', /四六级 报名时间/);
    assert.match(panel.textContent ?? '', /手动核对：/);
    assert.match(panel.textContent ?? '', /百度/);

    const links = panel.querySelectorAll('.fl-manual a');
    assert.equal(links.length, 4);
    const companion = Array.from(links).find(link => link.textContent === '360搜索');
    const companionUrl = new URL(companion?.getAttribute('href') ?? '');
    assert.equal(companionUrl.origin, 'https://www.so.com');
    assert.equal(companionUrl.searchParams.get('q'), '四六级 报名时间');
    const firstHref = decodeURIComponent(links[0]?.getAttribute('href') ?? '');
    assert.match(firstHref, /四六级 报名时间/, '手动搜索应使用识别出的场所/主题查询');
    assert.ok(!firstHref.includes('该链接已经失效'), '不应把整句原文塞进搜索框');

    assert.ok(panel.querySelector('.fl-details'), '检索词收进“核验详情”');
    assert.doesNotMatch(panel.textContent ?? '', /不相关结果已隐藏/);
    assert.equal(panel.querySelector('.fl-filtered-toggle'), null, '不再展开不相关结果');
    assert.equal(panel.querySelector('.fl-filtered'), null);
  });

  it('shows a plain-language conclusion instead of a match score', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(item({ level: 'gray', confidence: 0.82, evidence: [] }));

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.match(panel.textContent ?? '', /暂时无法确认这句话是否仍然有效/);
    assert.doesNotMatch(panel.textContent ?? '', /证据强度|置信度/);
  });

  it('uses a softer badge and conclusion when gray still has a source', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(item({ level: 'gray' }));

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.match(panel.textContent ?? '', /待核对/);
    assert.match(panel.textContent ?? '', /找到了相关信息，建议点开核对/);
  });

  it('explains that a privacy-skipped claim was checked locally without offering external search', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    const panel = api.showPanel(item({ level: 'gray', grayReason: 'privacy', evidence: [] }));
    assert.match(panel.querySelector('.fl-conclusion')?.textContent ?? '', /仅在本机处理/);
    assert.equal(panel.querySelector('.fl-manual'), null);
    dom.window.close();
  });

  it('shows the original fact and warns when the source time differs', () => {
    const { dom, api } = loadPage('https://example.com/post', BODY);
    api.showPanel(
      item({
        text: '清平古墟全天开放，10:00—21:00。',
        entityType: 'schedule',
        level: 'gray',
        reason: '以下是找到的相关资料，可点开核对原文。',
        evidence: [
          {
            id: 'evd_src',
            sourceType: 'search',
            sourceUrl: 'https://example.com/park',
            snapshot: '清平古墟开放时间｜每天24小时，门票免费',
            capturedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
    );

    const panel = dom.window.document.getElementById('freshlens-panel');
    assert.ok(panel);
    assert.match(panel.textContent ?? '', /原文关键信息/);
    assert.match(panel.textContent ?? '', /来源时间：24小时/);
    assert.match(panel.textContent ?? '', /可能已变化/);
    assert.ok(panel.querySelector('.fl-correction-box'));
  });
});
