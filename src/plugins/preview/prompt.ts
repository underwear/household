/**
 * What every bot and sideworker whose workspace has HTTP previews on is told of them, in their instructions (a section of
 * its own, after Household's standing instructions): Household's registry has it follow the workspace's `preview` switch.
 */
export const PREVIEW_PROMPT = {
  title: "HTTP previews",
  for: "bot-and-helpers",
  text: "- To show your human an HTTP app running in your VM, use `preview_open`: your human approves it and gets a temporary URL. How: skill household-preview.",
} as const;
