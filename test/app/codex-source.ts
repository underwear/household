import { LEGACY_GRANTS } from "../../src/app/plugins";
import { staticSource, type SigninFacts } from "../../src/core/signin-facts";

/*
 * The ChatGPT sign-in source as the rest of Household reads it since P6.9: its shipped facts (the registry's
 * `LEGACY_GRANTS["codex-chatgpt"].signinSource`) and the static declaration core builds from them.
 */

export const CODEX_FACTS: SigninFacts = LEGACY_GRANTS["codex-chatgpt"]!.signinSource!;
export const codexSubscription = staticSource(CODEX_FACTS);
