import { expect, test } from "bun:test";
import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { MetricsStore } from "../../src/infra/metrics-store";
import { tempDir } from "../helpers";

test("the metrics database is its owner's alone (0600): made so, an older one tightened as it opens", () => {
  const umask = process.umask(0o022);
  try {
    const path = join(tempDir(), "metrics.db");
    const modes = () => ["", "-wal", "-shm"].map((suffix) => { try { return statSync(path + suffix).mode & 0o777; } catch { return "none"; } });
    const store = new MetricsStore(path);
    store.put("work", "sibling", { at: 1 } as never);
    expect(modes()).toEqual([0o600, 0o600, 0o600]);
    store.close();
    chmodSync(path, 0o644);
    const again = new MetricsStore(path);
    expect(again.fileWarnings).toEqual([]);
    expect(modes()[0]).toBe(0o600);
    again.close();
  } finally { process.umask(umask); }
});
