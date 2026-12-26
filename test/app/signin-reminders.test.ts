import { expect, test } from "bun:test";
import { signinReminder } from "../../src/app/signin-reminders";
import { claudeSignin } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 1, 12);
const info = (days: number) => ({ email: "me@example.com", endsAt: now + days * DAY });

test("reminders: none until the source's last days, then one a day, and one once the sign-in has ended", () => {
  expect(claudeSignin.remindDays).toBe(5);
  expect(signinReminder(claudeSignin, "claude", info(10), now, undefined)).toBeUndefined();
  const soon = signinReminder(claudeSignin, "claude", info(3), now, undefined)!;
  expect(soon.day).toBe("2026-12-01");
  expect(soon.text).toBe("Claude sign-in <b>claude</b> (me@example.com) ends in 3 days, on Dec 4. Sign in again: Keys → claude → Sign in again, or <code>house key signin claude-signin claude</code>.");
  expect(signinReminder(claudeSignin, "claude", info(3), now, "2026-12-01")).toBeUndefined(); // said today already
  expect(signinReminder(claudeSignin, "claude", info(0.5), now, "2026-11-30")!.text).toContain("ends tomorrow");
  expect(signinReminder(claudeSignin, "claude", info(-1), now, "2026-11-30")!.text).toBe("Claude sign-in <b>claude</b> has ended: bots on it get no answers from Claude. Sign in again: Keys → claude → Sign in again, or <code>house key signin claude-signin claude</code>.");
  expect(signinReminder(claudeSignin, "claude", { email: "me@example.com" }, now, undefined)).toBeUndefined();
});

test("a source that declares no reminder days is never reminded of; what the source tells is escaped", () => {
  expect(codexSubscription.remindDays).toBeUndefined();
  expect(signinReminder(codexSubscription, "chatgpt", info(-1), now, undefined)).toBeUndefined();
  const forged = { id: "x-signin", service: "<i>S</i>", remindDays: 2, marker: { label: "X <b>sign-in</b>" } };
  const text = signinReminder(forged, "k", { email: "<script>a@b</script>", endsAt: now + DAY }, now, undefined)!.text;
  expect(text).not.toContain("<script>");
  expect(text).not.toContain("<i>");
  expect(text).toContain("X &lt;b&gt;sign-in&lt;/b&gt; <b>k</b> (&lt;script&gt;a@b&lt;/script&gt;) ends tomorrow");
  // Once it has ended, the service's name is escaped too.
  const ended = signinReminder(forged, "k", { endsAt: now - DAY }, now, undefined)!.text;
  expect(ended).toBe("X &lt;b&gt;sign-in&lt;/b&gt; <b>k</b> has ended: bots on it get no answers from &lt;i&gt;S&lt;/i&gt;. Sign in again: Keys → k → Sign in again, or <code>house key signin x-signin k</code>.");
  expect(ended).not.toContain("<i>");
});
