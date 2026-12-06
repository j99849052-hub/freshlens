import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExtractionEngine } from '../../src/modules/extraction/index.ts';
import { buildOfficialQuery } from '../../src/modules/verdict/checkers/index.ts';
import type { EntityType } from '../../src/core/types.ts';

const engine = new ExtractionEngine();

async function claimOf(text: string, type: EntityType) {
  const result = await engine.extract({ pageId: 'eval_page', text });
  const claim = result.claims.find((item) => item.entityType === type);
  assert.ok(claim, `应识别出 ${type}：${text}`);
  return claim;
}

describe('real-page regression set', () => {
  it('railway schedule: keeps the date and searches the exact event', async () => {
    const claim = await claimOf('7月20日起，铁路部门将在京沪高铁试点预约购票。', 'date');
    assert.match(claim.assertion, /7月20日/);
  });

  it('software version: keeps the two-part version in the query', async () => {
    const claim = await claimOf('Python 已经更新至 3.14 版本。', 'version');
    const query = buildOfficialQuery(claim, { pageTitle: 'Python 版本说明' });
    assert.match(query.webQuery, /3\.14/);
    assert.match(query.query, /python\.org/);
  });

  it('commodity price: includes the section heading and model', async () => {
    const claim = await claimOf('目前只要3399元就能拿下。', 'price');
    const query = buildOfficialQuery(claim, {
      pageTitle: '2024 年电脑节推荐',
      sectionHeading: 'Redmi Book 14 i5-12500H',
    });
    assert.match(query.webQuery, /Redmi Book 14/);
    assert.match(query.webQuery, /价格/);
  });

  it('venue schedule: searches the venue rather than the list-page title', async () => {
    const claim = await claimOf('深圳湾公园开放时间为6:00-23:00。', 'schedule');
    const query = buildOfficialQuery(claim, { pageTitle: '2026 深圳免费漫游清单' });
    assert.match(query.webQuery, /深圳湾公园/);
    assert.match(query.webQuery, /开放时间/);
  });

  it('windows lifecycle: ignores the post title and uses the vendor page', async () => {
    const claim = await claimOf('因为Windows 10系统将在2025年停止更新。', 'date');
    const query = buildOfficialQuery(claim, { pageTitle: '2024年电脑节有哪些电脑推荐？' });
    assert.match(query.query, /Windows 10/);
    assert.match(query.query, /end of support/i);
    assert.doesNotMatch(query.query, /电脑节/);
  });

  it('metro line: turns "11号线" into the city line name', async () => {
    const claim = await claimOf('11号线在2016年开通。', 'date');
    const query = buildOfficialQuery(claim, { pageTitle: '深圳出行指南' });
    assert.match(query.webQuery, /深圳地铁11号线/);
    assert.match(query.webQuery, /开通时间/);
  });

  it('product status: searches for on-sale status', async () => {
    const claim = await claimOf('这款产品已经停产。', 'product');
    const query = buildOfficialQuery(claim, { pageTitle: '产品公告' });
    assert.match(query.webQuery, /在售/);
    assert.match(query.webQuery, /状态/);
  });
});
