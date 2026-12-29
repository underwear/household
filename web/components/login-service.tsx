import { useEffect, useState } from "react";
import { api, type ServiceView } from "../api";
import { serviceHeadline, serviceNotes } from "../../src/core/login-service";
import { Section } from "./layout";

/**
 * What runs Household when the owner logs in, and the terminal commands that change it: turning it on stops this very
 * Household and starts it under the service, which only a command outside it can do safely (`house service install`).
 */
export function ServiceStatus({ view, error }: { view: ServiceView | undefined; error: string }) {
  return (
    <>
      {view === undefined && !error && <p className="muted">Loading…</p>}
      {view && <p>{serviceHeadline(view)}</p>}
      {view && serviceNotes(view).length > 0 && (
        <div className="banner" role="note">
          <ul className="stack gap-1">
            {serviceNotes(view).map((note) => <li key={note}>{note}</li>)}
          </ul>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <p className="muted">
        Turn on: <code>house service install</code> · Turn off: <code>house service remove</code> · in a terminal on this computer
      </p>
    </>
  );
}

/** Household's login service (a launchd agent, a systemd user unit): its state, read only. */
export function LoginServiceSection() {
  const [view, setView] = useState<ServiceView>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api.service().then((value) => active && setView(value), (e: Error) => active && setError(e.message));
    return () => { active = false; };
  }, []);
  return (
    <Section title="Login service" hint="Keep Household running: start it when you log in, and again whenever it exits.">
      <ServiceStatus view={view} error={error} />
    </Section>
  );
}
