const DAYS = /(?:每)?(?:周|星期)([一二三四五六日天])\s*(?:(?:固定|正常|全年|全天)\s*)*(不对外开放|不开放|闭馆|闭园|休馆|开馆|开园|开放)/g;
const EXCEPTION = /除(?:了)?(法定节假日|节假日|特殊活动)(?:外|以外)|(?:法定节假日|节假日|特殊活动)(?:、特殊活动)?(?:除外|例外)/g;

export function weeklyScheduleIn(text: string) {
  return text.split(/[。！？；;\n]/).flatMap(clause => {
    const exceptions = [...clause.matchAll(EXCEPTION)].flatMap(match => [
      match[1] ?? match[0].replace(/(?:、特殊活动)?(?:除外|例外)$/, ''),
      ...(match[0].includes('、特殊活动') ? ['特殊活动'] : []),
    ]);
    return [...clause.matchAll(DAYS)].flatMap(match => {
      const prefix = clause.slice(0, match.index);
      if (/[至到—~\-、]\s*$/.test(prefix)) return [];
      const day = match[1] === '天' ? '日' : match[1];
      const closed = /不|闭|休/.test(match[2] ?? '');
      return [{ day, closed, exceptions, subject: prefix.trim().replace(/固定$/, '').trim() }];
    });
  });
}

export function matchesWeeklySchedule(text: string, expected: ReturnType<typeof weeklyScheduleIn>, requireExceptions = true): boolean {
  const actual = weeklyScheduleIn(text);
  return expected.every(fact => actual.some(candidate =>
    candidate.day === fact.day && candidate.closed === fact.closed &&
    (!requireExceptions || fact.exceptions.every(exception => candidate.exceptions.includes(exception)))));
}
