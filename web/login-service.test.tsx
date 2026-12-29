import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AskAgain, LoginServiceSection, ServiceControl, serviceDoneWords, servicePlan, serviceSwitch, serviceTurnable, type ServicePhase } from "./components/login-service";
import { api, ApiError, type ServiceOutcome, type ServiceView } from "./api";

const FILE = "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist";
const off: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: FILE };
const outside: ServiceView = { ...off, household: { pid: 77, runs: "outside" } };
const running: ServiceView = { ...off, kind: "ours", installed: true, loaded: true, pid: 901, household: { pid: 901, runs: "service" } };
const render = (view: ServiceView | undefined, phase?: ServicePhase) => renderToStaticMarkup(<ServiceControl view={view} error="" busy={false} phase={phase} onChange={() => {}} />);

test("the switch in the owner's words: off, what runs, and the terminal's commands", () => {
  const markup = render(outside);
  expect(markup).toContain("Run Household when you log in");
  expect(markup).toContain('role="switch" aria-checked="false"');
  expect(markup).not.toContain('disabled=""');
  expect(markup).toContain("off; Household runs in a terminal or in the background (pid 77)");
  expect(markup).toContain("<code>house service install</code>");
  expect(render(running)).toContain(`on, running (pid 901) (launchd, ${FILE})`);
  expect(render(undefined)).toContain("Loading…");
  expect(render(undefined)).toContain('disabled=""');
  // While Household goes away and comes back: said, and the switch held.
  expect(render(running, "moving")).toContain("Household is restarting under its service");
  expect(render(running, "moving")).toContain('disabled=""');
  expect(render(off, "stopped")).toContain("Household stopped.");
  expect(renderToStaticMarkup(<LoginServiceSection notify={() => {}} />)).toContain('<h2 class="h2">Login service</h2>');
  // GPT minor: an older template of its own can be updated from here.
  const older = renderToStaticMarkup(<ServiceControl view={{ ...running, outdated: true }} error="" busy={false} onChange={() => {}} onUpdate={() => {}} />);
  expect(older).toContain("Update its settings</button>");
  expect(render({ ...running, outdated: true })).not.toContain("Update its settings"); // no handler: no button
});

test("what else runs Household, a file Household didn't write, or another Household's folders keep the switch from turning, said why", () => {
  const elsewhere = { ...off, elsewhere: ["the system service /Library/LaunchDaemons/local.household.plist"] };
  expect(render(elsewhere)).toContain('disabled=""');
  expect(render(elsewhere)).toContain("Household already runs under the system service /Library/LaunchDaemons/local.household.plist: one Household at a time");
  expect(serviceTurnable(elsewhere, true)).toBe(false);
  expect(serviceTurnable({ ...off, unavailable: "this Household runs from a checkout" }, true)).toBe(false);
  expect(serviceTurnable({ ...off, kind: "foreign", handMade: true }, true)).toBe(false);
  expect(serviceTurnable({ ...off, kind: "unreadable" }, true)).toBe(false);
  expect(serviceTurnable({ ...off, unchecked: ["/Library/LaunchDaemons/x.plist"] }, true)).toBe(false);
  expect(serviceTurnable({ ...running, otherDirs: { stateDir: "/srv/s" } }, false)).toBe(false);
  expect(serviceTurnable(off, true)).toBe(true);
  expect(serviceTurnable(running, false)).toBe(true);
  expect(serviceTurnable({ ...off, kind: "foreign" }, false)).toBe(false);
  expect(render({ ...off, manager: "systemd", kind: "ours", installed: true, linger: false })).toContain("lingering is off, so your user services stop when you log out");
});

test("the confirmation says what happens to this very Household", () => {
  expect(servicePlan(outside, true).body).toContain("This Household, running in a terminal or in the background now, stops and starts again under the service");
  expect(servicePlan(off, true).body).toBe("Household then starts whenever you log in, and again whenever it exits.");
  expect(servicePlan(running, false)).toMatchObject({ confirmLabel: "Turn off and stop Household", danger: true, safe: true });
  expect(servicePlan({ ...running, household: undefined }, false).confirmLabel).toBe("Turn off");
});

/** The switch over a fake API: what it was asked, what the section showed, what the owner was told. */
function switchOver(replies: { install?: (takeOver: boolean, pid?: number) => ServiceOutcome; remove?: () => ServiceOutcome; views: (ServiceView | Error)[] }) {
  const asked: string[] = [];
  const shown: [string, ServicePhase][] = [];
  const told: string[] = [];
  const views = [...replies.views];
  const switcher = serviceSwitch({
    api: {
      service: async () => { asked.push("service"); const next = views.length > 1 ? views.shift()! : views[0]!; if (next instanceof Error) throw next; return next; },
      installService: async (takeOver, pid) => { asked.push(`install ${takeOver} ${pid ?? "-"}`); return replies.install!(takeOver, pid); },
      removeService: async () => { asked.push("remove"); return replies.remove!(); },
    },
    show: (view, phase) => shown.push([view?.household ? `${view.household.runs} ${view.household.pid}` : view?.installed ? "installed" : "off", phase]),
    notify: (text) => told.push(text),
    wait: async () => {},
    tries: 5,
  });
  return { switcher, asked, shown, told };
}

test("GPT M8 and M13: through a take-over: confirmed for that pid, then the section waits for another Household to answer and shows it", async () => {
  const take = switchOver({ install: () => ({ done: "installed", next: "take-over", before: 77, words: [], view: outside }), views: [new Error("gone"), outside, running] });
  await take.switcher.apply(outside, true);
  expect(take.asked).toEqual(["install true 77", "service", "service", "service"]);
  expect(take.shown).toEqual([["outside 77", "moving"], ["service 901", undefined]]);
  expect(take.told).toEqual(["Household is moving under its login service: it restarts in a minute or two, and this page reconnects"]);
  // Nobody comes back: said so, not left saying it is moving.
  const lost = switchOver({ install: () => ({ done: "installed", next: "take-over", before: 77, words: [], view: outside }), views: [new Error("gone")] });
  await lost.switcher.apply(outside, true);
  expect(lost.shown.at(-1)).toEqual(["outside 77", "unanswered"]);
  // Another Household runs now than the one confirmed: asked again, with the view as it is.
  const other: ServiceView = { ...off, household: { pid: 88, runs: "outside" } };
  const again = switchOver({ install: () => { throw new ApiError("…", 409, { takeOver: true, pid: 88 }); }, views: [other] });
  const thrown = await again.switcher.apply(outside, true).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(AskAgain);
  expect((thrown as AskAgain).view.household?.pid).toBe(88);
});

test("through a removal: the section says Household stopped (the page goes with it); one that doesn't stop it shows the view after", async () => {
  const stop = switchOver({ remove: () => ({ done: "removed", next: "stop", before: 901, words: [], view: { ...off } }), views: [off] });
  await stop.switcher.apply(running, false);
  expect(stop.asked).toEqual(["remove"]);
  expect(stop.shown).toEqual([["off", "stopped"]]);
  expect(stop.told).toEqual(["The login service is removed: Household stops now. Run it again with house start"]);
  const quiet = switchOver({ remove: () => ({ done: "removed", words: [], view: off }), views: [off] });
  await quiet.switcher.apply({ ...running, household: undefined }, false);
  expect(quiet.asked).toEqual(["remove", "service"]);
  expect(quiet.shown).toEqual([["off", undefined]]);
});

test("what the owner is told once a change is answered", () => {
  expect(serviceDoneWords({ done: "installed", next: "start" })).toBe("Household runs as a login service now");
  expect(serviceDoneWords({ done: "already" })).toBe("Household already runs as a login service");
  expect(serviceDoneWords({ done: "removed" })).toBe("The login service is removed: Household won't start when you log in");
});

test("the admin's calls: the daemon's /api/service, a take-over only for the pid the owner confirmed", async () => {
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({});
    }) as typeof fetch;
    await api.service();
    await api.installService(false);
    await api.installService(true, 77);
    await api.removeService();
    expect(requests).toEqual([
      { url: "/api/service", method: "GET" },
      { url: "/api/service", method: "POST", body: { takeOver: false } },
      { url: "/api/service", method: "POST", body: { takeOver: true, pid: 77 } },
      { url: "/api/service", method: "DELETE" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
