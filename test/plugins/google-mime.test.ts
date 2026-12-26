import { expect, test } from "bun:test";
import { decodeBytes, parseAddressList, parseContentType } from "../../src/plugins/google/mime.ts";

test("an address list reads mailboxes only: names, quoted strings and comments never add an address; anything else is not read", () => {
  expect(parseAddressList('Ann <ann@example.org>, "Smith, Bob" <bob@example.org>, carol@example.org (Carol <x@y.z>)')).toEqual(["ann@example.org", "bob@example.org", "carol@example.org"]);
  expect(parseAddressList('"odd local"@example.org')).toEqual(['"odd local"@example.org']);
  for (const unread of ["", "Team: a@example.org;", "a@[192.0.2.1]", "<@route:a@example.org>", "a@example.org,", "a@example.org (open", "Ann <a@example.org", "a@b@example.org", "ann", "Ann <a@example.org> <b@example.org>"]) expect([unread, parseAddressList(unread)]).toEqual([unread, undefined]);
});

test("Content-Type parameters: quoted strings with escapes, RFC 2231 continuations and charsets; repeated or mixed forms are not read", () => {
  expect(parseContentType('Text/Plain; Name="a \\"b\\"; charset=x"; CHARSET=utf-8')).toEqual({ type: "text/plain", params: new Map([["name", 'a "b"; charset=x'], ["charset", "utf-8"]]) });
  expect(parseContentType("application/pdf; name*0*=UTF-8''R%C3%A9; name*1=sum%; name*2*=%C3%A9.pdf")?.params.get("name")).toBe("Ré" + "sum%" + "é.pdf");
  for (const unread of ["text/plain; charset=a; charset=b", "text/plain; charset=a; charset*=utf-8''b", "text/plain; name*0=a; name*2=b", "text/plain; charset=\"a", "text/plain charset=a", "text (x)/plain"]) expect([unread, parseContentType(unread)]).toEqual([unread, undefined]);
});

test("RFC 2231 pieces are joined before they are decoded: a character split across them reads whole; an index with a leading zero is not read", () => {
  expect(parseContentType("text/plain; name*0*=UTF-8''R%C3; name*1*=%A9sum%C3%A9")?.params.get("name")).toBe("Résumé");
  expect(parseContentType("text/plain; charset*0=utf; charset*1=-8")?.params.get("charset")).toBe("utf-8");
  for (const unread of ["text/plain; charset*0=utf; charset*01=-8", "text/plain; charset*00=utf-8", "text/plain; name*0*=us-ascii''R%C3%A9"]) expect([unread, parseContentType(unread)]).toEqual([unread, undefined]);
});

test("a charset is read strictly: US-ASCII declared takes no byte above 0x7f; an unknown one reads nothing", () => {
  expect(decodeBytes(Buffer.from("plain"), "US-ASCII")).toBe("plain");
  expect(decodeBytes(Buffer.from("Résumé"), "us-ascii")).toBeUndefined();
  expect(decodeBytes(Buffer.from([0xe9]), "ascii")).toBeUndefined();
  expect(decodeBytes(Buffer.from("Résumé"), "utf-8")).toBe("Résumé");
  expect(decodeBytes(Buffer.from("x"), "x-household-unknown")).toBeUndefined();
});
