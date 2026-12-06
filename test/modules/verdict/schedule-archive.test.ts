import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduleArchiveSearch, type ScheduleArchiveRequest } from '../../../src/modules/verdict/checkers/search/schedule-archive.ts';

test('an exam time belongs to the named subject in one row of the dated table', async () => {
  const reads: string[] = [];
  const search = createScheduleArchiveSearch(async url => {
    reads.push(url);
    if (url.includes('/category/')) return '<a href="/html1/report/2603/10-1.htm">2026年上半年全国大学英语四、六级考试报名工作启动</a>';
    return '<table><tr><th>时间 6月13日</th><th>考试种类</th><th>考试时间</th></tr>' +
      '<tr><td>英语四级考试（CET4）</td><td><p>9:00-11:20</p></td></tr>' +
      '<tr><td>日语四级考试（CJT4）</td><td>9:00-11:10</td></tr>' +
      '<tr><td>英语六级考试（CET6）</td><td>15:00-17:25</td></tr></table>';
  });
  const request: ScheduleArchiveRequest = {
    headline: '英语考试安排', text: '2026年6月13日，英语四级笔试9:00开考。',
    dates: ['2026年6月13日'], clocks: ['9:00'],
  };
  const [valid, wrongCourse, wrongAction, wrongDay] = await Promise.all([
    search(request),
    search({ ...request, text: request.text.replace('四级', '六级') }),
    search({ ...request, text: request.text.replace('开考', '结束') }),
    search({ ...request, dates: ['2026年6月14日'] }),
  ]);
  assert.match(valid?.[0]?.snippet ?? '', /6月13日.*英语四级考试.*9:00–11:20/);
  assert.deepEqual([wrongCourse, wrongAction, wrongDay], [[], [], []]);
  assert.equal(await search({ ...request, text: '2026年6月13日，英语四级模拟笔试9:00开考。' }), undefined);
  assert.equal(reads.length, 2);
});

test('an exhibition keeps the named event and range together in the catalogue and the detail page', async () => {
  const request: ScheduleArchiveRequest = {
    headline: '浦东美术馆 北湾的织物工艺', text: '展期为2026年4月2日至2026年6月30日。',
    dates: ['2026年4月2日', '2026年6月30日'], clocks: [],
  };
  const search = createScheduleArchiveSearch(async url => {
    if (url.endsWith('/exhibitionpast')) return '<a href="/exhibitiondetail?id=42"><div>北湾的织物工艺</div>' +
      '<div>2026-04-02 - 2026-06-30</div></a>' +
      '<a href="https://unrelated.example/exhibitiondetail?id=42"><div>北湾的织物工艺</div><div>2026-04-02 - 2026-06-30</div></a>';
    if (url.includes('/exhibitiondetail')) return '<h1>北湾的织物工艺</h1><p>2026-04-02\r\n - 2026-06-30</p>';
    return '';
  });
  const matches = await search(request);
  assert.deepEqual(matches?.map(match => match.url), ['https://www.museumofartpd.org.cn/exhibitiondetail?id=42']);
  assert.match(matches?.[0]?.snippet ?? '', /2026年4月2日至2026年6月30日/);
  assert.deepEqual(await search({ ...request, dates: ['2026年4月2日', '2026年6月29日'] }), []);
  assert.deepEqual(await search({ ...request, headline: '浦东美术馆 另一场展览' }), []);
});
