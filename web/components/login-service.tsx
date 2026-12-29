import { useCallback, useEffect, useState } from "react";
import { api, type ServiceOutcome, type ServiceView } from "../api";
import { serviceHeadline, serviceNotes } from "../../src/core/login-service";
import { useDialog } from "./dialog";
import { Switch } from "./fields";
import { Section } from "./layout";

/** Whether the switch can be turned: on a system with a login service, and with nothing else running Household. */
export const serviceTurnable = (view: ServiceView, on: boolean): boolean => (on ? !view.unavailable && view.elsewhere.length === 0 : view.installed || view.loaded);

/** What the owner is told once a change is answered (the page may go away right after, with the Household it talks to). */
export function serviceDoneWords(outcome: Pick<ServiceOutcome, "done" | "next">): string {
  if (outcome.next === "take-over") return "Household is moving under its login service: it restarts in a minute or two, and this page reconnects";
  if (outcome.next === "restart") return "Household restarts through its login service: this page reconnects in a minute or two";
  if (outcome.next === "stop") return "The login service is removed: Household stops now. Run it again with house start";
  if (outcome.done === "removed") return "The login service is removed: Household won't start when you log in";
  if (outcome.done === "already") return "Household already runs as a login service";
  return "Household runs as a login service now";
}

/** The switch and what it says, from a view (the section loads it). */
export function ServiceControl({ view, error, busy, onChange }: { view: ServiceView | undefined; error: string; busy: boolean; onChange: (on: boolean) => void }) {
  const on = view?.installed ?? false;
  return (
    <>
      <Switch label="Run Household when you log in" on={on} disabled={busy || !view || !serviceTurnable(view, !on)} onChange={onChange} />
      {view === undefined && !error && <p className="muted">Loading…</p>}
      {view && <p className="muted">{serviceHeadline(view).replace(/^Run Household when you log in: /, "")}</p>}
      {view && serviceNotes(view).length > 0 && (
        <div className="banner" role="note">
          <ul className="stack gap-1">
            {serviceNotes(view).map((note) => <li key={note}>{note}</li>)}
          </ul>
        </div>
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
 * turning it off while it runs this Household stops this Household, and the page with it: both asked first.
 */
export function LoginServiceSection({ notify }: { notify: (text: string, warning?: boolean) => void }) {
  const [view, setView] = useState<ServiceView>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useDialog();
  const load = useCallback(async () => {
    try {
      setView(await api.service());
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const run = async (change: () => Promise<ServiceOutcome>) => {
    setBusy(true);
    try {
      const outcome = await change();
      notify(serviceDoneWords(outcome));
      if (outcome.next === undefined || outcome.next === "start") await load();
      else setView(outcome.view);
    } finally {
      setBusy(false);
    }
  };
  const change = (on: boolean) => {
    if (!view) return;
    if (on) {
      const outside = view.household?.runs === "outside";
      dialog.open({
        title: "Run Household when you log in?",
        body: outside
          ? "Household then starts whenever you log in, and again whenever it exits. This Household, running in a terminal or in the background now, stops and starts again under the service in a minute or two; its bots keep running, and this page reconnects."
          : "Household then starts whenever you log in, and again whenever it exits.",
        confirmLabel: "Turn on",
        onConfirm: () => run(() => api.installService(outside)),
      });
      return;
    }
    const stops = view.household?.runs === "service";
    dialog.open({
      title: "Stop running Household when you log in?",
      body: stops
        ? "Household stops now, and this page with it. It won't start when you log in: run it again with house start in a terminal, or house service install."
        : "Household won't start when you log in any more.",
      confirmLabel: stops ? "Turn off and stop Household" : "Turn off",
      danger: stops,
      safe: stops,
      onConfirm: () => run(() => api.removeService()),
    });
  };
  return (
    <Section title="Login service" hint="Keep Household running: start it when you log in, and again whenever it exits.">
      <ServiceControl view={view} error={error} busy={busy} onChange={change} />
      {dialog.element}
    </Section>
  );
}
