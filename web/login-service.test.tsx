import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LoginServiceSection, ServiceControl, serviceDoneWords, serviceTurnable } from "./components/login-service";
import { api, type ServiceView } from "./api";

const FILE = "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist";
const off: ServiceView = { installed: false, ours: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: FILE };
const render = (view: ServiceView | undefined, error = "") => renderToStaticMarkup(<ServiceControl view={view} error={error} busy={false} onChange={() => {}} />);

test("the switch in the owner's words: off, what runs, and the terminal's commands", () => {
  const markup = render({ ...off, household: { pid: 7, runs: "outside" } });
  expect(markup).toContain("Run Household when you log in");
  expect(markup).toContain('role="switch" aria-checked="false"');
  expect(markup).not.toContain('disabled=""');
  expect(markup).toContain("off; Household runs in a terminal or in the background (pid 7)");
  expect(markup).toContain("<code>house service install</code>");
  const running = render({ ...off, installed: true, ours: true, loaded: true, pid: 9, household: { pid: 9, runs: "service" } });
  expect(running).toContain('aria-checked="true"');
  expect(running).toContain(`on, running (pid 9) (launchd, ${FILE})`);
  expect(render(undefined)).toContain("Loading…");
  expect(render(undefined)).toContain('disabled=""');
  // The section loads its view itself: until then, the switch can't be turned.
  expect(renderToStaticMarkup(<LoginServiceSection notify={() => {}} />)).toContain('<h2 class="h2">Login service</h2>');
});

test("what else runs Household, or a system without a login service, keeps the switch from turning on, said why", () => {
  const elsewhere = { ...off, elsewhere: ["the system service /Library/LaunchDaemons/local.household.plist"] };
  const markup = render(elsewhere);
  expect(markup).toContain('disabled=""');
  expect(markup).toContain("Household already runs under the system service /Library/LaunchDaemons/local.household.plist: one Household at a time");
  expect(serviceTurnable(elsewhere, true)).toBe(false);
  expect(serviceTurnable({ ...off, unavailable: "this Household runs from a checkout" }, true)).toBe(false);
  expect(serviceTurnable(off, true)).toBe(true);
  // Off can always be turned while there is one to remove.
  expect(serviceTurnable({ ...off, installed: true }, false)).toBe(true);
  expect(serviceTurnable(off, false)).toBe(false);
  // Linux without lingering: said under the switch.
  expect(render({ ...off, manager: "systemd", installed: true, linger: false })).toContain("lingering is off, so your user services stop when you log out");
});

test("what the owner is told once a change is answered (the page may go away with the Household it talks to)", () => {
  expect(serviceDoneWords({ done: "installed", next: "take-over" })).toBe("Household is moving under its login service: it restarts in a minute or two, and this page reconnects");
  expect(serviceDoneWords({ done: "removed", next: "stop" })).toBe("The login service is removed: Household stops now. Run it again with house start");
  expect(serviceDoneWords({ done: "installed", next: "start" })).toBe("Household runs as a login service now");
  expect(serviceDoneWords({ done: "already" })).toBe("Household already runs as a login service");
  expect(serviceDoneWords({ done: "removed" })).toBe("The login service is removed: Household won't start when you log in");
});

test("the admin's calls: the daemon's /api/service, a take-over only when the owner confirmed one", async () => {
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({});
    }) as typeof fetch;
    await api.service();
    await api.installService(false);
    await api.installService(true);
    await api.removeService();
    expect(requests).toEqual([
      { url: "/api/service", method: "GET" },
      { url: "/api/service", method: "POST", body: { takeOver: false } },
      { url: "/api/service", method: "POST", body: { takeOver: true } },
      { url: "/api/service", method: "DELETE" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
