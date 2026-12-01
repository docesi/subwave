// Pins the test-environment preflight (JONO 164): `npm test` must name a
// missing host dependency up front — as a warning, never a failure — so a
// fresh worktree's router-contract/music-source-route FAILs and the
// analyzer-python skip read as environment gaps, not broken code.
//
// Run: `npm test -- test-env-preflight`.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptsDir, '../..');

const { checkTestEnv } = await import('./test-utils/env-preflight.js');
const { startRouterProcess } = await import('./test-utils/router-process.js');

function fakePath(): string {
  return mkdtempSync(join(tmpdir(), 'subwave-empty-path-'));
}

test('preflight reports missing router deps and names the install command', () => {
  const report = checkTestEnv({ env: process.env, routerRoot: fakePath() });
  const router = report.checks.find((c) => c.id === 'router');
  assert.equal(router?.ok, false);
  assert.ok(
    report.warnings().some((w) => w.includes('npm --prefix router install')),
    `warnings: ${report.warnings().join(' | ')}`,
  );
});

test('preflight reports python3 missing under a fake PATH', () => {
  const report = checkTestEnv({ env: { PATH: fakePath() }, routerRoot: join(repoRoot, 'router') });
  const python = report.checks.find((c) => c.id === 'python3');
  assert.equal(python?.ok, false);
  assert.ok(
    report.warnings().some((w) => w.includes('analyzer-python')),
    `warnings: ${report.warnings().join(' | ')}`,
  );
});

test('preflight is advisory: hostile envs report warnings, never throw, and the runner cannot fail on them', () => {
  for (const env of [{}, { PATH: '' }, { PATH: fakePath() }]) {
    const report = checkTestEnv({ env, routerRoot: fakePath() });
    assert.ok(Array.isArray(report.warnings()), 'warnings() must return lines');
  }
  // run-tests.ts must wrap the call so a preflight crash skips the warning
  // instead of blocking the suite, and must not exit on warnings.
  const src = readFileSync(join(scriptsDir, 'run-tests.ts'), 'utf8');
  assert.match(src, /checkTestEnv/, 'run-tests.ts must call the preflight');
  const call = src.indexOf('checkTestEnv(');
  assert.ok(call >= 0);
  const window = src.slice(Math.max(0, call - 400), call + 400);
  assert.match(window, /try\s*\{[\s\S]*checkTestEnv[\s\S]*\}\s*catch/, 'the preflight call must sit inside try/catch');
});

test('router-process missing-deps error names the install command', async () => {
  const routerDir = mkdtempSync(join(tmpdir(), 'subwave-router-dir-'));
  const missingRoot = join(fakePath(), 'no-router-here');
  await assert.rejects(
    () => startRouterProcess(routerDir, {}, missingRoot),
    /npm --prefix router install/,
  );
});

test('llm-pricing.test.ts resets the pricing clock before every test', () => {
  const src = readFileSync(join(scriptsDir, 'llm-pricing.test.ts'), 'utf8');
  const at = src.indexOf('beforeEach(()');
  assert.ok(at >= 0, 'llm-pricing.test.ts must reset shared state in beforeEach');
  assert.ok(
    src.slice(at, at + 300).includes('_setPricingClockForTests(null)'),
    'the beforeEach must clear the test clock override',
  );
});
