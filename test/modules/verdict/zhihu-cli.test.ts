import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ZhihuCliSearchProvider,
  isZhihuCliAuthenticated,
  parseZhihuCliResults,
} from '../../../src/modules/verdict/checkers/index.ts';
import type { CliRunner } from '../../../src/modules/verdict/checkers/index.ts';

const PAYLOAD = JSON.stringify({
  ok: true,
  Data: {
    Items: [
      {
        Title: '<em>四六级</em>报名时间',
        Url: 'https://cet.neea.edu.cn/',
        ContentText: '2026 年下半年报名启动',
        AuthorName: '教育考试院',
      },
      { Title: '非法链接', Url: 'javascript:alert(1)' },
    ],
  },
});

describe('parseZhihuCliResults', () => {
  it('parses official CLI payload and strips markup', () => {
    const results = parseZhihuCliResults(PAYLOAD);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.title, '四六级报名时间（作者：教育考试院）');
    assert.equal(results[0]?.url, 'https://cet.neea.edu.cn/');
    assert.equal(results[0]?.snippet, '2026 年下半年报名启动');
  });

  it('supports lowercase data.items shape', () => {
    const results = parseZhihuCliResults(
      JSON.stringify({ data: { items: [{ Title: '标题', Url: 'https://example.com/a' }] } }),
    );
    assert.equal(results[0]?.title, '标题');
  });

  it('throws the CLI error message', () => {
    assert.throws(
      () => parseZhihuCliResults(JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED', message: '请登录' } })),
      /请登录/,
    );
  });
});

describe('ZhihuCliSearchProvider', () => {
  it('calls the official CLI search command with the expected arguments', async () => {
    let received: string[] = [];
    const runner: CliRunner = async (_binary, args) => {
      received = [...args];
      return PAYLOAD;
    };

    const provider = new ZhihuCliSearchProvider({
      binaryPath: 'zhihu-cli.exe',
      runner,
      count: 5,
    });
    const results = await provider.search('四六级 报名时间');

    assert.deepEqual(received, [
      'search',
      'global',
      '--query',
      '四六级 报名时间',
      '--count',
      '5',
    ]);
    assert.equal(results.length, 1);
  });

  it('uses zhihu mode when configured', async () => {
    let received: string[] = [];
    const runner: CliRunner = async (_binary, args) => {
      received = [...args];
      return JSON.stringify({ ok: true, Items: [] });
    };
    const provider = new ZhihuCliSearchProvider({
      binaryPath: 'zhihu-cli.exe',
      mode: 'zhihu',
      runner,
    });
    await provider.search('Python 3.14');
    assert.equal(received[1], 'zhihu');
  });

  it('propagates AUTH_REQUIRED so callers can fall back', async () => {
    const runner: CliRunner = async () =>
      JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED', message: '请登录知乎开放平台' } });
    const provider = new ZhihuCliSearchProvider({ binaryPath: 'zhihu-cli.exe', runner });
    await assert.rejects(() => provider.search('x'), /请登录知乎开放平台/);
  });

  it('caches identical queries to conserve API quota', async () => {
    let calls = 0;
    const runner: CliRunner = async () => {
      calls += 1;
      return PAYLOAD;
    };
    const provider = new ZhihuCliSearchProvider({ binaryPath: 'zhihu-cli.exe', runner });

    await provider.search('四六级 报名时间');
    await provider.search('四六级 报名时间');
    assert.equal(calls, 1);
  });

  it('stops calling the CLI after a quota or auth failure', async () => {
    let calls = 0;
    const runner: CliRunner = async () => {
      calls += 1;
      throw new Error('{"ok":false,"error":{"code":"QUOTA_EXCEEDED","message":"额度不足"}}');
    };
    const provider = new ZhihuCliSearchProvider({ binaryPath: 'zhihu-cli.exe', runner });

    await assert.rejects(() => provider.search('a'), /额度不足/);
    await assert.rejects(() => provider.search('b'), /额度不足/);
    assert.equal(calls, 1, '失败后不应继续消耗进程调用');
  });
});

describe('isZhihuCliAuthenticated', () => {
  it('treats keychain or environment credentials as configured', async () => {
    assert.equal(
      await isZhihuCliAuthenticated('cli', async () =>
        JSON.stringify({ ok: true, keychain: 'found', environment_set: false }),
      ),
      true,
    );
    assert.equal(
      await isZhihuCliAuthenticated('cli', async () =>
        JSON.stringify({ ok: true, keychain: 'not_found', environment_set: true }),
      ),
      true,
    );
  });

  it('returns false when no credentials or the command fails', async () => {
    assert.equal(
      await isZhihuCliAuthenticated('cli', async () =>
        JSON.stringify({ ok: true, keychain: 'not_found', environment_set: false }),
      ),
      false,
    );
    assert.equal(
      await isZhihuCliAuthenticated('cli', async () => {
        throw new Error('missing binary');
      }),
      false,
    );
  });
});
