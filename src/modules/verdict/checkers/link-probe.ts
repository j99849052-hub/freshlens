import type { Claim } from '../../../core/types.ts';
import type { CheckOutcome, Checker } from '../types.ts';

export type LinkProber = (url: string) => Promise<number>;

export interface LinkProbeCheckerOptions {
  probe: LinkProber;
  entityTypes?: readonly Claim['entityType'][];
}

const URL_PATTERN = /https?:\/\/[^\s，。；、）)】"'`]+/i;

export function extractUrl(text: string): string | undefined {
  return text.match(URL_PATTERN)?.[0];
}

/**
 * 链接实测核验器：对链接做真实探测，按 HTTP 状态给出判定。
 * 只有实测结果可作为判据，符合「实测通道」要求。
 */
export class LinkProbeChecker implements Checker {
  readonly name = 'link-probe';
  readonly entityTypes: readonly Claim['entityType'][];
  private readonly probe: LinkProber;

  constructor(options: LinkProbeCheckerOptions) {
    this.probe = options.probe;
    this.entityTypes = options.entityTypes ?? ['link'];
  }

  async check(claim: Claim): Promise<CheckOutcome | null> {
    const url = extractUrl(claim.assertion) ?? extractUrl(claim.text);
    if (!url) {
      return { level: 'gray', confidence: 0.2, reason: '未在事实点中找到可探测链接' };
    }

    let status: number;
    try {
      status = await this.probe(url);
    } catch {
      return {
        level: 'gray',
        confidence: 0.2,
        reason: '链接探测失败（网络错误或超时）',
        evidence: { sourceType: 'measurement', sourceUrl: url, snapshot: 'probe error' },
      };
    }

    if (status >= 200 && status < 400) {
      return {
        level: 'green',
        confidence: 0.9,
        reason: `链接可访问（HTTP ${status}）`,
        evidence: { sourceType: 'measurement', sourceUrl: url, snapshot: `HTTP ${status}` },
      };
    }

    if (status === 404 || status === 410) {
      return {
        level: 'red',
        confidence: 0.95,
        reason: `链接已失效（HTTP ${status}）`,
        evidence: { sourceType: 'measurement', sourceUrl: url, snapshot: `HTTP ${status}` },
      };
    }

    if (status === 401 || status === 403 || status === 429) {
      return {
        level: 'gray',
        confidence: 0.35,
        reason: `网站拒绝自动访问（HTTP ${status}），可能是反爬或需要登录；链接本身未必失效，请点“查看来源”手动确认`,
        evidence: { sourceType: 'measurement', sourceUrl: url, snapshot: `HTTP ${status}（拒绝自动访问）` },
      };
    }

    return {
      level: 'gray',
      confidence: 0.3,
      reason: `链接返回 ${status}，无法确认是否仍然有效`,
      evidence: { sourceType: 'measurement', sourceUrl: url, snapshot: `HTTP ${status}` },
    };
  }
}

const BROWSER_HEADERS: Record<string, string> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

/** 默认探测实现：GET 优先（带浏览器 UA），405/501 回退 HEAD */
export function createFetchProber(fetchImpl: typeof fetch = fetch, timeoutMs = 6000): LinkProber {
  return async (url: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        headers: BROWSER_HEADERS,
        signal: controller.signal,
      });
      if (response.status === 405 || response.status === 501) {
        response = await fetchImpl(url, {
          method: 'HEAD',
          redirect: 'follow',
          headers: BROWSER_HEADERS,
          signal: controller.signal,
        });
      }
      return response.status;
    } finally {
      clearTimeout(timer);
    }
  };
}
