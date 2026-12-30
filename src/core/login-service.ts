import { HouseholdError } from "./errors";
import { SERVICE_STOP_TIMEOUT_S, STOP_BOUND_MS, STOP_LEASE_WAIT_MS } from "./stop-bounds";

/*
 * Household's login service, as one definition: the launchd agent (macOS) and the systemd user unit (Linux) that run
 * `house start` (`house service install` writes them), what a service of `house start` must set (`house doctor` checks
 * every one it finds against the same list), and how such a file reads. Pure: the files and the supervisors are
 * infra's (infra/service-units.ts, infra/service-supervisor.ts), the decisions app's (app/login-service.ts).
 *
 * The rules behind each setting (docs/operating.md, contributing/architecture.md "The login service"):
 * - launchd starts it through `/bin/sh`: macOS ties a background service to the exact program it starts, and
 *   `/bin/sh` stays the same across updates, so the service restarts on the first try after one;
 * - it starts again whenever it exits, a clean exit too (`KeepAlive`, `Restart=always`);
 * - it asks its manager for the stop's whole bound and a margin before a kill (`ExitTimeOut`, `TimeoutStopSec`:
 *   core/stop-bounds.ts), and systemd sends the stop to Household alone (`KillMode=mixed`), never to the renewal it waits for;
 * - it runs `<install home>/bin/house`, install.sh's link to the current release, so an update changes nothing in it.
 *
 * What is written reads back as it was given (`readServiceText`), exactly: the encodings below and their readers are
 * one pair each (test/core/login-service.test.ts holds every round trip).
 */

/** The launchd label, and the name of its plist. */
export const SERVICE_LABEL = "dev.agents-household.house";
/** The systemd user unit's name. */
export const SYSTEMD_UNIT = "household.service";
/**
 * The version of the files written here: raised whenever what is written changes, so a file an older Household wrote
 * reads as outdated, and `house service install` (or the restart after `house update`) rewrites it.
 */
export const SERVICE_TEMPLATE = 1;
/**
 * What marks a file as written by `house service install`, with its template's version: a comment line of its own in
 * a fixed place, the unit's first line (`# …`) or the plist's second, right after its XML declaration (`<!-- … -->`).
 * The same words anywhere else (a description, a later comment) mark nothing.
 */
const MARK_LINE = (template: number) => `Written by \`house service install\` (template ${template}): \`house service remove\` removes it.`;
const MARK_WORDS = /^Written by `house service install` \(template (\d+)\): `house service remove` removes it\.$/;

/** The template version `text`'s marker line says; none when it has none in its place. */
function markOf(text: string): number | undefined {
  const lines = text.split("\n", 2);
  const unit = /^# (.*)$/.exec(lines[0] ?? "")?.[1];
  const plist = lines[0]?.startsWith("<?xml ") ? /^<!-- (.*) -->$/.exec(lines[1] ?? "")?.[1] : undefined;
  const found = MARK_WORDS.exec(unit ?? plist ?? "")?.[1];
  return found === undefined ? undefined : Number(found);
}

export type ServiceManager = "launchd" | "systemd";

/** Whether `text` was written by `house service install` (its marker comment): the only files Household changes or removes. */
export const serviceMarked = (text: string): boolean => markOf(text) !== undefined;

/** The PATH the launchd agent gives Household: Homebrew's (Apple silicon, then Intel) and the system's. */
export const LAUNCHD_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;
/** The PATH a systemd user service gets from its manager when its unit sets none (systemd's default). */
export const SYSTEMD_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"] as const;
/** What Household runs from its service's PATH (the bots' VMs, their certificates): said when the PATH lacks one. */
export const SERVICE_TOOLS = ["python3", "openssl"] as const;

/** Where a login service runs on `platform`: launchd on macOS, systemd on Linux; none elsewhere. */
export const serviceManagerOf = (platform: string): ServiceManager | undefined => (platform === "darwin" ? "launchd" : platform === "linux" ? "systemd" : undefined);

/** Where `house service install` writes its file for the user whose home is `home`. */
export const serviceFile = (manager: ServiceManager, home: string): string =>
  manager === "launchd" ? `${home}/Library/LaunchAgents/${SERVICE_LABEL}.plist` : `${home}/.config/systemd/user/${SYSTEMD_UNIT}`;

/** Where the launchd agent writes Household's output (systemd's goes to the journal). */
export const launchdLog = (home: string): string => `${home}/Library/Logs/household.log`;

/** The PATH the service's Household runs with, folder by folder. */
export const servicePath = (manager: ServiceManager): readonly string[] => (manager === "launchd" ? LAUNCHD_PATH : SYSTEMD_PATH);

/** What the service's file is made from. */
export interface ServiceInputs {
  manager: ServiceManager;
  home: string;
  /** The installed `house`: install.sh's `<install home>/bin/house`, a link to the current release. */
  house: string;
  /** The config and state folders, only when they are not the default ones (`HOUSEHOLD_CONFIG_DIR`, `HOUSEHOLD_STATE_DIR`). */
  configDir?: string;
  stateDir?: string;
}

/** A service's file, as `house service install` writes it. */
export interface ServiceUnit { manager: ServiceManager; file: string; text: string }

/** A path a service file can hold: absolute, with no line break or other control character (refused, never encoded). */
function checked(what: string, path: string): string {
  if (!path.startsWith("/")) throw new HouseholdError(`${what} (${JSON.stringify(path)}) is not an absolute path: Household can't run it as a login service`);
  if (/[\u0000-\u001f\u007f]/.test(path)) throw new HouseholdError(`${what} has a line break or another control character in its path: Household can't write it into a service file`);
  return path;
}

/* XML: the five entities, written and read in one pass each. */
const XML_OUT: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const XML_IN: Record<string, string> = Object.fromEntries(Object.entries(XML_OUT).map(([raw, entity]) => [entity, raw]));
const xml = (value: string) => value.replace(/[&<>]/g, (c) => XML_OUT[c]!);

/* `/bin/sh -c`'s word: inside double quotes, `"`, `\`, `$` and the backtick escaped. */
const shQuoted = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

/*
 * systemd: a command line's word has `%` doubled (a specifier) and `$` doubled (a variable); an `Environment=`
 * assignment only `%` (it expands no variables). Either is quoted whole when it has a space, a quote or a backslash,
 * those two escaped inside. `%h` is the user's home.
 */
const systemdQuoted = (word: string) => (/[\s"'\\]/.test(word) ? `"${word.replace(/["\\]/g, "\\$&")}"` : word);
const execWord = (path: string, home: string) => {
  const escape = (text: string) => text.replace(/[%$]/g, "$&$&");
  return systemdQuoted(path.startsWith(`${home}/`) ? `%h/${escape(path.slice(home.length + 1))}` : escape(path));
};
const assignment = (name: string, value: string) => systemdQuoted(`${name}=${value.replaceAll("%", "%%")}`);

/** The variables the service sets for Household: the PATH (launchd) and the folders only when not the default. */
const variables = ({ manager, configDir, stateDir }: ServiceInputs): [string, string][] => [
  ...(manager === "launchd" ? [["PATH", LAUNCHD_PATH.join(":")] as [string, string]] : []),
  ...(configDir === undefined ? [] : [["HOUSEHOLD_CONFIG_DIR", checked("The config folder", configDir)] as [string, string]]),
  ...(stateDir === undefined ? [] : [["HOUSEHOLD_STATE_DIR", checked("The state folder", stateDir)] as [string, string]]),
];

/** The file `house service install` writes for `inputs`: the same inputs, the same text, byte for byte. */
export function serviceUnit(inputs: ServiceInputs): ServiceUnit {
  const { manager } = inputs;
  const home = checked("The home folder", inputs.home);
  const house = checked("The installed house", inputs.house);
  const file = serviceFile(manager, home);
  if (manager === "launchd") {
    const log = xml(launchdLog(home));
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${MARK_LINE(SERVICE_TEMPLATE)} -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml(`exec ${shQuoted(house)} start`)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${variables(inputs).map(([name, value]) => `    <key>${name}</key><string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>${SERVICE_STOP_TIMEOUT_S}</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
    return { manager, file, text };
  }
  const text = `# ${MARK_LINE(SERVICE_TEMPLATE)}
[Unit]
Description=Household

[Service]
ExecStart=${execWord(house, home)} start
${variables(inputs).map(([name, value]) => `Environment=${assignment(name, value)}\n`).join("")}Restart=always
RestartSec=5
TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}
KillMode=mixed

[Install]
WantedBy=default.target
`;
  return { manager, file, text };
}

/** A service file of `house start`, as it reads: what Household's rules ask of it. */
export interface ServiceSettings {
  manager: ServiceManager;
  /** The `house` it runs, as written (`%h` resolved); none when its command can't be read from the file. */
  program?: string;
  /** launchd: the shell it starts `house` through (`/bin/sh` is the rule); none when it starts it itself (`direct`). */
  wrapper?: string;
  /** launchd: it starts `house` itself, not through `/bin/sh` (macOS refuses its first start after each update). */
  direct?: boolean;
  /**
   * Seconds it asks its manager to give a stop before it kills (launchd may give less: `SERVICE_STOP_TIMEOUT_S`);
   * systemd's default when its file sets none (`set` false); none for a launchd job that sets none (launchd's own
   * default, "system-defined", a few seconds).
   */
  timeoutS?: number;
  set: boolean;
  /** systemd: its `KillMode` (`control-group` when it sets none, systemd's default); only `mixed` sends the stop to Household alone. */
  killMode?: string;
  /** It starts Household again whenever it exits, a clean exit too (`KeepAlive` true, `Restart=always`). */
  restartsAlways: boolean;
  /** The folders it gives Household (`HOUSEHOLD_CONFIG_DIR`, `HOUSEHOLD_STATE_DIR`), as written; none: the default ones. */
  configDir?: string;
  stateDir?: string;
  /** The template version of `house service install` that wrote it; none: written some other way (by hand). */
  template?: number;
}

/** systemd's `DefaultTimeoutStopSec`. */
const SYSTEMD_DEFAULT_S = 90;

/** A systemd time span (`180`, `3min`, `2min 30s`, `infinity`) in seconds; undefined when it is none. */
export function systemdSeconds(value: string): number | undefined {
  const text = value.trim();
  if (text === "infinity") return Number.POSITIVE_INFINITY;
  const units: Record<string, number> = { "": 1, s: 1, sec: 1, second: 1, seconds: 1, m: 60, min: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hour: 3600, hours: 3600, ms: 0.001, msec: 0.001 };
  let total = 0;
  const parts = text.split(/\s+/);
  for (const part of parts) {
    const match = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(part);
    if (!match || units[match[2]!] === undefined) return undefined;
    total += Number(match[1]) * units[match[2]!]!;
  }
  return parts.length && text ? total : undefined;
}

/** A systemd value split into its words as systemd splits them: quotes (`"…"`, `'…'`) and backslash escapes taken off. */
export function systemdWords(value: string): string[] {
  const words: string[] = [];
  let at = 0;
  while (at < value.length) {
    while (at < value.length && /\s/.test(value[at]!)) at++;
    if (at >= value.length) break;
    let word = "";
    while (at < value.length && !/\s/.test(value[at]!)) {
      const c = value[at]!;
      if (c === '"' || c === "'") {
        at++;
        while (at < value.length && value[at] !== c) {
          if (value[at] === "\\" && at + 1 < value.length) at++;
          word += value[at++];
        }
        at++;
      } else if (c === "\\" && at + 1 < value.length) { word += value[at + 1]; at += 2; }
      else { word += c; at++; }
    }
    words.push(word);
  }
  return words;
}

/** A word's specifiers resolved in one left-to-right pass: `%%` is `%`, `%h` the home (others kept); `$$` is `$` in a command line. */
const resolved = (word: string, home: string, command: boolean) =>
  word.replace(command ? /%.|\$\$/g : /%./g, (token) => (token === "%%" ? "%" : token === "%h" ? home : token === "$$" ? "$" : token));

/** A `/bin/sh -c` script that only runs `house … start` (`exec` optional): the program, its quotes taken off; none otherwise. */
function shProgram(script: string): string | undefined {
  const match = /^\s*(?:exec\s+)?("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"';&|$`\\]+)\s+start\s*$/.exec(script);
  if (!match) return undefined;
  const word = match[1]!;
  if (word.startsWith('"')) return word.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  if (word.startsWith("'")) return word.slice(1, -1);
  return word;
}

const isHouse = (program: string | undefined) => program !== undefined && /(?:^|\/)house$/.test(program);

/**
 * Text of a command that names `house` as a program: a word that is `house`, or a path ending in `/house`, as a whole
 * (a shell's words and redirections around it count as its edges). The bare letters elsewhere (`~/.household`,
 * `household-runner`, `run-house`) are not it.
 */
const namesHouse = (text: string) => isHouse(text) || /(?:^|[\s"'`;&|()<>=/])house(?=$|[\s"'`;&|()<>])/.test(text);

/**
 * A shell or interpreter, or `env`: a program that runs what its words say (a `-c` string, a script, a variable's
 * value), so what it runs can't be told from its own name.
 */
const isWrapper = (program: string | undefined) => program !== undefined && /(?:^|\/)(?:sh|bash|zsh|dash|ksh|fish|env|python[\d.]*|perl|ruby|node|bun|deno|osascript)$/.test(program);

/** The variables `text` uses (`$NAME`, `${NAME}`). */
const variablesIn = (text: string) => [...text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)].map((match) => match[1]!);

/** A plist value, as `parsePlist` reads it. */
export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

/**
 * An XML property list's structure (what launchd reads): `<dict>`, `<array>`, `<string>`, `<integer>`, `<real>`,
 * `<true/>`, `<false/>`, `<date>`, `<data>`, with comments, processing instructions, the DOCTYPE and CDATA anywhere XML
 * allows them, and the XML entities. None when it isn't one (a binary plist is converted to XML first, by infra).
 */
export function parsePlist(text: string): PlistValue | undefined {
  let at = 0;
  const skip = () => {
    for (;;) {
      while (at < text.length && /\s/.test(text[at]!)) at++;
      if (text.startsWith("<!--", at)) { const end = text.indexOf("-->", at + 4); if (end < 0) throw new Error("comment"); at = end + 3; }
      else if (text.startsWith("<?", at)) { const end = text.indexOf("?>", at + 2); if (end < 0) throw new Error("pi"); at = end + 2; }
      else if (text.startsWith("<!DOCTYPE", at)) { const end = text.indexOf(">", at); if (end < 0) throw new Error("doctype"); at = end + 1; }
      else return;
    }
  };
  const entity = (raw: string) => raw.replace(/&(?:amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g, (whole, dec?: string, hex?: string) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : XML_IN[whole]!);
  /** The text up to `</name>`: character data, CDATA and comments in it. */
  const content = (name: string) => {
    let out = "";
    for (;;) {
      const next = text.indexOf("<", at);
      if (next < 0) throw new Error("unclosed");
      out += entity(text.slice(at, next));
      at = next;
      if (text.startsWith("<![CDATA[", at)) { const end = text.indexOf("]]>", at); if (end < 0) throw new Error("cdata"); out += text.slice(at + 9, end); at = end + 3; continue; }
      if (text.startsWith("<!--", at)) { const end = text.indexOf("-->", at); if (end < 0) throw new Error("comment"); at = end + 3; continue; }
      if (text.startsWith(`</${name}>`, at)) { at += name.length + 3; return out; }
      throw new Error(`markup inside <${name}>`);
    }
  };
  const tag = () => {
    skip();
    const match = /^<([a-zA-Z]+)(?:\s+[^<>]*?)?\s*(\/?)>/.exec(text.slice(at, at + 200));
    if (!match) throw new Error("tag");
    at += match[0].length;
    return { name: match[1]!, empty: match[2] === "/" };
  };
  const value = (open: { name: string; empty: boolean }): PlistValue => {
    const { name, empty } = open;
    if (name === "true" || name === "false") { if (!empty) { skip(); if (!text.startsWith(`</${name}>`, at)) throw new Error(name); at += name.length + 3; } return name === "true"; }
    if (name === "string" || name === "date" || name === "data") return empty ? "" : content(name);
    if (name === "integer" || name === "real") { const raw = content(name).trim(); const number = Number(raw); if (!raw || Number.isNaN(number)) throw new Error(name); return number; }
    if (name === "array") {
      const items: PlistValue[] = [];
      if (empty) return items;
      for (;;) { skip(); if (text.startsWith("</array>", at)) { at += 8; return items; } items.push(value(tag())); }
    }
    if (name === "dict") {
      const entries: { [key: string]: PlistValue } = {};
      if (empty) return entries;
      for (;;) {
        skip();
        if (text.startsWith("</dict>", at)) { at += 7; return entries; }
        const key = tag();
        if (key.name !== "key") throw new Error("key");
        const name = key.empty ? "" : content("key");
        entries[name] = value(tag());
      }
    }
    throw new Error(`<${name}>`);
  };
  try {
    const root = tag();
    if (root.name !== "plist" || root.empty) return undefined;
    const top = value(tag());
    skip();
    if (!text.startsWith("</plist>", at)) return undefined;
    at += 8;
    skip();
    return at >= text.length ? top : undefined;
  } catch { return undefined; }
}

/** systemd's logical lines: a line ending in a backslash goes on with the next; comment lines (`#`, `;`) dropped. */
function unitLines(text: string): string[] {
  const out: string[] = [];
  let pending = "";
  for (const raw of text.split(/\r?\n/)) {
    if (!pending && /^\s*[#;]/.test(raw)) continue;
    if (/\\\s*$/.test(raw)) { pending += `${raw.replace(/\\\s*$/, "")} `; continue; }
    out.push(pending + raw);
    pending = "";
  }
  if (pending) out.push(pending);
  return out;
}

/**
 * What a command line (its words, its environment `env`) runs: `house … start` (with its program when it can be told);
 * `house` run some way that isn't read here (`unknown`), failing closed: any word naming `house` as a program, or, for
 * a shell or interpreter (`isWrapper`), a variable it uses whose value does; else `no`, whatever else names the letters
 * `house` (a PATH with `~/.household`, a script `household-runner/sweep.sh`). What a script file runs is not read: the
 * supervisor check of Household's actual lock holder is what holds there (app/login-service.ts).
 */
function commandOf(words: readonly string[], env: ReadonlyMap<string, string> = new Map()): { runs: true; program?: string; wrapper?: string; direct?: boolean } | "no" | "unknown" {
  const resolvesToHouse = (word: string) => variablesIn(word).some((name) => { const value = env.get(name); return value !== undefined && namesHouse(value); });
  const mentions = words.some(namesHouse) || (isWrapper(words[0]) && words.some(resolvesToHouse));
  if (words.length === 2 && words[1] === "start" && isHouse(words[0])) return { runs: true, program: words[0]!, direct: true };
  if (words.length === 3 && words[1] === "-c") {
    const program = shProgram(words[2]!);
    if (isHouse(program)) return { runs: true, program: program!, wrapper: words[0]! };
    // Another script running `house … start` (a longer one): it is one, its command can't be read.
    if (/(?:^|[\s/"'])house["']?\s+start(?:\s|$|;|&)/.test(words[2]!)) return { runs: true, wrapper: words[0]! };
  }
  return mentions ? "unknown" : "no";
}

/**
 * `text`, a service file of `manager`, read from its structure (the plist's, the unit's logical lines): its settings
 * when it runs `house start`; `no` when its command doesn't run `house` (whatever its environment, labels or paths
 * say); `unknown` when its command runs `house` some way that isn't read here; `unparsed` when it isn't a property list
 * at all. `home` stands for systemd's `%h`.
 */
export function classifyService(manager: ServiceManager, text: string, home: string): ServiceSettings | "no" | "unknown" | "unparsed" {
  const template = markOf(text);
  if (manager === "launchd") {
    const plist = parsePlist(text);
    if (!plist || typeof plist !== "object" || Array.isArray(plist)) return "unparsed";
    const given = plist.ProgramArguments ?? (plist.Program === undefined ? undefined : [plist.Program]);
    const env = plist.EnvironmentVariables && typeof plist.EnvironmentVariables === "object" && !Array.isArray(plist.EnvironmentVariables) ? plist.EnvironmentVariables : {};
    // No command (launchd runs nothing of it), or one launchd can't run (not all strings): `house` only when it is named.
    if (given === undefined) return "no";
    if (!Array.isArray(given) || !given.every((each) => typeof each === "string") || (plist.Program !== undefined && typeof plist.Program !== "string")) {
      return [plist.Program, ...(Array.isArray(given) ? given : [given])].some((each) => typeof each === "string" && namesHouse(each)) ? "unknown" : "no";
    }
    const args = given as string[];
    // `Program` with `ProgramArguments`: launchd runs `Program`, the arguments its argv (their first only a name).
    const words = typeof plist.Program === "string" && plist.ProgramArguments !== undefined ? [plist.Program, ...args.slice(1)] : args;
    const variables = new Map(Object.entries(env).flatMap(([name, value]) => (typeof value === "string" ? [[name, value] as const] : [])));
    const command = commandOf(words, variables);
    if (command === "unknown" || (command === "no" && words !== args && namesHouse(args[0] ?? ""))) return "unknown";
    if (command === "no") return "no";
    const timeout = typeof plist.ExitTimeOut === "number" ? plist.ExitTimeOut : undefined;
    const folder = (name: string) => (typeof env[name] === "string" && env[name] ? { [name === "HOUSEHOLD_CONFIG_DIR" ? "configDir" : "stateDir"]: env[name] as string } : {});
    return {
      manager, ...(command.program === undefined ? {} : { program: command.program }), ...(command.wrapper === undefined ? {} : { wrapper: command.wrapper }), direct: command.direct === true,
      ...(timeout === undefined ? {} : { timeoutS: timeout }), set: timeout !== undefined,
      restartsAlways: plist.KeepAlive === true,
      ...folder("HOUSEHOLD_CONFIG_DIR"), ...folder("HOUSEHOLD_STATE_DIR"),
      ...(template === undefined ? {} : { template }),
    };
  }
  const settings = new Map<string, string>();
  const env = new Map<string, string>();
  for (const line of unitLines(text)) {
    const match = /^\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    settings.set(match[1]!, match[2]!); // the last one counts, as for systemd
    // Environment= lines add up; the last assignment of a variable counts.
    if (match[1] === "Environment") {
      for (const word of systemdWords(match[2]!)) {
        const equals = word.indexOf("=");
        if (equals > 0) env.set(word.slice(0, equals), resolved(word.slice(equals + 1), home, false));
      }
    }
  }
  // systemd's prefixes on the program (`-`, `@`, `:`, `+`, `!`) are not part of its path.
  const words = systemdWords(settings.get("ExecStart") ?? "").map((word, index) => resolved(index === 0 ? word.replace(/^[-@:+!]+/, "") : word, home, true));
  const command = commandOf(words, env);
  if (command === "no") return "no";
  if (command === "unknown") return "unknown";
  const given = settings.get("TimeoutStopSec") ?? settings.get("TimeoutSec");
  const timeoutS = given === undefined ? undefined : systemdSeconds(given);
  return {
    manager, ...(command.program === undefined ? {} : { program: command.program }),
    timeoutS: timeoutS ?? SYSTEMD_DEFAULT_S, set: timeoutS !== undefined,
    killMode: settings.get("KillMode") ?? "control-group",
    restartsAlways: settings.get("Restart") === "always",
    ...(env.get("HOUSEHOLD_CONFIG_DIR") ? { configDir: env.get("HOUSEHOLD_CONFIG_DIR") } : {}),
    ...(env.get("HOUSEHOLD_STATE_DIR") ? { stateDir: env.get("HOUSEHOLD_STATE_DIR") } : {}),
    ...(template === undefined ? {} : { template }),
  };
}

/** `classifyService`'s settings; none for a file that doesn't run `house start`, or can't be told to. */
export function readServiceText(manager: ServiceManager, text: string, home: string): ServiceSettings | undefined {
  const read = classifyService(manager, text, home);
  return typeof read === "string" ? undefined : read;
}

/** A `house` of one release (`…/releases/<tag>/bin/house`): an update leaves it behind. */
const pinned = (program: string) => /\/releases\/[^/]+\/bin\/house$/.test(program);

/**
 * What a service of `house start` lacks of Household's rules, each in words after "service <file>: ": what it does
 * wrong and what to add; and what can't be told from its file. Empty for the files `serviceUnit` writes
 * (test/core/login-service.test.ts holds it to that).
 */
export function serviceWarnings({ manager, program, wrapper, direct, timeoutS, set, killMode, restartsAlways }: ServiceSettings): string[] {
  const wait = `a stop may take up to ${STOP_BOUND_MS / 1000} s after its signal (up to ${STOP_LEASE_WAIT_MS / 1000} s of it waiting for a sign-in renewal to save its new tokens)`;
  const short = timeoutS === undefined || timeoutS < SERVICE_STOP_TIMEOUT_S;
  const given = timeoutS === undefined ? "launchd's own short default" : `${timeoutS} s${set ? "" : ` (${manager}'s default)`}`;
  const runs = program === undefined ? ["its command can't be read from the file, so Household can't tell whether it runs the `house` that install.sh keeps on the current release"]
    : pinned(program) ? [`runs one release's \`house\` (${program}), which an update leaves behind: run \`bin/house\` in Household's install folder, the link install.sh keeps on the current release`] : [];
  if (manager === "launchd") {
    return [
      ...(short ? [`gives Household ${given} to stop, and ${wait}: add <key>ExitTimeOut</key><integer>${SERVICE_STOP_TIMEOUT_S}</integer>, then stop and start the service`] : []),
      ...(restartsAlways ? [] : ["doesn't start Household again when it exits, a clean exit too: add <key>KeepAlive</key><true/>, then stop and start the service"]),
      ...(direct ? ["starts its program directly, and macOS refuses its first start after each update: start it through /bin/sh (`house service install` writes it so)"] : []),
      ...(wrapper !== undefined && wrapper !== "/bin/sh" ? [`starts it through ${wrapper}, not /bin/sh: macOS ties a background service to the program it starts, and only /bin/sh stays the same across updates`] : []),
      ...runs,
    ];
  }
  const mixed = killMode === "mixed";
  const missing = [...(short ? [`TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}`] : []), ...(mixed ? [] : ["KillMode=mixed"]), ...(restartsAlways ? [] : ["Restart=always"])];
  const why = [
    ...(short ? [`gives Household ${given} to stop, and ${wait}`] : []),
    ...(mixed ? [] : [killMode === "control-group" ? "its stop signal reaches the commands Household waits for" : `its KillMode=${killMode} doesn't send the stop to Household alone and wait for it`]),
    ...(restartsAlways ? [] : ["it doesn't start Household again after every exit"]),
  ].join("; ");
  return [...(missing.length ? [`${why}: add ${missing.join(" and ")} under [Service], then systemctl --user daemon-reload`] : []), ...runs];
}

/** `value` as one word for a POSIX shell (single quotes). */
const shWord = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/** The commands that manage the service by hand, for `manager` (`uid`: launchd's domain), ready to paste. */
export function serviceCommands(manager: ServiceManager, file: string, uid: number | string = "$(id -u)"): { start: string; stop: string; logs: string } {
  if (manager === "launchd") {
    return {
      start: `launchctl bootstrap gui/${uid} ${shWord(file)}`,
      stop: `launchctl bootout gui/${uid}/${SERVICE_LABEL}`,
      logs: `tail -f ${shWord(file.replace(/\/Library\/LaunchAgents\/[^/]+$/, "/Library/Logs/household.log"))}`,
    };
  }
  return { start: "systemctl --user daemon-reload && systemctl --user enable --now household", stop: "systemctl --user disable --now household", logs: "journalctl --user -u household -f" };
}

/** What is at the service's place: nothing, Household's own file, a file Household didn't write, or one it can't read (a link, not a regular file). */
export type ServiceFileKind = "missing" | "ours" | "foreign" | "unreadable";

/** The service as `house service status` and the admin show it (`GET /api/service`). */
export interface ServiceView {
  /** Where this computer runs it: launchd on macOS, systemd on Linux; none on another system. */
  manager?: ServiceManager;
  /** Its file (`house service install` writes it there). */
  file?: string;
  /** Why it can't be installed from here (another system, a Household run from a checkout, no systemd user manager). */
  unavailable?: string;
  /** What is at its place. */
  kind: ServiceFileKind;
  /** Household's own file is there (`kind` is `ours`): the switch is on. */
  installed: boolean;
  /** A file Household didn't write runs `house start` (a service set up by hand). */
  handMade?: boolean;
  /** Household's own file, but what `house service install` would write now differs (an older template). */
  outdated: boolean;
  /**
   * Its file gives Household other folders than this Household's (the service runs another Household), or which ones
   * can't be read from it (its command not one Household writes): what is wrong, in words. Nothing changes it from here.
   */
  mismatch?: string;
  /** What it lacks of Household's rules (`serviceWarnings`). */
  problems: string[];
  /** Its own file runs another installation's `house` than this one's stable link: what it runs. */
  otherInstall?: string;
  /** A job loaded (or running) under Household's name without Household's file at its place: never taken over. */
  strangerJob?: boolean;
  /** Its manager didn't answer clearly: what it said. Nothing is changed until it does. */
  uncertain?: string;
  /** Its manager has it loaded (launchd), or enabled or running (systemd). */
  loaded: boolean;
  /** systemd: enabled at login; running (or starting); its last start failed. */
  enabled?: boolean;
  active?: boolean;
  failed?: boolean;
  /** The process it runs now. */
  pid?: number;
  /**
   * The Household of this state folder now (its lock): its pid, and whether its service runs it (`service`), or it runs
   * some other way (`outside`: in a terminal, in the background); a command that needs Household stopped (`command`).
   */
  household?: { pid: number; runs: "service" | "outside" } | { pid: number; runs: "command"; command: string };
  /** What else runs Household on this computer: never a second service beside it. */
  elsewhere: string[];
  /**
   * Service files, or folders of them, that couldn't be read (a file that can't be opened or is too big, a binary plist
   * that doesn't convert, one naming `house` that isn't a property list, a folder that can't be listed, past the scan's
   * limits): nothing is installed or restarted until they can be told.
   */
  unchecked?: string[];
  /**
   * System service files this user may not open at all (a daemon's plist that is root's alone): what they run can't be
   * seen, and no running `house start` of another user or under another supervisor was found, so they are a warning
   * only (M3). Found with such a process, it is in `elsewhere` instead and blocks.
   */
  unseen?: string[];
  /**
   * Service files, read, whose command runs `house` some way Household doesn't read (not `house start` alone, nor a
   * script running it): nothing is installed or restarted while they are there.
   */
  unclear?: string[];
  /** Linux: whether the user's services run while they are logged out (lingering); none where it can't be told. */
  linger?: boolean;
  /** Tools the service's PATH doesn't find. */
  missing: string[];
  /** The commands to manage it by hand. */
  commands?: { start: string; stop: string; logs: string };
}

/** What install, remove and restart came to: what was done, in words, and what follows (for the CLI to confirm). */
export interface ServiceOutcome {
  /** `skipped`: nothing was done, and the words say why and what to do instead. */
  done: "installed" | "updated" | "already" | "removed" | "not-installed" | "restarting" | "skipped" | "declined";
  words: string[];
  /** What follows, to be confirmed: Household starts under the service; it restarts through it; it stops. */
  next?: "start" | "restart" | "stop";
  /** The pid of the Household that ran as this was asked: what `next` is confirmed past. */
  before?: number;
  /** What didn't come about: said, and the command exits 1. */
  trouble?: string;
  view: ServiceView;
}

/** What is said of service files (or folders) that couldn't be read, and what follows (`then`). */
export const uncheckedWords = (files: readonly string[], then: string) =>
  `${files.join(", ")} can't be read here (no permission, too big, or not a well-formed service file), so Household can't tell whether it runs Household: ${then} (make it readable, or ask whoever set it up)`;

/** What is said of system service files this user may not open, none of them found running a Household (M3). */
export const unseenWords = (files: readonly string[]) =>
  `${files.join(", ")} can't be read by your user (no permission), so Household can't see what ${files.length === 1 ? "it runs" : "they run"}; no Household runs as another user or under another service now, so this doesn't stop an install or a restart. If ${files.length === 1 ? "it" : "one of them"} does run Household, keep managing it that way`;

/** What is said of a running `house start` of another user while system service files can't be read (it may run under one). */
export const otherUserHouse = (pid: number, uid: number) => `another user's \`house start\` (pid ${pid}, uid ${uid})`;

/**
 * The `house start` processes in a process listing (`ps -A -ww -o pid= -o uid= -o args=`): each line's pid, uid and
 * command, kept when the command is the program `house` (by its last path part) with `start` as its first argument.
 * A path with spaces is read as far as it can be: the command's text up to `/house start` (or `house start` alone).
 */
export function houseStarts(listing: string): { pid: number; uid: number }[] {
  const found: { pid: number; uid: number }[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d{1,10})\s+(\d{1,10})\s+(.+)$/.exec(line);
    if (!match) continue;
    if (/^(?:\S.*\/)?house\s+start(?:\s|$)/.test(match[3]!)) found.push({ pid: Number(match[1]), uid: Number(match[2]) });
  }
  return found;
}

/** What is said of service files that run `house` some way Household doesn't read, and what follows (`then`). */
export const unclearWords = (files: readonly string[], then: string) =>
  `${files.join(", ")} ${files.length === 1 ? "runs" : "run"} \`house\` some other way than \`house start\`, so Household can't tell whether ${files.length === 1 ? "it runs" : "they run"} Household: ${then} (if ${files.length === 1 ? "it does" : "one does"}, keep managing it that way; if not, change its command or remove it, or ask whoever set it up)`;

/** The warnings `house service status` and the admin say of `view`, each a line. */
export function serviceNotes(view: ServiceView): string[] {
  const notes: string[] = [];
  if (view.uncertain) notes.push(`its manager didn't answer clearly (${view.uncertain}): nothing is changed until it does; try again in a moment`);
  if (view.strangerJob) notes.push(`a job is already loaded under Household's name without Household's file at ${view.file}: Household never takes it over. Remove it the way it was set up, then run house service install`);
  for (const other of view.elsewhere) notes.push(`Household already runs under ${other}: one Household at a time, so no service of this one is installed beside it`);
  if (view.unchecked?.length) notes.push(uncheckedWords(view.unchecked, "nothing is installed or restarted until it can"));
  if (view.unseen?.length) notes.push(unseenWords(view.unseen));
  if (view.unclear?.length) notes.push(unclearWords(view.unclear, "nothing is installed or restarted while it is there"));
  if (view.kind === "foreign") {
    notes.push(view.handMade
      ? "set up by hand: Household never replaces or removes a service it didn't write. Keep managing it yourself, or remove it (stop it, delete its file) and run `house service install`"
      : `${view.file} is another program's file: Household never replaces or removes it. Move it away to install Household's own`);
  }
  if (view.kind === "unreadable") notes.push(`${view.file} can't be read as a service file (a link, or not a regular file): Household never writes through or removes it. Move it away to install Household's own`);
  for (const problem of view.problems) notes.push(problem);
  if (view.kind === "ours" && view.outdated && !view.mismatch) notes.push("its settings are older than this release's: `house service install` updates them");
  if (view.mismatch) notes.push(view.mismatch);
  if (view.otherInstall) notes.push(`it runs another installation's \`house\` (${view.otherInstall}), not this one's: an update of this one doesn't change what it runs`);
  if (view.missing.length) notes.push(`its PATH (${(view.manager ? servicePath(view.manager) : []).join(":")}) doesn't find ${view.missing.join(" or ")}: install ${view.missing.length === 1 ? "it" : "them"} there`);
  if (view.manager === "systemd" && view.linger === false) notes.push("lingering is off, so your user services stop when you log out: to keep Household running, enable it with `sudo loginctl enable-linger $USER`");
  return notes;
}

/** The first line of `house service status`: whether it is on, and what runs. */
export function serviceHeadline(view: ServiceView): string {
  const prefix = "Run Household when you log in:";
  if (view.kind === "unreadable") return `${prefix} unknown (${view.file} can't be read)`;
  if (view.kind === "foreign") return `${prefix} ${view.handMade ? `by a service set up by hand (${view.file})` : `off (another program's file is at ${view.file})`}`;
  if (view.kind === "missing") {
    const runs = view.household?.runs === "outside" ? `; Household runs in a terminal or in the background (pid ${view.household.pid})` : "";
    return `${prefix} off${view.unavailable ? ` (${view.unavailable})` : runs}`;
  }
  const where = ` (${view.manager}, ${view.file})`;
  const household = view.household;
  if (household?.runs === "service") {
    return `${prefix} on, running (pid ${household.pid})${view.manager === "systemd" && view.enabled === false ? ", but not enabled at login: `house service install` enables it" : ""}${where}`;
  }
  if (household?.runs === "outside") return `${prefix} on, ${view.loaded ? "loaded" : "not loaded"}, but Household runs outside it (pid ${household.pid}): \`house service install\` stops it and starts it under the service${where}`;
  if (household?.runs === "command") return `${prefix} on, waiting: \`house ${household.command}\` is running (pid ${household.pid})${where}`;
  if (view.failed) return `${prefix} on, failed: its last start failed (${view.commands?.logs ?? "its log"} says why)${where}`;
  if (view.manager === "systemd" && view.enabled && !view.active) return `${prefix} on, enabled but not running: \`house service install\` starts it${where}`;
  if (view.loaded) return `${prefix} on, ${view.pid ? `starting (pid ${view.pid})` : "loaded, Household not running: its manager starts it again shortly"}${where}`;
  return `${prefix} on, not loaded: it starts at your next login, or now with \`house service install\`${where}`;
}
