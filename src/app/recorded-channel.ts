import type { Channel, MessageRef, PostRef } from "../core/channel";
import type { PostLook } from "../core/message";

/** Records a change of how a post shows (`ChatRecords.setLook`, for the channel's house). Never throws. */
export type LookRecorder = (ref: MessageRef | PostRef, change: Partial<PostLook>) => void;

/**
 * How a post Household just made first shows (its format, its choices), kept by its last ref until Chat records the
 * post (`ChatChannels.initialLook`): the channel call knows it, the record is written by its caller.
 */
export interface InitialLooks {
  put(ref: PostRef, look: PostLook): void;
}

/** The calls a recording wrapper intercepts: the rest go to the channel as they are. */
type Intercepted = Pick<Channel, "notice" | "post" | "setChoices" | "resolve" | "react"> & Required<Pick<Channel, "editPost">>;

/**
 * A channel as Chat uses it: every change Household makes to a post through it (its choices, note, text, outcome,
 * reaction) is recorded as the post's look, whoever makes it (a card, a dialog's board, a live notice, a bot's
 * reaction). Only once the channel's call succeeded, and a recording that fails changes nothing of what the call did
 * or resolves to: the messenger's outcome is the channel's alone. Everything else is the channel's own: other calls are
 * bound to it, and its optional members are there exactly when it has them (`oneWay`, `forward`, …), so a Proxy.
 */
export function recorded(channel: Channel, record: LookRecorder, initial: InitialLooks): Channel {
  /**
   * The channel's own promise, untouched, with `then` done once it resolved: run before whatever the caller does
   * next (its reaction is the first), so the caller sees no other timing. Whatever `then` throws is dropped (it only
   * records); a failed call records nothing and fails for the caller as it did.
   */
  const after = <T>(result: Promise<T>, then: (value: T) => void): Promise<T> => {
    result.then((value) => {
      try { then(value); } catch { /* recording never changes the channel's outcome */ }
    }, () => { /* the caller has the failure */ });
    return result;
  };
  const first = (refs: PostRef[], look: PostLook) => {
    const last = refs.at(-1);
    if (last !== undefined) initial.put(last, look);
  };
  const intercepted: Intercepted = {
    notice: (...args) => after(channel.notice(...args), (refs) => first(refs, { format: args[3] ?? "plain", ...(args[2] ? { choices: args[2] } : {}) })),
    post: (...args) => after(channel.post(...args), (refs) => first(refs, args[2] ? { choices: args[2] } : {})),
    setChoices: (...args) => after(channel.setChoices(...args), () => {
      const [ref, choices, note, replacement] = args;
      // A replacement is the whole post: an outcome shown under the text before goes with it.
      record(ref, { choices, note, link: replacement?.link, ...(replacement ? { text: replacement.text, format: replacement.format ?? "plain", outcome: undefined } : {}) });
    }),
    // Its keyboard goes, a link button too.
    resolve: (...args) => after(channel.resolve(...args), () => record(args[0], { outcome: args[1], choices: [], link: undefined })),
    react: (...args) => after(channel.react(...args), () => record(args[0], { reaction: args[1] })),
    // Asked for only when the channel has it (below). The keyboard it is edited with is all of it: none left, none shown.
    editPost: (...args) => after(channel.editPost!(...args), () => record(args[1], { choices: args[3] ?? [] })),
  };
  const bound = new Map<PropertyKey, { of: unknown; fn: unknown }>();
  return new Proxy(channel, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      // Intercepted only where the channel has the call itself, now: an optional one it lacks stays absent.
      if (Object.hasOwn(intercepted, property) && typeof value === "function") return intercepted[property as keyof Intercepted];
      if (typeof value !== "function") return value;
      // The channel's own methods run on it (its private state), the same function each time it is asked for.
      const known = bound.get(property);
      if (known?.of === value) return known.fn;
      const fn = (value as (...args: unknown[]) => unknown).bind(target);
      bound.set(property, { of: value, fn });
      return fn;
    },
  });
}
