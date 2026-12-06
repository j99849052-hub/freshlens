import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measurementIn } from '../../../src/core/measurement.ts';
import { createStatisticalArchiveSearch } from '../../../src/modules/verdict/checkers/search/statistical-archive.ts';

test('searches archive pages by the reported period and headline, with shared bounded reads', async () => {
  const reads: string[] = [];
  const origin = 'https://www.stats.gov.cn';
  const source = origin + '/sj/zxfb/202605/t20260518_100.html';
  const other = origin + '/sj/zxfb/202605/t20260518_200.html';
  const search = createStatisticalArchiveSearch(async url => {
    reads.push(url);
    if (url.endsWith('/zxfb/')) {
      return '<a href="./202611/t20261118_999.html">2026年1—10月份固定资产投资情况</a>';
    }
    if (url.endsWith('index_1.html')) {
      return '<a href="./202605/t20260518_100.html">2026年1—4月份固定资产投资情况</a>' +
        '<a href="./202605/t20260518_200.html">2026年4月份货物进出口总额</a>' +
        '<a href="https://imposter.example/sj/zxfb/202605/t20260518_300.html">2026年1—4月固定资产投资</a>' +
        '<a href="./202605/t20260518_400.html">2025年1—4月份固定资产投资情况</a>';
    }
    return '<a href="./202603/t20260310_500.html">2026年1—2月份固定资产投资情况</a>';
  });
  const investment = measurementIn('2026年1—4月份，设备升级投资占固定资产投资的18%。');
  const imports = measurementIn('2026年1—4月份，高技术产品进口额占货物进出口总额的30%。');
  assert.ok(investment && imports);
  const [first, second] = await Promise.all([search(investment), search(imports)]);
  assert.deepEqual(first.map(result => result.url), [source]);
  assert.deepEqual(second.map(result => result.url), [other]);
  assert.equal(reads.length, 3);
  assert.ok([...first, ...second].every(result => result.snippet === ''));
});
