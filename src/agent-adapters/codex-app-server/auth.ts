import type { SubscriptionMarker } from "../../core/agent";

/** A reference to a host-managed subscription, containing no credential. */
export const SUBSCRIPTION_PREFIX = "codex-chatgpt:";

export function parseSubscriptionMarker(value: string): string | undefined {
  if (!value.startsWith(SUBSCRIPTION_PREFIX)) return undefined;
  const account = value.slice(SUBSCRIPTION_PREFIX.length);
  return /^[A-Za-z0-9_-]{1,128}$/.test(account) ? account : undefined;
}
export const codexAccountId = parseSubscriptionMarker;

/** How a key of a subscription Household holds is told from a credential (the source's marker, `SourceUse.marker`). */
export const SUBSCRIPTION_MARKER: SubscriptionMarker = { prefix: SUBSCRIPTION_PREFIX, account: parseSubscriptionMarker, label: "ChatGPT subscription" };
