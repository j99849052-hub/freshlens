import { lookupPage, requestPage, resolvePageAddress, type LookupPage } from './public-page-request.ts';

export interface PageTextFetcherOptions {
  timeoutMs?: number;
  /** 每个页面最多提取的正文长度（字符） */
  maxChars?: number;
  fetchImpl?: typeof fetch;
  resolveAddresses?: LookupPage;
  /** 可选的 Jina Reader 密钥：直接抓取失败（反爬/非 HTML）时走 r.jina.ai */
  jinaApiKey?: string;
}

const SKIP_TAGS = /<(script|style|noscript|template|svg|head)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi;

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d{1,5});/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]{1,5});/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

/** 把 HTML 剥离成正文文本：去掉脚本/样式/导航类标签，保留可读文字 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(SKIP_TAGS, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/(?:p|div|li|tr|section|article|h[1-6]|blockquote|table)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/** 抓取候选来源页面的正文文本；任何失败都返回 undefined，绝不影响主流程 */
export async function fetchPageText(
  url: string,
  options: PageTextFetcherOptions = {},
): Promise<string | undefined> {
  const maxChars = options.maxChars ?? 12_000;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  const resolve = options.resolveAddresses ?? lookupPage;
  const baseHeaders = {
    'user-agent': 'Mozilla/5.0 (compatible; FreshLens/0.7)',
    'accept-encoding': 'identity',
  };
  const connect = async (target: URL, headers: Record<string, string>) => {
    const address = await resolvePageAddress(target, resolve, signal);
    // A failed connection may fall back to Jina. A rejected destination never does.
    try {
      return options.fetchImpl
        ? await options.fetchImpl(target.href, { signal, headers, redirect: 'manual' })
        : await requestPage(target, address, headers, signal);
    } catch {
      return undefined;
    }
  };
  try {
    let target = new URL(url);
    target.hash = '';
    for (let hop = 0; hop <= 3; hop += 1) {
      const response = await connect(target, { ...baseHeaders, accept: 'text/html,text/plain' });
      if (response && [301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location || hop === 3) return undefined;
        const next = new URL(location, target);
        // 重定向 Location 可能带锚点（#section）：锚点不标识不同页面，且会污染后续 Jina 兜底 URL。
        next.hash = '';
        if (target.protocol === 'https:' && next.protocol !== 'https:') return undefined;
        target = next;
        continue;
      }
      if (response?.ok && /^(?:text\/(?:html|plain)|application\/xhtml\+xml)(?:\s*;|$)/i.test(
        response.headers.get('content-type') ?? '',
      )) {
        const text = htmlToText(await response.text());
        if (text) return text.slice(0, maxChars);
      } else {
        await response?.body?.cancel();
      }
      break;
    }

    const jinaKey = options.jinaApiKey?.trim();
    if (!jinaKey) return undefined;
    const jina = await connect(new URL(`https://r.jina.ai/${target.href}`), {
      ...baseHeaders, accept: 'text/plain', authorization: `Bearer ${jinaKey}`,
    });
    if (!jina?.ok) {
      await jina?.body?.cancel();
      return undefined;
    }
    return (await jina.text()).slice(0, maxChars) || undefined;
  } catch {
    return undefined;
  }
}

export interface PageTextCacheOptions extends PageTextFetcherOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * 带短期缓存的正文抓取器：同一 URL 在 TTL 内只抓一次，
 * 供 SourceVerificationChecker 对高置信候选做“正文级”数字/日期比对。
 */
export function createPageTextFetcher(options: PageTextCacheOptions = {}) {
  const ttlMs = options.ttlMs ?? 30 * 60_000;
  const maxEntries = options.maxEntries ?? 100;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; text: string | undefined }>();

  return async (url: string): Promise<string | undefined> => {
    const hit = cache.get(url);
    if (hit && now() - hit.at < ttlMs) return hit.text;
    const text = await fetchPageText(url, options);
    // 失败（undefined）不缓存：瞬时网络问题在下一次核验时可以重试
    if (text !== undefined) {
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(url, { at: now(), text });
    }
    return text;
  };
}

/** 从环境变量构造正文抓取器（Jina 可选），供 server 接线使用 */
export function pageTextFetcherFromEnv(
  env: Record<string, string | undefined> = process.env,
): (url: string) => Promise<string | undefined> {
  return createPageTextFetcher({ jinaApiKey: env.JINA_API_KEY?.trim() });
}
