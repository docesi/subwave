// Pins JONO 168: archive-idle dir 0755, marker files 0644.
// Myceiver (user spohto) must be able to read markers for
// episode-gap detection; DF decided 01.12. markers carry no secrets.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const liq = readFileSync(join(here, '..', '..', 'liquidsoap', 'radio.liq'), 'utf8');

test('archive-idle dir is created 0755, not 0700', () => {
  assert.ok(liq.includes('install -d -m 0755'), 'marker dir must be world-readable (0755)');
  assert.ok(!liq.includes('install -d -m 0700 #{process.quote(archive_idle_dir)}'),
    'the per-write 0700 reset is the JONO 168 bug');
});

test('archive-idle marker files are chmodded 644, not 600', () => {
  assert.ok(liq.includes('chmod 644 #{process.quote(marker_path)}'),
    'marker files must be readable by non-root (0644)');
  assert.ok(!liq.includes('chmod 600 #{process.quote(marker_path)}'));
});
