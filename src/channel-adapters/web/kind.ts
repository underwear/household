import type { ChannelKindSpec, PlatformSpec } from "../../core/channels";

/** The web chat's one channel in a workspace: its chat, and so its key is `web:admin`. */
export const WEB_CHAT = "admin";

/** The web chat's owner: whoever the daemon let in (the signed-in admin, the CLI over the control socket). */
export const WEB_OWNER = "admin";

/**
 * The web chat's people: the one owner Household itself lets in, an owner of every workspace without any config
 * (`implicitOwner`). No config lists an owner here: none is valid.
 */
export const web: PlatformSpec = {
  platform: "web",
  label: "Web chat",
  // A speech bubble (Lucide's, ISC): a conversation, no vendor's mark.
  icon: {
    viewBox: "0 0 24 24",
    d: "M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H8.5L4 21.5V18a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm0 2v11h2v1.4L7.7 16H20V5H4z",
  },
  ownerId: { label: "Signed-in admin", hint: "Built in: whoever signs in to the web admin, or uses the `house` command on this computer." },
  valid: () => false,
  implicitOwner: WEB_OWNER,
};

/**
 * `web`: Household's own chat with every agent of a workspace, in the web admin and the `house` CLI, with no messenger
 * set up. Built in: each workspace has one, which no config lists. Every agent has its own place in it.
 */
export const webChat: ChannelKindSpec = {
  kind: "web",
  platform: "web",
  audience: "private",
  builtin: true,
  label: "Web chat",
  description: "Talk to any bot from the web admin or the `house` command line, no messenger needed.",
  replyFormat: {
    name: "markdown",
    instructions: "Reply in GitHub-flavoured Markdown: **bold**, _italic_, `code`, fenced code blocks, lists, tables, > quotes and https:// links. Raw HTML is left out, and an image shows as its description only.",
  },
  chat: { key: "chat", label: "Chat" },
  fields: [],
};
