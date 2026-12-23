import { expect, test } from "bun:test";
import { composeDraft, draftAttachments, GOOGLE_APPROVAL_OPERATIONS, GOOGLE_OPERATIONS } from "../../src/infra/google/operations";
import { MICROSOFT_APPROVAL_OPERATIONS, MICROSOFT_OPERATIONS } from "../../src/infra/microsoft/operations";
import { MAIL_APPROVAL_OPERATIONS, MAIL_OPERATIONS } from "../../src/infra/mail/operations";
import { APPROVAL_SAMPLES, captureApprovalRequests, captureRequests, GOOGLE_SAMPLES, MICROSOFT_SAMPLES, sampleSeed } from "./connector-operation-samples";
import pinned from "./fixtures/connector-requests.json";
import pinnedApprovals from "./fixtures/approval-requests.json";

// The fixtures pin each operation's request per version, built with a fixed seed (its multipart boundaries are drawn
// from it): the same arguments and seed must keep building the same request, byte for byte. A deliberate change of a
// request bumps its operation's version and pins it anew:
// bun -e 'import { captureRequests, captureApprovalRequests } from "./test/infra/connector-operation-samples"; await Bun.write("test/infra/fixtures/connector-requests.json", JSON.stringify(captureRequests(), null, 2) + "\n"); await Bun.write("test/infra/fixtures/approval-requests.json", JSON.stringify(captureApprovalRequests(), null, 2) + "\n")'
test("every Google and Microsoft operation builds the request it was pinned to, at its version, from its seed", () => {
  expect(Object.keys(GOOGLE_SAMPLES).sort()).toEqual(Object.keys(GOOGLE_OPERATIONS).sort());
  expect(Object.keys(MICROSOFT_SAMPLES).sort()).toEqual(Object.keys(MICROSOFT_OPERATIONS).sort());
  const captured = captureRequests();
  expect(Object.keys(captured)).toEqual(Object.keys(pinned));
  for (const [key, request] of Object.entries(captured)) expect({ key, ...request }).toEqual({ key, ...pinned[key as keyof typeof pinned] });
});

test("every change an approval rebuilds is pinned at its declared version: a request changed without a version bumped, or a version bumped without its pin, fails here", () => {
  const descriptors = [...GOOGLE_APPROVAL_OPERATIONS, ...MICROSOFT_APPROVAL_OPERATIONS, ...MAIL_APPROVAL_OPERATIONS];
  // Every write operation is declared, and only those: a mailbox's changes and an email sent (SMTP, its own key space).
  expect(descriptors.map(({ provider, id }) => `${provider}/${id}`).sort()).toEqual([
    ...Object.entries(GOOGLE_OPERATIONS).filter(([, op]) => "write" in op).map(([name]) => `connector:google/${name}`),
    ...Object.entries(MICROSOFT_OPERATIONS).filter(([, op]) => "write" in op).map(([name]) => `connector:microsoft/${name}`),
    ...Object.entries(MAIL_OPERATIONS).filter(([, op]) => "manage" in op).map(([name]) => `connector:mail/${name}`), "connector:mail/messages.send",
  ].sort());
  expect(MAIL_APPROVAL_OPERATIONS.map(({ id, keys }) => `${id}:${keys}`).filter((each) => each.endsWith(":smtp"))).toEqual(["messages.send:smtp"]);
  const keys = Object.keys(pinnedApprovals);
  for (const { provider, id, version } of descriptors) expect({ id, pins: keys.filter((key) => key.startsWith(`${provider}/${id}@${version}#`)).length > 0 }).toEqual({ id, pins: true });
  const captured = captureApprovalRequests();
  expect(Object.keys(captured)).toEqual(keys);
  for (const [key, request] of Object.entries(captured)) expect({ key, request }).toEqual({ key, request: pinnedApprovals[key as keyof typeof pinnedApprovals] });
  // A version bumped with no pin of its own has none.
  expect(keys.some((key) => key.startsWith("connector:google/gmail.messages.send@2#"))).toBe(false);
});

test("the same content and seed give the same request on every build; another seed, other boundaries", () => {
  const send = GOOGLE_APPROVAL_OPERATIONS.find(({ id }) => id === "gmail.drafts.send")!;
  const { content, blobs } = APPROVAL_SAMPLES["connector:google/gmail.drafts.send"]![1]!;
  const parsed = send.content.parse(content);
  expect(send.request(parsed, "a", blobs)).toEqual(send.request(parsed, "a", blobs));
  expect(send.request(parsed, "a", blobs)).not.toEqual(send.request(parsed, "b", blobs));
  // A draft sent is the message the draft composes into, as before: the same builder, the same seed.
  const fields = (parsed as { fields: Parameters<typeof composeDraft>[1] }).fields;
  expect((send.request(parsed, sampleSeed("x", 0), blobs) as { body: string }).body).toBe(composeDraft("d-2", fields, draftAttachments(blobs), sampleSeed("x", 0))!.body);
  // Strict: nothing but the draft, its revision and its fields (never a token).
  expect(send.content.safeParse({ ...(content as object), access: "token" }).success).toBe(false);
});
