// Pins the JONO 158 archive tap: the hourly output.file archive must record
// the PRE-idle-gate programme (post-limiter), the broadcast mounts keep the
// gated `radio`, idle transitions leave archive-idle/ markers, and the
// controller's auto-playlist refresh is no longer deferred while idle (the
// coast is the archive's only music source during idle windows).

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const liq = readFileSync(join(here, '..', '..', 'liquidsoap', 'radio.liq'), 'utf8');
const refreshSrc = readFileSync(
  new URL('../src/broadcast/auto-playlist-refresh.ts', import.meta.url), 'utf8');
const schedulerSrc = readFileSync(
  new URL('../src/broadcast/scheduler.ts', import.meta.url), 'utf8');

test('the hourly archive taps the pre-idle-gate programme, not the gated radio', () => {
  const archiveBlock = liq.slice(liq.indexOf('archive_shutdown ='));
  const fileOutputs = archiveBlock.match(/output\.file\(%mp3\(/g) ?? [];
  assert.equal(fileOutputs.length, 6, 'six bitrate branches');
  const programmeArgs = archiveBlock.match(/archive_path, programme\)/g) ?? [];
  assert.equal(programmeArgs.length, 6, 'every archive branch ends on programme');
  assert.ok(!archiveBlock.includes('archive_path, radio)'),
    'no archive branch may keep the post-gate radio');

  // programme is bound BEFORE the idle_gate switch and the switch's live
  // branch selects it; the limiter runs on programme ahead of the gate.
  const programmeBind = liq.indexOf('programme = radio');
  const limiter = liq.indexOf('programme = compress(');
  const gate = liq.indexOf('id="idle_gate"');
  assert.ok(programmeBind > 0 && limiter > programmeBind && gate > limiter,
    'programme bound, then limited, all before the idle gate');
  const gateBlock = liq.slice(gate, gate + 400);
  assert.ok(gateBlock.includes('({true}, programme)'),
    'the gate\'s live branch selects programme');
  assert.ok(gateBlock.includes('track_sensitive=false'),
    'the gate still switches without blending');
});

test('the limiter moved above the gate; ICY metadata stays post-gate', () => {
  const gate = liq.indexOf('id="idle_gate"');
  const compressAt = liq.indexOf('programme = compress(');
  const stripAt = liq.indexOf('radio = metadata.map(');
  const insertAt = liq.indexOf('radio = insert_metadata(');
  assert.ok(compressAt > 0 && compressAt < gate, 'compress precedes the gate');
  assert.ok(stripAt > gate && insertAt > gate,
    'metadata strip/insert stay on the post-gate broadcast chain');
  // Broadcast mounts still read the gated, metadata-injected radio: every
  // output.icecast call ends on `radio`, none on `programme`.
  const icecastCalls = liq.match(/output\.icecast\([\s\S]*?\bradio\s*\n\s*\)/g) ?? [];
  assert.equal(icecastCalls.length, 4, 'mp3/opus/flac/aac mounts still tap radio');
  assert.ok(!/output\.icecast\([\s\S]*?programme\s*\n\s*\)/.test(liq),
    'no mount taps programme');
});

test('idle transitions write archive-idle markers only on a real state change', () => {
  const markerDef = liq.indexOf('def write_archive_idle_marker(');
  assert.ok(markerDef > 0, 'marker writer exists');
  const defBody = liq.slice(markerDef, liq.indexOf('\nend\n', markerDef));
  assert.ok(defBody.includes('"#{state_dir}/archive-idle/"')
    || liq.includes('archive_idle_dir = "#{state_dir}/archive-idle"'),
    'markers land under state/archive-idle/');
  assert.ok(defBody.includes('atomic=true') && defBody.includes('temp_dir=archive_idle_tmp_dir'),
    'atomic write through its own staging dir (#1240)');
  assert.ok(defBody.includes('catch err do'), 'fail-soft: a bad state mount never kills the command');
  assert.ok(liq.includes('archive_idle_tmp_dir = ensure_tmp_dir('),
    'the staging dir is ensured like every other marker writer');

  for (const [cmd, event] of [['idle_on', 'idle_on'], ['idle_off', 'idle_off']] as const) {
    const reg = liq.indexOf(`"${cmd}"`);
    assert.ok(reg > 0, `${cmd} command registered`);
    const body = liq.slice(reg, reg + 900);
    const changeGuard = cmd === 'idle_on' ? 'if not idle_mode()' : 'if idle_mode()';
    const guardAt = body.indexOf(changeGuard);
    const markerAt = body.indexOf(`write_archive_idle_marker("${event}")`);
    assert.ok(guardAt >= 0 && markerAt > guardAt,
      `${cmd} writes its marker only inside the real-transition branch`);
  }
});

test('the coast refresh is not deferred while idle (#158)', () => {
  assert.ok(!/isIdle/.test(refreshSrc),
    'auto-playlist-refresh.ts carries no idle gate');
  assert.ok(!/onDeferred/.test(refreshSrc),
    'no idle-deferral callback remains');
  const wiring = schedulerSrc.slice(schedulerSrc.indexOf('createAutoPlaylistRefresh({'));
  assert.ok(!wiring.slice(0, wiring.indexOf('});')).includes('isIdle'),
    'scheduler wires the refresh without isIdle');
  // The publish gate keeps its policy checks but drops the idle leg.
  assert.ok(schedulerSrc.includes('epoch !== autoPlaylistPolicyEpoch'),
    'policy epoch still guards publication');
});
