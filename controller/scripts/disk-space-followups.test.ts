// Pins JONO 172: six review follow-ups from rows 169-171 — probe-timeout
// documentation, the non-finite-probe 'skip' edge, the leaf-module pin,
// the try/catch structural pin, and the multi-process warn note.
// Run: npm test -- disk-space-followups
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const dir = createTempDir(join(tmpdir(), 'subwave-disk-followups-'));
process.env.STATE_DIR = dir;
const here = dirname(fileURLToPath(import.meta.url));
const diskSrc = readFileSync(join(here, '..', 'src', 'util', 'disk-space.ts'), 'utf8');
const schedSrc = readFileSync(join(here, '..', 'src', 'broadcast', 'scheduler.ts'), 'utf8');

const { checkStorage } = await import('../src/doctor/checks-content.js');
const GIB = 1024 * 1024 * 1024;
const freeSpace = async (findings: { label: string; status: string; detail?: string }[]) =>
  findings.find(x => x.label === 'free space');

test('172(3): disk-space.ts stays a leaf module (no backup/broadcast imports)', () => {
  // Scan every module specifier, not just single-line `import ` rows, so a
  // multiline import or a side-effect import cannot slip through (QA §5 #4).
  const specifiers = [...diskSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
  specifiers.push(...[...diskSrc.matchAll(/^import\s+['"]([^'"]+)['"]/gm)].map(m => m[1]));
  assert.ok(specifiers.length > 0, 'expected at least one import');
  assert.ok(specifiers.every(s => s.startsWith('node:') || s === '../config.js'),
    `only node: builtins and config.js allowed, got: ${specifiers.join(', ')}`);
  // A lazy cycle is still a cycle: catch dynamic imports and require too.
  assert.ok(!/await\s+import\(|\brequire\(/.test(diskSrc),
    'no dynamic import or require in the leaf module');
});

test('172(4): scheduler cleanup awaits diskSpaceTick inside try{}', () => {
  const start = schedSrc.indexOf('async function cleanup()');
  const end = schedSrc.indexOf('// Nightly health check');
  assert.ok(start >= 0 && end > start, 'cleanup boundaries found');
  const body = schedSrc.slice(start, end);
  assert.ok(/try\s*\{[^}]*await diskSpaceTick\(/.test(body),
    'tick call must sit inside the try block');
});

// Documentation pins (spec 172 §5 #5): these guard the written contract,
// not runtime behaviour — the code they describe is pinned elsewhere.
test('172(1)(6): header documents probe-timeout bypass + multi-process warn', () => {
  assert.ok(/injected probe[\s\S]{0,300}timeout|timeout[\s\S]{0,300}injected probe/i.test(diskSrc),
    'SpaceProbe documents that an injected probe bypasses the 10 s timeout');
  assert.ok(/N processes|each warn independently|cross-process dedup/i.test(diskSrc),
    'header documents the accepted N-process duplicate warns');
});

test('172(5): non-finite probe is skip; zero-total and null stay as pinned', async () => {
  const nan = await checkStorage(async () => ({ freeBytes: Number.NaN, totalBytes: 100 * GIB }));
  const fNan = await freeSpace(nan);
  assert.equal(fNan?.status, 'skip');
  assert.equal(fNan?.detail, 'probe returned non-finite values');

  // totalBytes = 0 is finite: diskWarnDecision handles it → 'ok'.
  const zero = await checkStorage(async () => ({ freeBytes: GIB, totalBytes: 0 }));
  assert.equal((await freeSpace(zero))?.status, 'ok');

  // null probe (statfs could not answer) → skip, honest detail.
  const nul = await checkStorage(async () => null);
  const fNul = await freeSpace(nul);
  assert.equal(fNul?.status, 'skip');
  assert.equal(fNul?.detail, 'statfs unavailable');

  // Broken input (undefined field) must not throw → skip.
  const broken = await checkStorage(async () => ({ freeBytes: undefined, totalBytes: 100 * GIB }) as never);
  assert.equal((await freeSpace(broken))?.status, 'skip');
});

after(async () => {
  await removeTempDir(dir);
});
