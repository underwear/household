import { expect, test } from "bun:test";
import { Onboarding } from "../../src/app/onboarding";

test("a wait for a bot ends when its channel is added another way", async () => {
  const aborted: string[] = [];
  const onboarding = new Onboarding({
    watch: (token, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => { aborted.push(token); resolve("timeout"); })),
    checkGroup: async (_token, chat) => ({ id: chat, title: "Home", problems: [] }),
  });
  const id = onboarding.listen("4242:token", "home", "telegram-dm", "@bot");
  onboarding.release("4343:other");
  expect(onboarding.status(id).status).toBe("waiting");
  onboarding.release("4242:token");
  expect(aborted).toEqual(["4242:token"]);
  expect(() => onboarding.status(id)).toThrow("no such wait");
  onboarding.stopAll();
});

test("a group's watch: what is found comes along while it waits; Check again asks the group anew, and it is ready once it has all", async () => {
  let fixed = false;
  let found!: (group: { id: string; title: string; problems: string[] }) => void;
  let owner!: (contact: { id: string; name: string }) => void;
  const onboarding = new Onboarding({
    watch: (_token, { onContact, onGroup, signal }) => { owner = onContact; found = onGroup; return new Promise((resolve) => signal.addEventListener("abort", () => resolve("timeout"))); },
    checkGroup: async (_token, chat) => ({ id: chat, title: "Home", problems: fixed ? [] : ["turn on Topics in the group's settings"] }),
    // A group's kind is watched for its group too (the daemon's rule: its audience).
    needsGroup: (kind) => kind === "telegram-group",
  });
  const id = onboarding.listen("4242:token", "home", "telegram-group", "@bot");
  expect(onboarding.status(id)).toMatchObject({ status: "waiting", needsGroup: true });
  owner({ id: "777", name: "Igor" });
  found({ id: "-1005", title: "Home", problems: ["turn on Topics in the group's settings"] });
  expect(onboarding.status(id)).toMatchObject({ status: "waiting", contact: { id: "777" }, group: { problems: ["turn on Topics in the group's settings"] } });
  await onboarding.recheck(id);
  expect(onboarding.status(id).status).toBe("waiting");
  fixed = true;
  await onboarding.recheck(id);
  expect(onboarding.status(id)).toMatchObject({ status: "ready", group: { id: "-1005", problems: [] } });
  expect(onboarding.bot(id).group).toEqual({ id: "-1005", title: "Home", problems: [] });
  onboarding.stopAll();
});
