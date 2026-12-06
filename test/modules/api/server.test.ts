import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createApiServer } from '../../../src/modules/api/server.ts';
import { makeService } from '../../helpers/fixtures.ts';

const PAGE_TEXT = '官方文档：https://example.com/docs 。\n本课程当前售价 199 元。';

it('protects quota-backed annotation requests from ordinary remote web origins', async () => {
  const guarded = createApiServer({ service: makeService().service, protectSearchQuota: true });
  await new Promise<void>(resolve => guarded.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = guarded.address() as AddressInfo;
    for (const [origin, status] of [
      ['https://example.com', 403],
      ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 200],
    ] as const) {
      const res = await fetch(`http://127.0.0.1:${port}/api/annotate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ url: 'https://www.zhihu.com/question/123', text: PAGE_TEXT }),
      });
      assert.equal(res.status, status);
    }
  } finally {
    await new Promise<void>(resolve => guarded.close(() => resolve()));
  }
});

describe('HTTP API', () => {
  let server: Server;
  let base: string;

  before(async () => {
    const { service } = makeService();
    server = createApiServer({ service });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('responds to health check', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok', layers: [] });
  });

  it('serves the browser demo and the same content script used by the extension', async () => {
    const demo = await fetch(base + '/demo');
    assert.equal(demo.status, 200);
    assert.match(demo.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await demo.text(), /demo-assets\/content-script\.js/);
    const extension = await fetch(base + '/demo/extension');
    assert.match(await extension.text(), /2024年中国新能源汽车产量/);
    const script = await fetch(base + '/demo-assets/content-script.js');
    assert.match(script.headers.get('content-type') ?? '', /javascript/);
    assert.match(await script.text(), /applyAnnotations/);
  });

  it('reports configured verification layers in health check', async () => {
    const layered = createApiServer({
      service: makeService().service,
      layers: ['search:bing-rss', 'semantic:deepseek'],
    });
    await new Promise<void>(resolve => layered.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = layered.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { status: string; layers: string[] };
      assert.equal(body.status, 'ok');
      assert.deepEqual(body.layers, ['search:bing-rss', 'semantic:deepseek']);
    } finally {
      await new Promise<void>(resolve => layered.close(() => resolve()));
    }
  });

  it('reports usage counters', async () => {
    const res = await fetch(`${base}/api/usage`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { searches: number; llmCalls: number };
    assert.equal(body.searches, 0);
    assert.equal(body.llmCalls, 0);
  });

  it('annotates a page', async () => {
    const res = await fetch(`${base}/api/annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://zhihu.com/p/http-1', text: PAGE_TEXT }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { items: Array<{ verdictId: string; level: string }> };
    assert.equal(body.items.length, 2);
    assert.ok(body.items.some((item) => item.level === 'green'));
  });

  it('returns evidence and accepts feedback', async () => {
    const annotate = await fetch(`${base}/api/annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://zhihu.com/p/http-2', text: PAGE_TEXT }),
    });
    const body = (await annotate.json()) as { items: Array<{ entityType: string; verdictId: string }> };
    const linkItem = body.items.find((item) => item.entityType === 'link');
    assert.ok(linkItem);

    const evidenceRes = await fetch(`${base}/api/verdict/${linkItem.verdictId}/evidence`);
    assert.equal(evidenceRes.status, 200);
    const evidence = (await evidenceRes.json()) as { sources: unknown[] };
    assert.equal(evidence.sources.length, 1);

    const feedbackRes = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verdictId: linkItem.verdictId, correction: '链接已失效' }),
    });
    assert.equal(feedbackRes.status, 201);
    const feedback = (await feedbackRes.json()) as { status: string };
    assert.equal(feedback.status, 'pending');
  });

  it('returns 400 on invalid JSON', async () => {
    const res = await fetch(`${base}/api/annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'INVALID_JSON');
  });

  it('returns 400 on missing text', async () => {
    const res = await fetch(`${base}/api/annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://zhihu.com/p/empty' }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'TEXT_REQUIRED');
  });

  it('returns 404 for unknown evidence and unknown routes', async () => {
    const evidenceRes = await fetch(`${base}/api/verdict/vrd_missing/evidence`);
    assert.equal(evidenceRes.status, 404);

    const routeRes = await fetch(`${base}/api/unknown`);
    assert.equal(routeRes.status, 404);
  });

  it('handles CORS preflight', async () => {
    const res = await fetch(`${base}/api/annotate`, { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });

  it('ingests clues for an existing claim', async () => {
    const annotate = await fetch(`${base}/api/annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://zhihu.com/p/http-ingest', text: PAGE_TEXT }),
    });
    const body = (await annotate.json()) as { items: Array<{ entityType: string; claimId: string }> };
    const linkItem = body.items.find((item) => item.entityType === 'link');
    assert.ok(linkItem);

    const res = await fetch(`${base}/api/clues/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        claimId: linkItem.claimId,
        comments: [{ content: '这个链接已经失效了' }],
      }),
    });
    assert.equal(res.status, 200);
    const ingested = (await res.json()) as { added: number; aggregates: unknown[] };
    assert.equal(ingested.added, 1);
    assert.equal(ingested.aggregates.length, 1);

    const missing = await fetch(`${base}/api/clues/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claimId: 'claim_missing', comments: [{ content: '已失效' }] }),
    });
    assert.equal(missing.status, 404);
  });

  it('pre-annotates a batch of pages', async () => {
    const res = await fetch(`${base}/api/pre-annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pages: [
          { url: 'https://zhihu.com/p/batch-1', text: PAGE_TEXT },
          { url: 'https://zhihu.com/p/batch-2', text: PAGE_TEXT },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { results: unknown[] };
    assert.equal(body.results.length, 2);
  });
});
