import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SearchProvider, SearchResult } from './bing-rss.ts';

interface CliPayload {
  ok?: boolean;
  error?: { code?: string; message?: string; action_url?: string };
  Items?: unknown[];
  Data?: { Items?: unknown[] };
  data?: { Items?: unknown[]; items?: unknown[] };
}

export interface CliRunner {
  (binaryPath: string, args: readonly string[], timeoutMs: number): Promise<string>;
}

export interface ZhihuCliSearchProviderOptions {
  binaryPath: string;
  /** global = 全网来源；zhihu = 知乎社区内容 */
  mode?: 'global' | 'zhihu';
  count?: number;
  runner?: CliRunner;
}

export const runCli: CliRunner = (binaryPath, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      binaryPath,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || stdout || error.message).trim();
          reject(new Error(detail || error.message));
          return;
        }
        resolve(String(stdout));
      },
    );
  });

function stripEmphasis(value: string): string {
  return value.replace(/<\/?em>/gi, '').trim();
}

function parseHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function parseZhihuCliResults(stdout: string, limit = 5): SearchResult[] {
  const payload = JSON.parse(stdout) as CliPayload;
  if (payload.ok === false) {
    const code = payload.error?.code ?? 'CLI_ERROR';
    throw new Error(payload.error?.message || code);
  }

  const items =
    payload.Items ??
    payload.Data?.Items ??
    payload.data?.Items ??
    payload.data?.items ??
    [];

  return items.slice(0, limit).flatMap((item) => {
    if (item === null || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const rawTitle = typeof record.Title === 'string' ? record.Title : '';
    const rawUrl = typeof record.Url === 'string' ? record.Url : '';
    const href = parseHttpUrl(rawUrl);
    const title = stripEmphasis(rawTitle).slice(0, 200);
    if (!href || !title) return [];

    const author = typeof record.AuthorName === 'string' ? record.AuthorName.trim().slice(0, 50) : '';
    const snippet =
      typeof record.ContentText === 'string' ? stripEmphasis(record.ContentText).slice(0, 360) : '';

    return [
      {
        title: author ? `${title}（作者：${author}）` : title,
        url: href,
        snippet,
      },
    ];
  });
}

/**
 * 知乎官方 CLI 搜索接入（黑客松技术支持提供）。
 * 复用系统密钥链中的 Access Secret，不把凭证写入代码或日志。
 */
export class ZhihuCliSearchProvider implements SearchProvider {
  private readonly binaryPath: string;
  private readonly mode: 'global' | 'zhihu';
  private readonly count: number;
  private readonly runner: CliRunner;
  private readonly cache = new Map<string, { at: number; results: SearchResult[] }>();
  private disabledReason?: string;

  constructor(options: ZhihuCliSearchProviderOptions) {
    this.binaryPath = options.binaryPath;
    this.mode = options.mode ?? 'global';
    this.count = options.count ?? 5;
    this.runner = options.runner ?? runCli;
  }

  async search(query: string): Promise<SearchResult[]> {
    if (this.disabledReason) {
      throw new Error(this.disabledReason);
    }

    const cached = this.cache.get(query);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
      return cached.results;
    }

    try {
      const stdout = await this.runner(
        this.binaryPath,
        ['search', this.mode, '--query', query, '--count', String(this.count)],
        12_000,
      );
      const results = parseZhihuCliResults(stdout, this.count);
      this.cache.set(query, { at: Date.now(), results });
      return results;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 凭据失效或额度耗尽后本进程内不再重复调用，直接回退 Bing
      if (/AUTH_REQUIRED|INSUFFICIENT|QUOTA|额度|401|403|429/i.test(message)) {
        this.disabledReason = message;
      }
      throw error;
    }
  }
}

/** 读取 CLI 本地凭证状态；不发起业务请求、不消耗额度 */
export async function isZhihuCliAuthenticated(
  binaryPath: string,
  runner: CliRunner = runCli,
): Promise<boolean> {
  try {
    const stdout = await runner(binaryPath, ['auth', 'status'], 5000);
    const payload = JSON.parse(stdout) as {
      ok?: boolean;
      environment_set?: boolean;
      keychain?: string;
    };
    if (payload.ok !== true) return false;
    if (payload.environment_set === true) return true;
    return typeof payload.keychain === 'string' && payload.keychain !== 'not_found';
  } catch {
    return false;
  }
}

/** 默认安装路径：优先显式环境变量，其次 Windows 用户目录 */
export function defaultZhihuCliPath(): string | undefined {
  const fromEnv = process.env.ZHIHU_CLI_PATH?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA;
    if (base) {
      const candidate = join(base, 'ZhihuCLI', 'current', 'zhihu-cli.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}
