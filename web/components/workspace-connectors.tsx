import { CONNECTOR_ACCESS_OPTIONS, connectorAccessWords, connectorWritePolicy, type ConnectorWritePolicy } from "../../src/core/connector-write-policy";
import { mailWritePolicy } from "../../src/core/mail-connectors";
import { MailSetup, mailAccessWords, mailInput, mailPermissions, mailNotices, useMailConnections, type MailNotice } from "./mail-connectors";
import type { MailConnectionView } from "../api";
import { MicrosoftSetup, microsoftAccessWords, useMicrosoftConnections } from "./microsoft-connectors";
import type { MicrosoftConnectionView } from "../api";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type ConnectorSummary, type SlackConnectionView, type WorkspaceView } from "../api";
import { SlackSetup, slackAccessWords, useSlackConnections } from "./slack-connectors";
import { WhatsAppSettings, WhatsAppSetup, whatsappAccessWords, whatsappLinkWords, useWhatsAppConnections } from "./whatsapp-connectors";
import type { WhatsAppConnectionView } from "../api";
import { workspacePath, redirect } from "../router";
import { Dialog, useDialog } from "./dialog";
import { ChoiceList, SwitchList } from "./fields";
import { sharable } from "./connector-bots";
import { Cell, List, ListRow, Page, Section } from "./layout";
import { relative } from "./bot-crons";
import { ConnectFlow } from "./connect-flow";
import type { ConnectorAccount } from "../../src/core/connectors";

/** What can be connected: the first step of Add connector, and an account's mark and name in the list. */
export const CONNECTOR_TYPES = [{ id: "mail", label: "Email", description: "Any mailbox over IMAP and SMTP: read, organize and send with your OK.", mark: "@" }, { id: "slack", label: "Slack", description: "Search and read conversations, as you.", mark: "S" }, { id: "microsoft", label: "Microsoft To Do", description: "Lists, tasks and checklists.", mark: "M" }, { id: "whatsapp", label: "WhatsApp", description: "Read chats and send messages, as a linked device. Pair with a QR code.", mark: "W" }] as const;
type ConnectorType = (typeof CONNECTOR_TYPES)[number]["id"];
const toggle = <T extends string>(values: T[], value: T) => (values.includes(value) ? values.filter((v) => v !== value) : [...values, value]);

/** A provider's mark, in the square the lists use for things that are not bots (a plugin's kind: its label's first letter). */
function ConnectorMark({ type, mark }: { type?: ConnectorType; mark?: string }) {
  return (
    <span className="avatar task connector-mark" aria-hidden>
      {mark ?? CONNECTOR_TYPES.find((t) => t.id === type)?.mark}
    </span>
  );
}

/** A plugin's kind's mark: its label's first letter. */
const pluginMark = (kind: Pick<ConnectorSummary, "label" | "kind">) => (kind.label.trim()[0] ?? kind.kind[0] ?? "?").toUpperCase();

/** The kinds of connector not working now, one alert each with why (`ConnectorSummary.trouble`); nothing for the others. */
export function ConnectorTrouble({ kinds }: { kinds: readonly ConnectorSummary[] }) {
  return (
    <>
      {kinds.filter((kind) => kind.trouble).map((kind) => (
        <p key={kind.kind} className="error" role="alert">
          {kind.label} isn't working right now: {kind.trouble}. Household tries it again at its next reload; its log says what failed.
        </p>
      ))}
    </>
  );
}

/**
 * A workspace's Connectors page: the outside accounts its bots may read (mailboxes, Slack users, plugins' kinds such as
 * Google), one list, each
 * with its own bot access. Adding one is a dialog: the type, then the provider's own steps.
 */
export function WorkspaceConnectors({ house, notify }: { house: WorkspaceView; notify: (text: string, warning?: boolean) => void }) {
  /** The kinds of connector not working now, each with why: failed on its own, the others carry on. */
  const [troubled, setTroubled] = useState<ConnectorSummary[]>([]);
  /** Plugins' kinds (core's frame, one connect dialog for all): each with its accounts, its flows, what it needs while off. */
  const [plugins, setPlugins] = useState<ConnectorSummary[]>([]);
  const [flowSetup, setFlowSetup] = useState<{ kind: ConnectorSummary; existing?: ConnectorAccount }>();
  const [pluginAccess, setPluginAccess] = useState<{ kind: ConnectorSummary; account: ConnectorAccount }>();
  const refreshSummaries = useCallback(async () => {
    try {
      const kinds = await api.connectorSummaries(house.name);
      setTroubled(kinds.filter((kind) => kind.trouble));
      setPlugins(kinds.filter((kind) => kind.connect === "flows"));
    } catch { setTroubled([]); }
  }, [house.name]);
  const slack = useSlackConnections(house.name);
  const microsoft = useMicrosoftConnections(house.name);
  const mail = useMailConnections(house.name);
  const whatsapp = useWhatsAppConnections(house.name);
  const [setup, setSetup] = useState<{ type?: ConnectorType; slack?: SlackConnectionView; microsoft?: MicrosoftConnectionView; mail?: MailConnectionView; whatsapp?: WhatsAppConnectionView }>();
  const [access, setAccess] = useState<{ slack: SlackConnectionView } | { microsoft: MicrosoftConnectionView } | { mail: MailConnectionView } | { whatsapp: WhatsAppConnectionView }>();
  const dialog = useDialog();
  useEffect(() => {
    // Which kinds are not working, and the plugins' kinds with their accounts: Household's own show their own views.
    void refreshSummaries();
  }, [house.name, refreshSummaries]);
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    // Back from a plugin's kind's sign-in page (core's callback): said once, the marker dropped.
    const connected = query.get("connected");
    if (connected && /^[a-z][a-z0-9]{1,30}$/.test(connected)) {
      notify("Account connected");
      redirect(workspacePath(house.name, "connectors"));
    }
  }, [house.name, notify]);
  const loaded = slack.connections !== undefined && microsoft.connections !== undefined && mail.connections !== undefined && (whatsapp.connections !== undefined || !!whatsapp.error);
  const disconnectSlack = (c: SlackConnectionView) =>
    dialog.open({
      title: `Disconnect ${c.team}?`,
      body: "Its bots lose access right away, reads in progress included. What they already read stays in their history and backups.",
      children: <p className="hint">The token is removed from this host and revoked at Slack.</p>,
      confirmLabel: "Disconnect",
      danger: true,
      onConfirm: async () => {
        await api.disconnectSlack(house.name, c.id);
        await slack.refresh();
        notify(`Slack ${c.team} disconnected`);
      },
    });
  const disconnectMicrosoft = (c: MicrosoftConnectionView) => dialog.open({
    title: `Disconnect ${c.account}?`,
    body: "Its bots lose access right away. The credentials are removed from this host. What bots already read stays in their history and backups. This does not revoke Microsoft's account-wide app consent.",
    confirmLabel: "Disconnect", danger: true,
    onConfirm: async () => { await api.disconnectMicrosoft(house.name, c.id); await microsoft.refresh(); notify(`${c.account} disconnected`); },
  });
  const disconnectMail = (c: MailConnectionView) => dialog.open({
    title: `Disconnect ${c.email}?`,
    body: "Its bots lose access right away and the password is removed from this computer. Emails waiting for your approval are cancelled; one already on its way can't be recalled. What bots already read stays in their history and backups.",
    confirmLabel: "Disconnect", danger: true,
    onConfirm: async () => { await api.disconnectMail(house.name, c.id); await mail.refresh(); notify(`${c.email} disconnected`); },
  });
  const disconnectWhatsApp = (c: WhatsAppConnectionView) => dialog.open({
    title: `Disconnect ${c.name}?`,
    body: "Its bots lose access right away. Household unlinks itself from the phone and deletes its keys and the chats and messages it kept. What bots already read stays in their history and backups.",
    confirmLabel: "Disconnect", danger: true,
    onConfirm: async () => { await api.disconnectWhatsApp(house.name, c.id); await whatsapp.refresh(); notify(`WhatsApp ${c.name} disconnected`); },
  });
  const disconnectPlugin = (kind: ConnectorSummary, account: ConnectorAccount) => dialog.open({
    title: `Disconnect ${account.account}?`,
    body: `Its bots lose access right away, and what waits for your approval on it is cancelled. ${kind.label}'s sign-in is removed from this computer. What bots already read stays in their history and backups.`,
    confirmLabel: "Disconnect", danger: true,
    onConfirm: async () => { await api.disconnectConnection(house.name, kind.kind, account.id); await refreshSummaries(); notify(`${account.account} disconnected`); },
  });
  const botTitle = (name: string) => house.pets.find((p) => p.name === name)?.title ?? name;
  const waiting = (c: MailConnectionView) => (mail.sends ?? []).filter((s) => s.connection === c.id && s.state === "pending").length;
  const failed = [mail.error && { what: "Mail", message: mail.error, retry: mail.refresh },microsoft.error && { what: "Microsoft", message: microsoft.error, retry: microsoft.refresh }, slack.error && { what: "Slack", message: slack.error, retry: slack.refresh }, whatsapp.error && { what: "WhatsApp", message: whatsapp.error, retry: whatsapp.refresh }].filter(Boolean) as { what: string; message: string; retry: () => Promise<void> }[];
  return (
    <Page
      title="Connectors"
      actions={
        <button className="btn primary" onClick={() => setSetup({})}>
          + Add connector
        </button>
      }
    >
      <Section
        hint={
          <>
            Connect accounts for this workspace's bots. Each account has its own bot access and Read only, Ask me first or Full access permissions. Tokens stay on this host; what a bot reads goes to its AI provider and chat.
          </>
        }
      >
        <ConnectorTrouble kinds={troubled} />
        {failed.map(({ what, message, retry }) => (
          <p key={what} className="error" role="alert">
            {what}: {message}{" "}
            <button className="text-btn plain" onClick={() => void retry()}>
              Retry
            </button>
          </p>
        ))}
        <List columns="minmax(0, 1fr) minmax(0, 180px) auto" empty={loaded ? "Nothing connected yet. Add an email, Google, Slack, Microsoft To Do or WhatsApp account and choose which bots may use it." : failed.length ? undefined : "Loading…"}>
          {(mail.connections ?? []).map((c) => (
            <ConnectionRow key={c.id} house={house} type="mail" title={<span className="strong connector-email">{c.email}</span>}
              sub={`${c.title} · ${mailAccessWords(c)}`} connection={{ ...c, needsReconnect: false }} notices={mailNotices(mail.sends ?? [], c.id, botTitle)}
              onAccess={() => setAccess({ mail: c })} edit="Settings" onEdit={() => setSetup({ type: "mail", mail: c })} onDisconnect={() => disconnectMail(c)} />
          ))}
          {(microsoft.connections ?? []).map(c => (
            <ConnectionRow key={c.id} house={house} type="microsoft" title={<span className="strong connector-email">{c.account}</span>}
              sub={`Microsoft To Do · ${microsoftAccessWords(c)}`} connection={c}
              onAccess={() => setAccess({ microsoft: c })} onEdit={() => setSetup({ type: "microsoft", microsoft: c })} onDisconnect={() => disconnectMicrosoft(c)} />
          ))}
          {(slack.connections ?? []).map((c) => (
            <ConnectionRow
              key={c.id}
              house={house}
              type="slack"
              title={<span className="strong ellipsis">{c.team} <span className="muted">· {c.user}</span></span>}
              sub={`Slack · ${slackAccessWords(c)}`}
              connection={c}
              onAccess={() => setAccess({ slack: c })}
              onEdit={() => setSetup({ type: "slack", slack: c })}
              onDisconnect={() => disconnectSlack(c)}
            />
          ))}
          {plugins.flatMap((kind) => kind.accounts.map((account) => (
            <ConnectionRow key={`${kind.kind}/${account.id}`} house={house} mark={pluginMark(kind)} title={<span className="strong connector-email">{account.account}</span>}
              sub={`${kind.label} · ${connectorAccessWords(account.access)}${kind.needsPlugin ? ` · ${kind.needsPlugin}` : ""}`} connection={{ pets: account.bots, needsReconnect: account.needsReconnect }}
              state={kind.needsPlugin ? { text: "Needs its plugin", tone: "wait" } : undefined}
              onAccess={() => setPluginAccess({ kind, account })} onEdit={() => setFlowSetup({ kind, existing: account })} onDisconnect={() => disconnectPlugin(kind, account)} />
          )))}
          {(whatsapp.connections ?? []).map(c => (
            <ConnectionRow key={c.id} house={house} type="whatsapp" title={<span className="strong ellipsis">{c.name} <span className="muted">· {c.phone}</span></span>}
              sub={`WhatsApp · ${whatsappAccessWords(c)} · ${c.chats} chats, ${c.messages} messages`} connection={c}
              state={{ text: whatsappLinkWords(c), tone: c.needsReconnect ? "danger" : c.link === "online" ? "idle" : "wait" }}
              access="Settings" onAccess={() => setAccess({ whatsapp: c })} edit="Pair again" onEdit={() => setSetup({ type: "whatsapp", whatsapp: c })} onDisconnect={() => disconnectWhatsApp(c)} />
          ))}
        </List>
      </Section>
      {setup?.type === "mail" && <MailSetup key={setup.mail?.id ?? "new"} house={house.name} existing={setup.mail} options={sharable(house, setup.mail?.pets)} waiting={setup.mail ? waiting(setup.mail) : 0}
        back={setup.mail ? undefined : () => setSetup({})} onClose={() => setSetup(undefined)}
        saved={async () => { await mail.refresh(); notify(setup.mail ? "Mail settings saved" : "Mail connected"); }} />}
      {setup?.type === "whatsapp" && <WhatsAppSetup key={setup.whatsapp?.id ?? "new"} house={house.name} existing={setup.whatsapp} options={sharable(house)}
        back={setup.whatsapp ? undefined : () => setSetup({})} onClose={() => setSetup(undefined)}
        saved={async () => { await whatsapp.refresh(); notify(setup.whatsapp ? "WhatsApp paired again" : "WhatsApp connected"); }} />}
      {access && "whatsapp" in access && <WhatsAppSettings key={access.whatsapp.id} house={house.name} connection={access.whatsapp} options={sharable(house)} onClose={() => setAccess(undefined)}
        saved={async () => { await whatsapp.refresh(); notify("WhatsApp settings saved"); }} />}
      {setup && setup.type !== "mail" && setup.type !== "slack" && setup.type !== "microsoft" && setup.type !== "whatsapp" && <ConnectorSetup onWhatsApp={() => setSetup({ type: "whatsapp" })} onMail={() => setSetup({ type: "mail" })} onMicrosoft={() => setSetup({ type: "microsoft" })} onSlack={() => setSetup({ type: "slack" })} plugins={plugins.filter((kind) => kind.ready)} onPlugin={(kind) => { setSetup(undefined); setFlowSetup({ kind }); }} onClose={() => setSetup(undefined)} />}
      {flowSetup && <ConnectFlow key={`${flowSetup.kind.kind}/${flowSetup.existing?.id ?? "new"}`} house={house} kind={flowSetup.kind}
        existing={flowSetup.existing && { id: flowSetup.existing.id, account: flowSetup.existing.account, services: [], writable: [], bots: flowSetup.existing.bots, access: flowSetup.existing.access, needsReconnect: flowSetup.existing.needsReconnect, ...(flowSetup.existing.fields ? { fields: flowSetup.existing.fields } : {}) }}
        onClose={() => setFlowSetup(undefined)} saved={async (account) => { await refreshSummaries(); notify(`${account} connected`); }} />}
      {pluginAccess && <BotAccess key={`${pluginAccess.kind.kind}/${pluginAccess.account.id}`} house={house} title={pluginAccess.account.account} pets={pluginAccess.account.bots} policy={pluginAccess.account.access}
        body={`${pluginAccess.kind.label}, ${connectorAccessWords(pluginAccess.account.access)}. Changes apply right away; a bot losing access stops at once.`} onClose={() => setPluginAccess(undefined)}
        save={async (pets, writePolicy) => { await api.shareConnection(house.name, pluginAccess.kind.kind, pluginAccess.account.id, pets, writePolicy); await refreshSummaries(); notify("Bot access saved"); }} />}
      {setup?.type === "microsoft" && <MicrosoftSetup key={setup.microsoft?.id ?? "new"} house={house.name} ready={!!microsoft.ready} existing={setup.microsoft}
        options={sharable(house, setup.microsoft?.pets)} back={setup.microsoft ? undefined : () => setSetup({})} onClose={() => setSetup(undefined)}
        saved={async () => { await microsoft.refresh(); notify("Microsoft To Do connected"); }} />}
      {setup?.type === "slack" && (
        <SlackSetup
          key={setup.slack?.id ?? "new"}
          house={house.name}
          existing={setup.slack}
          options={sharable(house)}
          back={setup.slack ? undefined : () => setSetup({})}
          onClose={() => setSetup(undefined)}
          saved={async () => {
            await slack.refresh();
            notify(setup.slack ? `Slack ${setup.slack.team} reconnected` : "Slack connected");
          }}
        />
      )}
      {access && "mail" in access && <BotAccess key={access.mail.id} house={house} title={access.mail.email} pets={access.mail.pets} policy={mailWritePolicy(access.mail)}
        body={`Mail, ${mailAccessWords(access.mail)}. Saving checks the connection again${waiting(access.mail) ? " and cancels emails waiting for your approval" : ""}.`} onClose={() => setAccess(undefined)}
        save={async (pets, writePolicy) => { await api.saveMail(house.name, { ...mailInput(access.mail, pets), ...mailPermissions(access.mail, writePolicy, !!access.mail.smtp) }, access.mail.id); await mail.refresh(); notify("Bot access saved"); }} />}
      {access && "microsoft" in access && <BotAccess house={house} title={access.microsoft.account} pets={access.microsoft.pets} policy={connectorWritePolicy(access.microsoft.writePolicy, access.microsoft.writable)}
        body={`Microsoft To Do, ${microsoftAccessWords(access.microsoft)}. Changes apply right away.`} onClose={() => setAccess(undefined)}
        save={async (pets, writePolicy) => { await api.shareMicrosoft(house.name, access.microsoft.id, pets, writePolicy); await microsoft.refresh(); notify("Bot access saved"); }} />}
      {access && "slack" in access && (
        <BotAccess
          key={access.slack.id}
          house={house}
          title={`Slack ${access.slack.team}`}
          body={`${access.slack.user}, ${slackAccessWords(access.slack)}. Changes apply right away; a bot losing access stops reading at once.`}
          pets={access.slack.pets} policy={connectorWritePolicy(access.slack.writePolicy, access.slack.allowWrite === true)}
          onClose={() => setAccess(undefined)}
          save={async (names, writePolicy) => {
            await api.shareSlack(house.name, access.slack.id, names, writePolicy);
            await slack.refresh();
            notify("Bot access saved");
          }}
        />
      )}
      {dialog.element}
    </Page>
  );
}

/**
 * One connected account: its mark, name, what it gives and which bots have it, anything that needs the owner (an email
 * waiting in a chat); its state; Bot access, Reconnect (or Settings), Disconnect.
 */
function ConnectionRow({ house, type, mark, title, sub, connection: c, notices = [], state, access = "Bot access", onAccess, edit = "Reconnect", onEdit, onDisconnect }: {
  house: WorkspaceView; type?: ConnectorType; mark?: string; title: ReactNode; sub: string;
  connection: { pets: string[]; needsReconnect: boolean; connectedAt?: string }; notices?: MailNotice[];
  /** How the account is doing, when it is more than connected or not. */
  state?: { text: string; tone: string };
  access?: string; onAccess: () => void; edit?: string; onEdit: () => void; onDisconnect: () => void;
}) {
  const pets = new Map(house.pets.map((pet) => [pet.name, pet]));
  return (
    <ListRow
      actions={
        <>
          <button className="text-btn plain" onClick={onAccess}>{access}</button>
          <button className={c.needsReconnect ? "btn small" : "text-btn plain"} onClick={onEdit}>{edit}</button>
          <button className="text-btn" onClick={onDisconnect}>Disconnect</button>
        </>
      }
    >
      <Cell>
        <ConnectorMark type={type} mark={mark} />
        <span className="cell-lines">
          {title}
          <span className="faint">{sub}</span>
          <span className="channel-company">
            {c.pets.length === 0 ? (
              <span className="faint">No bots yet: private until you grant access</span>
            ) : (
              c.pets.map((name) => (
                <span key={name} className="chip small">
                  <span aria-hidden>{pets.get(name)?.emoji ?? "🤖"}</span>
                  <span className="ellipsis">{pets.get(name)?.title ?? name}</span>
                </span>
              ))
            )}
          </span>
          {notices.map((n) => (
            <span key={n.key} className="connector-notice">
              <span className={`dot ${n.tone}`} />
              <span>
                {n.text}
                {n.detail && <span className="faint"> {n.detail}</span>}
              </span>
            </span>
          ))}
        </span>
      </Cell>
      <Cell lines>
        <span className="bot-state">
          <span className={`dot ${state?.tone ?? (c.needsReconnect ? "danger" : "idle")}`} />
          {state?.text ?? (c.needsReconnect ? "Reconnect required" : "Connected")}
        </span>
        {c.connectedAt && (
          <span className="faint" title={new Date(c.connectedAt).toLocaleString()}>
            connected {relative(c.connectedAt) === "now" ? "just now" : relative(c.connectedAt)}
          </span>
        )}
      </Cell>
    </ListRow>
  );
}


/**
 * Add connector: what to connect. A kind of Household's own then shows its own steps; a plugin's kind goes to the one
 * connect dialog (its flows).
 */
export function ConnectorSetup({ onClose, onSlack, onMicrosoft, onMail, onWhatsApp, plugins = [], onPlugin }: { onWhatsApp: () => void; onMail: () => void; onMicrosoft: () => void; /** Slack chosen: its own steps take over. */ onSlack: () => void; onClose: () => void;
  /** The plugins' kinds that can be connected now; one chosen goes to the one connect dialog (`onPlugin`). */
  plugins?: readonly ConnectorSummary[]; onPlugin?: (kind: ConnectorSummary) => void }) {
  const [type, setType] = useState<string>(plugins[0]?.kind ?? CONNECTOR_TYPES[0].id);
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: "Add connector",
        step: "connector-0",
        confirmLabel: "Next",
        onConfirm: async () => {
          const plugin = plugins.find((kind) => kind.kind === type);
          if (plugin) { onPlugin?.(plugin); return "stay"; }
          if (type === "mail") { onMail(); return "stay"; }
          if (type === "slack") { onSlack(); return "stay"; }
          if (type === "microsoft") { onMicrosoft(); return "stay"; }
          if (type === "whatsapp") { onWhatsApp(); return "stay"; }
          return "stay";
        },
        children: (
          <ChoiceList
            label="What to connect"
            value={type}
            onChange={(value) => setType(value)}
            options={[
              ...CONNECTOR_TYPES.filter((t) => !plugins.some((kind) => kind.kind === t.id)).map((t) => ({ value: t.id, label: t.label, description: t.description, icon: <ConnectorMark type={t.id} /> })),
              ...plugins.map((kind) => ({ value: kind.kind, label: kind.label, description: kind.flows?.map((flow) => flow.label).join(" · ") ?? "", icon: <ConnectorMark mark={pluginMark(kind)} /> })),
            ]}
          />
        ),
      }}
    />
  );
}

/** Which bots may use one account, and with what access: taken away at once. */
export function BotAccess({ house, title, body, pets: initial, policy: initialPolicy, onClose, save }: { house: WorkspaceView; title: string; body: string; pets: string[]; policy: ConnectorWritePolicy; onClose: () => void; save: (pets: string[], policy: ConnectorWritePolicy) => Promise<void> }) {
  const [pets, setBots] = useState(initial);
  const [policy, setPolicy] = useState(initialPolicy);
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: `Bot access: ${title}`,
        body,
        confirmLabel: "Save access",
        busyLabel: "Saving…",
        onConfirm: () => save(pets, policy),
        children: (
          <>
            <ChoiceList label="Access" value={policy} onChange={value => setPolicy(value as ConnectorWritePolicy)} options={[...CONNECTOR_ACCESS_OPTIONS]} />
            <p className="hint">Changing this mode cancels pending approvals. If the account lacks write permissions, reconnect it to grant them.</p>
            <SwitchList label="Bot access" options={sharable(house, initial)} on={pets} onToggle={(id) => setBots(toggle(pets, id))} />
            <p className="hint">Sideworkers get their parent's access. Scouts never have any.</p>
          </>
        ),
      }}
    />
  );
}
