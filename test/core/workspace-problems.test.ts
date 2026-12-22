import { expect, test } from "bun:test";
import { parse } from "yaml";
import { knownChannelKinds } from "../../src/app/kinds";
import { workspaceProblemReasons, workspaceProblems } from "../../src/core/workspace-problems";
import { parseHousehold } from "../../src/infra/config-schema";

const read = (text: string) => parseHousehold(parse(text), "test", knownChannelKinds());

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
  const problems = workspaceProblems(household.houses);
  expect(problems.map(({ house, reason }) => `${house}: ${reason}`)).toEqual([
    "work: channel 2 has a setting its kind doesn't take",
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
  const reasons = workspaceProblemReasons(household.houses, "work").join("\n");
  for (const value of ["ghost", "sibling", "-5", "room-1", "matrix", "secret-looking", "other-secret", "ALPHA", "alpha", "hunter", "home"]) expect([value, reasons.includes(value)]).toEqual([value, false]);
  expect(workspaceProblemReasons(household.houses, "home")).toEqual([]);
});

test("a problem keeps its key when an earlier channel goes: an edit that removes one adds no problem", () => {
  const before = workspaceProblems(read(CONFIG).houses).map(({ key }) => key);
  const after = workspaceProblems(read(CONFIG.replace("      - {kind: matrix-room, token: whatever, chat: room-1, pets: [sibling]}\n", "")).houses);
  // Its words follow its place (channels[1] now), its key does not.
  expect(after.map(({ issue }) => issue.message)[1]).toBe("houses.work.channels[1].pets: 'ghost-bot' is not a bot of workspace work");
  expect(after.filter(({ key }) => !before.includes(key))).toEqual([]);
});
