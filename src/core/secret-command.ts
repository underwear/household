/** How a message's text stands to the `/secret` command (`secretCommandShape`). */
export type SecretCommandShape = "command" | "malformed" | "path" | "none";

/**
 * How a message's text stands to the `/secret` command, the one rule the daemon (`app/secret-requests.ts`) and the web
 * chat's composer share:
 * - `command`: the command, perhaps addressed to a bot (`/secret@bot …`), then a space or the end;
 * - `path`: text that starts like it but is a path: a `/` further on in its first word (`/secrets/config.ts`, `/secret/x`).
 *   Only text written with `/` can be one: a command in a channel's own spelling (`spelled`) never is;
 * - `malformed`: it looks like the command and is neither (`/secretqa …`, `/Secret:…`): held back all the same;
 * - `none`: anything else.
 */
export function secretCommandShape(text: string, spelled = false): SecretCommandShape {
  if (!/^\s*\/secret/i.test(text)) return "none";
  if (/^\s*\/secret(?:@\w+)?(?:\s|$)/i.test(text)) return "command";
  if (!spelled && /^\s*\/secret\S*\//i.test(text)) return "path";
  return "malformed";
}
