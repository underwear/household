import { expect, test } from "bun:test";
import { joinContext } from "../../src/core/context";

test("context blocks as a list: texts one after another, revisions in one; an absent block is '-' (as core memory and scouts were joined before)", () => {
  const list = "<household-scouts>\n</household-scouts>\n";
  const hash = String(Bun.hash(list));
  // What the daemon joined by hand before the list: `${notes?.revision ?? "-"}:${Bun.hash(list)}` and the texts.
  expect(joinContext([{ revision: 4, text: "<household-memory>\n</household-memory>\n" }, { revision: hash, text: list }])).toEqual({ revision: `4:${hash}`, text: `<household-memory>\n</household-memory>\n${list}` });
  expect(joinContext([undefined, { revision: hash, text: "" }])).toEqual({ revision: `-:${hash}`, text: "" });
  expect(joinContext([undefined, { revision: "notes@3.7", text: "n" }, { revision: hash, text: list }])).toEqual({ revision: `-:notes@3.7:${hash}`, text: `n${list}` });
});
