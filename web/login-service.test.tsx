import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LoginServiceSection, ServiceLine, ServiceStatus } from "./components/login-service";
import { api, type ServiceView } from "./api";

const FILE = "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist";
const off: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: FILE };
const running: ServiceView = { ...off, kind: "ours", installed: true, loaded: true, pid: 901, household: { pid: 901, runs: "service" } };
const render = (view: ServiceView | undefined, error = "") => renderToStaticMarkup(<ServiceStatus view={view} error={error} />);

test("the admin shows the state and the exact terminal commands: no switch, nothing to change from the page", () => {
  const markup = render({ ...off, household: { pid: 77, runs: "outside" } });
  expect(markup).toContain("Run Household when you log in: off; Household runs in a terminal or in the background (pid 77)");
  expect(markup).toContain("Turn on: <code>house service install</code>");
  expect(markup).toContain("Turn off: <code>house service remove</code>");
  expect(markup).not.toContain('role="switch"');
  expect(markup).not.toContain("<button");
  expect(render(running)).toContain(`Run Household when you log in: on, running (pid 901) (launchd, ${FILE})`);
  expect(render(undefined)).toContain("Loading…");
  expect(render(undefined, "not signed in")).toContain('role="alert">not signed in');
  expect(renderToStaticMarkup(<LoginServiceSection />)).toContain('<h2 class="h2">Login service</h2>');
});

test("its warnings, as status says them", () => {
  expect(render({ ...off, elsewhere: ["the system service /Library/LaunchDaemons/local.household.plist"] })).toContain("Household already runs under the system service /Library/LaunchDaemons/local.household.plist: one Household at a time");
  expect(render({ ...off, manager: "systemd", kind: "ours", installed: true, linger: false })).toContain("lingering is off, so your user services stop when you log out");
  expect(render({ ...off, unchecked: ["/Library/LaunchDaemons/x.plist"] })).toContain("/Library/LaunchDaemons/x.plist can&#x27;t be read here");
});

test("the admin only reads it: GET /api/service", async () => {
  const original = globalThis.fetch;
  const requests: { url: string; method: string }[] = [];
  try {
    globalThis.fetch = (async (url, options) => { requests.push({ url: String(url), method: options!.method! }); return Response.json(off); }) as typeof fetch;
    expect(await api.service()).toEqual(off);
    expect(requests).toEqual([{ url: "/api/service", method: "GET" }]);
    expect(Object.keys(api).filter((name) => /service/i.test(name))).toEqual(["service"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("the setup's finish page: the service's state from the same status as Settings, or the command that turns it on", () => {
  const line = (view: ServiceView | undefined) => renderToStaticMarkup(<ServiceLine view={view} />);
  expect(line(undefined)).toBe("");
  expect(line(off)).toBe('<p class="hint">To start Household whenever you log in, run <code>house service install</code> in a terminal on this computer.</p>');
  expect(line(running)).toBe(`<p class="hint">Run Household when you log in: on, running (pid 901) (launchd, ${FILE})</p>`);
  expect(line({ ...off, elsewhere: ["the system service /x.plist"] })).toContain("Now: off.");
  expect(readFileSync(join(import.meta.dir, "components", "setup.tsx"), "utf8")).toContain("<LoginServiceLine />");
});
