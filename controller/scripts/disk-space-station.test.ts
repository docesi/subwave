// Pins JONO 171: the diskSpaceTick warn state stays process-global by
// design — one controller process serves exactly one station (STATE_DIR is
// resolved once at boot; a station switch restarts the process). This pin
// guards the DOCUMENTED assumption, not runtime behaviour: it fails if the
// single-station basis erodes (a second resolveActiveStationDir call site)
// or the header stops saying why the global is safe. Run:
// npm test -- disk-space-station
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'src', 'util', 'disk-space.ts'), 'utf8');

test('warn state stays process-global (single-station per process)', () => {
  assert.ok(src.includes('let warned'), 'module-level warn flag retained');
  // Scope the documentation pin to the header block so a stray mention
  // elsewhere cannot fake it green.
  const header = src.slice(0, src.indexOf('import '));
  assert.ok(/process-global|one controller\s+process|single.station/i.test(header),
    'header documents the single-station assumption');
});

test('warn log line carries STATE_DIR (station identity)', () => {
  assert.ok(src.includes('${STATE_DIR}'), 'warn message includes the state dir path');
});

test('single-station basis holds: resolveActiveStationDir has one call site', () => {
  // The assumption dies silently if a second call site appears (in-process
  // station switch would leave warn state keyed to the old station).
  const srcRoot = join(here, '..', 'src');
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && readFileSync(p, 'utf8').includes('resolveActiveStationDir(')) hits.push(p);
    }
  };
  walk(srcRoot);
  // config.ts (the boot-time resolution) and stations/resolve.ts (the
  // definition + its own doc comment) are the only expected hits.
  assert.deepEqual(hits.map(h => h.split('/').slice(-2).join('/')).sort(), [
    'src/config.ts',
    'stations/resolve.ts',
  ]);
});
