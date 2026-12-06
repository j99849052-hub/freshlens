import type { SearchResult } from './bing-rss.ts';
import { DAY_RANGE, sharedSearchTopic } from './compound-details.ts';

const OPERATIONS = /兑现(?:预约|预订)?|提交|填报|预约|预订|报名|申请|退(?:换货|票|订|费|货)|改签|支付/g;
const normalize = (text: string) => text.normalize('NFKC').replace(/[\s“”"「」]/g, '');
const normalizeTopic = (text: string) => normalize(text).replaceAll('预订', '预约');
const key = (range: RegExpMatchArray) => `${Number(range[1])}:${Number(range[2])}`;
const label = (range: RegExpMatchArray) => `第${Number(range[1])}天至第${Number(range[2])}天`;

function operation(text: string): string | undefined {
  const words = text.match(OPERATIONS) ?? [];
  const specific = words.filter(word => word !== '提交' && word !== '填报');
  const word = specific.at(-1) ?? words.at(-1);
  if (word?.startsWith('兑现')) return '兑现';
  return word === '预订' ? '预约' : word;
}

function trialScope(text: string, topic: string): string | undefined {
  const index = text.indexOf(topic);
  const described = /([\p{L}\p{N}]{2,16})(?:试点|推出|实行)(?:新增|提供)?$/u
    .exec(index > 0 ? text.slice(0, index) : '')?.[1]
    ?.replace(/^(?:将|在)+/, '').replace(/的\d[\p{L}\p{N}]*$/u, '');
  if (described && !/^(?:目前|当前|现在|日前|此前|近期)$/.test(described)) return described;
  const lines = /(?:适用于|在)((?:[\p{Script=Han}]{2,4}(?:高铁|铁路))(?:、[\p{Script=Han}]{2,4}(?:高铁|铁路))*)(?=两条|等|试点|开展|的|[,，。])/gu;
  return [...text.matchAll(lines)].at(-1)?.[1]?.split('、').at(-1);
}

function relativeDayRules(text: string) {
  return text.split(/[，,。！？；;\n]/).map(normalize).flatMap(clause =>
    [...clause.matchAll(DAY_RANGE)].flatMap(range => {
      const before = clause.slice(0, range.index);
      const direction = /([前后])(?:第)?$/.exec(before)?.[1];
      const namedAction = /范围|期限/.test(before) ? operation(before) : undefined;
      const action = namedAction ?? operation(clause.slice(range.index + range[0].length));
      return direction && action ? [{ range, direction, action }] : [];
    }));
}

export function matchesRelativeDayRules(result: SearchResult, claimText: string): boolean {
  const expected = relativeDayRules(claimText);
  const found = relativeDayRules(`${result.title}\n${result.snippet}`);
  return expected.length > 0 && expected.every(rule => found.some(source =>
    rule.action === source.action && rule.direction === source.direction && key(rule.range) === key(source.range)));
}

export function ongoingDayRange(text: string, heading: string, precedingText = '') {
  const rules = relativeDayRules(text);
  if (rules.length === 0) return undefined;
  const original = normalizeTopic(text);
  const prior = normalizeTopic(precedingText);
  const title = normalizeTopic(heading).slice(0, 100);
  const earlierTopic = sharedSearchTopic(prior, title);
  const topic = sharedSearchTopic(original, title) ??
    (earlierTopic && original.includes(earlierTopic.slice(-4)) ? earlierTopic : undefined);
  if (!topic) return undefined;
  const scope = trialScope(original, topic) ?? (earlierTopic === topic ? trialScope(prior, topic) : undefined);
  return { topic, scope, rules, query: [scope, topic, '范围 调整'].filter(Boolean).join(' ') };
}

export function hasDayRangeUpdateLead(result: SearchResult, topic: string): boolean {
  const text = normalizeTopic(`${result.title} ${result.snippet}`);
  return text.includes(topic) && /调整|变更|改为|缩短|延长/.test(text);
}

export function readDayRangeUpdate(
  result: SearchResult,
  input: NonNullable<ReturnType<typeof ongoingDayRange>>,
  publishedAt: string | undefined,
  now: Date,
) {
  const baseline = publishedAt ? Date.parse(publishedAt) : NaN;
  if (!Number.isFinite(baseline)) return undefined;
  const text = `${result.title}\n${result.snippet}`.split(/\r?\n/).map(normalize).join('\n');
  const searchable = normalizeTopic(`${result.title} ${result.snippet}`);
  if (!searchable.includes(input.topic) || (input.scope && !searchable.includes(input.scope))) return undefined;
  const url = URL.parse(result.url);
  const published = Date.parse(result.publishedAt ?? '');
  const year = Number.isFinite(published) ? new Date(published).getUTCFullYear() :
    url?.pathname.match(/\/(20\d{2})(?=[01]\d|[/_-])/)?.[1];

  const clauses = text.split(/[。！？;\n]/);
  for (const clause of clauses) {
    const ranges = [...clause.matchAll(DAY_RANGE)];
    for (let index = 1; index < ranges.length; index += 1) {
      const previous = ranges[index - 1]!;
      const next = ranges[index]!;
      const between = clause.slice(previous.index! + previous[0].length, next.index);
      if (!/(?:调整|变更|改|缩短|延长)(?:为|到|至)/.test(between) || key(previous) === key(next)) continue;
      const prefix = clause.slice(0, previous.index);
      const updateDirection = /([前后])(?:第)?$/.exec(prefix)?.[1];
      const rule = input.rules.find(({ range, action, direction }) =>
        key(range) === key(previous) && action === operation(prefix) &&
        (!updateDirection || updateDirection === direction));
      if (!rule) continue;

      // Prefer the explicitly announced start of normal operation over the start of a transition.
      const activeClause = clauses.find(part => /常态化|正式/.test(part) &&
        [...part.matchAll(DAY_RANGE)].some(range => key(range) === key(next)));
      const effective = /(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日(?:起|开始)/.exec(activeClause ?? clause);
      let effectiveDate: string | undefined;
      if (effective && (effective[1] ?? year)) {
        const effectiveYear = Number(effective[1] ?? year);
        const month = Number(effective[2]);
        const day = Number(effective[3]);
        const date = new Date(Date.UTC(effectiveYear, month - 1, day));
        if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
            date.getTime() <= baseline || date.getTime() > now.getTime()) continue;
        effectiveDate = date.toISOString().slice(0, 10);
      }

      return {
        before: label(previous), after: label(next),
        effective: effectiveDate,
        excerpt: activeClause && activeClause !== clause ? `${clause}。${activeClause}` : clause,
      };
    }
  }
  return undefined;
}
