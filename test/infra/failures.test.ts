import { expect, test } from "bun:test";
import { HouseholdError } from "../../src/core/errors";
import { householdSecrets } from "../../src/core/redact";
import { failureAnswer } from "../../src/infra/failures";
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
  const values = householdSecrets(household);
  for (const unit of ["u:pw@", "alice-private-feed-2024", "?k=ab", "k=ab"]) expect(values).toContain(unit);
  for (const part of ["example.com", "/feeds/alice-private-feed-2024/rss", "https://u:pw@example.com/feeds/alice-private-feed-2024/rss?k=ab"]) expect(values).not.toContain(part);
});
