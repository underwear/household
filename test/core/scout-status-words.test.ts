import { expect, test } from "bun:test";
import { runStatusWords } from "../../src/core/scouts";

test("a run's state in the owner's words keeps the outcome it finished with (QA m3 and its review): blocked, then kept going, still says blocked", () => {
  expect(runStatusWords({ status: "waiting_approval" })).toBe("waiting for your Run");
  expect(runStatusWords({ status: "waiting_approval" }, true)).toBe("getting ready");
  expect(runStatusWords({ status: "running" })).toBe("working");
  expect(runStatusWords({ status: "waiting_owner", outcome: "blocked" })).toBe("waiting for you (it finished: blocked)"); // its Close card waits
  expect(runStatusWords({ status: "running", outcome: "blocked" })).toBe("working (it finished: blocked)"); // Keep pressed
  expect(runStatusWords({ status: "done", outcome: "success" })).toBe("done (it finished: succeeded)");
  expect(runStatusWords({ status: "done" })).toBe("done");
  expect(runStatusWords({ status: "failed", outcome: "failed" })).toBe("failed");
  expect(runStatusWords({ status: "cancelled", outcome: "success" })).toBe("stopped (it finished: succeeded)");
});
