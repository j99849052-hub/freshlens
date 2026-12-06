import type { SearchResult } from './bing-rss.ts';

export const DAY_RANGE = /第?(\d{1,3})(?:天|日)?(?:至|到|[-‐—–~])第?(\d{1,3})(?:天|日)/g;
const COUNT = /\d{1,5}(?:多|余)?(?:趟|班|场|台|份|人|项|次|家|个)(?![\p{N}])/u;

interface Detail {
  label: string;
  terms: string;
  appearsIn(text: string): boolean;
}

export interface CompoundDetails {
  topic: string;
  details: Detail[];
  price?: {
    query: string;
    fallbackQuery: string;
    model: RegExp;
    configuration?: string;
  };
}

const LABELED_PRICE = /(日常价|常规价|原价|直播到手价|直播价|活动价|促销价|优惠价|券后价|到手价|预售价|参考价|售价|现价)\s*[:：]?\s*([¥￥])?\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)(\s*元)?/g;
const CONFIGURATION = /\b(\d{1,3})(?:GB?)?\s*[+/]\s*(\d{1,4})(TB|GB?)\b/i;

function priceQuotes(text: string) {
  return [...text.matchAll(LABELED_PRICE)].flatMap(([, raw, currency, number, unit]) => {
    if (!raw || !number || (!currency && !unit)) return [];
    const label = /^(日常价|常规价)$/.test(raw) ? '日常价'
      : /^直播/.test(raw) ? '直播价'
      : /^(活动价|促销价|优惠价)$/.test(raw) ? '活动价' : raw;
    return [{ label, amount: String(Number(number.replace(/,/g, ''))) }];
  });
}

function storageConfiguration(text: string): string | undefined {
  const matched = CONFIGURATION.exec(text);
  return matched ? matched[1] + '+' + matched[2] + (matched[3]?.toUpperCase() === 'TB' ? 'TB' : 'GB') : undefined;
}

export function compoundPriceDetails(text: string, heading: string | undefined): CompoundDetails | undefined {
  const topic = heading?.normalize('NFKC').trim();
  if (!topic || topic.length > 60 || !/\p{L}/u.test(topic) || !/\d/.test(topic)) return undefined;
  const original = text.normalize('NFKC');
  const quotes = priceQuotes(original);
  if (quotes.length !== 2 || quotes[0]?.label === quotes[1]?.label) return undefined;
  const configuration = storageConfiguration(original);
  const modelText = topic.replace(/\s+/g, '').split('')
    .map(character => character.replace(/[-[\]{}()*+?.,\\^$|#]/g, '\\$&')).join('\\s*');
  const model = new RegExp(modelText + '(?![a-z0-9]|\\s*(?:\\+|(?:pro|max|ultra|plus|lite|mini)\\b))', 'i');
  const details = quotes.map(quote => ({
    label: quote.label + ' ' + quote.amount + ' 元',
    terms: [configuration, quote.label, quote.amount + '元'].filter(Boolean).join(' '),
    appearsIn: (candidate: string) => priceQuotes(candidate).some(price =>
      price.label === quote.label && price.amount === quote.amount),
  }));
  return {
    topic,
    details,
    price: {
      model,
      configuration,
      fallbackQuery: [topic, configuration, '价格'].filter(Boolean).join(' '),
      query: [topic, configuration, '价格', ...details.map(detail => detail.label)].filter(Boolean).join(' '),
    },
  };
}

/** Recover the shared topic from the heading and original text, without a list of topics. */
export function compoundDetails(text: string, title: string): CompoundDetails | undefined {
  const original = text.normalize('NFKC').replace(/\s+/g, '');
  const heading = title.normalize('NFKC').replace(/\s+/g, '').slice(0, 100);
  const parts = original.split(/[，,。！？；;]/);
  const details: Detail[] = [];
  let rangeCount = 0;
  for (const part of parts) {
    const ranges = [...part.matchAll(DAY_RANGE)];
    for (const range of ranges) {
      const label = part.slice(range.index, range.index + range[0].length + 12);
      const action = label.slice(range[0].length);
      details.push({
        label,
        terms: [range[0], action].filter(Boolean).join(' '),
        appearsIn: candidate => [...candidate.matchAll(DAY_RANGE)]
          .some(value => value[1] === range[1] && value[2] === range[2]),
      });
      rangeCount += 1;
    }
    if (ranges.length > 0) continue;
    const count = COUNT.exec(part);
    if (!count) continue;
    details.push({
      label: part,
      terms: part.slice(Math.max(0, count.index - 8), count.index + count[0].length),
      appearsIn: candidate => [...candidate.matchAll(new RegExp(COUNT.source, 'gu'))]
        .some(value => value[0].replace('余', '多') === count[0].replace('余', '多')),
    });
  }
  // Only use this path for a sentence with multiple relative day ranges.
  if (rangeCount < 2 || details.length > 3) return undefined;
  const topic = sharedSearchTopic(original, heading);
  return topic ? { topic, details } : undefined;
}

export function sharedSearchTopic(original: string, heading: string): string | undefined {
  let shared = '';
  for (let offset = 0; offset < heading.length; offset += 1) {
    for (let end = offset + 6; end <= Math.min(heading.length, offset + 16); end += 1) {
      const phrase = heading.slice(offset, end);
      if (phrase.length > shared.length && /^[\p{L}\p{N}]+$/u.test(phrase) && original.includes(phrase)) shared = phrase;
    }
  }
  const topic = shared.replace(/^(?:(?:这些|新增|最新|关于)的?)+|^的/, '').replace(/服务$/, '');
  return topic.length >= 6 ? topic : undefined;
}

export function mentionsCompoundTopic(result: SearchResult, input: CompoundDetails): boolean {
  const normalize = (value: string) => value.normalize('NFKC').replace(/[\s“”"「」]/g, '');
  return [result.title, result.snippet].some(text =>
    input.price ? input.price.model.test(text.normalize('NFKC')) : normalize(text).includes(input.topic));
}

export function detailMentions(result: SearchResult, input: CompoundDetails) {
  const normalize = (value: string) => value.normalize('NFKC').replace(/[\s“”"「」]/g, '');
  if (!mentionsCompoundTopic(result, input)) return [];
  const excerpts = [result.title, ...result.snippet.split(/[。！？；\n]/)];
  const price = input.price;
  const scopedExcerpts = price ? excerpts.flatMap(excerpt => {
    const text = excerpt.normalize('NFKC');
    if (!price.model.test(result.title.normalize('NFKC')) && !price.model.test(text)) return [];
    if (!price.configuration) return [text];
    const configurations = [...text.matchAll(new RegExp(CONFIGURATION.source, 'gi'))];
    return configurations.flatMap((configuration, index) =>
      storageConfiguration(configuration[0]) === price.configuration
        ? [text.slice(configuration.index, configurations[index + 1]?.index)]
        : []);
  }) : excerpts;
  return input.details.flatMap(detail => {
    const excerpt = scopedExcerpts.find(text => detail.appearsIn(normalize(text)));
    return excerpt ? [{ detail, excerpt }] : [];
  });
}
