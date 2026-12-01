// Pins JONO 170: backup/scheduled.ts uses the shared stateDirFreeBytes
// probe (10 s timeout, fail-open NaN) instead of a local statfs copy.
// Run: npm test -- backup-dedup
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'src', 'backup', 'scheduled.ts'), 'utf8');
const util = readFileSync(join(here, '..', 'src', 'util', 'disk-space.ts'), 'utf8');

test('scheduled.ts imports stateDirFreeBytes and has no local statfs probe', () => {
  assert.ok(src.includes("from '../util/disk-space.js'"), 'shared disk-space util imported');
  assert.ok(src.includes('stateDirFreeBytes('), 'call site uses the shared probe');
  assert.ok(!/\bstatfs(Sync)?\b/.test(src), 'no statfs call or import left in scheduled.ts');
  assert.ok(!/async function freeSpaceBytes/.test(src), 'local freeSpaceBytes() removed');
});

test('the shared probe still measures bavail (root-reserved blocks excluded)', () => {
  assert.ok(util.includes('fs.bavail'), 'util probe uses bavail');
  assert.ok(!util.includes('fs.bfree'), 'util probe must not use bfree');
});
