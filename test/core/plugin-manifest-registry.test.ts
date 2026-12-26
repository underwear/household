import { describe, expect, test } from "bun:test";
import { grantWords, REGISTRY_GRANTS } from "../../src/core/plugin";
import { grantNamesOf, ManifestError, validateManifest, type ManifestContext } from "../../src/core/plugin-manifest";

/*
 * Registry grants and the feature-name id exception in a manifest (p5-design.md §3.0, §3.2, D17, n5): `bot-turns`,
 * `inbox-delivery` and `owner-requests` act in a bot's or an inbox's name, so only Household's registry gives them
 * (`ManifestContext.legacyGrants`, which the host passes only for a bundled id or a local `--override` of one); a
 * feature's name is the id only of the plugin the registry gives that feature to.
 */

const context: ManifestContext = { version: "0.24.0", reservedIds: new Set(), bundled: false };

function manifest(household: Record<string, unknown> = {}) {
  return {
    name: "household-plugin-tasks", version: "1.0.0", type: "module", private: true,
    engines: { household: ">=0.24.0 <0.25.0" },
    household: { id: "tasks", label: "Tasks", description: "Schedules turns.", entry: { daemon: "./daemon.ts" }, grants: ["bot-tools"], ...household },
  };
}
const refusal = (raw: unknown, own: ManifestContext = context) => {
  try { validateManifest(raw, own); } catch (error) { expect(error).toBeInstanceOf(ManifestError); return (error as Error).message; }
  throw new Error("accepted");
};

describe("registry grants (D17)", () => {
  test.each(REGISTRY_GRANTS.map((grant) => [grant]))("%s asked for by a manifest alone: refused, in words", (grant) => {
    const asked = manifest({ grants: ["bot-tools", grant], ...(grant === "owner-requests" ? { ownerRequests: ["preview"] } : {}) });
    expect(refusal(asked)).toBe(`it asks for the grant ${grant}, which Household doesn't open to other plugins yet`);
    // A bundled plugin is refused it all the same without the registry's grant: a manifest never gives one.
    expect(refusal(asked, { ...context, bundled: true })).toBe(`it asks for the grant ${grant}, which Household doesn't open to other plugins yet`);
    // Another registry grant of its id gives it nothing of this one.
    const other = REGISTRY_GRANTS.filter((each) => each !== grant);
    expect(refusal(asked, { ...context, legacyGrants: other, legacyOrigins: ["inbox"], legacyOwnerRequests: ["preview"] })).toBe(`it asks for the grant ${grant}, which Household doesn't open to other plugins yet`);
  });

  test("with the registry's grant: bot-turns needs an origin, inbox-delivery the origin inbox", () => {
    const turns = manifest({ grants: ["bot-tools", "bot-turns"] });
    expect(refusal(turns, { ...context, legacyGrants: ["bot-turns"] })).toBe("it asks for the grant bot-turns, and Household's registry gives it no origin of messages");
    expect(validateManifest(turns, { ...context, legacyGrants: ["bot-turns"], legacyOrigins: ["cron"] }).grants).toEqual(["bot-tools", "bot-turns"]);
    const delivery = manifest({ grants: ["bot-tools", "inbox-delivery"] });
    expect(refusal(delivery, { ...context, legacyGrants: ["inbox-delivery"], legacyOrigins: ["cron"] })).toBe("it asks for the grant inbox-delivery, and Household's registry gives it no origin inbox");
    expect(validateManifest(delivery, { ...context, legacyGrants: ["inbox-delivery"], legacyOrigins: ["inbox"] }).grants).toContain("inbox-delivery");
  });

  test("owner requests: kinds named only with the grant, the grant only with kinds, the kinds a subset of the registry's for the id (n5)", () => {
    const registry: ManifestContext = { ...context, legacyGrants: ["owner-requests"], legacyOwnerRequests: ["preview"] };
    expect(refusal(manifest({ ownerRequests: ["preview"] }), registry)).toBe("it names owner requests (household.ownerRequests) without the grant owner-requests");
    expect(refusal(manifest({ grants: ["owner-requests"] }), registry)).toBe("it asks for the grant owner-requests without naming their kinds (household.ownerRequests)");
    expect(refusal(manifest({ grants: ["owner-requests"], ownerRequests: ["folder"] }), registry)).toBe("household.ownerRequests: folder is not a kind Household's registry gives this plugin");
    expect(refusal(manifest({ grants: ["owner-requests"], ownerRequests: ["preview", "folder"] }), registry)).toBe("household.ownerRequests: folder is not a kind Household's registry gives this plugin");
    expect(refusal(manifest({ grants: ["owner-requests"], ownerRequests: ["mount"] }), registry)).toContain("household.ownerRequests.0");
    const accepted = validateManifest(manifest({ grants: ["owner-requests"], ownerRequests: ["preview", "preview"] }), registry);
    expect(accepted.ownerRequests).toEqual(["preview"]);
    expect(grantWords("owner-requests", grantNamesOf(accepted))).toBe("asks your approval to show you a web app from a bot's VM by a link");
  });

  test("each registry grant in the owner's words", () => {
    expect(grantWords("bot-turns")).toBe("starts turns of bots on a schedule");
    expect(grantWords("inbox-delivery")).toBe("reads your inboxes, brings their events to the bots you subscribe, and keeps their history");
    expect(grantWords("owner-requests", { ownerRequests: ["preview", "folder"] })).toBe("asks your approval to show you a web app from a bot's VM by a link, or share a folder of this computer with a bot");
  });
});

describe("a feature's name as a plugin's id (§3.2)", () => {
  const features: ManifestContext = { ...context, featureNames: new Set(["preview", "inboxes", "scouts"]) };
  const previewed = (household: Record<string, unknown> = {}) => manifest({ id: "preview", ...household });

  test("refused, but for the id the registry gives that feature to", () => {
    expect(refusal(previewed(), features)).toBe("the id preview is reserved for Household");
    expect(refusal(previewed(), { ...features, legacyFeatures: ["inboxes"] })).toBe("the id preview is reserved for Household");
    expect(validateManifest(previewed(), { ...features, legacyFeatures: ["preview"] }).id).toBe("preview");
  });

  test("a core tool's prefix still reserves it; and it has no switch of its own beside the one it keeps", () => {
    expect(refusal(previewed(), { ...features, legacyFeatures: ["preview"], reservedIds: new Set(["preview"]) })).toBe("the id preview is reserved for Household");
    expect(refusal(previewed({ provides: { switch: { label: "Previews", description: "Shows web apps.", default: false } } }), { ...features, legacyFeatures: ["preview"] }))
      .toBe("its switch is preview, the one Household's registry gives it: it has no switch of its own (provides.switch)");
  });
});

test("an id whose tools the registry gates by a kept switch has no switch of its own (§3.2)", () => {
  const own = manifest({ provides: { switch: { label: "Tasks", description: "Schedules turns.", default: true } } });
  expect(refusal(own, { ...context, legacyToolSwitch: "inboxes" })).toBe("its tools are turned on and off by the switch inboxes, which Household's registry keeps for it: it can't have a switch of its own (provides.switch)");
  expect(validateManifest(manifest(), { ...context, legacyToolSwitch: "inboxes" }).id).toBe("tasks");
  expect(validateManifest(own, context).provides.switch).toBeDefined();
});
