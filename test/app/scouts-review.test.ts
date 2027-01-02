import { expect, test } from "bun:test";
import { Scouts } from "../../src/app/scouts";
import { memoryAgents, seedAgents } from "../agent-records-helpers";
import { ScoutSecretRequests } from "../../src/app/scout-secrets";
import type { ScoutDeps } from "../../src/app/scouts";
import type { ScoutRun } from "../../src/core/scouts";
import type { PostRef } from "../../src/core/channel";
const definition = { name: "expert", description: "Test", instructions: "", capabilities: [], agent: "codex-app-server", key: "codex", resources: { cpus: 1, memoryMiB: 1024 } };
function fixture() {
  const registry = memoryAgents();
  const sent: string[] = [], delivered: string[] = [];
  let decide: ((answer: "yes" | "no" | undefined) => void) | undefined;
  const run: ScoutRun = { capabilities: [], id: "scout-test", house: "work", scout: "expert", parent: "pet", task: "test", report: "owner", status: "done", createdAt: Date.now(), steps: 0, actions: [], secretRequests: [{ key: "token", status: "pending" }], files: [], definition };
  seedAgents(registry, { scouts: [run] });
  const deps: ScoutDeps = {
    registry, configured: async () => ({ daemon: {}, keys: [], houses: [] }),
    place: () => { throw new Error("not called"); }, choose: async (_caller, _card, signal) => new Promise(resolve => { decide = resolve; signal.addEventListener("abort", () => resolve(undefined)); }),
    prepare: async () => { throw new Error("not called"); }, harness: () => ({ problem: "not called" }), access: { eligible: () => ({ ok: false as const, reason: "not called" }), allowed: () => false }, launch: async () => {}, ready: async () => true, remove: async () => {}, closedNotice: () => async () => {}, notice: async () => {},
    send: (_h, _p, text) => { sent.push(text); }, secret: async (_r, _k, value) => { delivered.push(value); }, log: () => {},
  };
  const scouts = new Scouts(deps); scouts.run("work", "scout-test")!.status = "running";
  return { scouts, deps, sent, delivered, decide: (answer: "yes" | "no") => decide!(answer) };
}
const caller = { house: "work", pet: "pet" }, self = { house: "work", pet: "scout-test" };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
test("duplicate secret approvals cannot race; later parent refusal defeats an old Allow", async () => {
  const f = fixture();
  await f.scouts.giveSecret(caller, self.pet, "token", "synthetic");
  await expect(f.scouts.giveSecret(caller, self.pet, "token", "other")).rejects.toThrow("already pending");
  f.scouts.refuseSecret(caller, self.pet, "token"); f.decide("yes"); await settle();
  expect(f.delivered).toEqual([]); expect(f.scouts.status(caller, self.pet).secret_requests[0]!.status).toBe("refused");
});
test("owner task secret needs Allow and is masked in saved report", async () => {
  const f = fixture();
  const giving = f.scouts.ownerSecret(self, "token", "synthetic-value");
  expect(f.delivered).toEqual([]); f.decide("yes"); expect(await giving).toEqual({ status: "given" });
  expect(f.delivered).toEqual(["synthetic-value"]);
  f.scouts.recordReply(self, "Result synthetic-value");
  expect(f.scouts.list("work")[0]!.reportText).toBe("Result [masked]");
});
test("cancel aborts pending secret decisions and cannot deliver a value afterwards", async () => {
  const f = fixture();
  const giving = f.scouts.ownerSecret(self, "token", "synthetic-value");
  await f.scouts.cancel(caller, self.pet);
  expect(await giving).toEqual({ status: "refused" }); expect(f.delivered).toEqual([]);
});

test("failed VM cleanup remains pending and the next tick retries it", async () => {
  const f = fixture(); let attempts=0;
  f.deps.remove=async()=>{if(++attempts===1)throw new Error("temporary cleanup failure");};
  await expect(f.scouts.cancel(caller,self.pet)).rejects.toThrow("temporary cleanup failure");
  expect(f.scouts.run("work",self.pet)!.cleanupPending).toBe(true);
  await f.scouts.tick(); expect(attempts).toBe(2); expect(f.scouts.run("work",self.pet)!.cleanupPending).toBe(false);
});
test("the lifecycle tick cancels a run when its house feature is disabled", async () => {
  const f=fixture(); await f.scouts.tick();
  expect(f.scouts.run("work",self.pet)!.status).toBe("cancelled");
  expect(f.sent).toContain("Household: scout scout-test cancelled.");
});

test("Claude Household tool activity never records secret arguments, regardless of argument order", async () => {
  const { actionOf } = await import("../../src/plugins/claude-code/actions");
  const action = actionOf("mcp__household__scout_secret", { value: "synthetic-secret", id: "scout-test", key: "token" });
  expect(action.summary).toBe("scout_secret"); expect(JSON.stringify(action)).not.toContain("synthetic-secret");
});

test("parent_send retains a masked owner report even when moderation drops delivery to pet", async () => {
  const f = fixture();
  const giving = f.scouts.ownerSecret(self, "token", "synthetic-report-token");
  f.decide("yes"); await giving;
  await f.scouts.parentSend(self, "Report: synthetic-report-token");
  expect(f.scouts.list("work")[0]!.reportText).toBe("Report: [masked]");
  expect(JSON.stringify(f.scouts.status(caller, self.pet))).not.toContain("Report:");
  expect(f.sent.some(text => text.includes("Report:"))).toBe(false);
  f.decide("no"); await settle();
  expect(f.scouts.list("work")[0]!.reportText).toBe("Report: [masked]");
  expect(f.sent.some(text => text.includes("Report:"))).toBe(false);
});

test("finished runtime cleanup discards known raw secret values", async () => {
  const f=fixture();const giving=f.scouts.ownerSecret(self,"token","synthetic-value");f.decide("yes");await giving;
  expect(f.scouts.redact(self.house,self.pet,"synthetic-value")).toBe("[masked]");
  await f.scouts.cancel(caller,self.pet);
  expect(f.scouts.redact(self.house,self.pet,"synthetic-value")).toBe("synthetic-value");
});
test("capability test VMs are absent from pet observability and cannot be cancelled or read by pets", async () => {
  const f=fixture();f.scouts.run(self.house,self.pet)!.probe=true;
  expect(f.scouts.running(caller)).toEqual([]);expect(f.scouts.list(self.house)).toEqual([]);
  expect(()=>f.scouts.status(caller,self.pet)).toThrow("Unknown scout run");
  await expect(f.scouts.cancel(caller,self.pet)).rejects.toThrow("Unknown scout run");
  await expect(f.scouts.file(caller,self.pet,"credentials.json")).rejects.toThrow("Unknown scout run");
});

test("an approval decides on the request as it is after the card: a refusal meanwhile wins; once delivering, a refusal is refused", async () => {
  const f = fixture();
  // The owner's own supply: refused by the pet while its card is open: nothing is delivered.
  await f.scouts.askSecret(self, "phone");
  const giving = f.scouts.ownerSecret(self, "phone", "synthetic-value");
  f.scouts.refuseSecret(caller, self.pet, "phone");
  f.decide("yes");
  expect(await giving).toEqual({ status: "refused" });
  expect(f.delivered).toEqual([]);
  // Approved first: the request is claimed (written given) before the value is delivered, so a refusal during the
  // delivery finds nothing pending.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.deps.secret = async (_r, _k, value) => { await gate; f.delivered.push(value); };
  await f.scouts.askSecret(self, "pin");
  await f.scouts.giveSecret(caller, self.pet, "pin", "1234");
  f.decide("yes"); await settle();
  expect(() => f.scouts.refuseSecret(caller, self.pet, "pin")).toThrow("Secret pin is being delivered: it can no longer be refused");
  expect(f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status).toBe("delivering");
  release(); await settle();
  expect(f.delivered).toEqual(["1234"]);
  expect(f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status).toBe("given");
});
test("a failed delivery whose failure cannot be recorded either leaves the request delivering, waiting for a new decision: never stuck as given", async () => {
  const f = fixture();
  await f.scouts.askSecret(self, "pin");
  // Delivery fails, and so does every write after the claim.
  let failWrites = false;
  const update = f.deps.registry.update.bind(f.deps.registry);
  f.deps.registry.update = (id, projection, data) => { if (failWrites) throw new Error("disk full"); return update(id, projection, data); };
  f.deps.secret = async () => { failWrites = true; throw new Error("VM unreachable"); };
  await f.scouts.giveSecret(caller, self.pet, "pin", "1234");
  f.decide("yes"); await settle(); await settle();
  failWrites = false;
  expect(f.delivered).toEqual([]);
  expect(f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status).toBe("delivering");
  expect(f.sent.some((text) => text.includes("Household could not record whether it was delivered"))).toBe(true);
  // A new decision: it may be refused, or given again (and then it is delivered and given).
  f.deps.secret = async (_r, _k, value) => { f.delivered.push(value); };
  await f.scouts.giveSecret(caller, self.pet, "pin", "1234");
  f.decide("yes"); await settle(); await settle();
  expect(f.delivered).toEqual(["1234"]);
  expect(f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status).toBe("given");
});
test("overlapping approvals from both cards: when the first delivery's outcome cannot be written, the other card's Allow is stale and a fresh decision is asked", async () => {
  const f = fixture();
  const cards: ((answer: "yes" | "no" | undefined) => void)[] = [], notices: string[] = [];
  f.deps.choose = async (_caller, _card, signal) => new Promise(resolve => { cards.push(resolve); signal.addEventListener("abort", () => resolve(undefined)); });
  f.deps.notice = async (_r, text) => { notices.push(text); };
  let failWrites = false, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const update = f.deps.registry.update.bind(f.deps.registry);
  f.deps.registry.update = (id, projection, data) => { if (failWrites) throw new Error("disk full"); return update(id, projection, data); };
  f.deps.secret = async (_r, _k, value) => { await gate; f.delivered.push(value); failWrites = true; };
  const pin = () => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status;
  await f.scouts.askSecret(self, "pin");
  // Both cards open: the pet's (scout_secret) and the owner's (escalated, the value they typed).
  await f.scouts.giveSecret(caller, self.pet, "pin", "1234");
  const owner = f.scouts.ownerSecret(self, "pin", "5678"); await settle();
  expect(cards).toHaveLength(2);
  // Both approved while the first delivery is under way: the second waits for it.
  cards[0]!("yes"); await settle(); cards[1]!("yes"); await settle();
  expect(pin()).toBe("delivering");
  expect(() => f.scouts.refuseSecret(caller, self.pet, "pin")).toThrow("being delivered");
  // The value reaches the VM, but its outcome cannot be written: the request stays delivering, uncertain.
  release(); await settle(); await settle(); failWrites = false;
  expect(f.delivered).toEqual(["1234"]);
  expect(pin()).toBe("delivering");
  expect(f.sent.some((text) => text.includes("Household could not record whether it was delivered"))).toBe(true);
  // The owner's Allow was given before that: it delivers nothing and says so; a new card asks again.
  expect(notices).toContain("Secret pin: this request's delivery is uncertain, decide again.");
  expect(cards).toHaveLength(3);
  expect(f.delivered).toEqual(["1234"]);
  // The fresh decision delivers.
  f.deps.secret = async (_r, _k, value) => { f.delivered.push(value); };
  cards[2]!("yes");
  expect(await owner).toEqual({ status: "given" });
  expect(f.delivered).toEqual(["1234", "5678"]);
  expect(pin()).toBe("given");
});
test("a stale Deny or an escalation that expired from before the uncertainty does not decide the request", async () => {
  const f = fixture();
  const cards: ((answer: "yes" | "no" | undefined) => void)[] = [];
  f.deps.choose = async (_caller, _card, signal) => new Promise(resolve => { cards.push(resolve); signal.addEventListener("abort", () => resolve(undefined)); });
  let failWrites = false;
  const update = f.deps.registry.update.bind(f.deps.registry);
  f.deps.registry.update = (id, projection, data) => { if (failWrites) throw new Error("disk full"); return update(id, projection, data); };
  f.deps.secret = async (_r, _k, value) => { f.delivered.push(value); failWrites = true; };
  const pin = () => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status;
  await f.scouts.askSecret(self, "pin");
  f.scouts.escalation(caller, self.pet, "pin");
  const owner = f.scouts.ownerSecret(self, "pin", "5678"); await settle();
  await f.scouts.giveSecret(caller, self.pet, "pin", "1234"); await settle();
  cards[1]!("yes"); await settle(); await settle(); failWrites = false;
  expect(pin()).toBe("delivering");
  // The escalation's time runs out and the owner's old card says Deny: neither refuses the uncertain request.
  f.scouts.secretUnanswered(self, "pin");
  cards[0]!("no"); await settle();
  expect(pin()).toBe("delivering");
  expect(cards).toHaveLength(3);
  // Deny on the fresh card refuses it.
  cards[2]!("no");
  expect(await owner).toEqual({ status: "refused" });
  expect(pin()).toBe("refused");
  expect(f.delivered).toEqual(["1234"]);
});
test("an escalation opened after a delivery became uncertain, then expired, leaves the request waiting; silence is not a Deny", async () => {
  const f = fixture();
  const cards: ((answer: "yes" | "no" | undefined) => void)[] = [], logs: string[] = [];
  f.deps.choose = async (_caller, _card, signal) => new Promise(resolve => { cards.push(resolve); signal.addEventListener("abort", () => resolve(undefined)); });
  f.deps.log = (line) => { logs.push(line); };
  let failWrites = false;
  const update = f.deps.registry.update.bind(f.deps.registry);
  f.deps.registry.update = (id, projection, data) => { if (failWrites) throw new Error("disk full"); return update(id, projection, data); };
  f.deps.secret = async (_r, _k, value) => { f.delivered.push(value); failWrites = true; };
  const pin = () => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status;
  await f.scouts.askSecret(self, "pin");
  await f.scouts.giveSecret(caller, self.pet, "pin", "1234");
  cards[0]!("yes"); await settle(); await settle(); failWrites = false;
  expect(pin()).toBe("delivering");
  // Escalated only now, and it expires: the request stays delivering, still to be decided; nothing is refused.
  expect(f.scouts.escalation(caller, self.pet, "pin").key).toBe("pin");
  f.scouts.secretUnanswered(self, "pin");
  expect(pin()).toBe("delivering");
  expect(f.sent.at(-1)).toContain("still waits for a decision: your human did not answer in time");
  expect(f.sent.some((text) => text.includes("not supplied") || text.includes("refused"))).toBe(false);
  expect(logs.at(-1)).toContain("no answer in time; its uncertain delivery still waits for a decision");
  // The owner typed a value, but the escalation expires with its card open: the same, not a Deny.
  const expiry = new AbortController();
  const owner = f.scouts.ownerSecret(self, "pin", "5678", expiry.signal); await settle();
  expiry.abort();
  expect(await owner).toEqual({ status: "undecided" });
  expect(pin()).toBe("delivering");
  expect(f.scouts.escalation(caller, self.pet, "pin").key).toBe("pin");
  // A fresh Allow delivers it.
  f.deps.secret = async (_r, _k, value) => { f.delivered.push(value); };
  await f.scouts.giveSecret(caller, self.pet, "pin", "1234");
  cards.at(-1)!("yes"); await settle(); await settle();
  expect(f.delivered).toEqual(["1234", "1234"]);
  expect(pin()).toBe("given");
});
test("a pending request: an explicit Deny refuses it as the human's; an expired card refuses it as not answered in time", async () => {
  const f = fixture();
  const cards: ((answer: "yes" | "no" | undefined) => void)[] = [], logs: string[] = [];
  f.deps.choose = async (_caller, _card, signal) => new Promise(resolve => { cards.push(resolve); signal.addEventListener("abort", () => resolve(undefined)); });
  f.deps.log = (line) => { logs.push(line); };
  const status = (key: string) => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === key)!.status;
  await f.scouts.askSecret(self, "pin");
  const denied = f.scouts.ownerSecret(self, "pin", "5678"); await settle();
  cards[0]!("no");
  expect(await denied).toEqual({ status: "refused" });
  expect(status("pin")).toBe("refused");
  expect(f.sent.at(-1)).toBe("Household: secret pin was refused by your human. Go on without it, or finish as blocked.");
  expect(logs.at(-1)).toContain("secret pin refused by its human");
  await f.scouts.askSecret(self, "otp");
  const expiry = new AbortController();
  const expired = f.scouts.ownerSecret(self, "otp", "1111", expiry.signal); await settle();
  expiry.abort();
  expect(await expired).toEqual({ status: "expired" });
  expect(status("otp")).toBe("refused");
  expect(f.sent.at(-1)).toBe("Household: secret otp was not supplied by your human in time. Go on without it, or finish as blocked.");
  expect(logs.at(-1)).toContain("secret otp: no answer in time; not given");
  expect(f.delivered).toEqual([]);
});
test("an escalation that expires when its refusal cannot be written: the timer throws nothing, the request stays pending, and it is logged", async () => {
  const f = fixture();
  const logs: string[] = [], rejections: unknown[] = [];
  f.deps.log = (line) => { logs.push(line); };
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  const pin = () => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "pin")!.status;
  await f.scouts.askSecret(self, "pin");
  const requests = new ScoutSecretRequests(f.scouts, async () => {});
  // The escalation's own timer, as it is set: run by hand instead of after ten minutes.
  const timers: (() => void)[] = [], realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => { if (ms === 600_000) timers.push(callback); return realSetTimeout(() => {}, 0); }) as typeof setTimeout;
  try { expect(await requests.escalate(caller, self.pet, "pin")).toEqual({ status: "waiting_owner" }); }
  finally { globalThis.setTimeout = realSetTimeout; }
  expect(timers).toHaveLength(1);
  let failWrites = true;
  const update = f.deps.registry.update.bind(f.deps.registry);
  f.deps.registry.update = (id, projection, data) => { if (failWrites) throw new Error("disk full"); return update(id, projection, data); };
  expect(() => timers[0]!()).not.toThrow();
  await settle();
  process.off("unhandledRejection", onRejection);
  expect(rejections).toEqual([]);
  expect(pin()).toBe("pending");
  expect(logs.at(-1)).toContain("secret pin: your human did not answer in time, but its refusal could not be recorded; it still waits for a decision");
  expect(f.sent.at(-1)).toContain("still waits for a decision: your human did not answer in time, but Household could not record a refusal");
  // An explicit Deny whose refusal cannot be written leaves it pending too.
  const cards: ((answer: "yes" | "no" | undefined) => void)[] = [];
  f.deps.choose = async (_caller, _card, signal) => new Promise(resolve => { cards.push(resolve); signal.addEventListener("abort", () => resolve(undefined)); });
  const denied = f.scouts.ownerSecret(self, "pin", "5678"); await settle();
  cards[0]!("no");
  expect(await denied).toEqual({ status: "undecided" });
  expect(pin()).toBe("pending");
  // Writable again: it is still to be decided, and is escalated anew.
  failWrites = false;
  expect(f.scouts.escalation(caller, self.pet, "pin").key).toBe("pin");
  requests.stop();
});
test("background card updates whose failure cannot be logged either: never an unhandled rejection", async () => {
  const f = fixture();
  const rejections: unknown[] = [];
  let shows = 0, rewrites = 0;
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    // Every line falls back to stderr (see quietly.test.ts).
    f.deps.log = () => { throw new Error("event log unwritable"); };
    // Its card cannot be shown (show() fails), and the event log cannot say so.
    f.deps.status = () => { shows++; throw new Error("channel down"); };
    await f.scouts.finish(self, "success"); await settle(); await settle();
    expect(shows).toBe(1);
    // The card goes up, but the launch card in its pet's place cannot be rewritten, nor that logged.
    f.deps.status = async () => { shows++; return "card-1"; };
    f.deps.rewrite = async () => { rewrites++; throw new Error("channel down"); };
    f.scouts.run("work", self.pet)!.announcement = { place: "telegram:1", ref: "1" as PostRef, text: "Launch" };
    f.scouts.opened(); await settle(); await settle();
    expect(shows).toBe(2); expect(rewrites).toBe(1);
  } finally {
    await settle();
    process.off("unhandledRejection", onRejection);
  }
  expect(rejections).toEqual([]);
});
test("the owner's scout secret is confirmed where they gave it, privately: never in the run's thread (a group's, maybe)", async () => {
  const f = fixture();
  const asked: unknown[][] = [];
  const choose = f.deps.choose;
  f.deps.choose = (caller, card, signal, channel, origin, privately) => { asked.push([caller.pet, channel, origin, privately]); return choose(caller, card, signal, channel, origin, privately); };
  const run = f.scouts.run("work", "scout-test")!;
  Object.assign(run, { channel: "telegram-plain-group:-5560911573", originPlace: "inbox@telegram-plain-group:-5560911573", placement: "same" });
  const giving = f.scouts.ownerSecret(self, "token", "synthetic-value");
  await settle();
  expect(asked).toEqual([["scout-test", undefined, undefined, true]]);
  f.decide("yes");
  expect(await giving).toEqual({ status: "given" });
});
test("the owner's scout secret typed in a private place is confirmed there: the place it came through asks, not the run's", async () => {
  const f = fixture();
  const asked: string[] = [];
  const choose = f.deps.choose;
  f.deps.choose = (...args) => { asked.push("run's private place"); return choose(...args); };
  let answer!: (decision: "yes" | "no" | undefined) => void;
  const giving = f.scouts.ownerSecret(self, "token", "synthetic-value", undefined, async (card) => { asked.push(`here: ${card.text.split("\n")[0]}`); return new Promise((resolve) => { answer = resolve; }); });
  await settle();
  expect(asked).toEqual(["here: <b>Give 🧭 expert a secret for this run?</b>"]);
  answer("yes");
  expect(await giving).toEqual({ status: "given" });
});

test("QA m6 review: a scout's last message keeps what it is written in: its channel's HTML as such, a plain parent_send (or an unmarked reply) as plain", async () => {
  const { runView } = await import("../../src/app/scout-routes");
  const f = fixture();
  f.scouts.recordReply(self, '<a href="https://example.org/ticket/42">Book here</a>', "html");
  expect(runView(f.scouts.list("work")[0]!)).toMatchObject({ report: '<a href="https://example.org/ticket/42">Book here</a>', reportFormat: "html" });
  f.scouts.recordReply(self, "**Markdown** <b>literal</b>");
  expect(f.scouts.list("work")[0]!.reportFormat).toBeUndefined();
  f.scouts.recordReply(self, "<b>again</b>", "html");
  await f.scouts.parentSend(self, "Use the literal string <b>A&amp;B</b>");
  expect(f.scouts.list("work")[0]).toMatchObject({ reportText: "Use the literal string <b>A&amp;B</b>" });
  expect(f.scouts.list("work")[0]!.reportFormat).toBeUndefined();
  expect(runView(f.scouts.list("work")[0]!)).not.toHaveProperty("reportFormat");
});
test("review M2: an escalation of a request lost with its VM's restart decides nothing of the request asked again: its timer refuses nothing, it holds up no new escalation, and a value typed for it is not taken", async () => {
  const f = fixture();
  const token = () => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "token")!.status;
  const requests = new ScoutSecretRequests(f.scouts, async () => {});
  const timers: (() => void)[] = [], realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => { if (ms === 600_000) timers.push(callback); return realSetTimeout(() => {}, 0); }) as typeof setTimeout;
  try { expect(await requests.escalate(caller, self.pet, "token")).toEqual({ status: "waiting_owner" }); }
  finally { globalThis.setTimeout = realSetTimeout; }
  // Its bot gives it while the escalation is open; Allow: given. Then the VM is held and starts again: lost; asked again.
  await f.scouts.giveSecret(caller, self.pet, "token", "synthetic-1"); f.decide("yes"); await settle(); await settle();
  expect(token()).toBe("given");
  f.scouts.vmStopped("work", self.pet); f.scouts.vmStartedAgain("work", self.pet);
  expect(token()).toBe("lost");
  expect(await f.scouts.askSecret(self, "token")).toEqual({ key: "token", status: "pending" });
  // A value typed for the old escalation: not taken, nothing delivered, the command still deleted.
  let removed = false;
  const notices: string[] = [];
  expect(await requests.handle({ house: "work", pet: self.pet, text: "/secret synthetic-2", owner: true, remove: async () => { removed = true; }, notice: async (text: string) => { notices.push(text); } } as never)).toBe(true);
  expect({ removed, notices, delivered: f.delivered }).toEqual({ removed: true, notices: ["No active secret request in this scout topic."], delivered: ["synthetic-1"] });
  // A new escalation is not held up by the old one, still open.
  globalThis.setTimeout = ((callback: () => void, ms?: number) => { if (ms === 600_000) timers.push(callback); return realSetTimeout(() => {}, 0); }) as typeof setTimeout;
  try { expect(await requests.escalate(caller, self.pet, "token")).toEqual({ status: "waiting_owner" }); }
  finally { globalThis.setTimeout = realSetTimeout; }
  // The old escalation's expiry (its timer, or its instance's expiry however it comes): nothing.
  timers[0]!(); await settle();
  f.scouts.secretUnanswered(self, "token", 0); await settle();
  expect(token()).toBe("pending");
  // Its own timer still decides it.
  timers[1]!(); await settle();
  expect(token()).toBe("refused");
  requests.stop();
});
/** Every owner card the fixture's runs open, in turn: answered (or failed) one by one. */
function cardsOf(f: ReturnType<typeof fixture>) {
  const cards: { resolve: (answer: "yes" | "no" | undefined) => void; reject: (error: Error) => void }[] = [];
  f.deps.choose = async (_caller, _card, signal) => new Promise((resolve, reject) => { cards.push({ resolve, reject }); signal.addEventListener("abort", () => resolve(undefined)); });
  return cards;
}
const typed = (requests: ScoutSecretRequests, text: string, notices: string[] = []) => requests.handle({ house: "work", pet: self.pet, text, owner: true, remove: async () => {}, notice: async (said: string) => { notices.push(said); } } as never);
test("review R3: an old escalation's confirmation, finished after a hold lost its request, leaves the new escalation's request in place", async () => {
  const f = fixture();
  const cards = cardsOf(f);
  const token = () => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "token")!.status;
  const requests = new ScoutSecretRequests(f.scouts, async () => {});
  expect(await requests.escalate(caller, self.pet, "token")).toEqual({ status: "waiting_owner" });
  // The owner types a value: its confirmation stays open. Meanwhile its bot gives it on its own card, Allowed.
  expect(await typed(requests, "/secret synthetic-1")).toBe(true); await settle();
  await f.scouts.giveSecret(caller, self.pet, "token", "synthetic-2"); await settle();
  cards[1]!.resolve("yes"); await settle(); await settle();
  expect(token()).toBe("given");
  // Held and started again: lost; asked again; escalated again.
  f.scouts.vmStopped("work", self.pet); f.scouts.vmStartedAgain("work", self.pet);
  await f.scouts.askSecret(self, "token");
  expect(await requests.escalate(caller, self.pet, "token")).toEqual({ status: "waiting_owner" });
  // The old confirmation ends (Deny): it decides nothing, and the new escalation's request stays.
  cards[0]!.resolve("no"); await settle(); await settle();
  expect(token()).toBe("pending");
  const notices: string[] = [];
  expect(await typed(requests, "/secret synthetic-3", notices)).toBe(true); await settle();
  expect(notices).toEqual([]);
  cards[2]!.resolve("yes"); await settle(); await settle();
  expect({ token: token(), delivered: f.delivered }).toEqual({ token: "given", delivered: ["synthetic-2", "synthetic-3"] });
  requests.stop();
});
test("review R4: a failure of a request's earlier instance (its card, its write) refuses nothing of the one asked again, and holds up no new card", async () => {
  // A bot's run: an old card of its bot's, failing after the request was lost and asked again.
  const f = fixture();
  const cards = cardsOf(f);
  const token = () => f.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "token")!.status;
  const requests = new ScoutSecretRequests(f.scouts, async () => {});
  expect(await requests.escalate(caller, self.pet, "token")).toEqual({ status: "waiting_owner" });
  await f.scouts.giveSecret(caller, self.pet, "token", "synthetic-1"); await settle();
  expect(await typed(requests, "/secret synthetic-2")).toBe(true); await settle();
  cards[1]!.resolve("yes"); await settle(); await settle();
  expect(token()).toBe("given");
  f.scouts.vmStopped("work", self.pet); f.scouts.vmStartedAgain("work", self.pet);
  await f.scouts.askSecret(self, "token");
  // The old card, still open, holds up no new one.
  expect(await f.scouts.giveSecret(caller, self.pet, "token", "synthetic-3")).toEqual({ status: "waiting_owner" }); await settle();
  const sent = f.sent.length;
  cards[0]!.reject(new Error("chat unavailable")); await settle(); await settle();
  expect(token()).toBe("pending");
  expect(f.sent.slice(sent)).toEqual([]);
  cards[2]!.resolve("yes"); await settle(); await settle();
  expect({ token: token(), delivered: f.delivered }).toEqual({ token: "given", delivered: ["synthetic-2", "synthetic-3"] });
  requests.stop();

  // The owner's own run: an old write failing after the request was lost and asked again.
  const g = fixture();
  const gCards = cardsOf(g);
  g.scouts.run("work", self.pet)!.byOwner = true;
  g.scouts.onOwnerAsk(async () => {});
  const gToken = () => g.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "token")!.status;
  let failWrite!: (error: Error) => void, first = true;
  g.deps.secret = async (_r, _k, value) => { if (first) { first = false; await new Promise<void>((_resolve, reject) => { failWrite = reject; }); } g.delivered.push(value); };
  const old = g.scouts.ownerSecret(self, "token", "synthetic-1").catch((error: Error) => error.message); await settle();
  gCards[0]!.resolve("yes"); await settle();
  expect(gToken()).toBe("delivering");
  g.scouts.vmStopped("work", self.pet); g.scouts.vmStartedAgain("work", self.pet);
  expect(gToken()).toBe("lost");
  expect(await g.scouts.askSecret(self, "token")).toEqual({ key: "token", status: "pending" });
  const gSent = g.sent.length;
  failWrite(new Error("exec failed")); expect(await old).toBe("exec failed"); await settle();
  expect(gToken()).toBe("pending");
  expect(g.sent.slice(gSent)).toEqual([]);
  const fresh = g.scouts.ownerSecret(self, "token", "synthetic-2"); await settle();
  gCards[1]!.resolve("yes");
  expect(await fresh).toEqual({ status: "given" });
  expect(g.delivered).toEqual(["synthetic-2"]);

  // An old write failing while the one asked again is being written: that write goes on, as its own (never moved
  // back to pending under it), and never waits for the old one.
  const h = fixture();
  const hCards = cardsOf(h);
  h.scouts.run("work", self.pet)!.byOwner = true;
  h.scouts.onOwnerAsk(async () => {});
  const hToken = () => h.scouts.status(caller, self.pet).secret_requests.find((q) => q.key === "token")!.status;
  const writes: { value: string; resolve: () => void; reject: (error: Error) => void }[] = [];
  h.deps.secret = async (_r, _k, value) => { await new Promise<void>((resolve, reject) => { writes.push({ value, resolve, reject }); }); h.delivered.push(value); };
  const older = h.scouts.ownerSecret(self, "token", "synthetic-1").catch((error: Error) => error.message); await settle();
  hCards[0]!.resolve("yes"); await settle();
  h.scouts.vmStopped("work", self.pet); h.scouts.vmStartedAgain("work", self.pet);
  await h.scouts.askSecret(self, "token");
  const newer = h.scouts.ownerSecret(self, "token", "synthetic-2"); await settle();
  hCards[1]!.resolve("yes"); await settle(); await settle();
  expect({ writes: writes.map((each) => each.value), token: hToken() }).toEqual({ writes: ["synthetic-1", "synthetic-2"], token: "delivering" });
  writes[0]!.reject(new Error("exec failed")); expect(await older).toBe("exec failed"); await settle();
  expect(hToken()).toBe("delivering");
  writes[1]!.resolve();
  expect(await newer).toEqual({ status: "given" });
  expect({ token: hToken(), delivered: h.delivered }).toEqual({ token: "given", delivered: ["synthetic-2"] });
});
