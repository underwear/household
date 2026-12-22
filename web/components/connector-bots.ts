import type { WorkspaceView } from "../api";
import type { SwitchOption } from "./fields";

/**
 * The bots an account can be shared with: sideworkers follow their parent, so they are not listed. A disabled bot says
 * it can't use the account until enabled again (it keeps its access meanwhile).
 */
export const sharable = (house: WorkspaceView, bound: readonly string[] = []): SwitchOption[] => withBound(house.pets.filter((p) => !p.sideworker).map((p) => ({
  value: p.name, label: `${p.emoji ?? "🤖"} ${p.title}`,
  ...(p.enabled === false ? { description: "Disabled: can't use this account until it is enabled again." } : {}),
})), bound);

/**
 * `options`, with the bots the account is bound to (`bound`) that are no longer among the workspace's bots (taken out
 * of household.yaml): listed as unavailable, so the owner sees them and can turn them off, which removes their access;
 * once off, they can't be turned on again.
 */
export const withBound = (options: readonly SwitchOption[], bound: readonly string[] = []): SwitchOption[] => [
  ...options,
  ...bound.filter((name) => !options.some((option) => option.value === name)).map((name) => ({
    value: name, label: `🤖 ${name}`, disabled: true,
    description: "Unavailable: no longer among this workspace's bots, so it can't use this account. Turn it off to remove its access.",
  })),
];
