import { useState } from "react";
import { ArrowRightLeft, ChevronRight, TriangleAlert } from "lucide-react";
import { api, ApiError, NotApplied, type AllowView, type SecretSourceView, type SourceSummary } from "../api";
import { DEFAULT_SECRET_HEADER, envProblem, hostsOutside, secretPlaceholder } from "../../src/core/secrets";
import { Dialog } from "./dialog";
import { FlowField, initialFields } from "./connect-flow";
import { ChoiceList, Switch, TextField } from "./fields";
import { Cell, FormGrid, List, ListRow, Section } from "./layout";
import { blockedHosts } from "./secrets";

/*
 * Secrets whose value a plugin's credential source gives (a GitHub App's installation tokens, p4-design.md §5.3): added
 * from one of the workspace's accounts of that source, or from a new one added by the source's own form; the accounts
 * listed with the secrets that use them, removed with what their plugin keeps for them (a private key). A secret field of
 * a form is write-only: sent once, never shown again. Nothing here is a source's own UI: its form's fields are its own.
 */

/** "From GitHub App · acme (installation 7)", or why it gets no value now: a source's secret as its row says it. */
export function SourceLine({ source }: { source: SecretSourceView }) {
  return (
    <>
      <span className="muted ellipsis" title={`${source.label}, account ${source.account}`}>From {source.label} · {source.accountLabel ?? source.account}</span>
      {(source.unavailable || source.trouble) && (
        <span className="hint danger secret-blocked">
          <TriangleAlert size={13} strokeWidth={2} aria-hidden />
          {source.unavailable ?? source.trouble}
        </span>
      )}
    </>
  );
}

const NEW = "";

/**
 * The account an add-and-secret answer says went in although its secret did not (a 409's `account`), with its version as
 * the daemon read it right then (the retry is bound to it), if any.
 */
export function committedAccount(error: unknown): { account: string; version?: string } | undefined {
  if (!(error instanceof ApiError) || error.status !== 409) return undefined;
  const data = error.data && typeof error.data === "object" ? (error.data as { account?: { account?: unknown; version?: unknown } }).account : undefined;
  return typeof data?.account === "string" ? { account: data.account, ...(typeof data.version === "string" ? { version: data.version } : {}) } : undefined;
}
const hostsOf = (text: string) => text.split(/[\s,]+/).map((host) => host.trim()).filter(Boolean);

/**
 * A secret from source `source`: which account (one the workspace has, or a new one by the source's form), then the
 * secret's name, variable, hosts (the source's unless fewer), note and header. A new account is added first; if the
 * secret then can't be saved, the account stays chosen.
 */
export function SourceSecretDialog({ house, source, opened, allow, taken = [], noteMax, reservedEnv = [], onClose, reloadSources, saved }: {
  house: string;
  /** The source as its list reads now (read again after an account went in without its secret). */
  source: SourceSummary;
  /** The workspace's revision as the form was opened (`SourceSummary.revision` then); `source`'s by default. */
  opened?: string;
  allow?: AllowView[];
  taken?: string[];
  noteMax?: number;
  reservedEnv?: readonly string[];
  onClose: () => void;
  /** The sources' accounts read again (a new account went in, but its secret did not). */
  reloadSources?: () => Promise<void>;
  /** After it is saved: the list is read again, and the owner told. */
  saved: (name: string, warning?: string) => Promise<void>;
}) {
  const form = source.flows[0];
  // The workspace as the form opened on it: every request carries it, and a list read again for another one (the
  // workspace deleted and made again under its name) ends this form rather than mix its choices with the new one's.
  const [pinned] = useState(opened ?? source.revision);
  const [account, setAccount] = useState(source.accounts[0]?.id ?? NEW);
  // The chosen account's version as it was when chosen (an account changed since is refused): fixed at each choice.
  const [picked, setPicked] = useState<string | undefined>(source.accounts[0]?.version);
  const choose = (id: string) => { setAccount(id); setPicked(source.accounts.find((each) => each.id === id)?.version); };
  const [fields, setFields] = useState<Record<string, unknown>>(() => initialFields(form?.fields ?? []));
  const [name, setName] = useState("");
  const [env, setEnv] = useState("");
  const [hosts, setHosts] = useState(source.hosts.join(", "));
  const [header, setHeader] = useState(DEFAULT_SECRET_HEADER);
  const [note, setNote] = useState("");
  const envError = env && envProblem(env.trim(), reservedEnv);
  const nameError = taken.includes(name.trim()) ? `${name.trim()} already exists in ${house}.` : undefined;
  const hostList = hostsOf(hosts);
  const outside = hostsOutside(hostList, source.hosts);
  const blocked = allow ? blockedHosts(hostList, allow) : [];
  if (source.revision !== pinned) return <Dialog onClose={onClose} spec={{ title: `Add from ${source.label}`, body: `Workspace ${house} was deleted or made again since this form opened: nothing more is sent from it. Close it, and start again.`, confirmLabel: "Close", onConfirm: async () => onClose() }} />;
  if (source.unavailable) return <Dialog onClose={onClose} spec={{ title: `Add from ${source.label}`, body: `${source.label} can't be used now: ${source.unavailable}.`, confirmLabel: "Close", onConfirm: async () => onClose() }} />;
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: `Add from ${source.label}`,
        wide: true,
        step: account === NEW ? "source-new-account" : "source-account",
        confirmLabel: account === NEW ? "Add account and secret" : "Add secret",
        busyLabel: "Working…",
        onConfirm: async () => {
          if (!name.trim()) throw new Error("Name the secret.");
          if (nameError) throw new Error(nameError);
          if (!env.trim()) throw new Error("Name its variable.");
          if (envError) throw new Error(`Variable: ${envError}`);
          const secret = { hosts: hostList, env: env.trim(), header: header.trim() || null, note: note.trim() || null };
          let written: { paused?: string; account?: { warning?: string } };
          try {
            if (account === NEW) {
              if (!form) throw new Error(`${source.label}'s accounts can't be added here.`);
              const given = Object.fromEntries(Object.entries(fields).filter(([key, value]) => form.fields.some((field) => field.key === key) && value !== ""));
              // One request: Household checks the secret before it adds or changes the account. If the account went in but
              // the secret did not, its words say so; the list is read again, so the secret alone can be added from it.
              try {
                written = await api.addSecret(house, name.trim(), { ...secret, from: { source: source.id, revision: pinned, fields: given } });
              } catch (error) {
                // The account went in but the secret did not: it is chosen now and the form (its key) cleared, so the next
                // try adds only the secret, from it, with no new token minted.
                const made = committedAccount(error);
                if (made) {
                  await reloadSources?.();
                  // The account this very form just added, pinned at its version as the daemon read it then: a change made
                  // since refuses the retry, until the owner chooses again.
                  setAccount(made.account);
                  setPicked(made.version ?? "");
                  setFields(initialFields(form.fields));
                }
                throw error;
              }
              // The key is not kept here once it is sent.
              setFields(initialFields(form.fields));
            } else {
              // The account as the list shows it now (its version): one changed, or removed and added again, since is refused.
              written = await api.addSecret(house, name.trim(), { ...secret, from: { source: source.id, revision: pinned, account, version: picked ?? source.accounts.find((each) => each.id === account)?.version ?? "" } });
            }
          } catch (error) {
            // Saved, but not applied: a done write, as any other's (the form cleared, the lists read again, the warning said).
            if (!(error instanceof NotApplied)) throw error;
            if (form) setFields(initialFields(form.fields));
            await saved(name.trim(), error.message);
            onClose();
            return "stay";
          }
          // Its account committed, its settled record not written: said (its secrets get nothing until it changes again).
          await saved(name.trim(), written.paused ?? written.account?.warning);
          onClose();
          return "stay";
        },
        children: (
          <>
            <ChoiceList
              label="Account"
              value={account}
              onChange={choose}
              options={[
                ...source.accounts.map((each) => ({ value: each.id, label: each.account, description: each.trouble ?? (each.secrets.length ? `Used by ${each.secrets.join(", ")}` : undefined) })),
                ...(form ? [{ value: NEW, label: form.label, description: "Its key stays on this computer and is never shown again." }] : []),
              ]}
            />
            {account === NEW && form?.fields.map((field) => <FlowField key={field.key} field={field} value={fields[field.key]} onChange={(value) => setFields({ ...fields, [field.key]: value })} />)}
            <FormGrid>
              <TextField label="Name" mono value={name} onChange={setName} placeholder="github" error={nameError} />
              <TextField label="Variable" mono value={env} onChange={setEnv} placeholder="GITHUB_TOKEN" error={envError || undefined} hint="Where bots find it." />
            </FormGrid>
            <TextField label="Hosts" mono value={hosts} onChange={setHosts} hint={`Exact hosts, comma-separated: ${source.label} gives values for ${source.hosts.join(", ")}.`}
              warning={outside.length > 0 ? <>{source.label} gives no values for {outside.join(", ")}: requests there that carry it are refused.</> : blocked.length > 0 && <>Not allowed in Network: {blocked.join(", ")}.</>} />
            <TextField label="Note" hint="Only you see this." value={note} onChange={setNote} maxLength={noteMax} />
            <details className="field-help disclosure">
              <summary>
                <ChevronRight size={14} aria-hidden className="field-help-chevron" />
                Advanced
              </summary>
              <TextField label="Header" mono value={header} onChange={setHeader} hint="authorization or x-api-key: a value from a source goes in no other header." />
            </details>
            <p className="check-note info">
              <ArrowRightLeft size={14} strokeWidth={2} aria-hidden />
              <span>
                Bots get {env.trim() ? <code>{env.trim()}={secretPlaceholder(name.trim() || "name")}</code> : "a placeholder in its variable"}. {source.label} gives a short-lived token, renewed before it runs out; the gateway puts it in on the way out. A token you saved yourself as a secret is unaffected.
              </span>
            </p>
          </>
        ),
      }}
    />
  );
}

/**
 * An account changed: the fields its source lets change (`SourceSummary.updatable`), shown as the account has them now;
 * sent with the account's version and the workspace's revision as they were when the dialog opened (refused once either
 * moved).
 */
export function SourceAccountChangeDialog({ house, source, account, onClose, changed, failed }: { house: string; source: SourceSummary; account: string; onClose: () => void; changed: (warning?: string) => Promise<void>; /** A change refused: the list read again (reopened, the dialog starts from what it says then). */ failed?: () => Promise<void> }) {
  const [seen] = useState(() => {
    const chosen = source.accounts.find((each) => each.id === account);
    return { revision: source.revision, version: chosen?.version ?? "", fields: chosen?.fields ?? {}, unshown: chosen?.unshown ?? [] };
  });
  const fields = (source.flows[0]?.fields ?? []).filter((field) => source.updatable?.includes(field.key));
  const initial = Object.fromEntries(fields.map((field) => [field.key, seen.fields[field.key] ?? ""]));
  const [values, setValues] = useState<Record<string, unknown>>(initial);
  const [cleared, setCleared] = useState<string[]>([]);
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: `Change ${source.label} account ${account}`,
        body: `Only ${fields.map((field) => field.label).join(" and ")} change here: for anything else, remove the account and add it again. What you leave as it is stays as it is.`,
        confirmLabel: "Change",
        onConfirm: async () => {
          const patch = changeOf(initial, values, cleared, seen.unshown);
          if (!Object.keys(patch).length) throw new Error("Nothing was changed.");
          const answer = await api.changeSourceAccount(house, source.id, account, seen, patch).catch(async (error: unknown) => {
            if (error instanceof NotApplied) return { applyWarning: error.message };
            // Refused: the list read again, so the account is chosen again as it is now.
            await failed?.();
            throw error;
          });
          await changed("applyWarning" in answer ? answer.applyWarning : answer.warning);
          onClose();
          return "stay";
        },
        children: <>{fields.map((field) => seen.unshown.includes(field.key)
          ? <p key={field.key} className="hint">{field.label}: its value can't be shown here; it stays as it is.</p>
          : (
            <div key={field.key}>
              {!cleared.includes(field.key) && <FlowField field={field} value={values[field.key]} onChange={(value) => setValues({ ...values, [field.key]: value })} />}
              <Switch label={`${field.label}: lift its restriction (all of them)`} on={cleared.includes(field.key)} onChange={(on) => setCleared(on ? [...cleared, field.key] : cleared.filter((key) => key !== field.key))} />
            </div>
          ))}</>,
      }}
    />
  );
}

/**
 * What a change sends: only the fields the owner edited (an untouched one stays as it is), a restriction lifted only by
 * its explicit choice (null), never a field whose value couldn't be shown.
 */
export function changeOf(initial: Record<string, unknown>, values: Record<string, unknown>, cleared: readonly string[], unshown: readonly string[] = []): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (unshown.includes(key)) continue;
    if (cleared.includes(key)) { patch[key] = null; continue; }
    if (JSON.stringify(value) !== JSON.stringify(initial[key])) patch[key] = value;
  }
  return patch;
}

/** The workspace's accounts of each source, with the secrets that use them; one removed with what its plugin keeps for it. */
export function SourceAccountsSection({ sources, onRemove, onChange }: { sources: SourceSummary[]; onRemove: (source: SourceSummary, account: string, label: string) => void; /** An account changed (what its source lets change). */ onChange?: (source: SourceSummary, account: string) => void }) {
  const listed = sources.filter((source) => source.accounts.length > 0);
  if (!listed.length) return null;
  return (
    <>
      {listed.map((source) => (
        <Section key={source.id} title={`${source.label} accounts`} hint={`Secrets from ${source.label} name one of these. Removing one deletes what Household keeps for it (its private key) at once.`}>
          <List columns="minmax(0, 1.4fr) minmax(0, 1fr) auto">
            {source.accounts.map((account) => (
              <ListRow key={account.id} actions={<>
                {onChange && source.updatable?.length ? <button type="button" className="text-btn plain text-link" onClick={() => onChange(source, account.id)}>Change</button> : null}
                <button type="button" className="text-btn plain text-link danger" disabled={account.secrets.length > 0} title={account.secrets.length ? `Used by ${account.secrets.join(", ")}: remove those secrets first` : undefined} onClick={() => onRemove(source, account.id, account.account)}>Remove</button>
              </>}>
                <Cell lines>
                  <span className="strong ellipsis">{account.account}</span>
                  <span className="faint mono">{account.id}</span>
                  {account.trouble && (
                    <span className="hint danger secret-blocked"><TriangleAlert size={13} strokeWidth={2} aria-hidden />{account.trouble}</span>
                  )}
                </Cell>
                <Cell label="Secrets" lines>
                  <span className="ellipsis">{account.secrets.join(", ") || "None"}</span>
                </Cell>
              </ListRow>
            ))}
          </List>
        </Section>
      ))}
    </>
  );
}
