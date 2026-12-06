import { sourcePageKey, sourceTitleKey } from '../../../../core/source-url.ts';
import type { SearchProvider, SearchResult } from './bing-rss.ts';

export interface SogouWechatSearchProviderOptions {
  timeoutMs?: number;
  maxResults?: number;
  /** 相邻两次请求的最小间隔，串行限流，降低触发反爬的概率 */
  minIntervalMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function stripTags(value: string): string {
  return value
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 相对链接（/link?url=...）补全为绝对地址 */
function resolveLink(href: string, base: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

/**
 * 解析搜狗微信搜索结果页（type=2 为公众号文章）。
 * 结果块形如：
 *   <li><div class="txt-box">
 *     <h3><a href="/link?url=...">标题</a></h3>
 *     <p class="txt-info">摘要</p>
 *     <span class="s2">2026-11-30</span>
 *   </div></li>
 */
export function parseSogouWechatHtml(html: string, limit = 8, base = 'https://weixin.sogou.com/'): SearchResult[] {
  if (/antispider|请输入验证码|异常访问/i.test(html)) {
    throw new Error('搜狗微信触发反爬验证（不可用）');
  }

  const results: SearchResult[] = [];
  const seenPages = new Set<string>();
  const seenTitles = new Set<string>();
  for (const match of html.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)) {
    const block = match[1] ?? '';

    const anchor = /<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!anchor) continue;
    const href = (anchor[1] ?? '').replace(/&amp;/g, '&');
    const title = stripTags(anchor[2] ?? '');
    if (!/^https?:\/\/|^\//.test(href) || title.length === 0) continue;

    const snippetMatch = /class="txt-info"[^>]*>([\s\S]*?)<\/p>/.exec(block);
    const snippet = stripTags(snippetMatch?.[1] ?? '').slice(0, 360);
    if (snippet.length === 0) continue;

    const dateMatch = /(\d{4}-\d{2}-\d{2})/.exec(block);
    const url = resolveLink(href, base);

    const pageKey = sourcePageKey(url);
    if (pageKey && seenPages.has(pageKey)) continue;
    const titleKey = sourceTitleKey(title);
    if (titleKey && seenTitles.has(titleKey)) continue;
    seenPages.add(pageKey ?? url);
    if (titleKey) seenTitles.add(titleKey);

    results.push({ title: title.slice(0, 200), url, snippet, publishedAt: dateMatch?.[1] });
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * 搜狗微信搜索：免费抓取公众号文章（本地时效信息的高质量来源）。
 * 反爬较严，默认关闭，需设置 SOGOU_WECHAT=1 显式启用；
 * 请求串行排队且相邻间隔不小于 minIntervalMs。
 */
export class SogouWechatSearchProvider implements SearchProvider {
  private readonly timeoutMs: number;
  private readonly maxResults: number;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private lastRequestAt = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: SogouWechatSearchProviderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.maxResults = options.maxResults ?? 8;
    this.minIntervalMs = options.minIntervalMs ?? 5_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async search(query: string): Promise<SearchResult[]> {
    const run = this.queue.then(() => this.fetchOnce(query));
    // 队列吞掉错误，避免一次失败阻塞后续请求
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async fetchOnce(query: string): Promise<SearchResult[]> {
    const wait = this.lastRequestAt + this.minIntervalMs - this.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastRequestAt = this.now();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = `https://weixin.sogou.com/weixin?type=2&query=${encodeURIComponent(query)}`;
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          accept: 'text/html,application/xhtml+xml',
          'accept-language': 'zh-CN,zh;q=0.9',
        },
      });
      if (!response.ok) throw new Error(`搜狗微信 HTTP ${response.status}`);
      const html = await response.text();
      if (!html.trim()) throw new Error('搜狗微信返回空响应，检索暂不可用');
      return parseSogouWechatHtml(html, this.maxResults);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 从环境读取搜狗微信配置：默认关闭，设置 SOGOU_WECHAT=1（或 true）后启用。
 * 可用 SOGOU_WECHAT_MIN_INTERVAL_MS 调整请求间隔。
 */
export function sogouWechatProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: typeof fetch,
): SogouWechatSearchProvider | undefined {
  const enabled = env.SOGOU_WECHAT?.trim().toLowerCase();
  if (enabled !== '1' && enabled !== 'true') return undefined;

  const minIntervalMs = Number(env.SOGOU_WECHAT_MIN_INTERVAL_MS?.trim());
  return new SogouWechatSearchProvider({
    minIntervalMs: Number.isFinite(minIntervalMs) && minIntervalMs > 0 ? minIntervalMs : undefined,
    fetchImpl,
  });
}
