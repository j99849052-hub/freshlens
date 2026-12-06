import type { EntityType } from '../../core/types.ts';
import { quantityLimitMetrics } from '../../core/quantity-limit.ts';
import { measurementAssertion, measurementsIn, STANDARD_PRESSURE } from '../../core/measurement.ts';
import { weeklyScheduleIn } from '../../core/weekly-schedule.ts';

export interface RuleMatch {
  entityType: EntityType;
  assertion: string;
}

interface Rule {
  entityType: EntityType;
  pattern: RegExp;
  /** 从命中内容生成断言 */
  toAssertion?: (match: RegExpMatchArray) => string;
  /** 命中后再判断是否真的是可核验事实，过滤叙述/标题句 */
  guard?: (sentence: string, match: RegExpMatchArray) => boolean;
}

/** 叙述、导语、目录、版权等句子：即使含关键词也不应当成时效事实 */
const META_PATTERN =
  /(这篇|本文|全文|上文|下文|清单|攻略|收藏|整理|跟着|照着|点开|下滑|扫码|二维码|转发|点赞|在看|留言|评论区|图片来源|版权|转载|编辑|作者|发布于|建议先|可以直接|都写了|全文附上|这份|条件|标准)/;

const TIME_BOUND =
  /(开放|闭馆|闭园|营业|展出|展期|活动|举办|开始|结束|截止|报名|上映|开售|发售|生效|实施|执行|到期|发布|开通|停止|取消|延长|运营|通车|开园|开业)/;
const FULL_DATE = /(?:(?:20\d{2}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}\s*[-/]\s*\d{1,2}\s*[-/]\s*\d{1,2}(?!\d))/;
const DATE_RANGE =
  /(?:20\d{2}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)?|\d{1,2}\s*月\s*\d{1,2}\s*日)\s*[—\-~至到]\s*(?:20\d{2}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)?|\d{1,2}\s*月\s*\d{1,2}\s*日)/;
const EXACT_DATE = new RegExp(DATE_RANGE.source + '|' + FULL_DATE.source);
const YEAR_OR_MONTH = /20\d{2}\s*年(?:\s*\d{1,2}\s*月)?/;
const ARTICLE_METADATA =
  /^(?:(?:原创|作者|编辑|来源|发布时间|发表时间)\s*[:：]|(?:本(?:文|帖|回答|文章|视频)|该(?:文|帖)|文章|帖子|回答|视频)?\s*(?:发布|发表于?)(?:\s*[于:：]|\s*(?=\d)))/;
const RELATIVE_DAY_RANGE = /[前后]\s*第?\s*\d{1,3}\s*(?:天|日)?\s*[至到—–~-]\s*第?\s*\d{1,3}\s*(?:天|日)/;
const CLOCK = /\d{1,2}\s*[:：]\s*\d{2}\s*(?:[—\-~至到]\s*\d{1,2}\s*[:：]\s*\d{2})?/;
const CADENCE = /(每周[一二三四五六日天]|每天|每日|每月|工作日|周末|节假日|全天)/;
const LINK = /(https?:\/\/[^\s，。；、）)】"'\x60]+)/i;

/** 导语/目录类句子：没有明确数字事实时直接跳过 */
export function isMetaSentence(sentence: string): boolean {
  if (!META_PATTERN.test(sentence)) return false;
  return !/([¥￥$]\s?\d|\d+\s*元|\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*月\s*\d{1,2}\s*日)/.test(sentence);
}

/** 价格区间：“1000元-2000元”“1000元到2000元”，给的是选购范围而非可核验单价 */
const PRICE_RANGE =
  /\d[\d,.]*\s*(?:元|块|RMB|CNY)\s*[—\-~～至到]\s*\d[\d,.]*(?:\s*(?:元|块|RMB|CNY))?|\d[\d,.]*\s*[—\-~～至到]\s*\d[\d,.]*\s*(?:元|块|RMB|CNY)/i;

/** 预算/档位语境：谈论的是预算或价位区间，不是具体价格事实 */
const BUDGET_CONTEXT = /(预算|价位|档位|价格区间)/;

export function isBudgetSentence(sentence: string): boolean {
  return PRICE_RANGE.test(sentence) || BUDGET_CONTEXT.test(sentence);
}

const RULES: readonly Rule[] = [
  {
    entityType: 'link',
    pattern: LINK,
    toAssertion: (m) => m[1] ?? '',
  },
  {
    entityType: 'price',
    pattern: /(?:[¥￥$]\s?\d[\d,.]*|\d[\d,.]*\s?(?:元|美元|块|RMB|CNY)|免费|免票|票价)/i,
    toAssertion: (m) => m[0].trim(),
    guard: (sentence) => !isMetaSentence(sentence) && !isBudgetSentence(sentence),
  },
  {
    entityType: 'version',
    pattern: /\b(?:Python|Node\.?js)\s*(?:(?:已经|已)?(?:更新|升级|发布)(?:至|到)?\s*)?(v?\d+\.\d+(?:\.\d+)?)(?![\d.%％])/i,
    toAssertion: (m) => m[1] ?? '',
  },
  {
    entityType: 'version',
    pattern: /\b[A-Za-z][A-Za-z0-9_.-]{1,29}\s+(v?\d+\.\d+(?:\.\d+)?)(?![\d.%％])\s*(?:版本\s*)?(?:(?:已|正式)?发布|于\s*20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*(?:正式)?发布)/i,
    toAssertion: (m) => m[1] ?? '',
  },
  {
    entityType: 'version',
    pattern: /(?:版本\s*[:：]?\s*)?(v\d+\.\d+(?:\.\d+)?|\d+\.\d+(?:\.\d+)+)/i,
    toAssertion: (m) => m[1] ?? m[0].trim(),
  },
  {
    entityType: 'policy',
    pattern: /(政策|规定|法规|条例|办法|通知|细则)[^，。；]{0,20}?(生效|实施|调整|取消|废止|执行)/,
    toAssertion: (m) => m[0].trim(),
  },
  {
    entityType: 'date',
    pattern: EXACT_DATE,
    toAssertion: (m) => m[0].replace(/\s+/g, ''),
  },
  {
    entityType: 'date',
    pattern: YEAR_OR_MONTH,
    toAssertion: (m) => m[0].replace(/\s+/g, ''),
    // 只有年份或月份的句子需要时效动作，避免把“2026 年攻略”当成事实。
    guard: sentence => TIME_BOUND.test(sentence),
  },
  {
    entityType: 'date',
    pattern: RELATIVE_DAY_RANGE,
    toAssertion: match => match[0].replace(/\s+/g, ''),
    guard: sentence => /预约|预订|报名|申请|提交|改签|退票|办理|期限|范围/.test(sentence),
  },
  {
    entityType: 'product',
    pattern: /(下架|停售|停产|已上线|发售|开售|缺货)/,
    toAssertion: (m) => m[0],
  },
  {
    entityType: 'schedule',
    pattern:
      /(每周[一二三四五六日天]|每天|每日|每月|工作日|周末|节假日|全天|\d{1,2}\s*[:：]\s*\d{2}\s*(?:[—\-~至到]\s*\d{1,2}\s*[:：]\s*\d{2})?)/,
    toAssertion: (m) => m[0],
    guard: (sentence) =>
      CLOCK.test(sentence) ||
      (CADENCE.test(sentence) && /(开放|营业|闭馆|闭园|演出|活动|市集|灯光秀|展览)/.test(sentence)),
  },
  {
    entityType: 'transit',
    pattern: /(地铁\s*\d+\s*(?:[/／]\s*\d+\s*)*号线[^，。；]{0,24}|公交\s*\d+\s*路[^，。；]{0,16}|[\u4e00-\u9fa5]{2,8}站\s*[A-Za-z]?\s*(?:出口|口))/,
    toAssertion: (m) => m[0].trim(),
  },
  {
    entityType: 'parking',
    pattern: /(停车场|停车位|停车预约)/,
    toAssertion: (m) => m[0],
  },
  {
    entityType: 'seasonal',
    pattern: /(圣诞|春节|樱花|荷花|灯光秀|花市|庙会|灯会|跨年|快闪|市集|冰雪节|嘉年华)/,
    toAssertion: (m) => m[0],
    guard: (sentence) =>
      CLOCK.test(sentence) ||
      FULL_DATE.test(sentence) ||
      DATE_RANGE.test(sentence) ||
      /(免费|门票|票价|开放|举办|展出|市集|灯会)/.test(sentence),
  },
];

const OPINION_PATTERN = /(我觉得|我认为|个人感觉|建议|推荐|体验|感觉|似乎|大概|可能|挺好|不错)/;

/** 行程编排语境：作者的 Day 安排/最优组合/顺路走法，是主观建议而非场所自身事实 */
const TRAVEL_PLAN_PATTERN =
  /(最优|最佳|经典).{0,4}(组合|路线|走法|安排|规划|顺序)|(?:day\s?[1-3]|第[一二三]天|早上|上午|中午|下午|傍晚|晚上|顺路|接着|然后)[^，。；]{0,12}(?:去|前往|逛|看|玩|吃|打卡|出发|返回|回程)/i;

/** 句子是作者的行程建议（主观编排）：不含客观时点数字时整句跳过 */
export function isTravelPlanSentence(sentence: string): boolean {
  if (!TRAVEL_PLAN_PATTERN.test(sentence)) return false;
  // 有明确时刻/日期的是客观事实句（如“周五 20:00 灯光秀”），仍需核验
  return !CLOCK.test(sentence) && !FULL_DATE.test(sentence) && !DATE_RANGE.test(sentence) && !RELATIVE_DAY_RANGE.test(sentence);
}

/** 单句同时核验的断言上限：长句信息再多也控制在可读范围内 */
const MAX_MATCHES_PER_SENTENCE = 4;

/**
 * 一句话可能同时包含多个关键信息（出口、开放时间、场次、价格），
 * 逐条提取、分别核验；独立统计指标保留各自的数值和适用条件。
 */
export function detectEntities(sentence: string): RuleMatch[] {
  if (ARTICLE_METADATA.test(sentence.trimStart())) return [];
  const measurements = measurementsIn(sentence);
  const metaText = measurements[0]?.condition === STANDARD_PRESSURE ? sentence.replace(/标准(?:大)?气压/, '') : sentence;
  if (isMetaSentence(metaText)) return [];
  if (isTravelPlanSentence(sentence)) return [];

  const matches: RuleMatch[] = [];
  const seenTypes = new Set<EntityType>();

  if (measurements.length > 0) {
    const assertions = [...new Set(measurements.map(measurementAssertion))].slice(0, MAX_MATCHES_PER_SENTENCE);
    matches.push(...assertions.map(assertion => ({ entityType: 'measurement' as const, assertion })));
    seenTypes.add('measurement');
  }

  const weekly = weeklyScheduleIn(sentence)[0];
  if (matches.length < MAX_MATCHES_PER_SENTENCE && weekly && !CLOCK.test(sentence)) {
    matches.push({ entityType: 'schedule', assertion: '周' + weekly.day });
    seenTypes.add('schedule');
  }

  const metric = quantityLimitMetrics(sentence)[0];
  if (matches.length < MAX_MATCHES_PER_SENTENCE && metric && !LINK.test(sentence)) {
    matches.push({ entityType: 'product', assertion: metric });
    seenTypes.add('product');
  }

  for (const rule of RULES) {
    if (matches.length >= MAX_MATCHES_PER_SENTENCE) break;
    if (seenTypes.has(rule.entityType)) continue;
    // Software release verification already compares the date alongside the version.
    if (rule.entityType === 'date') {
      if (seenTypes.has('version') && /发布/.test(sentence)) continue;
      if (rule.pattern === YEAR_OR_MONTH && seenTypes.has('measurement')) continue;
    }
    const match = sentence.match(rule.pattern);
    if (match && (!rule.guard || rule.guard(sentence, match))) {
      const assertion = rule.toAssertion ? rule.toAssertion(match) : match[0].trim();
      if (rule.entityType === 'price' && measurements.some(fact =>
        fact.baseUnit === '元' && fact.quantity === assertion.replace(/\s+/g, ''))) continue;
      if (assertion.length > 0) {
        matches.push({ entityType: rule.entityType, assertion });
        seenTypes.add(rule.entityType);
      }
    }
  }
  return matches;
}

/** 按优先级依次匹配，命中即返回（单断言兼容入口） */
export function detectEntity(sentence: string): RuleMatch | null {
  return detectEntities(sentence)[0] ?? null;
}

export function isOpinion(sentence: string): boolean {
  return OPINION_PATTERN.test(sentence) && detectEntity(sentence) === null;
}

/** 文本归一化：空白折叠，用于生成指纹 */
export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function splitParagraphs(text: string): string[] {
  return text
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** 按中文/英文句末标点切句，保留句末标点 */
export function splitSentences(paragraph: string): string[] {
  const matches = paragraph.match(/[^。！？；!?;]+[。！？；!?;]?/g) ?? [];
  return matches.map((s) => s.trim()).filter((s) => s.length > 0);
}
