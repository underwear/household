import { useState, type ReactNode } from "react";
import { guidePieces, type KeyMethod } from "../../src/core/onboarding";
import { useSignin } from "./signin";
import { TextField } from "./fields";

/*
 * How a key gets in, the same in the guided setup and under Keys: the method's guide, then what it takes — a pasted
 * token, or a sign-in through its credential source by the source's flow kind (signin.tsx).
 */

/** What to do, in order: the catalog's lines, their `code`, **bold** and links drawn. */
export function Guide({ steps }: { steps: string[] }) {
  const line = (text: string) => guidePieces(text).map((piece, index) =>
    piece.kind === "code" ? <code key={index}>{piece.text}</code>
    : piece.kind === "bold" ? <b key={index}>{piece.text}</b>
    : piece.kind === "link" ? <a key={index} className="text-link" href={piece.href} target="_blank" rel="noreferrer">{piece.text}</a>
    : piece.text);
  return <ol className="setup-steps">{steps.map((step, index) => <li key={index}><span>{line(step)}</span></li>)}</ol>;
}

/** What the primary action did: a token to save, a sign-in done (its key saved by Household), or a next step shown. */
export type ConnectResult = { pasted: string } | "signed-in" | "stay";

/**
 * Key `name` by `method`, step by step. `body` is what to show, `label` the primary button's words; `submit` does the
 * step. A device sign-in ends on its own: `onSignedIn` then, or the body says why not. Leaving cancels a sign-in still
 * under way.
 */
export function useKeyConnect(method: KeyMethod, name: string, onSignedIn: () => void) {
  const [value, setValue] = useState("");
  const { input } = method;
  const signin = useSignin(input.kind === "signin" ? input : undefined, name, onSignedIn);

  const submit = async (): Promise<ConnectResult> => {
    if (input.kind === "signin") {
      if (input.flow === "device" || !signin.linked) { await signin.start(); return "stay"; }
      await signin.finish();
      return "signed-in";
    }
    const token = value.trim();
    if (!token.startsWith(input.prefix)) throw new Error(input.wrong);
    return { pasted: token };
  };

  const label = input.kind === "paste" ? "Add key" : input.flow === "device" ? `Sign in with ${input.service}` : signin.linked ? "Connect" : "Get sign-in link";
  const busyLabel = input.kind === "paste" ? "Connecting…" : input.flow === "device" ? "Starting the sign-in…" : signin.linked ? "Connecting…" : `Starting ${input.service}'s sign-in…`;
  const body: ReactNode = (
    <>
      {/* A code sign-in's link replaces the guide; a device sign-in's code comes below it. */}
      {signin.linked ? signin.steps : <Guide steps={method.steps} />}
      {signin.waiting && signin.steps}
      {signin.about}
      {signin.status}
      {input.kind === "paste" && <TextField label={input.label} type="password" mono value={value} onChange={setValue} placeholder={input.placeholder} />}
      {signin.error && <p className="error" role="alert">{signin.error}</p>}
    </>
  );
  return {
    body, label, busyLabel, submit,
    /** A step under way that the primary button cannot finish (the provider's page does): offer Cancel instead. */
    waiting: signin.waiting,
    /** A device sign-in's start is coming up (its VM): it can be cancelled before its code is shown. */
    startingDevice: signin.startingDevice,
    /** What the button says while it waits. */
    waitingLabel: input.kind === "signin" ? `Waiting for ${input.service}…` : "Waiting…",
    cancel: signin.cancel,
    /** Started: the key's name is fixed now. */
    started: signin.started,
    empty: input.kind === "paste" && !value.trim(),
  };
}
