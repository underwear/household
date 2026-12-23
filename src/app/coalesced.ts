/**
 * `run`, one at a time, with no request lost: one asked while it runs (however often) makes it run once more after,
 * if `still()` says so then. A run that fails ends like any other (the caller's `run` says why); none is retried for it.
 */
export function coalesced(run: () => Promise<unknown>, still: () => boolean = () => true): () => void {
  let running = false;
  let more = false;
  const start = (): void => {
    if (running) { more = true; return; }
    running = true;
    void run().catch(() => {}).finally(() => {
      running = false;
      if (!more) return;
      more = false;
      if (still()) start();
    });
  };
  return start;
}
