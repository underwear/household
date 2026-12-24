import { gateRows } from "./plugins-gate-rows";

/*
 * The step-3 gate (p3-design.md §10), the "local folder" row: the whole table again, with both pilots added as local
 * copies (`house plugin add --override`) that replace Household's own (plugins-gate-rows.ts).
 */

gateRows("local");
