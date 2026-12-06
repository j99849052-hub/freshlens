import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const ROOT = new URL('../../extension/', import.meta.url);
const SW_SOURCE = readFileSync(new URL('background/service-worker.js', ROOT), 'utf8');

interface FreshLensSW {
  API_BASE: string;
  annotate(payload: unknown, fetchImpl?: typeof fetch): Promise<unknown>;
  sendFeedback(payload: unknown, fetchImpl?: typeof fetch): Promise<unknown>;
}

function loadServiceWorker(): FreshLensSW {
  const scope: { FreshLensSW?: FreshLensSW } = {};
  // 以经典脚本方式执行，模拟 Service Worker 全局作用域
  new Function('globalThis', SW_SOURCE)(scope);
  assert.ok(scope.FreshLensSW);
  return scope.FreshLensSW;
}

interface CapturedRequest {
  url: string;
  init: RequestInit;
}

function fakeFetch(status: number, body: unknown): { fetch: typeof fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    };
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

describe('service worker', () => {
  it('posts annotation payload to the annotate endpoint', async () => {
    const sw = loadServiceWorker();
    const { fetch: impl, calls } = fakeFetch(200, { items: [] });

    const payload = { url: 'https://zhihu.com/p/1', text: '正文' };
    const result = await sw.annotate(payload, impl);

    assert.deepEqual(result, { items: [] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'http://localhost:8787/api/annotate');
    assert.equal(calls[0]?.init.method, 'POST');
    assert.equal(
      (calls[0]?.init.headers as Record<string, string>)['content-type'],
      'application/json',
    );
    assert.equal(calls[0]?.init.body, JSON.stringify(payload));
  });

  it('throws when annotate endpoint fails', async () => {
    const sw = loadServiceWorker();
    const { fetch: impl } = fakeFetch(500, {});
    await assert.rejects(() => sw.annotate({ url: 'x', text: 'y' }, impl), /标注接口返回 500/);
  });

  it('posts feedback to the feedback endpoint', async () => {
    const sw = loadServiceWorker();
    const { fetch: impl, calls } = fakeFetch(201, { id: 'fbk_1', status: 'pending' });

    const payload = { verdictId: 'vrd_1', correction: '链接还能打开' };
    const result = await sw.sendFeedback(payload, impl);

    assert.deepEqual(result, { id: 'fbk_1', status: 'pending' });
    assert.equal(calls[0]?.url, 'http://localhost:8787/api/feedback');
    assert.equal(calls[0]?.init.body, JSON.stringify(payload));
  });

  it('uses the API base configured in storage', async () => {
    const scope = globalThis as { chrome?: unknown };
    const previous = scope.chrome;
    scope.chrome = {
      storage: {
        local: {
          get(_defaults: unknown, callback: (settings: object) => void) {
            callback({ apiBase: 'http://127.0.0.1:9999' });
          },
        },
      },
    };
    try {
      const sw = loadServiceWorker();
      const { fetch: impl, calls } = fakeFetch(200, { items: [] });
      await sw.annotate({ url: 'https://x.com', text: '正文' }, impl);
      assert.equal(calls[0]?.url, 'http://127.0.0.1:9999/api/annotate');
    } finally {
      scope.chrome = previous;
    }
  });

  it('throws when feedback endpoint fails', async () => {
    const sw = loadServiceWorker();
    const { fetch: impl } = fakeFetch(400, {});
    await assert.rejects(() => sw.sendFeedback({ verdictId: 'x', correction: 'y' }, impl), /反馈接口返回 400/);
  });
});

describe('manifest', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('manifest.json', ROOT), 'utf8'),
  ) as {
    manifest_version: number;
    background: { service_worker: string };
    content_scripts: Array<{ js: string[]; css: string[]; matches: string[] }>;
    action: { default_popup: string };
    host_permissions: string[];
  };

  it('targets MV3 with a service worker', () => {
    assert.equal(manifest.manifest_version, 3);
    assert.ok(existsSync(new URL(manifest.background.service_worker, ROOT)));
  });

  it('declares content script assets that exist', () => {
    const entry = manifest.content_scripts[0];
    assert.ok(entry);
    for (const file of [...entry.js, ...entry.css]) {
      assert.ok(existsSync(new URL(file, ROOT)), `缺少文件: ${file}`);
    }
    assert.deepEqual(entry.matches, ['<all_urls>']);
  });

  it('declares popup and local API host permissions', () => {
    assert.ok(existsSync(new URL(manifest.action.default_popup, ROOT)));
    assert.ok(manifest.host_permissions.some((permission) => permission.includes('localhost:8787')));
  });
});
