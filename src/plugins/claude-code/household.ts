/*
 * What Claude Code's driver knows of Household's own names and limits, copied: a plugin imports no value of Household's
 * (AGENTS.md, Layers). A test holds each copy equal to core's (test/app/claude-code-plugin.test.ts). A copy that drifted
 * would only lose dialogs or tool names: core checks whatever a driver gives against its own limits (`dialogOf`,
 * `screenDialogOf`), so nothing widens.
 */

/** The name of Household's MCP server in a bot's harness (core/instructions.ts `MCP_SERVER`). */
export const MCP_SERVER = "household";

/** The most a dialog put to a person may hold (core/dialog.ts `DIALOG_LIMITS`). */
export const DIALOG_LIMITS = { questions: 4, options: 6, text: 1000, label: 64, description: 300, plan: 16_384 };
