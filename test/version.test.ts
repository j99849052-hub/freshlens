import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const ROOT = new URL('../', import.meta.url);

describe('version consistency', () => {
  it('keeps package, manifest and content script versions in sync', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')) as { version: string };
    const lock = JSON.parse(
      readFileSync(new URL('package-lock.json', ROOT), 'utf8'),
    ) as { version: string; packages: Record<string, { version?: string }> };
    const manifest = JSON.parse(
      readFileSync(new URL('extension/manifest.json', ROOT), 'utf8'),
    ) as { version: string };
    const content = readFileSync(new URL('extension/content/content-script.js', ROOT), 'utf8');
    const match = /version:\s*'([^']+)'/.exec(content);

    assert.ok(match, '内容脚本应暴露版本号');
    assert.equal(manifest.version, pkg.version);
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages['']?.version, pkg.version);
    assert.equal(match[1], pkg.version);
  });
});
