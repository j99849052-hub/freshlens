const CLOCK = '(?:[01]?\\d|2[0-3])\\s*[:：]\\s*[0-5]\\d';
const ACTION = '停止(?:售票|入馆|检票|入园|入场)|截止(?:售票|入馆|检票|入园|入场)|最后入场|开馆|开园|开放入馆|闭馆|闭园';
const SLOT = new RegExp(
  `(${CLOCK})\\s*(?:后|起)?\\s*(${ACTION})|(${ACTION})(?:时间)?[：:\\s]*(?:为|是)?\\s*(${CLOCK})`, 'g',
);
const OPEN_RANGE = new RegExp(
  `(?:开放|营业|参观)时间[：:\\s]*(?:为|是|本馆每日|每日)?\\s*(${CLOCK})\\s*[-—–~～至到]\\s*(${CLOCK})`, 'g',
);

export interface VenueHour {
  action: string;
  time: string;
  excerpt: string;
}

function clockTime(value: string): string {
  return value.replace(/\s+/g, '').replace('：', ':').padStart(5, '0');
}

export function venueHoursIn(text: string): VenueHour[] {
  return [...text.matchAll(SLOT)].map(match => {
    const verb = match[2] ?? match[3]!;
    const clock = clockTime(match[1] ?? match[4]!);
    const action = /售票/.test(verb) ? '停止售票' : /停止|截止|最后/.test(verb) ? '停止入场'
      : /闭/.test(verb) ? '闭馆' : '开馆';
    return { action, time: clock, excerpt: match[0].replace(/\s+/g, ' ') };
  });
}

export function matchingVenueHours(text: string, hours: readonly VenueHour[]): VenueHour[] {
  const ranges = [...text.matchAll(OPEN_RANGE)].flatMap(match => [
    { action: '开馆', time: clockTime(match[1]!), excerpt: match[0] },
    { action: '闭馆', time: clockTime(match[2]!), excerpt: match[0] },
  ]);
  const actual = [...venueHoursIn(text), ...ranges];
  return hours.flatMap(hour => {
    // A page listing seasonal variations may contain more than one time for an action.
    const matches = actual.filter(at => at.action === hour.action);
    if (new Set(matches.map(at => at.time)).size !== 1) return [];
    const exact = matches.find(at => at.time === hour.time);
    return exact ? [exact] : [];
  });
}
