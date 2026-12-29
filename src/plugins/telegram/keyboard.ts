import type { Choices, LinkButton } from "../../plugin-api/index.ts";

export interface InlineKeyboard {
  inline_keyboard: ({ text: string; callback_data: string } | { text: string; url: string })[][];
}

// A button's callback_data is its choice's index (across the rows), and the choices' tag after a dot when they carry one
// (`Choices.tag`, at most 32 URL-safe characters): at most 36 bytes of the 64 Telegram allows. The label is read back
// from the pressed message's own keyboard.

/** A tag as Household gives one (`Choices.tag`): what this keyboard carries; anything else is left out. */
const TAG = /^[A-Za-z0-9_-]{16,32}$/;

export function keyboard(choices: Choices): InlineKeyboard {
  let index = 0;
  const tag = typeof choices.tag === "string" && TAG.test(choices.tag) ? `.${choices.tag}` : "";
  return { inline_keyboard: choices.map((row) => row.map((label) => ({ text: label, callback_data: `${index++}${tag}` }))) };
}

/** One URL button: it opens the address, no press comes back. */
export function linkKeyboard({ label, url }: LinkButton): InlineKeyboard {
  return { inline_keyboard: [[{ text: label, url }]] };
}

/**
 * The index a button's data names (as Household writes it: no leading zero), and its tag when it has one; undefined for
 * anything else (data Household never made, or not text at all).
 */
export function pressedChoice(data: unknown): { index: number; tag?: string } | undefined {
  if (typeof data !== "string") return undefined;
  const match = /^(0|[1-9]\d{0,2})(?:\.([A-Za-z0-9_-]{16,32}))?$/.exec(data);
  if (!match) return undefined;
  return { index: Number(match[1]), ...(match[2] === undefined ? {} : { tag: match[2] }) };
}

/** The index a button's data names; undefined for data Household never made. */
export function pressedIndex(data: unknown): number | undefined {
  return pressedChoice(data)?.index;
}
