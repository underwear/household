/**
 * Agent-provider keys: the Household's credentials for the model providers its pets' agents call. A key is one
 * provider's; there may be any number, several of one provider, each named as the person likes, and each pet names the
 * one it runs on (`pets.<p>.key`). A pet never sees a key's value, nor does its harness: core tells its kind by what the
 * harness declares, and the gateway puts it on the wire for it (see `matchKey`).
 *
 * A provider is a name the harnesses' adapters take (`AgentAdapter.providers`): household.yaml may hold any, and a key
 * of one no adapter of this build takes (its harness removed, or the config from a newer Household) is kept as written
 * and unavailable: no bot runs on it, so its value never goes anywhere.
 */
export type Provider = string;

/**
 * The providers Household writes a key for (`house key add`, the admin): what saving a key of any other is refused
 * with. Which of them a bot can run on is its harness's to say.
 */
export const PROVIDERS = ["anthropic", "openai"] as const;

/** One key of the Household, as the config has it (`keys.<name>`). */
export interface AgentKey {
  name: string;
  provider: Provider;
  value: string;
  /** The owner's own words about it («Oleg's Max subscription»): for the web UI only. */
  note?: string;
  /** The houses whose pets may run on it; none named: every house. */
  houses?: string[];
  /**
   * A subscription's: whether its pets may keep sending once its allowance is used up, spending what the provider
   * bills apart (Anthropic's extra usage, from credits). Off when absent: the gateway refuses such requests until
   * the window starts over (core/allowance.ts).
   */
  allowOverage?: boolean;
}

/**
 * The key a pet runs on, among the Household's: the one it names (always explicitly, `pets.<p>.key`), which must
 * be of a provider its agent takes. Otherwise what is wrong, naming what would do. `taken`: the providers any harness of
 * this build takes; a key of another is said to be of none, never by the name its file holds.
 */
export function keyFor(keys: AgentKey[], named: string | undefined, providers: readonly Provider[], agent: string, house?: string, taken: readonly Provider[] = providers): AgentKey | { problem: string } {
  const fitting = keys.filter((key) => providers.includes(key.provider) && (house === undefined || key.houses === undefined || key.houses.includes(house)));
  const takes = `${agent} takes ${providers.join(" or ")} keys`;
  const which = fitting.length > 0 ? `one of: ${fitting.map((key) => key.name).join(", ")}` : "the Household has none: add one under keys:";
  if (named === undefined) return { problem: `no key: name the key it runs on (key:; ${which})` };
  const key = keys.find((candidate) => candidate.name === named);
  if (!key) return { problem: `unknown key '${named}' (${which})` };
  // Nothing else said: what it holds stays the same while other keys come and go, so saving them is never taken for a
  // new problem (`ConfigStore` refuses only the problems an edit adds, by their words).
  if (!taken.includes(key.provider) && !providers.includes(key.provider)) return { problem: `key '${named}' is of a provider no harness of this Household takes` };
  if (!providers.includes(key.provider)) return { problem: `key '${named}' is an ${key.provider} key, and ${takes}` };
  if (!fitting.includes(key)) return { problem: `key '${named}' is not for workspace '${house}' (its workspaces: ${key.houses!.join(", ")})` };
  return key;
}
