import { expect, test } from "bun:test";
import { ChatgptDeviceFlow, SigninRefused } from "../../src/plugins/codex-chatgpt/flow";
import { DEVICE_PAGE, LOGIN_ARGS, LOGIN_LOG, loginDriver } from "../../src/plugins/codex-chatgpt/facts";
import { ACCOUNT, FakeClock, fakeContext, settle, storeText, vmScript } from "./codex-chatgpt-kit";

/*
 * The ChatGPT device flow (P6.9, P6.4b's login): Codex's login in a sign-in VM, only the pinned page and one code of
 * the measured shape handed to core (anything else refuses the start), the store it saved read back once it exits 0,
 * the VM closed at the end, a cancel or a failure.
 */

const attempt = (id = "a-1", signal = new AbortController().signal) => ({ id, key: "chatgpt", signal });
const poll = { promptMs: 30_000, everyMs: 1 };

test("start hands core the pinned page and the code alone; finish reads back the store Codex saved and closes the VM", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  const { ctx } = fakeContext(clock, new Map(), script);
  const saved = storeText({ expiresAt: clock.now + 10 * 86_400_000, plan: "pro" });
  script.saved = saved;
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  const phases: string[] = [];
  expect(await flow.start(attempt(), (phase) => phases.push(phase))).toEqual({ url: DEVICE_PAGE, code: "FRZT-9KQ2M" });
  // The start's phases as they come: core's (a place, the image, the boot), then the login.
  expect(phases).toEqual(["queued", "image", "booting", "login"]);
  expect(await flow.finish(attempt())).toEqual({ files: { "auth.json": saved }, account: ACCOUNT, plan: "pro" });
  expect(script.closed).toBe(1);
});

test("a prompt with anything else in it (another link, a second code) is refused: no sign-in starts, its VM closed", async () => {
  for (const log of [`${DEVICE_PAGE}\nhttps://evil.example/x\nFRZT-9KQ2M\n`, `${DEVICE_PAGE}\nFRZT-9KQ2M\nABCD-12345\n`, `Open ${DEVICE_PAGE} now\nFRZT-9KQ2M\n`]) {
    const clock = new FakeClock();
    const script = vmScript();
    script.log = log;
    const { ctx } = fakeContext(clock, new Map(), script);
    const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
    const error = await flow.start(attempt(), () => {}).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SigninRefused);
    expect((error as SigninRefused).signinRefused).toBe("login-failed");
    expect(script.closed).toBe(1);
  }
});

test("a login that doesn't finish (Codex gave up, nothing saved, a cancel) is unfinished, its VM closed", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  script.loginOk = false;
  const { ctx } = fakeContext(clock, new Map(), script);
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  await flow.start(attempt(), () => {});
  const error = await flow.finish(attempt()).catch((thrown: unknown) => thrown);
  expect((error as SigninRefused).signinRefused).toBe("unfinished");
  expect(script.closed).toBe(1);
  // A cancel while it waits: the VM closes at once, finish says unfinished.
  const script2 = vmScript();
  let release!: () => void;
  script2.loginHold = new Promise<void>((resolve) => { release = resolve; });
  script2.saved = storeText({ expiresAt: clock.now + 86_400_000 });
  const { ctx: ctx2 } = fakeContext(clock, new Map(), script2);
  const flow2 = new ChatgptDeviceFlow(ctx2, "codex-chatgpt", poll, () => clock.now);
  const cancel = new AbortController();
  await flow2.start(attempt("a-2", cancel.signal), () => {});
  const finishing = flow2.finish(attempt("a-2", cancel.signal)).catch((thrown: unknown) => thrown);
  cancel.abort();
  await settle();
  expect(script2.closed).toBe(1);
  release();
  expect(((await finishing) as SigninRefused).signinRefused).toBe("unfinished");
});

test("a store whose token is already past its use is not handed over", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  script.saved = storeText({ expiresAt: clock.now - 1000 });
  const { ctx } = fakeContext(clock, new Map(), script);
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  await flow.start(attempt(), () => {});
  expect(((await flow.finish(attempt()).catch((thrown: unknown) => thrown)) as SigninRefused).signinRefused).toBe("unfinished");
});

test("Codex's own login runs in the VM with its arguments exactly; nothing of a store is on a command line; the store comes back as Codex wrote it", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  const saved = storeText({ expiresAt: clock.now + 86_400_000, refresh: "refresh-one" });
  script.saved = saved;
  const { ctx } = fakeContext(clock, new Map(), script);
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  await flow.start(attempt(), () => {});
  const answer = await flow.finish(attempt());
  expect(answer.files["auth.json"]).toBe(saved);
  // What ran: the driver (bun -e with Codex's arguments, TOML quotes and all), the log, the store.
  const ran = script.ran.map((each) => each.command);
  expect(ran[0]).toBe("bun -e");
  expect(ran).toContain(`cat ${LOGIN_LOG}`);
  expect(script.ran.every((each) => each.stdin === undefined && !each.lease)).toBe(true);
  expect(JSON.stringify(script.ran)).not.toContain("refresh-one");
  expect(loginDriver()).toContain(JSON.stringify(LOGIN_ARGS));
});

test("no prompt within its 30 s, or a login that exits before showing one: login-failed, the VM closed", async () => {
  for (const variant of ["silent", "exited"] as const) {
    let now = 0;
    const script = vmScript();
    script.log = "";
    if (variant === "exited") script.loginOk = false;
    else script.loginHold = new Promise<void>(() => {});
    const clock = new FakeClock();
    const { ctx } = fakeContext(clock, new Map(), script);
    // Each look at the log takes a second of the flow's clock.
    const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", { promptMs: 30_000, everyMs: 1 }, () => (now += 1000));
    const error = await flow.start(attempt(), () => {}).catch((thrown: unknown) => thrown);
    expect([variant, (error as SigninRefused).signinRefused]).toEqual([variant, "login-failed"]);
    expect(script.closed).toBe(1);
  }
});

test("a cancel while its VM is still coming (a place, the image, the boot) ends the start at once; the late VM is closed when it comes", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  let boot!: () => void;
  script.bootHold = new Promise<void>((resolve) => { boot = resolve; });
  const { ctx } = fakeContext(clock, new Map(), script);
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  const cancel = new AbortController();
  const starting = flow.start(attempt("a-3", cancel.signal), () => {}).then(() => "started", (error: SigninRefused) => error.signinRefused);
  await settle();
  cancel.abort();
  expect(await starting).toBe("unfinished");
  expect(script.booted).toBe(0);
  boot();
  await settle();
  expect([script.booted, script.closed]).toEqual([1, 1]);
  // An attempt already ended when its start is asked: no VM is used.
  const ended = new AbortController();
  ended.abort();
  const script2 = vmScript();
  const { ctx: ctx2 } = fakeContext(clock, new Map(), script2);
  const flow2 = new ChatgptDeviceFlow(ctx2, "codex-chatgpt", poll, () => clock.now);
  expect(((await flow2.start(attempt("a-4", ended.signal), () => {}).catch((thrown: unknown) => thrown)) as SigninRefused).signinRefused).toBe("unfinished");
  await settle();
  expect(script2.closed).toBe(script2.booted);
});

test("a finish with no start under way (Household restarted, a second finish) is expired; a malformed store is handed to core as it is, which refuses it", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  const { ctx } = fakeContext(clock, new Map(), script);
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  expect(((await flow.finish(attempt("none")).catch((thrown: unknown) => thrown)) as SigninRefused).signinRefused).toBe("expired");
  script.saved = "{\"half\":";
  await flow.start(attempt(), () => {});
  // No account a store can't name: core's check (C0) refuses it in its own words, nothing staged.
  expect(await flow.finish(attempt())).toEqual({ files: { "auth.json": "{\"half\":" }, account: "" });
  expect(((await flow.finish(attempt()).catch((thrown: unknown) => thrown)) as SigninRefused).signinRefused).toBe("expired");
  expect(script.closed).toBe(1);
});

test("closeAll (the activation ending) closes every sign-in VM still open", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  script.loginHold = new Promise<void>(() => {});
  const { ctx } = fakeContext(clock, new Map(), script);
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  await flow.start(attempt("x-1"), () => {});
  await flow.start(attempt("x-2"), () => {});
  flow.closeAll();
  await settle();
  expect(script.closed).toBe(2);
});

test("minor 2: the store a sign-in hands core has its three tokens marked for the log's redaction first", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  const { ctx, marks } = fakeContext(clock, new Map(), script);
  const saved = storeText({ expiresAt: clock.now + 10 * 86_400_000 });
  script.saved = saved;
  const flow = new ChatgptDeviceFlow(ctx, "codex-chatgpt", poll, () => clock.now);
  await flow.start(attempt(), () => {});
  await flow.finish(attempt());
  const tokens = JSON.parse(saved).tokens as Record<string, string>;
  expect(new Set(marks.map((mark) => mark.value))).toEqual(new Set([tokens.access_token!, tokens.refresh_token!, tokens.id_token!]));
});
