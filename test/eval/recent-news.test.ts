import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaim } from '../../src/core/domain.ts';
import { AnnotationService } from '../../src/modules/api/annotation-service.ts';
import { AnnotationCache, createInMemoryStore } from '../../src/modules/storage/index.ts';
import { SourceVerificationChecker } from '../../src/modules/verdict/checkers/index.ts';
import { VerdictEngine } from '../../src/modules/verdict/engine.ts';
import { createNewsArchiveSearch } from '../../src/modules/verdict/checkers/search/news-archive.ts';

const headline = '青枫城区迎来今冬首场降雪';
const articleTitle = headline + ' 路面出现积雪';
const observation = '今天（12月6日）上午，青枫城区降雪骤然增强，河谷地带出现明显积雪。';
const indexUrl = 'https://weather.example.org/latest/';
const old = 'https://weather.example.org/20241206/story';
const current = 'https://weather.example.org/20261206/story';
const now = () => new Date('2026-12-06T10:00:00Z');
const context = {
  pageTitle: headline + '，你那里雪大吗？',
  pageUrl: 'https://www.zhihu.com/question/116',
  publishedAt: '2026-12-06',
  followingText: '（图/青枫天气网）',
};

test('only accepts bounded headline matches from the publishers public index', async () => {
  const search = createNewsArchiveSearch({
    catalogs: [{ name: '青枫天气网', indexUrl, domain: 'example.org' }],
    readIndex: async () => `
      <script>var example = '<a href="/hidden">${articleTitle}</a>';</script>
      <a href="/20241206/story">${articleTitle}</a>
      <a href="/conditions">青枫城区实时天气地图和指数查询</a>
      <a href="/20261206/story" title="${articleTitle}"> <img alt=""> </a>
      <a href="https://other.example.com/20261206/unrelated">${articleTitle}</a>
    `,
  });
  const matches = await search({ headline: '如何看待' + context.pageTitle });
  assert.deepEqual(matches.map(match => match.url), [old, current]);
});

test('recovers a recent original report after general search misses and rejects a prior year reprint', async () => {
  let archiveQueries = 0;
  const read: string[] = [];
  const checker = new SourceVerificationChecker({
    now,
    search: { async search() { return [{ title: '城市概览', url: 'https://example.com/map', snippet: '本市地理和交通概况。' }]; } },
    newsArchiveSearch: async () => {
      archiveQueries++;
      return [{ title: articleTitle, url: old, snippet: '' }, { title: articleTitle, url: current, snippet: '' }];
    },
    fetchPageText: async url => {
      read.push(url);
      return articleTitle + '\n' + (url === old ? '2024-12-06 09:00' : '2026-12-06 09:00') + '\n' + observation;
    },
  });
  const claim = createClaim({
    pageId: 'recent',
    anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'snow' },
    text: observation,
    assertion: '12月6日',
    entityType: 'date',
  });
  const outcome = await checker.check(claim, context);
  assert.equal(archiveQueries, 1);
  assert.equal(outcome.level, 'gray');
  assert.deepEqual(outcome.evidences?.map(item => item.sourceUrl), [current]);
  assert.match(outcome.evidences?.[0]?.snapshot ?? '', /河谷地带出现明显积雪/);
  assert.ok(read.includes(current));
  await checker.check(claim, { ...context, publishedAt: '2024-12-06' });
  assert.equal(archiveQueries, 1, '旧帖不能借用当天同名新闻');
});

test('a same-title recent headline without a matching body cannot become evidence', async () => {
  const checker = new SourceVerificationChecker({
    now,
    search: { async search() { return []; } },
    newsArchiveSearch: async () => [{ title: articleTitle, url: current, snippet: '' }],
    fetchPageText: async () => articleTitle + '\n2026-12-06 09:00\n12月6日，青枫城区举办了摄影展。',
  });
  const outcome = await checker.check(createClaim({
    pageId: 'wrong-body', anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'snow' },
    text: observation, assertion: '12月6日', entityType: 'date',
  }), context);
  assert.equal(outcome.evidences?.length ?? 0, 0);
});

test('a selected sentence is not corroborated by a headline alone', async () => {
  const checker = new SourceVerificationChecker({
    now,
    search: { async search() { return []; } },
    newsArchiveSearch: async () => [{ title: articleTitle, url: current, snippet: '' }],
    fetchPageText: async () => articleTitle + '\n2026-12-06 09:00\n记者正在进一步了解情况。',
  });
  const outcome = await checker.check(createClaim({
    pageId: 'headline-only', anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'snow' },
    text: headline, assertion: headline, entityType: 'other',
  }), context);
  assert.equal(outcome.evidences?.length ?? 0, 0);
});

test('a recent unsuccessful lookup expires soon enough to pick up a later publication', async () => {
  let time = now().getTime();
  let available = false;
  let archiveCalls = 0;
  const checker = new SourceVerificationChecker({
    now: () => new Date(time),
    search: { async search() { return []; } },
    newsArchiveSearch: async () => {
      archiveCalls++;
      return available ? [{ title: articleTitle, url: current, snippet: '' }] : [];
    },
    fetchPageText: async () => articleTitle + '\n2026-12-06 09:00\n' + observation,
  });
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: new VerdictEngine().register(checker),
    cache: new AnnotationCache(5 * 60_000, () => time),
  });
  const request = { url: context.pageUrl, title: context.pageTitle, publishedAt: context.publishedAt, text: observation };
  assert.equal((await service.annotate(request)).items[0]?.evidence.length, 0);
  available = true;
  time += 4 * 60_000;
  assert.equal((await service.annotate(request)).items[0]?.evidence.length, 0);
  assert.equal(archiveCalls, 1);
  time += 2 * 60_000;
  assert.equal((await service.annotate(request)).items[0]?.evidence[0]?.sourceUrl, current);
  assert.equal(archiveCalls, 2);
});
