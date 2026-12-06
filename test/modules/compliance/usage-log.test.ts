import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { describe, it } from 'node:test';
import { hasSensitiveInfo, redactForLog, UsageMeter } from '../../../src/modules/compliance/index.ts';

describe('redactForLog', () => {
  it('hides the home directory and personal identifiers', () => {
    const raw = `读取 ${homedir()}\\.freshlens\\bocha.key，联系 13800138000 或 user@example.com`;
    const safe = redactForLog(raw);
    assert.doesNotMatch(safe, new RegExp(homedir().replace(/\\/g, '\\\\')));
    assert.doesNotMatch(safe, /13800138000/);
    assert.doesNotMatch(safe, /user@example\.com/);
    assert.match(safe, /~/);
  });

  it('detects personal information before external search', () => {
    assert.equal(hasSensitiveInfo('电话 13800138000'), true);
    assert.equal(hasSensitiveInfo('邮箱 user@example.com'), true);
    assert.equal(hasSensitiveInfo('身份证 110101199001011234'), true);
    assert.equal(hasSensitiveInfo('深圳湾公园 6:00-23:00'), false);
  });
});

describe('UsageMeter', () => {
  it('counts searches and model calls', () => {
    const meter = new UsageMeter();
    meter.recordSearch();
    meter.recordSearch(2);
    meter.recordLlm();
    const snapshot = meter.snapshot();
    assert.equal(snapshot.searches, 3);
    assert.equal(snapshot.llmCalls, 1);
    assert.ok(Date.parse(snapshot.startedAt) > 0);
  });
});
