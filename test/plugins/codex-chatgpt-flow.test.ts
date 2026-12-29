import { expect, test } from "bun:test";
import { ChatgptDeviceFlow, SigninRefused } from "../../src/plugins/codex-chatgpt/flow";
import { DEVICE_PAGE } from "../../src/plugins/codex-chatgpt/facts";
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
  expect(phases).toEqual(["login"]);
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
