import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnnotationService } from '../../src/modules/api/annotation-service.ts';
import { createInMemoryStore } from '../../src/modules/storage/index.ts';
import { createDefaultEngine, SourceVerificationChecker, type SearchResult } from '../../src/modules/verdict/checkers/index.ts';
import { VerdictEngine } from '../../src/modules/verdict/engine.ts';
import { windowsLifecycleClaim } from '../../src/modules/verdict/checkers/search/windows-lifecycle.ts';

test('opening hours inherit the subject from the title and compare each clock time with its action', async () => {
  const source = 'https://mansion.example.org/visit';
  const queried: string[] = [];
  const candidates: SearchResult[] = [
    { url: 'https://town.example.org/times', title: '青枫王府参观指南', snippet: '8:30开馆，16:00停止售票，16:10停止入馆，17:00闭馆。' },
    { url: 'https://mansion.example.org/wrong', title: '星澜王府', snippet: '8:30开馆，16:10停止售票，16:00停止入馆，17:00闭馆。' },
    { url: source, title: '星澜王府参观指南', snippet: '查看最新开放信息。' },
  ];
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({
      search: { async search(query) { queried.push(query); return query.includes('星澜王府') ? candidates : []; } },
      fetchPageText: async url => url === source
        ? '开馆时间：8：30\n停止售票：16:00\n停止检票时间：16:10\n闭馆时间：17:00'
        : undefined,
    }),
  });
  const result = await service.annotate({
    url: 'https://zhuanlan.zhihu.com/p/113',
    title: '一座星澜王府，怎么把它走完',
    publishedAt: '2025-10-20',
    text: '开放时间，8:30开馆，16:00停止售票，16:10停止入馆，17:00闭馆。',
  });
  assert.match(queried[0] ?? '', /星澜王府.*开放时间/);
  assert.ok(queried.includes('星澜王府'), '旧帖仍应有查找场馆本身的简短查询');
  assert.deepEqual(result.items[0]?.evidence.map(item => item.sourceUrl), [source]);
  assert.match(result.items[0]?.evidence[0]?.snapshot ?? '', /停止检票时间.*16:10/);
});

test('a similarly named branch does not substantiate another venue schedule', async () => {
  const text = '开放时间，9:00开馆，16:00停止入馆，17:00闭馆。';
  const right = 'https://museum.example.org/east';
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({
      search: { async search() { return [
        { title: '星澜博物馆西馆', url: 'https://museum.example.org/west', snippet: text },
        { title: '星澜博物馆东馆', url: right, snippet: '开放时间为9:00—17:00（16:00后停止入场）。' },
      ]; } },
    }),
  });
  const result = await service.annotate({
    url: 'https://zhuanlan.zhihu.com/p/115',
    title: '星澜博物馆东馆参观指南，进馆前先看',
    text,
  });
  assert.deepEqual(result.items[0]?.evidence.map(item => item.sourceUrl), [right]);
});

test('maintenance-update wording reaches the publisher lookup', async () => {
  const text = '微软宣布，自2025年10月14日起将终止对 Windows 10 操作系统的维护更新。';
  assert.equal(windowsLifecycleClaim(text)?.version, '10');
  assert.equal(windowsLifecycleClaim('停止更新Windows 10中的某个游戏。'), undefined);
  const publisher = 'https://learn.microsoft.com/zh-cn/windows/release-health/release-information';
  let requests = 0;
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({
      search: { async search() { requests++; return []; } },
      async readWindowsLifecycle() {
        return { url: publisher, title: 'Windows 10 官方版本信息', snippet: '常规支持、版本适用条件和扩展安全更新。' };
      },
    }),
  });
  const result = await service.annotate({ url: 'https://zhuanlan.zhihu.com/p/114', text });
  assert.equal(result.items[0]?.evidence[0]?.sourceUrl, publisher);
  assert.equal(requests, 0);
});

test('booking range changes use the previous paragraph and match equivalent wording', async () => {
  const source = 'https://example.gov.cn/20261119/change';
  const queries: string[] = [];
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: new VerdictEngine().register(new SourceVerificationChecker({
      now: () => new Date('2026-12-06T12:00:00Z'),
      officialNoticeSearch: { async search(query) {
        queries.push(query);
        return [
          { url: 'https://example.gov.cn/20261201/other', title: '青枫展馆预订参观范围调整',
            snippet: '12月1日起，青枫展馆可预订参观的范围由参观前第12天至第2天变更为第5天至第2天。' },
          { url: source, title: '云杉展馆预订参观范围调整',
            snippet: '11月19日起，云杉展馆可预订参观的范围由参观前第12天至第2天变更为第8天至第2天。' },
        ];
      } },
    })),
  });
  const request = {
    url: 'https://zhuanlan.zhihu.com/p/116',
    title: '云杉展馆预约参观指南',
    publishedAt: '2026-09-01',
    text: '游客可通过小程序“预订参观”专区填写需求，可预订日期范围为参观前第12天至第2天。',
  };
  assert.equal((await service.annotate(request)).items[0]?.evidence.length, 0);
  const result = await service.annotate({ ...request, previousParagraphInSection: '云杉展馆预约参观服务已经推出。' });
  assert.ok(queries.includes('云杉展馆预约参观 范围 调整'));
  assert.equal(result.items[0]?.level, 'orange');
  assert.deepEqual(result.items[0]?.evidence.map(item => item.sourceUrl), [source]);
  assert.match(result.items[0]?.evidence[0]?.snapshot ?? '', /预订参观/);
});

test('the schedule archive can recover a dated start time after web search misses', async () => {
  const url = 'https://example.gov.cn/exam-schedule';
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({
      search: { async search() { return []; } },
      async scheduleArchiveSearch(request) {
        assert.match(request.text, /英语四级笔试9:00开考/);
        assert.deepEqual(request.dates, ['2026年6月13日']);
        assert.deepEqual(request.clocks, ['9:00']);
        return [{ url, title: '考试公告', snippet: '2026年6月13日 英语四级笔试 9:00–11:20' }];
      },
    }),
  });
  const result = await service.annotate({
    text: '2026年6月13日，英语四级笔试9:00开考。',
    title: '2026年大学英语四级考试',
    url: 'https://www.zhihu.com/question/audit-cet-archive',
  });
  assert.equal(result.items.length, 2);
  assert.ok(result.items.every(item => item.evidence[0]?.sourceUrl === url));
});

test('uses the date of the exact named document to verify an issuance claim', async () => {
  const url = 'https://example.gov.cn/right';
  const title = '浙江省发展改革委关于推动试验设备共享发展有关事项的通知';
  const searches: string[] = [];
  let dateLabel = '成文日期';
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({
      search: { async search() { return []; } },
      secondaryWebSearch: { async search(query) {
        searches.push(query);
        return [{ title, url, snippet: '同主题资料' },
          { title: '浙江省设备共享行业动态', url: 'https://example.gov.cn/wrong', snippet: '2026年7月15日 设备共享' }];
      } },
      async fetchPageText() { return title + '\n发布日期：2026-07-16\n' + dateLabel + '：2026-07-15'; },
    }),
  });
  const result = await service.annotate({
    url: 'https://www.zhihu.com/question/audit-document',
    title: '浙江设备共享',
    text: '2026年7月15日，浙江省发展改革委印发《关于推动试验设备共享发展有关事项的通知》。',
  });
  assert.equal(searches[0], '试验设备共享 浙江');
  assert.deepEqual(result.items[0]?.evidence.map(item => item.sourceUrl), [url]);
  assert.match(result.items[0]?.evidence[0]?.snapshot ?? '', /成文日期：2026-07-15/);
  dateLabel = '生成日期';
  const generated = await service.annotate({
    url: 'https://www.zhihu.com/question/audit-generated-date',
    title: '浙江设备共享',
    text: '2026年7月15日，浙江省发展改革委印发《关于推动试验设备共享发展有关事项的通知》。',
  });
  assert.equal(generated.items[0]?.level, 'gray');
  assert.equal(generated.items[0]?.visible, true);
  assert.equal(generated.items[0]?.evidence[0]?.sourceUrl, url);
});
