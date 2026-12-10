// Pins how a per-skill `cron:` fire speaks once its gates pass
// (scheduler.speakSkillCron, #2259).
//
// Two directions, and the OFF one is the one that matters most:
//
//  - SWITCH OFF IS THE PRE-#2259 STATION. djTalkOnlyBetweenTracks defaults off,
//    so this is every default install. The fire takes no claim and enters NO
//    talk-air scope. A scope is what suppressScheduledSpeechDuringHandoff and
//    the queue's one-boundary rule key on, so wrapping the immediate path would
//    start dropping cron speech during a show handoff on stations that never
//    touched the switch.
//  - SWITCH ON, the fire claims the boundary, speaks inside the 'next-track'
//    scope, and stands down before generating while a clip waits.
//
// STATE_DIR is redirected before the first import, like skill-cron-gates.test.ts.
//
// Run: `npm test -- skill-cron-placement`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const root = createTempDir(join(tmpdir(), 'subwave-skill-cron-placement-'));
process.env.STATE_DIR = root;

const settings = await import('../src/settings.js');
const { queue } = await import('../src/broadcast/queue.js');
const { skillCronTalkClaim, speakSkillCron, syncSkillCrons, skillCronRetryWindowOpen } = await import('../src/broadcast/scheduler.js');
const { currentTalkAir, inTalkAirScope, scheduledTalkAir, suppressScheduledSpeechDuringHandoff } =
  await import('../src/broadcast/talk-air.js');
const listeners = await import('../src/broadcast/listeners.js');
const registry = await import('../src/skills/registry.js');
const cron = (await import('node-cron')).default;
const { config } = await import('../src/config.js');
const { writeSilentWav } = await import('../src/audio/wav-silence.js');
const store = await import('../src/settings/store.js');

const clip = (text: string) => [{ text, wavPath: join(root, `${text}.wav`), persona: null, meta: {} }];

// What the skill's speech would see from inside the fire.
async function fire(kind = 'news') {
  let seen: { air: string; scoped: boolean; droppedDuringHandoff: boolean } | null = null;
  await speakSkillCron(kind, scheduledTalkAir(), async () => {
    seen = {
      air: currentTalkAir(),
      scoped: inTalkAirScope(),
      droppedDuringHandoff: suppressScheduledSpeechDuringHandoff(kind, true),
    };
  });
  return seen;
}

test('with the switch off a cron fire speaks outside any scope, as before #2259', async () => {
  await settings.update({ djTalkOnlyBetweenTracks: false } as never);
  queue._pendingVoice = null;
  assert.deepEqual(await fire(), { air: 'immediate', scoped: false, droppedDuringHandoff: false },
    'a default station keeps airing cron speech during a show handoff');
});

test('with the switch off a waiting clip does not stand the fire down', async () => {
  await settings.update({ djTalkOnlyBetweenTracks: false } as never);
  queue._pendingVoice = null;
  queue.holdForNextTrack('station-id', clip('ident'));
  assert.notEqual(await fire(), null, 'no claim and no stand-down with the switch off');
  queue._pendingVoice = null;
});

test('with the switch on a cron fire speaks inside the next-track scope', async () => {
  await settings.update({ djTalkOnlyBetweenTracks: true } as never);
  queue._pendingVoice = null;
  assert.deepEqual(await fire(), { air: 'next-track', scoped: true, droppedDuringHandoff: true });
});

test('with the switch on a cron fire stands down before generating while a clip waits', async () => {
  await settings.update({ djTalkOnlyBetweenTracks: true } as never);
  queue._pendingVoice = null;
  queue.holdForNextTrack('station-id', clip('ident'));
  assert.equal(await fire(), null, 'the skill never ran');
  assert.equal(queue.pendingVoiceTalk()?.kind, 'station-id', 'and the ident keeps the boundary');
  queue._pendingVoice = null;
});

test('a claim carries the moment it was taken, so the 20-minute pending bound applies', async t => {
  // talkTick hands the claim to the planner as pending speech. Stamped with
  // each tick's own now, a fire stuck generating would hold every row forever;
  // stamped with the claim time it ages out like any waiting clip.
  await settings.update({ djTalkOnlyBetweenTracks: true } as never);
  queue._pendingVoice = null;
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const seen: unknown[] = [];
  await speakSkillCron('news', 'next-track', async () => {
    seen.push(skillCronTalkClaim());
    t.mock.timers.tick(25 * 60_000);
    seen.push(skillCronTalkClaim());
  });
  const claim = { kind: 'news', queuedAt: 1_000_000, generating: true };
  assert.deepEqual(seen, [claim, claim], 'the claim does not refresh while the fire generates');
  assert.equal(skillCronTalkClaim(), null, 'and it is released with the fire');
});

test('with the switch off a cron fire takes no claim', async () => {
  await settings.update({ djTalkOnlyBetweenTracks: false } as never);
  let claim: unknown = 'unset';
  await speakSkillCron('news', 'immediate', async () => { claim = skillCronTalkClaim(); });
  assert.equal(claim, null);
});

test('registered news cron retries after banter with fresh listeners', async t => {
  let mono = 100;
  t.mock.method(performance, 'now', () => mono);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 6, 30) });
  const { setStationTimezone } = await import('../src/time.js');
  setStationTimezone('UTC');
  assert.equal(skillCronRetryWindowOpen(new Date(), new Date(Date.now() + 8 * 60_000 + 59_999)), true,
    '38:59.999 is inside station-id’s retry window');
  assert.equal(skillCronRetryWindowOpen(new Date(), new Date(Date.now() + 9 * 60_000)), false,
    '39:00 closes the window');
  assert.equal(listeners.listenerSampleFresh(100, 15_100), true, '15000 ms is fresh');
  assert.equal(listeners.listenerSampleFresh(100, 15_101), false, '15001 ms is stale');
  assert.equal(listeners.listenerSampleFresh(100, 99), false, 'future sample is invalid');

  const oldFetch = globalThis.fetch;
  const oldPending = queue._pendingVoice;
  t.after(() => {
    listeners.setStreamIdle(false);
    registry.replaceLoadedCapabilities([]);
    syncSkillCrons();
    queue._pendingVoice = oldPending;
    globalThis.fetch = oldFetch;
    setStationTimezone('');
  });
  const boundaryEvents: boolean[] = [];
  const fires: boolean[] = [];
  const airCalls: string[] = [];
  let expireDuringVoiceWait = false, handoffsWritten = 0, spokenCalls = 0;
  let latestFireIsRetry = false;
  let expireDuringRender = false;
  let finishRetry!: () => void;
  const retryDone = new Promise<void>(resolve => { finishRetry = resolve; });
  const listenerCount = 1;
  globalThis.fetch = async (input: string | URL | Request) => {
    assert.equal(String(input), config.icecast.statusUrl);
    return new Response(JSON.stringify({ icestats: { source: [{ listenurl: '/stream.mp3', listeners: listenerCount }] } }));
  };
  const wav = join(root, 'sample.wav');
  await writeSilentWav(wav, 1000);
  t.mock.method(queue, '_speak', async () => wav);
  t.mock.method(queue, 'persist', () => {});
  t.mock.method(queue, 'persistRecentPlays', () => {});
  t.mock.method(queue, 'runPickCycle', () => {});
  t.mock.method(queue, '_airVoice', async (_target: string, _path: string, text: string, _gain?: number, options?: { beforeWrite?: () => boolean }) => {
    if (expireDuringVoiceWait) { expireDuringVoiceWait = false; await Promise.resolve(); mono += 16_001; }
    if (options?.beforeWrite && !options.beforeWrite()) return null as never;
    handoffsWritten++;
    airCalls.push(text);
    return { voiceId: text, clipMs: 1000, aired: Promise.resolve(Date.now()) } as never;
  });
  t.mock.method(queue, 'onSpoken', async () => { spokenCalls++; return true; });
  registry.replaceLoadedCapabilities([{ kind: 'news', skill: 'news', seeded: true, cronExpression: '0 0 0 1 1 *' } as never]);
  store.setCache({ ...settings.get(), djTalkOnlyBetweenTracks: true });
  setStationTimezone('UTC');
  const beforeCrons = new Set(cron.getTasks().values());
  syncSkillCrons({
    context: async () => ({ at: new Date().toISOString() } as never),
    onFire: (_kind, retry) => { fires.push(retry); latestFireIsRetry = retry; },
    onBoundary: occupied => boundaryEvents.push(occupied),
    run: async () => {
      if (expireDuringRender) mono += 16_001;
      await queue.announce('A fresh headline', 'news');
      if (latestFireIsRetry) finishRetry();
      return {} as never;
    },
  });
  const task = [...cron.getTasks().values()].find(x => !beforeCrons.has(x));
  assert.ok(task, 'news cron is registered in node-cron');
  const track = (title: string) => ({ title, artist: 'test', timestamp: Date.now() / 1000 } as never);

  await listeners.probeListenerCount();
  assert.equal(listeners.lastSampleAt(), mono, 'successful poll stamps the monotonic sample time');
  mono += 16_001;
  await task.execute();
  assert.deepEqual(fires, [false]);
  assert.equal(airCalls.length, 0, 'a stale positive sample is rejected before generation');
  queue.onTrackStarted({ title: 'stale-boundary', artist: 'test', timestamp: Date.now() / 1000 } as never);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fires.length, 1, 'a stale sample cannot create a later retry');

  mono += 1;
  await listeners.probeListenerCount();
  expireDuringRender = true;
  await task.execute();
  expireDuringRender = false;
  assert.equal(queue.pendingVoiceTalk()?.kind, 'news', 'the fresh scheduler sample reaches the queue');
  queue.onTrackStarted({ title: 'news-expired-before-air', artist: 'test', timestamp: Date.now() / 1000 } as never);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(airCalls.length, 0, 'a sample that expires while queued is dropped at the air gate');
  assert.equal(queue.pendingVoiceTalk(), null, 'the expired item is dropped rather than held again');

  mono += 1;
  await listeners.probeListenerCount();
  assert.equal(listeners.listenerSampleFresh(listeners.lastSampleAt(), mono), true, 'sample is fresh at the queue check');
  expireDuringVoiceWait = true;
  await task.execute();
  const firesBeforeWriteWaitBoundary = fires.length;
  queue.onTrackStarted(track('news-expired-during-voice-wait'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(handoffsWritten, 0, 'freshness is checked again after the voice-chain/jingle wait');
  assert.equal(airCalls.length, 0);
  assert.equal(spokenCalls, 0, 'a rejected write is not recorded as spoken');
  assert.equal(queue.pendingVoiceTalk(), null);
  queue.onTrackStarted(track('news-after-expired-write'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fires.length, firesBeforeWriteWaitBoundary, 'a final-write drop is not retried');

  mono += 1;
  listeners.setStreamIdle(true);
  await listeners.probeListenerCount();
  await task.execute();
  assert.equal(fires.length, 4);
  queue.onTrackStarted({ title: 'no-listener-boundary', artist: 'test', timestamp: Date.now() / 1000 } as never);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fires.length, 4, 'nobody listening is not retried');
  listeners.setStreamIdle(false);

  mono += 1;
  await listeners.probeListenerCount();
  queue.holdForNextTrack('banter', [{ text: 'banter line', wavPath: wav, persona: null, meta: {} }]);
  await task.execute();
  assert.deepEqual(fires, [false, false, false, false, false]);
  queue.onTrackStarted(track('banter-boundary'));
  await new Promise(resolve => setImmediate(resolve));
  queue.onTrackStarted(track('free-boundary-a'));
  queue.onTrackStarted(track('free-boundary-b'));
  await retryDone;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(boundaryEvents.slice(-3), [true, false, false]);
  assert.equal(fires.filter(Boolean).length, 1, 'only one actual free boundary retries the registered task callback');
  assert.equal(queue.pendingVoiceTalk()?.kind, 'news', 'the retry reserves the next boundary through queue.announce');
  queue.onTrackStarted(track('news-air-boundary'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(airCalls.filter(text => text === 'A fresh headline').length, 1,
    'one registered retry produces one spoken headline');

});

test.after(async () => {
  queue._pendingVoice = null;
  await settings.update({ djTalkOnlyBetweenTracks: false } as never);
  await removeTempDir(root);
});
