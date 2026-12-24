import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelDialog, EndpointCaller, EndpointTokenActions } from "./components/channels";
import { httpEndpoint } from "../src/plugins/http-channel/kind.ts";
import type { WorkspaceView } from "./api";

test("an endpoint's token in its form can be copied, the one time it is there; an empty field (a saved token) has nothing to copy", () => {
  const typed = renderToStaticMarkup(<EndpointTokenActions token="a-new-token-of-twenty-chars" generate={() => {}} />);
  expect(typed).toContain(">Generate token<");
  expect(typed).toContain(">Copy<");
  const empty = renderToStaticMarkup(<EndpointTokenActions token="" generate={() => {}} />);
  expect(empty).toContain(">Generate token<");
  expect(empty).not.toContain(">Copy<");
});

test("a new endpoint's form cannot be saved until its callers' trust is chosen; none is chosen at first", () => {
  const house = { name: "work", allow: [], owners: [], channels: [], pets: [], features: { scouts: false, preview: false, sideworkers: true, inboxes: false, httpChannels: true } } as WorkspaceView;
  const form = renderToStaticMarkup(<ChannelDialog house={house} kinds={[httpEndpoint]} kind="http-endpoint" onClose={() => {}} save={async () => {}} />);
  expect(form).toContain("Callers speak as");
  expect(form).not.toMatch(/checked=""[^>]*value="(owner|guest)"|value="(owner|guest)"[^>]*checked=""/);
  expect(form).toMatch(/<button type="submit" class="btn primary" disabled="">Add channel<\/button>/);
  const owner = renderToStaticMarkup(<EndpointCaller owner onChange={() => {}} path="homepod" />);
  expect(owner).toMatch(/checked=""[^>]*value="owner"|value="owner"[^>]*checked=""/);
  expect(owner).toContain("Owners gets http homepod, and it goes when you remove this endpoint.");
});
