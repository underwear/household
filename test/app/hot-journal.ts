// A writer in rollback-journal mode killed midway through a transaction whose changes already spilled into the database
// file (backup.test.ts): it leaves `<database>-journal` hot, which the next open of that database rolls back.
// `<database>`.
import { Database } from "bun:sqlite";

const path = process.argv[2]!;
const db = new Database(path);
db.run("PRAGMA journal_mode = DELETE");
db.run("PRAGMA cache_size = 2");
db.run("CREATE TABLE IF NOT EXISTS outgoing (x BLOB)");
db.run("BEGIN");
for (let n = 0; n < 2_000; n++) db.run("INSERT INTO outgoing VALUES (?)", [new Uint8Array(4096).fill(n % 251)]);
process.kill(process.pid, "SIGKILL");
