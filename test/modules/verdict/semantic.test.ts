import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DeepSeekClient,
  DeepSeekSemanticVerifier,
  parseSemanticJson,
  selectRelevantExcerpt,
  SourceVerificationChecker,
} from '../../../src/modules/verdict/checkers/index.ts';
import type { SemanticVerifier } from '../../../src/modules/verdict/checkers/index.ts';
import { createClaim } from '../../../src/core/domain.ts';
import type { Claim, EntityType } from '../../../src/core/types.ts';

const fixedNow = () => new Date('2026-12-01T00:00:00.000Z');
let seq = 0;
const deps = { id: () => String(++seq), clock: fixedNow };

function makeClaim(text: string, entityType: EntityType = 'date'): Claim {
  return createClaim(
    {
      pageId: 'page_1',
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'fp' },
      text,
      entityType,
      assertion: /20\d{2}/.exec(text)?.[0] ?? text,
    },
    deps,
  );
}

function officialProvider(title: string, url: string, snippet: string) {
  return {
    async search() {
      return [{ title, url, snippet }];
    },
  };
}

describe('selectRelevantExcerpt', () => {
  it('keeps the key sentence when it appears after the first 400 characters', () => {
    const filler = '这是一段与问题无关的背景介绍。'.repeat(40);
    const snippet = `${filler}开放时间为每天6:00至23:00，免费入园。${'补充说明。'.repeat(20)}`;
    const excerpt = selectRelevantExcerpt(snippet, '深圳湾公园 开放时间 免费', 400);
    assert.ok(excerpt.length <= 400);
    assert.match(excerpt, /6:00至23:00/);
  });

  it('falls back to the beginning when nothing matches', () => {
    const text = '完全无关的内容。'.repeat(100);
    const excerpt = selectRelevantExcerpt(text, '深圳湾公园', 80);
    assert.equal(excerpt, text.slice(0, 80));
  });
});

describe('parseSemanticJson', () => {
  it('parses plain and fenced JSON', () => {
    const plain = parseSemanticJson('{"relation":"supports","confidence":0.8,"reason":"一致"}');
    assert.deepEqual(plain, { relation: 'supports', confidence: 0.8, reason: '一致' });

    const fenced = parseSemanticJson(
      '```json\n{"relation":"contradicts","confidence":0.9,"reason":"日期已变"}\n```',
    );
    assert.equal(fenced?.relation, 'contradicts');
  });

  it('rejects invalid relation, confidence or missing reason', () => {
    assert.equal(parseSemanticJson('{"relation":"maybe","confidence":0.8,"reason":"x"}'), undefined);
    assert.equal(parseSemanticJson('{"relation":"supports","confidence":2,"reason":"x"}'), undefined);
    assert.equal(parseSemanticJson('{"relation":"supports","confidence":0.8,"reason":""}'), undefined);
    assert.equal(parseSemanticJson('not json'), undefined);
  });
});

describe('DeepSeekSemanticVerifier', () => {
  const input = {
    claimText: '2026年下半年的报名已经开始了。',
    assertion: '2026年',
    currentDate: '2026-12-01',
    sources: [{ title: '2026年下半年报名启动', url: 'https://cet.neea.edu.cn/', snippet: '报名已启动' }],
  };

  it('calls the API and parses the result', async () => {
    let requested = '';
    const fetchImpl = (async (url: string | URL | Request) => {
      requested = String(url);
      return {
        ok: true,
        json: async () => ({
          choices: [
            { message: { content: '{"relation":"supports","confidence":0.86,"reason":"官方通知报名已启动"}' } },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    const verifier = new DeepSeekSemanticVerifier(
      new DeepSeekClient({ apiKey: 'test-key', fetchImpl }),
    );
    const result = await verifier.verify(input);

    assert.match(requested, /api\.deepseek\.com\/chat\/completions/);
    assert.deepEqual(result, {
      relation: 'supports',
      confidence: 0.86,
      reason: '官方通知报名已启动',
    });
  });

  it('returns undefined on API failure or malformed output', async () => {
    const failing = (async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch;
    const verifier = new DeepSeekSemanticVerifier(
      new DeepSeekClient({ apiKey: 'test-key', fetchImpl: failing }),
    );
    assert.equal(await verifier.verify(input), undefined);

    const malformed = (async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '我觉得一致' } }] }),
    })) as unknown as typeof fetch;
    const verifier2 = new DeepSeekSemanticVerifier(
      new DeepSeekClient({ apiKey: 'test-key', fetchImpl: malformed }),
    );
    assert.equal(await verifier2.verify(input), undefined);
  });

  it('caches identical claim and sources', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"relation":"supports","confidence":0.8,"reason":"一致"}' } }],
        }),
      };
    }) as unknown as typeof fetch;

    const verifier = new DeepSeekSemanticVerifier(
      new DeepSeekClient({ apiKey: 'test-key', fetchImpl }),
    );
    await verifier.verify(input);
    await verifier.verify(input);
    assert.equal(calls, 1);
    await verifier.verify({ ...input, assertion: '不同的事实' });
    await verifier.verify({ ...input, currentDate: '2026-12-06' });
    await verifier.verify({ ...input, sources: input.sources.map(source => ({ ...source, snippet: '原网页内容已更新' })) });
    assert.equal(calls, 4, '同一网址的断言、核对日期或来源正文变动后重新核对');
  });

  it('slims the request: title + relevant excerpt + date, no redundant assertion or URL', async () => {
    let userContent = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      userContent = body.messages.find((message) => message.role === 'user')?.content ?? '';
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"relation":"supports","confidence":0.8,"reason":"一致"}' } }],
        }),
      };
    }) as unknown as typeof fetch;

    const filler = '这是一段与主题无关的背景介绍。'.repeat(30);
    const longSnippet = `${filler}四六级报名工作已经启动，请考生按时完成注册。`;
    const verifier = new DeepSeekSemanticVerifier(
      new DeepSeekClient({ apiKey: 'test-key', fetchImpl }),
    );
    await verifier.verify({
      claimText: '2026年下半年的报名已经开始了。',
      assertion: '2026年', // 已包含在句子里，不应重复发送
      currentDate: '2026-12-01',
      sources: [{ title: '2026年下半年报名启动'.repeat(10), url: 'https://cet.neea.edu.cn/very/long/path', snippet: longSnippet }],
    });

    assert.match(userContent, /当前日期：2026-12-01/);
    assert.match(userContent, /标题：2026年下半年报名启动/);
    assert.ok(userContent.includes('报名工作已经启动'), '相关段落应保留');
    assert.ok(!userContent.includes('原文断言'), '断言与句子重复时不应单独发送');
    assert.ok(!userContent.includes('https://'), 'URL 不应占用请求 token');
    assert.ok(!userContent.includes('背景介绍'.repeat(5)), '无关段落应被裁剪');
    assert.ok(userContent.length < 300, `请求体应保持精简，实际 ${userContent.length}`);
  });

  it('keeps the assertion line when it carries information beyond the sentence', async () => {
    let userContent = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      userContent = body.messages.find((message) => message.role === 'user')?.content ?? '';
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"relation":"supports","confidence":0.8,"reason":"一致"}' } }],
        }),
      };
    }) as unknown as typeof fetch;

    const verifier = new DeepSeekSemanticVerifier(
      new DeepSeekClient({ apiKey: 'test-key', fetchImpl }),
    );
    await verifier.verify({
      claimText: 'Python 已更新至最新版本。',
      assertion: '3.14.0',
      currentDate: '2026-12-01',
      sources: [{ title: 'Python 3.14.0 发布', url: 'https://python.org/', snippet: 'Python 3.14.0 正式发布。' }],
    });

    assert.match(userContent, /原文断言：3\.14\.0/);
  });

  it('sends each source publish date so the model can weigh stale evidence', async () => {
    let userContent = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      userContent = body.messages.find((message) => message.role === 'user')?.content ?? '';
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"relation":"supports","confidence":0.8,"reason":"一致"}' } }],
        }),
      };
    }) as unknown as typeof fetch;

    const verifier = new DeepSeekSemanticVerifier(
      new DeepSeekClient({ apiKey: 'test-key', fetchImpl }),
    );
    await verifier.verify({
      claimText: '深圳湾公园开放时间 6:00—23:00。',
      assertion: '6:00',
      currentDate: '2026-12-01',
      sources: [
        { title: '深圳湾公园开放时间', snippet: '开放时间 6:00—23:00。', publishedAt: '2026-11-20T08:00:00Z' },
        { title: '旧攻略', snippet: '开放时间 6:00—23:00。', publishedAt: '2020-01-01T00:00:00Z' },
        { title: '无日期来源', snippet: '开放时间 6:00—23:00。' },
      ],
    });

    assert.match(userContent, /日期：2026-11-20/);
    assert.match(userContent, /日期：2020-01-01/);
    // 无日期来源不应伪造日期行（行首锚定，避免把「当前日期」计入）
    const dateLines = userContent.match(/^日期：[0-9-]+/gm) ?? [];
    assert.equal(dateLines.length, 2, '只有两个来源提供了日期');
  });
});

describe('SourceVerificationChecker with semantic verifier', () => {
  const official = {
    title: '关于2026年下半年全国大学英语四、六级考试报名的通知-某大学教务处',
    url: 'https://jwc.example.edu.cn/info/1.htm',
    snippet: '2026年下半年四六级报名工作已经启动，请考生按时完成注册。',
  };

  function checker(semanticVerifier: SemanticVerifier) {
    return new SourceVerificationChecker({
      search: officialProvider(official.title, official.url, official.snippet),
      semanticVerifier,
      now: fixedNow,
    });
  }

  it('marks green when the model says the official source supports the claim', async () => {
    const outcome = await checker({
      async verify() {
        return { relation: 'supports', confidence: 0.86, reason: '官方通知报名已启动' };
      },
    }).check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'green');
    assert.match(outcome.reason, /官方来源与原文一致/);
    assert.equal(outcome.evidences?.[0]?.sourceType, 'official');
  });

  it('marks red for a time-bound contradiction', async () => {
    const outcome = await checker({
      async verify() {
        return { relation: 'contradicts', confidence: 0.9, reason: '官方报名时间为9月20日，原文为9月18日' };
      },
    }).check(makeClaim('2026年下半年的报名已经开始了，9月18日开始。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });

    assert.equal(outcome.level, 'red');
    assert.match(outcome.reason, /不一致/);
  });

  it('marks orange for a non-time-bound contradiction', async () => {
    const venueChecker = new SourceVerificationChecker({
      search: officialProvider(
        '深圳人才公园门票与停车说明-深圳市城市管理和综合执法局',
        'https://cgj.sz.gov.cn/xwzx/tzgg/a.htm',
        '深圳人才公园门票免费，但停车场需提前预约。',
      ),
      semanticVerifier: {
        async verify() {
          return { relation: 'contradicts', confidence: 0.8, reason: '官方说明停车需要预约' };
        },
      },
      now: fixedNow,
    });

    const outcome = await venueChecker.check(makeClaim('门票免费免预约。', 'price'), {
      pageTitle: '深圳人才公园灯光秀攻略',
    });

    assert.equal(outcome.level, 'orange');
  });

  it('passes each source publish date to the semantic verifier', async () => {
    let received: Array<{ publishedAt?: string }> = [];
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          return [
            {
              title: '深圳湾公园开放时间 6:00-23:00',
              url: 'https://a.example.com/park',
              snippet: '深圳湾公园开放时间为 6:00—23:00。',
              publishedAt: '2026-11-02',
            },
            {
              title: '深圳湾公园游玩攻略',
              url: 'https://b.example.com/park',
              snippet: '深圳湾公园 6:00—23:00 开放，滨海绿道很长。',
              publishedAt: '2026-11-20',
            },
          ];
        },
      },
      semanticVerifier: {
        async verify(input) {
          received = input.sources;
          return { relation: 'supports', confidence: 0.8, reason: '多个攻略对开放时间描述一致' };
        },
      },
      now: fixedNow,
    });

    await checker.check(makeClaim('深圳湾公园开放时间 6:00—23:00。', 'schedule'), {
      pageTitle: '2026 深圳免费漫游清单',
    });

    assert.deepEqual(received.map((source) => source.publishedAt), ['2026-11-02', '2026-11-20']);
  });

  it('does not call the model when there is no official source', async () => {
    let called = false;
    const verifier: SemanticVerifier = {
      async verify() {
        called = true;
        return { relation: 'supports', confidence: 0.8, reason: 'x' };
      },
    };
    const empty = new SourceVerificationChecker({
      search: { async search() { return []; } },
      semanticVerifier: verifier,
      now: fixedNow,
    });

    const outcome = await empty.check(makeClaim('2026年下半年的报名已经开始了。'), {
      pageTitle: '2026年下半年四六级报名流程',
    });
    assert.notEqual(outcome.level, 'green');
    assert.equal(called, false);
  });

  it('uses the model on multiple non-official sources when no official source exists', async () => {
    let called = false;
    const verifier: SemanticVerifier = {
      async verify() {
        called = true;
        return { relation: 'supports', confidence: 0.8, reason: '多个攻略对开放时间描述一致' };
      },
    };
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          return [
            {
              title: '深圳湾公园开放时间 6:00-23:00',
              url: 'https://a.example.com/park',
              snippet: '深圳湾公园开放时间为 6:00—23:00。',
              publishedAt: '2026-11-02',
            },
            {
              title: '深圳湾公园游玩攻略',
              url: 'https://b.example.com/park',
              snippet: '深圳湾公园 6:00—23:00 开放，滨海绿道很长。',
              publishedAt: '2026-11-20',
            },
          ];
        },
      },
      semanticVerifier: verifier,
      now: fixedNow,
    });

    const outcome = await checker.check(makeClaim('深圳湾公园开放时间 6:00—23:00。', 'schedule'), {
      pageTitle: '2026 深圳免费漫游清单',
    });

    assert.equal(called, true);
    assert.equal(outcome.level, 'green');
    assert.match(outcome.reason, /非官方/);
    assert.ok(outcome.evidences?.every((evidence) => evidence.sourceType === 'search'));
  });

  it('keeps undated non-official consensus gray instead of treating it as fresh', async () => {
    let called = false;
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          return [
            {
              title: '深圳湾公园开放时间 6:00-23:00',
              url: 'https://a.example.com/park',
              snippet: '深圳湾公园开放时间为 6:00—23:00。',
            },
            {
              title: '深圳湾公园游玩攻略',
              url: 'https://b.example.com/park',
              snippet: '深圳湾公园 6:00—23:00 开放，滨海绿道很长。',
            },
          ];
        },
      },
      semanticVerifier: {
        async verify() {
          called = true;
          return { relation: 'supports', confidence: 0.8, reason: '多个攻略对开放时间描述一致' };
        },
      },
      now: fixedNow,
    });

    const outcome = await checker.check(makeClaim('深圳湾公园开放时间 6:00—23:00。', 'schedule'), {
      pageTitle: '2026 深圳免费漫游清单',
    });

    // 无发布日期的来源无法证明内容仍然适用：即使模型核验一致也保持灰，不判绿。
    assert.equal(called, true);
    assert.notEqual(outcome.level, 'green');
  });

  it('keeps gray with a warning when non-official sources contradict', async () => {
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          return [
            {
              title: '深圳湾公园开放时间调整公告',
              url: 'https://a.example.com/park',
              snippet: '深圳湾公园自 2026 年起调整为 7:00—22:00 开放。',
            },
            {
              title: '深圳湾公园最新游玩攻略',
              url: 'https://b.example.com/park',
              snippet: '深圳湾公园目前开放时间为 7:00—22:00。',
            },
          ];
        },
      },
      semanticVerifier: {
        async verify() {
          return { relation: 'contradicts', confidence: 0.85, reason: '来源显示开放时间已改为 7:00—22:00' };
        },
      },
      now: fixedNow,
    });

    const outcome = await checker.check(makeClaim('深圳湾公园开放时间 6:00—23:00。', 'schedule'), {
      pageTitle: '2026 深圳免费漫游清单',
    });

    assert.equal(outcome.level, 'gray');
    assert.match(outcome.reason, /可能已变化/);
    assert.ok((outcome.evidences?.length ?? 0) >= 2);
  });

  it('does not call the model with only one non-official source', async () => {
    let called = false;
    const checker = new SourceVerificationChecker({
      search: {
        async search() {
          return [
            {
              title: '深圳湾公园开放时间',
              url: 'https://a.example.com/park',
              snippet: '深圳湾公园 6:00—23:00 开放。',
            },
          ];
        },
      },
      semanticVerifier: {
        async verify() {
          called = true;
          return { relation: 'supports', confidence: 0.9, reason: 'x' };
        },
      },
      now: fixedNow,
    });

    const outcome = await checker.check(makeClaim('深圳湾公园开放时间 6:00—23:00。', 'schedule'), {
      pageTitle: '2026 深圳免费漫游清单',
    });

    assert.equal(called, false);
    assert.notEqual(outcome.level, 'green');
  });
});
