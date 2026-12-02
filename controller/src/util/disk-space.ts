// Free-space watch for the state dir's volume (#161). The hourly cleanup
// tick calls diskSpaceTick: below max(2 GiB, 5% of total) it warns once,
// repeats at most every 24 h while still low, and logs one recovery line.
// It never deletes, never touches settings, never alerts outward — a full
// disk otherwise only shows up as the archive silently going quiet.
//
// statfs failures (NaN, throw, hung NFS past the probe timeout) skip the
// tick silently: the watch must not become a failure point of its own.
// Warn state is in-memory, so a restart may re-log an active warn —
// acceptable, persistence is not worth it. The hysteresis clock is
// monotonic (performance.now), immune to wall-clock jumps.
//
// Shared volumes note: one controller sees the whole volume's free space,
// so on a volume shared between stations another station's growth can
// trip the warn — still only a log line, but the threshold may need
// raising there. Bucket-backed "disks" (AEA cloud) may fail statfs
// entirely → fail-open, no false warn.
//
// The warn state (`warned`/`lastWarnAt`) is process-global by design:
// one controller process serves exactly one station — STATE_DIR is
// resolved once at boot and a station switch restarts the process — and
// the warn line carries STATE_DIR, which names the station dir in
// multi-station installs. Revisit if a process ever serves multiple
// stations (JONO 171). Accepted edge: N controller processes on one
// volume each warn independently — N processes produce N warn lines;
// cross-process dedup is out of scope (JONO 172(6)).

// Leaf module: imports only node: builtins and ../config.js. backup/ and
// broadcast/ must never be imported here — they sit above this module in
// the dependency graph and would close a cycle (JONO 172(3)).

import { statfs } from 'node:fs/promises';
import { STATE_DIR } from '../config.js';

// Warn floor: 2 GiB absolute so "5% free" can't false-positive on a huge
// volume's tail, and 5% so a small volume warns with real headroom left.
export const DISK_WARN_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
export const DISK_WARN_FREE_RATIO = 0.05;
export const DISK_WARN_REPEAT_MS = 24 * 60 * 60 * 1000;
// A hung network filesystem must not stall the hourly cleanup.
const STATFS_TIMEOUT_MS = 10_000;

export interface StateDirSpace {
  freeBytes: number;
  totalBytes: number;
}

// An injected probe replaces probeStateDirSpace wholesale, including its
// 10 s timeout — callers must pass a probe that always resolves (JONO 172(1)).
export type SpaceProbe = () => Promise<StateDirSpace | null>;

async function probeStateDirSpace(): Promise<StateDirSpace | null> {
  try {
    const fs = await Promise.race([
      statfs(STATE_DIR),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('statfs timed out')), STATFS_TIMEOUT_MS).unref()),
    ]);
    const totalBytes = Number(fs.blocks) * Number(fs.bsize);
    // bavail, not bfree: root-reserved blocks are not free to the operator.
    const freeBytes = Number(fs.bavail) * Number(fs.bsize);
    if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes)) return null;
    return { freeBytes, totalBytes };
  } catch {
    return null;
  }
}

/** Free bytes on the state dir's volume, or NaN when statfs cannot answer. */
export async function stateDirFreeBytes(probe: SpaceProbe = probeStateDirSpace): Promise<number> {
  try {
    const space = await probe();
    return space ? space.freeBytes : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

/** Space snapshot for callers that need the total too (doctor), null on failure. */
export async function stateDirSpace(probe: SpaceProbe = probeStateDirSpace): Promise<StateDirSpace | null> {
  try {
    return await probe();
  } catch {
    return null;
  }
}

/**
 * Threshold decision only — hysteresis lives in diskSpaceTick. Exactly at
 * the threshold is ok; warn is strictly below it.
 */
export function diskWarnDecision(freeBytes: number, totalBytes: number): 'warn' | 'ok' {
  if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return 'ok';
  const threshold = Math.max(DISK_WARN_MIN_FREE_BYTES, totalBytes * DISK_WARN_FREE_RATIO);
  return freeBytes < threshold ? 'warn' : 'ok';
}

// Process-global warn state — safe because one process = one station
// (see the header note); pinned by scripts/disk-space-station.test.ts.
let warned = false;
let lastWarnAt = 0;

/** Test hook: clears every piece of warn state; extend when the shape changes. */
export function resetDiskSpaceGuardForTests(): void {
  warned = false;
  lastWarnAt = 0;
}

const mib = (bytes: number) => Math.round(bytes / (1024 * 1024));

/**
 * One hourly tick. `log` is the caller's queue.log-shaped sink; `probe` and
 * `now` are injectable for tests. Never throws: a broken watch skips quietly.
 */
export async function diskSpaceTick(
  log: (kind: string, message: string) => void,
  opts: { probe?: SpaceProbe; now?: () => number } = {},
): Promise<void> {
  const probe = opts.probe ?? probeStateDirSpace;
  const now = opts.now ?? (() => performance.now());
  const space = await stateDirSpace(probe);
  if (!space) return;

  if (diskWarnDecision(space.freeBytes, space.totalBytes) === 'warn') {
    const t = now();
    if (!warned) {
      warned = true;
      lastWarnAt = t;
      log('warn', `Disk space low on ${STATE_DIR}: ${mib(space.freeBytes)} MiB free of ${mib(space.totalBytes)} MiB. Archive retention or manual cleanup may be needed.`);
    } else if (t - lastWarnAt >= DISK_WARN_REPEAT_MS) {
      lastWarnAt = t;
      log('warn', `Disk space still low on ${STATE_DIR}: ${mib(space.freeBytes)} MiB free of ${mib(space.totalBytes)} MiB.`);
    }
    return;
  }

  if (warned) {
    warned = false;
    log('scheduler', `Disk space recovered on ${STATE_DIR}: ${mib(space.freeBytes)} MiB free.`);
  }
}
