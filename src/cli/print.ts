import { escapeControls, printableText } from "../infra/event-log";

/*
 * What the CLI prints of text it did not write itself: a bot's files, scripts, memory, tasks and messages, its VM's
 * logs and screen, a scout's report, a third party's names and errors. Any of it can carry terminal escapes (OSC 52
 * writes the owner's clipboard, cursor moves and conceal hide or forge lines), so every control but the line break
 * and the tab shows as its code (`printableText`). The CLI's own lines go through here too: they carry none. Where
 * the CLI paints its own lines (`house onboard`'s colours), each value from outside goes in through `inline`.
 */

/** Prints `text` (one line or several) and a line break, made safe for a terminal. */
export const say = (text = ""): void => console.log(printableText(text));

/** A value from outside within a line the CLI writes (a name, a title, an error): every control, line breaks too, as its code. */
export const inline = (text: string): string => escapeControls(text);

/** Writes `text` as it is otherwise (no line break added), made safe for a terminal: a file, a log read in pieces. */
export const write = (text: string): void => {
  process.stdout.write(printableText(text));
};

/**
 * `data` as JSON (pretty), still valid JSON and safe for a terminal: `JSON.stringify` escapes C0 controls itself, and
 * here DEL, the C1 controls (`\u009b` is a CSI of its own), the line and paragraph separators and format characters
 * become `\u` escapes too.
 */
export const jsonText = (data: unknown): string =>
  JSON.stringify(data, null, 2).replace(/[\u007f-\u009f\u2028\u2029\p{Cf}]/gu, (c) =>
    Array.from({ length: c.length }, (_, at) => `\\u${c.charCodeAt(at).toString(16).padStart(4, "0")}`).join(""));

/** Prints `data` as JSON (`jsonText`). */
export const sayJson = (data: unknown): void => console.log(jsonText(data));

/** Prints `text` to stderr (`console.warn`), made safe for a terminal as `say` does. */
export const warn = (text: string): void => console.warn(printableText(text));
