#!/usr/bin/env bun
/**
 * Open the owner's DM with a Slack app and optionally attach it to a workspace, through the running Household (its Slack
 * plugin asks Slack). Credentials never enter argv or output.
 */
import { parseArgs } from "node:util";
import { stat } from "node:fs/promises";
import { api } from "../src/cli/commands";
import { ConfigStore } from "../src/infra/config-store";
import { resolvePaths } from "../src/infra/paths";

const KIND = "slack-private";

try {
  const { values } = parseArgs({ options: { credentials: { type: "string" }, user: { type: "string" }, workspace: { type: "string" }, bots: { type: "string" }, house: { type: "string" }, pets: { type: "string" }, apply: { type: "boolean" } } });
  const workspace = values.workspace ?? values.house;
  const botNames = values.bots ?? values.pets;
  if (!values.user || !/^[UW][A-Z0-9]+$/.test(values.user)) throw new Error("Usage: bun scripts/slack-setup.ts --credentials /private/slack.json --user U… [--workspace work --bots sibling --apply]");
  let credentials: { botToken?: string; appToken?: string };
  if (values.credentials) {
    const mode = (await stat(values.credentials)).mode & 0o777;
    if (mode & 0o077) throw new Error("Credentials file must be private (chmod 600).");
    credentials = await Bun.file(values.credentials).json();
  } else credentials = { botToken: process.env.SLACK_BOT_TOKEN, appToken: process.env.SLACK_APP_TOKEN };
  const { botToken, appToken } = credentials;
  if (!botToken || !appToken) throw new Error("Provide botToken (xoxb) and appToken (xapp) in the private JSON file or SLACK_BOT_TOKEN / SLACK_APP_TOKEN environment variables.");
  const paths = resolvePaths();
  const me = await api<{ channelKinds?: { kind: string }[] }>(paths, "GET", "/api/me");
  if (!me.channelKinds?.some((kind) => kind.kind === KIND)) throw new Error("The running Household has no Slack messenger: turn its Slack plugin on (`house plugin enable slack`).");
  // The tokens checked and the DM found by the Slack plugin's setup, in the daemon (for a workspace there is, or a new name).
  const fields = { token: botToken, appToken };
  const found = await api<{ chat: string; owner: string; url: string }>(paths, "POST", "/api/plugins/slack/setup/resolve-chat", { house: workspace ?? "slack-setup", kind: KIND, fields, member: values.user });
  if (values.apply) {
    if (!workspace || !botNames) throw new Error("--apply requires --workspace and --bots");
    const household = await new ConfigStore(paths.configFile).load();
    const house = household.houses.find((each) => each.name === workspace);
    if (!house) throw new Error("Workspace not found");
    const pets = botNames.split(",").map((value) => value.trim()).filter(Boolean);
    if (!pets.length || pets.some((pet) => !house.pets.some((existing) => existing.name === pet))) throw new Error("Choose existing bots of that workspace");
    const at = `/api/houses/${encodeURIComponent(house.name)}`;
    if (house.channels.some((channel) => channel.kind === KIND && channel.chat === found.chat)) {
      await api(paths, "PATCH", `${at}/channels/${encodeURIComponent(found.chat)}`, { ...fields, pets, default: pets.length > 1 ? pets[0] : null });
      if (!house.people.owners.some((person) => person.platform === "slack" && person.id === found.owner)) await api(paths, "POST", `${at}/owners`, { platform: "slack", id: found.owner });
    } else {
      // The member's DM found again as it is saved; the member becomes an owner with it.
      await api(paths, "POST", `${at}/channels`, { kind: KIND, chat: found.chat, ...fields, pets, ...(pets.length > 1 ? { default: pets[0] } : {}), name: "Slack", slackMember: values.user });
    }
    console.log("Saved; Household applies it.");
  }
  console.log(`Slack owner: ${found.owner}\nSlack chat: ${found.chat}\nOpen: ${found.url}`);
} catch (error) {
  // Neither credential contents nor request objects are logged.
  console.error(error instanceof SyntaxError ? "Invalid credentials JSON" : (error as Error).message);
  process.exitCode = 1;
}
