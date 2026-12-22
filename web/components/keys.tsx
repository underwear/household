import { useState } from "react";
import { api, type KeyFields, type KeyView, type MeView } from "../api";
import { describeAllowance, resetTime, spentWindow, type Allowance } from "../../src/core/allowance";
import { credentialWords } from "../../src/core/credentials";
import { KEY_MOVED } from "../../src/core/secrets";
import { Dialog, useDialog } from "./dialog";
import { CheckList, SelectField, TextField } from "./fields";
import { Cell, List, ListRow, Section } from "./layout";
import { RowActions, written } from "./section";
import { SigninLine, signinAccount } from "./claude-signin";
import { AddKeyDialog } from "./add-key";
import { CredentialLine, credentialDates } from "./credential";

/** A key Household signed in itself (Claude's or ChatGPT's): signed in again (it holds no token to paste). */
const signedIn = (key: KeyView) => key.signin !== null || key.kind === "sign-in" || (key.accountConnectors && key.provider === "openai");

export interface KeysSectionProps {
  keys: KeyView[];
  /** The workspaces a key may be limited to. */
  houses: string[];
  /** The providers a key may be of. */
  providers: MeView["providers"];
  noteMax?: number;
  /** Refetches after a write. */
  refresh: () => Promise<void>;
  notify: (text: string, warning?: boolean) => void;
}

/**
 * Household settings · Keys: the harness-provider keys the bots run on, each with its provider, what kind it is, what
 * tells its value apart (never the value: write-only, Edit replaces it), its note and the bots on it; add, edit,
 * remove (not while a bot runs on it).
 */
export function KeysSection({ keys, houses, providers, noteMax, refresh, notify }: KeysSectionProps) {
  const dialog = useDialog();
  /** The key being edited. */
  const [editing, setEditing] = useState<KeyView>();
  /** A key being added ("new"), or a signed-in one signed in again. */
  const [adding, setAdding] = useState<KeyView | "new">();
  const save = async (write: Promise<unknown>, done: string) => {
    try {
      const warning = await written(write);
      notify(warning ?? done, warning !== undefined);
    } finally {
      await refresh();
    }
  };
  const remove = (key: KeyView) =>
    dialog.open({
      title: `Remove key ${key.name}?`,
      body: key.pets.length > 0 ? `${key.pets.join(", ")} run${key.pets.length > 1 ? "" : "s"} on it: give ${key.pets.length > 1 ? "them" : "it"} another key first.` : "No bot runs on it.",
      confirmLabel: "Remove",
      danger: true,
      onConfirm: () => save(api.removeKey(key.name), `Key ${key.name} removed`),
    });
  return (
    <Section
      title="Keys"
      hint="Model provider keys your bots run on. Bots never see them."
      actions={
        <button className="btn primary" onClick={() => setAdding("new")}>
          + Add key
        </button>
      }
    >
      <List columns="minmax(0, 1fr) minmax(0, 1.4fr) auto" empty="No keys.">
        {keys.map((key) => (
          <ListRow
            key={key.name}
            actions={
              <>
                {signedIn(key) && (
                  <button className="text-btn plain" onClick={() => setAdding(key)}>
                    Sign in again
                  </button>
                )}
                <RowActions onEdit={() => setEditing(key)} onRemove={() => remove(key)} />
              </>
            }
          >
            <Cell lines>
              <span className="strong ellipsis">{key.name}</span>
              <span className="muted">
                {key.provider} · {key.kind ?? "unknown kind"}
                {key.houses ? ` · ${key.houses.join(", ")} only` : houses.length > 1 ? " · every workspace" : ""}
              </span>
              {key.note && <span className="hint">{key.note}</span>}
              {key.problem && <span className="error">{key.problem}</span>}
            </Cell>
            <Cell lines>
              {key.signin ? (
                <>
                  <span>Signed in · {signinAccount(key.signin)}</span>
                  <SigninLine signin={key.signin} />
                </>
              ) : signedIn(key) ? (
                <span className="error">Not signed in on this Household (restored from a backup?): sign in again.</span>
              ) : (
                <>
                  <CredentialLine credential={key.credential} />
                  {credentialDates(key.createdAt, key.updatedAt) && <span className="hint">{credentialDates(key.createdAt, key.updatedAt)}</span>}
                </>
              )}
              {key.provider === "anthropic" && !key.accountConnectors && key.kind !== null && <span className="hint">No claude.ai connectors on this kind of key.</span>}
              <UsedIn pets={key.pets} />
              <AllowanceLine allowance={key.allowance} allowOverage={key.allowOverage} />
            </Cell>
          </ListRow>
        ))}
      </List>
      {editing && (
        <KeyDialog
          houses={houses}
          providers={providers}
          noteMax={noteMax}
          keyView={editing}
          onClose={() => setEditing(undefined)}
          save={(name, fields) => save(api.updateKey(name, fields), `Key ${name} saved`)}
        />
      )}
      {adding && (
        <AddKeyDialog
          keys={keys}
          providers={providers}
          again={adding === "new" ? undefined : adding}
          onClose={() => setAdding(undefined)}
          onDone={async (name, warning) => { setAdding(undefined); notify(warning ?? (adding === "new" ? `Key ${name} added` : `Key ${name} signed in again`), warning !== undefined); await refresh(); }}
        />
      )}
      {dialog.element}
    </Section>
  );
}

/**
 * What the provider last said is left of a subscription key («5h 1% · 7d 99% · resets Sun 10:00»), and what happens
 * past it: refused on the gateway, or billed apart when the owner allowed overage. Nothing for a key never read.
 */
function AllowanceLine({ allowance, allowOverage }: { allowance: Allowance | null; allowOverage: boolean }) {
  if (!allowance) return allowOverage ? <span className="hint">Overage allowed: past its allowance, billed apart.</span> : null;
  const spent = spentWindow(allowance, Date.now());
  const next = allowance.windows.filter((window) => window.resetsAt > Date.now()).sort((a, b) => b.utilization - a.utilization)[0];
  return (
    <span className={spent && !allowOverage ? "error" : "hint"} title={`Read ${new Date(allowance.at).toLocaleString()}`}>
      {describeAllowance(allowance)}
      {next && ` · ${spent ? `${spent.name} resets` : "resets"} ${resetTime((spent ?? next).resetsAt)}`}
      {spent ? (allowOverage ? " · used up, going on in overage (billed apart)" : " · used up: requests refused until then") : allowOverage ? " · overage allowed" : ""}
    </span>
  );
}

/** The workspaces a key is used in, each with its bots on it (`bots`: `workspace/bot`). */
function UsedIn({ pets }: { pets: string[] }) {
  if (pets.length === 0) return <span className="hint">Not used by any bot.</span>;
  const byWorkspace = new Map<string, string[]>();
  for (const entry of pets) {
    const [house = "", pet = ""] = entry.split("/");
    byWorkspace.set(house, [...(byWorkspace.get(house) ?? []), pet]);
  }
  return (
    <span className="used-in">
      <span className="label">Used in</span>
      {[...byWorkspace].map(([house, names]) => (
        <span key={house}>
          <span className="strong">{house}</span> · {names.join(", ")}
        </span>
      ))}
    </span>
  );
}

interface KeyDialogProps {
  houses?: string[];
  providers: MeView["providers"];
  noteMax?: number;
  /** The key to edit; none: a new one. */
  keyView?: KeyView;
  onClose: () => void;
  save: (name: string, fields: KeyFields) => Promise<void>;
}

/**
 * A key's form: its name (new keys only), provider, value and note; the config's errors show in it. The value is
 * write-only: an edit starts empty, a new one typed in replaces it, and left empty the key keeps its own.
 */
export function KeyDialog({ houses = [], providers, noteMax, keyView, onClose, save }: KeyDialogProps) {
  const [name, setName] = useState(keyView?.name ?? "");
  const [provider, setProvider] = useState<string>(keyView?.provider ?? providers[0] ?? "");
  const [value, setValue] = useState("");
  const [note, setNote] = useState(keyView?.note ?? "");
  const [only, setOnly] = useState<string[]>(keyView?.houses ?? []);
  const [allowOverage, setAllowOverage] = useState(keyView?.allowOverage ?? false);
  // Only a subscription has an allowance to go past; a new key's kind is known once it is added (its Edit has it).
  const subscription = keyView?.kind === "subscription";
  // A kept value stays with its provider: another provider takes the value again (the server refuses it too).
  const moved = keyView !== undefined && provider !== keyView.provider && !value.trim() ? `${KEY_MOVED}.` : undefined;
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: keyView ? `Edit key ${keyView.name}` : "Add key",
        confirmLabel: keyView ? "Save" : "Add key",
        // Its provider only when chosen anew: one kept is never sent back (one no harness takes is shown, not echoed).
        onConfirm: async () => { if (moved) throw new Error(moved); await save(name.trim(), { ...(keyView && provider === keyView.provider ? {} : { provider }), ...(keyView && !value.trim() ? {} : { value: value.trim() }), note: note.trim() || null, houses: only.length ? only : null, allowOverage }); },
        children: (
          <>
            {!keyView && <TextField label="Name" mono value={name} onChange={setName} placeholder="claude" />}
            {keyView && signedIn(keyView) ? (
              <p className="hint">A sign-in: its tokens stay with Household. To change the account, use Sign in again.</p>
            ) : (
              <>
                <SelectField label="Provider" value={provider} onChange={setProvider} options={[...(keyView && !providers.includes(keyView.provider) ? [{ value: keyView.provider, label: `${keyView.provider} (no harness takes it)` }] : []), ...providers.map((each) => ({ value: each, label: each }))]} />
                <TextField label={keyView ? "New value" : "Value"} mono type="password" value={value} onChange={setValue} error={moved}
                  placeholder={keyView ? `Saved: ${credentialWords(keyView.credential)}` : provider === "anthropic" ? "sk-ant-oat01-… or sk-ant-api03-…" : provider === "openai" ? "sk-…" : "Key or token"}
                  hint={keyView ? "Leave empty to keep the current one for the same provider; another provider takes the value again. Household never shows a saved value: keep your own copy." : <KeyHelp provider={provider} />}
                />
              </>
            )}
            <TextField label="Note" hint="Only you see this." value={note} onChange={setNote} placeholder={subscription ? "Max subscription" : "work account"} maxLength={noteMax} />
            {houses.length > 0 && <WorkspacesField houses={houses} checked={only} onChange={setOnly} />}
            {/* An allowance is a subscription's: an API key is billed as it goes, with nothing to go past. */}
            {subscription && (
              <>
                <CheckList label="Past its allowance" options={[{ value: "overage", label: "Go on in overage (billed apart from the subscription)" }]}
                  checked={allowOverage ? ["overage"] : []} onToggle={() => setAllowOverage((current) => !current)} />
                <p className="hint">{allowOverage ? "Bots keep sending once a subscription window is used up; the provider bills that to credits." : "Off: once a subscription window is used up, the gateway refuses its bots' requests until it resets."}</p>
              </>
            )}
          </>
        ),
      }}
    />
  );
}


/** Acquisition instructions for the credential formats Household currently accepts. */
function KeyHelp({ provider }: { provider: string }) {
  if (provider === "anthropic")
    return (
      <span className="key-help">
        <span>
          <strong>Claude subscription:</strong> run <code>claude setup-token</code> and paste the token it prints.{" "}
          <a className="text-link" href="https://code.claude.com/docs/en/authentication#generate-a-long-lived-token" target="_blank" rel="noreferrer">
            How
          </a>
        </span>
        <span>
          <strong>API key:</strong> create one in the{" "}
          <a className="text-link" href="https://platform.claude.com/settings/keys" target="_blank" rel="noreferrer">
            Claude Console
          </a>
          .
        </span>
      </span>
    );
  if (provider === "openai")
    return (
      <span className="key-help">
        <span>
          <strong>API key:</strong> create one on the{" "}
          <a className="text-link" href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer">
            OpenAI Platform
          </a>
          .
        </span>
      </span>
    );
  return <>Use a key issued by your provider.</>;
}

/** Which workspaces a key or secret is for; none ticked: every workspace. */
export function WorkspacesField({ houses, checked, onChange }: { houses: string[]; checked: string[]; onChange: (houses: string[]) => void }) {
  return (
    <>
      <CheckList
        label="Workspaces"
        options={houses.map((house) => ({ value: house, label: house }))}
        checked={checked}
        onToggle={(house) => onChange(checked.includes(house) ? checked.filter((each) => each !== house) : [...checked, house])}
      />
      <p className="hint">{checked.length === 0 ? "None ticked: every workspace." : `Only bots in ${checked.join(", ")}.`}</p>
    </>
  );
}
