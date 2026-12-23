import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { HouseholdError } from "../../src/core/errors";
import { householdSecrets } from "../../src/core/redact";
import { failureAnswer, withheldDetails } from "../../src/infra/failures";
import type { Household } from "../../src/core/household";

test("an unexpected failure's whole log line is masked, the request's path too; the ref it is told stays as it is", () => {
  const SECRET = "ghp_in-a-request-path-0123456789";
  const lines: string[] = [];
  const told = failureAnswer(new Error("boom"), `web: GET /api/houses/work/inboxes/${SECRET}/poll`, { log: (line) => lines.push(line), secrets: () => [SECRET] });
  const ref = /ref ([0-9a-f]{8})/.exec(told)![1]!;
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain(SECRET);
  expect(lines[0]).toContain(`/api/houses/work/inboxes/[redacted]/poll failed (ref ${ref})`);
  expect(failureAnswer(new HouseholdError("said for the owner"), "web: GET /x")).toBe("said for the owner");
});

test("the log's inventory of credentials has every inbox URL's credentials: its user and password, token-shaped segments, its query; the owner's log keeps its host and path", () => {
  const household = { keys: [], houses: [{ name: "work", channels: [], inboxes: [{ source: { kind: "rss", url: "https://u:pw@example.com/feeds/alice-private-feed-2024/rss?k=ab", headers: {} } }] }] } as unknown as Household;
  const values = householdSecrets(household, knownChannelKinds());
  for (const unit of ["u:pw@", "alice-private-feed-2024", "?k=ab", "k=ab"]) expect(values).toContain(unit);
  for (const part of ["example.com", "/feeds/alice-private-feed-2024/rss", "https://u:pw@example.com/feeds/alice-private-feed-2024/rss?k=ab"]) expect(values).not.toContain(part);
});

test("an error withheld from the log is named only by a class's usual name, read once; never a name that could be a token", () => {
  const why = new HouseholdError("its saved data could not be read");
  expect(withheldDetails(new SyntaxError("quotes \"secret\""), why)).toBe("[SyntaxError; details withheld: its saved data could not be read]");
  const named = (name: string) => Object.assign(new Error("x"), { name });
  for (const name of ["a1b2c3d4e5f60718293a4b5c6d7e8f90Error", "sk-ant-oat01-fake", "deadbeefcafe", "Error2", "ErrorSuffixless"]) {
    expect(withheldDetails(named(name), new Error("raw words"))).toBe("[an error; details withheld: they could not be redacted]");
  }
  let reads = 0;
  const changing = new Error("x");
  Object.defineProperty(changing, "name", { get: () => (reads++ === 0 ? "TypeError" : "sk-ant-oat01-leak") });
  expect(withheldDetails(changing, why)).toBe("[TypeError; details withheld: its saved data could not be read]");
  expect(reads).toBe(1);
});
