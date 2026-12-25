import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pythonEnvironment, runPython } from "../../src/infra/host-python";
import { PetOutboxFiles } from "../../src/infra/pet-outbox";
import { tempDir } from "../helpers";

/*
 * The daemon's working folder (`$HOME` under a systemd user service) and its environment, planted: a `json.py` that
 * leaves a mark when imported, and a secret and a plugin's variable. Household's scripts see neither.
 */
const cwd = process.cwd();
const planted = { HOUSEHOLD_PLANTED_SECRET: "planted-secret-value", PLUGIN_PLANTED_TOKEN: "planted-plugin-token" };
afterEach(() => {
  process.chdir(cwd);
  for (const name of Object.keys(planted)) delete process.env[name];
});
function plant() {
  const folder = realpathSync(tempDir());
  const mark = join(folder, "imported");
  writeFileSync(join(folder, "json.py"), `open(${JSON.stringify(mark)}, "w").write("planted module imported")\nfrom json import *\n`);
  Object.assign(process.env, planted);
  process.chdir(folder);
  return { folder, mark };
}

test("a host script sees neither the daemon's variables nor a module planted in its working folder, and runs in an empty folder of its own", async () => {
  const { folder, mark } = plant();
  const result = await runPython(["-c", "import json, os, sys; print(json.dumps({'env': sorted(os.environ), 'cwd': os.getcwd(), 'entries': os.listdir('.'), 'json': json.__file__, 'path': sys.path, 'utf8': sys.flags.utf8_mode, 'isolated': sys.flags.isolated}))"], { timeoutMs: 20_000 });
  expect(result.ok).toBe(true);
  const seen = JSON.parse(result.stdout) as { env: string[]; cwd: string; entries: string[]; json: string; path: string[]; utf8: number; isolated: number };
  expect(existsSync(mark)).toBe(false);
  expect(seen.env.filter((name) => name.includes("PLANTED") || name.startsWith("HOUSEHOLD_"))).toEqual([]);
  // What it gets: what Python needs, and what Python itself sets for its locale (macOS's CoreFoundation, PEP 538).
  expect(seen.env.filter((name) => !["PATH", "HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "LC_CTYPE", "__CF_USER_TEXT_ENCODING"].includes(name))).toEqual([]);
  expect(seen.json.startsWith(folder)).toBe(false);
  expect(seen.path.some((entry) => entry === "" || entry.startsWith(folder))).toBe(false);
  expect([seen.cwd === folder, seen.entries, seen.utf8, seen.isolated]).toEqual([false, [], 1, 1]);
  expect(existsSync(seen.cwd)).toBe(false); // removed after
});

test("Household's own script helpers run so too: a planted module is never imported by one (the outbox reader)", async () => {
  const homes = realpathSync(tempDir());
  const volume = "household.work.sibling.home";
  mkdirSync(join(homes, volume, ".household", "outbox"), { recursive: true });
  writeFileSync(join(homes, volume, ".household", "outbox", "note.txt"), "hello");
  const { mark } = plant();
  expect(new TextDecoder().decode(await new PetOutboxFiles(homes).read(volume, "note.txt", 100))).toBe("hello");
  expect(existsSync(mark)).toBe(false);
});

test("the environment a script gets: PATH, HOME and OpenSSL's trust variables when set, nothing else", () => {
  expect(pythonEnvironment({ PATH: "/usr/bin", HOME: "/home/someone", SSL_CERT_FILE: "/etc/ssl/cert.pem", HOUSEHOLD_STATE_DIR: "/state", OPENAI_API_KEY: "sk-x", LANG: "en_US.UTF-8", SSL_CERT_DIR: "" }))
    .toEqual({ PATH: "/usr/bin", HOME: "/home/someone", SSL_CERT_FILE: "/etc/ssl/cert.pem" });
});
