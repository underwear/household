// An export or an import that a test kills midway (backup.test.ts): `export|import <config dir> <state dir> <file>`.
// It hangs at its first look at a VM, every secret staged by then, until killed.
import { homesRoot } from "../../src/app/homes";
import { exportHousehold } from "../../src/app/export";
import { importHousehold } from "../../src/app/import";
import { houseSkillsRoot } from "../../src/infra/house-skills";
import { resolvePaths } from "../../src/infra/paths";
import { FakeRuntime } from "./fake-runtime";

const [kind, configDir, stateDir, file] = process.argv.slice(2);
const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: configDir!, HOUSEHOLD_STATE_DIR: stateDir! });
const runtime = new FakeRuntime();
runtime.homesDir = homesRoot(paths);
runtime.skillsDir = houseSkillsRoot(paths.stateDir);
const hang = () => new Promise<never>(() => {});
runtime.container = hang;
runtime.listContainers = hang;
const deps = { paths, runtime, log: () => {} };
if (kind === "export") await exportHousehold(deps, file!);
else await importHousehold(deps, file!, { force: true });
