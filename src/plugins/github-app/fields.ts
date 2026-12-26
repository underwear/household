import type { FormField } from "../../plugin-api/index.ts";
import { KEY_MAX_CHARS } from "./jwt.ts";

/*
 * The form an installation is added with (a `form` flow, p4-design.md §3.3, §5.3): the App's id, the installation's id,
 * the App's private key (secret: write-only, never shown again), and what its tokens are narrowed to: some of the
 * installation's repositories, some of its permissions (none said: all it was granted).
 */

/** The most the narrowing's fields take, as typed. */
const REPOSITORIES_CHARS = 4000;
const PERMISSIONS_CHARS = 2000;

export const FIELDS: FormField[] = [
  { key: "appId", label: "App ID", hint: "On the App's settings page (About).", type: "string", maxLength: 20 },
  { key: "installationId", label: "Installation ID", hint: "The number at the end of the installation's settings address.", type: "string", maxLength: 20 },
  { key: "privateKey", label: "Private key", hint: "The .pem file GitHub gave when you generated the key. Household never shows it again: keep your own copy.", type: "string", secret: true, multiline: true, maxLength: KEY_MAX_CHARS },
  { key: "repositories", label: "Repositories", hint: "Names, comma-separated (owner/ optional): tokens reach only these. Empty: every repository the installation has.", type: "string", maxLength: REPOSITORIES_CHARS },
  { key: "permissions", label: "Permissions", hint: "name:read or name:write, comma-separated (contents:write, pull_requests:write): tokens get only these. Empty: all the installation was granted.", type: "string", maxLength: PERMISSIONS_CHARS },
];

/** The most repositories one token may name (GitHub's own limit). */
export const REPOSITORIES_MAX = 500;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const PERMISSION = /^[a-z][a-z0-9_]{0,59}$/;
const LEVELS = ["read", "write", "admin"] as const;
const NUMBER = /^[1-9][0-9]{0,19}$/;

/** What an installation's tokens are narrowed to: none said, everything the installation has. */
export interface Narrowing {
  repositories: string[];
  permissions: Record<string, (typeof LEVELS)[number]>;
}

const listOf = (text: unknown): string[] => (typeof text === "string" ? text.split(/[\s,]+/).map((each) => each.trim()).filter(Boolean) : []);

/** An id GitHub gave (an App's, an installation's), or why it is none. */
export function idOf(text: unknown, what: string): string | { problem: string } {
  const trimmed = typeof text === "string" ? text.trim() : "";
  return NUMBER.test(trimmed) ? trimmed : { problem: `the ${what} is a number GitHub shows (digits only)` };
}

/** The narrowing the form gives, or what is wrong with it. */
export function narrowingOf(repositories: unknown, permissions: unknown): (Narrowing & { owners: string[] }) | { problem: string } {
  const repos: string[] = [];
  /** The owners named (`owner/name`): each must be the installation's account, checked against GitHub's word. */
  const owners: string[] = [];
  for (const entry of listOf(repositories)) {
    const [owner, name] = entry.includes("/") ? entry.split("/", 2) : [undefined, entry];
    if ((owner !== undefined && !OWNER.test(owner)) || !name || !REPOSITORY.test(name) || entry.split("/").length > 2) return { problem: `a repository is named as on GitHub (name, or owner/name): ${entry.slice(0, 120)} is not` };
    if (!repos.includes(name)) repos.push(name);
    if (owner !== undefined && !owners.some((each) => each.toLowerCase() === owner.toLowerCase())) owners.push(owner);
  }
  if (repos.length > REPOSITORIES_MAX) return { problem: `at most ${REPOSITORIES_MAX} repositories` };
  const granted: Narrowing["permissions"] = {};
  for (const entry of listOf(permissions)) {
    const [name, level] = entry.split(":");
    if (!name || !PERMISSION.test(name) || !LEVELS.includes(level as never) || entry.split(":").length !== 2) return { problem: `a permission is name:read, name:write or name:admin: ${entry.slice(0, 120)} is not` };
    granted[name] = level as Narrowing["permissions"][string];
  }
  return { repositories: repos, permissions: granted, owners };
}

/**
 * The narrowing as the form shows it again (an update starts from it): within the form's own limits, so what is shown is
 * always what the form takes back (`, ` between entries, or a bare `,` once that would not fit: no entry is lost).
 */
export const narrowingFields = (narrowing: Narrowing): { repositories: string; permissions: string } => {
  const joined = (entries: string[], max: number) => (entries.join(", ").length <= max ? entries.join(", ") : entries.join(","));
  return {
    repositories: joined(narrowing.repositories, REPOSITORIES_CHARS),
    permissions: joined(Object.entries(narrowing.permissions).map(([name, level]) => `${name}:${level}`), PERMISSIONS_CHARS),
  };
};
