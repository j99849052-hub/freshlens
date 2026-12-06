import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compoundDetails } from '../../../src/modules/verdict/checkers/search/compound-details.ts';
import { ongoingDayRange } from '../../../src/modules/verdict/checkers/search/day-range-update.ts';

const HEADING = '这些新增的火车票预约购票服务，你都知道吗？';

describe('compoundDetails trigger tightening', () => {
  it('does not trigger for a sentence with a single day range', () => {
    const outcome = compoundDetails(
      '京沪高铁试点新增火车票预约购票服务，旅客可在开车前第60天至第17天填报预约需求。',
      HEADING,
    );
    assert.equal(outcome, undefined, '单个天数范围不应进入级联细节核验');
  });

  it('requires at least two day ranges before entering the compound path', () => {
    const outcome = compoundDetails(
      '京沪高铁试点新增火车票预约购票服务，在列车开车前第60天至第17天填报预约需求，铁路12306系统将于开车前第20天至第16天兑现预约订单。',
      HEADING,
    );
    assert.ok(outcome, '两个天数范围应进入级联细节核验');
    assert.equal(outcome?.details.length, 2);
  });

  it('keeps a booking request and the settlement of that booking as separate operations', () => {
    const outcome = ongoingDayRange(
      '京沪高铁试点火车票预约购票服务，在开车前第60天至第17天填报预约需求，在开车前第20天至第16天兑现预约订单。',
      HEADING,
    );
    assert.deepEqual(outcome?.rules.map(rule => rule.action), ['预约', '兑现']);
  });

  it('caps the detail count to keep the compound path narrow', () => {
    const outcome = compoundDetails(
      '京沪高铁试点新增火车票预约购票服务：第1天至第2天填报，第3天至第4天兑现，第5天至第6天调整，第7天至第8天生效。',
      HEADING,
    );
    assert.equal(outcome, undefined, '细节超过 3 项时不进入级联路径');
  });
});
