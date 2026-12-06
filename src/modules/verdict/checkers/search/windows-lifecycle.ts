import type { SearchResult } from './bing-rss.ts';

export interface WindowsLifecycleClaim {
  version: '10' | '11';
  release?: string;
}

const WINDOWS_VERSION = /\bWindows\s*(10|11)\b/gi;
const LIFECYCLE = /(?:停止|终止|结束)(?:常规|安全)?(?:更新|支持|维护)|不再(?:提供|收到|接收)(?:任何|安全)*(?:更新|支持)|(?:更新|支持|维护)(?:将|已|即将)?(?:结束|终止)|停更|end of (?:support|updates|servicing|life)/i;
const WINDOWS_MAINTENANCE = /(?:停止|终止|结束)\s*对\s*Windows\s*(?:10|11)(?:\s*操作系统|\s*系统)?\s*的\s*(?:常规|安全)?(?:维护(?:更新)?|更新|支持)/i;

export function windowsLifecycleClaim(text: string): WindowsLifecycleClaim | undefined {
  if (!LIFECYCLE.test(text) && !WINDOWS_MAINTENANCE.test(text)) return undefined;
  if (/\bWindows\s*(?:10|11)\s*(?:上|中)(?:的)?[^，。；]{0,16}(?:应用|软件|游戏)/i.test(text)) return undefined;
  const versions = new Set([...text.matchAll(WINDOWS_VERSION)].map(match => match[1]));
  const releases = new Set(text.toUpperCase().match(/\b\d{2}H[12]\b/g) ?? []);
  const version = [...versions][0];
  if (versions.size !== 1 || releases.size > 1 || (version !== '10' && version !== '11')) return undefined;
  return { version, release: [...releases][0] };
}

export function matchesWindowsLifecycleSource(result: SearchResult, claim: WindowsLifecycleClaim): boolean {
  const url = URL.parse(result.url);
  if (url?.protocol !== 'https:' ||
      (url.hostname !== 'microsoft.com' && !url.hostname.endsWith('.microsoft.com'))) return false;
  const candidate = windowsLifecycleClaim(`${result.title} ${result.snippet}`);
  return candidate?.version === claim.version &&
    (!claim.release || candidate.release === claim.release);
}

/** Read the vendor's release table so the source still works when general search misses it. */
export async function readWindowsLifecycle(
  claim: WindowsLifecycleClaim,
  fetchImpl: typeof fetch = fetch,
): Promise<SearchResult | undefined> {
  const doc = claim.version === '10' ? 'release-information' : 'windows11-release-information';
  const url = `https://learn.microsoft.com/zh-cn/windows/release-health/${doc}`;
  const product = `Windows ${claim.version}`;
  const title = [product, claim.release, '官方版本信息'].filter(Boolean).join(' ');

  try {
    const response = await fetchImpl(`${url}?accept=text/markdown`, {
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('text/markdown')) return undefined;
    const lines = (await response.text()).split(/\r?\n/);
    if (!lines.some(line => line.startsWith(`# ${product} `))) return undefined;

    const firstSentence = (line: string) => line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').split('。')[0];
    const support = lines.find(line => line.startsWith(product) && LIFECYCLE.test(line) && /20\d{2}/.test(line));
    const esu = lines.find(line => line.startsWith('[Windows 10 扩展安全更新 (ESU)]'));
    if (claim.version === '10' && (!claim.release || claim.release === '22H2') && support) {
      const snippet = [firstSentence(support), esu ? firstSentence(esu) : ''].filter(Boolean).join('。');
      return { title, url, snippet };
    }

    if (!claim.release) return undefined;
    const tableRow = lines.find(line => line.startsWith(`| ${claim.release} | 正式发布频道 |`));
    if (!tableRow) return undefined;
    const columns = tableRow.split('|').map(cell => cell.trim());
    const homePro = columns[4];
    const enterprise = columns[5];
    if (!homePro || !enterprise) return undefined;
    return {
      title,
      url,
      snippet: `常规更新终止栏：家庭版和专业版 ${homePro}；企业版和教育版 ${enterprise}（请按具体版本核对）`,
    };
  } catch {
    return undefined;
  }
}
