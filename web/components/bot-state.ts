/** A bot container's Docker state as a colour (the design's tones) and a word. */
export function petState(state: string): { tone: "idle" | "busy" | "danger" | "off"; label: string } {
  if (state === "disabled") return { tone: "off", label: "Disabled" };
  if (state === "running") return { tone: "idle", label: "Running" };
  if (state === "missing") return { tone: "off", label: "Not started" };
  if (state === "unavailable") return { tone: "danger", label: "Unavailable" };
  // Paused while a backup copies its files (a moment): its messages wait.
  if (state === "paused") return { tone: "busy", label: "Paused for backup" };
  if (state === "exited" || state === "dead") return { tone: "danger", label: "Stopped" };
  return { tone: "busy", label: state.charAt(0).toUpperCase() + state.slice(1) };
}

type Bot = { name: string; sideworker?: { parent: string } };

/** A workspace's own bots, without the sideworkers they started. */
export const ownBots = <P extends Bot>(pets: P[]) => pets.filter((pet) => !pet.sideworker);

/** The sideworkers a bot started. */
export const workersOf = <P extends Bot>(pets: P[], parent: string) => pets.filter((pet) => pet.sideworker?.parent === parent);

/** Each bot, then the sideworkers it started (a worker whose parent is gone, last): how lists nest them. */
export const withWorkers = <P extends Bot>(pets: P[]) => [
  ...ownBots(pets).flatMap((pet) => [pet, ...workersOf(pets, pet.name)]),
  ...pets.filter((pet) => pet.sideworker && !pets.some((each) => each.name === pet.sideworker!.parent)),
];

/** "2 sideworkers", or nothing for none. */
export const workerCount = (n: number) => (n === 0 ? undefined : `${n} sideworker${n === 1 ? "" : "s"}`);

/**
 * What a bot that does not run as configured says, in the owner's words: unavailable (stopped, everything of it kept)
 * or on its last working settings, with what it needs. Its reason too when its page shows no problem of its own (a
 * sign-in with no token, its bot unavailable). Nothing for one that runs as configured.
 */
export function availabilityText(pet: { problem: string | null; availability?: { state: "unavailable" | "last-working" | "kept"; needs: string; reason: string } | null }): string | undefined {
  const { availability } = pet;
  if (!availability) return undefined;
  if (availability.state === "kept") return `Not working: ${availability.reason}. It is kept as it is: its VM is left alone, and its messages wait until its harness works again.`;
  const why = pet.problem ? "" : `: ${availability.reason}`;
  return availability.state === "unavailable"
    ? `Unavailable: needs its ${availability.needs}${why}. It is stopped; its messages, memory and grants are kept, and it starts again once this is fixed.`
    : `Runs on its last working settings: its ${availability.needs} as configured is wrong${why}. Fix it to run as configured.`;
}
