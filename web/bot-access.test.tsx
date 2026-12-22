import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BotAccess } from "./components/workspace-connectors";
import { sharable } from "./components/connector-bots";
import type { WorkspaceView } from "./api";

const pet = (name: string, enabled?: boolean) => ({ name, title: name, ownTitle: null, ...(enabled === false ? { enabled } : {}) }) as WorkspaceView["pets"][number];
const house = { name: "home", allow: [], owners: [], channels: [], pets: [pet("alice"), pet("paused", false)] } as unknown as WorkspaceView;

test("a bot that can't use the account is listed as such: a disabled one says so, a bound one one no longer in the workspace can only be turned off", () => {
  expect(sharable(house).map(({ value }) => value)).toEqual(["alice", "paused"]);
  const options = sharable(house, ["paused", "gone"]);
  expect(options.map(({ value, disabled }) => ({ value, disabled }))).toEqual([{ value: "alice", disabled: undefined }, { value: "paused", disabled: undefined }, { value: "gone", disabled: true }]);
  expect(options[1]!.description).toContain("Disabled");
  expect(options[2]!.description).toContain("Unavailable");
  expect(options[2]!.description).toContain("Turn it off to remove its access");
});

test("Bot access shows a bot taken out of the workspace that is still bound, switched on and free to turn off", () => {
  const html = renderToStaticMarkup(<BotAccess house={house} title="me@example.com" body="" pets={["alice", "gone"]} policy="disabled" onClose={() => {}} save={async () => {}} />);
  expect(html).toContain("🤖 gone");
  expect(html).toContain("Unavailable: no longer among this workspace&#x27;s bots");
  const gone = html.slice(html.indexOf("🤖 gone"));
  const input = gone.slice(gone.indexOf("<input"), gone.indexOf(">", gone.indexOf("<input")) + 1);
  expect(input).toContain('checked=""');
  expect(input).not.toContain("disabled");
});
