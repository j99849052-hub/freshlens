import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaim } from '../../src/core/domain.ts';
import { sourcePageKey } from '../../src/core/source-url.ts';
import { SourceVerificationChecker } from '../../src/modules/verdict/checkers/index.ts';
import { VerdictEngine } from '../../src/modules/verdict/engine.ts';
import type { Checker } from '../../src/modules/verdict/types.ts';

const claim = createClaim({
  pageId: 'handoff',
  anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: 'handoff' },
  entityType: 'schedule',
  text: '榆树美术馆每周一闭馆。',
  assertion: '周一',
});
const title = '榆树美术馆参观和临时调整公告';

test('WeChat long URLs identify the article, including its item index', () => {
  const article = 'https://mp.weixin.qq.com/s?__biz=example&mid=42';
  assert.equal(sourcePageKey(article + '&idx=1&scene=2'), sourcePageKey(article + '&sn=alias'));
  assert.notEqual(sourcePageKey(article + '&idx=2'), sourcePageKey(article));
});

test('the original and its reposts cannot become evidence or candidate previews', async () => {
  const checker = new SourceVerificationChecker({
    search: { async search() { return [
      { title, url: 'https://mp.weixin.qq.com/s?__biz=example&mid=42', snippet: claim.text },
      { title: title + ' - 知乎', url: 'https://zhuanlan.zhihu.com/p/91', snippet: claim.text },
      { title: '另一篇参观指南', url: 'https://gallery.example.org/visit', snippet: claim.text },
    ]; } },
  });
  const result = await checker.check(claim, {
    pageTitle: title + ' - 微信公众平台',
    pageUrl: 'https://mp.weixin.qq.com/s/short-id',
  });
  assert.deepEqual(result.evidences?.map(item => item.sourceUrl), ['https://gallery.example.org/visit']);
  assert.deepEqual(result.meta?.filtered, []);
});

test('several articles by one WeChat account can be shown but do not independently confirm a claim', async () => {
  const draft: Checker = {
    name: 'test',
    entityTypes: ['schedule'],
    async check() {
      return {
        level: 'green', confidence: 0.9, reason: '试验',
        evidences: [
          { sourceType: 'search', sourceUrl: 'https://mp.weixin.qq.com/s?__biz=example&mid=42', snapshot: '第一篇导览' },
          { sourceType: 'search', sourceUrl: 'https://mp.weixin.qq.com/s?__biz=example&mid=43', snapshot: '第二篇导览' },
        ],
      };
    },
  };
  const result = await new VerdictEngine().register(draft).judge(claim);
  assert.equal(result.verdict.level, 'gray');
  assert.equal(result.evidences.length, 2);
});

test('a network outage skips the rest of the failed providers query variants', async () => {
  let primaryAttempts = 0;
  let fallbackAttempts = 0;
  const checker = new SourceVerificationChecker({
    search: { async search() { primaryAttempts++; throw new Error('network timeout'); } },
    primarySearch: { async search() {
      fallbackAttempts++;
      return [{ title: '参观时间安排', url: 'https://gallery.example.org/visit', snippet: claim.text }];
    } },
  });
  const result = await checker.check(claim, { pageTitle: title });
  assert.equal(primaryAttempts, 1);
  assert.equal(fallbackAttempts, 1);
  assert.equal(result.evidences?.[0]?.sourceUrl, 'https://gallery.example.org/visit');
});
