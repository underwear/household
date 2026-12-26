/*
 * Google's services as a connection shares them (Gmail, Drive, Calendar), and the scopes each needs: to be read, and on
 * top of that to be changed. Moved with Google from Household's core (core/google-connectors.ts), unchanged.
 */

export const GOOGLE_SERVICES = ["gmail", "drive", "calendar"] as const;
export type GoogleService = typeof GOOGLE_SERVICES[number];
/** Each service's name for the owner, in the connect dialog. */
export const SERVICE_LABELS: Record<GoogleService, string> = { gmail: "Gmail", drive: "Drive", calendar: "Calendar" };
/** What a service needs to be read. */
export const GOOGLE_SCOPES: Record<GoogleService, string[]> = {
  gmail: ["https://www.googleapis.com/auth/gmail.readonly"],
  drive: ["https://www.googleapis.com/auth/drive.readonly"],
  calendar: ["https://www.googleapis.com/auth/calendar.calendarlist.readonly", "https://www.googleapis.com/auth/calendar.events.readonly"],
};
/**
 * What a service needs, on top of reading, to be changed: send, draft, label and trash mail; create, edit and trash
 * files; create, change and delete events. Requested beside the read scopes, so a write scope Google's consent
 * screen leaves unticked still leaves the service readable.
 */
export const GOOGLE_WRITE_SCOPES: Record<GoogleService, string[]> = {
  gmail: ["https://www.googleapis.com/auth/gmail.modify"],
  drive: ["https://www.googleapis.com/auth/drive"],
  calendar: ["https://www.googleapis.com/auth/calendar.events"],
};
/** The scopes a sign-in asks for: who it is (`openid`, `email`), each service's read scopes, and its write ones when `write`. */
export const scopesFor = (services: readonly GoogleService[], write: boolean) => ["openid", "email", ...services.flatMap((s) => [...GOOGLE_SCOPES[s], ...(write ? GOOGLE_WRITE_SCOPES[s] : [])])];
