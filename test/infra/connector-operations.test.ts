import { expect, test } from "bun:test";
import { draftAttachments, googleOperations } from "../../src/plugins/google/operations.ts";
import { pluginLib } from "../../src/app/plugin-host";
import { MICROSOFT_APPROVAL_OPERATIONS, MICROSOFT_OPERATIONS } from "../../src/infra/microsoft/operations";
import { MAIL_APPROVAL_OPERATIONS, MAIL_OPERATIONS } from "../../src/infra/mail/operations";
import { SLACK_APPROVAL_OPERATIONS, SLACK_OPERATIONS } from "../../src/infra/slack/operations";
import { WHATSAPP_APPROVAL_OPERATIONS, WHATSAPP_OPERATIONS } from "../../src/infra/whatsapp/operations";
import { APPROVAL_SAMPLES, captureApprovalRequests, captureRequests, GOOGLE_SAMPLES, MICROSOFT_SAMPLES, sampleSeed, SLACK_WRITE_SAMPLES } from "./connector-operation-samples";
import pinned from "./fixtures/connector-requests.json";
import pinnedApprovals from "./fixtures/approval-requests.json";

// Google's, as its plugin makes them: the same code moved (src/plugins/google), pinned by the same fixtures.
const { composeDraft, GOOGLE_APPROVAL_OPERATIONS, GOOGLE_OPERATIONS } = googleOperations(pluginLib());

// The fixtures pin each operation's request per version, built with a fixed seed (its multipart boundaries are drawn
// from it): the same arguments and seed must keep building the same request, byte for byte. A deliberate change of a
// request bumps its operation's version and pins it anew:
// bun -e 'import { captureRequests, captureApprovalRequests } from "./test/infra/connector-operation-samples"; await Bun.write("test/infra/fixtures/connector-requests.json", JSON.stringify(captureRequests(), null, 2) + "\n"); await Bun.write("test/infra/fixtures/approval-requests.json", JSON.stringify(await captureApprovalRequests(), null, 2) + "\n")'
test("every Google and Microsoft operation builds the request it was pinned to, at its version, from its seed", () => {
  expect(Object.keys(GOOGLE_SAMPLES).sort()).toEqual(Object.keys(GOOGLE_OPERATIONS).sort());
  expect(Object.keys(MICROSOFT_SAMPLES).sort()).toEqual(Object.keys(MICROSOFT_OPERATIONS).sort());
  const captured = captureRequests();
  expect(Object.keys(captured)).toEqual(Object.keys(pinned));
  for (const [key, request] of Object.entries(captured)) expect({ key, ...request }).toEqual({ key, ...pinned[key as keyof typeof pinned] });
});

test("every change an approval rebuilds is pinned at its declared version: a request changed without a version bumped, or a version bumped without its pin, fails here", async () => {
  const descriptors = [...GOOGLE_APPROVAL_OPERATIONS, ...MICROSOFT_APPROVAL_OPERATIONS, ...MAIL_APPROVAL_OPERATIONS, ...SLACK_APPROVAL_OPERATIONS, ...WHATSAPP_APPROVAL_OPERATIONS];
  // Every write operation is declared, and only those: a mailbox's changes and an email sent (SMTP, its own key space).
  expect(descriptors.map(({ provider, id }) => `${provider}/${id}`).sort()).toEqual([
    ...Object.entries(GOOGLE_OPERATIONS).filter(([, op]) => "write" in op).map(([name]) => `connector:google/${name}`),
    ...Object.entries(MICROSOFT_OPERATIONS).filter(([, op]) => "write" in op).map(([name]) => `connector:microsoft/${name}`),
    ...Object.entries(MAIL_OPERATIONS).filter(([, op]) => "manage" in op).map(([name]) => `connector:mail/${name}`), "connector:mail/messages.send",
    ...Object.entries(SLACK_OPERATIONS).filter(([, op]) => op.write).map(([name]) => `connector:slack/${name}`),
    ...Object.entries(WHATSAPP_OPERATIONS).filter(([, op]) => "write" in op).map(([name]) => `connector:whatsapp/${name}`),
  ].sort());
  // Every Slack write has samples of its own (its parameters are its content).
  expect(Object.keys(SLACK_WRITE_SAMPLES).sort()).toEqual(SLACK_APPROVAL_OPERATIONS.map(({ id }) => id).sort());
  expect(MAIL_APPROVAL_OPERATIONS.map(({ id, keys }) => `${id}:${keys}`).filter((each) => each.endsWith(":smtp"))).toEqual(["messages.send:smtp"]);
  const keys = Object.keys(pinnedApprovals);
  for (const { provider, id, version } of descriptors) expect({ id, pins: keys.filter((key) => key.startsWith(`${provider}/${id}@${version}#`)).length > 0 }).toEqual({ id, pins: true });
  const captured = await captureApprovalRequests();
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

test("Slack and WhatsApp approvals keep typed content only (never a token or a session key), and the owner's card is built from it and the file's hash", () => {
  for (const descriptor of [...SLACK_APPROVAL_OPERATIONS, ...WHATSAPP_APPROVAL_OPERATIONS]) {
    const own = APPROVAL_SAMPLES[`${descriptor.provider}/${descriptor.id}`];
    const content = own?.[0]?.content ?? SLACK_WRITE_SAMPLES[descriptor.id]![0]!;
    expect({ id: descriptor.id, strict: descriptor.content.safeParse({ ...(content as object), token: "xoxp-private" }).success }).toEqual({ id: descriptor.id, strict: false });
    // The same content and seed, the same request; the seed changes nothing (no multipart).
    const blobs = own?.[0]?.blobs ?? [];
    expect(descriptor.request(descriptor.content.parse(content), "a", blobs)).toEqual(descriptor.request(descriptor.content.parse(content), "b", blobs));
  }
  const upload = SLACK_APPROVAL_OPERATIONS.find(({ id }) => id === "files.upload")!;
  const { content, blobs } = APPROVAL_SAMPLES["connector:slack/files.upload"]![1]!;
  expect(upload.preview(upload.content.parse(content), blobs)!.facts).toContainEqual({ label: "sha256", value: blobs[0]!.sha256, quote: false });
  const file = WHATSAPP_APPROVAL_OPERATIONS.find(({ id }) => id === "files.send")!;
  const sample = APPROVAL_SAMPLES["connector:whatsapp/files.send"]![1]!;
  expect(file.preview(file.content.parse(sample.content), sample.blobs)).toEqual({ kind: "message", what: "a file on WhatsApp", to: "Семья", address: "group 123-456@g.us", text: "Вот", facts: [{ label: "File", value: `photo.jpg (image/jpeg, 4 bytes, sha256 ${sample.blobs[0]!.sha256.slice(0, 16)}…)` }], shown: ["to", "address", "file", "caption"] });
});

test("a WhatsApp reply carries at most 1024 characters of the message it quotes: what its card shows in full is what goes", () => {
  const send = WHATSAPP_APPROVAL_OPERATIONS.find(({ id }) => id === "messages.send")!;
  const reply = (text: string) => ({ to: "+34611222333", text: "Hi", replyTo: { id: "m1", fromMe: false, text }, name: "Ann", address: "+34611222333" });
  expect(send.content.safeParse(reply("q".repeat(1025))).success).toBe(false);
  const content = send.content.parse(reply("q".repeat(1024)));
  expect(send.preview(content, [])!.facts).toEqual([{ label: "In reply to", value: "q".repeat(1024), quote: true }]);
  expect((send.request(content, "s", []) as { quoted: { text: string } }).quoted.text).toBe("q".repeat(1024));
});
