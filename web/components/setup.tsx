import { LoginServiceLine } from "./login-service";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { gib, type HostCapacity } from "../../src/core/resources";
import type { SetupBotProblem } from "../../src/core/plugin";
import { api, type BotListenStatus, type ChannelKindView, type HarnessView, type BotListenView, type KeyView, type SetupFields, type WorkspaceView } from "../api";
import { botPath, navigate, workspacePath } from "../router";
import { ChoiceList, StepperField, TextField } from "./fields";
import { Cell, Cluster, FormGrid, List, ListRow, Page, Panel, Stack } from "./layout";
import { Link } from "./link";
import { Guide, useKeyConnect } from "./key-connect";
import { petState } from "./bot-state";
import { CHANNELS, DEFAULT_BOT, SLACK_MEMBER_STEPS, TELEGRAM_GROUP_ID, TELEGRAM_USER_ID, botModelOptions, defaultBotSize, effortPicks, modelPicks, type BotPick, noHarnessWords, runnableProviders, suggestedBudget, type BotModelOption, type ChannelOption, type KeyMethod, type SetupCatalog } from "../../src/core/onboarding";

/** The setup's steps, each with its own screens (listed under it in the stepper while it is the current one). */
export const SETUP_STEPS = [
  { id: "account", label: "Account", subs: ["Provider", "Sign-in", "Connect"] },
  { id: "workspace", label: "Workspace", subs: [] },
  { id: "channel", label: "Channel", subs: ["Messenger", "Setup", "Check"] },
  { id: "bot", label: "Bot", subs: [] },
  { id: "review", label: "Review", subs: [] },
] as const;
type StepId = (typeof SETUP_STEPS)[number]["id"];

const NAME = /^[a-z][a-z0-9-]{0,30}$/;

const freeName = (taken: string[], base: string) => {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const providerLabel = (setup: SetupCatalog, provider: string) => setup.providers.find((each) => each.id === provider)?.label ?? provider;

/** The key chosen: one there is (or one a sign-in just saved), or one pasted here, saved with the rest. */
/** `saw`: a saved key as it was when chosen (its provider and kind), so setup refuses one replaced under its name since. */
export interface KeyDraft { name: string; provider: string; label: string; pasted?: string; saw?: { provider: string; kind: string | null } }
export interface WorkspaceDraft { name: string; cpus: number; memoryMiB: number }
/** The channel chosen, checked with its service: a Telegram bot waited on and its owner, or a Slack app and its owner. */
export interface ChannelDraft {
  kind: ChannelOption["kind"];
  label: string;
  /** A Telegram bot's @username. */
  bot?: string;
  /** The bot watched (`listen`), its owner, and for a group the group found (or typed, for a bot that could not be watched). */
  telegram?: { listen: string; owner: { id: string; name?: string }; group?: { id: string; title: string } };
  slack?: { token: string; appToken: string; member: string; owner: string };
  /** Why Household can't read the bot (the owner kept what keeps it unread, a webhook): said instead of writing to it. */
  unread?: string;
}
/** The bot's model and reasoning effort, as chosen; absent: its harness's defaults (preselected, so the step is never a stop). */
export interface BotDraft { model?: string; reasoningEffort?: string }
/** Everything chosen so far; a channel of null was skipped. */
export interface SetupDraft { key?: KeyDraft; workspace?: WorkspaceDraft; channel?: ChannelDraft | null; bot?: BotDraft }

/** A harness as setup reads it: its models and their efforts (`AgentView`). */
export type SetupAgent = Pick<HarnessView, "name" | "label" | "models" | "defaultModel" | "modelOptions">;

export interface SetupProps {
  houses: WorkspaceView[];
  keys: KeyView[];
  agents: SetupAgent[];
  /** What setup offers for a model (from the harnesses' and sources' declarations). */
  setup: SetupCatalog;
  /** The kinds of channel known now, each with the plugin whose kind it is (`/api/me`): whose setup a channel's checks ask. */
  channelKinds: readonly ChannelKindView[];
  host: HostCapacity;
  refresh: () => Promise<void>;
  /** Where to start (tests). */
  initial?: SetupDraft;
}

/**
 * Household · Setup: from nothing to a bot answering in a messenger, as `house onboard` does, one choice at a
 * time: what to choose, then how to get what that choice needs, then the field for it. The steps only gather and
 * check (a bot's token, its owner and group, a Slack DM); Review makes it all at once, with setup's own bot and one
 * reload. A sign-in is the exception: it saves its key as it ends. The stepper shows what was chosen; a step
 * done opens again until it is all made.
 */
export function SetupPage({ houses, keys, agents, setup, channelKinds, host, refresh, initial = {} }: SetupProps) {
  const [draft, setDraft] = useState<SetupDraft>(initial);
  const [made, setMade] = useState<{ house: WorkspaceView; channel?: ChannelDraft; applying: boolean }>();
  // The bot's step is done once the account is chosen: its harness's defaults are chosen until another is.
  const done: Record<StepId, boolean> = { account: !!draft.key, workspace: !!draft.workspace, channel: draft.channel !== undefined, bot: !!draft.key, review: !!made };
  const firstOpen = SETUP_STEPS.find((step) => !done[step.id])?.id ?? "review";
  const [at, setAt] = useState<{ step: StepId; sub: number }>({ step: firstOpen, sub: 0 });

  /** A choice made: kept, and on to the first step still open after it. */
  const choose = <K extends keyof SetupDraft>(from: StepId, key: K, value: SetupDraft[K]) => {
    const next = withChoice(setup, draft, key, value);
    setDraft(next);
    const now = { account: !!next.key, workspace: !!next.workspace, channel: next.channel !== undefined, bot: !!next.key, review: false };
    const index = SETUP_STEPS.findIndex((step) => step.id === from);
    const open = SETUP_STEPS.slice(index + 1).find((step) => !now[step.id]) ?? SETUP_STEPS.at(-1)!;
    setAt({ step: open.id, sub: 0 });
  };
  const go = (sub: number) => setAt({ step: at.step, sub });
  const summary: Record<StepId, string | undefined> = {
    account: draft.key && `${providerLabel(setup, draft.key.provider)} · ${draft.key.name}`,
    workspace: draft.workspace && `${draft.workspace.name} · ${draft.workspace.cpus} vCPU · ${gib(draft.workspace.memoryMiB)}`,
    channel: draft.channel === null ? "Skipped" : draft.channel ? [draft.channel.label, draft.channel.bot].filter(Boolean).join(" · ") : undefined,
    bot: draft.key ? botSummary(botOf(setup, agents, draft.key.provider), draft.bot) : undefined,
    review: undefined,
  };
  // Once it is all made, nothing goes back; until then, any step chosen, and the first open one.
  const reachable = (step: StepId) => !made && (step === firstOpen || done[step]);

  return (
    <Page title="Set up Household">
      <div className="setup">
        <nav className="setup-stepper" aria-label="Setup steps">
          <ol>
            {SETUP_STEPS.map((step, index) => {
              const state = step.id === at.step ? "current" : done[step.id] ? "done" : "todo";
              const head = (
                <>
                  <span className="setup-mark" aria-hidden>{state === "done" || (state === "current" && made) ? <Check size={12} strokeWidth={2.5} /> : index + 1}</span>
                  <span className="setup-name">{step.label}</span>
                </>
              );
              return (
                <li key={step.id} className={`setup-step ${state}`} aria-current={state === "current" ? "step" : undefined}>
                  {state !== "current" && reachable(step.id)
                    ? <button type="button" className="setup-head" onClick={() => setAt({ step: step.id, sub: 0 })}>{head}</button>
                    : <span className="setup-head">{head}</span>}
                  {summary[step.id] && state !== "current" && <span className="setup-summary">{summary[step.id]}</span>}
                  {state === "current" && step.subs.length > 0 && (
                    <ol className="setup-subs">
                      {step.subs.map((label, each) => (
                        <li key={label} className={each === at.sub ? "current" : each < at.sub ? "done" : undefined}>
                          {each < at.sub ? <button type="button" className="setup-sub" onClick={() => go(each)}>{label}</button> : <span className="setup-sub">{label}</span>}
                        </li>
                      ))}
                    </ol>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
        <div className="setup-body">
          {at.step === "account" && <AccountStep sub={at.sub} go={go} keys={keys} setup={setup} refresh={refresh} onDone={(key) => choose("account", "key", key)} />}
          {at.step === "workspace" && <WorkspaceStep houses={houses} host={host} chosen={draft.workspace} onDone={(workspace) => choose("workspace", "workspace", workspace)} />}
          {at.step === "channel" && draft.workspace && (
            <ChannelStep sub={at.sub} go={go} house={draft.workspace.name} kinds={channelKinds} onDone={(channel) => choose("channel", "channel", channel)} onSkip={() => choose("channel", "channel", null)} />
          )}
          {at.step === "channel" && !draft.workspace && <Missing step="Workspace" onOpen={() => setAt({ step: "workspace", sub: 0 })} />}
          {at.step === "bot" && draft.key && <BotStep bot={botOf(setup, agents, draft.key.provider)} chosen={draft.bot} onDone={(bot) => choose("bot", "bot", bot)} />}
          {at.step === "bot" && !draft.key && <Missing step="Account" onOpen={() => setAt({ step: "account", sub: 0 })} />}
          {at.step === "review" && !made && <ReviewStep draft={draft} agents={agents} setup={setup} open={(step) => setAt({ step, sub: 0 })} refresh={refresh}
            onMade={(house, applying) => setMade({ house, applying, ...(draft.channel ? { channel: draft.channel } : {}) })} />}
          {at.step === "review" && made && <DoneStep house={houses.find((each) => each.name === made.house.name) ?? made.house} channel={made.channel} applying={made.applying} />}
        </div>
      </div>
    </Page>
  );
}

/** A screen of a step: its question, what to do, and its buttons (Back on the left, the one primary on the right). */
function Screen({ title, hint, back, primary, extra, children }: { title: string; hint?: ReactNode; back?: () => void; primary?: ReactNode; extra?: ReactNode; children?: ReactNode }) {
  return (
    <Panel>
      <Stack gap={5}>
        <Stack gap={1}>
          <h2 className="h2">{title}</h2>
          {hint && <p className="hint">{hint}</p>}
        </Stack>
        {children}
        {(back || primary || extra) && (
          <div className="setup-actions">
            {back ? <button type="button" className="btn" onClick={back}>Back</button> : <span />}
            <Cluster gap={2}>{extra}{primary}</Cluster>
          </div>
        )}
      </Stack>
    </Panel>
  );
}

/** A step that needs an earlier one first. */
function Missing({ step, onOpen }: { step: string; onOpen: () => void }) {
  return <Screen title={`Choose the ${step.toLowerCase()} first`} primary={<button className="btn primary" onClick={onOpen}>{step}</button>} />;
}


/** An action's busy state and its error, shown under the fields. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };
  return { busy, run, fail: setError, shown: error ? <p className="error" role="alert">{error}</p> : null };
}

// ── Account: a provider, how to sign in, then what that needs ───────────────────────────────────────────────

function AccountStep({ sub, go, keys, setup, refresh, onDone }: { sub: number; go: (sub: number) => void; keys: KeyView[]; setup: SetupCatalog; refresh: () => Promise<void>; onDone: (key: KeyDraft) => void }) {
  // Only harnesses that run bots now: a saved key or a provider of one whose plugin is off would make a bot that waits.
  const runnable = runnableProviders(setup);
  const fitting = keys.filter((key) => runnable.some((provider) => provider.id === key.provider));
  const [choice, setChoice] = useState(fitting[0] ? `key:${fitting[0].name}` : runnable[0]?.id ?? "");
  const provider = choice.startsWith("key:") ? undefined : choice;
  const methods = setup.methods.filter((method) => method.provider === provider);
  const harness = setup.providers.find((each) => each.id === provider)?.harnessLabel ?? "your bots";
  const [methodId, setMethodId] = useState<string>();
  const method = methods.find((each) => each.id === methodId) ?? methods[0];

  if (sub === 0 && !runnable.length) {
    return (
      <Screen title="Which account will your bots run on?" hint="Bots never see the key: Household's gateway adds it to their requests." primary={<button className="btn primary" disabled>Next</button>}>
        <p className="hint" role="status">{noHarnessWords(setup)}</p>
      </Screen>
    );
  }
  if (sub === 0) {
    return (
      <Screen title="Which account will your bots run on?" hint="Bots never see the key: Household's gateway adds it to their requests." primary={
        <button className="btn primary" onClick={() => {
          const known = fitting.find((key) => `key:${key.name}` === choice);
          if (known) return onDone({ name: known.name, provider: known.provider, label: known.kind ?? "key", saw: { provider: known.provider, kind: known.kind } });
          setMethodId(undefined);
          go(1);
        }}>Next</button>
      }>
        {fitting.length > 0 && (
          <ChoiceList label="Saved keys" value={choice} onChange={setChoice} options={fitting.map((key) => ({
            value: `key:${key.name}`,
            label: <span className="mono">{key.name}</span>,
            description: `${providerLabel(setup, key.provider)} · ${key.kind ?? "key"}${key.note ? ` · ${key.note}` : ""}`,
          }))} />
        )}
        <ChoiceList label={fitting.length ? "Add a new key" : "Provider"} value={choice} onChange={setChoice}
          options={runnable.map((each) => ({ value: each.id, label: each.label, description: each.description }))} />
      </Screen>
    );
  }
  if (sub === 1 || !method) {
    return (
      <Screen title={`How will ${harness} sign in?`} back={() => go(0)} primary={<button className="btn primary" disabled={!method} onClick={() => go(2)}>Next</button>}>
        <ChoiceList label="Sign-in" value={method?.id ?? ""} onChange={setMethodId} options={methods.map((each) => ({
          value: each.id,
          label: <span className="setup-option">{each.label}{each.recommended && <span className="soon">Recommended</span>}</span>,
          description: each.description,
        }))} />
      </Screen>
    );
  }
  return <KeyConnect key={method.id} method={method} keys={keys} back={() => go(1)} refresh={refresh} onDone={onDone} />;
}

/**
 * The key a sign-in saved, as it is now (by its name, of the method's source and provider): what setup is bound to
 * (`saw`), so a key replaced under its name before the setup is made is refused. One that can't be told so: no going on.
 */
export function signedInDraft(method: KeyMethod, name: string, keys: readonly KeyView[]): KeyDraft {
  const saved = keys.find((key) => key.name === name);
  const source = method.input.kind === "signin" ? method.input.source : undefined;
  if (!saved || !source || saved.provider !== method.provider || saved.source !== source) throw new Error(`The key ${name} is not the one this sign-in saved: sign in again`);
  return { name, provider: method.provider, label: method.label, saw: { provider: saved.provider, kind: saved.kind } };
}

function KeyConnect({ method, keys, back, refresh, onDone }: { method: KeyMethod; keys: KeyView[]; back: () => void; refresh: () => Promise<void>; onDone: (key: KeyDraft) => void }) {
  const action = useAction();
  const name = freeName(keys.map((key) => key.name), method.name);
  const draft = (pasted?: string): KeyDraft => ({ name, provider: method.provider, label: method.label, ...(pasted ? { pasted } : {}) });
  const signedIn = () => action.run(async () => {
    await refresh();
    onDone(signedInDraft(method, name, await api.keys()));
  });
  const connect = useKeyConnect(method, name, () => void signedIn());
  const go = () => action.run(async () => {
    const result = await connect.submit();
    if (result === "signed-in") return signedIn();
    if (typeof result === "object") onDone(draft(result.pasted));
  });
  return (
    <Screen
      title={method.label}
      hint={method.input.kind === "paste" ? <>Saved as key <span className="id">{name}</span> when you set it all up. Manage keys later in Settings.</> : <>Saved as key <span className="id">{name}</span> as soon as you are signed in.</>}
      back={connect.waiting ? undefined : back}
      primary={connect.waiting || connect.startingDevice
        ? <button className="btn" onClick={connect.cancel}>Cancel sign-in</button>
        : <button className="btn primary" disabled={action.busy || connect.empty} onClick={go}>{action.busy ? connect.busyLabel : method.input.kind === "paste" ? "Next" : connect.label}</button>}
    >
      {connect.body}
      {action.shown}
    </Screen>
  );
}

// ── Workspace ───────────────────────────────────────────────────────────────────────────────────────────────

function WorkspaceStep({ houses, host, chosen, onDone }: { houses: WorkspaceView[]; host: HostCapacity; chosen?: WorkspaceDraft; onDone: (workspace: WorkspaceDraft) => void }) {
  const [name, setName] = useState(() => chosen?.name ?? freeName(houses.map((house) => house.name), "home"));
  const taken = houses.reduce((sum, house) => ({ cpus: sum.cpus + (house.resources?.total.cpus ?? 0), memoryMiB: sum.memoryMiB + (house.resources?.total.memoryMiB ?? 0) }), { cpus: 0, memoryMiB: 0 });
  const [cpus, setCpus] = useState(() => String(chosen?.cpus ?? suggestedBudget(host).cpus));
  const [memory, setMemory] = useState(() => String((chosen?.memoryMiB ?? suggestedBudget(host).memoryMiB) / 1024));
  const nameError = name && !NAME.test(name) ? "Use a lowercase letter first, then a–z, 0–9 or -." : houses.some((house) => house.name === name) ? `${name} exists already.` : undefined;
  const over = Number(cpus) + taken.cpus > host.cpus || Number(memory) * 1024 + taken.memoryMiB > host.memoryMiB;
  return (
    <Screen
      title="Name your workspace"
      hint="A workspace is a trust zone: its own bots, network allowlist, secrets, channels and owners."
      primary={<button className="btn primary" disabled={!name || !!nameError} onClick={() => onDone({ name, cpus: Number(cpus), memoryMiB: Number(memory) * 1024 })}>Next</button>}
    >
      <TextField label="Name" mono value={name} onChange={setName} maxLength={31} hint="Lowercase letters, digits and dashes." error={nameError} />
      <Stack gap={3}>
        <p className="hint">
          How much of this machine ({host.cpus} vCPU, {gib(host.memoryMiB)}) the workspace may use. Each bot reserves its own share
          of it.
        </p>
        <FormGrid>
          <StepperField label="CPUs" value={cpus} onChange={setCpus} step={1} min={1} max={host.cpus} unit="vCPU" />
          <StepperField label="Memory" value={memory} onChange={setMemory} step={1} min={1} max={Math.floor(host.memoryMiB / 1024)} unit="GiB" />
        </FormGrid>
        {over && <p className="hint">With your other workspaces this is more than the machine has: they will compete for it.</p>}
      </Stack>
    </Screen>
  );
}

// ── Channel: a messenger, what it needs, then who owns it ───────────────────────────────────────────────────

/** The plugin whose channel kind `kind` is, as `/api/me` says (`ChannelKindView.plugin`): where its setup is asked. None: no plugin on has it. */
export const setupPluginOf = (kinds: readonly ChannelKindView[], kind: string): string | undefined => kinds.find((each) => each.kind === kind)?.plugin;

/** A new bot's check and its yes or no (`BotCheckApi`), asked of the setup of plugin `plugin`. */
export const pluginBotChecks = (plugin: string): BotCheckApi => ({
  botProblem: (house, kind, token) => api.botProblem(plugin, house, kind, token),
  fixBotProblem: (house, kind, token, problem) => api.fixBotProblem(plugin, house, kind, token, problem),
  listenBot: (house, kind, token, read) => api.listenBot(plugin, house, kind, token, read),
});

export function ChannelStep({ sub, go, house, kinds, onDone, onSkip }: { sub: number; go: (sub: number) => void; house: string; kinds: readonly ChannelKindView[]; onDone: (channel: ChannelDraft) => void; onSkip: () => void }) {
  const [kind, setKind] = useState<ChannelOption["kind"]>(CHANNELS[0]!.kind);
  const option = CHANNELS.find((each) => each.kind === kind)!;
  const plugin = setupPluginOf(kinds, kind);
  // What the Setup screen got, for the Check screen.
  const [listen, setListen] = useState<BotListenView>();
  const [unread, setUnread] = useState<string>();
  /** The messenger chosen now: what a check that began under another must not complete. */
  const selected = useRef<string>(kind);
  selected.current = kind;
  const [slack, setSlack] = useState<{ token: string; appToken: string }>();

  if (sub === 0) {
    return (
      <Screen title="Where will you talk to your bots?" hint="You can add more channels later on the workspace's Channels page." extra={<button className="btn" onClick={onSkip}>Skip for now</button>} primary={<button className="btn primary" onClick={() => go(1)}>Next</button>}>
        <ChoiceList label="Messenger" value={kind} onChange={(value) => { setKind(value as ChannelOption["kind"]); setListen(undefined); setSlack(undefined); }} options={CHANNELS.map((each) => ({
          value: each.kind,
          label: each.label,
          description: each.description,
        }))} />
      </Screen>
    );
  }
  // No plugin on has the kind (its messenger's plugin off or not working): nothing to ask its checks of.
  if (plugin === undefined) {
    return (
      <Screen title={option.label} back={() => go(0)}>
        <p className="error" role="alert">This messenger is not available now: its plugin is off or not working. Turn it on in Settings → Plugins, or choose another messenger.</p>
      </Screen>
    );
  }
  // plugin-ids: the setup page offers Slack's DM (its tokens, then its owner's member ID: `byMember`) until plugins bring their own setup pages (step 5)
  const byMember = kind === "slack-private";
  if (sub === 1 || (byMember ? !slack : !listen)) {
    return byMember
      ? <SlackTokens option={option} back={() => go(0)} onDone={(tokens) => { setSlack(tokens); go(2); }} />
      : <TelegramBot key={plugin} option={option} house={house} io={pluginBotChecks(plugin)} back={() => go(0)} onDone={forSelection(() => selected.current, option.kind, (started: BotListenView, why?: string) => { setListen(started); setUnread(why); go(2); })} />;
  }
  return byMember
    ? <SlackOwner plugin={plugin} house={house} kind={kind} tokens={slack!} back={() => go(1)} onDone={(member, owner) => onDone({ kind, label: option.label, slack: { ...slack!, member, owner } })} />
    : <TelegramCheck plugin={plugin} listen={listen!} unread={unread} back={() => go(1)}
      onDone={(owner, group) => onDone({ kind, label: option.label, bot: listen!.bot, telegram: { listen: listen!.id, owner, ...(group ? { group } : {}) }, ...(unread ? { unread } : {}) })} />;
}

/** What a new bot's check and its yes or no ask of the daemon (`api`'s, or a test's). */
export interface BotCheckApi {
  botProblem(house: string, kind: string, token: string): Promise<{ problem: SetupBotProblem | null }>;
  fixBotProblem(house: string, kind: string, token: string, problem: string): Promise<unknown>;
  listenBot(house: string, kind: string, token: string, read?: boolean): Promise<BotListenView>;
}

/** A problem the owner is asked about, for the bot of the token it was found on: what their yes or no goes to. */
export interface AskedProblem { token: string; problem: SetupBotProblem }

/** Where a check, a yes or a no left it: a stale answer dropped, a problem to ask about (again), or the bot's wait started. */
export type BotCheckStep = { stale: true } | { asked: AskedProblem; error?: string } | { listen: BotListenView; unread?: string };

/**
 * A new bot's check, as the setup page drives it: what keeps Household from reading it (a webhook set elsewhere) asked
 * before it is watched, each answer for the token it was asked with (one asked for an earlier token is dropped), a yes
 * fixing it for that token alone, then the wait; a fix refused (what it was asked about changed) checked again and asked
 * again; a no starting the wait unread, its reason kept for the ids typed and the end.
 */
export function botChecks(io: BotCheckApi, house: string, kind: string) {
  let latest = 0;
  /** What an attempt ends with: stale when another began, or the step was left, while it waited. */
  const settled = (mine: number, step: BotCheckStep): BotCheckStep => (mine === latest ? step : { stale: true });
  return {
    /** The token changed, or the step was left (Back, another messenger): an answer under way is no longer anyone's. */
    invalidate(): void { latest++; },
    async check(token: string): Promise<BotCheckStep> {
      const mine = ++latest;
      const found = (await io.botProblem(house, kind, token)).problem;
      if (mine !== latest) return { stale: true };
      if (found) return { asked: { token, problem: found } };
      return settled(mine, { listen: await io.listenBot(house, kind, token, true) });
    },
    async yes(asked: AskedProblem): Promise<BotCheckStep> {
      const mine = latest;
      try {
        await io.fixBotProblem(house, kind, asked.token, asked.problem.id);
      } catch (error) {
        if (mine !== latest) return { stale: true };
        const again = (await io.botProblem(house, kind, asked.token)).problem;
        if (again) return settled(mine, { asked: { token: asked.token, problem: again }, error: message(error) });
      }
      if (mine !== latest) return { stale: true };
      return settled(mine, { listen: await io.listenBot(house, kind, asked.token, true) });
    },
    async no(asked: AskedProblem): Promise<BotCheckStep> {
      const mine = latest;
      return settled(mine, { listen: await io.listenBot(house, kind, asked.token, false), unread: asked.problem.declined });
    },
  };
}

/** A step's completion for the messenger it began with: dropped when the selection is another by then. */
export const forSelection = <A extends unknown[]>(current: () => string, kind: string, done: (...args: A) => void) => (...args: A): void => {
  if (current() === kind) done(...args);
};

export function TelegramBot({ option, house, back, onDone, initialProblem, io }: { option: ChannelOption; house: string; back: () => void; onDone: (listen: BotListenView, unread?: string) => void; initialProblem?: AskedProblem; io: BotCheckApi }) {
  const [token, setToken] = useState("");
  /** What keeps Household from reading the bot (a webhook set elsewhere), for the token it was found on. */
  const [asked, setAsked] = useState<AskedProblem | undefined>(initialProblem);
  const [checks] = useState(() => botChecks(io, house, option.kind));
  // Left (Back, another messenger, the page): whatever it still waits for ends nowhere.
  useEffect(() => () => checks.invalidate(), [checks]);
  const action = useAction();
  const go = (step: BotCheckStep) => {
    if ("listen" in step) return onDone(step.listen, step.unread);
    if ("asked" in step) {
      setAsked(step.asked);
      if (step.error) action.fail(step.error);
    }
  };
  if (asked) {
    return (
      <Screen title={option.label} back={() => { checks.invalidate(); setAsked(undefined); }}
        extra={<button className="btn" disabled={action.busy} onClick={() => action.run(async () => go(await checks.no(asked)))}>No, keep it</button>}
        primary={<button className="btn primary" disabled={action.busy} onClick={() => action.run(async () => go(await checks.yes(asked)))}>Yes</button>}>
        <p role="status">{asked.problem.says}</p>
        <p><b>{asked.problem.ask}</b></p>
        <p className="hint">If you say no: {asked.problem.declined}</p>
        {action.shown}
      </Screen>
    );
  }
  return (
    <Screen title={option.label} back={() => { checks.invalidate(); back(); }} primary={
      <button className="btn primary" disabled={action.busy || !token.trim()} onClick={() => action.run(async () => go(await checks.check(token.trim())))}>
        {action.busy ? "Checking…" : "Check the bot"}
      </button>
    }>
      <Guide steps={option.steps} />
      {option.found && <p className="hint">{option.found}</p>}
      {/* Frozen while it is checked: what is asked about is this token's bot. */}
      <TextField label="Bot token" type="password" mono value={token} onChange={(value) => { checks.invalidate(); setToken(value); }} placeholder="123456789:AAH…" readOnly={action.busy} />
      {action.shown}
    </Screen>
  );
}

/** A line of the check: done, or what is still to do. */
function CheckLine({ ok, children }: { ok: boolean; children: ReactNode }) {
  return <li className={ok ? "done" : undefined}><span className="setup-check-mark" aria-hidden>{ok ? <Check size={12} strokeWidth={2.5} /> : "…"}</span><span>{children}</span></li>;
}

/**
 * The bot watched: its owner (the first to write to it in private) and, for a group, the group it is in, found by
 * itself and checked (Topics on, the bot an admin that may manage topics and delete messages), each line ticked as
 * it comes. A bot Household runs already, or a watch that ended, takes typed ids instead.
 */
export function TelegramCheck({ plugin, listen, unread, back, onDone, initial = { status: "waiting", needsGroup: false } }: { plugin: string; listen: BotListenView; unread?: string; back: () => void; onDone: (owner: { id: string; name?: string }, group?: { id: string; title: string }) => void; initial?: BotListenStatus }) {
  const [state, setState] = useState<BotListenStatus>(initial);
  const [manual, setManual] = useState("");
  const [manualGroup, setManualGroup] = useState("");
  /** Why the watch is gone (Household restarted, or forgot it): only Back is left, to give the token again. */
  const [gone, setGone] = useState<string>();
  const action = useAction();
  /** The bot's chat in Telegram (its @username's link), to write to it there. */
  const link = `https://t.me/${listen.bot.replace(/^@/, "")}`;

  // The watch: asked about every two seconds while it goes on.
  useEffect(() => {
    if (state.status !== "waiting" || gone) return;
    const ask = () => void api.botListen(plugin, listen.id).then(setState, (error) => { if (error instanceof Error && error.message.startsWith("no such")) setGone(error.message); });
    ask();
    const timer = setInterval(ask, 2000);
    return () => clearInterval(timer);
  }, [plugin, listen.id, state.status, gone]);

  const again = () => action.run(async () => setState(await api.listenAgain(plugin, listen.id)));
  const recheck = () => action.run(async () => setState(await api.checkGroup(plugin, listen.id)));
  const typed = state.status === "timeout" || state.status === "failed" || state.status === "manual";
  const group = state.group;
  const groupReady = !state.needsGroup || (!!group && group.problems.length === 0);
  const ready = !!state.contact && groupReady;
  const typedReady = TELEGRAM_USER_ID.test(manual.trim()) && (!state.needsGroup || groupReady || TELEGRAM_GROUP_ID.test(manualGroup.trim()));
  const next = () => {
    if (ready) return onDone({ id: state.contact!.id, name: state.contact!.name }, group && { id: group.id, title: group.title });
    onDone({ id: manual.trim() }, group && groupReady ? { id: group.id, title: group.title } : state.needsGroup ? { id: manualGroup.trim(), title: manualGroup.trim() } : undefined);
  };

  return (
    <Screen title={`Connect ${listen.bot}`} back={back}
      primary={!gone && <button className="btn primary" disabled={!(ready || (typed && typedReady))} onClick={next}>Next</button>}
      extra={!gone && state.contact && <button className="btn" onClick={again}>Not me</button>}
    >
      {gone && <p className="error" role="alert">{gone}</p>}
      {!gone && (
        <ol className="setup-check">
          <CheckLine ok={!!state.contact}>
            {state.contact
              ? <>Owner: <b>{state.contact.name}</b>{state.contact.username ? ` (@${state.contact.username})` : ""}</>
              : unread ? <>Your Telegram id, typed below: you become the workspace's owner.</>
              : <>Open <a className="text-link" href={link} target="_blank" rel="noreferrer">{link}</a> and send the bot any message in a private chat (pressing <b>Start</b> works): you become the workspace's owner.</>}
          </CheckLine>
          {state.needsGroup && (
            <CheckLine ok={groupReady}>
              {!group && unread && <>Add the bot to your group as an admin (Manage topics, Delete messages), and type the group's id below.</>}
              {!group && !unread && <>Add the bot to your group as an admin (Manage topics, Delete messages); if it is in the group already, send <code>/start@{listen.bot.replace(/^@/, "")}</code> there. Household finds it by itself.</>}
              {group && group.problems.length === 0 && <>Group: <b>{group.title}</b></>}
              {group && group.problems.length > 0 && (
                <Stack gap={2}>
                  <span>Group <b>{group.title}</b> still needs: {group.problems.join("; ")}.</span>
                  <span><button type="button" className="btn small" disabled={action.busy} onClick={recheck}>Check again</button></span>
                </Stack>
              )}
            </CheckLine>
          )}
        </ol>
      )}
      {!gone && state.status === "waiting" && !ready && <p className="hint">Waiting…</p>}
      {!gone && typed && !ready && (
        <Stack gap={3}>
          <p className="hint">
            {unread ? `${unread} ` : state.status === "timeout" ? "Nothing came in time. " : state.status === "failed" ? `Household could not read the bot's messages (${state.error}). ` : "Household already runs this bot, so it cannot watch it here. "}
            Enter the ids instead (<a className="text-link" href="https://t.me/userinfobot" target="_blank" rel="noreferrer">@userinfobot</a> tells yours){state.status !== "manual" && <>, or <button type="button" className="text-btn plain" onClick={again}>wait again</button></>}.
          </p>
          {!state.contact && <TextField label="Your Telegram id" mono inputMode="numeric" value={manual} onChange={setManual} placeholder="123456789" />}
          {state.needsGroup && !groupReady && <TextField label="Group id" mono value={manualGroup} onChange={setManualGroup} placeholder="-1001234567890" hint="In Telegram Web, the part of the group's address after #." />}
        </Stack>
      )}
      {action.shown}
    </Screen>
  );
}

function SlackTokens({ option, back, onDone }: { option: ChannelOption; back: () => void; onDone: (tokens: { token: string; appToken: string }) => void }) {
  const [token, setToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const action = useAction();
  return (
    <Screen title={option.label} back={back} primary={<button className="btn primary" disabled={!token.trim() || !appToken.trim()} onClick={() => action.run(async () => {
      if (!/^xoxb-[A-Za-z0-9-]{20,}$/.test(token.trim())) throw new Error("Paste the Bot User OAuth Token (xoxb-…).");
      if (!/^xapp-[A-Za-z0-9-]{20,}$/.test(appToken.trim())) throw new Error("Paste the app-level token (xapp-…).");
      onDone({ token: token.trim(), appToken: appToken.trim() });
    })}>Next</button>}>
      <Guide steps={option.steps} />
      <TextField label="Bot token" type="password" mono value={token} onChange={setToken} placeholder="xoxb-…" />
      <TextField label="App-level token" type="password" mono value={appToken} onChange={setAppToken} placeholder="xapp-…" />
      {action.shown}
    </Screen>
  );
}

function SlackOwner({ plugin, house, kind, tokens, back, onDone }: { plugin: string; house: string; kind: string; tokens: { token: string; appToken: string }; back: () => void; onDone: (member: string, owner: string) => void }) {
  const [member, setMember] = useState("");
  const action = useAction();
  return (
    <Screen title="Your Slack account" hint="You become the workspace's owner. Household finds your DM with the app; nothing is sent." back={back} primary={
      <button className="btn primary" disabled={action.busy || !member.trim()} onClick={() => action.run(async () => {
        const found = await api.memberChat(plugin, house, kind, tokens, member.trim());
        onDone(member.trim(), found.owner);
      })}>{action.busy ? "Finding your DM…" : "Next"}</button>
    }>
      <Guide steps={SLACK_MEMBER_STEPS} />
      <TextField label="Member ID" mono value={member} onChange={setMember} placeholder="U0123456789" />
      {action.shown}
    </Screen>
  );
}

// ── Bot: its model and reasoning effort ─────────────────────────────────────────────────────────────────────

/** The bot's harness (the one the chosen key's provider runs) and the models it offers, as `/api/me` describes it. */
export interface BotHarnessView { label: string; defaultModel: string; models: BotModelOption[] }

function botOf(setup: SetupCatalog, agents: SetupAgent[], provider: string): BotHarnessView | undefined {
  const offered = setup.providers.find((each) => each.id === provider);
  const agent = agents.find((each) => each.name === offered?.harness);
  if (!offered || !agent) return undefined;
  return { label: offered.harnessLabel, defaultModel: agent.defaultModel, models: botModelOptions(agent.models, (id) => agent.modelOptions?.find((each) => each.id === id)) };
}

/** The bot's harness, model and effort in a line: what is chosen, else the defaults. */
function botSummary(bot: BotHarnessView | undefined, chosen: BotDraft | undefined): string {
  if (!bot) return "No harness";
  const model = bot.models.find((each) => each.id === (chosen?.model ?? bot.defaultModel));
  const effort = chosen?.reasoningEffort ?? model?.defaultEffort;
  return [bot.label, model?.label ?? chosen?.model ?? bot.defaultModel, effort && `effort ${effort}`].filter(Boolean).join(" · ");
}

/** A choice's label, with the default marked. */
const marked = (label: string, isDefault: boolean) => <span className="setup-option">{label}{isDefault && <span className="soon">Default</span>}</span>;

/**
 * The draft with one more choice: an account whose harness is another drops the bot's choices (they were that harness's
 * models and efforts), so the bot goes back to the new harness's defaults.
 */
export function withChoice<K extends keyof SetupDraft>(setup: SetupCatalog, draft: SetupDraft, key: K, value: SetupDraft[K]): SetupDraft {
  const next: SetupDraft = { ...draft, [key]: value };
  const harnessOf = (choice?: KeyDraft) => choice && setup.providers.find((each) => each.id === choice.provider)?.harness;
  if (key === "key" && harnessOf(value as KeyDraft | undefined) !== harnessOf(draft.key)) delete next.bot;
  return next;
}

/** What the bot step starts from: the choices made, where they still are the harness's; else its defaults ("": follow the harness). */
export function botStart(bot: BotHarnessView, chosen?: BotDraft): { model: string; effort: string } {
  const model = chosen?.model !== undefined && bot.models.some((each) => each.id === chosen.model) ? chosen.model : "";
  const efforts = bot.models.find((each) => each.id === (model || bot.defaultModel))?.efforts ?? [];
  const effort = chosen?.reasoningEffort !== undefined && efforts.includes(chosen.reasoningEffort) ? chosen.reasoningEffort : "";
  return { model, effort };
}

/**
 * The bot's draft from the step's pickers ("": a default): nothing when both are defaults; an effort of its own with the
 * model it was chosen for, as shown (the harness's default then), so what is made is what was reviewed.
 */
export function botDraftOf(bot: BotHarnessView, model: string, effort: string): BotDraft {
  if (!effort) return model ? { model } : {};
  return { model: model || bot.defaultModel, reasoningEffort: effort };
}

/** The bot step's pickers' value of a choice: "" for the one that follows the harness, and for a marked default. */
const pickValue = (pick: BotPick) => (pick.isDefault ? "" : pick.value ?? "");

export function BotStep({ bot, chosen, onDone }: { bot: BotHarnessView | undefined; chosen?: BotDraft; onDone: (bot: BotDraft) => void }) {
  const start = bot ? botStart(bot, chosen) : { model: "", effort: "" };
  const [model, setModel] = useState(start.model);
  const [effort, setEffort] = useState(start.effort);
  if (!bot) return <Screen title="Which model will the bot run on?"><p className="hint" role="status">No harness runs this key's bots now.</p></Screen>;
  const declared = bot.models.find((each) => each.id === (model || bot.defaultModel));
  const efforts = effortPicks(declared);
  const pick = (value: string) => {
    setModel(value);
    setEffort("");
  };
  return (
    <Screen title={`Which model will ${DEFAULT_BOT.title} run on?`} hint={`${bot.label}'s models. Optional: the defaults are chosen until you choose another.`}
      primary={<button className="btn primary" onClick={() => onDone(botDraftOf(bot, model, effort))}>Next</button>}>
      <ChoiceList label="Model" value={model} onChange={pick} options={modelPicks(bot.defaultModel, bot.models).map((each) => ({ value: pickValue(each), label: marked(each.label, each.isDefault) }))} />
      {efforts.length > 1 && <ChoiceList label="Reasoning effort" value={effort} onChange={setEffort} options={efforts.map((each) => ({ value: pickValue(each), label: marked(each.label, each.isDefault) }))} />}
    </Screen>
  );
}

// ── Review: everything chosen, made at once ─────────────────────────────────────────────────────────────────

/** The setup's choices as the one request that makes them; undefined while one is missing. */
export function setupFields(draft: SetupDraft): SetupFields | undefined {
  const { key, workspace, channel } = draft;
  if (!key || !workspace || channel === undefined) return undefined;
  return {
    key: key.pasted ? { name: key.name, provider: key.provider, value: key.pasted, note: key.label } : key.saw ? { name: key.name, saw: key.saw } : key.name,
    workspace,
    channel: channel?.telegram ? { telegram: { listen: channel.telegram.listen, owner: channel.telegram.owner.id, ...(channel.telegram.group ? { chat: channel.telegram.group.id } : {}) } }
      : channel?.slack ? { slack: { token: channel.slack.token, appToken: channel.slack.appToken, member: channel.slack.member } }
      : null,
    ...(draft.bot && (draft.bot.model || draft.bot.reasoningEffort) ? { bot: draft.bot } : {}),
  };
}

export function ReviewStep({ draft, agents, setup, open, refresh, onMade }: { draft: SetupDraft; agents: SetupAgent[]; setup: SetupCatalog; open: (step: StepId) => void; refresh: () => Promise<void>; onMade: (house: WorkspaceView, applying: boolean) => void }) {
  const action = useAction();
  const [slow, setSlow] = useState(false);
  const fields = setupFields(draft);
  const { key, workspace, channel } = draft;
  const offered = setup.providers.find((provider) => provider.id === key?.provider);
  const harness = offered?.harness;
  const size = workspace && defaultBotSize(workspace);
  const row = (step: StepId | undefined, title: string, value: ReactNode, detail?: ReactNode) => (
    <ListRow key={title} actions={step && !action.busy ? <button type="button" className="btn small" onClick={() => open(step)}>Change</button> : undefined}>
      <Cell><span className="strong">{title}</span></Cell>
      <Cell><span className="cell-lines"><span>{value}</span>{detail && <span className="hint">{detail}</span>}</span></Cell>
    </ListRow>
  );
  const owner = channel?.telegram ? [`owner ${channel.telegram.owner.name ?? channel.telegram.owner.id}`, channel.telegram.group && `group ${channel.telegram.group.title}`].filter(Boolean).join(" · ") : channel?.slack ? `owner ${channel.slack.owner}` : undefined;
  return (
    <Screen title="Ready to set it all up" hint="Nothing is made yet. One press makes all of it; if anything fails, nothing is left half made."
      primary={<button className="btn primary" disabled={!fields || action.busy || !agents.some((each) => each.name === harness)} onClick={() => action.run(async () => {
        const timer = setTimeout(() => setSlow(true), 4000);
        try {
          const made = await api.setUp(fields!);
          await refresh();
          onMade(made.house!, !!made.applying);
        } finally {
          clearTimeout(timer);
          setSlow(false);
        }
      })}>{action.busy ? "Setting up…" : "Set it all up"}</button>}
    >
      <List columns="minmax(0, 0.5fr) minmax(0, 1.5fr) auto">
        {row("account", "Account", key ? `${providerLabel(setup, key.provider)} · key ${key.name}` : "—", key?.pasted ? "pasted here; saved with the rest" : undefined)}
        {row("workspace", "Workspace", workspace ? workspace.name : "—", workspace && `${workspace.cpus} vCPU · ${gib(workspace.memoryMiB)}`)}
        {row("channel", "Channel", channel === null ? "None yet" : channel ? [channel.label, channel.bot].filter(Boolean).join(" · ") : "—", owner)}
        {row(key ? "bot" : undefined, "Bot", `🤖 ${DEFAULT_BOT.title}`, size && [key ? botSummary(botOf(setup, agents, key.provider), draft.bot) : (offered ?? setup.providers[0])?.harnessLabel ?? "No harness", `${size.cpus} vCPU`, gib(size.memoryMiB)].join(" · "))}
      </List>
      {action.busy && <p className="setup-state"><span className="dot busy" aria-hidden />Got everything. Setting it up, please wait…</p>}
      {slow && <p className="hint">Still setting up: Household applies changes one at a time, and a bot that is starting holds them for a moment.</p>}
      {action.shown}
    </Screen>
  );
}

// ── Done ────────────────────────────────────────────────────────────────────────────────────────────────────

export function DoneStep({ house, channel, applying }: { house: WorkspaceView; channel?: ChannelDraft; applying: boolean }) {
  const pet = house.pets.find((each) => !each.sideworker);
  const state = pet ? petState(pet.state) : undefined;
  // plugin-ids: the setup page offers Telegram's kinds until plugins bring their own setup pages (step 5)
  const group = channel?.kind === "telegram-group";
  const link = !group && channel?.bot?.startsWith("@") ? `https://t.me/${channel.bot.slice(1)}` : undefined;
  // plugin-ids: as above, the setup page's Telegram words until step 5
  const where = channel?.kind === "telegram-private" ? ". It answers in its own thread." : ".";
  return (
    <Screen title={`${pet?.display ?? "Your bot"} is ready`} hint={applying ? "Household is still applying it: the bot starts in a minute or two (its first start downloads its VM image)." : "The first start downloads the bot's VM image: give it a minute or two."}
      primary={<button className="btn primary" onClick={() => navigate(workspacePath(house.name))}>Open workspace</button>}
      extra={pet && <Link className="btn" href={botPath(house.name, pet.name)}>Bot settings</Link>}
    >
      {state && <p className="setup-state"><span className={`dot ${state.tone}`} aria-hidden />{state.label}</p>}
      {/* Not a slow first start: a channel Household can't read until what keeps it unread is dealt with. */}
      {channel?.unread && <p className="error" role="alert">{channel.bot ?? "The bot"} may not hear you yet. {channel.unread}</p>}
      {!channel?.unread && link && <p>Now write to it: open <a className="text-link" href={link} target="_blank" rel="noreferrer">{link}</a>{where}</p>}
      {!channel?.unread && group && <p>Now write to it in your Telegram group: it has its own topic there.</p>}
      {channel?.kind === "slack-private" /* plugin-ids: the setup page's Slack words until step 5 */ && <p>Now write to it in your DM with the Slack app.</p>}
      {!channel && <p className="hint">Connect a channel on the workspace's Channels page to talk to it.</p>}
      <LoginServiceLine />
      <p className="hint">Another workspace? <Link className="text-link" href="/setup">Set one up</Link>.</p>
    </Screen>
  );
}
