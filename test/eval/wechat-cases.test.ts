import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { AnnotationService } from '../../src/modules/api/annotation-service.ts';
import { ExtractionEngine } from '../../src/modules/extraction/index.ts';
import { createInMemoryStore } from '../../src/modules/storage/index.ts';
import { VerdictEngine } from '../../src/modules/verdict/index.ts';
import type { Checker, ClaimContext } from '../../src/modules/verdict/index.ts';
import { buildOfficialQuery } from '../../src/modules/verdict/checkers/index.ts';
import { createSeqId, fixedClock } from '../helpers/fixtures.ts';
import type { AnnotationItem } from '../../src/modules/api/types.ts';

const extraction = new ExtractionEngine();

describe('WeChat article regression cases', () => {
  it('does not mark narrative/meta sentences as facts', async () => {
    const narrative = await extraction.extract({
      pageId: 'wechat_intro',
      text: '全文附上点位、交通、亮点、收藏这篇，跟着这份清单去遇见2026年来的浪漫风景。\n都写了出口、步行距离和开放时间，可以直接照着走。',
    });
    assert.equal(narrative.claims.length, 0);
  });

  it('keeps the concrete date range and transit facts', async () => {
    const result = await extraction.extract({
      pageId: 'wechat_facts',
      text: '展期：11月20日—2027年1月10日\n交通：地铁1/3号线 体育西路站B出口\n街区全天开放，铺子展馆多10:00—21:00。',
    });
    const date = result.claims.find((claim) => claim.entityType === 'date');
    const transit = result.claims.find((claim) => claim.entityType === 'transit');
    const schedule = result.claims.find((claim) => claim.entityType === 'schedule');
    assert.ok(date, '应识别展期');
    assert.match(date.assertion, /11月20日.*2027年1月10日/);
    assert.ok(transit, '应识别地铁出口');
    assert.ok(schedule, '应识别开放时间');
  });

  it('infers the nearest venue heading for a short fact', async () => {
    const contexts: Array<ClaimContext | undefined> = [];
    const capture: Checker = {
      name: 'capture',
      entityTypes: ['date'],
      async check(_claim, context) {
        contexts.push(context);
        return { level: 'gray', confidence: 0.4, reason: '测试' };
      },
    };
    const engine = new VerdictEngine({ deps: { id: createSeqId(), clock: fixedClock } }).register(capture);
    const service = new AnnotationService({ store: createInMemoryStore(), engine });
    await service.annotate({
      url: 'https://mp.weixin.qq.com/s/xmas',
      title: '广州这7处圣诞点位，请收好',
      text: '🏛 天河·天环广场\n地址：天河区天河路218号\n展期：11月20日—2027年1月10日',
    });
    assert.ok(contexts[0]?.sectionHeading?.includes('天环广场'));
  });

  it('builds a venue-scoped query instead of using the whole introduction', async () => {
    const result = await extraction.extract({ pageId: 'p', text: '展期：11月20日—2027年1月10日' });
    const claim = result.claims.find((item) => item.entityType === 'date');
    assert.ok(claim);
    const query = buildOfficialQuery(claim, {
      pageTitle: '圣诞氛围组已到位！广州这7处圣诞点位，请收好',
      sectionHeading: '天河·天环广场',
    });
    assert.match(query.webQuery, /天环广场/);
    assert.match(query.webQuery, /11月20日/);
    assert.doesNotMatch(query.webQuery, /跟着这份清单|全文附上/);
  });
});

describe('WeChat panel content', () => {
  const CONTENT_SCRIPT = readFileSync(
    new URL('../../extension/content/content-script.js', import.meta.url),
    'utf8',
  );

  function loadPanel() {
    const dom = new JSDOM('<!doctype html><html><body><p>占位正文。</p></body></html>', {
      url: 'https://mp.weixin.qq.com/s/xmas',
      runScripts: 'dangerously',
    });
    dom.window.eval(CONTENT_SCRIPT);
    const api = (dom.window as unknown as { FreshLens: { showPanel(item: AnnotationItem, options?: { requestFeedback(id: string, text: string): Promise<{ ok: boolean }> }): HTMLElement } }).FreshLens;
    return { dom, api };
  }

  const grayItem: AnnotationItem = {
    claimId: 'claim_1',
    verdictId: 'vrd_1',
    anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
    text: '展期：11月20日—2027年1月10日',
    entityType: 'date',
    level: 'gray',
    confidence: 0.2,
    reason: '暂时没有找到与这句话直接相关的最新来源。',
    visible: true,
    evidence: [],
    needsRecheck: false,
    searchQuery: '天河天环广场 11月20日 2027年1月10日',
    filteredSourceCount: 7,
  };

  it('shows a plain conclusion and hides internal filter/debug noise', () => {
    const { api } = loadPanel();
    const panel = api.showPanel(grayItem);
    assert.match(panel.textContent ?? '', /暂时无法确认这句话是否仍然有效/);
    assert.match(panel.textContent ?? '', /手动核对/);
    assert.match(panel.textContent ?? '', /核验详情/);
    assert.doesNotMatch(panel.textContent ?? '', /历史事实|另有 7 条|不相关结果已隐藏/);
    assert.doesNotMatch(panel.textContent ?? '', /证据强度/);
  });

  it('keeps failed corrections for retry and clears only after acknowledgement', async () => {
    const { api } = loadPanel();
    let attempts = 0;
    const panel = api.showPanel(grayItem, { async requestFeedback() { return { ok: ++attempts === 2 }; } });
    assert.match(panel.textContent ?? '', /下次刷新重新核验/);
    const textarea = panel.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = '这个展期已经变了';
    const button = panel.querySelector('.fl-submit') as HTMLButtonElement;
    button.click();
    button.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(attempts, 1);
    assert.equal(textarea.value, '这个展期已经变了');
    assert.match(panel.textContent ?? '', /提交失败/);
    button.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(textarea.value, '');
    assert.match(panel.textContent ?? '', /已收到纠错/);
    assert.ok(panel.classList.contains('fl-open'), '提交后保留面板并给出反馈');
  });
});
