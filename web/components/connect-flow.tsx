import { useEffect, useState } from "react";
import { CONNECTOR_ACCESS_OPTIONS, type ConnectorWritePolicy } from "../../src/core/connector-write-policy";
import { api, type ConnectFlowView, type ConnectorSummary, type FlowView, type FormField, type PluginConnectionView, type WorkspaceView } from "../api";
import { sharable } from "./connector-bots";
import { Dialog } from "./dialog";
import { ChoiceList, FormGroup, SwitchList, TextAreaField, TextField } from "./fields";

/*
 * One connect dialog for every plugin's connector kind (p4-design.md §3.3): the kind says its flows and their fields;
 * the dialog renders them, adds the last step every flow has (which bots, what access), and follows the flow as core
 * frames it: a sign-in page in this window, a page whose address is pasted back here, a code to enter on the
 * provider's site, or a form. Nothing of the kind's own UI.
 */

/** What a flow's first step is called on its button. */
export const beginLabel = (flow: ConnectFlowView, label: string): string =>
  flow.kind === "oauth" ? `Continue to ${label}` : flow.kind === "paste" ? "Open the sign-in page" : flow.kind === "device" ? "Get a code" : "Connect";

/**
 * A flow's fields as the form starts them: what the connection reconnected has (`existing`, its own fields), else each
 * field's default, else an empty text, no options chosen, off.
 */
export const initialFields = (fields: readonly FormField[], existing: Record<string, unknown> = {}): Record<string, unknown> =>
  Object.fromEntries(fields.map((field) => [field.key, Object.hasOwn(existing, field.key) && !(field.type === "string" && field.secret) ? existing[field.key] : field.default ?? (field.type === "string" ? "" : field.type === "enums" ? [] : field.type === "boolean" ? false : field.options[0]?.value ?? "")]));

/** What the form sends: its fields as given (an empty text left out), the bots, the access, and the account it reconnects. */
export const flowInput = (flow: ConnectFlowView, fields: Record<string, unknown>, pets: string[], writePolicy: ConnectorWritePolicy, reconnects?: string) => ({
  flow: flow.kind,
  fields: Object.fromEntries(Object.entries(fields).filter(([key, value]) => flow.fields.some((field) => field.key === key) && value !== "")),
  pets, writePolicy, ...(reconnects ? { reconnects } : {}),
});

const toggle = (values: string[], value: string) => (values.includes(value) ? values.filter((each) => each !== value) : [...values, value]);

/** One field of a flow, as its type says: a text (write-only when secret), one option, several, or a switch. */
export function FlowField({ field, value, onChange }: { field: FormField; value: unknown; onChange: (value: unknown) => void }) {
  if (field.type === "string") {
    if (field.multiline) return <TextAreaField label={field.label} hint={field.hint} value={String(value ?? "")} onChange={onChange} maxLength={field.maxLength} secret={field.secret === true} />;
    return <TextField label={field.label} hint={field.hint} value={String(value ?? "")} onChange={onChange} maxLength={field.maxLength} type={field.secret ? "password" : "text"} mono={field.secret} />;
  }
  if (field.type === "enum") return <ChoiceList label={field.label} value={String(value ?? "")} onChange={onChange} options={field.options.map((option) => ({ value: option.value, label: option.label }))} />;
  if (field.type === "enums") {
    const on = Array.isArray(value) ? value as string[] : [];
    return <FormGroup title={field.label}><SwitchList label={field.label} options={field.options.map((option) => ({ value: option.value, label: option.label }))} on={on} onToggle={(id) => onChange(toggle(on, id))} /></FormGroup>;
  }
  return <SwitchList label={field.label} options={[{ value: field.key, label: field.label, ...(field.hint ? { description: field.hint } : {}) }]} on={value === true ? [field.key] : []} onToggle={() => onChange(value !== true)} />;
}

/**
 * Connect an account of a plugin's kind, or sign in to one again (`existing`, with the flows that reconnect): which way
 * (when there are several), its fields with the bots and access, then the flow's own way to the provider.
 */
export function ConnectFlow({ house, kind, existing, onClose, saved, navigate = (url) => window.location.assign(url) }: {
  house: WorkspaceView;
  kind: ConnectorSummary;
  existing?: PluginConnectionView;
  onClose: () => void;
  saved: (account: string) => Promise<void>;
  /** Where an oauth flow sends this window (its sign-in page): the browser's own by default. */
  navigate?: (url: string) => void;
}) {
  const flows = (kind.flows ?? []).filter((flow) => !existing || flow.reconnect);
  const [chosen, setChosen] = useState<ConnectFlowView | undefined>(flows.length === 1 ? flows[0] : undefined);
  const [choice, setChoice] = useState(flows[0]?.kind ?? "");
  const [fields, setFields] = useState<Record<string, unknown>>(() => initialFields(chosen?.fields ?? [], existing?.fields));
  const [pets, setPets] = useState<string[]>(existing?.bots ?? []);
  const [access, setAccess] = useState<ConnectorWritePolicy>(existing?.access ?? "disabled");
  const [flow, setFlow] = useState<FlowView>();
  const [pasted, setPasted] = useState("");
  // A device code: followed at the provider's pace until it is entered, fails or expires.
  useEffect(() => {
    if (flow?.flow !== "device" || flow.status !== "pending") return;
    const timer = setTimeout(() => {
      void api.connectorFlow(house.name, kind.kind, flow.id).then(async (now) => {
        setFlow(now);
        if (now.status === "connected") { await saved(now.account ?? kind.label); onClose(); }
      }, () => undefined);
    }, (flow.interval ?? 5) * 1000);
    return () => clearTimeout(timer);
  }, [flow, house.name, kind.kind, kind.label, onClose, saved]);
  const close = () => {
    if (flow?.status === "pending") void api.cancelConnectorFlow(house.name, kind.kind, flow.id).catch(() => undefined);
    onClose();
  };
  const title = existing ? `Reconnect ${existing.account}` : `Connect ${kind.label}`;
  if (!flows.length) {
    return <Dialog onClose={onClose} spec={{ title, body: kind.needsPlugin ?? `${kind.label} can't be connected here.`, confirmLabel: "Close", onConfirm: async () => onClose() }} />;
  }
  if (!chosen) {
    return (
      <Dialog onClose={close} spec={{
        title, step: "flow-choice", confirmLabel: "Next",
        onConfirm: async () => { const next = flows.find((each) => each.kind === choice); setChosen(next); setFields(initialFields(next?.fields ?? [], existing?.fields)); return "stay"; },
        children: <ChoiceList label="How to connect" value={choice} onChange={setChoice} options={flows.map((each) => ({ value: each.kind, label: each.label }))} />,
      }} />
    );
  }
  if (flow?.flow === "paste" && flow.status === "pending") {
    return (
      <Dialog onClose={close} spec={{
        title, step: "flow-paste", confirmLabel: "Finish", busyLabel: "Finishing…",
        onConfirm: async () => { const done = await api.pasteConnectorFlow(house.name, kind.kind, flow.id, pasted); setFlow(done); if (done.status === "connected") { await saved(done.account ?? kind.label); onClose(); } return "stay"; },
        children: (
          <>
            <p className="dialog-text">Open the sign-in page, sign in, then copy the whole address your browser ends on and paste it here.</p>
            <p><a className="text-link" href={flow.url} target="_blank" rel="noreferrer">Open the {kind.label} sign-in page ↗</a></p>
            <TextField label="The address it ended on" value={pasted} onChange={setPasted} mono type="url" />
          </>
        ),
      }} />
    );
  }
  if (flow?.flow === "device") {
    return (
      <Dialog onClose={close} spec={{
        title, step: "flow-device", confirmLabel: flow.status === "failed" ? "Close" : "Waiting…", confirmDisabled: flow.status === "pending",
        onConfirm: async () => onClose(),
        children: flow.status === "failed" ? <p className="error" role="alert">{flow.error}</p> : (
          <>
            <p className="dialog-text">Open the page, and enter this code there. This dialog closes once it is entered.</p>
            <p><a className="text-link" href={flow.verificationUri} target="_blank" rel="noreferrer">{flow.verificationUri} ↗</a></p>
            <p className="strong mono connector-code">{flow.userCode}</p>
          </>
        ),
      }} />
    );
  }
  return (
    <Dialog onClose={close} spec={{
      title, step: `flow-${chosen.kind}`, confirmLabel: beginLabel(chosen, kind.label), busyLabel: "Working…",
      back: flows.length > 1 && !existing ? () => setChosen(undefined) : undefined,
      onConfirm: async () => {
        const begun = await api.beginConnectorFlow(house.name, kind.kind, flowInput(chosen, fields, pets, access, existing?.id));
        if (begun.flow === "oauth" && begun.url) { navigate(begun.url); return "stay"; }
        setFlow(begun);
        if (begun.status === "connected") { await saved(begun.account ?? kind.label); onClose(); }
        return "stay";
      },
      children: (
        <>
          <p className="dialog-text">
            {existing ? "Sign in to this account again. Your choices here replace its bot access." : `${chosen.label}. Add more accounts the same way; each keeps its own access.`}
          </p>
          {chosen.fields.map((field) => <FlowField key={field.key} field={field} value={fields[field.key]} onChange={(value) => setFields({ ...fields, [field.key]: value })} />)}
          <ChoiceList label="Access" value={access} onChange={(value) => setAccess(value as ConnectorWritePolicy)} options={[...CONNECTOR_ACCESS_OPTIONS]} />
          <FormGroup title="Bot access">
            <SwitchList label="Bot access" options={sharable(house, existing?.bots)} on={pets} onToggle={(id) => setPets(toggle(pets, id))} />
            <p className="hint">Optional: with none, the account stays private until you grant access.</p>
          </FormGroup>
          <p className="hint">Its sign-in stays on this computer; what a bot reads goes to its AI provider and chat.</p>
        </>
      ),
    }} />
  );
}
