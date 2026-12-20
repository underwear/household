import { expect, test } from "bun:test";
import type { PetPlane } from "../../src/app/pet-plane";
import type { PetRuntime } from "../../src/infra/runtime";
import type { PetInboxFiles } from "../../src/infra/pet-inbox";
import type { PetInstructions } from "../../src/infra/pet-instructions";
import type { PetSkills } from "../../src/infra/house-skills";

// Checked by the typecheck: each writer into a bot's home refuses a name built by hand (a plain string); only a
// HomeVolume, which a HomeAccess handle hands out, is taken. Were one to take a string again, its directive fails.
const writers = (plane: PetPlane, runtime: PetRuntime, inbox: PetInboxFiles, instructions: PetInstructions, skills: PetSkills, name: string) => [
  // @ts-expect-error a session is reset only in a home a handle hands out
  () => plane.resetSession(name, { sessionFile: "s" }),
  // @ts-expect-error the runtime's reset too
  () => runtime.resetSession?.(name, "s"),
  // @ts-expect-error an inbox file is saved only through a handle
  () => inbox.save(name, "2026-12-20", "a.txt", new Uint8Array()),
  // @ts-expect-error instructions are written only through a handle
  () => instructions.write(name, "AGENTS.md", [], "x", "r"),
  // @ts-expect-error skills too
  () => skills.at(name, "work/.agents/skills"),
];

test("bots' home writers take only a HomeVolume (the typecheck holds them to it)", () => {
  expect(typeof writers).toBe("function");
});
