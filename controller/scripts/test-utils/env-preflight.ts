// Advisory preflight for `npm test` (JONO 164): names the host dependencies
// the suite leans on before the first file runs, so a missing one reads as a
// labelled warning instead of a mid-suite "command not found" or a hard fail
// whose cause is three files away. It reports only — it never fails the run,
// never installs anything, and never prints env values, only dep names and
// the fix command.
//
// Checks are cheap existence probes: a PATH scan for an executable bit, the
// router's node_modules/tsx marker (the same check router-process.ts makes
// before it spawns the real router), and one fixed-argument
// `python3 -c 'import numpy'` for the analyzer shim's pinned wheel. Each
// probe is wrapped: a check that itself fails is not a missing dep and must
// never take the suite down with it.

import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface EnvCheck {
  /** Stable id: 'router' | 'python3' | 'numpy' | 'ffmpeg'. */
  id: string;
  ok: boolean;
  /** What breaks or skips when this is missing, and the fix. */
  warning: string;
}

export interface EnvPreflight {
  checks: EnvCheck[];
  missing: EnvCheck[];
  /** One warning line per missing dep; empty when the env is complete. */
  warnings(): string[];
}

const scriptsDir = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(scriptsDir, '../../..');
export const DEFAULT_ROUTER_ROOT = join(REPO_ROOT, 'router');

function pathLookup(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch { /* not here — keep looking */ }
  }
  return null;
}

function pythonHasNumpy(python: string, env: NodeJS.ProcessEnv): boolean {
  const probe = spawnSync(python, ['-c', 'import numpy'], {
    stdio: 'ignore',
    timeout: 15_000,
    env: { ...env },
  });
  return probe.status === 0;
}

/** Runs `probe` fail-open: a broken probe reports "present", never a warning. */
function probe(fn: () => boolean): boolean {
  try {
    return fn();
  } catch {
    return true;
  }
}

export function checkTestEnv(opts: { env?: NodeJS.ProcessEnv; routerRoot?: string } = {}): EnvPreflight {
  const env = opts.env ?? process.env;
  const routerRoot = opts.routerRoot ?? DEFAULT_ROUTER_ROOT;

  const routerOk = probe(() => existsSync(join(routerRoot, 'node_modules', 'tsx')));
  const python = pathLookup('python3', env);
  const ffmpegOk = probe(() => pathLookup('ffmpeg', env) !== null);

  const checks: EnvCheck[] = [
    {
      id: 'router',
      ok: routerOk,
      warning: 'router dependencies missing (router/node_modules) — router-contract.test.ts and '
        + 'music-source-route.test.ts will FAIL; run `npm --prefix router install` from the repo '
        + 'root (see docs/internals/music-sources.md)',
    },
    {
      id: 'python3',
      ok: python !== null,
      warning: 'python3 not on PATH — analyzer-python.test.ts skips its Python suites; set '
        + 'SUBWAVE_TESTS_REQUIRE_PYTHON=1 to make the skip a failure (e.g. in CI)',
    },
  ];
  if (python !== null) {
    checks.push({
      id: 'numpy',
      ok: probe(() => pythonHasNumpy(python, env)),
      warning: 'numpy not importable by python3 — analyzer-python.test.ts will pip-install '
        + 'numpy==2.5.2 into a temp dir (needs network); offline? install it once: '
        + 'python3 -m pip install numpy',
    });
  }
  checks.push({
    id: 'ffmpeg',
    ok: ffmpegOk,
    warning: 'ffmpeg not on PATH — ffmpeg-backed tests skip their audio cases (e.g. voice-levelling)',
  });

  const missing = checks.filter((c) => !c.ok);
  return {
    checks,
    missing,
    warnings: () => missing.map((c) => c.warning),
  };
}
