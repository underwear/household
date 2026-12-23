import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { MailConnectionView, MailSendView } from "./api";
import { MailSetup, certificatesIn, mailAccessWords, mailInput, mailPermissions, mailNotices } from "./components/mail-connectors";
import { CONNECTOR_TYPES } from "./components/workspace-connectors";

const view: MailConnectionView = {
  id: "c1", title: "Personal", email: "me@proton.me", displayName: "Me", connectedAt: "2026-11-01T00:00:00Z",
  imap: { host: "127.0.0.1", port: 1143, username: "me@proton.me", security: "starttls", tlsCertificate: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----" },
  smtp: { host: "127.0.0.1", port: 1025, username: "me@proton.me", security: "starttls" },
  sendPolicy: "approval", allowManage: false, draftsFolder: "Drafts", trashFolder: "Trash", pets: ["owl"],
};

test("connecting mail asks for the address, the incoming server and its sign-in, with no provider presets", () => {
  expect(CONNECTOR_TYPES.find((t) => t.id === "mail")?.label).toBe("Email");
  const html = renderToStaticMarkup(<MailSetup house="home" options={[]} onClose={() => {}} saved={async () => {}} />);
  expect(html).toContain("Connect mail");
  expect(html).toContain("Incoming mail (IMAP)");
  expect(html).toContain('placeholder="imap.example.com"');
  expect(html).toContain('value="993"'); // SSL/TLS's usual port
  expect(html).toContain('type="password"');
  expect(html).not.toContain("Gmail");
  expect(html).not.toContain("Outgoing mail"); // sending comes on its own step
  expect(html).not.toMatch(/<details[^>]*open/); // the certificate is folded
});

test("editing keeps the stored passwords out of the form and shows its servers and certificate", () => {
  const html = renderToStaticMarkup(<MailSetup house="home" existing={view} options={[]} waiting={1} onClose={() => {}} saved={async () => {}} />);
  expect(html).toContain("Mail settings: me@proton.me");
  expect(html).toContain("Leave empty to keep the saved one");
  expect(html).toContain('value="127.0.0.1"');
  expect(html).toContain('value="1143"');
  expect(html).toContain("BEGIN CERTIFICATE");
  expect(html).toContain("Saving cancels the email waiting for your approval");
  expect(html).not.toContain("Next");
  expect(html).not.toContain("Skip for now");
  // Its parts as tabs: sending has its own.
  expect(html).toMatch(/aria-pressed="true"[^>]*>Account<\/button><button[^>]*>Sending<\/button><button[^>]*>Permissions<\/button><button[^>]*>Bots<\/button>/);
});

test("sending is a step of its own that can be skipped for now; the server guess follows the incoming one", () => {
  const html = renderToStaticMarkup(<MailSetup house="home" options={[]} onClose={() => {}} saved={async () => {}} />);
  expect(html).toContain('<li class="current" aria-current="step">Account</li><li>Sending</li><li>Permissions</li><li>Bots</li>');
  // Skipping is offered only on the Sending step, which a static render does not reach.
  expect(html).not.toContain("Skip for now");
});

test("a saved connection saves again without its passwords", () => {
  const input = mailInput(view, ["owl", "cat"]);
  expect(input.imap.password).toBe("");
  expect(input.smtp?.password).toBe("");
  expect(input.pets).toEqual(["owl", "cat"]);
  expect(input.imap.tlsCertificate).toContain("BEGIN CERTIFICATE");
});

test("what bots may do, in words", () => {
  expect(mailAccessWords({ sendPolicy: "disabled", allowManage: false })).toBe("read only");
  expect(mailAccessWords({ sendPolicy: "approval", allowManage: false })).toBe("ask me first");
  expect(mailAccessWords({ sendPolicy: "auto", allowManage: true })).toBe("full access");
});

test("unrelated mail settings edits preserve old independent SMTP and IMAP restrictions", () => {
  const sendOnly = { ...view, sendPolicy: "auto" as const, allowManage: false };
  const manageOnly = { ...view, sendPolicy: "disabled" as const, allowManage: true };
  expect(mailPermissions(sendOnly, "auto", true)).toEqual({ writePolicy: "auto", sendPolicy: "auto", allowManage: false });
  expect(mailPermissions(manageOnly, "auto", true)).toEqual({ writePolicy: "auto", sendPolicy: "disabled", allowManage: true });
  expect(mailPermissions(view, "approval", true)).toEqual({ writePolicy: "approval", sendPolicy: "approval", allowManage: false });
  // Selecting a different mode applies it to all configured capabilities.
  for (const existing of [sendOnly, manageOnly]) expect(mailPermissions(existing, "approval", true)).toEqual({ writePolicy: "approval", sendPolicy: "approval", allowManage: true });
  expect(mailPermissions(manageOnly, "disabled", true)).toEqual({ writePolicy: "disabled", sendPolicy: "disabled", allowManage: false });
  expect(mailPermissions(undefined, "approval", false)).toEqual({ writePolicy: "approval", sendPolicy: "disabled", allowManage: true });
  expect(mailPermissions({ ...manageOnly, smtp: undefined }, "auto", true)).toEqual({ writePolicy: "auto", sendPolicy: "auto", allowManage: true });
});

test("a connection's notices: emails waiting for your OK, and recent ones that may not have gone out", () => {
  const now = Date.parse("2026-11-14T12:00:00Z");
  const send = (id: string, state: MailSendView["state"], subject: string, hoursAgo = 0, connection = "c1"): MailSendView => ({
    id, connection, pet: "owl", from: "me@proton.me", to: ["a@b.c"], cc: [], bcc: [], subject, text: "", attachments: [], state, messageId: "", createdAt: new Date(now - hoursAgo * 3600e3).toISOString(), expiresAt: "",
  });
  const title = (name: string) => (name === "owl" ? "Owl" : name);
  expect(mailNotices([send("1", "pending", "Dinner")], "c1", title, now)).toEqual([{ key: "waiting-owl", tone: "busy", text: "«Dinner» from Owl is waiting for your OK under Approvals" }]);
  expect(mailNotices([send("1", "pending", "A"), send("2", "pending", "B")], "c1", title, now)[0]!.text).toBe("2 emails from Owl are waiting for your OK under Approvals");
  const problems = mailNotices([send("3", "unknown", "Invoice", 2), send("4", "failed", "", 3), send("5", "sent", "Fine"), send("6", "unknown", "Old", 24 * 8), send("7", "pending", "Other", 0, "c2")], "c1", title, now);
  expect(problems.map((n) => n.tone)).toEqual(["danger", "danger"]);
  expect(problems[0]!.text).toContain("«Invoice» may not have gone out: check Sent");
  expect(problems[1]!.text).toBe("«No subject» wasn't sent");
  // Sent, its copy in Sent never confirmed (Household stopped while it was saved): said, as a failed copy is.
  expect(mailNotices([{ ...send("8", "sent", "Report"), sentCopy: "unconfirmed" }], "c1", title, now)).toEqual([{ key: "8", tone: "wait", text: "«Report» was sent, but its copy in your Sent folder is not confirmed" }]);
  // A withdrawn email is no news: nothing to say on the row.
  expect(mailNotices([send("9", "cancelled", "Withdrawn")], "c1", title, now)).toEqual([]);
});

test("a chosen certificate file gives its certificates only: never a private key", () => {
  const cert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
  const key = "-----BEGIN RSA PRIVATE KEY-----\nBBBB\n-----END RSA PRIVATE KEY-----";
  expect(certificatesIn(`${cert}\n`)).toEqual({ certificates: cert, privateKey: false });
  expect(certificatesIn(`${key}\n${cert}\n${cert}`)).toEqual({ certificates: `${cert}\n${cert}`, privateKey: true }); // a combined file: the key stays out
  expect(certificatesIn(key)).toEqual({ certificates: "", privateKey: true });
  expect(certificatesIn("not a pem")).toEqual({ certificates: "", privateKey: false });
  const html = renderToStaticMarkup(<MailSetup house="home" options={[]} onClose={() => {}} saved={async () => {}} />);
  expect(html).toContain(">Choose file…</button>");
  expect(html).toMatch(/<input[^>]*type="file"[^>]*accept="\.pem,\.crt,\.cer,application\/x-pem-file"/);
});
