import { expect, test } from "bun:test";
import { entryLinkAllowed, linkAllowed } from "../../src/core/chat-view";

test("a message's links: https, http and mailto only, as written", () => {
  for (const url of ["https://e.com", "HTTP://e.com/a", "mailto:a@e.com"]) expect([url, linkAllowed(url)]).toEqual([url, true]);
  for (const url of ["javascript:alert(1)", "data:text/html,x", " https://e.com", "java\tscript:x", "/workspaces/a", "//e.com", "tg://resolve", ""])
    expect([url, linkAllowed(url)]).toEqual([url, false]);
});

test("an entry's link: https, or a /workspaces/ path that stays one, with no control character, backslash, `..` or `%2e`", () => {
  for (const url of ["https://e.com/a", "/workspaces/home/bots/sib", "/workspaces/a?x=1#y"]) expect([url, entryLinkAllowed(url)]).toEqual([url, true]);
  for (const url of [
    "http://e.com", "mailto:a@e.com", "/status", "workspaces/a", "//evil.example/workspaces/", "/\t/evil.example/workspaces/x", "/workspaces/\t/x",
    "/workspaces/a\nb", "/workspaces/a\u007F", "/workspaces/../status", "/workspaces/%2e%2e/status", "/workspaces/%2E%2E/status", "/workspaces\\..\\status",
    "/workspaces\\a", "javascript:x",
  ]) expect([url, entryLinkAllowed(url)]).toEqual([url, false]);
});
