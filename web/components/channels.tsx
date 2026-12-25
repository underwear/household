import { SlackSetup, slackUrl } from "./slack-setup";
import { ChannelIssues, chatIssue, issueText } from "./channel-issues";
import { Fragment, useState } from "react";
import { credentialWords } from "../../src/core/credentials";
import { api, type ChannelFields, type ChannelKindView, type ChannelView, type WorkspaceView, type PlatformView } from "../api";
import { ChatPicker, chatFieldAfter, type ChatField } from "./chat-picker";
import { Dialog } from "./dialog";
import { CheckList, ChoiceList, SelectField, Switch, TextField } from "./fields";
import { channelLabel } from "./workspaces";
import { PlatformIcon } from "./icon";
import { Cell, FormGrid, List, ListRow, Page, Section } from "./layout";
import { OwnersSection } from "./owners";
import { RowActions, type SectionProps } from "./section";
import { Link } from "./link";
import { workspacePath } from "../router";

export interface ChannelsPageProps extends SectionProps {
  /** The kinds of channel, with their own fields. */
  kinds: ChannelKindView[];
  /** Their platforms (where owners are; their icons). */
  platforms: PlatformView[];
  /** How long a note may be. */
  noteMax?: number;
}

/**
 * A workspace's Channels page: its channels (each with its bots and default, and why it is not open if it is not;
 * add, edit, remove), then its owners.
 */
export function ChannelsPage({ house, ask, save, kinds, platforms, noteMax }: ChannelsPageProps) {
  /** The channel being edited, or "new". */
  const [editing, setEditing] = useState<ChannelView | "new">();
  const petsByName = new Map(house.pets.map((pet) => [pet.name, pet]));
  const remove = (channel: ChannelView) => {
    // An endpoint's callers' owner (whoever holds its token) goes with it.
    const caller = callerOwnerOf(kinds, channel);
    const owned = caller && house.owners.some((owner) => owner.platform === caller.platform && owner.id === caller.id);
    ask({
      title: `Remove ${channelLabel(channel)}?`,
      body: caller
        ? `The endpoint stops answering${owned ? `, and its callers' owner ${caller.platform} ${caller.id} goes with it` : ""}.`
        : `${house.name} leaves this chat.`,
      confirmLabel: "Remove",
      danger: true,
      onConfirm: () => save(api.removeChannel(house.name, channel.id), `Channel ${channel.name} removed`),
    });
  };
  // Owners on the platforms some kind of channel offered is on, or some owner already is.
  const used = platforms.filter((platform) => offeredKinds(house, kinds).some((kind) => kind.platform === platform.platform) || house.owners.some((owner) => owner.platform === platform.platform));
  return (
    <Page
      title="Channels"
      actions={
        <button className="btn primary" onClick={() => setEditing("new")}>
          + Add channel
        </button>
      }
    >
      <Section hint="Chats this workspace is in.">
        <List columns="minmax(0, 1fr) fit-content(50%) auto" empty="No channels.">
          {kinds.filter((kind) => kind.builtin).map((kind) => (
            <ListRow key={kind.kind} actions={<Link href={workspacePath(house.name, "chat")} className="btn small">Open</Link>}>
              <Cell>
                <PlatformIcon platforms={platforms} platform={kind.platform} />
                <span className="cell-lines">
                  <span className="strong ellipsis">{kind.label}</span>
                  <span className="hint">Built in: every bot, always on. Talk to any bot here, and give it secrets.</span>
                </span>
              </Cell>
              <Cell label="Bots" wrap>
                <span className="faint">Every bot</span>
              </Cell>
            </ListRow>
          ))}
          {house.channels.map((channel) => (
            // One of a kind this Household doesn't have is shown as the config has it: removed here, never edited.
            <ListRow key={channel.id} actions={<RowActions onEdit={channel.unavailable === "kind" || channel.unavailable === "plugin" ? undefined : () => setEditing(channel)} onRemove={() => remove(channel)} />}>
              <Cell>
                <PlatformIcon platforms={platforms} platform={channel.platform} />
                <span className="cell-lines">
                  <span className="strong ellipsis">{channelLabel(channel)}</span>
                  <span className="id ellipsis">
                    {/* A field that says what it is (a token: its bot) shows that, not the value. */}
                    {/* One whose kind refuses its settings shows none of them, only that they need fixing (and why, below). */}
                    {channel.unavailable === "fields"
                      ? "Settings need fixing"
                      // Its kind's plugin installed but not on: nothing of its own fields is known (why, below).
                      : channel.needs
                      ? `unavailable: plugin ${channel.needs.label} is ${channel.needs.failed ? "not working" : "off"}`
                      // plugin-ids: the HTTP endpoint's own summary, kept in web/ until plugins bring their views (p3-design.md §1)
                      : channel.kind === "http-endpoint"
                      ? endpointSummary(channel)
                      : [...Object.entries(channel.fields).map(([key, value]) => (key in channel.shown ? (channel.shown[key] ?? "") : value)).filter(Boolean), ...(channel.kind === "slack-private" /* plugin-ids: a Slack DM's id says nothing to a person, in web/ until plugins bring views */ ? [] : [`chat ${channel.chat}`]), ...(channel.forwardGeneral ? ["General → default bot"] : [])].join(" · ")}
                    {/* A Slack DM's id says nothing to a person: a way to it instead. */}
                    {channel.kind === "slack-private" /* plugin-ids: a link to Slack's DM, in web/ until plugins bring views */ && !channel.unavailable && (
                      <>
                        {" · "}
                        <a href={slackUrl(channel.chat)} target="_blank" rel="noreferrer" className="text-link">
                          Open in Slack ↗
                        </a>
                      </>
                    )}
                  </span>
                  {channel.note && <span className="hint">{channel.note}</span>}
                  {channel.problem && <span className="error">{channel.problem}</span>}
                </span>
              </Cell>
              <Cell label="Bots" wrap>
                {channel.pets.length === 0 ? (
                  <span className="faint">No bots</span>
                ) : (
                  <span className="channel-bots" aria-label={`Bots: ${channel.pets.map((name) => petsByName.get(name)?.display ?? name).join(", ")}`}>
                    {channel.pets.map((name) => {
                      const pet = petsByName.get(name);
                      const isDefault = channel.default === name && channel.pets.length > 1;
                      return (
                        <span key={name} className={isDefault ? "chip default" : "chip"} title={isDefault ? "Gets unaddressed messages" : undefined}>
                          <span aria-hidden>{pet?.emoji ?? "🤖"}</span>
                          <span className="ellipsis">{pet?.title ?? name}</span>
                          {isDefault && <span className="chip-note">default</span>}
                        </span>
                      );
                    })}
                  </span>
                )}
              </Cell>
            </ListRow>
          ))}
        </List>
      </Section>
      <OwnersSection house={house} ask={ask} save={save} platforms={used} noteMax={noteMax} />
      {editing && (
        <ChannelDialog
          house={house}
          kinds={kinds}
          platforms={platforms}
          noteMax={noteMax}
          channel={editing === "new" ? undefined : editing}
          onClose={() => setEditing(undefined)}
          save={(kind, fields) =>
            editing === "new" ? save(api.addChannel(house.name, kind, fields), "Channel added") : save(api.updateChannel(house.name, editing.id, fields), "Channel saved")
          }
        />
      )}
    </Page>
  );
}

/**
 * The kinds a new channel may be: one that needs a workspace switch (an HTTP endpoint: its beta) only while that is on
 * in the workspace; never a built-in one (every workspace has it).
 */
const offeredKinds = (house: WorkspaceView, kinds: ChannelKindView[]) => kinds.filter((kind) => !kind.builtin && (kind.feature === undefined || house.features?.[kind.feature] === true));

/** Kinds in beta (`ChannelKindSpec.beta`) are tagged so where they are chosen and set up. */
const betaTag = <span className="tag busy">Beta</span>;

/**
 * The owner a channel's caller is, by its kind (`ChannelKindSpec.callerOwner`: an HTTP endpoint's, named by its path),
 * as core's `callerOwner` has it; none for a chat, whose people are owners of their own.
 */
function callerOwnerOf(kinds: readonly ChannelKindView[], channel: { kind: string; chat: string }): { platform: string; id: string } | undefined {
  const spec = kinds.find((each) => each.kind === channel.kind);
  return spec?.callerOwner === "chat" ? { platform: spec.platform, id: channel.chat.trim() } : undefined;
}

/** An HTTP endpoint at a glance: where requests go, the header they carry the token in, and how long it waits. */
function endpointSummary(channel: ChannelView): string {
  const { bindAddress, port, authHeader, waitSeconds } = channel.fields;
  const host = bindAddress?.includes(":") ? `[${bindAddress}]` : bindAddress;
  const waits = waitSeconds === "0" ? "answers at once" : `waits ${waitSeconds} s`;
  return [`POST http://${host}:${port}/${channel.chat}`, authHeader, channel.secrets.token ? "token set" : "", waits].filter(Boolean).join(" · ");
}


/**
 * Beside an endpoint's token field: Generate one, and Copy the token in the field (one typed or generated here, the
 * only time it is seen: a saved token is never shown, its field starts empty).
 */
export function EndpointTokenActions({ token, generate }: { token: string; generate: () => void }) {
  const [copied, setCopied] = useState<"yes" | "failed">();
  return (
    <div className="cluster gap-2">
      <button type="button" className="btn small" onClick={() => { setCopied(undefined); generate(); }}>
        Generate token
      </button>
      {token.trim() && (
        <button type="button" className="btn small" onClick={() => void navigator.clipboard.writeText(token.trim()).then(() => setCopied("yes"), () => setCopied("failed"))}>
          {copied === "yes" ? "Copied" : "Copy"}
        </button>
      )}
      {copied === "failed" && <span className="hint">Select the token and copy it yourself.</span>}
    </div>
  );
}

/**
 * Whom a new endpoint's callers are, chosen, never assumed: an owner (`http <path>` under Owners, added with the
 * endpoint and removed with it), or guests the bot does not take orders from. Nothing is chosen at first.
 */
export function EndpointCaller({ owner, onChange, path }: { owner: boolean | undefined; onChange: (owner: boolean) => void; path: string }) {
  return (
    <ChoiceList
      label="Callers speak as"
      value={owner === undefined ? "" : owner ? "owner" : "guest"}
      onChange={(value) => onChange(value === "owner")}
      options={[
        { value: "owner", label: "You (an owner)", description: `Whoever holds the token speaks to the bot as you: Owners gets http ${path || "<path>"}, and it goes when you remove this endpoint.` },
        { value: "guest", label: "A guest", description: "The bot answers, but does not take orders from the caller." },
      ]}
    />
  );
}

/**
 * The Forward General switch as a save sends it: a new channel's always (its kind having one); an edit's only when the
 * owner changed it, so a switch left alone is never written (one whose kind refused its settings keeps its own).
 */
export const forwardingSent = (spec: Pick<ChannelKindView, "forwardsGeneral">, channel: Pick<ChannelView, "forwardGeneral"> | undefined, on: boolean): { forwardGeneral?: boolean } =>
  (spec.forwardsGeneral && (!channel || on !== channel.forwardGeneral) ? { forwardGeneral: on } : {});

/** What a kind's form starts with: its fields' defaults. */
const initialFields = (spec: ChannelKindView | undefined) => Object.fromEntries((spec?.fields ?? []).flatMap((field) => (field.initial === undefined ? [] : [[field.key, field.initial]])));

interface ChannelDialogProps {
  house: WorkspaceView;
  kinds: ChannelKindView[];
  /** The kinds' platforms (their icons). */
  platforms?: PlatformView[];
  noteMax?: number;
  /** The channel to edit; none: a new one. */
  channel?: ChannelView;
  /** A new one's kind, chosen already: it starts at the fields (Back still goes to the kinds). */
  kind?: string;
  onClose: () => void;
  save: (kind: string, fields: ChannelFields) => Promise<void>;
}

/**
 * A channel's form, in two steps: its kind (each with a line on it; shown even when there is one), then that
 * kind's own fields and its chat as the kind describes them, and what every channel has (name, bots, default);
 * Back and on to the same kind keeps what was typed. Editing starts at the second step, its kind fixed, its chat
 * read only: another chat is another channel. A wide field (a bot token) is on a row of its own; the others go two
 * to a row with the chat. The config's errors show in it.
 */
export function ChannelDialog({ house, kinds, platforms = [], noteMax, channel, kind: chosenKind, onClose, save }: ChannelDialogProps) {
  /** The kind chosen at the first step; undefined: at the first step. */
  const [kind, setKind] = useState(channel?.kind ?? chosenKind);
  const [choice, setChoice] = useState(channel?.kind ?? chosenKind ?? kinds[0]?.kind ?? "");
  const [own, setOwn] = useState<Record<string, string>>(channel?.fields ?? initialFields(kinds.find((each) => each.kind === chosenKind)));
  /** The endpoint token Generate made here: shown as typed so it can be copied now, the one time it is seen. */
  const [generated, setGenerated] = useState<string>();
  // Whether the chat was picked from the bot's groups: a token changed takes a picked one away, never a typed one.
  const [chatField, setChatField] = useState<ChatField>({ value: channel?.chat ?? "", picked: false });
  const chat = chatField.value;
  const setChat = (typed: string) => setChatField(chatFieldAfter(chatField, { typed }));
  /** The kind the fields were typed for: going back and on to the same kind keeps them. */
  const [typedFor, setTypedFor] = useState(channel?.kind ?? chosenKind);
  const [name, setName] = useState(channel?.ownName ?? "");
  const [note, setNote] = useState(channel?.note ?? "");
  const [pets, setBots] = useState(channel?.pets ?? []);
  const [first, setFirst] = useState(channel?.default ?? "");
  const [forwardGeneral, setForwardGeneral] = useState(channel?.forwardGeneral ?? false);
  /** A new endpoint's callers: an owner (whoever holds the token speaks as you) or a guest. Said here, never assumed. */
  const [callerOwns, setCallerOwns] = useState<boolean>();
  const toggle = (pet: string) => setBots(pets.includes(pet) ? pets.filter((other) => other !== pet) : [...pets, pet]);
  // The channel's own order (who was there first), new ones at the end.
  const chosen = pets.flatMap((name) => house.pets.filter((pet) => pet.name === name));
  const spec = kinds.find((candidate) => candidate.kind === kind);
  const issue = (key: string) => issueText(channel, key);

  if (!spec) {
    return (
      <Dialog
        onClose={onClose}
        spec={{
          title: "Add channel",
          step: "kind",
          confirmLabel: "Next",
          onConfirm: async () => {
            if (choice !== typedFor) {
              setOwn(initialFields(kinds.find((each) => each.kind === choice)));
              setChat("");
              setTypedFor(choice);
            }
            setKind(choice);
            return "stay";
          },
          children: (
            <ChoiceList
              label="Kind"
              value={choice}
              onChange={setChoice}
              options={offeredKinds(house, kinds).map((each) => ({ value: each.kind, label: each.beta ? <span className="cluster gap-2">{each.label}{betaTag}</span> : each.label, description: each.description, icon: <PlatformIcon platforms={platforms} platform={each.platform} small /> }))}
            />
          ),
        }}
      />
    );
  }
  if (spec.kind === "slack-private" /* plugin-ids: Slack's own form (slack-setup.tsx), in web/ until plugins bring views */) return <SlackSetup house={house} spec={spec} channel={channel} onClose={onClose} back={() => setKind(undefined)} save={save} />;
  return (
    <Dialog
      onClose={onClose}
      spec={{
        title: channel ? `Edit ${channelLabel(channel)}` : `Add ${spec.label}`,
        step: "fields",
        confirmLabel: channel ? "Save" : "Add channel",
        // A new endpoint is added once its callers' trust is chosen.
        confirmDisabled: !channel && spec.callerOwner !== undefined && callerOwns === undefined,
        ...(channel ? {} : { back: () => setKind(undefined) }),
        onConfirm: () =>
          save(spec.kind, {
            // Its chat goes only with a new one: it names the channel.
            ...(channel ? {} : { chat: chat.trim() }),
            own: Object.fromEntries(spec.fields.map((field) => [field.key, (own[field.key] ?? "").trim()])),
            name: name.trim() || null,
            note: note.trim() || null,
            pets: chosen.map((pet) => pet.name),
            // Only with two bots or more: one is the default anyway.
            default: chosen.length > 1 && pets.includes(first) ? first : null,
            ...forwardingSent(spec, channel, forwardGeneral),
            ...(!channel && spec.callerOwner !== undefined && callerOwns !== undefined ? { owner: callerOwns } : {}),
          }),
        children: (
          <>
            {!house.owners.some((owner) => owner.platform === spec.platform) && (
              <p className="hint">You can add an owner later under Owners. Until then, everyone on this platform is a guest.</p>
            )}
            {spec.kind === "telegram-private" /* plugin-ids: Telegram's own advice on its threaded DM, in web/ until plugins bring views */ && <p className="hint">{betaTag}{" "}Threaded Mode is in beta. Topic behavior may vary between Telegram clients.</p>}
            {spec.kind === "http-endpoint" /* plugin-ids: the endpoint's own advice, in web/ until plugins bring views */ && <p className="hint">{betaTag}{" "}Keep the endpoint on your network, or behind HTTPS at your router.</p>}
            {spec.callerOwner !== undefined && !channel && <EndpointCaller owner={callerOwns} onChange={setCallerOwns} path={chat.trim()} />}
            <ChannelIssues channel={channel} shown={[spec.chat.key, ...spec.fields.map((field) => field.key)]} />
            {spec.fields
              .filter((field) => field.wide)
              .map((field) => (
                <Fragment key={field.key}>
                  <TextField
                    label={field.label}
                    hint={channel && field.secret && !issue(field.key) ? `Leave empty to keep the current one${channel.secrets[field.key] ? ` (${credentialWords(channel.secrets[field.key]!)})` : ""}. Household never shows a saved one.` : field.hint}
                    error={issue(field.key)}
                    help={field.help}
                    mono={field.mono}
                    // A secret is typed unseen; only a token just generated here shows, to be copied.
                    type={field.secret && !(generated && own[field.key] === generated) ? "password" : undefined}
                    placeholder={channel && field.secret ? channel.shown[field.key] ?? field.placeholder : field.placeholder}
                    value={own[field.key] ?? ""}
                    onChange={(value) => {
                      if (field.key === "token" && value.trim() !== (own.token ?? "").trim()) setChatField(chatFieldAfter(chatField, { token: true }));
                      setOwn({ ...own, [field.key]: value });
                    }}
                  />
                  {field.generated && (
                    <EndpointTokenActions token={own[field.key] ?? ""} generate={() => void api.endpointToken().then(({ token }) => { setGenerated(token); setOwn({ ...own, [field.key]: token }); })} />
                  )}
                </Fragment>
              ))}
            {/* A new group channel's chat: picked from the groups its bot sees, once its token is in (or typed below). */}
            {!channel && spec.pickChat && <ChatPicker house={house.name} kind={spec.kind} token={own.token ?? ""} chat={chat} onPick={(picked) => setChatField(chatFieldAfter(chatField, { picked }))} />}
            {(() => {
              const chatField = <TextField label={spec.chat.label} hint={spec.chat.hint} help={spec.chat.help} mono={spec.chat.mono} placeholder={spec.chat.placeholder} readOnly={channel !== undefined} value={chat} onChange={setChat} error={chatIssue(channel, spec.chat.key)} />;
              const narrow = spec.fields.filter((field) => !field.wide);
              // Two to a row with the kind's other fields; alone, its own row.
              if (narrow.length === 0) return chatField;
              return (
                <FormGrid>
                  {narrow.map((field) => (
                    <TextField
                      key={field.key}
                      label={field.label}
                      hint={field.hint}
                      help={field.help}
                      mono={field.mono}
                      placeholder={field.placeholder}
                      value={own[field.key] ?? ""}
                      onChange={(value) => setOwn({ ...own, [field.key]: value })}
                      error={issue(field.key)}
                    />
                  ))}
                  {chatField}
                </FormGrid>
              );
            })()}
            <TextField label="Name" value={name} onChange={setName} placeholder={spec.label} hint={spec.kind === "http-endpoint" /* plugin-ids: the endpoint's own hint, in web/ until plugins bring views */ ? "The bot sees it with every request: say what calls it (HomePod, a script)." : undefined} />
            <CheckList
              label="Bots"
              options={house.pets.filter(pet => !pet.sideworker).map((pet) => ({
                value: pet.name,
                label: (
                  <>
                    {pet.display} <span className="id">{pet.name}</span>
                  </>
                ),
              }))}
              checked={pets}
              onToggle={toggle}
              empty="The workspace has no bots yet."
            />
            <p className="hint">Bots are optional. You can assign them later by editing this channel.</p>
            {chosen.length > 1 && (
              <SelectField
                label="Default"
                value={pets.includes(first) ? first : ""}
                onChange={setFirst}
                options={[{ value: "", label: "Who gets unaddressed messages…", disabled: true }, ...chosen.map((pet) => ({ value: pet.name, label: pet.display }))]}
              />
            )}
            {spec.forwardsGeneral && (
              <div>
                <Switch label="Forward General to the default bot" on={forwardGeneral} onChange={setForwardGeneral} />
                <p className="hint">
                  {forwardGeneral
                    ? `Messages written in General are forwarded to ${chosen.length > 1 ? "the default bot" : "the bot"}'s own ${spec.audience === "group" ? "topic" : "thread"}, and it answers there.${spec.audience === "group" ? " Everyone in the group can reach it from General." : ""}`
                    : "Messages written in General are ignored: nobody gets them."}
                </p>
              </div>
            )}
            <TextField label="Note" hint="Only you see this." value={note} onChange={setNote} placeholder="test bot, delete later" maxLength={noteMax} />
          </>
        ),
      }}
    />
  );
}
