import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { FileAnnotationCache } from '../../../src/modules/storage/index.ts';

describe('FileAnnotationCache', () => {
  it('persists entries across instances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'freshlens-cache-'));
    try {
      const file = join(dir, 'cache.json');
      const first = new FileAnnotationCache<string>(file, 60_000, () => 1_000);
      first.set('k', 'v', 60_000);
      first.flush();

      const restarted = new FileAnnotationCache<string>(file, 60_000, () => 2_000);
      assert.equal(restarted.get('k'), 'v');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops expired entries when loading', () => {
    const dir = mkdtempSync(join(tmpdir(), 'freshlens-cache-'));
    try {
      const file = join(dir, 'cache.json');
      const first = new FileAnnotationCache<string>(file, 60_000, () => 1_000);
      first.set('k', 'v', 60_000);
      first.flush();

      const restarted = new FileAnnotationCache<string>(file, 60_000, () => 70_000);
      assert.equal(restarted.get('k'), undefined);
      assert.equal(restarted.size(), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists invalidation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'freshlens-cache-'));
    try {
      const file = join(dir, 'cache.json');
      const first = new FileAnnotationCache<string>(file, 60_000, () => 1_000);
      first.set('k', 'v', 60_000);
      first.invalidate('k');
      first.flush();

      const restarted = new FileAnnotationCache<string>(file, 60_000, () => 2_000);
      assert.equal(restarted.get('k'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
