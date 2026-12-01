// Pins the liquidsoap telnet hardening (JONO 159): the mixer's telnet has no
// auth in Liquidsoap 2.4.x, so access control is the bind address plus a
// dedicated `radio-control` compose network that only broadcast and controller
// join. Before this, `bind_addr := "0.0.0.0"` let every container on the
// default network — navidrome above all — drive restart/skip/stream gates.
// DF decisions (§9): pinned ipv4_address (no alias), the same pattern in all
// three composes (dev included), no `internal:` flag.
//
// Text-level assertions on purpose (same style as analyzer-replicas-compose):
// the properties under test are what the FILES say — an env name, a pinned
// address, a network membership — and a YAML parse would prove nothing about
// the comments operators read.
//
// Run: `npm test -- liquidsoap-telnet-bind`.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..', '..');

const COMPOSES = ['docker-compose.yml', 'docker-compose.byo.yml', 'docker-compose.dev.yml'] as const;
const RADIO_LIQ = 'liquidsoap/radio.liq';
const JINGLES = 'scripts/generate-jingles.sh';

function read(name: string): string {
  return readFileSync(join(ROOT, name), 'utf8');
}

// One service's block: from `\n  <name>:` to the next service key or a
// top-level stanza. Scoping matters — `networks:`/`ports:` appear on several
// services, and a file-wide match would pass on a line under the wrong one.
function serviceBlock(src: string, name: string): string {
  const start = src.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `no \`${name}:\` service found`);
  const rest = src.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n|\n(?:volumes|networks):\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

test('radio.liq binds the telnet to SUBWAVE_TELNET_BIND_ADDR, defaulting to localhost', () => {
  const liq = read(RADIO_LIQ);
  assert.ok(
    liq.includes('settings.server.telnet.bind_addr := environment.get(default="127.0.0.1", "SUBWAVE_TELNET_BIND_ADDR")'),
    'bind_addr must come from SUBWAVE_TELNET_BIND_ADDR with a 127.0.0.1 default (the AIO fail-safe)',
  );
  assert.doesNotMatch(liq, /telnet\.bind_addr := "0\.0\.0\.0"/, 'the open 0.0.0.0 bind is the bug this row removes');
});

for (const file of COMPOSES) {
  test(`${file}: radio-control network exists and carries the pinned mixer address`, () => {
    const src = read(file);
    assert.match(src, /^networks:\n/m, 'top-level networks stanza missing');
    const net = src.slice(src.indexOf('\nnetworks:\n'));
    assert.match(net, /radio-control:\n/, 'no radio-control network defined');
    assert.match(net, /subnet: 172\.31\.0\.0\/24/, 'radio-control subnet missing');
    // DF §9.3: no `internal:` — both services egress on `default` anyway.
    assert.doesNotMatch(net, /internal: true/, 'radio-control stays a plain bridge (DF decision)');
  });

  test(`${file}: broadcast joins radio-control pinned at 172.31.0.2 and binds telnet to it`, () => {
    const block = serviceBlock(read(file), 'broadcast');
    assert.match(block, /- SUBWAVE_TELNET_BIND_ADDR=172\.31\.0\.2/, 'broadcast must export its control address to radio.liq');
    assert.match(block, /radio-control:\n\s+ipv4_address: 172\.31\.0\.2/, 'broadcast needs its pinned radio-control address');
    // §7: the mixer port must never become a published host port again.
    assert.doesNotMatch(block, /1234/, 'broadcast must not publish or reference the telnet port outside the control network');
    if (file === 'docker-compose.yml') {
      // The bundled prod stack publishes only Caddy; broadcast stays portless.
      assert.doesNotMatch(block, /^\s+ports:/m, 'prod broadcast must not gain a ports block');
    }
  });

  test(`${file}: controller joins radio-control and dials the pinned address`, () => {
    const block = serviceBlock(read(file), 'controller');
    assert.match(block, /- LIQUIDSOAP_HOST=172\.31\.0\.2/, 'controller must dial the control address, not the `broadcast` hostname');
    assert.match(block, /^\s+radio-control:/m, 'controller must join radio-control');
  });
}

test('generate-jingles.sh dials the env-driven bind address, never a hardcoded localhost', () => {
  const src = read(JINGLES);
  assert.doesNotMatch(src, /\/dev\/tcp\/127\.0\.0\.1\/1234/, 'hardcoded 127.0.0.1:1234 breaks once the bind moves off localhost');
  assert.match(src, /\/dev\/tcp\/\$h\/1234/, 'the dial must use the container-env address');
  assert.match(src, /SUBWAVE_TELNET_BIND_ADDR:-127\.0\.0\.1/, 'must fall back to localhost for the AIO/default case');
});
