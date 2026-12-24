import { gateRows } from "./plugins-gate-rows";

/*
 * The step-3 gate (p3-design.md §10), with the pilots as Household ships them: zero plugins, HTTP off, memory off, the
 * workspace switch, restart and re-enable, a bot deleted while memory is off, restore (plugins-gate-rows.ts).
 */

gateRows("bundled");
