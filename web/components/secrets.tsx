import { useCallback, useEffect, useState } from "react";
import { ArrowRightLeft, ChevronRight, TriangleAlert } from "lucide-react";
import { api, type AllowView, type SecretFields, type SecretView, type SourceSummary } from "../api";
import { SourceAccountsSection, SourceLine, SourceSecretDialog } from "./source-secrets";
import { DEFAULT_SECRET_HEADER, SECRET_MOVED, SECRET_PRESETS, envProblem, secretHost, secretMoves, secretPlaceholder } from "../../src/core/secrets";
import { covers, parseAllowEntry } from "../../src/core/network-policy";
import { workspacePath } from "../router";
import { Dialog, useDialog } from "./dialog";
import { Switch, SwitchList, TextField } from "./fields";
import { CredentialLine, credentialDates } from "./credential";
import { credentialWords } from "../../src/core/credentials";
import { oldScoutSecretWords } from "../../src/core/scouts";
import { Cell, FormGrid, List, ListRow, Page, Section } from "./layout";
import { Link } from "./link";
import { RowActions, written } from "./section";

type Notify = (text: string, warning?: boolean) => void;

/** «github.com, api.github.com» as the hosts a form sends. */
const hostsOf = (text: string) => text.split(/[\s,]+/).map((host) => host.trim()).filter(Boolean);

/** A secret's hosts the workspace's network does not let its bots reach (the gateway never sees those requests). */
export function blockedHosts(hosts: readonly string[], allow: readonly AllowView[]): string[] {
  const entries = allow.flatMap(({ host }) => parseAllowEntry(host) ?? []);
  return hosts.filter((host) => {
    const target = secretHost(host);
    return !("problem" in target) && !entries.some((entry) => covers(entry, target));
  });
}

/** «github.com +3»: the first host, and how many more (all of them on hover). */
function HostsLine({ hosts }: { hosts: string[] }) {
  return (
    <span className="ellipsis" title={hosts.join("\n")}>
      <span className="mono">{hosts[0]}</span>
      {hosts.length > 1 && <span className="faint"> +{hosts.length - 1}</span>}
    </span>
  );
}

/**
 * Workspace · Secrets: the owner's own tokens (GitHub, npm, …). Bots hold a placeholder in a variable;
 * the gateway puts the value in its place, in one header, only on requests to the secret's hosts.
 */
export function SecretsPage({ house, allow, noteMax, reservedEnv, refresh, notify }: { house: string; /** The workspace's network, to flag hosts bots cannot reach. */ allow: AllowView[]; noteMax?: number; /** `MeView.reservedEnv`. */ reservedEnv?: readonly string[]; refresh: () => Promise<void>; notify: Notify }) {
  const [secrets, setSecrets] = useState<SecretView[]>();
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState<{ secret?: SecretView; preset?: string }>();
  // The plugins' credential sources (a GitHub App): an extra way to add a secret, beside the form for your own tokens.
  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [fromSource, setFromSource] = useState<SourceSummary>();
  const [sourcesError, setSourcesError] = useState<string>();
  const dialog = useDialog();
  const load = useCallback(() => Promise.all([
    api.secrets(house).then(setSecrets, (e: Error) => setError(e.message)),
    // A list that can't be read now (busy: a change of the accounts under way) keeps the one shown, and says why.
    api.secretSources(house).then((list) => { setSources(list); setSourcesError(undefined); }, (e: Error) => setSourcesError(e.message)),
  ]), [house]);
  useEffect(() => void load(), [load]);
  /**
   * A write, then what it came to said once, before the list is read again (a slow read never holds it back): its
   * warning (a paused workspace, saved but not applied) or `done`, with what `more` adds of its answer.
   */
  const save = (write: Promise<unknown>, done: string, more?: (answer: unknown) => string | undefined) => saveAndSay(write, done, { notify, load, ...(more ? { more } : {}) });
  /**
   * An edit saved: a change of its hosts, header or variable turns "Scouts may use" off (the server says `scoutsOff`;
   * saved but not applied, its warning says so), said in the same notice as any other warning.
   */
  const saveEdit = (name: string, fields: SecretFields) =>
    save(api.updateSecret(house, name, fields), `Secret ${name} saved`, (answer) => ((answer as { scoutsOff?: unknown }).scoutsOff === true ? SCOUTS_OFF : undefined));
  /** A switch pressed (hide from bots, scouts may use): said when done, the list read again. */
  const toggle = (write: Promise<unknown>, done: string) => save(write, done).catch((e: Error) => notify(e.message, true));
  // The account as the list showed it when the dialog opened (its workspace's revision, its version): fixed through the
  // confirmation, so a confirmation left open across a remade workspace or a replaced account removes nothing.
  const removeAccount = (source: SourceSummary, account: string, label: string) => {
    const seen = sourceAccountSeen(source, account);
    return dialog.open({
      title: `Remove ${source.label} account ${label}?`,
      body: `What Household keeps for it, its private key included, is deleted at once. Keep your own copy if you will add it again.`,
      confirmLabel: "Remove",
      danger: true,
      onConfirm: () => save(api.removeSourceAccount(house, source.id, account, seen), `${source.label} account ${label} removed`),
    });
  };
  // One an old scout used (inactive since v0.29): said before it is removed or shown, since going back to v0.28 would
  // pause the workspace over it; confirmed here, the server is told so.
  const oldScouts = (secret: SecretView) => secret.oldScouts?.length ? oldScoutSecretWords(house, secret.name, secret.oldScouts) : undefined;
  const remove = (secret: SecretView) =>
    dialog.open({
      title: `Remove secret ${secret.name}?`,
      body: `Bots stop getting it right away. They keep running.${oldScouts(secret) ? ` ${oldScouts(secret)}` : ""}`,
      confirmLabel: "Remove",
      danger: true,
      onConfirm: () => save(api.removeSecret(house, secret.name, !!secret.oldScouts?.length), `Secret ${secret.name} removed`),
    });
  const showToBots = (secret: SecretView) => {
    const words = oldScouts(secret);
    if (!words) { void toggle(api.setSecretBots(house, secret.name, true), `${secret.name} goes to bots again`); return; }
    dialog.open({
      title: `Show ${secret.name} to bots?`,
      body: words,
      confirmLabel: "Show to bots",
      danger: true,
      onConfirm: () => save(api.setSecretBots(house, secret.name, true, true), `${secret.name} goes to bots again`),
    });
  };
  const allowHosts = (secret: SecretView, hosts: string[]) =>
    dialog.open({
      title: hosts.length === 1 ? `Allow ${hosts[0]}?` : `Allow ${hosts.length} hosts?`,
      body: (
        <>
          Bots in {house} cannot reach {hosts.length === 1 ? "this host" : "these hosts"} yet, so {secret.name} is never used there.
          {hosts.length > 1 && <span className="id key-value"> {hosts.join(", ")}</span>}
        </>
      ),
      confirmLabel: "Allow",
      safe: true,
      onConfirm: async () => {
        const warning = await written(api.allowHosts(house, hosts));
        await refresh();
        notify(warning ?? (hosts.length === 1 ? `${hosts[0]} allowed` : `${hosts.length} hosts allowed`), warning !== undefined);
      },
    });
  const empty = secrets ? (
    <span>
      No secrets yet. Start from{" "}
      {SECRET_PRESETS.map(({ id, label }, index) => (
        <span key={id}>
          {index > 0 && (index === SECRET_PRESETS.length - 1 ? " or " : ", ")}
          <button type="button" className="text-btn plain text-link" onClick={() => setEditing({ preset: id })}>{label}</button>
        </span>
      ))}
      .
    </span>
  ) : "Loading…";
  return (
    <Page title="Secrets" actions={<>
      {sources.map((source) => <button key={source.id} type="button" className="btn" onClick={() => setFromSource(source)}>Add from {source.label}</button>)}
      <button type="button" className="btn primary" onClick={() => setEditing({})}>+ Add secret</button>
    </>}>
      <Section hint="Your own tokens for this workspace. Bots hold a placeholder; the gateway swaps in the value only on requests to the hosts you name, so the token never enters a VM.">
        {error && <p className="error" role="alert">{error}</p>}
        <List columns="minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.2fr) auto" empty={empty}>
          {(secrets ?? []).map((secret) => {
            const blocked = secret.hiddenFromBots ? [] : blockedHosts(secret.hosts, allow);
            return (
              <ListRow
                key={secret.name}
                actions={<>
                  <SecretSwitches secret={secret}
                    onHidden={(on) => on ? void toggle(api.setSecretBots(house, secret.name, false), `${secret.name} hidden from bots`) : showToBots(secret)}
                    onScouts={(on) => void toggle(api.setSecretScouts(house, secret.name, on), on ? `Scouts may use ${secret.name}` : `Scouts may no longer use ${secret.name}`)} />
                  <span className="row-edit"><RowActions onEdit={() => setEditing({ secret })} onRemove={() => remove(secret)} /></span>
                </>}
              >
                <Cell lines>
                  <span className="strong ellipsis">{secret.name}</span>
                  {secret.note && <span className="muted ellipsis" title={secret.note}>{secret.note}</span>}
                  {secret.source ? <SourceLine source={secret.source} /> : <CredentialLine credential={secret.credential} />}
                  {credentialDates(secret.createdAt, secret.updatedAt) && <span className="faint">{credentialDates(secret.createdAt, secret.updatedAt)}</span>}
                </Cell>
                <Cell label="Who gets it" lines>
                  <span className="mono ellipsis">{secret.env}</span>
                  <span className="faint">{secret.hiddenFromBots ? "hidden from bots" : "every bot"}{secret.scouts === "on" ? " · scouts may use it" : ""}</span>
                </Cell>
                <Cell label="Sent to" lines>
                  <HostsLine hosts={secret.hosts} />
                  {blocked.length > 0 ? (
                    <span className="hint danger secret-blocked">
                      <TriangleAlert size={13} strokeWidth={2} aria-hidden />
                      {blocked.length === secret.hosts.length ? "Not allowed in " : `${blocked.length} not allowed in `}
                      <Link href={workspacePath(house, "network")} className="text-link">Network</Link>
                      <span aria-hidden>·</span>
                      <button type="button" className="text-btn plain text-link" onClick={() => allowHosts(secret, blocked)}>Allow</button>
                    </span>
                  ) : (
                    <span className="faint">in {secret.header === DEFAULT_SECRET_HEADER ? "Authorization" : <span className="mono">{secret.header}</span>}</span>
                  )}
                </Cell>
              </ListRow>
            );
          })}
        </List>
      </Section>
      {sourcesError && (
        <p className="hint danger" role="alert">
          {sourcesError}{" "}
          <button type="button" className="text-btn plain text-link" onClick={() => void load()}>Try again</button>
        </p>
      )}
      <SourceAccountsSection sources={sources} onRemove={removeAccount} />
      {fromSource && (
        <SourceSecretDialog
          house={house}
          source={sources.find((each) => each.id === fromSource.id) ?? fromSource}
          opened={fromSource.revision}
          reloadSources={async () => { await api.secretSources(house).then(setSources, () => undefined); }}
          allow={allow}
          taken={(secrets ?? []).map(({ name }) => name)}
          noteMax={noteMax}
          reservedEnv={reservedEnv}
          onClose={() => setFromSource(undefined)}
          saved={async (name, paused) => { notify(paused ?? `Secret ${name} added`, paused !== undefined); await load(); }}
        />
      )}
      {editing && (
        <SecretDialog
          house={house}
          allow={allow}
          taken={(secrets ?? []).map(({ name }) => name)}
          noteMax={noteMax}
          reservedEnv={reservedEnv}
          secret={editing.secret}
          preset={editing.preset}
          onClose={() => setEditing(undefined)}
          save={(name, fields) => (editing.secret ? saveEdit(name, fields) : save(api.addSecret(house, name, fields), `Secret ${name} added`))}
        />
      )}
      {dialog.element}
    </Page>
  );
}

/**
 * A secret's two switches on its row, each named for what it is on, its state its `aria-checked`: the words never say
 * the opposite of the state (QA M2). "Scouts may use" only where scouts can use secrets at all.
 */
export function SecretSwitches({ secret, onHidden, onScouts }: { secret: Pick<SecretView, "hiddenFromBots" | "scouts">; onHidden: (on: boolean) => void; onScouts: (on: boolean) => void }) {
  return (
    <span className="secret-switches">
      <Switch label="Hidden from bots" on={secret.hiddenFromBots} onChange={onHidden} />
      {secret.scouts !== "unavailable" && <Switch label="Scouts may use" on={secret.scouts === "on"} onChange={onScouts} />}
    </span>
  );
}

/**
 * A write, then what it came to said once (`savedWords`), before `load` reads the list again (a slow read never holds
 * it back): its warning or `done`, with what `more` adds of its answer. A refusal (nothing saved) throws, after the read.
 */
export async function saveAndSay(write: Promise<unknown>, done: string, { notify, load, more }: { notify: Notify; load: () => Promise<unknown>; more?: (answer: unknown) => string | undefined }): Promise<void> {
  try {
    let extra: string | undefined;
    const warning = await written(write.then((answer) => { extra = more?.(answer); return answer; }));
    notify(...savedWords(warning, done, extra));
  } finally {
    await load();
  }
}

/** What an edit that turned "Scouts may use" off adds to what its save says. */
export const SCOUTS_OFF = "Scouts may no longer use it: its hosts, header or variable changed, which turns “Scouts may use” off. Turn it on again if they should.";

/**
 * What a save says, once: its warning (a paused workspace, saved but not applied) or `done`, then `extra` (Scouts may
 * use turned off); a warning when either is there.
 */
export function savedWords(warning: string | undefined, done: string, extra?: string): [string, boolean] {
  const first = warning ?? done;
  return [extra ? `${/[.!?]$/.test(first) ? first : `${first}.`} ${extra}` : first, warning !== undefined || extra !== undefined];
}

/** What removing `account` of `source` carries: the workspace's revision and the account's version, as `source` lists them. */
export function sourceAccountSeen(source: SourceSummary, account: string): { revision: string; version: string } {
  return { revision: source.revision, version: source.accounts.find((each) => each.id === account)?.version ?? "" };
}

/**
 * What the form saves: a value only when one is typed (an edit keeps the saved one otherwise); a new secret's audience
 * and "Scouts may use" with it, in the same request (an edit's are its row's switches).
 */
export function secretFieldsOf(form: { editing: boolean; value: string; hosts: string[]; env: string; header: string; note: string; hidden: boolean; scouts: boolean; /** Its variable changed on a secret an old scout is tied to, said in the form. */ confirmTied?: boolean }): SecretFields {
  return { ...(form.editing && !form.value.trim() ? {} : { value: form.value.trim() }), hosts: form.hosts, env: form.env.trim(), header: form.header.trim() || null, note: form.note.trim() || null,
    ...(form.editing ? (form.confirmTied ? { confirm: "old-scouts" as const } : {}) : { ...(form.hidden ? { hidden: true } : {}), ...(form.scouts ? { scouts: true } : {}) }) };
}

/** No preset: the form starts empty. */
const CUSTOM = "";
/** What a preset's tokens start with, as the value's placeholder. */
const VALUE_HINTS: Record<string, string> = { github: "ghp_…", npm: "npm_…", huggingface: "hf_…" };

/**
 * A secret's form: a preset (new ones) fills its hosts and variable; then its name, variable, value and hosts;
 * a new one's audience (hidden from bots or not) and whether scouts may use it; a note, and the header under «Advanced».
 * Gateway rules update immediately; placeholder variables refresh at the next VM start.
 */
export function SecretDialog({ house, allow, taken = [], noteMax, reservedEnv = [], secret, preset: initialPreset, onClose, save }: { house: string; /** The workspace's network, to flag hosts bots cannot reach. */ allow?: AllowView[]; /** The names already in use. */ taken?: string[]; noteMax?: number; /** `MeView.reservedEnv`. */ reservedEnv?: readonly string[]; secret?: SecretView; /** A new one's preset, chosen from the empty list. */ preset?: string; onClose: () => void; save: (name: string, fields: SecretFields) => Promise<void> }) {
  const start = SECRET_PRESETS.find(({ id }) => id === initialPreset);
  const [preset, setPreset] = useState(start?.id ?? CUSTOM);
  const [name, setName] = useState(secret?.name ?? start?.id ?? "");
  // Write-only: an edit starts empty; a value typed in replaces the saved one, none keeps it.
  const [value, setValue] = useState("");
  const [hosts, setHosts] = useState(secret?.hosts.join(", ") ?? start?.hosts.join(", ") ?? "");
  const [env, setEnv] = useState(secret?.env ?? start?.env ?? "");
  const [header, setHeader] = useState(secret?.header ?? DEFAULT_SECRET_HEADER);
  const [note, setNote] = useState(secret?.note ?? "");
  // A new secret's audience and "Scouts may use", chosen here and written with it; an existing one's switches are on its row.
  const [hideNew, setHideNew] = useState(false);
  const [scoutsNew, setScoutsNew] = useState(false);
  const hidden = secret ? secret.hiddenFromBots : hideNew;
  const choose = (chosen: string) => {
    setPreset(chosen);
    const found = SECRET_PRESETS.find(({ id }) => id === chosen);
    if (!found) return;
    setHosts(found.hosts.join(", "));
    setEnv(found.env);
    if (!name || SECRET_PRESETS.some(({ id }) => id === name)) setName(found.id);
  };
  const envError = env && envProblem(env.trim(), reservedEnv);
  const hostList = hostsOf(hosts);
  const nameError = !secret && taken.includes(name.trim()) ? `${name.trim()} already exists in ${house}.` : undefined;
  const blocked = allow && !hidden ? blockedHosts(hostList, allow) : [];
  // A kept value goes only where it went: a host added takes the value again (the server refuses it too). A source's
  // secret has no value anyone typed: its source's goes only where both it and the secret name.
  const sourced = secret?.source;
  const moved = secret !== undefined && !sourced && !value.trim() && secretMoves(secret.hosts.flatMap((host) => { const found = secretHost(host); return "problem" in found ? [] : [found]; }), hostList);
  const placeholder = secretPlaceholder(name.trim() || "name");
  // Its variable changed on a secret an old scout is tied to: said here, and saving it is the owner's confirmation.
  const tied = secret?.oldScoutTies?.length && env.trim() !== secret.env ? `${oldScoutSecretWords(house, secret.name, secret.oldScoutTies)} Its variable may then clash there.` : undefined;
  const variableField = <TextField label="Variable" mono value={env} onChange={setEnv} placeholder="GITHUB_TOKEN" error={envError || undefined} warning={tied} hint={hidden ? "Where a scout allowed to use it finds it." : "Where bots find it."} />;
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: secret ? `Edit secret ${secret.name}` : "Add secret",
        wide: true,
        confirmLabel: secret ? "Save" : "Add secret",
        onConfirm: async () => {
          if (nameError) throw new Error(nameError);
          if (envError) throw new Error(`Variable: ${envError}`);
          if (moved) throw new Error(`${SECRET_MOVED}.`);
          await save(name.trim(), secretFieldsOf({ editing: !!secret, value, hosts: hostList, env, header, note, hidden: hideNew, scouts: scoutsNew, confirmTied: !!tied }));
        },
        children: (
          <>
            {!secret && (
              <div className="field">
                <span className="field-label">Start from</span>
                <div className="segmented wide" role="group" aria-label="Start from">
                  {[{ id: CUSTOM, label: "Custom" }, ...SECRET_PRESETS].map(({ id, label }) => (
                    <button key={id} type="button" aria-pressed={preset === id} onClick={() => choose(id)}>{label}</button>
                  ))}
                </div>
              </div>
            )}
            {secret ? variableField : (
              <FormGrid>
                <TextField label="Name" mono value={name} onChange={setName} placeholder="github" error={nameError} />
                {variableField}
              </FormGrid>
            )}
            {sourced ? (
              <p className="check-note info">
                <ArrowRightLeft size={14} strokeWidth={2} aria-hidden />
                <span>Its value comes from {sourced.label}, account {sourced.accountLabel ?? sourced.account}. To use your own token instead, remove it and add it again.</span>
              </p>
            ) : <TextField label={secret ? "New value" : "Value"} mono type="password" value={value} onChange={setValue}
              placeholder={secret ? `Saved: ${credentialWords(secret.credential)}` : VALUE_HINTS[preset] ?? "The token"}
              error={moved ? `${SECRET_MOVED}.` : undefined}
              hint={secret ? "Leave empty to keep the current one while it goes to the same hosts; adding a host takes the value again (removing one doesn't). Household never shows a saved value: keep your own copy." : "Household never shows it again: keep your own copy."} />}
            <TextField label="Hosts" mono value={hosts} onChange={setHosts} placeholder="github.com, api.github.com" hint="Exact hosts, comma-separated."
              warning={blocked.length > 0 && <>Not allowed in Network: {blocked.join(", ")}. Bots cannot reach {blocked.length === 1 ? "it" : "them"} until you allow {blocked.length === 1 ? "it" : "them"}.</>} />
            {!secret && (
              <SwitchList label="Who gets it" on={[...(hideNew ? ["hidden"] : []), ...(scoutsNew ? ["scouts"] : [])]} onToggle={(which) => (which === "hidden" ? setHideNew(!hideNew) : setScoutsNew(!scoutsNew))} options={[
                { value: "hidden", label: "Hide from bots", description: "No bot or sideworker ever gets it, not even as a placeholder." },
                { value: "scouts", label: "Scouts may use", description: "A bot may name it for a scout on a Run card you approve; the scout gets it filled in on its hosts. Whether bots get it stays as set above." },
              ]} />
            )}
            <TextField label="Note" hint="Only you see this." value={note} onChange={setNote} maxLength={noteMax} />
            <details className="field-help disclosure">
              <summary>
                <ChevronRight size={14} aria-hidden className="field-help-chevron" />
                Advanced
              </summary>
              <TextField label="Header" mono value={header} onChange={setHeader} hint="Where the gateway swaps the placeholder for the value, Basic credentials included." />
            </details>
            <p className="check-note info">
              <ArrowRightLeft size={14} strokeWidth={2} aria-hidden />
              {hidden ? (
                <span>Hidden from bots: no bot or sideworker gets it, not even as a placeholder. A scout gets it only if you allow scouts to use it, and a bot names it on a Run card you approve.</span>
              ) : (
                <span>
                  Bots get {env.trim() ? <code>{env.trim()}={placeholder}</code> : "a placeholder in its variable"}. On requests to {hostList.length ? <code>{hostList[0]}</code> : "its hosts"}
                  {hostList.length > 1 && ` and ${hostList.length - 1} more`}, the gateway puts the value in its place.
                  {" "}Works right away{(!secret || secret.env !== env.trim()) && <>; {secret ? "the new variable" : "the variable"} reaches bots at their next VM start</>}.
                </span>
              )}
            </p>
          </>
        ),
      }}
    />
  );
}
