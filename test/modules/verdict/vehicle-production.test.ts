import assert from 'node:assert/strict';
import { it } from 'node:test';
import { measurementIn, measurementsIn } from '../../../src/core/measurement.ts';
import { createVehicleReportReader, readVehicleProduction } from '../../../src/modules/verdict/checkers/search/vehicle-production.ts';
import { AnnotationService } from '../../../src/modules/api/annotation-service.ts';
import { createInMemoryStore } from '../../../src/modules/storage/index.ts';
import { createDefaultEngine } from '../../../src/modules/verdict/checkers/index.ts';

const origin = 'https://www.miit.gov.cn';
const decimalReport = '/gxsj/tjfx/zbgy/qc/art/2025/art_0123456789abcdef0123456789abcdef.html';
const index = '<script url="/api-gateway/jpaas-publish-server/front/page/build/unit" ' +
  'queryData="{\'webId\':\'site\',\'pageId\':\'column\',\'pageType\':\'column\',\'tagId\':\'右侧内容\',\'parseType\':\'buildstatic\',\'tplSetId\':\'tpl\'}"></script>';
const link = (href: string) => '<a href="' + href + '">2024年12月汽车工业经济运行情况</a>';

it('discovers the December report and reads the requested product from its full-year production column', async () => {
  const claim = measurementIn('据中国汽车工业协会统计，2024年我国乘用车产量为2747.7万辆。');
  assert.equal(claim?.productionScope, 'association');
  assert.ok(claim);
  const reads: string[] = [];
  const result = await readVehicleProduction(claim, async input => {
    const url = new URL(String(input));
    reads.push(url.hostname + url.pathname + (url.searchParams.get('pageNo') ?? ''));
    if (url.pathname.endsWith('index.html')) return new Response(index);
    if (url.pathname.endsWith('/unit')) {
      return Response.json({ success: true, data: { html: JSON.parse(url.searchParams.get('paramJson') ?? '{}').pageNo === 2
        ? link('https://example.org/untrusted') + link(decimalReport)
        : '<a>2025年12月汽车工业经济运行情况</a><div class="pagination" rows="24" count="60"></div>' } });
    }
    assert.equal(url.href, origin + decimalReport);
    return new Response('<title>2024年12月汽车工业经济运行情况</title>' +
      '<p>12月，乘用车产销分别完成298万辆和305万辆。</p>' +
      '<p>1－12月，乘用车产销分别完成2747.7万辆和2756.3万辆。</p>' +
      '<p>（注：上述数据来自中国汽车工业协会。）</p>');
  });
  assert.equal(reads.length, 4);
  assert.equal(result?.url, origin + decimalReport);
  assert.equal(result?.quantity, '2747.7万辆');
  assert.equal(result?.scope, 'association');
});

it('ignores a monthly value even when its digits match the annual claim', async () => {
  const claim = measurementIn('2024年中国汽车产量为3128.2万辆。');
  assert.ok(claim);
  const result = await readVehicleProduction(claim, async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('index.html')) return new Response(index);
    if (path.endsWith('/unit')) return Response.json({ success: true, data: { html: link(decimalReport) } });
    return new Response('<title>2024年12月汽车工业经济运行情况</title>' +
      '<p>12月，汽车产销分别完成3128.2万辆和3143.6万辆。</p>' +
      '<p>（注：上述数据来自中国汽车工业协会。）</p>');
  });
  assert.equal(result, undefined);
});

it('reuses one ministry report to verify distinct annual measures without mixing monthly numbers', async () => {
  const annual = '据中国汽车工业协会统计，2024年我国乘用车产销分别完成2747.7万辆和2756.3万辆，同比增长3.5%和4.1%。';
  const claims = measurementsIn(annual);
  let calls = 0;
  const verify = createVehicleReportReader(async input => {
    calls++;
    const path = new URL(String(input)).pathname;
    if (path.endsWith('index.html')) return new Response(index);
    if (path.endsWith('/unit')) return Response.json({ success: true, data: { html: link(decimalReport) } });
    return new Response('<head><title>2024年12月汽车工业经济运行情况</title></head>' +
      '<p>12月，乘用车产销分别完成20万辆和25万辆，同比增长2.7%和3.1%。</p>' +
      '<p>1－12月，乘用车产销分别完成2747.7万辆和2756.3万辆，同比增长3.5%和4.1%。</p>' +
      '<p>数据来自中国汽车工业协会。</p>');
  });
  const records = await Promise.all(claims.map(verify));
  assert.deepEqual(records.map(item => item?.quantity), ['2747.7万辆', '2756.3万辆', '3.5%', '4.1%']);
  assert.equal(calls, 3);
  assert.equal((await verify({ ...claims[1]!, period: '2024年12月' }))?.quantity, '25万辆');
  assert.equal(calls, 3);
});

it('looks up the report for the end month and separates month, year-to-date and passenger-car retail figures', async () => {
  const title = '2026年4月汽车工业经济运行情况';
  const path = decimalReport.replace('/2025/', '/2026/');
  let reads = 0;
  const verify = createVehicleReportReader(async input => {
    reads++;
    const request = new URL(String(input)).pathname;
    if (request.endsWith('index.html')) return new Response(index);
    if (request.endsWith('/unit')) return Response.json({ success: true, data: { html:
      link(decimalReport) + '<a href="' + path + '">' + title + '</a>' } });
    assert.equal(request, path);
    return new Response('<head><title>' + title + '</title></head>' +
      '<p>4月，新能源汽车产销分别完成132万辆和134.4万辆；新能源汽车新车销量达到汽车新车总销量的53.2%。</p>' +
      '<p>1—4月，新能源汽车产销分别完成428.5万辆和430.4万辆，新能源汽车新车销量达到汽车新车总销量的45%。</p>' +
      '<p>1—4月，汽车产销分别完成1100万辆和1150万辆。</p>' +
      '<p>数据来自中国汽车工业协会。</p>');
  });
  const service = new AnnotationService({
    store: createInMemoryStore(),
    engine: createDefaultEngine({ search: { async search() { return []; } }, readVehicleProduction: verify }),
  });
  const { items } = await service.annotate({
    url: 'https://zhuanlan.zhihu.com/p/120',
    text: '2026年1-4月，国内新能源汽车累计销量为134.4万辆，市场渗透率为53.2%，同比上升8个百分点。',
  });
  assert.equal(reads, 3);
  assert.equal(items[0]?.level, 'gray');
  assert.match(items[0]?.reason ?? '', /统计口径/);
  assert.match(items[0]?.evidence[0]?.diff ?? '', /430\.4万辆/);
  assert.match(items[1]?.evidence[0]?.diff ?? '', /45%$/);
  assert.match(items[1]?.evidence[0]?.snapshot ?? '', /占全部汽车新车销量/);
  assert.equal(items[2]?.evidence.length, 0);
  const retail = measurementIn('2026年1-4月，国内新能源乘用车零售销量为100万辆。');
  assert.ok(retail);
  assert.equal(await verify(retail), undefined);
  const quarter = measurementIn('2026年2-4月，国内新能源汽车销量为200万辆。');
  assert.ok(quarter);
  assert.equal(await verify(quarter), undefined);
  assert.equal(reads, 3);
});
