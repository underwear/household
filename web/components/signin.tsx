import { useEffect, useRef, useState, type ReactNode } from "react";
import type { KeyInput } from "../../src/core/onboarding";
import { api, type SigninView, type SourceSigninStateView, type SourceSigninView } from "../api";
import { TextField } from "./fields";
import { shortWhen } from "./when";

/*
 * One sign-in through a credential source, whichever it is, by its flow kind (`GET /api/sources` says each source's):
 * `code`, a link Household gets from a VM it boots for the harness's own login, then the code its page shows typed
 * back; `device`, a link and a one-time code entered there, finished on the provider's page. The words are core's;
 * the source gives only its service's name and what signing in through it means (`about`, shown as plain text). The
 * link and codes are shown to the owner here and kept nowhere else (never in the browser's storage).
 */

/** A sign-in's source, as the setup catalog names it. */
export type SigninInput = Extract<KeyInput, { kind: "signin" }>;

/** What a sign-in's start is doing, in words: the first one downloads the VM's image, which takes minutes. */
export function signinPhaseText(progress: NonNullable<SourceSigninStateView["progress"]>, now = Date.now()): string {
  const elapsed = Math.max(0, Math.round((now - progress.since) / 1000));
  const took = elapsed >= 5 ? ` (${elapsed >= 60 ? `${Math.floor(elapsed / 60)} min ${elapsed % 60} s` : `${elapsed} s`})` : "";
  switch (progress.phase) {
    case "renewal": return `Waiting for the key's renewal under way to finish${took}…`;
    case "queued": return `Waiting for a sign-in VM: two at most run at once${took}…`;
    case "image": return `Downloading the sign-in VM's image: only the first time, it can take several minutes${took}.`;
    case "booting": return `Booting the sign-in VM${took}…`;
    case "login": return `Starting the sign-in in the VM${took}…`;
  }
}

/** What a device sign-in's state, as asked by key, means for the one this page started (`started`, its id). */
export type DeviceProgress = { kind: "waiting" } | { kind: "done" } | { kind: "ended"; why: string };

/**
 * A device sign-in's state, asked by key (`GET /api/sources/:id/signin/:key`), for the sign-in this page started: it
 * is another's (one started since replaced it) or none (it ended, or Household restarted), it failed, it is done, or
 * it still waits. Only this page's own sign-in can finish it.
 */
export function deviceProgress(state: SourceSigninStateView, started: string, key: string, service: string): DeviceProgress {
  if (state.id !== started) return { kind: "ended", why: state.id === null ? "The sign-in ended before it finished (or Household restarted): start again." : `Another sign-in of key ${key} started meanwhile; this one ended.` };
  if (state.status === "failed") return { kind: "ended", why: state.error ?? `The ${service} sign-in did not finish; no key was saved.` };
  return state.status === "done" ? { kind: "done" } : { kind: "waiting" };
}

/**
 * What a page leaving a sign-in half-way cancels: `signin`, sent as `?id=`, so only that sign-in goes if it is still
 * the key's (a sign-in started elsewhere since is left alone); `signin` undefined, whatever is under way for the key
 * (a code sign-in's start still coming up, which has no id yet); undefined, nothing (none under way here). A device
 * sign-in has its id before its start is asked for (`attempt`, the page's own): its start under way is cancelled by it.
 */
export function cancelOnLeave(flow: "code" | "device", under: { link?: string; device?: string; attempt?: string; pending: boolean }): { signin: string | undefined } | undefined {
  if (flow === "device") return under.device !== undefined ? { signin: under.device } : under.pending && under.attempt !== undefined ? { signin: under.attempt } : undefined;
  if (under.link !== undefined) return { signin: under.link };
  // A code start under way: by the page's own id when it gave one (never a successor's of the key), else the key's start.
  return under.pending ? { signin: under.attempt } : undefined;
}

/** A device sign-in under way, as the page shows it: bound to the key it was started for. */
interface DeviceLogin { id: string; key: string; url: string; code: string }

/**
 * A device sign-in's start, bound at submit to its source, key and id (M4): its id chosen before it asks, a cancel by
 * that id at any time (a start still coming up too), and an answer that comes after a cancel ignored.
 */
export class DeviceStart {
  readonly id: string;
  private cancelled = false;
  private readonly ended = Promise.withResolvers<undefined>();
  constructor(readonly source: string, readonly key: string, private readonly calls: {
    start(source: string, key: string, attempt: string): Promise<SourceSigninView>;
    cancel(source: string, key: string, attempt: string): Promise<{ tooLate?: boolean } | void>;
  }, id: string = crypto.randomUUID()) { this.id = id; }

  /** Whether it was not cancelled. */
  get live(): boolean { return !this.cancelled; }

  /** Its start: its answer, or undefined once cancelled (at once, whatever the request is still doing). */
  async start(): Promise<SourceSigninView | undefined> {
    const asked = this.calls.start(this.source, this.key, this.id);
    try {
      const answer = await Promise.race([asked, this.ended.promise]);
      return this.cancelled ? undefined : answer;
    } catch (error) {
      if (this.cancelled) return undefined;
      throw error;
    } finally { asked.catch(() => {}); }
  }

  /** Cancels it by its id; `tooLate`: it was being saved already (its outcome still comes). */
  async cancel(): Promise<{ tooLate: boolean }> {
    this.cancelled = true;
    this.ended.resolve(undefined);
    const answer = await this.calls.cancel(this.source, this.key, this.id).catch(() => undefined);
    return { tooLate: (answer as { tooLate?: boolean } | undefined)?.tooLate === true };
  }
}
/** A code sign-in waiting for its code. */
interface CodeLogin { id: string; url: string }

/**
 * Key `name`'s sign-in through `input`'s source (none: no sign-in, every step a no-op). `start` gets its link (and a
 * device sign-in's code); a code sign-in then `finish`es with the code its page shows; a device sign-in ends on its own
 * (asked about every two seconds): `onSignedIn` then, or `error` says why not. While a code sign-in's VM comes up,
 * `status` says what it is doing. Leaving cancels a sign-in still under way, its VM too if it is still coming up.
 */
export function useSignin(input: SigninInput | undefined, name: string, onSignedIn: () => void) {
  const [about, setAbout] = useState<string[]>();
  const [error, setError] = useState<string>();
  const [link, setLink] = useState<CodeLogin>();
  const [device, setDevice] = useState<DeviceLogin>();
  const [code, setCode] = useState("");
  const [starting, setStarting] = useState(false);
  const [progress, setProgress] = useState<SourceSigninStateView["progress"]>(null);
  const source = input?.source;
  const service = input?.service ?? "";
  const open = useRef<string | undefined>(undefined);
  const pending = useRef(false);
  /** A code sign-in's own id while its start is under way (M6). */
  const codeAttempt = useRef<string | undefined>(undefined);
  /** A device sign-in's start under way, bound to its source, key and own id (M4). */
  const pendingStart = useRef<DeviceStart | undefined>(undefined);
  const signedIn = useRef(onSignedIn);
  signedIn.current = onSignedIn;

  // What signing in through it means, as the running Household's source says (none here: it makes no such sign-in).
  useEffect(() => {
    if (source === undefined) return;
    let stopped = false;
    void api.sources().then((sources) => {
      if (stopped) return;
      const found = sources.find((each) => each.id === source);
      if (found) setAbout(found.about);
      else setError(`This Household makes no ${service} sign-ins now.`);
    }, () => undefined);
    return () => { stopped = true; };
  }, [source, service]);

  // A sign-in left half-way goes with the screen: a code sign-in waiting for its code, or any start still under way.
  const current = useRef({ source, name, flow: input?.flow });
  current.current = { source, name, flow: input?.flow };
  useEffect(() => () => {
    const { source: from, name: key, flow } = current.current;
    if (from === undefined || flow === undefined) return;
    const cancel = flow === "code"
      ? cancelOnLeave("code", { ...(open.current ? { link: open.current } : {}), ...(codeAttempt.current ? { attempt: codeAttempt.current } : {}), pending: pending.current })
      : cancelOnLeave("device", { ...(pendingStart.current ? { attempt: pendingStart.current.id } : {}), pending: pending.current });
    // A device start is cancelled for the key it was started for, whatever the name field says now.
    const bound = flow === "device" ? pendingStart.current : undefined;
    if (bound && cancel) { void bound.cancel(); return; }
    if (cancel) void api.cancelSignin(from, key, cancel.signin).catch(() => undefined);
  }, []);

  // While a sign-in's start is under way: how far it has got (each answer is new: the elapsed time moves with it).
  useEffect(() => {
    if (!starting || source === undefined) return;
    let stopped = false;
    // A device start's progress is its own (by its id and key), never a successor's while it unwinds.
    const bound = pendingStart.current;
    const poll = () => void api.signinState(source, bound?.key ?? name).then((state) => {
      if (stopped) return;
      setProgress(bound && state.id !== bound.id ? null : state.progress);
    }, () => undefined);
    poll();
    const timer = setInterval(poll, 1500);
    return () => { stopped = true; clearInterval(timer); setProgress(null); };
  }, [starting, source, name]);

  // A device sign-in: followed until it is done, fails, or ends some other way (replaced, or Household restarted).
  useEffect(() => {
    if (!device || source === undefined) return;
    const done = signedIn.current;
    let stopped = false;
    let over = false;
    const end = (why?: string) => { over = true; clearInterval(timer); setDevice(undefined); if (why) setError(why); };
    const timer = setInterval(() => {
      void api.signinState(source, device.key).then((state) => {
        if (stopped) return;
        const now = deviceProgress(state, device.id, device.key, service);
        if (now.kind === "ended") end(now.why);
        else if (now.kind === "done") { end(); done(); }
      }, () => undefined);
    }, 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
      const cancel = over ? undefined : cancelOnLeave("device", { device: device.id, pending: false });
      if (cancel) void api.cancelSignin(source, device.key, cancel.signin).catch(() => undefined);
    };
  }, [device, source, service]);

  const start = async () => {
    if (source === undefined) return;
    setError(undefined);
    setStarting(true);
    pending.current = true;
    // A device sign-in is bound here, at submit, to its source, key and own id: whatever the page does meanwhile.
    const run = input?.flow === "device" ? new DeviceStart(source, name, { start: api.startSignin, cancel: api.cancelSignin }) : undefined;
    pendingStart.current = run;
    try {
      // A code sign-in's own id too, chosen before it asks: a cancel before its link names that attempt alone (M6).
      const attempt = run ? undefined : crypto.randomUUID();
      codeAttempt.current = attempt;
      const started = run ? await run.start() : await api.startSignin(source, name, attempt);
      // Cancelled meanwhile (or replaced by another start of this page's): its late answer is not this page's any more.
      if (!started || (run && pendingStart.current !== run)) return;
      if (started.flow === "device") setDevice({ id: started.id, key: run?.key ?? name, url: started.url, code: started.code });
      else {
        open.current = started.id;
        setLink({ id: started.id, url: started.url });
        setCode("");
      }
    } finally {
      if (!run || pendingStart.current === run) {
        pending.current = false;
        pendingStart.current = undefined;
        setStarting(false);
      }
    }
  };
  /**
   * Cancels what is under way: a device sign-in's start coming up (by its own id, for its own key; its late answer
   * ignored), or one waiting for the person. Too late (being saved already) is said.
   */
  const cancel = () => {
    const run = pendingStart.current;
    pendingStart.current = undefined;
    pending.current = false;
    setStarting(false);
    if (run) void run.cancel().then(({ tooLate }) => { if (tooLate) setError("Too late to cancel: the sign-in was already being saved."); });
    else if (device && source !== undefined) {
      void api.cancelSignin(source, device.key, device.id).then((answer) => { if (answer?.tooLate) setError("Too late to cancel: the sign-in was already being saved."); }, () => undefined);
    }
    setDevice(undefined);
  };
  const finish = async () => {
    if (source === undefined || !link) throw new Error("Get the sign-in link first.");
    if (!code.trim()) throw new Error(`Paste the code ${service}'s page shows.`);
    try {
      return await api.finishSignin(source, link.id, code.trim());
    } finally {
      // A link is taken once: whatever happened, the next try starts over.
      open.current = undefined;
      setLink(undefined);
    }
  };

  const steps: ReactNode = link ? (
    <>
      <ol className="signin-steps">
        <li>
          <a className="text-link" href={link.url} target="_blank" rel="noreferrer">Open {service}'s sign-in page</a> on any device, your phone too, and sign in to the account your bots should use.
        </li>
        <li>Paste the code it shows you.</li>
      </ol>
      <TextField label="Code" mono value={code} onChange={setCode} hint="The link works once, for 10 minutes." />
    </>
  ) : device ? (
    <div className="setup-code">
      <span>Open <a className="text-link" href={device.url} target="_blank" rel="noreferrer">{device.url}</a> and enter</span>
      <code className="setup-code-value">{device.code}</code>
      <span className="hint">Waiting for you to finish…</span>
    </div>
  ) : undefined;
  const status = starting && (
    <p className="hint busy" role="status" aria-live="polite">{progress ? signinPhaseText(progress) : `Starting ${service}'s sign-in…`}</p>
  );
  const aboutLines = !link && !device && about && <SigninAbout lines={about} />;
  return {
    steps, status, about: aboutLines, error, start, finish,
    /** A code sign-in's link is out: the next step is its code. */
    linked: !!link,
    /** A device sign-in waits for the provider's page, which the primary button cannot finish: offer Cancel instead. */
    waiting: !!device,
    /** A device sign-in's start is coming up (its VM's image, its boot): it can be cancelled already. */
    startingDevice: starting && input?.flow === "device",
    cancel,
    started: !!link || !!device,
  };
}

/** What signing in through a source means, in its own sentences: shown as text, never as markup. */
export function SigninAbout({ lines }: { lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return <ul className="signin-about">{lines.map((line, index) => <li key={index} className="hint">{line}</li>)}</ul>;
}

/** Whose a sign-in is: «igor@… · Zendrop · team», or the service's account when it says nothing more. */
export function signinAccount(signin: SigninView, service: string): string {
  return [signin.email, signin.orgName, signin.subscriptionType].filter(Boolean).join(" · ") || `${service} account`;
}

const DAY = 86_400_000;

/** A sign-in's line in the key list: renewed when, ends when (a warning in its last five days, an error once over). */
export function SigninLine({ signin, now = Date.now() }: { signin: SigninView; now?: number }) {
  const ends = signin.endsAt;
  const left = ends === null ? undefined : ends - now;
  const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  if (left !== undefined && left <= 0) return <span className="error">Sign-in ended {day(ends!)}: its bots get no answers. Sign in again.</span>;
  const renewed = signin.renewedAt ? `renewed ${ago(now - signin.renewedAt)}` : "kept fresh by Household";
  // When its current token runs out (renewed well before): said when known, with its day unless that is today; one
  // that has run out already is said so (a renewal that did not come).
  const token = signin.expiresAt <= 0 ? "" : signin.expiresAt > now ? ` · token until ${shortWhen(signin.expiresAt, now)}` : ` · token ended ${shortWhen(signin.expiresAt, now)}`;
  return (
    <span className={left !== undefined && left < 5 * DAY ? "warning" : "hint"}>
      {renewed}{token}{ends !== null && ` · sign in again by ${day(ends)}`}
    </span>
  );
}

function ago(ms: number): string {
  if (ms < 60 * 60_000) return `${Math.max(1, Math.round(ms / 60_000))} min ago`;
  if (ms < DAY) return `${Math.round(ms / (60 * 60_000))}h ago`;
  return `${Math.round(ms / DAY)}d ago`;
}
