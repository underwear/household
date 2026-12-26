import { describe, expect, test } from "bun:test";
import { grantWords } from "../../src/core/plugin";
import { grantNamesOf, ManifestError, validateManifest, type ManifestContext } from "../../src/core/plugin-manifest";

/*
 * A harness plugin's manifest (p6-design.md §2.1, §3.3, §3.4): the grant `harness` and `provides.harnesses`, checked as
 * untrusted input: its names, providers, exact wire hosts, the image a bundled plugin builds from its folder (a digest,
 * never a tag), its reserved prefixes; alone with what a harness may be; a bundled plugin's, or a local one's in place
 * of one (`--override`, on that one's image).
 */

const bundled: ManifestContext = { version: "0.24.0", reservedIds: new Set(), bundled: true };
const local: ManifestContext = { version: "0.24.0", reservedIds: new Set(), bundled: false };
const DIGEST = "a".repeat(64);
const harness = (fields: Record<string, unknown> = {}) => ({ name: "echo-harness", providers: ["echo"], wire: ["api.echo-fixture.net"], image: { context: "./image", shared: ["models.ts"] }, reservedEnv: ["ECHO_"], ...fields });
function manifest(household: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
  return {
    name: "household-plugin-echo", version: "1.0.0", type: "module", engines: { household: ">=0.24.0 <0.25.0" },
    household: { id: "echo", label: "Echo", description: "Bots run Echo.", entry: { daemon: "./daemon.ts" }, grants: ["harness"], provides: { harnesses: [harness()] }, ...household },
    ...top,
  };
}
const refusal = (raw: unknown, own: ManifestContext = bundled) => {
  try { validateManifest(raw, own); } catch (error) { expect(error).toBeInstanceOf(ManifestError); return (error as Error).message; }
  throw new Error("accepted");
};

describe("a harness plugin's manifest", () => {
  test("a bundled one passes: its harness canonical, shown to the owner by its names, its image and where its keys go", () => {
    const valid = validateManifest(manifest({ provides: { harnesses: [harness({ wire: ["API.Echo-Fixture.net", "api.echo-fixture.net:443", "files.echo-fixture.net:8443"] })] } }), bundled);
    expect(valid.provides.harnesses).toEqual([{ name: "echo-harness", providers: ["echo"], wire: ["api.echo-fixture.net", "files.echo-fixture.net:8443"], image: { context: "./image", shared: ["models.ts"] }, reservedEnv: ["ECHO_"], envNames: [], files: {} }]);
    expect(valid.unstable).toBe(true);
    expect(grantWords("harness", grantNamesOf(valid))).toBe("runs bots on echo-harness in VMs from image household-agent-echo-harness; their keys go to: api.echo-fixture.net, files.echo-fixture.net:8443");
    expect(grantWords("harness")).toBe("runs bots in VMs");
    // Hosts only the account's connectors reach are said apart, with the setting that turns them on.
    const connectors = validateManifest(manifest({ provides: { harnesses: [harness({ wire: ["api.echo-fixture.net", "connectors.echo-fixture.net"], accountConnectors: { setting: "connectors", hosts: ["connectors.echo-fixture.net"] } })] } }), bundled);
    expect(grantWords("harness", grantNamesOf(connectors))).toBe("runs bots on echo-harness in VMs from image household-agent-echo-harness; their keys go to: api.echo-fixture.net, and connectors.echo-fixture.net only for bots whose owner turns on the account's connectors (setting connectors), never a scout");
  });

  test.each([
    ["harnesses without the grant", manifest({ grants: [] }), "it provides harnesses without the grant harness"],
    ["the grant without harnesses", manifest({ provides: {} }), "it asks for the grant harness without naming its harnesses (provides.harnesses)"],
    ["with bot-tools", manifest({ grants: ["harness", "bot-tools"] }), "it asks for the grants harness and bot-tools together"],
    ["with connector", manifest({ grants: ["harness", "connector"], provides: { harnesses: [harness()], connectors: ["echo"] } }), "it asks for the grants harness and connector together"],
    ["with messenger", manifest({ grants: ["harness", "messenger"], provides: { harnesses: [harness()], channelKinds: ["echo"], platforms: ["echo"] } }), "it asks for the grants harness and messenger together"],
    ["with outbound", manifest({ grants: ["harness", "outbound"], outbound: { hosts: ["api.echo-fixture.net"] } }), "it asks for the grants harness and outbound together"],
    ["with listen", manifest({ grants: ["harness", "listen"] }), "it asks for the grants harness and listen together"],
    ["a name that is none", manifest({ provides: { harnesses: [harness({ name: "Echo" })] } }), "a harness's name is 3 to 41 lower-case letters"],
    ["two of a name", manifest({ provides: { harnesses: [harness(), harness()] } }), "it names the harness echo-harness twice"],
    ["more than four", manifest({ provides: { harnesses: ["a", "b", "c", "d", "e"].map((name) => harness({ name: `${name}-harness` })) } }), "at most 4 harnesses"],
    ["no provider", manifest({ provides: { harnesses: [harness({ providers: [] })] } }), "provides.harnesses.0.providers"],
    ["a provider twice", manifest({ provides: { harnesses: [harness({ providers: ["echo", "echo"] })] } }), "names a provider twice"],
    ["a wildcard host", manifest({ provides: { harnesses: [harness({ wire: ["*.echo-fixture.net"] })] } }), "provides.harnesses[0].wire: \"*.echo-fixture.net\" is a wildcard"],
    ["an address", manifest({ provides: { harnesses: [harness({ wire: ["203.0.113.7"] })] } }), "is an address: name the host instead"],
    ["a local name", manifest({ provides: { harnesses: [harness({ wire: ["localhost"] })] } }), "stays on this computer"],
    ["a URL", manifest({ provides: { harnesses: [harness({ wire: ["https://api.echo-fixture.net/v1"] })] } }), "must be a host"],
    ["more than 16 hosts", manifest({ provides: { harnesses: [harness({ wire: Array.from({ length: 17 }, (_, i) => `h${i}.echo-fixture.net`) })] } }), "at most 16 hosts"],
    ["an image by tag", manifest({ provides: { harnesses: [harness({ image: { ref: "ghcr.io/someone/echo:latest" } })] } }), "names a tag, which can be moved: name the image by its digest"],
    ["an image by a broken digest", manifest({ provides: { harnesses: [harness({ image: { ref: "ghcr.io/someone/echo@sha256:abc" } })] } }), "is not an image by its digest"],
    ["an image by digest, bundled", manifest({ provides: { harnesses: [harness({ image: { ref: `ghcr.io/someone/echo@sha256:${DIGEST}` } })] } }), "builds its image from its folder (image.context)"],
    ["no image, bundled", manifest({ provides: { harnesses: [harness({ image: undefined })] } }), "builds its image from its folder (image.context)"],
    ["a context outside", manifest({ provides: { harnesses: [harness({ image: { context: "./../other" } })] } }), "image.context must stay inside the plugin's folder"],
    ["a context not ./", manifest({ provides: { harnesses: [harness({ image: { context: "image" } })] } }), "image.context must start with ./"],
    ["a shared file outside", manifest({ provides: { harnesses: [harness({ image: { context: "./image", shared: ["../daemon.ts"] } })] } }), "image.shared: \"../daemon.ts\" must stay inside"],
    ["a shared file absolute", manifest({ provides: { harnesses: [harness({ image: { context: "./image", shared: ["/etc/passwd.ts"] } })] } }), "must stay inside"],
    ["a shared file not a module", manifest({ provides: { harnesses: [harness({ image: { context: "./image", shared: ["Dockerfile"] } })] } }), "must be a .ts, .js or .mjs file"],
    ["too many shared files", manifest({ provides: { harnesses: [harness({ image: { context: "./image", shared: Array.from({ length: 9 }, (_, i) => `m${i}.ts`) } })] } }), "at most 8 shared files"],
    ["a prefix of no variables", manifest({ provides: { harnesses: [harness({ reservedEnv: ["echo_"] })] } }), "is not a prefix of variable names"],
    ["a prefix without _", manifest({ provides: { harnesses: [harness({ reservedEnv: ["ECHO"] })] } }), "is not a prefix of variable names"],
    ["a prefix too short", manifest({ provides: { harnesses: [harness({ reservedEnv: ["E_"] })] } }), "at least 4 characters"],
    ["Household's prefix", manifest({ provides: { harnesses: [harness({ reservedEnv: ["HOUSEHOLD_"] })] } }), "HOUSEHOLD_ is Household's own"],
    ["a prefix of Household's", manifest({ provides: { harnesses: [harness({ reservedEnv: ["HOUSE_"] })] } }), undefined],
    ["account connectors on a host not its", manifest({ provides: { harnesses: [harness({ accountConnectors: { setting: "connectors", hosts: ["connectors.echo-fixture.net"] } })] } }), "provides.harnesses[0].accountConnectors.hosts names connectors.echo-fixture.net, which is not among its hosts (provides.harnesses[].wire)"],
    ["account connectors' setting no key", manifest({ provides: { harnesses: [harness({ accountConnectors: { setting: "Connectors!", hosts: [] } })] } }), "provides.harnesses[0].accountConnectors.setting is a setting's key"],
    ["account connectors on a wildcard", manifest({ provides: { harnesses: [harness({ wire: ["api.echo-fixture.net"], accountConnectors: { setting: "connectors", hosts: ["*.echo-fixture.net"] } })] } }), "accountConnectors.hosts: \"*.echo-fixture.net\" is a wildcard"],
    ["account connectors on its own host", manifest({ provides: { harnesses: [harness({ wire: ["api.echo-fixture.net", "connectors.echo-fixture.net"], accountConnectors: { setting: "connectors", hosts: ["Connectors.Echo-Fixture.net:443"] } })] } }), undefined],
  ])("refused: %s", (_what, raw, words) => {
    if (words === undefined) { expect(() => validateManifest(raw, bundled)).not.toThrow(); return; }
    expect(refusal(raw)).toContain(words);
  });

  test("a local plugin is no harness in this Household, unless it replaces a bundled one, on that one's image and made for one minor version", () => {
    expect(refusal(manifest(), local)).toBe("it provides a harness, and this Household runs harnesses only of its own plugins (or one added in place of one with --override)");
    const over = { ...local, override: true };
    expect(refusal(manifest(), over)).toContain("a plugin in place of Household's own runs on that one's image, and declares none");
    const noImage = manifest({ provides: { harnesses: [harness({ image: undefined })] } });
    const valid = validateManifest(noImage, over);
    expect(valid.provides.harnesses?.[0]).toEqual({ name: "echo-harness", providers: ["echo"], wire: ["api.echo-fixture.net"], reservedEnv: ["ECHO_"], envNames: [], files: {} });
    expect(grantWords("harness", grantNamesOf(valid))).toContain("from image household-agent-echo-harness (the one Household ships)");
    expect(refusal(manifest({ provides: { harnesses: [harness({ image: undefined })] } }, { engines: { household: ">=0.24.0 <0.26.0" } }), over)).toContain("a harness is not frozen yet");
    expect(refusal(manifest({ provides: { harnesses: [harness({ image: { ref: `ghcr.io/someone/echo@sha256:${DIGEST}` } })] } }), over)).toContain("other plugins' images wait for a later Household");
  });

  test("its envNames and files are kept canonical: what core reads of its harness with the plugin off (p6-design.md A.2.1)", () => {
    const files = { skills: ".echo/skills", workspaceSkills: ".echo/skills", instructions: "ECHO.md", instructionOverrides: ["CLAUDE.md"], formerInstructions: [".echo/ECHO.md"], session: ".echo-session" };
    const valid = validateManifest(manifest({ provides: { harnesses: [harness({ envNames: ["ECHO_MODE", "HOME", "ECHO_MODE"], files })] } }), bundled);
    expect(valid.provides.harnesses?.[0]).toMatchObject({ envNames: ["ECHO_MODE", "HOME"], files });
    // Shown before it is added (`house plugin add`, the admin's preview): what it sets in its bots and where it keeps its files.
    expect(grantWords("harness", grantNamesOf(valid))).toBe("runs bots on echo-harness in VMs from image household-agent-echo-harness; their keys go to: api.echo-fixture.net; it sets in them: ECHO_MODE, HOME; it keeps in them: user skills in ~/.echo/skills, project skills in ~/work/.echo/skills, instructions in ~/work/ECHO.md, a file that would hide its instructions in ~/work/CLAUDE.md, an old instructions link it retires in ~/.echo/ECHO.md, its session in ~/.echo-session");
  });

  test.each([
    ["files.skills: .", { files: { skills: "." } }, "provides.harnesses[0].files.skills is a relative path that stays inside"],
    ["files.skills: work/x", { files: { skills: "work/x" } }, "provides.harnesses[0].files.skills is under work, the working directory"],
    ["files.skills: work", { files: { skills: "work" } }, "provides.harnesses[0].files.skills is under work, the working directory"],
    ["files.workspaceSkills: .household/x", { files: { workspaceSkills: ".household/x" } }, "provides.harnesses[0].files.workspaceSkills is under .household, Household's own folder"],
    ["files.skills: .household/skills", { files: { skills: ".household/skills" } }, "provides.harnesses[0].files.skills is under .household"],
    ["files.instructions climbing out", { files: { instructions: "../ECHO.md" } }, "provides.harnesses[0].files.instructions is a relative path that stays inside"],
    ["files.session absolute", { files: { session: "/etc/passwd" } }, "provides.harnesses[0].files.session is a relative path that stays inside"],
    ["files.skills with a . part", { files: { skills: "a/./b" } }, "provides.harnesses[0].files.skills is a relative path that stays inside"],
    ["files.formerInstructions climbing out", { files: { formerInstructions: ["ok.md", "../x"] } }, "provides.harnesses[0].files.formerInstructions is a list of relative paths that stay inside"],
    ["files.instructionOverrides of 9", { files: { instructionOverrides: Array.from({ length: 9 }, (_, i) => `f${i}.md`) } }, "at most 8 paths"],
    ["files with an unknown field", { files: { home: "x" } }, "provides"],
    ["envNames of 65", { envNames: Array.from({ length: 65 }, (_, i) => `ECHO_V${i}`) }, "at most 64 variables"],
    ["envNames: a name that is none", { envNames: ["1BAD"] }, "provides.harnesses[0].envNames: \"1BAD\" is not a variable's name"],
    ["envNames: a proxy", { envNames: ["HTTPS_PROXY"] }, "provides.harnesses[0].envNames: HTTPS_PROXY is one Household sets itself"],
    ["envNames: core's skill links", { envNames: ["HOUSEHOLD_SKILLS_LINKS"] }, "provides.harnesses[0].envNames: HOUSEHOLD_SKILLS_LINKS is one Household sets itself"],
    ["envNames: the relay's token", { envNames: ["HOUSEHOLD_PET_TOKEN"] }, "is one Household sets itself"],
    ["envNames: a credential name", { envNames: ["ECHO_API_KEY"] }, "provides.harnesses[0].envNames: ECHO_API_KEY reads as a key, a token or where requests go"],
    ["envNames: a base URL", { envNames: ["ECHO_BASE_URL"] }, "reads as a key, a token or where requests go"],
  ])("%s is refused at validation", (_name, fields, words) => {
    expect(refusal(manifest({ provides: { harnesses: [harness(fields)] } }))).toContain(words);
  });
});
