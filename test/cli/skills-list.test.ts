import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { runMore } from "../../src/cli/commands";
import { serveControl } from "../../src/infra/control-socket";
import type { Paths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

/*
 * `house skills <workspace>` (p5-design.md §6.2): the workspace's shared skills file by file, then the built-in ones
 * (`/api/builtin-skills`, as the admin lists them), each a plugin gives marked with that plugin.
 */

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  process.exitCode = 0;
});

async function daemon(answers: Record<string, unknown>) {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock"), eventLog: join(dir, "events.jsonl") } as Paths;
  const control = await serveControl(paths.socket, { "/api": async (body) => ({ status: 200, body: answers[(body as ApiCall).path] }) });
  stops.push(control.stop);
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((text: unknown) => void printed.push(String(text ?? "")));
  stops.push(async () => spy.mockRestore());
  return { paths, printed };
}

const builtin = [{ name: "household-memory", description: "x", content: "x", plugin: { id: "memory", label: "Memory" } }, { name: "household-network", description: "x", content: "x" }];

test("the shared skills, then the built-in ones, a plugin's marked", async () => {
  const { paths, printed } = await daemon({ "/api/houses/work/skills": [{ path: "review", kind: "directory", size: 0 }, { path: "review/SKILL.md", kind: "file", size: 12 }], "/api/builtin-skills": builtin });
  expect(await runMore(paths, "skills", ["work"], {})).toBe(true);
  expect(printed).toEqual(["review/", "review/SKILL.md  12 B", "household-memory/  built in (plugin Memory)", "household-network/  built in"]);
});

test("none of its own: said so, the built-in ones still listed", async () => {
  const { paths, printed } = await daemon({ "/api/houses/work/skills": [], "/api/builtin-skills": builtin });
  await runMore(paths, "skills", ["work"], {});
  expect(printed).toEqual(["no shared skills of its own", "household-memory/  built in (plugin Memory)", "household-network/  built in"]);
});
