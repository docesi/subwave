// Disk-space guard (#161): the hourly cleanup tick warns when the state
// dir's volume runs low, hysteresis keeps it to one warn per 24 h, and a
// statfs failure skips the tick silently — the watch must never become a
// failure point of its own. The doctor reads the same probe for its
// 'free space' finding.
// Run: `npm test -- disk-space-guard`.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const dir = createTempDir(join(tmpdir(), 'subwave-disk-space-'));
process.env.STATE_DIR = dir;

const {
  diskWarnDecision,
  diskSpaceTick,
  resetDiskSpaceGuardForTests,
  stateDirFreeBytes,
} = await import('../src/util/disk-space.js');

const GIB = 1024 * 1024 * 1024;

test('diskWarnDecision: threshold is max(2 GiB, 5% of total)', () => {
  // 1 GiB free of 100 GiB → warn (both bounds crossed).
  assert.equal(diskWarnDecision(GIB, 100 * GIB), 'warn');
  // 10 GiB free of 100 GiB → ok.
  assert.equal(diskWarnDecision(10 * GIB, 100 * GIB), 'ok');
  // 3 GiB free of 1 TiB → warn: the 2 GiB floor, not 5% (51 GiB).
  assert.equal(diskWarnDecision(3 * GIB, 1024 * GIB), 'warn');
  // NaN / non-positive totals fail safe to ok — never warn on no data.
  assert.equal(diskWarnDecision(Number.NaN, 100 * GIB), 'ok');
  assert.equal(diskWarnDecision(GIB, Number.NaN), 'ok');
  assert.equal(diskWarnDecision(GIB, 0), 'ok');
  // Exactly at the threshold is ok (warn is strictly below).
  assert.equal(diskWarnDecision(5 * GIB, 100 * GIB), 'ok');
});

test('stateDirFreeBytes reports a number for a real dir and never throws', async () => {
  const free = await stateDirFreeBytes();
  assert.equal(typeof free, 'number');
  assert.ok(Number.isFinite(free));
  assert.ok(free > 0);
});

test('stateDirFreeBytes returns NaN, not a throw, when statfs cannot answer', async () => {
  const free = await stateDirFreeBytes(async () => {
    throw new Error('statfs exploded');
  });
  assert.ok(Number.isNaN(free));
});

test('diskSpaceTick: ok→warn logs once, repeats only after 24 h, recovery logs once', async () => {
  resetDiskSpaceGuardForTests();
  const logs: string[] = [];
  const log = (kind: string, msg: string) => logs.push(`${kind}:${msg}`);
  let now = 1_000;
  const clock = () => now;
  // 100 GiB volume, 1 GiB free → warn territory.
  const low = async () => ({ freeBytes: GIB, totalBytes: 100 * GIB });
  // Plenty free → ok.
  const high = async () => ({ freeBytes: 50 * GIB, totalBytes: 100 * GIB });

  await diskSpaceTick(log, { probe: low, now: clock });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^warn:/);

  // Still low an hour later: suppressed, no second warn.
  now += 60 * 60 * 1000;
  await diskSpaceTick(log, { probe: low, now: clock });
  assert.equal(logs.length, 1);

  // 24 h later the warn repeats once.
  now += 25 * 60 * 60 * 1000;
  await diskSpaceTick(log, { probe: low, now: clock });
  assert.equal(logs.length, 2);
  assert.match(logs[1], /^warn:/);

  // Recovery logs one scheduler line and re-arms the warn.
  await diskSpaceTick(log, { probe: high, now: clock });
  assert.equal(logs.length, 3);
  assert.match(logs[2], /^scheduler:.*recovered/i);

  // A fresh warn after recovery logs immediately — no 24 h wait.
  await diskSpaceTick(log, { probe: low, now: clock });
  assert.equal(logs.length, 4);
  assert.match(logs[3], /^warn:/);
});

test('diskSpaceTick: statfs failure or throw skips the tick silently', async () => {
  resetDiskSpaceGuardForTests();
  const logs: string[] = [];
  const log = (kind: string, msg: string) => logs.push(`${kind}:${msg}`);
  const clock = () => 0;

  // Probe answering null (statfs failed) → no log, no throw.
  await diskSpaceTick(log, { probe: async () => null, now: clock });
  // Probe itself throwing → still no throw, no log.
  await diskSpaceTick(log, {
    probe: async () => { throw new Error('nfs hung'); },
    now: clock,
  });
  assert.equal(logs.length, 0);
});

after(async () => {
  await removeTempDir(dir);
});
