// Serialize all fallback writers, retaining only a need to rebuild, never a
// snapshot of a show that may have ended while the programme was paused.
// 'unreloaded': written, but the mixer did not confirm the reload.
// 'deferred': the build itself declined to publish (policy drift mid-build);
// the request stays pending for the next flush.
//
// There is deliberately NO idle gate here (#158): the hourly archive taps the
// pre-idle-gate programme, so the coast (auto.m3u) is the archive's only music
// source during idle windows — deferring its refresh would let it drain into
// the dead-air emergency loop. Idle silences the mounts, not the programme.
export type RefreshResult = 'refreshed' | 'unreloaded' | 'deferred';

export function createAutoPlaylistRefresh({ build }: {
  build: () => Promise<RefreshResult>;
}) {
  let pending = false;
  let tail: Promise<unknown> = Promise.resolve();
  let queuedAutomatic: Promise<RefreshResult> | null = null;
  let activeRequests = 0;

  function defer(): RefreshResult {
    pending = true;
    return 'deferred';
  }

  function request({ automatic }: { automatic: boolean }): Promise<RefreshResult> {
    if (automatic && queuedAutomatic) return queuedAutomatic;
    activeRequests++;
    const run = tail.then(async (): Promise<RefreshResult> => {
      if (automatic) queuedAutomatic = null;
      const wasPending = pending;
      pending = false;
      try {
        const result = await build();
        if (result === 'deferred') return defer();
        return result;
      } catch (err) {
        if (automatic || wasPending) pending = true;
        throw err;
      }
    }).finally(() => { activeRequests--; });
    tail = run.catch(() => {});
    if (automatic) queuedAutomatic = run;
    return run;
  }

  async function flushPending(): Promise<void> {
    if (pending) await request({ automatic: true });
  }

  return { request, flushPending, isBusy: () => activeRequests > 0 };
}
