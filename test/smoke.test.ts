import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('toolchain smoke', () => {
  it('runs typescript test files with node:test', () => {
    const value: number = 1 + 1;
    assert.equal(value, 2);
  });
});
