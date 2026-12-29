import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type ServiceOutcome, type ServiceView } from "../api";
import { serviceHeadline, serviceNotes } from "../../src/core/login-service";
import { useDialog } from "./dialog";
import { Switch } from "./fields";
import { Section } from "./layout";

/** Whether the switch can be turned: on a system with a login service, with nothing else running Household and no file of another's at its place. */
export const serviceTurnable = (view: ServiceView, on: boolean): boolean => (on
  ? !view.unavailable && view.elsewhere.length === 0 && !view.unchecked?.length && (view.kind === "missing" || view.kind === "ours") && !view.otherDirs && view.household?.runs !== "command"
  : view.kind === "ours" && !view.otherDirs && view.household?.runs !== "command");

/** What the owner is told once a change is answered (the page may go away right after, with the Household it talks to). */
export function serviceDoneWords(outcome: Pick<ServiceOutcome, "done" | "next">): string {
  if (outcome.next === "take-over") return "Household is moving under its login service: it restarts in a minute or two, and this page reconnects";
  if (outcome.next === "restart") return "Household restarts through its login service: this page reconnects in a minute or two";
  if (outcome.next === "stop") return "The login service is removed: Household stops now. Run it again with house start";
  if (outcome.done === "removed") return "The login service is removed: Household won't start when you log in";
  if (outcome.done === "already") return "Household already runs as a login service";
  return "Household runs as a login service now";
}

/** What the section shows while Household goes away and comes back after a change. */
export type ServicePhase = "moving" | "stopped" | "unanswered" | undefined;

/** A confirmation as the dialog shows it. */
export interface ServicePlan { title: string; body: string; confirmLabel: string; danger?: boolean; safe?: boolean }

/** The confirmation for turning it `on` or off from `view`: what happens to this very Household said first. */
export function servicePlan(view: ServiceView, on: boolean): ServicePlan {
  if (on) {
    const outside = view.household?.runs === "outside";
    return {
      title: "Run Household when you log in?",
      body: outside
        ? "Household then starts whenever you log in, and again whenever it exits. This Household, running in a terminal or in the background now, stops and starts again under the service in a minute or two; its bots keep running, and this page reconnects."
        : "Household then starts whenever you log in, and again whenever it exits.",
      confirmLabel: "Turn on",
    };
  }
  const stops = view.household?.runs === "service";
  return {
    title: "Stop running Household when you log in?",
    body: stops
      ? "Household stops now, and this page with it. It won't start when you log in: run it again with house start in a terminal, or house service install."
      : "Household won't start when you log in any more.",
    confirmLabel: stops ? "Turn off and stop Household" : "Turn off",
    ...(stops ? { danger: true, safe: true } : {}),
  };
}

export interface ServiceSwitchDeps {
  api: { service(): Promise<ServiceView>; installService(takeOver: boolean, pid?: number): Promise<ServiceOutcome>; removeService(): Promise<ServiceOutcome> };
  /** What the section shows: the view as it is now, and while Household goes away and comes back. */
  show(view: ServiceView | undefined, phase: ServicePhase): void;
  notify(text: string, warning?: boolean): void;
  wait?(ms: number): Promise<void>;
  /** How many times the view is asked for again while Household comes back (every 3 s). */
  tries?: number;
}

/** A take-over refused because another Household runs now than the one confirmed: ask again, for it. */
export class AskAgain extends Error {
  constructor(readonly view: ServiceView) { super("Another Household runs now than the one you confirmed: confirm again"); }
}

/**
 * The switch's changes, apart from React: `apply` asks for the change confirmed from `view` (the take-over for that
 * very Household's pid), then shows the view as it is after it, waiting for Household to come back when the change
 * restarts or stops it. A take-over of another Household than the one confirmed throws `AskAgain` with the view now.
 */
export function serviceSwitch({ api: calls, show, notify, wait = (ms) => new Promise((done) => setTimeout(done, ms)), tries = 60 }: ServiceSwitchDeps) {
  const settle = async (outcome: ServiceOutcome): Promise<void> => {
    notify(serviceDoneWords(outcome));
    if (outcome.next === undefined || outcome.next === "start") { show(await calls.service(), undefined); return; }
    show(outcome.view, outcome.next === "stop" ? "stopped" : "moving");
    if (outcome.next === "stop") return;
    // Household goes away and comes back: asked again until one other than the one that ran answers.
    for (let attempt = 0; attempt < tries; attempt++) {
      await wait(3_000);
      const view = await calls.service().catch(() => undefined);
      if (view && view.household?.pid !== outcome.before) { show(view, undefined); return; }
    }
    show(outcome.view, "unanswered");
  };
  return {
    async apply(view: ServiceView, on: boolean): Promise<void> {
      if (!on) return settle(await calls.removeService());
      const outside = view.household?.runs === "outside" ? view.household.pid : undefined;
      try {
        await settle(await calls.installService(outside !== undefined, outside));
      } catch (error) {
        if (error instanceof ApiError && error.status === 409 && (error.data as { takeOver?: boolean } | undefined)?.takeOver) throw new AskAgain(await calls.service());
        throw error;
      }
    },
  };
}

/** The switch and what it says, from a view (the section loads it). */
export function ServiceControl({ view, error, busy, phase, onChange, onUpdate }: { view: ServiceView | undefined; error: string; busy: boolean; phase?: ServicePhase; onChange: (on: boolean) => void; onUpdate?: () => void }) {
  const on = view?.installed ?? false;
  return (
    <>
      <Switch label="Run Household when you log in" on={on} disabled={busy || phase !== undefined || !view || !serviceTurnable(view, !on)} onChange={onChange} />
      {view === undefined && !error && <p className="muted">Loading…</p>}
      {phase === "moving" && <p className="muted">Household is restarting under its service: this page reconnects in a minute or two…</p>}
      {phase === "stopped" && <p className="muted">Household stopped. Run it again with house start in a terminal.</p>}
      {phase === "unanswered" && <p className="error" role="alert">Household hasn't come back yet: house service status in a terminal says what runs.</p>}
      {view && phase === undefined && <p className="muted">{serviceHeadline(view).replace(/^Run Household when you log in: /, "")}</p>}
      {view && phase === undefined && serviceNotes(view).length > 0 && (
        <div className="banner" role="note">
          <ul className="stack gap-1">
            {serviceNotes(view).map((note) => <li key={note}>{note}</li>)}
          </ul>
        </div>
      )}
      {view && phase === undefined && view.kind === "ours" && view.outdated && !view.otherDirs && serviceTurnable(view, false) && onUpdate && (
        <button type="button" className="btn small" disabled={busy} onClick={onUpdate}>Update its settings</button>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <p className="muted">
        From a terminal: <code>house service status</code>, <code>house service install</code>, <code>house service remove</code>.
      </p>
    </>
  );
}

/**
 * Household's login service (a launchd agent, a systemd user unit): it starts Household when the owner logs in and
 * again whenever it exits. Turning it on while this Household runs in a terminal hands this Household over to it;
 * turning it off while it runs this Household stops this Household, and the page with it: both asked first, each
 * confirmed against the view as it is when asked.
 */
export function LoginServiceSection({ notify }: { notify: (text: string, warning?: boolean) => void }) {
  const [view, setView] = useState<ServiceView>();
  const [phase, setPhase] = useState<ServicePhase>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useDialog();
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const show = useCallback((next: ServiceView | undefined, nextPhase: ServicePhase) => { if (!live.current) return; setView(next); setPhase(nextPhase); }, []);
  const load = useCallback(async () => {
    try {
      show(await api.service(), undefined);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, [show]);
  useEffect(() => { void load(); }, [load]);
  const switcher = serviceSwitch({ api, show, notify });
  const confirm = (current: ServiceView, on: boolean, update = false) => {
    dialog.open({
      ...(update ? { title: "Update its settings?", body: "Household writes this release's settings into its service and restarts through it; this page reconnects in a minute or two.", confirmLabel: "Update" } : servicePlan(current, on)),
      onConfirm: async () => {
        setBusy(true);
        try {
          await switcher.apply(current, on);
        } catch (e) {
          // Another Household than the one confirmed: asked again, for it.
          if (e instanceof AskAgain) { show(e.view, undefined); confirm(e.view, on, update); return; }
          throw e;
        } finally { setBusy(false); }
      },
    });
  };
  const change = async (on: boolean, update = false) => {
    // Confirmed against the view as it is now, not as it was loaded.
    let current: ServiceView;
    try { current = await api.service(); } catch (e) { setError((e as Error).message); return; }
    show(current, undefined);
    if (update ? !(current.kind === "ours" && current.outdated) : !serviceTurnable(current, on)) return;
    confirm(current, on, update);
  };
  return (
    <Section title="Login service" hint="Keep Household running: start it when you log in, and again whenever it exits.">
      <ServiceControl view={view} error={error} busy={busy} phase={phase} onChange={(on) => void change(on)} onUpdate={() => void change(true, true)} />
      {dialog.element}
    </Section>
  );
}
