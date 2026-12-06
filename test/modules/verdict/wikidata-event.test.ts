import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readWikidataEvent, readWikidataMeasurement, wikidataEvent } from '../../../src/modules/verdict/checkers/search/wikidata.ts';
import { measurementIn } from '../../../src/core/measurement.ts';

it('keeps the source precision and reads the heritage designation qualifier', async () => {
  const event = wikidataEvent('某古城于2024年7月27日被列入《世界遗产名录》。');
  assert.ok(event);
  const calls: string[] = [];
  const source = await readWikidataEvent(event, async input => {
    const url = new URL(String(input));
    calls.push(url.searchParams.get('action') ?? '');
    if (url.searchParams.get('action') === 'wbsearchentities') {
      return Response.json({ search: [
        { id: 'Q100', label: '某古城博物馆' },
        { id: 'Q200', label: '某古城' },
      ] });
    }
    const snak = (value: object) => ({ datavalue: { value } });
    const year = (time: string) => snak({ time, precision: 9, calendarmodel: 'http://www.wikidata.org/entity/Q1985727' });
    return Response.json({ entities: { Q200: { claims: { P1435: [
      { rank: 'normal', mainsnak: snak({ id: 'Q100' }), qualifiers: { P580: [year('+2010-00-00T00:00:00Z')] } },
      { rank: 'normal', mainsnak: snak({ id: 'Q9259' }), qualifiers: { P580: [year('+2024-00-00T00:00:00Z')] } },
    ] } } } });
  });
  assert.deepEqual(calls, ['wbsearchentities', 'wbgetentities']);
  assert.equal(source?.url, 'https://www.wikidata.org/wiki/Q200#P1435');
  assert.equal(source?.snippet, '列入世界遗产的时间：2024年');
});

it('rejects ambiguous exact names and ignores speculative event dates', async () => {
  assert.equal(wikidataEvent('示例号将于2027年7月23日发射。'), undefined);
  const event = wikidataEvent('示例号于2020年7月23日发射。');
  assert.ok(event);
  let calls = 0;
  const source = await readWikidataEvent(event, async () => {
    calls += 1;
    return Response.json({ search: [
      { id: 'Q100', label: '示例号' },
      { id: 'Q101', label: '其他名称', match: { text: '示例号' } },
    ] });
  });
  assert.equal(source, undefined);
  assert.equal(calls, 1);
});

it('keeps the precision of a boiling point and requires a recorded matching pressure', async () => {
  const claim = measurementIn('在标准大气压下，测试液的沸点为100摄氏度。');
  assert.ok(claim);
  const lookup = (pressure: string) => readWikidataMeasurement(claim, async target => {
    const action = new URL(String(target)).searchParams.get('action');
    if (action === 'wbsearchentities') return Response.json({ search: [{ id: 'Q283', label: '测试液' }] });
    return Response.json({ entities: { Q283: { claims: { P2102: [{
      rank: 'preferred',
      mainsnak: { datavalue: { value: { amount: '+99.9839', unit: 'http://www.wikidata.org/entity/Q25267' } } },
      qualifiers: { P2077: [{ datavalue: { value: { amount: pressure, unit: 'http://www.wikidata.org/entity/Q21064807' } } }] },
    }] } } } });
  });
  const record = await lookup('+101.325');
  assert.equal(record?.url, 'https://www.wikidata.org/wiki/Q283#P2102');
  assert.match(record?.snippet ?? '', /99\.9839摄氏度.*101\.325千帕/);
  assert.equal(await lookup('+105'), undefined);
});
