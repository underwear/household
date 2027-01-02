// Parks one file in a state dir and dies (exit 9) right after the parked index is linked in place, before its temporary
// file is removed: a crash between link and unlink, before the restore folder is published (backup.test.ts).
import { mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";

// The real ones, taken before the mock: a mocked module's namespace is updated in place.
const real = { ...fs };
mock.module("node:fs", () => ({ ...real, rmSync: (path: fs.PathLike, options?: fs.RmOptions) => (String(path).endsWith(".new") ? process.exit(9) : real.rmSync(path, options)) }));
const { planParked, writeParked } = await import("../../src/app/parked");
const [stateDir, scratch] = process.argv.slice(2);
const from = join(scratch!, "later.bin");
fs.writeFileSync(from, "of a later version");
const parking = [{ entry: { name: "unknown-later.bin", label: "later.bin", reason: "unknown" as const, files: ["later.bin"] }, from: { files: { "later.bin": from } } }];
writeParked(stateDir!, "20261223-1200-abcd", planParked({ created: "2026-12-23T12:00:00.000Z", household: "0.0.0" }, "2026-12-23T12:00:00.000Z", parking), parking);
