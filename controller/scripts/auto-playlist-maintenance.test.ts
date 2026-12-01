import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred } from './test-utils/async.js';
import { readFileSync } from 'node:fs';
import cron from 'node-cron';
import { autoPlaylistRefreshCron, createAutoPlaylistRefreshRunner } from '../src/broadcast/auto-playlist-maintenance.js';
import { createAutoPlaylistRefresh } from '../src/broadcast/auto-playlist-refresh.js';

const scheduler = readFileSync(new URL('../src/broadcast/scheduler.ts', import.meta.url), 'utf8');

test('routine cleanup is off the session boundary and cannot overlap itself', () => {
  assert.match(scheduler, /cron\.schedule\('2 \* \* \* \*', cleanup, \{ noOverlap: true \}\)/);
});


test('default refresh is hourly at :07, with legacy hourly and every-minute compatibility', () => {
  assert.equal(autoPlaylistRefreshCron(60), '7 * * * *');
  assert.equal(autoPlaylistRefreshCron(61), '7 * * * *');
  assert.equal(autoPlaylistRefreshCron(90), '7 * * * *');
  assert.equal(autoPlaylistRefreshCron(1), '* * * * *');
  assert.equal(autoPlaylistRefreshCron(15), '7,22,37,52 * * * *');
});

const gaps = (minutes: number[]) => minutes.map((m, i) =>
  (minutes[(i + 1) % minutes.length] - m + 60) % 60 || 60).sort((a, b) => a - b);

test('every interval 2..60 preserves legacy cadence across hours without :00 or :02', () => {
  for (let interval = 2; interval <= 60; interval++) {
    const expr = autoPlaylistRefreshCron(interval);
    assert.ok(cron.validate(expr), expr);
    const minutes = expr.split(' ')[0].split(',').map(Number);
    const legacy = Array.from({ length: 60 }, (_, m) => m).filter(m => m % interval === 0);
    assert.equal(minutes.length, legacy.length, expr);
    assert.equal(new Set(minutes).size, minutes.length, expr);
    assert.ok(!minutes.includes(0) && !minutes.includes(2), expr);
    assert.deepEqual(gaps(minutes), gaps(legacy), expr);
  }
});

test("a whole-hour station's schedule is unchanged by the station-boundary minute", () => {
  for (let interval = 1; interval <= 60; interval++) {
    assert.equal(autoPlaylistRefreshCron(interval, 0), autoPlaylistRefreshCron(interval), `interval ${interval}`);
  }
});

test("a fractional-offset station's refresh keeps off its :00 too, wherever a rotation allows", () => {
  // The station's :00 sits at process :15, :30 or :45 (time.ts
  // stationHourStartProcessMinute). An every-2 refresh cannot miss :00, :02 and
  // a :15 or :45 boundary, and keeps the legacy schedule instead.
  for (const boundary of [15, 30, 45]) {
    for (let interval = 2; interval <= 60; interval++) {
      const expr = autoPlaylistRefreshCron(interval, boundary);
      assert.ok(cron.validate(expr), expr);
      const minutes = expr.split(' ')[0].split(',').map(Number);
      const legacy = Array.from({ length: 60 }, (_, m) => m).filter(m => m % interval === 0);
      assert.equal(minutes.length, legacy.length, expr);
      assert.ok(!minutes.includes(0) && !minutes.includes(2), expr);
      assert.deepEqual(gaps(minutes), gaps(legacy), expr);
      const avoidable = !(interval === 2 && boundary !== 30);
      if (avoidable) assert.ok(!minutes.includes(boundary), `interval ${interval}, boundary :${boundary}: ${expr}`);
      else assert.equal(expr, autoPlaylistRefreshCron(interval), `interval ${interval}, boundary :${boundary} falls back`);
    }
  }
  // The issue's example: every 8 minutes from :07 reaches :15, a Nepal station's :00.
  assert.ok(autoPlaylistRefreshCron(8).split(' ')[0].split(',').includes('15'));
  assert.ok(!autoPlaylistRefreshCron(8, 15).split(' ')[0].split(',').includes('15'));
});



test('idle periodic work starts, repeated busy slots skip without catch-up', async () => {
  const build = deferred();
  let starts = 0;
  const runner = createAutoPlaylistRefreshRunner(() => { starts++; return build.promise; });
  const first = runner.refreshScheduled();
  assert.equal(starts, 1);
  assert.equal(await runner.refreshScheduled(), false);
  assert.equal(await runner.refreshScheduled(), false);
  build.resolve();
  assert.equal(await first, true);
  assert.equal(starts, 1);
  assert.equal(await runner.refreshScheduled(), true);
  assert.equal(starts, 2);
});

for (const scheduledFirst of [false, true]) {
  test(`immediate calls start independently during ${scheduledFirst ? 'periodic' : 'immediate'} work; all builds block periodic admission`, async () => {
    const first = deferred();
    const second = deferred();
    const pending = [first, second];
    const runner = createAutoPlaylistRefreshRunner(() => pending.shift()!.promise);
    const a = scheduledFirst ? runner.refreshScheduled() : runner.refresh();
    const b = runner.refresh();
    assert.equal(pending.length, 0, 'both adapters start before either settles');
    assert.equal(await runner.refreshScheduled(), false);
    first.resolve();
    await a;
    assert.equal(await runner.refreshScheduled(), false, 'second build remains active');
    second.resolve();
    await b;
  });
}

for (const scheduled of [false, true]) {
  test(`${scheduled ? 'periodic' : 'immediate'} failures propagate and release admission`, async () => {
    const first = deferred();
    let starts = 0;
    const runner = createAutoPlaylistRefreshRunner(() => ++starts === 1 ? first.promise : Promise.resolve());
    const call = scheduled ? runner.refreshScheduled() : runner.refresh();
    const error = new Error('build failed');
    const rejected = assert.rejects(call, err => err === error);
    first.reject(error);
    await rejected;
    assert.equal(await runner.refreshScheduled(), true);
    assert.equal(starts, 2);
  });
}

test('only the periodic cron uses scheduled admission; startup and the exported API stay immediate', () => {
  assert.match(scheduler, /export async function refreshAutoPlaylist\(\{ automatic = false \} = \{\}\) \{\s*return playlistRefresh\.request\(\{ automatic \}\);/);
  assert.match(scheduler, /createAutoPlaylistRefreshRunner\(async \(\) => \{\s*await refreshAutoPlaylist\(\{ automatic: true \}\);\s*\}, playlistRefresh\.isBusy\)/);
  assert.match(scheduler, /export function startScheduler\(\) \{\s*refreshAutoPlaylist\(\{ automatic: true \}\)\.catch/);
  assert.match(scheduler, /const expr = autoPlaylistRefreshCron\(config\.show\.autoQueueRefreshMinutes, stationHourStartProcessMinute\(\)\);\s*autoPlaylistRefreshTask\?\.destroy\(\);\s*autoPlaylistRefreshTask = cron\.schedule\(expr, async \(\) => \{/);
  // A zone change moves the station's :00, so the task follows it.
  assert.match(scheduler, /let refreshCron = scheduleAutoPlaylistRefresh\(\);\s*onStationTimezoneChange\(\(\) => \{\s*const next = scheduleAutoPlaylistRefresh\(\);/);
  assert.match(scheduler, /await autoPlaylistRefresh\.refreshScheduled\(\)/);
  assert.match(scheduler, /Auto-playlist periodic refresh skipped/);
  assert.match(scheduler, /Periodic playlist failed/);
  assert.match(scheduler, /Scheduler started · auto-playlist: \$\{refreshCron\} · cleanup: 2 \* \* \* \*/);
});

test('maintenance leaves talk, session and programme sequencing on their existing clock', () => {
  assert.match(scheduler, /cron\.schedule\('\* \* \* \* \*', talkTick\);/);
  // The roll follows the station hour and show (#2234, #2254; station-hour-roll.test.ts).
  assert.match(scheduler, /if \(sessionRollDue\(lastTickPosition\(\), position\)\) \{[\s\S]*?await rollSessionNow\(\{ airHandoff: false, reason: 'scheduled boundary' \}\)/);
  assert.ok(scheduler.indexOf('await programme.ensurePlan(ctx);') < scheduler.indexOf('await djAgent.runPersonaHandoff(queue, ctx);'));
  assert.match(scheduler, /cron\.schedule\('23 \* \* \* \*', scheduledBackupTick\);/);
  assert.match(scheduler, /cron\.schedule\('17 4 \* \* \*', nightlyDoctor\);/);
  assert.match(scheduler, /cron\.schedule\('\*\/5 \* \* \* \*', overrideJanitor\);/);
});

test('periodic ticks and show changes serialize into ordered builds', async () => {
  let show = 'first';
  const published: string[] = [];
  const writer = createAutoPlaylistRefresh({ build: async () => {
    published.push(show);
    return 'refreshed';
  } });
  const runner = createAutoPlaylistRefreshRunner(async () => {
    await writer.request({ automatic: true });
  }, writer.isBusy);
  await runner.refreshScheduled();
  show = 'latest';
  await writer.request({ automatic: true });
  assert.deepEqual(published, ['first', 'latest']);
});

test('periodic admission sees active manual and queued show work without creating catch-up work', async () => {
  const first = deferred();
  const second = deferred();
  let starts = 0;
  const writer = createAutoPlaylistRefresh({ build: async () => {
    const gate = ++starts === 1 ? first : second;
    await gate.promise;
    return 'refreshed';
  } });
  const runner = createAutoPlaylistRefreshRunner(async () => {
    await writer.request({ automatic: true });
  }, writer.isBusy);
  const manual = writer.request({ automatic: false });
  // Busy includes a request waiting for its first microtask, not only builds.
  assert.equal(await runner.refreshScheduled(), false);
  const show = writer.request({ automatic: true });
  assert.equal(await runner.refreshScheduled(), false);
  first.resolve();
  await manual;
  assert.equal(await runner.refreshScheduled(), false);
  second.resolve();
  await show;
  assert.equal(writer.isBusy(), false);
  assert.equal(starts, 2, 'both requested builds execute; skipped periodic ticks add no work');
});

test('a failed automatic build stays pending and the resume flush retries it', async () => {
  let fail = true;
  let starts = 0;
  const first = deferred();
  const writer = createAutoPlaylistRefresh({ build: async () => {
    if (++starts === 1) { await first.promise; if (fail) throw new Error('catalogue unavailable'); }
    return 'refreshed';
  } });
  const runner = createAutoPlaylistRefreshRunner(async () => {
    await writer.request({ automatic: true });
  }, writer.isBusy);
  const rejected = assert.rejects(writer.request({ automatic: true }), /catalogue unavailable/);
  first.reject(new Error('catalogue unavailable'));
  await rejected;
  assert.equal(writer.isBusy(), false);
  fail = false;
  assert.equal(await runner.refreshScheduled(), true);
  await writer.flushPending();
  assert.equal(starts, 2);
});

test('manual refresh builds during an in-flight automatic one; periodic admission still sees the busy writer', async () => {
  let starts = 0;
  const first = deferred();
  const writer = createAutoPlaylistRefresh({ build: async () => {
    if (++starts === 1) await first.promise;
    return 'refreshed';
  } });
  const runner = createAutoPlaylistRefreshRunner(async () => {
    await writer.request({ automatic: true });
  }, writer.isBusy);
  const auto = writer.request({ automatic: true });
  const manual = writer.request({ automatic: false });
  assert.equal(await runner.refreshScheduled(), false);
  first.resolve();
  await Promise.all([auto, manual]);
  assert.equal(starts, 2, 'both requested builds execute; skipped periodic ticks add no work');
});

// #158: idle no longer gates the coast build — the archive records the
// programme through idle windows and auto.m3u is its only music source, so an
// automatic refresh during idle must run, never return 'deferred'.
test('automatic refreshes are never deferred — idle is not a gate', async () => {
  const published: string[] = [];
  const c = createAutoPlaylistRefresh({ build: async () => { published.push('built'); return 'refreshed'; } });
  assert.equal(await c.request({ automatic: true }), 'refreshed');
  assert.equal(await c.request({ automatic: true }), 'refreshed');
  assert.deepEqual(published, ['built', 'built']);
});

test('a build-level deferred result stays pending and flush rebuilds it', async () => {
  let deferOnce = true;
  const published: string[] = [];
  const c = createAutoPlaylistRefresh({ build: async () => {
    if (deferOnce) { deferOnce = false; return 'deferred'; }
    published.push('resumed');
    return 'refreshed';
  } });
  assert.equal(await c.request({ automatic: true }), 'deferred');
  await c.flushPending();
  assert.deepEqual(published, ['resumed']);
});



test('failed refresh rejects but remains retryable on flush', async () => {
  let fail = true;
  const published: string[] = [];
  const c = createAutoPlaylistRefresh({ build: async () => {
    if (fail) throw new Error('catalogue unavailable');
    published.push('retry');
    return 'refreshed';
  } });
  await assert.rejects(c.request({ automatic: true }), /catalogue unavailable/);
  fail = false;
  await c.flushPending();
  assert.deepEqual(published, ['retry']);
});

test('overlapping requests serialize writes and coalesce queued automatic work without losing it', async () => {
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(r => { started = r; });
  const blocked = new Promise<void>(r => { release = r; });
  const published: string[] = [];
  let builds = 0;
  const c = createAutoPlaylistRefresh({ build: async () => {
    if (++builds === 1) { started(); await blocked; }
    published.push(`build ${builds}`);
    return 'refreshed';
  } });
  const first = c.request({ automatic: true });
  await entered;
  const next = c.request({ automatic: true });
  const same = c.request({ automatic: true });
  const manual = c.request({ automatic: false });
  assert.deepEqual(published, []);
  release();
  await Promise.all([first, next, same, manual]);
  assert.deepEqual(published, ['build 1', 'build 2', 'build 3']);
});

test('production rechecks policy before replacing watched file, and startup awaits adoption', () => {
  const start = scheduler.indexOf('async function refreshAutoPlaylistInner');
  assert.ok(start >= 0, 'refresh builder must exist');
  const inner = scheduler.slice(start);
  const gate = inner.indexOf("if (epoch !== autoPlaylistPolicyEpoch || policyKey !== autoPlaylistPolicyKey() || currentKey !== buildKey)");
  const write = inner.indexOf('writeFileAtomicSync(config.liquidsoap.autoPlaylist');
  assert.ok(gate >= 0, 'pre-publication gate must exist');
  assert.ok(write >= 0, 'watched file publication must exist');
  assert.ok(gate < write, 'policy recheck must precede publication');
  assert.ok(!inner.includes('canPublish'), 'idle no longer gates publication (#158)');
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  // The resume hook still flushes the deferred refresh when the show is the same.
  assert.match(server, /await startStreamIdleMonitor\(async \(\{ showChanged \}\) => \{\s+if \(!showChanged\) return flushPendingAutoPlaylist\(\);/);
  const adopt = server.indexOf('await startStreamIdleMonitor(');
  const schedule = server.indexOf('  startScheduler();');
  assert.ok(adopt >= 0, 'awaited adoption must exist');
  assert.ok(schedule >= 0, 'scheduler startup must exist');
  assert.ok(adopt < schedule);
});
