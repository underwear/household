import { expect, test } from "bun:test";
import { secretCommandShape } from "../../src/core/secret-command";

test("the /secret command's shape: the command, a path that starts like it, something that only looks like it, anything else", () => {
  for (const text of ["/secret x", "  /SECRET x y z", "/secret", "/secret@household_bot x", "/secret\tx"]) expect([text, secretCommandShape(text)]).toEqual([text, "command"]);
  for (const text of ["/secrets/config.ts should change", "/secret/x", " /Secret-store/a b"]) expect([text, secretCommandShape(text)]).toEqual([text, "path"]);
  for (const text of ["/secretqa x", "/Secret:qa value", "/secrets", "/secret_qa v"]) expect([text, secretCommandShape(text)]).toEqual([text, "malformed"]);
  for (const text of ["secret x", "a /secret x", "", "/sec"]) expect([text, secretCommandShape(text)]).toEqual([text, "none"]);
  // A channel's own spelling of a command is never a path.
  expect(secretCommandShape("/secret_qa/x", true)).toBe("malformed");
  expect(secretCommandShape("/secret_qa/x")).toBe("path");
});
