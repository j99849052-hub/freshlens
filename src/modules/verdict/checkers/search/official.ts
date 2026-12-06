import type { Claim, EntityType } from '../../../../core/types.ts';
import { quantityLimitMetrics } from '../../../../core/quantity-limit.ts';
import { measurementForAssertion } from '../../../../core/measurement.ts';
import { weeklyScheduleIn } from '../../../../core/weekly-schedule.ts';
import { venueHoursIn } from '../../../../core/venue-hours.ts';
import type { ClaimContext } from '../../types.ts';
import { windowsLifecycleClaim } from './windows-lifecycle.ts';

export interface OfficialTopicRule {
  name: string;
  keywords: RegExp;
  /** 该主题的官方域名（用于 site: 限定检索） */
  domains: string[];
  /** 检索时使用的关键词；缺省用 name */
  queryTerms?: string;
}

export const DEFAULT_TOPIC_RULES: readonly OfficialTopicRule[] = [
  { name: '四六级', keywords: /四六级|CET/i, domains: ['neea.edu.cn'] },
  { name: '考研', keywords: /考研|研究生招生|研招/, domains: ['chsi.com.cn'] },
  { name: '公务员', keywords: /公务员|国考|省考/, domains: ['scs.gov.cn'] },
  { name: '教师资格', keywords: /教师资格/, domains: ['neea.edu.cn'] },
  { name: '计算机等级', keywords: /计算机等级|NCRE/i, domains: ['neea.edu.cn'] },
  { name: '高考', keywords: /高考|招生考试/, domains: ['chsi.com.cn'] },
  { name: '社保', keywords: /社保|人社|养老金|医保/, domains: ['mohrss.gov.cn', 'nhsa.gov.cn'] },
  { name: '税务', keywords: /税务|发票|个税/, domains: ['chinatax.gov.cn'] },
  {
    name: '地铁',
    keywords: /地铁|号线|轨道交通/,
    domains: ['szmc.net', 'gov.cn'],
    queryTerms: '开通 运营',
  },
  {
    name: '活动场所',
    keywords: /公园|灯光秀|景区|景点|展馆|博物馆|美术馆|门票|观赏点/,
    domains: ['gov.cn'],
    queryTerms: '开放时间',
  },
  { name: '政策法规', keywords: /政策|法规|条例|办法|通知/, domains: ['gov.cn'], queryTerms: '政策' },
  { name: 'Windows', keywords: /Windows|微软/i, domains: ['microsoft.com'] },
  { name: 'Apple', keywords: /macOS|iOS|iPhone|iPad|苹果/i, domains: ['apple.com'] },
  { name: 'Node.js', keywords: /Node\.?js/i, domains: ['nodejs.org'] },
  { name: 'Python', keywords: /Python/i, domains: ['python.org'] },
];

const ENTITY_HINT: Partial<Record<EntityType, string>> = {
  date: '时间',
  schedule: '开放时间',
  policy: '政策 最新',
  price: '价格',
  version: '版本 最新',
  product: '在售 状态',
  venue: '地址 开放',
  transit: '交通 地铁',
  parking: '停车场',
  seasonal: '活动 时间',
};

const STOP_CHARS = new Set(
  [...'的了是在有和与为等这那我你他她它们个一不就都也很要会可以及或从到对被把让给呢吗啊吧'],
);

/** 常见景点/场所后缀，用于从句子中识别“用户真正关心的对象” */
const PLACE_SUFFIX =
  '公园|景区|广场|博物馆|博物院|美术馆|展览馆|展馆|图书馆|科技馆|艺术馆|剧院|音乐厅|体育中心|体育馆|会展中心|购物中心|艺术中心|商业中心|中心|商城|商场|购物城|湿地|自然保护区|动物园|植物园|乐园|码头|渡口|温泉|滑雪场|度假区|农场|庄园|风景区|古镇|古城|古墟|古村|街区|旧址|遗址|步行街|车站|机场|口岸|海滨|沙滩|大厦|大楼|城(?!区|市|镇|郊|乡|际|内|外)|汇';

const PLACE_PATTERN = new RegExp(
  `[\\u4e00-\\u9fa5A-Za-z0-9]{2,12}?(?:${PLACE_SUFFIX})`,
  'g',
);

/** 单字地貌后缀单独匹配，避免“深圳湾公园”被提前截成“深圳湾” */
const LANDMARK_PATTERN = /[\u4e00-\u9fa5]{2,6}(?:山|湖|湾|塔|桥|寺)/g;

const CITIES = [
  '深圳', '广州', '北京', '上海', '杭州', '成都', '重庆', '武汉', '西安', '南京',
  '苏州', '天津', '青岛', '厦门', '长沙', '郑州', '合肥', '宁波', '珠海', '佛山',
  '东莞', '中山', '惠州', '昆明', '大理', '丽江', '三亚', '海口', '福州', '济南',
  '沈阳', '大连', '哈尔滨', '长春', '石家庄', '太原', '南昌', '南宁', '贵阳', '兰州',
  '无锡', '常州', '南通', '徐州', '扬州', '镇江', '泰州', '盐城', '淮安', '连云港',
  '温州', '嘉兴', '绍兴', '金华', '台州', '湖州', '舟山', '衢州', '丽水',
  '保定', '唐山', '廊坊', '秦皇岛', '邯郸', '沧州', '邢台', '张家口',
  '洛阳', '开封', '新乡', '南阳', '许昌', '安阳', '商丘', '信阳',
  '襄阳', '宜昌', '荆州', '黄石', '十堰', '孝感', '岳阳', '株洲', '湘潭', '衡阳',
  '赣州', '九江', '上饶', '景德镇', '芜湖', '蚌埠', '安庆', '马鞍山', '阜阳',
  '泉州', '漳州', '莆田', '龙岩', '宁德', '汕头', '湛江', '茂名', '江门', '肇庆',
  '清远', '韶关', '梅州', '汕尾', '河源', '阳江', '云浮', '潮州', '揭阳',
  '桂林', '柳州', '北海', '玉林', '遵义', '绵阳', '德阳', '宜宾', '泸州', '乐山',
  '南充', '达州', '曲靖', '玉溪', '保山', '西宁', '银川', '乌鲁木齐', '拉萨', '呼和浩特',
];

/** 从句子或标题中识别具体场所（如“深圳湾公园”“梧桐山”） */
export function extractVenue(text: string): string | undefined {
  if (!text) return undefined;
  // 先去掉“9号线/机场线/地铁”这类前缀，避免把线路名并进场所名
  const normalized = text
    .replace(/\d+(?:\/\d+)*号线/g, ' ')
    .replace(/机场线|磁浮线|城际线|有轨电车\s*\d*\s*线|APM\s*线|观光线/gi, ' ')
    .replace(/地铁/g, ' ');

  const collect = (pattern: RegExp, minLength = 4): string[] =>
    [...normalized.matchAll(pattern)]
      .map((match) => match[0])
      .filter(
        (value) =>
          value.length >= minLength &&
          /^[\u4e00-\u9fa5]/.test(value) &&
          !/(号线|地铁|公交|公里|步行|出口|入口|门票|价格)/.test(value) &&
          !/^(?:经过|途经|经停|停靠|到达|直达).*(?:机场|车站)$/.test(value) &&
          !/(城市|城区|县城|商城|汇总|汇报|汇率|交汇|融汇|汇聚|同城|全城|进城|出城|这座|那座|该城|本城)$/.test(value) &&
          !/^(这|那|该|全|同|本)/.test(value) &&
          !/^(这个|那个|一个|每个|所有|很多|什么)/.test(value),
      )
      .sort((a, b) => b.length - a.length);

  // 优先“XX公园/景区/植物园”等明确场所，再退到“梧桐山/深圳湾”这类地貌名
  const places = collect(PLACE_PATTERN, 3);
  if (places.length > 0) return places[0];
  const landmarks = collect(LANDMARK_PATTERN, 3);
  return landmarks[0];
}

/** 识别城市，用于补全“梧桐山”这类不含城市名的场所 */
export function extractCity(text: string): string | undefined {
  return CITIES.find((city) => text.includes(city));
}

/** 从句子中识别地铁线路，如“11 号线 → 11号线”“机场线” */
export function extractTransitLine(text: string): string | undefined {
  const match = /(\d{1,3})\s*号线|(机场线|磁浮线|城际线|有轨电车\s*\d*\s*线|APM\s*线|观光线)/i.exec(text);
  if (!match) return undefined;
  if (match[1]) return `${match[1]}号线`;
  return (match[2] ?? '').replace(/\s+/g, '');
}

/** 从句子中识别站点，如“体育西路站B出口 → 体育西路站” */
export function extractStation(text: string): string | undefined {
  return /([\u4e00-\u9fa5]{2,8}站)\s*[A-Za-z]?\s*(?:出口|口)/.exec(text)?.[1] ??
    /(?:途经|经过|经停|停靠)([\p{Script=Han}]{2,8}?站)/u.exec(text)?.[1];
}

const METRO_DOMAINS: Record<string, string> = {
  深圳: 'szmc.net',
  广州: 'gzmtr.com',
  北京: 'bjsubway.com',
  上海: 'shmetro.com',
  成都: 'chengdurail.com',
  武汉: 'whrt.gov.cn',
  南京: 'njmetro.com.cn',
  杭州: 'hzmetro.com',
  西安: 'xianmetro.com',
};

/** 根据句子内容选择检索角度：开放时间 / 门票 / 交通 / 停车 */
export function claimHint(claim: Claim): string {
  const text = claim.text;
  if (/准考证/.test(text) && /打印|下载/.test(text)) return '准考证 打印';
  if (/展期/.test(text)) return '展期';
  if (/开放时间|营业时间|每天|每周|全天|\d{1,2}\s*[:：]\s*\d{2}/.test(text)) return '开放时间';
  if (/停车/.test(text)) return '停车场';
  if (/门票|票价|免票/.test(text)) return '门票 价格';
  if (/(地铁|号线|公交|出口|步行|交通)/.test(text)) return '交通 地铁';
  return ENTITY_HINT[claim.entityType] ?? '最新信息';
}

/** 低质/泛化站点：即使关键词重合也不作为核对来源 */
const LOW_QUALITY_HOSTS = [
  'baike.baidu.com',
  'time.is',
  'rili.com.cn',
  'wannianli',
  'map.baidu.com',
  'zhidao.baidu.com',
  // 批发/采购/厂家页：对“本地活动/开放时间”几乎都是噪音
  'ctoy.com.cn',
  '1688.com',
  'alibaba.com',
  'made-in-china.com',
  'hc360.com',
  'china.cn',
  'b2b.baidu.com',
];

export function isLowQualityUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return LOW_QUALITY_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
  } catch {
    return true;
  }
}

/**
 * 定向官方源直查：泛化检索常常搜不到官方公告页（前五条被攻略/转载占满），
 * 对铁路、地铁、场馆这类有明确官方站点的主题，直接用 site: 白名单补一轮查询。
 * 只增加检索词，不改变来源过滤与判定语义。
 */
export function directedOfficialQueries(claim: Claim, context?: ClaimContext): string[] {
  const text = `${claim.text} ${context?.pageTitle ?? ''} ${context?.sectionHeading ?? ''}`;
  const queries: string[] = [];
  const city = extractCity(text);
  const fact = claim.text.replace(/[，。；：！？]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30);

  // 铁路/火车票：12306 公告与政府交通部门
  if (/火车票|高铁|动车|候补|12306|铁路/.test(text)) {
    queries.push(`site:12306.cn ${fact} 公告`);
    queries.push(`site:gov.cn 铁路 ${fact}`);
  }

  // 城市地铁线路：对应地铁集团官网
  const line = extractTransitLine(text);
  if (line && city && METRO_DOMAINS[city]) {
    queries.push(`site:${METRO_DOMAINS[city]} ${city}地铁${line}`);
  }

  // 博物馆/美术馆/展馆等：政府站点上的开放公告
  const venue = extractVenue(text);
  if (venue && /博物馆|美术馆|科技馆|展览馆|博物院/.test(venue)) {
    queries.push(`site:gov.cn ${venue} 开放 公告`);
  }
  return queries;
}

/** 抽取关键词：CJK 二元组 + 英文/数字词 */
export function keywordTokens(text: string): string[] {
  const tokens = new Set<string>();
  const normalized = text.toLowerCase();
  for (const word of normalized.match(/[a-z0-9]{2,}/g) ?? []) {
    tokens.add(word);
  }
  const chars = [...normalized].filter((ch) => /[\u4e00-\u9fff]/.test(ch));
  for (let i = 0; i < chars.length - 1; i += 1) {
    const left = chars[i] ?? '';
    const right = chars[i + 1] ?? '';
    if (STOP_CHARS.has(left) || STOP_CHARS.has(right)) continue;
    tokens.add(`${left}${right}`);
  }
  return [...tokens];
}

/** 检索结果与目标文本的关键词重合数 */
export function overlapCount(resultText: string, targets: readonly string[]): number {
  const targetTokens = new Set(targets.flatMap((target) => keywordTokens(target)));
  const resultTokens = keywordTokens(resultText);
  let overlap = 0;
  for (const token of resultTokens) {
    // 纯年份/数字重合不足以证明相关，避免“2026 年日历”被当成报名信息
    if (/^\d+$/.test(token)) continue;
    if (targetTokens.has(token)) overlap += 1;
  }
  return overlap;
}

/** 过滤与主题不相关的检索结果，避免“来源完全不搭边” */
export function isRelevant(
  result: { title: string; url: string; snippet: string },
  targets: readonly string[],
  minOverlap = 2,
): boolean {
  return overlapCount(`${result.title} ${result.snippet}`, targets) >= minOverlap;
}

/** 清洗标题：去掉站点后缀与常见营销词（不破坏 i5-12500H 这类型号） */
export function cleanTitle(title: string): string {
  return title
    .replace(/\s+[-_|｜—–]\s*[^-_|｜—–]{0,20}$/, '')
    .replace(/(攻略|大全|必看|推荐|分享|整理|经验|怎么玩|一文|收藏|干货)/g, ' ')
    .replace(/[，。；：！？、\s]+/g, ' ')
    .trim();
}

export function venueHoursSubject(text: string, context?: ClaimContext): string | undefined {
  const heading = context?.sectionHeading ?? '';
  const titleLead = (context?.pageTitle ?? '').split(/[，。；：！？、,!?｜|]/)[0] ?? '';
  const nearbyName = cleanTitle(heading || titleLead)
    .replace(/^(?:一座|这座|一间|这间|一家|这家)\s*/, '')
    .replace(/\s*(?:开放时间|营业时间|参观(?:指南|须知|说明)?|预约指南)\s*$/, '');
  const venue = extractVenue(text) ?? extractVenue(heading) ?? extractVenue(titleLead);
  const nearbyCompact = nearbyName.replace(/[\s（）()·]/g, '');
  if (venue && nearbyCompact.startsWith(venue) &&
      /^[\p{L}\p{N}]{1,10}(?:馆|园区|院区|校区)$/u.test(nearbyCompact.slice(venue.length))) {
    return nearbyCompact;
  }
  const subject = venue ?? nearbyName;
  return /^[\p{L}\p{N}· -]{2,24}$/u.test(subject) && /\p{L}/u.test(subject) ? subject : undefined;
}

/** 口语噪声：攻略腔的感叹/种草词会稀释检索词，让查询偏题 */
const COLLOQUIAL_FILLER =
  /(?:超级|真心|真的|特别|非常|相当|强烈|超|巨|贼拉|蛮)*(?:值得|推荐|划算|出片|好逛|好拍|好看|好吃|好玩|闭眼入|无脑冲|放心冲|放心买|必去|必吃|必逛|必打卡)|(?:宝子|家人们|姐妹们|小伙伴|uu们|集美们|集美|朋友们|纯路人|听劝|谁懂|yyds|绝绝子|绝美|炸裂|拉满|拿捏)/g;

export function stripColloquial(text: string): string {
  return text.replace(COLLOQUIAL_FILLER, ' ').replace(/\s+/g, ' ').trim();
}

export function matchTopic(text: string, rules: readonly OfficialTopicRule[] = DEFAULT_TOPIC_RULES): OfficialTopicRule | undefined {
  return rules.find((rule) => rule.keywords.test(text));
}

/** 除 gov.cn/edu.cn 外逐个认可的官方机构域名（小步扩充，每个域名配正反测试） */
const EXTRA_OFFICIAL_HOSTS = ['12306.cn'];

export function isOfficialUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'gov.cn' || host.endsWith('.gov.cn') || host.endsWith('.edu.cn') ||
      EXTRA_OFFICIAL_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

export function matchesTopicDomain(url: string, rule: OfficialTopicRule): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return rule.domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

export function intelCpuModels(text: string): string[] {
  const matches = text.matchAll(/\b(i[3579])(?:\s*[-–—]\s*|\s+)(\d{4,5}[a-z0-9]{0,3})\b/gi);
  return [...new Set(Array.from(matches, ([, prefix, model]) => `${prefix?.toLowerCase()}-${model?.toUpperCase()}`))];
}

/** 识别常见商品型号：Intel/AMD CPU、NVIDIA 显卡、Apple M/iPhone、骁龙/麒麟 */
export function productModels(text: string): string[] {
  const models = new Set<string>(intelCpuModels(text));

  for (const match of text.matchAll(/\b(r[3579])\s*[-–—]?\s*(\d{4})([a-z]{0,4})\b/gi)) {
    models.add(`${match[1]?.toLowerCase()}-${match[2]}${(match[3] ?? '').toLowerCase()}`);
  }
  for (const match of text.matchAll(/\b(rtx|gtx)\s*[-–—]?\s*(\d{4})\s*(ti|super)?\b/gi)) {
    const suffix = match[3] ? `-${match[3].toLowerCase()}` : '';
    models.add(`${match[1]?.toLowerCase()}-${match[2]}${suffix}`);
  }
  for (const match of text.matchAll(/\b(m[1-4])\s*(pro|max|ultra)?\b/gi)) {
    const suffix = match[2] ? `-${match[2].toLowerCase()}` : '';
    models.add(`${match[1]?.toLowerCase()}${suffix}`);
  }
  for (const match of text.matchAll(/\b(iphone)\s*(\d{1,2})\s*(pro|max|plus|mini)?\b/gi)) {
    const suffix = match[3] ? `-${match[3].toLowerCase()}` : '';
    models.add(`${match[1]?.toLowerCase()}-${match[2]}${suffix}`);
  }
  for (const match of text.matchAll(/(骁龙|麒麟)\s*(\d{1,4})\s*(gen\s*\d)?/gi)) {
    const generation = match[3] ? match[3].replace(/\s+/g, '').toLowerCase() : '';
    models.add(`${match[1]}${match[2]}${generation}`);
  }

  return [...models];
}

export interface OfficialQuery {
  /** 带 site: 限定的官方检索词 */
  query: string;
  /** 不带 site: 的通用检索词，供知乎等全网搜索使用 */
  webQuery: string;
  /** 主查询信息过宽时，可再用原句中的具体条件查询。 */
  fallbackQuery?: string;
  /** 明确出现在原句与标题中的产品名，用于限定参考资料。 */
  quantitySubject?: string;
  rule?: OfficialTopicRule;
}

/** 从整段文字里补回被切句丢掉的英文/活动名，比如 STAYREAL、MOJO HOLIDAY */
function contextKeywords(paragraph: string | undefined, claimText: string): string[] {
  if (!paragraph) return [];
  const extra = paragraph.split(claimText).join(' ');
  const latin = extra.match(/[A-Za-z][A-Za-z0-9&.\-]*(?:\s+[A-Za-z0-9]+){0,2}/g) ?? [];
  return [...new Set(latin.map((value) => value.trim()).filter((value) => value.length >= 3))].slice(0, 2);
}

/** 从短事实里取出最适合检索的部分，避免把整段导语当查询 */
function previousClauses(paragraph: string | undefined, claimText: string): string[] {
  if (!paragraph) return [];
  const index = paragraph.indexOf(claimText);
  return index > 0 ? paragraph.slice(0, index).split(/[。！？；\n]/).reverse() : [];
}

/** 从本句之前最近的描述补全省略的场所。 */
export function contextSubject(paragraph: string | undefined, claimText: string): string | undefined {
  return previousClauses(paragraph, claimText).map(extractVenue).find(Boolean);
}

/** 从本句之前最近的描述补全省略的线路。 */
export function contextTransitLine(paragraph: string | undefined, claimText: string): string | undefined {
  return previousClauses(paragraph, claimText).map(extractTransitLine).find(Boolean);
}

function queryFact(claim: Claim): string {
  const text = claim.text
    .replace(/^[^：:]{1,12}[：:]/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (claim.entityType === 'date') {
    // 检索时只用起始日期；完整范围留给匹配阶段，避免“11月20日—2027年1月10日”整串搜不到
    return claim.assertion.split(/[—\-~至到]/)[0]?.trim() || claim.assertion;
  }
  if (claim.entityType === 'schedule' || claim.entityType === 'price') {
    const time = /\d{1,2}\s*[:：]\s*\d{2}(?:\s*[—\-~至到]\s*\d{1,2}\s*[:：]\s*\d{2})?/.exec(text)?.[0];
    if (time) return time;
    if (claim.entityType === 'price') return claim.assertion;
  }
  if (claim.entityType === 'seasonal') {
    const date = claim.assertion;
    return date.length > 0 ? date : text.slice(0, 24);
  }
  return text.length <= 24 ? text : claim.assertion;
}

/**
 * 构造“官方来源优先”的检索词：
 * 若页面标题/正文能识别出主题，则用 site: 限定到官方域名，显著提升来源质量。
 */
export function buildOfficialQuery(
  claim: Claim,
  context?: ClaimContext,
  rules: readonly OfficialTopicRule[] = DEFAULT_TOPIC_RULES,
): OfficialQuery {
  const measurement = claim.entityType === 'measurement' ? measurementForAssertion(claim.text, claim.assertion) : undefined;
  if (measurement) {
    const { subject, label, year, period, condition, quantity, statisticalScope, denominator } = measurement;
    const date = period ?? (year && year + '年');
    const webQuery = [subject, label, date, statisticalScope, denominator, condition].filter(Boolean).join(' ');
    const fallbackQuery = [label, subject, date, condition, quantity].filter(Boolean).join(' ');
    return { query: webQuery, webQuery, fallbackQuery };
  }
  const lifecycle = windowsLifecycleClaim(claim.text);
  const windowsRule = lifecycle && rules.find(item => item.name === 'Windows');
  if (lifecycle && windowsRule) {
    const year = /20\d{2}/.exec(claim.text)?.[0];
    const subject = [`Windows ${lifecycle.version}`, lifecycle.release].filter(Boolean).join(' ');
    const webQuery = [subject, '终止支持', year].filter(Boolean).join(' ');
    const query = [`site:${windowsRule.domains[0]}`, subject, 'end of support', year].filter(Boolean).join(' ');
    return { query, webQuery, rule: windowsRule };
  }

  const title = cleanTitle(context?.pageTitle ?? '');
  const heading = cleanTitle(context?.sectionHeading ?? '').slice(0, 30);
  const extraContext = contextKeywords(context?.paragraphText, claim.text);
  const matched = matchTopic(claim.text, rules) ?? matchTopic(title, rules);
  const claimYear = /20\d{2}/.exec(claim.text)?.[0] ?? '';
  if (claim.entityType === 'version' && matched?.domains[0] && claimYear &&
      /发布|发行/.test(claim.text) && /^v?\d+(?:\.\d+)+$/i.test(claim.assertion)) {
    const webQuery = [matched.name, claim.assertion, 'release date', claimYear].join(' ');
    return { query: 'site:' + matched.domains[0] + ' ' + webQuery, webQuery, rule: matched };
  }
  const publishedYear = /20\d{2}/.exec(context?.publishedAt ?? '')?.[0] ?? '';
  const year = claimYear || (claim.entityType === 'version' ? '' : publishedYear);
  const hasRange = /[—\-~至到]/.test(claim.assertion);
  const queryYear = hasRange
    ? (/^20\d{2}/.exec(claim.assertion)?.[0] ?? publishedYear)
    : year;
  const hint = claimHint(claim);
  const unique = (values: string[]): string[] => [...new Set(values.filter(Boolean))];

  // 优先识别句子里的具体场所，用户真正想知道的是“这个景点现在怎么样”
  const city = extractCity(title) ?? extractCity(claim.text) ?? extractCity(heading);
  const venue = extractVenue(claim.text) ?? contextSubject(context?.paragraphText, claim.text) ??
    extractVenue(title) ?? extractVenue(heading);
  const line = venue ? undefined : (extractTransitLine(claim.text) ??
    contextTransitLine(context?.paragraphText, claim.text) ?? extractTransitLine(title));

  // 主题规则跟随真正的对象：场所优先用“活动场所”，线路用“地铁”，避免公园句子被 9 号线带偏
  const venueRule = rules.find((item) => item.name === '活动场所');
  const metroRule = rules.find((item) => item.name === '地铁');
  const rule = venue ? (venueRule ?? matched) : line ? (metroRule ?? matched) : matched;
  const hours = claim.entityType === 'schedule' ? venueHoursIn(claim.text) : [];
  const hoursSubject = hours.length > 1 ? venueHoursSubject(claim.text, context) : undefined;
  if (hoursSubject) {
    const webQuery = [hoursSubject, '开放时间', ...hours.slice(0, 2).map(hour => hour.time)].join(' ');
    return { query: webQuery, webQuery, fallbackQuery: hoursSubject, rule: venueRule ?? matched };
  }
  const weekly = claim.entityType === 'schedule' && !/\d{1,2}\s*[:：]\s*\d{2}/.test(claim.text)
    ? weeklyScheduleIn(claim.text)[0] : undefined;
  const weeklySubject = weekly && (venue ||
    (/^[\p{L}\p{N}]{2,24}$/u.test(weekly.subject) && !/^(这里|这里的|该|其|此)/.test(weekly.subject) ? weekly.subject : '') ||
    heading || title.slice(0, 24));
  if (weekly && weeklySubject) {
    const detail = [weeklySubject, '周' + weekly.day, weekly.closed ? '闭馆' : '开放'].join(' ');
    const webQuery = [weeklySubject, '开放时间'].join(' ');
    return { query: webQuery, webQuery, fallbackQuery: detail, rule };
  }

  if (venue) {
    const subject = city && !venue.includes(city) ? `${city}${venue}` : venue;
    const cadenceOnly = claim.entityType === 'schedule' &&
      !/\d{1,2}\s*[:：]\s*\d{2}/.test(claim.text);
    const scheduleSubject = cadenceOnly
      ? /^([^ ]{2,24}?)(?:每周|每星期|每天|每日|每月)/.exec(claim.text.replace(/\s+/g, ' '))?.[1]
      : undefined;
    const venueFact = cadenceOnly
      ? ''
      : ['date', 'schedule', 'price', 'seasonal', 'transit'].includes(claim.entityType)
        ? queryFact(claim)
        : '';
    const venueHint = claim.entityType === 'price' ? '门票 价格' : hint;
    const query = unique([`site:${rule?.domains[0] ?? 'gov.cn'}`, subject, ...extraContext, venueFact, venueHint, queryYear]).join(' ');
    // 同一景点的多个事实点共用一次检索，节省额度并保证口径一致
    const venueTopic = claim.entityType === 'transit'
      ? '交通 地铁'
      : claim.entityType === 'date'
        ? (hint || '展期')
        : '开放时间 门票 交通';
    const webQuery = cadenceOnly
      ? unique([subject, ...extraContext, '开放时间']).join(' ')
      : unique([subject, ...extraContext, venueFact, venueTopic, queryYear]).join(' ');
    const fallbackQuery = cadenceOnly && scheduleSubject
      ? `${scheduleSubject} ${claim.text
        .slice(scheduleSubject.length)
        .replace(/^每(?:周|星期)([一二三四五六日天])\s*/, '周$1 ')
        .replace(/[。！？；]$/, '')
        .trim()}`
      : unique([
        subject,
        claim.entityType === 'price'
          ? '门票 价格'
          : claim.entityType === 'transit'
            ? '地铁 出口'
            : claim.entityType === 'date'
              ? '展期'
              : '开放时间',
      ]).join(' ');
    return { query, webQuery, fallbackQuery, rule };
  }

  // 交通类事实先按“城市 + 站点 + 出口”检索，避免被“地铁 X 号线开通”新闻带偏
  if (claim.entityType === 'transit') {
    const station = extractStation(claim.text) ?? extractStation(title);
    const transitLine = extractTransitLine(claim.text) ?? extractTransitLine(title);
    if (station && transitLine && /途经|经过|经停|停靠/.test(claim.text)) {
      const subject = [city, '地铁', transitLine].filter(Boolean).join('');
      const metroDomain = city ? METRO_DOMAINS[city] : undefined;
      const webQuery = `${subject} ${station}`;
      return { query: metroDomain ? `site:${metroDomain} ${webQuery}` : webQuery, webQuery, rule };
    }
    if (transitLine && /开通|运营|通车|试运营/.test(claim.text)) {
      const subject = [city, '地铁', transitLine].filter(Boolean).join('');
      const metroDomain = city ? METRO_DOMAINS[city] : undefined;
      const query = unique([`site:${metroDomain ?? 'szmc.net'}`, subject, '开通 运营']).join(' ');
      const webQuery = unique([subject, '开通时间 最新线路']).join(' ');
      return { query, webQuery, fallbackQuery: `${subject} 开通时间`, rule };
    }
    const subject = station
      ? [city, station].filter(Boolean).join('')
      : transitLine
        ? [city, '地铁', transitLine].filter(Boolean).join('')
        : title.slice(0, 20);
    const fact = queryFact(claim);
    const metroDomain = city ? METRO_DOMAINS[city] : undefined;
    const webQuery = unique([subject, ...extraContext, fact, '地铁 出口']).join(' ');
    const query = unique([metroDomain ? `site:${metroDomain}` : '', subject, ...extraContext, fact, '地铁 出口']).join(' ');
    return {
      query,
      webQuery,
      fallbackQuery: unique([station ?? subject, '地铁 出口']).join(' '),
      rule,
    };
  }

  if (line) {
    const subject = city ? `${city}地铁${line}` : line;
    const metroDomain = city ? METRO_DOMAINS[city] : undefined;
    const query = unique([`site:${metroDomain ?? rule?.domains[0] ?? 'szmc.net'}`, subject, '开通 运营']).join(' ');
    const webQuery = unique([subject, '开通时间 最新线路']).join(' ');
    return { query, webQuery, rule };
  }

  // 微信/列表页没有场所词时，用推断出的小节标题（如“天河·天环广场”）约束短事实
  if (heading && ['price', 'date', 'schedule', 'seasonal', 'venue'].includes(claim.entityType)) {
    const fact = queryFact(claim);
    // 报价句优先带上小节标题里的具体型号，避免只搜“价格”搜到泛化导购页
    const models = claim.entityType === 'price'
      ? productModels(`${heading} ${claim.text}`).slice(0, 2)
      : [];
    const subject = heading;
    const webQuery = unique([subject, ...extraContext, ...models, fact, hint]).join(' ');
    const domain = rule?.domains[0];
    const query = unique([domain ? `site:${domain}` : '', subject, ...extraContext, ...models, fact, hint]).join(' ');
    return { query, webQuery, fallbackQuery: unique([subject, hint]).join(' '), rule };
  }

  if (claim.entityType === 'price' && context?.sectionHeading) {
    const query = `${context.sectionHeading} 价格`;
    return { query, webQuery: query };
  }

  const text = claim.text.replace(/[，。；：！？、\s]+/g, ' ').trim();
  const leadingDate = /^(?:在|于|从|自)?((?:20\d{2}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}\s*年)(?:起|的)?\s*/.exec(text);
  // 剔除“真的超级值得”“宝子们”这类口语词，让检索词聚焦在事实本身
  const fact = stripColloquial(leadingDate ? text.slice(leadingDate[0].length) : text).slice(0, 56);
  const scheduleSubject = claim.entityType === 'schedule'
    ? /^([^ ]{2,24}?)(?:每周|每星期|每天|每日|每月)/.exec(fact)?.[1]
    : undefined;
  const needsContext = fact.length < 12 || /^(?:这[些里个款座家]|该|此|它|其|目前|现在)/.test(fact);
  const contextWords = !scheduleSubject && needsContext && !fact.includes(title) ? title.slice(0, 24) : '';
  const topicTerm = rule?.queryTerms ?? rule?.name ?? '';
  const addTopic = topicTerm && !`${contextWords} ${fact}`.toLowerCase().includes(topicTerm.toLowerCase());
  const version = claim.entityType === 'version' && !fact.includes(claim.assertion) ? claim.assertion : '';
  const date = leadingDate?.[1]?.replace(/\s+/g, '') ?? '';
  const quantityProduct = quantityLimitMetrics(claim.text).includes('运行时间')
    ? /^([A-Za-z][A-Za-z0-9.-]+)\s+([A-Za-z][A-Za-z0-9.-]+)/.exec(title)
    : undefined;
  const quantitySubject = quantityProduct && claim.text.toLowerCase().includes(quantityProduct[0].toLowerCase())
    ? quantityProduct[0] : undefined;
  const webQuery = unique([
    contextWords,
    ...extraContext,
    scheduleSubject ?? fact,
    addTopic ? topicTerm : '',
    version,
    scheduleSubject || needsContext || claim.entityType === 'price' ? hint : '',
    date || (year && !fact.includes(year) ? year : ''),
  ]).join(' ');
  const fallbackQuery = scheduleSubject
    ? `${scheduleSubject} ${fact.slice(scheduleSubject.length).replace(/^每(?:周|星期)([一二三四五六日天])\s*/, '周$1 ').trim()}`
    : quantityProduct && quantitySubject
      ? `${quantityProduct[2]} ${quantityProduct[1]} ${/免费|\bfree\b/i.test(claim.text) ? '免费 ' : ''}额度`
      : claim.entityType === 'date' && !rule && city && !heading
        ? [context?.pageTitle?.split(/[，,。！？?｜|]/)[0]?.trim().slice(0, 32),
          /\d{1,2}月\d{1,2}日/.exec(claim.assertion)?.[0]].filter(Boolean).join(' ') || undefined
        : undefined;
  const domain = rule?.domains[0];
  return { query: domain ? `site:${domain} ${webQuery}` : webQuery, webQuery, fallbackQuery, quantitySubject, rule };
}
