#!/usr/bin/env bun
// Checks the Claude sign-in's cold verification (src/plugins/claude-signin/facts.ts `VERIFY`) in a built Claude Code
// image, offline: run it when the image changes (a Claude Code bump, the Dockerfile's packages). On an internal Docker
// network with no route out, a fake api.anthropic.com (a throwaway CA, synthetic tokens) sits behind a CONNECT proxy
// standing in for Household's (Basic credentials, that host alone, tunnelled), which adds latency before each tunnel.
//   bun scripts/claude-verify-probe.ts [image] [runs per latency]   (default: household-agent-claude-code-tmux, 10)
// It says, and fails (exit 1) unless:
// - `VERIFY` with `forVerification`'s stdin names the organization through `parseProfile` every time, at 0, 50, 120, 300
//   and 50–300 ms, and names none for a token the provider refuses;
// - through the real curl, only a clean 200 decides: a nested decoy names the top-level organization, and a redirect,
//   an explicit error, a key twice, a nested organization alone or a 401 name none;
// - the image's own `claude auth status`, given the same token in a folder, asks the same profile path (what tells the
//   endpoint is still Claude Code's; that check never decides anything in Household).
// Needs Docker, openssl, and the `oven/bun` image named below. Everything it starts is removed at the end (and on
// SIGINT/SIGTERM). It never touches a Household, its folders or ports.
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { credentialsFile, forVerification, parseProfile, PROFILE_URL, VERIFY } from "../src/plugins/claude-signin/facts";

const image = process.argv[2] ?? "household-agent-claude-code-tmux";
const RUNS = Number(process.argv[3] ?? 10);
const BUN_IMAGE = "oven/bun:1.4.4";
const ORG = "0a9a7e2c-1111-4a1a-8a1a-aaaaaa000001";
const OTHER = "0b9b7e2c-2222-4b2b-8b2b-bbbbbb000002";
const PROFILE_PATH = new URL(PROFILE_URL).pathname;
const HOST = new URL(PROFILE_URL).hostname;

const FAKE = `
import { readFileSync } from "node:fs";
const LIVE = readFileSync("/box/token", "utf8").trim();
const A = ${JSON.stringify(ORG)}, B = ${JSON.stringify(OTHER)};
const mode = () => { try { return readFileSync("/state/mode", "utf8").trim(); } catch { return "unreadable"; } };
const ANSWERS = {
  "clean-b": [200, JSON.stringify({ organization: { uuid: B } })],
  "decoy": [200, JSON.stringify({ organization: { uuid: B }, nested: { organization: { uuid: A } } })],
  "nested-only": [200, JSON.stringify({ nested: { organization: { uuid: A } } })],
  "redirect-a": [302, JSON.stringify({ organization: { uuid: A } })],
  "redirect-b": [302, JSON.stringify({ organization: { uuid: B } })],
  "error-a": [200, JSON.stringify({ type: "error", error: { type: "authentication_error" }, organization: { uuid: A } })],
  "duplicate": [200, '{"organization":{"uuid":"' + B + '","uuid":"' + A + '"}}'],
  "401-a": [401, JSON.stringify({ organization: { uuid: A } })],
};
Bun.serve({
  port: 443, hostname: "0.0.0.0",
  tls: { cert: readFileSync("/box/leaf.pem", "utf8"), key: readFileSync("/box/leaf.key", "utf8") },
  fetch(req) {
    const u = new URL(req.url);
    const live = (req.headers.get("authorization") ?? "") === "Bearer " + LIVE;
    const served = mode();
    console.log(JSON.stringify({ path: u.pathname, live, mode: served, agent: (req.headers.get("user-agent") ?? "").split("/")[0] }));
    if (u.pathname !== ${JSON.stringify(PROFILE_PATH)}) return Response.json({ type: "error" }, { status: 404 });
    if (!live) return Response.json({ type: "error", error: { type: "authentication_error" } }, { status: 401 });
    // A mode it can't read (a shared folder's moment): an answer that decides nothing, never the clean one.
    if (served !== "clean-a" && !ANSWERS[served]) return Response.json({ type: "error" }, { status: 500 });
    const special = ANSWERS[served];
    if (special) return new Response(special[1], { status: special[0], headers: { "content-type": "application/json", ...(special[0] === 302 ? { location: "/new-profile" } : {}) } });
    return Response.json({
      account: { uuid: "acct-probe", email: "probe@example.invalid", has_claude_max: true },
      organization: { uuid: ${JSON.stringify(ORG)}, name: "Probe Org", organization_type: "claude_max" },
    });
  },
});
console.log("ready");
`;
const PROXY = `
import net from "node:net";
import { readFileSync } from "node:fs";
const WANT = "Basic " + Buffer.from("household:probe-proxy-token").toString("base64");
const delay = () => { try { const [a, b] = readFileSync("/state/delay", "utf8").trim().split(/\\s+/).map(Number); return a + Math.random() * ((b ?? a) - a); } catch { return 0; } };
net.createServer((client) => {
  let buf = Buffer.alloc(0);
  client.on("error", () => {});
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf("\\r\\n\\r\\n");
    if (end < 0) return;
    client.off("data", onData);
    const head = buf.subarray(0, end).toString("latin1").split("\\r\\n");
    const rest = buf.subarray(end + 4);
    const [method, target] = head[0].split(" ");
    const auth = head.find((line) => line.toLowerCase().startsWith("proxy-authorization:"))?.slice(20).trim();
    if (auth !== WANT) return void client.end("HTTP/1.1 407 Proxy Authentication Required\\r\\n\\r\\n");
    if (method !== "CONNECT" || target !== ${JSON.stringify(`${HOST}:443`)}) return void client.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
    setTimeout(() => {
      const up = net.connect(443, ${JSON.stringify(HOST)}, () => {
        client.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
        if (rest.length) up.write(rest);
        client.pipe(up); up.pipe(client);
      });
      up.on("error", () => client.destroy());
      client.on("close", () => up.destroy());
    }, delay());
  };
  client.on("data", onData);
}).listen(3128, "0.0.0.0", () => console.log("ready"));
`;

const run = async (args: string[], stdin?: string, timeoutMs = 60_000) => {
  const child = Bun.spawn(args, { stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  return { out, err, code };
};
const must = async (args: string[]) => {
  const result = await run(args);
  if (result.code !== 0) throw new Error(`${args.slice(0, 3).join(" ")} failed: ${result.err.trim()}`);
  return result.out.trim();
};

const dir = mkdtempSync(join(tmpdir(), "claude-verify-probe-"));
const box = join(dir, "box"), state = join(dir, "state");
mkdirSync(box);
mkdirSync(state);
writeFileSync(join(state, "mode"), "clean-a\n");
const tag = randomBytes(3).toString("hex");
const network = `claude-verify-probe-${tag}`, fake = `cvp-fake-${tag}`, proxy = `cvp-proxy-${tag}`, vm = `cvp-vm-${tag}`;
let cleaned = false;
const cleanup = async () => {
  if (cleaned) return;
  cleaned = true;
  await run(["docker", "rm", "-f", fake, proxy, vm]);
  await run(["docker", "network", "rm", network]);
  rmSync(dir, { recursive: true, force: true });
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { void cleanup().then(() => process.exit(130)); });

const problems: string[] = [];
/** A state file the containers read, replaced whole (never seen half-written through the shared folder). */
const setState = async (name: string, text: string) => {
  writeFileSync(join(state, `.${name}.tmp`), text);
  renameSync(join(state, `.${name}.tmp`), join(state, name));
  await Bun.sleep(300);
};
try {
  writeFileSync(join(box, "fake.ts"), FAKE);
  writeFileSync(join(box, "proxy.ts"), PROXY);
  writeFileSync(join(box, "ext.cnf"), `subjectAltName=DNS:${HOST}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  await must(["openssl", "req", "-x509", ...ec, "-keyout", join(box, "ca.key"), "-out", join(box, "ca.pem"), "-days", "1", "-subj", "/CN=claude-verify-probe CA"]);
  await must(["openssl", "req", ...ec, "-keyout", join(box, "leaf.key"), "-out", join(box, "leaf.csr"), "-subj", `/CN=${HOST}`]);
  await must(["openssl", "x509", "-req", "-in", join(box, "leaf.csr"), "-CA", join(box, "ca.pem"), "-CAkey", join(box, "ca.key"), "-CAcreateserial", "-out", join(box, "leaf.pem"), "-days", "1", "-extfile", join(box, "ext.cnf")]);
  const access = `sk-ant-oat01-probe${randomBytes(24).toString("base64url")}`;
  writeFileSync(join(box, "token"), `${access}\n`);
  const credentials = { accessToken: access, refreshToken: `sk-ant-ort01-probe${randomBytes(24).toString("base64url")}`, expiresAt: Date.now() + 8 * 3_600_000, scopes: ["user:inference", "user:profile"] };

  await must(["docker", "network", "create", "--internal", network]);
  await must(["docker", "run", "-d", "--name", fake, "--network", network, "--network-alias", HOST, "-v", `${box}:/box:ro`, "-v", `${state}:/state:ro`, BUN_IMAGE, "bun", "/box/fake.ts"]);
  await must(["docker", "run", "-d", "--name", proxy, "--network", network, "-v", `${box}:/box:ro`, "-v", `${state}:/state:ro`, BUN_IMAGE, "bun", "/box/proxy.ts"]);
  const proxyUrl = `http://household:probe-proxy-token@${proxy}:3128`;
  // The sign-in VM's env as core sets it (its proxy), and the probe's CA for curl and Node: the real VM's tunnel ends at
  // the real host, which the image's own trust store already trusts.
  await must(["docker", "run", "-d", "--name", vm, "--network", network, "-v", `${box}:/box:ro`,
    "-e", `HTTPS_PROXY=${proxyUrl}`, "-e", `https_proxy=${proxyUrl}`, "-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "-e", "DISABLE_AUTOUPDATER=1",
    "-e", "NODE_EXTRA_CA_CERTS=/box/ca.pem", "-e", "CURL_CA_BUNDLE=/box/ca.pem", "--entrypoint", "sleep", image, "infinity"]);
  await Bun.sleep(1_500);
  console.log(`image ${image}: ${(await run(["docker", "exec", vm, "claude", "--version"])).out.trim()}; ${(await run(["docker", "exec", vm, "curl", "--version"])).out.split("\n")[0]}`);

  const stdin = forVerification(credentialsFile(credentials))!;
  for (const [min, max] of [[0, 0], [50, 50], [120, 120], [300, 300], [50, 300]] as const) {
    await setState("delay", `${min} ${max}\n`);
    let named = 0;
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const began = Date.now();
      const said = await run(["docker", "exec", "-i", vm, ...VERIFY], stdin);
      times.push(Date.now() - began);
      if (said.code === 0 && parseProfile(said.out)?.orgId === ORG) named++;
    }
    const median = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
    const label = min === max ? `${min} ms` : `${min}-${max} ms`;
    console.log(`latency ${label}: VERIFY named the organization ${named}/${RUNS} (median ${median} ms)`);
    if (named !== RUNS) problems.push(`VERIFY failed at ${label}`);
  }
  await setState("delay", "0 0\n");
  await setState("mode", "clean-a\n");
  const refused = await run(["docker", "exec", "-i", vm, ...VERIFY], forVerification(credentialsFile({ ...credentials, accessToken: `sk-ant-oat01-probe-refused-${"x".repeat(20)}` })));
  if (parseProfile(refused.out) !== undefined) problems.push("a refused token named an organization");
  // Only a clean 200 decides, through the real curl and its status line.
  for (const [mode, want] of [["clean-b", OTHER], ["decoy", OTHER], ["nested-only", undefined], ["redirect-a", undefined], ["redirect-b", undefined], ["error-a", undefined], ["duplicate", undefined], ["401-a", undefined]] as const) {
    await setState("mode", `${mode}\n`);
    const said = await run(["docker", "exec", "-i", vm, ...VERIFY], stdin);
    const got = said.code === 0 ? parseProfile(said.out)?.orgId : undefined;
    const servedLine = (await run(["docker", "logs", "--tail", "1", fake])).out.trim();
    if (!servedLine.includes(`"mode":"${mode}"`)) { problems.push(`the fake served ${servedLine} for ${mode}: run it again`); continue; }
    console.log(`answer ${mode}: curl exit ${said.code}, names ${got === ORG ? "the key's organization" : got === OTHER ? "the other organization" : "none"}`);
    if (got !== want) problems.push(`answer ${mode} named ${got ?? "none"}, not ${want ?? "none"}`);
  }
  await setState("mode", "clean-a\n");
  // What Claude Code itself asks for that token (no added latency): the same path, or the endpoint has moved.
  // (It may exit before its request is out, the very race VERIFY avoids: tried a few times.)
  let own: string[] = [];
  for (let attempt = 0; attempt < 5 && !own.includes(PROFILE_PATH); attempt++) {
    const before = (await run(["docker", "logs", fake])).out.split("\n").length;
    await run(["docker", "exec", "-i", vm, "sh", "-c", "rm -rf /tmp/cvp && mkdir -p /tmp/cvp && cat > /tmp/cvp/.credentials.json && CLAUDE_CONFIG_DIR=/tmp/cvp claude auth status >/dev/null 2>&1"], credentialsFile(credentials));
    await Bun.sleep(500);
    const asked = (await run(["docker", "logs", fake])).out.split("\n").slice(before - 1).flatMap((line) => { try { return [JSON.parse(line) as { path: string; agent: string }]; } catch { return []; } });
    own = asked.filter((each) => each.agent === "claude-code").map((each) => each.path);
  }
  console.log(`claude auth status asked: ${own.join(", ") || "nothing"}`);
  if (!own.includes(PROFILE_PATH)) problems.push(`Claude Code's own status didn't ask ${PROFILE_PATH}: check where it learns the organization now`);
} finally {
  await cleanup();
}
if (problems.length) {
  for (const problem of problems) console.error(`FAIL: ${problem}`);
  process.exit(1);
}
console.log("OK");
