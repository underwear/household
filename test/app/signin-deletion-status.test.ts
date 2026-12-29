import { expect, test } from "bun:test";
import { renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { credentialRoot } from "../../src/app/credential-sources";
import type { StatusReport } from "../../src/app/daemon";
import { signinDeletionFindings } from "../../src/app/doctor";
import { CLAUDE as claudeSignin, seedLegacyPair } from "../plugins/claude-signin-kit";
import { dataLines } from "../../src/cli/status";
import { callControl } from "../../src/infra/control-socket";
import { tempDir } from "../helpers";
import { householdFixture } from "./household-fixture";

/*
 * A removed key's sign-in whose deletion is not over (its store a link Household won't delete through, say) is said
 * where the owner looks: the removal's answer (`house key rm`, the Keys page), `house status` and `house doctor`, one
 * line each with its key, source and why, from the same field; once it is deleted, nowhere.
 */

test("a removed key's sign-in still being deleted: in the removal's answer, house status and house doctor, with why; gone once deleted", async () => {
  const f = await householdFixture();
  const root = credentialRoot(f.paths.configFile, claudeSignin);
  seedLegacyPair(dirname(f.paths.configFile), "sub", { accessToken: "sk-ant-oat01-held-0123456789", refreshToken: "sk-ant-ort01-held-0123456789", expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" });
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  // Its store moved elsewhere and linked to: not Household's to delete through.
  const real = join(tempDir(), "elsewhere");
  renameSync(root, real);
  symlinkSync(real, root);
  const daemon = await f.start();
  try {
    const answer = await f.api("DELETE", "/api/keys/sub");
    const listed = (answer!.body as { signinDeletions?: { key: string; source: string; why: string }[] }).signinDeletions ?? [];
    expect(listed.map(({ key, source }) => `${key} ${source}`)).toEqual([`sub ${claudeSignin.id}`]);
    expect(listed[0]!.why).toStartWith("could not be deleted (");
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.signinDeletions).toEqual(listed);
    const line = `key sub: its sign-in (${claudeSignin.id}) is still being deleted: ${listed[0]!.why}`;
    expect(dataLines(status)).toContain(line);
    expect(signinDeletionFindings(status)).toEqual([{ ok: true, warning: true, text: line }]);
    // Its store no longer a link: deleted at the next try, said nowhere any more.
    rmSync(root);
    let left: StatusReport["signinDeletions"] = listed;
    const look = async () => { left = (await callControl<StatusReport>(f.paths.socket, "/status"))!.signinDeletions; };
    for (const deadline = Date.now() + 10_000; left !== undefined && Date.now() < deadline; await Bun.sleep(100)) await look();
    expect(left).toBeUndefined();
    expect((await f.api("GET", "/api/keys"))!.status).toBe(200);
  } finally {
    await daemon.stop().catch(() => {});
  }
}, 30_000);
