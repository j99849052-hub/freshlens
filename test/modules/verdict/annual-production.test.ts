import assert from 'node:assert/strict';
import { it } from 'node:test';
import { measurementIn } from '../../../src/core/measurement.ts';
import { readAnnualProduction } from '../../../src/modules/verdict/checkers/search/annual-production.ts';

const origin = 'https://www.stats.gov.cn';
const report = origin + '/sj/zxfb/202505/t20250528_1234567.html';
const directory = origin + '/sj/tjgb/ndtjgb/qgndtjgb/';
const row = (...cells: string[]) => '<tr>' + cells.map(cell => '<td>' + cell + '</td>').join('') + '</tr>';

it('follows the directory by year and reads the production column for different products', async () => {
  const ev = measurementIn('2024年中国新能源汽车产量为1288.8万辆。');
  const steel = measurementIn('2024年中国粗钢产量为100509.1万吨。');
  assert.ok(ev && steel);
  const reads: string[] = [];
  const fetchPage: typeof fetch = async input => {
    const url = String(input);
    reads.push(url);
    if (url === directory) return new Response('<a href="' + report + '">2024年</a>');
    assert.equal(url, report);
    return new Response('<title>中华人民共和国2024年国民经济和社会发展统计公报</title>' +
      '<p>表3　2024 年规模以上工业主要产品产量及其增长速度</p><table>' +
      row('产品名称', '单位', '比上年增长（%）', '产量') +
      row('汽车', '万辆', '4.8', '3155.9') +
      row('其中：新能源汽车', '万辆', '38.7', '1316 . 8') +
      row('粗钢', '万吨', '-1.7', '100509.1') + '</table>');
  };
  const vehicleSource = await readAnnualProduction(ev, fetchPage);
  const steelSource = await readAnnualProduction(steel, fetchPage);
  assert.deepEqual(reads, [directory, report, directory, report]);
  assert.equal(vehicleSource?.url, report);
  assert.match(vehicleSource?.snippet ?? '', /规模以上工业.*新能源汽车.*1316\.8万辆/);
  assert.match(steelSource?.snippet ?? '', /粗钢.*100509\.1万吨/);
});

it('discards unrelated directory links and articles from the wrong statistical year', async () => {
  const claim = measurementIn('2024年中国汽车产量为3155.9万辆。');
  assert.ok(claim);
  const reads: string[] = [];
  const result = await readAnnualProduction(claim, async input => {
    const url = String(input);
    reads.push(url);
    if (url === directory) return new Response('<a href="https://example.net/report.html">2024年</a>' +
      '<a href="' + report + '">2024年</a>');
    assert.equal(url, report);
    return new Response('<title>中华人民共和国2023年国民经济和社会发展统计公报</title>' +
      '<p>表3　2023年规模以上工业主要产品产量及其增长速度</p><table>' +
      row('产品名称', '单位', '产量', '比上年增长（%）') + row('汽车', '万辆', '3155.9', '4.8') + '</table>');
  });
  assert.equal(result, undefined);
  assert.deepEqual(reads, [directory, report]);
});

it('rejects a similarly named product, different annual scope, or a mismatched unit family', async () => {
  const claim = measurementIn('2024年中国粗钢产量为100509.1万吨。');
  assert.ok(claim);
  const result = await readAnnualProduction(claim, async input => new Response(String(input) === directory
    ? '<a href="' + report + '">2024年</a>'
    : '<title>中华人民共和国2024年国民经济和社会发展统计公报</title>' +
      '<p>2024年主要工业产品产量及其增长速度</p><table>' +
      row('产品名称', '单位', '产量') + row('粗钢制品', '万吨', '100509.1') +
      row('粗钢', '万台', '100509.1') + '</table>' +
      '<p>2023年主要工业产品产量及其增长速度</p><table>' +
      row('产品名称', '单位', '产量') + row('粗钢', '万吨', '100509.1') + '</table>'));
  assert.equal(result, undefined);
});
