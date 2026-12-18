import { expect, test } from "bun:test";
import { colorOn } from "../../src/cli/terminal";

test("colors only on a terminal, and none when NO_COLOR is set", () => {
  expect(colorOn({ isTTY: true }, {})).toBe(true);
  expect(colorOn({ isTTY: false }, {})).toBe(false);
  expect(colorOn({}, {})).toBe(false);
  expect(colorOn({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
});
