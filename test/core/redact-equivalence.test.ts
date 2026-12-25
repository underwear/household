import { expect, test } from "bun:test";
import { redactValues, valuesRedactor } from "../../src/core/redact";

// The redactor as it was before the web chat (1956dff), kept to hold the new one to the same output.
const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
function encodedForms(value: string): string[] {
  const forms: string[] = [];
  const add = (make: () => string[]) => { try { forms.push(...make()); } catch { /* no such form of this value */ } };
  for (const each of new Set([value, value.toWellFormed()])) {
    forms.push(each);
    add(() => [encodeURIComponent(each)]);
    add(() => {
      const encoded = base64(each), unpadded = encoded.replace(/=+$/, "");
      return [encoded, unpadded, unpadded.replace(/\+/g, "-").replace(/\//g, "_")];
    });
  }
  return forms;
}
function oldRedactValues(text: string, values: Iterable<string>, marker = "[redacted]", min = 3): string {
  const forms = [...new Set([...values].filter((value) => value.length >= min).flatMap(encodedForms).filter((form) => form.length >= min))].sort((a, b) => b.length - a.length);
  if (forms.length === 0) return text;
  return text.replace(new RegExp(forms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), () => marker);
}

/** A small deterministic generator. */
function random(seed: number) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
  const word = (alphabet: string, length: number) => Array.from({ length }, () => pick([...alphabet])).join("");
  return { next, pick, word };
}

test("the same output as before: fuzzed values, overlaps, markers, short and long inventories", () => {
  const { next, pick, word } = random(7);
  const alphabets = ["ab", "abc", "ab=%+/", "aZ09-_.*?()[]\\|", "a\u{D800}b\u{DC00}é😀"];
  for (let run = 0; run < 3000; run++) {
    const alphabet = pick(alphabets), min = pick([1, 3]), marker = pick(["[redacted]", "", "a", "\u0000"]);
    const values = Array.from({ length: 1 + Math.floor(next() * 12) }, () => word(alphabet, 1 + Math.floor(next() * 8)));
    // Text made of the values, their encoded forms and noise, so that matches overlap and touch.
    const pieces = [...values, ...values.flatMap(encodedForms), word(alphabet, 3), " "];
    const text = Array.from({ length: Math.floor(next() * 20) }, () => pick(pieces)).join("");
    expect(redactValues(text, values, marker, min)).toBe(oldRedactValues(text, values, marker, min));
  }
});

test("the same output with the forms split over patterns of any size, down to one form each", () => {
  const { next, pick, word } = random(13);
  const alphabets = ["ab", "abc", "ab=%+/", "aZ09-_.*?()[]\\|"];
  for (const limit of [1, 4, 8, 16, 40]) {
    for (let run = 0; run < 2000; run++) {
      const alphabet = pick(alphabets), min = pick([1, 3]), marker = pick(["[redacted]", "", "a"]);
      const values = Array.from({ length: 1 + Math.floor(next() * 12) }, () => word(alphabet, 1 + Math.floor(next() * 8)));
      const pieces = [...values, ...values.flatMap(encodedForms), word(alphabet, 3), " "];
      const text = Array.from({ length: Math.floor(next() * 20) }, () => pick(pieces)).join("");
      expect(valuesRedactor(values, marker, min, limit)(text)).toBe(oldRedactValues(text, values, marker, min));
    }
  }
  // CPU-bound fuzzing (10,000 cases), nothing waited on: measured 0.6 s alone, 2.8-3.9 s beside four busy loops on
  // efficiency cores, and once 5.02 s, past bun's default 5 s.
}, 30_000);

test("the same output when the forms are split over several patterns", () => {
  const { next, pick, word } = random(11);
  // About 400 KB of pattern: one pattern before (under the engine's limit), several now.
  const values = Array.from({ length: 300 }, (_, index) => `${word("abcdef", 3)}${index}${word("abcdef", 250)}`);
  const pieces = [...values, ...values.flatMap(encodedForms), ...values.map((value) => value.slice(0, 120)), ...values.map((value) => value.slice(100)), "x", " "];
  for (let run = 0; run < 200; run++) {
    const text = Array.from({ length: Math.floor(next() * 30) }, () => pick(pieces)).join("");
    expect(redactValues(text, values)).toBe(oldRedactValues(text, values));
  }
  // CPU-bound fuzzing, nothing waited on: measured 0.8 s alone, 2.6-4.0 s beside four busy loops on efficiency cores.
}, 30_000);

test("large inventories never throw, where one pattern would", () => {
  const secrets = Array.from({ length: 20 }, (_, index) => JSON.stringify({ type: "service_account", private_key: `-----BEGIN PRIVATE KEY-----\n${String(index).repeat(4000)}\n-----END PRIVATE KEY-----\n` }));
  const huge = Array.from({ length: 12 }, (_, index) => String.fromCharCode(65 + index).repeat(40_000));
  expect(() => oldRedactValues("x", huge)).toThrow();
  const redact = valuesRedactor([...secrets, ...huge]);
  expect(redact(`a ${secrets[3]} b ${huge[11]} c ${encodeURIComponent(secrets[19]!)}`)).toBe("a [redacted] b [redacted] c [redacted]");
});

test("about as fast as before", () => {
  const time = (run: () => unknown) => { const started = performance.now(); run(); return performance.now() - started; };
  // The fastest of three runs: a busy machine can stall one run by more than the slack, hardly all three. Measured on
  // an Apple M4, each case takes 1-26 ms either way.
  const fastest = (run: () => unknown) => Math.min(time(run), time(run), time(run));
  const { word } = random(3);
  const cases: [string, string, string[], number][] = [
    ["one letter, min 1, over 1 MB", "a".repeat(1_000_000), ["a"], 1],
    ["a periodic secret over 1 MB", "abcabc".repeat(170_000), ["abcabcabc"], 3],
    ["200 secrets that are prefixes of one another", "x".repeat(200).repeat(5_000), Array.from({ length: 200 }, (_, length) => "x".repeat(length + 3)), 3],
    ["500 secrets over 1 MB", word("abcdefgh", 1_000_000), Array.from({ length: 500 }, () => word("abcdefgh", 12)), 3],
    ["a two-letter alphabet, 500 secrets", word("ab", 200_000), Array.from({ length: 500 }, () => word("ab", 10)), 3],
  ];
  for (const [name, text, values, min] of cases) {
    const before = fastest(() => oldRedactValues(text, values, "[redacted]", min));
    const now = fastest(() => redactValues(text, values, "[redacted]", min));
    expect([name, now < before * 2 + 100]).toEqual([name, true]);
  }
  // Split patterns: 1000 values over 500 KB, well inside a log line's budget.
  const many = Array.from({ length: 1000 }, (_, index) => `${index}-${word("abcdefghij", 200)}`);
  const redact = valuesRedactor(many);
  const text = word("abcdefghij -", 500_000);
  expect(time(() => redact(text))).toBeLessThan(1000);
});
