import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectorSetup } from "./components/workspace-connectors";
import type { WorkspaceView } from "./api";

const house: WorkspaceView = { name: "home", allow: [], owners: [], channels: [], pets: [] };
const existing = { id: "g1", email: "me@example.com", services: ["gmail" as const], writable: [], pets: [], connectedAt: "", needsReconnect: true };
const render = (ready: boolean) => renderToStaticMarkup(<ConnectorSetup house={house} ready={ready} existing={existing} onClose={() => {}} onSlack={() => {}} onMicrosoft={() => {}} onMail={() => {}} onWhatsApp={() => {}} />);

test("Google on a copy without its sign-in client: Continue is disabled and the dialog says why in plain words, with a link", () => {
  const off = render(false);
  expect(off).toMatch(/<button type="submit" class="btn primary" disabled="">Continue to Google<\/button>/);
  expect(off).toContain("can&#x27;t connect Google accounts: Google sign-in comes with the official releases.");
  expect(off).toContain('href="https://agents-household.dev/docs/connectors/#google"');
  expect(off).not.toContain("OAuth");
  expect(render(true)).toMatch(/<button type="submit" class="btn primary">Continue to Google<\/button>/);
});
