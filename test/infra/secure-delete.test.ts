// household.db overwrites what is deleted (G2): a GitHub App's private key deleted with its account leaves no copy in the
// file's free space for whoever reads the file later.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

test("the daemon's connection to household.db sets secure_delete, and what it deletes is gone from the file", () => {
  const path = join(tempDir(), "household.db");
  const run = spyOn(Database.prototype, "run");
  let store: SqliteStore;
  try {
    store = new SqliteStore(path);
    expect(run.mock.calls.map(([sql]) => String(sql))).toContain("PRAGMA secure_delete = ON");
  } finally { run.mockRestore(); }
  const marker = `deleted-secret-${"k".repeat(64)}-0123456789`;
  for (let n = 0; n < 50; n++) store.set(`p.test.secret.${n}`, `${marker}-${n}`);
  for (let n = 0; n < 50; n++) store.delete(`p.test.secret.${n}`);
  store.close(); // its log checkpointed into the file
  expect(readFileSync(path).toString("latin1")).not.toContain(marker);
});
