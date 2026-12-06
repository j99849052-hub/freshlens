/** 同一篇文章被不同站点转载时标题通常一致；用归一化标题做第二重去重。 */
export function sourceTitleKey(title: string | undefined): string | undefined {
  const normalized = (title ?? '')
    .replace(/\s*[-_|｜]\s*(?:微信公众平台|知乎)\s*$/, '')
    .replace(/（作者：[^）]*）/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .toLowerCase();
  return normalized.length >= 12 ? normalized.slice(0, 80) : undefined;
}

/** 同一资料的推广参数和页内锚点不构成另一份证据。保留可能改变页面内容的参数。 */
export function sourcePageKey(value: string): string | undefined {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
  const params = url.searchParams;
  const account = params.get('__biz');
  const article = params.get('mid');
  if (url.hostname === 'mp.weixin.qq.com' && /^\/s\/?$/.test(url.pathname) && account && article) {
    return 'wechat:' + JSON.stringify([account, article, params.get('idx') || '1']);
  }
  for (const name of [...params.keys()]) {
    if (/^(?:utm_.+|fbclid|gclid|msclkid)$/i.test(name)) params.delete(name);
  }
  params.sort();
  const query = params.toString();
  return `${url.host}${url.pathname.replace(/\/$/, '')}${query ? '?' + query : ''}`;
}

export function isSameArticle(source: { url: string; title?: string }, page: { url?: string; title?: string }): boolean {
  const sourceKey = sourcePageKey(source.url);
  if (!sourceKey || !page.url) return false;
  if (sourceKey === sourcePageKey(page.url)) return true;
  const title = sourceTitleKey(source.title);
  return Boolean(title && title === sourceTitleKey(page.title));
}

export function sourceSnapshotTitle(snapshot: string): string {
  return snapshot.split('｜')[0]?.replace(/（(?:\d{4}-\d{2}-\d{2}|周[一二三四五六日天],\s*\d{2}\s*\d{1,2}月)）$/, '') ?? '';
}

/** Keep the public identifiers required to open a WeChat article. */
export function publicWeChatArticleUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  if (!url || url.hostname !== 'mp.weixin.qq.com' || !['https:', 'http:'].includes(url.protocol) ||
      url.username || url.password || url.port || !/^\/s(?:\/[\w-]+)?\/?$/.test(url.pathname)) return undefined;
  if (/^\/s\/?$/.test(url.pathname) && (!url.searchParams.get('__biz') || !url.searchParams.get('mid'))) return undefined;
  for (const key of [...url.searchParams.keys()]) {
    if (!['__biz', 'mid', 'idx', 'sn', 'chksm'].includes(key)) url.searchParams.delete(key);
  }
  url.hash = '';
  return url;
}

export function independentSources<T extends { url: string; title?: string }>(sources: readonly T[]): T[] {
  const publishers = new Set<string>();
  const titles = new Set<string>();
  return sources.filter(source => {
    if (!sourcePageKey(source.url)) return false;
    const url = new URL(source.url);
    const publisher = url.hostname === 'mp.weixin.qq.com'
      ? url.searchParams.get('__biz') ? 'wechat:' + url.searchParams.get('__biz') : undefined
      : url.hostname.replace(/^(?:www|m|mobile|wap)\./, '');
    const title = sourceTitleKey(source.title);
    if (!publisher || publishers.has(publisher) || (title && titles.has(title))) return false;
    publishers.add(publisher);
    if (title) titles.add(title);
    return true;
  });
}
