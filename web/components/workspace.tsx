import { SecretsPage } from "./secrets";
import { VolumesPage } from "./volumes";
import { ResourcesPage } from "./workspace-resources";
import { WorkspaceConnectors } from "./workspace-connectors";
import { WorkspaceInboxesPage } from "./workspace-inboxes";
import { ScoutsPage } from "./scouts";
import { CapabilitiesPage } from "./capabilities";
import { houseFeatures, inboxesSwitch, previewSwitch } from "../../src/core/house-features";
import { Link } from "./link";
import { WorkspaceFeatureSettings, PreviewReachSettings } from "./workspace-features";
import { WorkspacePreviews } from "./bot-previews";
import { WorkspaceSideworkers } from "./bot-sideworkers";
import { SideworkerProfiles } from "./sideworker-profiles";
import { SkillsPage } from "./skills";
import { NETWORK_PRESETS, type NetworkPreset } from "../../src/core/network-presets";
import type { WorkspaceBudget } from "../../src/core/resources";
import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, outOfDate, OUT_OF_DATE, type WorkspaceView, type KeyView, type MeView, type WriteView, type WorkspaceAccountsView } from "../api";
import { workspacePath, navigate, type WorkspaceTab } from "../router";
import { ChannelsPage } from "./channels";
import { ChatPage } from "./chat";
import { useDialog, type DialogSpec } from "./dialog";
import { ChoiceList, SelectField, TextField } from "./fields";
import { accountsLine, outcomeLines, type AccountsOutcome } from "../../src/core/secret-sources";
import { Cluster, Page, Panel, Section, Stack } from "./layout";
import { BotsPage, type Capacity } from "./bots";
import { AddForm, ListSection, written, type SectionProps } from "./section";
import { DeleteWithFilesDialog } from "./delete-dialog";

export interface WorkspacePageProps {
  house: WorkspaceView;
  /** Which of its pages. */
  tab: WorkspaceTab;
  /** On the Chat page: the bot whose conversation is open. */
  bot?: string;
  /** What this Household knows: the harnesses a bot may run, the kinds of channel and their platforms, how long a note may be. */
  known: Pick<MeView, "agents" | "channelKinds" | "platforms" | "noteMax" | "reservedEnv">;
  /** The Household's keys (a bot runs on one). */
  keys: KeyView[];
  /** The host and every workspace's bots: what a new bot's CPU and RAM are weighed against. */
  capacity: Capacity;
  /** Refetches the workspaces after a write. */
  refresh: () => Promise<void>;
  /** A toast: what was done, or a warning. */
  notify: (text: string, warning?: boolean) => void;
  /** The Resources page polled the workspace's budget: shared with the rest of the admin (the sidebar's badge). */
  onBudget?: (house: string, budget: WorkspaceBudget) => void;
}

/** A page of a workspace: its bots; its channels and owners; its network (the domains allowlist); its settings (deleting it). */
export function WorkspacePage({ house, tab, bot, known, keys, capacity, refresh, notify, onBudget }: WorkspacePageProps) {
  const dialog = useDialog();
  const save = async (write: Promise<WriteView>, done: string) => {
    try {
      const warning = await written(write);
      notify(warning ?? done, warning !== undefined);
    } catch (error) {
      // What it named is of a config written since: shown again as it is now (below), the dialog closed, said so.
      if (!outOfDate(error)) throw error;
      notify(OUT_OF_DATE, true);
    } finally {
      await refresh(); // a failed write may have raced another editor's: show what is there
    }
  };
  const props = { house, ask: dialog.open, save };
  return (
    <>
      {tab === "chat" && <ChatPage house={house} bot={bot} notify={notify} refresh={refresh} />}
      {tab === "bots" && <BotsPage {...props} agents={known.agents} keys={keys} capacity={capacity} />}
      {tab === "channels" && <ChannelsPage {...props} kinds={known.channelKinds} platforms={known.platforms} noteMax={known.noteMax} />}
      {tab === "inboxes" && (inboxesSwitch(house)
        ? <WorkspaceInboxesPage key={house.name} house={house} notify={notify} />
        : <Page title="Inboxes"><FeatureOff house={house.name} text="Household checks no sources and brings bots no events. Inboxes you set up and their undelivered events wait." /></Page>)}
      {tab === "connectors" && <WorkspaceConnectors key={house.name} house={house} notify={notify} />}
      {tab === "skills" && <SkillsPage key={house.name} house={house.name} notify={notify} />}
      {tab === "scouts" && <ScoutsPage house={house} agents={known.agents} keys={keys} host={capacity.host} refresh={refresh} notify={notify} />}
      {tab === "capabilities" && <CapabilitiesPage house={house} refresh={refresh} notify={notify} />}
      {tab === "network" && (
        <Page title="Network">
          <AllowlistSection {...props} />
          <TemporaryNetworkSection {...props} />
        </Page>
      )}
      {tab === "sideworkers" && (
        <Page title="Sideworkers">
          {/* Off: only the line saying so; workers and profiles come back with the switch. */}
          {houseFeatures(house).sideworkers ? (
            <>
              <WorkspaceSideworkers house={house} refresh={refresh} />
              <SideworkerProfiles house={house} agents={known.agents} keys={keys} refresh={refresh} notify={notify} />
            </>
          ) : (
            <FeatureOff house={house.name} text="Running sideworkers are paused, and bots cannot start new ones." />
          )}
        </Page>
      )}
      {tab === "previews" && (
        <Page title="Previews">
          {previewSwitch(house) ? (
            <>
              <WorkspacePreviews house={house} />
              <PreviewReachSettings key={JSON.stringify([house.name, house.preview])} house={house} refresh={refresh} notify={notify} />
            </>
          ) : (
            <FeatureOff house={house.name} text="Bots cannot show you web apps from their VMs." />
          )}
        </Page>
      )}
      {tab === "secrets" && <SecretsPage key={house.name} house={house.name} allow={house.allow} noteMax={known.noteMax} reservedEnv={known.reservedEnv} refresh={refresh} notify={notify} />}
      {tab === "volumes" && <VolumesPage key={house.name} house={house} notify={notify} />}
      {tab === "resources" && <ResourcesPage key={house.name} house={house} host={capacity.host} refresh={refresh} notify={notify} onBudget={onBudget && ((budget) => onBudget(house.name, budget))} />}
      {tab === "settings" && (
        <Page title="Settings">
          <WorkspaceFeatureSettings key={JSON.stringify([house.name, house.features, house.preview])} house={house} refresh={refresh} notify={notify} />
          <DeleteSection house={house} ask={dialog.open} refresh={refresh} notify={notify} />
        </Page>
      )}
      {dialog.element}
    </>
  );
}

/** A feature's page while the workspace has it off (reached by its address: the sidebar leaves it out): that, and the way back on. */
export function FeatureOff({ house, text }: { house: string; text: string }) {
  return (
    <div className="bot-off" role="status">
      <span className="bot-state"><span className="dot off" /> Off</span>
      <span className="bot-off-text">{text}</span>
      <Link href={workspacePath(house, "settings")} className="btn small">Turn on in Settings</Link>
    </div>
  );
}

// `*`, `*:8080`, `*:*`: any public host (core's `isWholeInternet`).
const WHOLE_INTERNET = /^\*(?::(?:\d+|\*))?$/;

/**
 * The confirmation for adding `host`: a whole-internet entry gets a warning whose safe choice (Cancel) is the
 * primary, focused one; any other host the plain confirmation.
 */
export function allowDialog(house: string, host: string, onConfirm: () => Promise<void>): DialogSpec {
  if (!WHOLE_INTERNET.test(host)) {
    return { title: `Allow ${host}?`, body: `Bots in ${house} will be able to reach this host.`, confirmLabel: "Allow", onConfirm };
  }
  const port = host.split(":")[1];
  const where = port === "*" ? "on any port" : `on port ${port ?? 443}`;
  return {
    title: `Open the whole internet to bots in ${house}?`,
    body: `Bots can reach any public host ${where}; one tricked by a web page or a forwarded message can send what it read anywhere. Your local network and the machine Workspace runs on stay closed.`,
    confirmLabel: "I understand the risk",
    danger: true,
    safe: true,
    onConfirm,
  };
}

/** The preview is exactly the batch submitted; presets have no persistent identity or policy. */
export function presetDialog(house: string, preset: NetworkPreset, allow: WorkspaceView["allow"], onConfirm: () => Promise<void>): DialogSpec {
  return {
    title: `Allow ${preset.label}?`,
    body: `Bots in ${house} get full access to these hosts, uploads included. Port 443 unless shown.`,
    children: <Stack gap={3}>
      <ul>{preset.hosts.map((host) => <li key={host}><code>{host}</code>{allow.some((entry) => entry.host === host) ? " · already listed" : ""}</li>)}</ul>
      <p>{preset.note}</p>
    </Stack>,
    confirmLabel: "Add hosts", onConfirm,
  };
}

/** The hosts the workspace's bots may reach: its own, and those its bots' harnesses bring (not removable here). */
export function AllowlistSection({ house, ask, save }: SectionProps) {
  const [entry, setEntry] = useState("");
  return (
    <ListSection
      title="Domains allowlist"
      width="narrow"
      hint='Hosts bots in this workspace can reach. “By harness” ones are needed by the harness itself.'
      form={
        <Stack gap={3}>
          <div className="network-add">
            <AddForm
              addLabel="Add host"
              ready={entry.trim() !== ""}
              onAdd={() => {
                const host = entry.trim().toLowerCase();
                // A grant from chat may be listed on purpose: it then becomes the owner's own entry.
                if (house.allow.some((allowed) => !allowed.granted && allowed.host === host.replace(/:443$/, ""))) throw new Error(`${host} is already reachable`);
                ask(
                  allowDialog(house.name, host, async () => {
                    await save(api.allowHost(house.name, host), `${host} added to the allowlist`);
                    setEntry("");
                  }),
                );
              }}
            >
              <TextField label="Host" hideLabel mono value={entry} onChange={setEntry} placeholder="example.com" />
            </AddForm>
            {/* A preset opens its review at once: the hosts it adds, before anything is added. */}
            <SelectField
              label="Add from a preset"
              hideLabel
              value=""
              onChange={(id) => {
                const preset = NETWORK_PRESETS.find((each) => each.id === id);
                if (preset) ask(presetDialog(house.name, preset, house.allow, () => save(api.allowHosts(house.name, preset.hosts), `${preset.label} hosts added`)));
              }}
              options={[{ value: "", label: "Add from a preset…", disabled: true }, ...NETWORK_PRESETS.map(({ id, label }) => ({ value: id, label }))]}
            />
          </div>
          <details className="network-format">
            <summary>Domain formats</summary>
            <dl>
              <dt><code>example.com</code></dt><dd>one host on TCP port 443 (HTTPS) by default</dd>
              <dt><code>example.com:80</code></dt><dd>HTTP; <code>example.com:22</code> — SSH</dd>
              <dt><code>example.com:8443</code></dt><dd>another specific TCP port</dd>
              <dt><code>*.example.com</code></dt><dd>subdomains only</dd>
              <dt><code>*</code></dt><dd>any public host. Use only when unrestricted access is intended</dd>
            </dl>
          </details>
        </Stack>
      }
      empty="No hosts."
      items={house.allow.map(({ host, byAgent, bySecret, granted }) => ({
        key: host,
        label: host,
        mono: true,
        ...(granted ? { sub: "approved in chat · public addresses only" } : {}),
        ...(byAgent ? { tag: "by harness" } : bySecret ? { tag: `secret ${bySecret}` } : {}),
        ...(WHOLE_INTERNET.test(host) ? { warning: "whole internet" } : {}),
      }))}
      onRemove={(host) =>
        ask({
          title: `Remove ${host}?`,
          body: `Bots in ${house.name} will be denied this host.`,
          confirmLabel: "Remove",
          danger: true,
          onConfirm: () => save(api.disallowHost(house.name, host), `${host} removed`),
        })
      }
    />
  );
}

/** Short grants keep their deadline visible and are revoked independently of permanent domains. */
export function TemporaryNetworkSection({ house, ask, save }: SectionProps) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const grants = (house.temporary ?? []).filter(({ expiresAt }) => expiresAt > now);
  const petName = (pet: string) => house.pets.find(({ name }) => name === pet)?.display ?? pet;
  return <ListSection
    title="Temporary access"
    width="narrow"
    hint="Granted in chat: one host and port, for one bot, at the addresses shown, for 15 minutes."
    empty="No temporary grants."
    removeLabel="Revoke"
    items={grants.map(({ domain, port = 443, pet, addresses = [], reason, expiresAt }) => ({
      key: `${pet}/${domain}:${port}`, label: `${domain}:${port}`, mono: true,
      sub: `${petName(pet)} · ${Math.max(0, Math.ceil((expiresAt - now) / 60_000))} min left · until ${new Date(expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}${addresses.length ? ` · ${addresses.join(", ")}` : ""}`,
      note: reason,
    }))}
    onRemove={(key) => {
      const grant = grants.find(({ pet, domain, port = 443 }) => `${pet}/${domain}:${port}` === key);
      if (grant) ask(revokeTemporaryDialog(house.name, grant.pet, petName(grant.pet), grant.domain, grant.port ?? 443, save));
    }}
  />;
}

/** Revoke only the grant the owner selected: one bot's, to one host and TCP port. */
export function revokeTemporaryDialog(house: string, pet: string, shown: string, domain: string, port: number, save: SectionProps["save"]): DialogSpec {
  const endpoint = `${domain}:${port}`;
  return {
    title: `Revoke ${endpoint}?`, body: `${shown} in ${house} loses access to ${endpoint} now.`,
    confirmLabel: "Revoke", danger: true,
    onConfirm: () => save(api.revokeTemporary(house, pet, domain, port), `Temporary access to ${endpoint} revoked`),
  };
}

interface DeleteProps extends Omit<WorkspacePageProps, "tab" | "bot" | "known" | "keys" | "capacity"> {
  ask: (spec: DialogSpec) => void;
}

function DeleteSection({ house, refresh, notify }: DeleteProps) {
  const [deleting, setDeleting] = useState(false);
  const remove = () => setDeleting(true);
  return (
    <Section>
      <Panel>
        <Cluster gap={4} justify="between">
          <div className="grow">
            <Stack gap={1}>
              <span className="strong">Delete workspace</span>
              <span className="hint">Deletes its bots with their VMs, memory and scheduled tasks. Their files are archived or deleted, as you choose.</span>
            </Stack>
          </div>
          <button className="btn danger small" onClick={remove}>
            Delete
          </button>
        </Cluster>
      </Panel>
      {deleting && <DeleteWorkspaceDialog house={house} onClose={() => setDeleting(false)} onDeleted={async (warning) => {
        navigate("/");
        await refresh();
        notify(warning ?? `Workspace ${house.name} deleted`, warning !== undefined);
      }} />}
    </Section>
  );
}

/**
 * A workspace deletion's refusal as the dialog says it: its words already say what was done (once, as the daemon formats
 * it); only what is left of its accounts is added from the outcome.
 */
export function deletionError(error: unknown): unknown {
  const outcome = refusalOutcome(error);
  const left = outcome ? outcomeLines(outcome).find((line) => line.startsWith("left: ")) : undefined;
  // A removal attempted (done, failed or uncertain): the consent it carried is spent, so trying again starts from a
  // fresh review.
  const again = spentConsent(outcome) ? " Its accounts are read again: review them before trying again." : "";
  return left || again ? new Error(`${error instanceof Error ? error.message : ""}.${left ? ` ${left[0]!.toUpperCase()}${left.slice(1)}.` : ""}${again}`) : error;
}

/** Whether a refusal's outcome shows a removal was attempted (removed, failed or uncertain): its consent is spent then. */
const spentConsent = (outcome: AccountsOutcome | undefined): boolean => Boolean(outcome && (outcome.removed.length || outcome.failed || outcome.uncertain?.length));

/** What a workspace deletion's refusal did, as its data says (`AccountsOutcome`). */
const refusalOutcome = (error: unknown): AccountsOutcome | undefined => (error instanceof ApiError ? (error.data as { outcome?: AccountsOutcome } | undefined)?.outcome : undefined);

/**
 * Deleting a workspace: one choice for all its bots' files, keeping them (archived) preselected; and while a credential
 * source (a GitHub App) has accounts in it, what becomes of them, chosen deliberately: removed first (exactly those
 * listed), or kept as orphans (a workspace of its name can't be created until they are pruned). It can be confirmed only
 * once its accounts were read for the very workspace this page shows (its revision), and the deletion is bound to it.
 */
export function DeleteWorkspaceDialog({ house, onClose, onDeleted }: { house: WorkspaceView; onClose: () => void; onDeleted: (warning: string | undefined) => Promise<void> }) {
  // The workspace as the dialog opened on it (its name, its revision, its bots): fixed; a page refreshed meanwhile for
  // another workspace of the name ends the dialog rather than move what it deletes.
  const [pinned] = useState(() => ({ name: house.name, revision: house.revision, pets: house.pets.map((pet) => pet.display) }));
  const evicted = pinned.pets;
  const [view, setView] = useState<WorkspaceAccountsView | undefined>();
  const [failed, setFailed] = useState<string>();
  const [accounts, setAccounts] = useState<"" | "remove" | "keep">("");
  // Read when it opens, and again once a refusal spent its consent (accounts removed already): a fresh review.
  const [reads, setReads] = useState(0);
  useEffect(() => { void api.workspaceAccounts(pinned.name).then(setView, (error: Error) => setFailed(error.message)); }, [pinned.name, reads]);
  const { blocked, more, choice } = deleteWorkspaceState(pinned, view, failed, accounts, setAccounts, house);
  return <DeleteWithFilesDialog
    plural
    title={`Delete workspace ${pinned.name}?`}
    body={`${evicted.length > 0 ? `Deletes ${evicted.join(", ")}: their` : "Its bots'"} VMs and Docker disks, memory, scheduled tasks, queued messages and pending approvals go, so bots added later under their names start empty.`}
    confirmLabel="Delete workspace"
    more={more}
    blocked={blocked}
    onClose={onClose}
    onConfirm={async (files) => {
      if (blocked || !view) throw new Error("Its credential source accounts are not read yet.");
      try {
        return await onDeleted(await written(api.deleteWorkspace(pinned.name, files, view, choice)));
      } catch (error) {
        if (spentConsent(refusalOutcome(error))) { setView(undefined); setAccounts(""); setReads((n) => n + 1); }
        throw deletionError(error);
      }
    }}
  />;
}

/**
 * What the delete dialog of `house` may do now, given its accounts' view (`view`, or why it could not be read): blocked
 * while it loads, failed, or was read for another workspace of the name than the page's (another revision); with
 * accounts, blocked until the owner chose what becomes of them (with sources that can't be listed, only keeping them).
 */
export function deleteWorkspaceState(house: Pick<WorkspaceView, "name" | "revision">, view: WorkspaceAccountsView | undefined, failed: string | undefined, accounts: "" | "remove" | "keep", choose: (value: "" | "remove" | "keep") => void, now: Pick<WorkspaceView, "name" | "revision"> = house): { blocked: boolean; more: ReactNode; choice?: "remove" | "keep" } {
  if (now.name !== house.name || now.revision !== house.revision) return { blocked: true, more: <p className="error" role="alert">Workspace {house.name} changed while this dialog was open (deleted or made again): close it, and look again.</p> };
  if (failed) return { blocked: true, more: <p className="error" role="alert">Its credential source accounts could not be read: {failed}. Nothing can be deleted until they are.</p> };
  if (!view) return { blocked: true, more: <p className="hint">Reading its credential source accounts…</p> };
  if (house.revision === undefined || view.revision !== house.revision) return { blocked: true, more: <p className="error" role="alert">Workspace {house.name} was deleted or made again since this page was loaded: reload the page, and look again.</p> };
  const held = view.sources.filter((each) => each.accounts.length);
  const count = held.reduce((sum, each) => sum + each.accounts.length, 0);
  if (!held.length && !view.unknown.length) return { blocked: false, more: undefined };
  const options = [
    ...(view.unknown.length ? [] : [{ value: "remove", label: `Remove its ${count} account${count === 1 ? "" : "s"}, then delete`, description: "What their plugins keep for them (a private key, say) is deleted first; the workspace goes only once none is left." }]),
    { value: "keep", label: "Delete anyway, keep them as orphans", description: "They stay, listed under Plugins, until you delete them there; a workspace of this name can't be created meanwhile." },
  ];
  const choice = accounts === "" || (accounts === "remove" && view.unknown.length) ? undefined : accounts;
  return {
    blocked: choice === undefined,
    choice,
    more: (
      <>
        <p className="hint danger">Credential source accounts of this workspace: {accountsLine({ sources: held, unknown: view.unknown })}.</p>
        {view.unknown.length > 0 && <p className="hint">{view.unknown.map((each) => `${each.label}'s can't be listed now (${each.why})`).join("; ")}: turn {view.unknown.length === 1 ? "its plugin" : "their plugins"} on to remove them first, or delete the workspace keeping them as orphans.</p>}
        <ChoiceList label="Its accounts" value={accounts} onChange={(value) => choose(value as "remove" | "keep")} options={options} />
      </>
    ),
  };
}
