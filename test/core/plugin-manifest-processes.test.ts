import { describe, expect, test } from "bun:test";
import { grantWords } from "../../src/core/plugin";
import { grantNamesOf, ManifestError, PROCESS_IDS_MAX, validateManifest, type ManifestContext } from "../../src/core/plugin-manifest";

/*
 * A manifest's programs (p5-design.md §3.8, n7, n8 c): `household.processes` with the grant `process`, at most four ids,
 * each script a `.py` file inside the plugin, a concurrency of 1 to 4 (2 unless it says). Until P5.9 the grant is the
 * registry's: a manifest alone (a local plugin's, or a bundled one's the registry gives it not) is refused.
 */

const VERSION = "0.25.0";
const registry: ManifestContext = { version: VERSION, reservedIds: new Set(), bundled: true, legacyGrants: ["process"] };

function manifest(household: Record<string, unknown> = {}) {
  return {
    name: "household-plugin-runner", version: "1.0.0", type: "module", private: true,
    engines: { household: ">=0.25.0 <0.26.0" },
    household: { id: "runner", label: "Runner", description: "Runs a script.", entry: { daemon: "./daemon.ts" }, grants: ["process"], processes: [{ id: "driver", run: "python3", script: "./driver.py" }], ...household },
  };
}
const refusal = (raw: unknown, own: ManifestContext = registry) => {
  try { validateManifest(raw, own); } catch (error) { expect(error).toBeInstanceOf(ManifestError); return (error as Error).message; }
  throw new Error("accepted");
};

describe("household.processes", () => {
  test("the grant is the registry's until P5.9: every local plugin (an --override included), or a bundled one without it, is refused with the words", () => {
    const words = "it asks for the grant process, which Household doesn't open to other plugins yet";
    expect(refusal(manifest(), { version: VERSION, reservedIds: new Set(), bundled: false })).toBe(words);
    expect(refusal(manifest(), { version: VERSION, reservedIds: new Set(), bundled: true })).toBe(words);
    expect(refusal(manifest(), { version: VERSION, reservedIds: new Set(), bundled: false, override: true, legacyGrants: ["owner-requests"] })).toBe(words);
    // A local --override of a bundled id the registry gives the grant: refused all the same until P5.9 (n8 c).
    expect(refusal(manifest(), { ...registry, bundled: false, override: true })).toBe(words);
    // The bundled id with the registry's grant: accepted.
    expect(validateManifest(manifest(), registry).processes).toEqual([{ id: "driver", run: "python3", script: "./driver.py", concurrency: 2 }]);
  });

  test("accepted: ids, scripts and concurrency as declared, 2 by default; shown to the owner as its programs", () => {
    const accepted = validateManifest(manifest({ processes: [{ id: "driver", run: "python3", script: "./driver.py", concurrency: 4 }, { id: "inbox", run: "python3", script: "./lib/inbox-mail.py" }] }), registry);
    expect(accepted.processes).toEqual([{ id: "driver", run: "python3", script: "./driver.py", concurrency: 4 }, { id: "inbox", run: "python3", script: "./lib/inbox-mail.py", concurrency: 2 }]);
    expect(grantWords("process", grantNamesOf(accepted))).toBe("runs these programs as you, with your files: python3 driver.py, python3 inbox-mail.py");
    expect(grantWords("process")).toBe("runs programs as you, with your files");
  });

  test(`at most ${PROCESS_IDS_MAX} programs: a fifth id is refused`, () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, run: "python3", script: `./p${i}.py` }));
    expect(refusal(manifest({ processes: five }))).toContain(`at most ${PROCESS_IDS_MAX} programs`);
    expect(validateManifest(manifest({ processes: five.slice(0, 4) }), registry).processes).toHaveLength(4);
  });

  test("refused: the grant without programs, programs without the grant, an id twice, a bad id, a script outside, not .py, in a skill's folder, another runner, a concurrency out of range", () => {
    expect(refusal(manifest({ processes: undefined }))).toBe("it asks for the grant process without declaring its programs (household.processes)");
    expect(refusal(manifest({ grants: ["bot-tools"] }))).toBe("it declares programs (household.processes) without the grant process");
    expect(refusal(manifest({ processes: [{ id: "a", run: "python3", script: "./a.py" }, { id: "a", run: "python3", script: "./b.py" }] }))).toBe("household.processes names the id a twice");
    expect(refusal(manifest({ processes: [{ id: "Driver", run: "python3", script: "./a.py" }] }))).toContain("must be lower case letters");
    for (const script of ["../x.py", "./../x.py", "/etc/x.py", "x.py", "./a/../x.py", "./a\\x.py"]) expect(refusal(manifest({ processes: [{ id: "a", run: "python3", script }] }))).toContain("household.processes: the script");
    expect(refusal(manifest({ processes: [{ id: "a", run: "python3", script: "./a.sh" }] }))).toContain("must be a .py file");
    expect(refusal(manifest({ grants: ["process", "guest-skills"], guest: { skills: ["./skills/household-runner"] }, processes: [{ id: "a", run: "python3", script: "./skills/household-runner/x.py" }] }))).toContain("in one of its skills' folders");
    expect(refusal(manifest({ processes: [{ id: "a", run: "bash", script: "./a.py" }] }))).toContain("household.processes.0.run");
    for (const concurrency of [0, 5, 1.5]) expect(refusal(manifest({ processes: [{ id: "a", run: "python3", script: "./a.py", concurrency }] }))).toContain("household.processes.0.concurrency");
  });
});
