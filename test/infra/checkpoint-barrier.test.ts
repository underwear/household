// Every connection that may checkpoint the daemon's log into the database's file does so with a full barrier (P2.3).
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { snapshotDatabase } from "../../src/infra/db-snapshot";
import { openReadOnly } from "../../src/infra/history-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

test("the snapshot's and the history process's connections set checkpoint_fullfsync, as the daemon's own does", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const run = spyOn(Database.prototype, "run");
  try {
    snapshotDatabase(path, join(tempDir(), "copy.db"));
    const history = openReadOnly(path);
    expect(history.query<{ checkpoint_fullfsync: number }, []>("PRAGMA checkpoint_fullfsync").get()!.checkpoint_fullfsync).toBe(1);
    history.close();
    expect(run.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql === "PRAGMA checkpoint_fullfsync = ON")).toHaveLength(2);
  } finally { run.mockRestore(); }
});
