import { expect, test } from "bun:test";
import { parse } from "yaml";

import { withBundledBots, withHttpKinds } from "../plugins/http-channel-kit";
import { workspaceProblemReasons, workspaceProblems } from "../../src/core/workspace-problems";
import { configSchemas, parseHousehold } from "../../src/infra/config-schema";
import { unavailableWords } from "../../src/app/channels";

const read = (text: string) => parseHousehold(parse(text), "test", withHttpKinds(), configSchemas([]));

const CONFIG = `houses:
  home:
    network: {allow: []}
    pets:
      cat:
    channels:
      - {kind: telegram-private, token: "11:secret-looking-part", chat: 5, pets: [cat]}
  work:
    network: {allow: []}
    pets:
      sibling:
    channels:
      - {kind: matrix-room, token: whatever, chat: room-1, pets: [sibling]}
      - {kind: telegram-group, token: "22:other-secret-part", chat: "-5", pets: [sibling]}
      - {kind: telegram-private, token: "11:secret-looking-part", chat: 7, pets: [sibling, ghost-bot]}
    secrets:
      alpha: {value: hunter2-value, hosts: [a.example.com], env: ALPHA_TOKEN}
      beta: {value: hunter3-value, hosts: [b.example.com], env: ALPHA_TOKEN}
`;

test("a workspace's problems: the config check's words for an edit, and by place only for its pause; a kind this build does not know is none", () => {
  const household = read(CONFIG);
  const problems = workspaceProblems(household.houses, withHttpKinds());
  expect(problems.map(({ house, reason }) => `${house}: ${reason}`)).toEqual([
    "work: channel 2's settings: chat: must be a Telegram supergroup id (-100…)",
    "work: channel 3 lists a bot this workspace doesn't have",
    "work: channel 3 has two bots or more and no default one",
    "work: channel 3 runs on another workspace's bot",
    "work: secrets 1 and 2 use the same environment variable",
  ]);
  expect(problems.map(({ issue }) => issue.message)).toEqual([
    "must be a Telegram supergroup id (-100…)",
    "houses.work.channels[2].pets: 'ghost-bot' is not a bot of workspace work",
    "houses.work.channels[2]: default is required when a channel has two bots or more (one of sibling, ghost-bot)",
    "houses.work.channels[2].token: the same bot as workspace home's, and a bot serves one workspace",
    "secrets 'alpha' and 'beta' use the same environment variable 'ALPHA_TOKEN' in workspace 'work'",
  ]);
  expect(problems[0]!.issue.path).toEqual(["houses", "work", "channels", 1, "chat"]);
  // What pauses the workspace names nothing of its config: no name, chat, token, variable or kind typed in it.
  const reasons = workspaceProblemReasons(household.houses, "work", withHttpKinds()).join("\n");
  for (const value of ["ghost", "sibling", "-5", "room-1", "matrix", "secret-looking", "other-secret", "ALPHA", "alpha", "hunter", "home"]) expect([value, reasons.includes(value)]).toEqual([value, false]);
  expect(workspaceProblemReasons(household.houses, "home", withHttpKinds())).toEqual([]);
});

test("a problem keeps its key when an earlier channel goes: an edit that removes one adds no problem", () => {
  const before = workspaceProblems(read(CONFIG).houses, withHttpKinds()).map(({ key }) => key);
  const after = workspaceProblems(read(CONFIG.replace("      - {kind: matrix-room, token: whatever, chat: room-1, pets: [sibling]}\n", "")).houses, withHttpKinds());
  // Its words follow its place (channels[1] now), its key does not.
  expect(after.map(({ issue }) => issue.message)[1]).toBe("houses.work.channels[1].pets: 'ghost-bot' is not a bot of workspace work");
  expect(after.filter(({ key }) => !before.includes(key))).toEqual([]);
});

test("a channel of a kind this build does not know is weighed against nothing: no shared bot, chat, mode or bots of its own pause anything", () => {
  const household = read(`houses:
  home:
    network: {allow: []}
    pets:
      cat:
    channels:
      - {kind: matrix-room, chat: a}
      - {kind: telegram-private, token: "11:aa", chat: 5, pets: [cat]}
  work:
    network: {allow: []}
    pets:
      sibling:
    channels:
      - {kind: matrix-room, chat: b}
      - {kind: other-room, token: "11:aa", chat: 5, pets: [ghost, sibling, sibling]}
      - {kind: telegram-dm, token: "33:cc", chat: 5, pets: [sibling]}
      - {kind: telegram-private, token: "33:cc", chat: "x", pets: [sibling]}
`);
  // The last one's fields are refused (its own problem); it shares no chat, mode or bot with anything either.
  expect(workspaceProblems(household.houses, withHttpKinds()).map(({ house, reason }) => `${house}: ${reason}`)).toEqual(["work: channel 4's settings: chat: must be a Telegram chat id (a private chat's: your user id, digits)"]);
});

test("what is wrong with a channel's settings is said field by field (no value), in the pause and on the channel; a scout's, capability's and volume's by place", () => {
  const household = read(`houses:
  work:
    network: {allow: []}
    features: {httpChannels: true}
    pets:
      sibling:
    channels:
      - {kind: http-endpoint, token: "a-token-of-twenty-chars", chat: hp, port: 99999, replyText: ok, pets: [sibling], secret-pasted-here: 1}
    secrets:
      token: {value: v, hosts: [a.example.com], env: TOKEN, onlyForCapabilities: [heroku]}
    capabilities:
      - {name: heroku, keys: [{secret: token, via: gateway}, {secret: nothing, via: gateway}]}
    scouts:
      - {name: s1, description: d, capabilities: [heroku, absent]}
`);
  expect(workspaceProblemReasons(household.houses, "work", withHttpKinds())).toEqual([
    "channel 1's settings: port: a port is 1 to 65535",
    "channel 1's settings: a field its kind doesn't have",
    "capability 1's key 2 is no secret of this workspace",
    "scout blueprint 1's capability 2 is none this workspace has",
  ]);
  expect(unavailableWords(household.houses[0]!.channels[0]!)).toBe("its settings are not ones its kind takes (port: a port is 1 to 65535; a field its kind doesn't have); its workspace is paused until they are fixed");
  expect(workspaceProblemReasons(household.houses, "work", withHttpKinds()).join(" ")).not.toContain("secret-pasted-here");
});

test("an inbox's bot is weighed only against channels this build reads: an unreadable one on its token pauses nothing", () => {
  const household = read(`houses:
  home:
    network: {allow: []}
    channels:
      - {kind: telegram-private, token: "11:aaaaaaaaaaaaaaaaaaaaaaaa", chat: x}
  work:
    network: {allow: []}
    features: {inboxes: true}
    pets:
      sibling:
    channels:
      - {kind: telegram-private, token: "22:bb", chat: 2, pets: [sibling]}
    inboxes:
      - {name: feed, title: Feed, enabled: true, intervalSeconds: 3600, channel: "2", pets: [sibling], quiet: [], delivery: announce, initial: new, source: {kind: telegram-bot, token: "11:zzzzzzzzzzzzzzzzzzzzzzzz"}}
`);
  expect(workspaceProblemReasons(household.houses, "work", withHttpKinds(), withBundledBots())).toEqual([]);
});
