import { expect, test } from "bun:test";
import { DEVICE_PAGE, devicePrompt } from "../../src/agent-adapters/codex-app-server/vm-login";

/** What Codex 0.178.0's device sign-in prints, colours and all (recorded). */
const PRINTED = "Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mFRZT-9KQ2M\u001b[0m\n";

test("the pinned device page and the one-time code are read from what Codex prints, colours and all", () => {
  expect(devicePrompt(PRINTED)).toEqual({ url: DEVICE_PAGE, code: "FRZT-9KQ2M" });
  // The banner before it changes nothing.
  expect(devicePrompt(`\nWelcome to Codex [v0.178.0]\nOpenAI's command-line coding agent\n\n${PRINTED}`)).toEqual({ url: DEVICE_PAGE, code: "FRZT-9KQ2M" });
});

test("H3: a prompt not complete yet is waited for: a read between its lines, or in the middle of the link or the code", () => {
  for (const cut of [40, 120, PRINTED.indexOf("https") + 10, PRINTED.indexOf("FRZT") + 3, PRINTED.length - 5]) {
    expect([cut, devicePrompt(PRINTED.slice(0, cut))]).toEqual([cut, undefined]);
  }
});

test("H3: a prompt with anything else a person could be sent to or asked to enter is refused, never passed on", () => {
  const variants = [
    // A misleading extra link, before or after the page.
    PRINTED.replace("Follow these steps", "Visit https://auth.openai.com.evil.example/codex/device first. Follow these steps"),
    `${PRINTED}Or use http://login.example/device\n`,
    // The page decorated, or on a line with other words.
    PRINTED.replace("   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m", "   open https://auth.openai.com/codex/device now"),
    PRINTED.replace("https://auth.openai.com/codex/device", "https://auth.openai.com/codex/device?next=https://evil.example"),
    // A second, unrelated code; the code inside a sentence.
    `${PRINTED}   ABCD-EFGHI\n`,
    PRINTED.replace("   \u001b[94mFRZT-9KQ2M\u001b[0m", "   enter FRZT-9KQ2M there"),
  ];
  for (const text of variants) expect(devicePrompt(text)).toBe("refused");
});

test("H3: the link handed back is always the pinned constant, whatever spacing Codex used", () => {
  const prompt = devicePrompt(PRINTED.replace("   \u001b[94mhttps", "\t\u001b[94mhttps"));
  expect(prompt).toEqual({ url: DEVICE_PAGE, code: "FRZT-9KQ2M" });
  expect(DEVICE_PAGE).toBe("https://auth.openai.com/codex/device");
});

test("review N1: the code is four, a hyphen, four or five; a prompt followed by a line still being written waits for it", () => {
  expect(devicePrompt(PRINTED.replace("FRZT-9KQ2M", "FRZTX-9KQ2"))).toBe("refused");
  expect(devicePrompt(PRINTED.replace("FRZT-9KQ2M", "FRZTX-9KQ2M"))).toBe("refused");
  expect(devicePrompt(PRINTED.replace("FRZT-9KQ2M", "FRZT-9KQ2"))).toEqual({ url: DEVICE_PAGE, code: "FRZT-9KQ2" });
  // A second link already visible without its final line break: not accepted yet, and refused once whole.
  expect(devicePrompt(`${PRINTED}Or https://evil.example/device`)).toBeUndefined();
  expect(devicePrompt(`${PRINTED}Or https://evil.example/device\n`)).toBe("refused");
});
