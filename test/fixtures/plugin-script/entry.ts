// Compiled by test/scripts/release-build.test.ts as the release compiles house: a bundled plugin's program script named in
// the registry by a literal text import thunk (`BundledPlugin.scripts`, src/app/plugins.ts; p5-design.md §3.8, D-69) is
// in the binary, never transpiled, and reads back byte for byte when the thunk runs.
import type { BundledPlugin } from "../../../src/app/plugins";

const plugin: Pick<BundledPlugin, "scripts"> = { scripts: { driver: () => import("./driver.py", { with: { type: "text" } }) } };
const loaded = (await plugin.scripts!.driver!()) as { default: string };
process.stdout.write(loaded.default);
