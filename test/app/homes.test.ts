import { expect, test } from "bun:test";
import { HomeLocks } from "../../src/app/home-locks";
import { HomeAccess } from "../../src/app/homes";

test("a former worker's home bound to its recorded owner as the spawn was asked: written only while that is still its owner", async () => {
  let owner: string | undefined = "former-worker";
  const access = new HomeAccess(new HomeLocks(), () => undefined, async () => {}, () => owner);
  const written: string[] = [];
  await access.ownedBy("work", "sw-old", "former-worker").run(async (volume) => { written.push(volume); });
  owner = "another"; // the home taken by another since (archived, a new owner recorded)
  await expect(access.ownedBy("work", "sw-old", "former-worker").run(async (volume) => { written.push(volume); })).rejects.toThrow("no longer the one it was");
  await expect(access.ownedBy("work", "sw-old", undefined).run(async (volume) => { written.push(volume); })).rejects.toThrow("no longer the one it was");
  expect(written).toEqual(["household.work.sw-old.home"]);
});
