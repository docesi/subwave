// Pins JONO 169: doctor's 'free space' finding branches (warn/ok/skip)
// through an injectable SpaceProbe, plus the scheduler cleanup() →
// diskSpaceTick wiring pin. Run: npm test -- disk-space-doctor
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const dir = createTempDir(join(tmpdir(), 'subwave-disk-doctor-'));
process.env.STATE_DIR = dir;
const here = dirname(fileURLToPath(import.meta.url));

const { checkStorage } = await import('../src/doctor/checks-content.js');

const GIB = 1024 * 1024 * 1024;
const space = (free: number, total: number) => async () => ({ freeBytes: free, totalBytes: total });
const failProbe = async () => { throw new Error('statfs exploded'); };

test('free space finding: warn below threshold', async () => {
  const findings = await checkStorage(space(GIB, 100 * GIB));
  const f = findings.find(x => x.label === 'free space');
  assert.equal(f?.status, 'warn');
  assert.ok(f?.hint);
});

test('free space finding: ok above threshold', async () => {
  const findings = await checkStorage(space(10 * GIB, 100 * GIB));
  assert.equal(findings.find(x => x.label === 'free space')?.status, 'ok');
});

test('free space finding: skip when statfs cannot answer', async () => {
  const findings = await checkStorage(failProbe);
  const f = findings.find(x => x.label === 'free space');
  assert.equal(f?.status, 'skip');
  assert.equal(f?.detail, 'statfs unavailable');
});

test('free space finding: skip when the probe answers null', async () => {
  const findings = await checkStorage(async () => null);
  const f = findings.find(x => x.label === 'free space');
  assert.equal(f?.status, 'skip');
  assert.equal(f?.detail, 'statfs unavailable');
});

// Documented edge (JONO 172(2), spec 172 §6.0 option A): a non-finite
// probe answer is 'skip', not a misleading green 'ok' — the default probe
// already maps non-finite statfs data to null → skip, and the injected
// path now lands in the same state. diskWarnDecision(NaN, …) itself stays
// 'ok' (pinned in disk-space-guard.test.ts); only the checkStorage edge
// changed.
test('free space finding: NaN probe data is skip, never warn or ok', async () => {
  const findings = await checkStorage(space(Number.NaN, 100 * GIB));
  const f = findings.find(x => x.label === 'free space');
  assert.equal(f?.status, 'skip');
  assert.equal(f?.detail, 'probe returned non-finite values');
});

test('scheduler cleanup() awaits diskSpaceTick inside its own try/catch', () => {
  const src = readFileSync(join(here, '..', 'src', 'broadcast', 'scheduler.ts'), 'utf8');
  const start = src.indexOf('async function cleanup()');
  const end = src.indexOf('// Nightly health check');
  assert.ok(start >= 0 && end > start, 'cleanup() bounds must be found');
  const cleanupBody = src.slice(start, end);
  assert.ok(cleanupBody.length > 500, 'cleanup body slice is suspiciously small');
  const tickAt = cleanupBody.indexOf('await diskSpaceTick(');
  assert.ok(tickAt >= 0, 'cleanup must tick the disk guard');
  const tryAt = cleanupBody.lastIndexOf('try', tickAt);
  const catchAt = cleanupBody.indexOf('catch', tickAt);
  assert.ok(tryAt >= 0 && catchAt > tickAt, 'tick must sit inside a try/catch');
  assert.ok(cleanupBody.slice(catchAt).includes('Disk space check failed'),
    'tick failure must be caught and logged, not thrown');
  // JONO 172(4): the text checks above can pass with the call outside the
  // try — pin the structure too. `[^}]*` stops at the first brace, so keep
  // the lastIndexOf pairing alongside (spec 172 §6 #4).
  assert.ok(/try\s*\{[^}]*await diskSpaceTick\(/.test(cleanupBody),
    'diskSpaceTick must be awaited inside the try block');
});

after(async () => {
  await removeTempDir(dir);
});
