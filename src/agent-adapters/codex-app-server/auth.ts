import type { SubscriptionMarker } from "../../core/agent";

/** A reference to a host-managed subscription, containing no credential. */
export const SUBSCRIPTION_PREFIX = "codex-chatgpt:";

export function parseSubscriptionMarker(value: string): string | undefined {
  if (!value.startsWith(SUBSCRIPTION_PREFIX)) return undefined;
  const account = value.slice(SUBSCRIPTION_PREFIX.length);
  return /^[A-Za-z0-9_-]{1,128}$/.test(account) ? account : undefined;
}
export const codexAccountId = parseSubscriptionMarker;

/** How the harness tells a key of a subscription Household holds from a credential (`AgentAdapter.subscription`). */
export const SUBSCRIPTION_MARKER: SubscriptionMarker = { prefix: SUBSCRIPTION_PREFIX, account: parseSubscriptionMarker, label: "ChatGPT subscription", withoutToken: "refuse" };

const PLACEHOLDER_SIGNATURE = "household-not-a-real-signature";

/** Deliberately invalid as a credential; only the gateway can authorize it. */
export function createPlaceholderJwt(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({ exp: 4102444800, "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "unknown" } }),
    PLACEHOLDER_SIGNATURE,
  ].join(".");
}

/** Whether a value is a placeholder `createPlaceholderJwt` made (for any account). */
export function isPlaceholderJwt(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 3 && parts[2] === PLACEHOLDER_SIGNATURE;
}
