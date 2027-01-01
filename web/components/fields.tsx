import { useEffect, useId, useRef, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Minus, Plus } from "lucide-react";
import type { FieldHelp } from "../../src/core/channels";

/*
 * Form fields: one system for every control — a label, the control, an optional hint and error; one height,
 * padding, radius, border, font and focus ring (styles/primitives.css `.control`). `mono` is for values typed
 * character for character as the config and the system know them: names (workspace, bot, key), tokens and keys, chat
 * and owner ids, hosts. Everything else — titles, aliases, display names, notes, and every select — is in the UI font.
 */

export interface FieldProps {
  /** The control's id, for the label (and the hint and error, by `${id}-hint` / `${id}-error`). */
  id: string;
  label: ReactNode;
  /** Read out but not shown (the field's purpose is plain from what is next to it). */
  hideLabel?: boolean;
  hint?: ReactNode;
  /** Where the value comes from, in steps, folded under the hint. */
  help?: FieldHelp;
  error?: ReactNode;
  /** A caution that does not stop a save (in the danger tone, under the hint). */
  warning?: ReactNode;
  children: ReactNode;
}

/** A label, a control, a hint, a warning, an error. For a control of its own; TextField and SelectField use it. */
export function Field({ id, label, hideLabel, hint, help, error, warning, children }: FieldProps) {
  return (
    <div className="field">
      <label htmlFor={id} className={hideLabel ? "visually-hidden" : "field-label"}>
        {label}
      </label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="hint">
          {hint}
        </p>
      )}
      {help && <FieldHelpFold help={help} />}
      {warning && (
        <p id={`${id}-warning`} className="hint danger">
          {warning}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="error">
          {error}
        </p>
      )}
    </div>
  );
}

/** A field's steps behind a fold; an https:// address in a step is a link, opened in a new tab. */
function FieldHelpFold({ help }: { help: FieldHelp }) {
  return (
    <details className="field-help">
      <summary>
        <ChevronRight size={14} aria-hidden className="field-help-chevron" />
        {help.title}
      </summary>
      <ol>
        {help.steps.map((step) => (
          <li key={step}>
            {step.split(/(https:\/\/\S+?)(?=[.,;:]?(?:\s|$))/).map((part, index) =>
              index % 2 ? (
                <a key={index} className="text-link" href={part} target="_blank" rel="noreferrer">
                  {part.replace("https://", "")}
                </a>
              ) : (
                part
              ),
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

/** What a control needs from its field: its id, what describes it, whether it is wrong. */
function useControl(hint: ReactNode, error: ReactNode, warning?: ReactNode) {
  const id = useId();
  const described = [hint && `${id}-hint`, warning && `${id}-warning`, error && `${id}-error`].filter(Boolean).join(" ");
  return { id, "aria-describedby": described || undefined, "aria-invalid": error ? true : undefined };
}

interface CommonProps {
  label: ReactNode;
  hideLabel?: boolean;
  hint?: ReactNode;
  help?: FieldHelp;
  error?: ReactNode;
  value: string;
  onChange: (value: string) => void;
}

export interface TextFieldProps extends CommonProps {
  /** A code-like value (see the top of this file). */
  mono?: boolean;
  placeholder?: string;
  readOnly?: boolean;
  maxLength?: number;
  type?: "text" | "search" | "url" | "password";
  inputMode?: "text" | "numeric" | "decimal" | "url";
  /** A caution that does not stop a save. */
  warning?: ReactNode;
}

export function TextField({ label, hideLabel, hint, help, error, warning, value, onChange, mono, ...input }: TextFieldProps) {
  const control = useControl(hint, error);
  return (
    <Field id={control.id} label={label} hideLabel={hideLabel} hint={hint} help={help} error={error} warning={warning}>
      <input
        {...control}
        {...input}
        className={mono ? "control mono" : "control"}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        // A browser fills a saved password into a password field despite "off": "new-password" keeps it out of a
        // form that would save it as a key or token.
        autoComplete={input.type === "password" ? "new-password" : "off"}
        spellCheck={mono ? false : undefined}
        autoCapitalize={mono ? "off" : undefined}
      />
    </Field>
  );
}

/**
 * Several lines of text. `secret`: write-only (a private key): drawn masked, never filled by the browser, never checked
 * for spelling, and never shown again once saved.
 */
export function TextAreaField({ label, hideLabel, hint, help, error, value, onChange, mono, secret, rows = 6, maxLength, placeholder }: CommonProps & { mono?: boolean; secret?: boolean; rows?: number; maxLength?: number; placeholder?: string }) {
  const control = useControl(hint, error);
  return (
    <Field id={control.id} label={label} hideLabel={hideLabel} hint={hint} help={help} error={error}>
      <textarea
        {...control}
        className={`control${mono || secret ? " mono" : ""}${secret ? " masked" : ""}`}
        rows={rows}
        maxLength={maxLength}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
      />
    </Field>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectFieldProps extends CommonProps {
  options: SelectOption[];
}

/** A select drawn like an input (its own chevron), the same in every browser. */
export function SelectField({ label, hideLabel, hint, error, value, onChange, options }: SelectFieldProps) {
  const control = useControl(hint, error);
  return (
    <Field id={control.id} label={label} hideLabel={hideLabel} hint={hint} error={error}>
      <span className="select">
        <select {...control} className="control" value={value} onChange={(event) => onChange(event.target.value)}>
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronDown className="chevron" size={16} strokeWidth={1.75} aria-hidden />
      </span>
    </Field>
  );
}

export interface ChoiceOption {
  value: string;
  label: ReactNode;
  /** A line on what it is. */
  description?: string;
  /** Its mark, before it. */
  icon?: ReactNode;
}

/** One of a few options, each with a line on it (radio buttons drawn as cards); `grid`: short names in tiles, a few to a row. */
export function ChoiceList({ label, options, value, onChange, grid }: { label: string; options: ChoiceOption[]; value: string; onChange: (value: string) => void; grid?: boolean }) {
  const name = useId();
  const choices = options.map((option) => (
    <label key={option.value} className="choice">
      <input type="radio" name={name} value={option.value} checked={value === option.value} onChange={() => onChange(option.value)} />
      {option.icon}
      <span className="stack gap-1">
        <span className="strong">{option.label}</span>
        {option.description && <span className="hint">{option.description}</span>}
      </span>
    </label>
  ));
  return (
    <fieldset className="field">
      <legend className="field-label">{label}</legend>
      {grid ? <div className="choice-grid">{choices}</div> : choices}
    </fieldset>
  );
}

export interface CheckOption {
  value: string;
  label: ReactNode;
}

/** Checkboxes under a legend; `empty` says why there are none. */
export function CheckList({ label, options, checked, onToggle, empty }: { label: string; options: CheckOption[]; checked: string[]; onToggle: (value: string) => void; empty?: ReactNode }) {
  return (
    <fieldset className="field">
      <legend className="field-label">{label}</legend>
      {options.length === 0 && empty && <span className="hint">{empty}</span>}
      {options.map((option) => (
        <label key={option.value} className="check">
          <input type="checkbox" checked={checked.includes(option.value)} onChange={() => onToggle(option.value)} />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** A titled part of a long form (a dialog's «Harness», «Resources»): a line above each one after the first. */
export function FormGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="form-group">
      <legend className="form-group-title">{title}</legend>
      {children}
    </fieldset>
  );
}

/**
 * A part of a form most owners never open (a server's address and port): its summary line, the fields under it.
 * `open` opens it (when something inside needs a look) but never closes it: the owner closes it.
 */
export function Fold({ summary, open, children }: { summary: ReactNode; open?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (open && ref.current) ref.current.open = true;
  }, [open]);
  return (
    <details className="fold" ref={ref}>
      <summary>
        <ChevronRight size={14} aria-hidden className="field-help-chevron" />
        <span className="ellipsis">{summary}</span>
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

/**
 * A number with − and + beside it, its unit after it (and its maximum: «of 10 vCPU»); typed values are kept as typed
 * (the form checks them). `warning` turns it to the danger tone with a line on why, and does not stop a save.
 */
export function StepperField({ label, hint, error, warning, value, onChange, step, min, max, unit }: CommonProps & { warning?: ReactNode; step: number; min: number; max?: number; unit: string }) {
  const control = useControl(hint, error, warning);
  const number = Number(value);
  const by = (delta: number) => {
    const next = Math.round(((Number.isFinite(number) ? number : min) + delta) / step) * step;
    onChange(String(Math.min(max ?? Infinity, Math.max(min, next))));
  };
  return (
    <Field id={control.id} label={label} hint={hint} error={error} warning={warning}>
      <span className={warning ? "stepper danger" : "stepper"}>
        <button type="button" className="icon-btn" aria-label={`Less ${unit}`} onClick={() => by(-step)} disabled={number <= min}>
          <Minus size={14} strokeWidth={2} aria-hidden />
        </button>
        <input {...control} className="control" inputMode="decimal" value={value} onChange={(event) => onChange(event.target.value)} autoComplete="off" />
        <span className="stepper-unit" aria-hidden>{max === undefined ? unit : `of ${max} ${unit}`}</span>
        <button type="button" className="icon-btn" aria-label={`More ${unit}`} onClick={() => by(step)} disabled={max !== undefined && number >= max}>
          <Plus size={14} strokeWidth={2} aria-hidden />
        </button>
      </span>
    </Field>
  );
}

export interface SwitchOption {
  value: string;
  label: ReactNode;
  /** A line on what turning it on does. */
  description?: ReactNode;
  /** It cannot be turned on here (its description says why); one that is on can still be turned off. */
  disabled?: boolean;
}

/** On/off settings in one frame: each its name and a line on it, a switch on the right. */
export function SwitchList({ label, options, on, onToggle, disabled }: { label: string; options: SwitchOption[]; on: string[]; onToggle: (value: string) => void; disabled?: boolean }) {
  return (
    <fieldset className="switch-list">
      <legend className="visually-hidden">{label}</legend>
      {options.map((option) => (
        <label key={option.value} className="switch-row">
          <span className="stack gap-1">
            <span className="strong">{option.label}</span>
            {option.description && <span className="hint">{option.description}</span>}
          </span>
          <input type="checkbox" role="switch" className="switch" checked={on.includes(option.value)} disabled={disabled || (option.disabled && !on.includes(option.value))} onChange={() => onToggle(option.value)} />
        </label>
      ))}
    </fieldset>
  );
}

/**
 * One on/off setting as a switch, its words before it (read out as its name; `hideLabel` when the row around it
 * says what it is). Clicking the words flips it too.
 */
export function Switch({ label, on, onChange, disabled, hideLabel, title }: { label: string; on: boolean; onChange: (on: boolean) => void; disabled?: boolean; hideLabel?: boolean; title?: string }) {
  return (
    <label className="switch-field" title={title}>
      <span className={hideLabel ? "visually-hidden" : undefined}>{label}</span>
      <button type="button" role="switch" aria-checked={on} className="switch" disabled={disabled} onClick={() => onChange(!on)}>
        <span className="switch-knob" />
      </button>
    </label>
  );
}
