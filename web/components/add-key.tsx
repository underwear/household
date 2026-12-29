import { useState } from "react";
import type { KeyMethod, SetupCatalog } from "../../src/core/onboarding";
import { api, type KeyView } from "../api";
import { signinAccount } from "./signin";
import { Dialog } from "./dialog";
import { ChoiceList, TextField } from "./fields";
import { useKeyConnect } from "./key-connect";
import { written } from "./section";

const freeName = (taken: string[], base: string) => {
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i++) if (!taken.includes(`${base}-${i}`)) return `${base}-${i}`;
};

/** What the dialog runs on when setup offers nothing (no harness declares a way): it says so instead. */
const NO_METHOD: KeyMethod = { id: "", provider: "", label: "Add key", description: "", name: "key", steps: [], input: { kind: "paste", label: "Key", placeholder: "", prefix: "", wrong: "" } };

/** The sign-in a signed-in key is made by again: its own source's (else its provider's first one). */
export const signinMethod = (setup: SetupCatalog, key: Pick<KeyView, "source" | "provider">): KeyMethod | undefined =>
  setup.methods.find((method) => method.input.kind === "signin" && method.input.source === key.source)
  ?? setup.methods.find((method) => method.input.kind === "signin" && method.provider === key.provider);

/**
 * Keys · Add key, the way the guided setup asks: the provider, then how to sign in (the recommended way first, each
 * with what it means), then what that takes. `again`: a signed-in key signed in anew, straight to its sign-in.
 */
export function AddKeyDialog({ keys, setup, again, onClose, onDone }: {
  keys: KeyView[];
  /** What setup offers: the providers and the ways to give one a key. */
  setup: SetupCatalog;
  again?: KeyView;
  onClose: () => void;
  /** The key is saved (`name`): what to tell. */
  onDone: (name: string, warning?: string) => Promise<void>;
}) {
  const offered = setup.providers;
  const [step, setStep] = useState<"provider" | "method" | "connect">(again ? "connect" : offered.length === 1 ? "method" : "provider");
  const [provider, setProvider] = useState<string>(again?.provider ?? offered[0]?.id ?? "");
  const methods = setup.methods.filter((method) => method.provider === provider);
  const [methodId, setMethodId] = useState<string>();
  const method: KeyMethod | undefined = (again && signinMethod(setup, again)) || methods.find((each) => each.id === methodId) || methods[0];
  const harness = offered.find((each) => each.id === provider)?.harnessLabel ?? "your bots";
  const [name, setName] = useState(() => again?.name ?? freeName(keys.map((key) => key.name), method?.name ?? "key"));
  const connect = useKeyConnect(method ?? NO_METHOD, name.trim(), () => void onDone(name.trim()));
  const taken = !again && keys.some((key) => key.name === name.trim());

  if (!method && (again || offered.length === 0 || step === "connect")) {
    return <Dialog onClose={onClose} spec={{ title: again ? `Sign in again: ${again.name}` : "Add key", body: "No harness of this Household offers a way to add this key here.", confirmLabel: "Close", onConfirm: async () => onClose() }} />;
  }
  if (step === "provider") {
    return (
      <Dialog onClose={onClose} spec={{
        title: "Add key", step, confirmLabel: "Next",
        onConfirm: async () => { setMethodId(undefined); setStep("method"); return "stay"; },
        children: <ChoiceList label="Provider" value={provider} onChange={setProvider}
          options={offered.map((each) => ({ value: each.id, label: each.label, description: each.description }))} />,
      }} />
    );
  }
  if (step === "method") {
    return (
      <Dialog onClose={onClose} spec={{
        title: `How will ${harness} sign in?`, step, confirmLabel: "Next",
        back: offered.length > 1 ? () => setStep("provider") : undefined,
        onConfirm: async () => { if (method) setName(freeName(keys.map((key) => key.name), method.name)); setStep("connect"); return "stay"; },
        children: <ChoiceList label="Sign-in" value={method?.id ?? ""} onChange={setMethodId} options={methods.map((each) => ({
          value: each.id,
          label: <span className="setup-option">{each.label}{each.recommended && <span className="soon">Recommended</span>}</span>,
          description: each.description,
        }))} />,
      }} />
    );
  }
  if (!method) return null; // the method step offers none to choose (said above for the rest)
  return (
    <Dialog onClose={onClose} spec={{
      title: again ? `Sign in again: ${again.name}` : method.label,
      step: connect.waiting ? "waiting" : connect.started ? "code" : "connect",
      wide: true,
      back: again || connect.started ? undefined : () => setStep("method"),
      confirmLabel: connect.waiting ? connect.waitingLabel : connect.label,
      busyLabel: connect.busyLabel,
      onConfirm: async () => {
        if (connect.waiting) return "stay"; // the provider's page finishes it
        if (taken) throw new Error(`Key ${name.trim()} exists already.`);
        if (connect.empty) throw new Error("Paste it first.");
        const result = await connect.submit();
        if (result === "stay") return "stay";
        if (result === "signed-in") return onDone(name.trim());
        const warning = await written(api.addKey(name.trim(), { provider: method.provider, value: result.pasted, note: method.label, houses: null, allowOverage: false }));
        return onDone(name.trim(), warning);
      },
      children: (
        <>
          {!again && !connect.started && (
            <TextField label="Key name" mono value={name} onChange={setName} placeholder={method.name} readOnly={connect.startingDevice}
              error={taken ? `${name.trim()} exists already.` : undefined} hint="Workspaces and overage: Edit, once it's added." />
          )}
          {/* A device sign-in's start coming up (an image, a boot): cancellable already, while the dialog is busy. */}
          {connect.startingDevice && <button type="button" className="btn" onClick={connect.cancel}>Cancel sign-in</button>}
          {again?.signin && <p className="hint">Now: {signinAccount(again.signin, method.input.kind === "signin" ? method.input.service : "its")}. {againPolicy(method.input)}</p>}
          {connect.body}
        </>
      ),
    }} />
  );
}

/**
 * What signing a key in again does with another account, by its source's policy: a stored source's key stays with its
 * account (its organization, A5: another is refused; another member of it signing in gives the bots that member's
 * connectors); another source's moves its bots to the account signed in.
 */
export function againPolicy(input: { kind: string; keepsAccount?: true; connectors?: string }): string {
  if (input.kind !== "signin" || !input.keepsAccount) return "Another account moves its bots there.";
  return `It stays with this account: another one goes under another key name. Someone else of the same organization signing in here gives its bots their ${input.connectors ?? "account's connectors"}.`;
}
