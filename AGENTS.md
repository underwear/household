# Household: rules for contributors and coding agents

CI runs the typecheck, the tests and `bun run lint` (oxlint and the repo-rules check); follow what their failures say.
Setup and commands: [CONTRIBUTING.md](CONTRIBUTING.md). How the system fits together:
[contributing/architecture.md](contributing/architecture.md).

## Layers

New production code under `src/` and `web/` follows these rules; tests and `scripts/` are exempt (a test may import an adapter directly). `bun run check:rules` checks the import rules, module loaders, vendor names, plugin names, module state and home paths below against a per-file baseline of today's debt (`scripts/repo-rules-baseline.json`): no file may go above its count, and a new file starts at 0. Don't copy the debt. When you remove some, the check asks you to lock it in with `bun scripts/check-repo-rules.ts --write`; never raise the baseline to make a new violation pass.

- `src/core`: domain types, schemas and pure logic. No IO (files, processes, sockets, network, YAML, SQLite). It may import only pure packages (`zod`, `tldts`, `node:url`).
- `src/infra`: IO behind small interfaces. Never imports `app`, `cli` or the adapters.
- `src/agent-adapters/<harness>` and `src/channel-adapters/<messenger>` implement `AgentAdapter` (`core/agent.ts`) and `Channel` (`core/channel.ts`). Of the repository they import only `src/core` (npm packages for their own service are fine).
- Only the six registries import adapters: `app/agents.ts`, `app/kinds.ts`, `app/channels.ts`, `app/channel-fields.ts`, `app/connectors.ts` for the connectors, and `app/plugins.ts`. Vendor names belong at these seams: the adapter folders, the six registries, a bundled harness plugin's folder (`src/plugins/claude-code/`), a bundled sign-in plugin's folder (`src/plugins/claude-signin/`), and a folder or file named after the vendor or `<vendor>-connector…` files or folders (`infra/slack/`, `app/slack-connectors.ts`).
- Bundled plugins, `src/plugins/<id>/`, are written as a local plugin is: they import only their own folder, by a relative path with its extension (`./store.ts`), types from `src/plugin-api` (`import type`, which holds only types) and `node:crypto`. Everything else of Household reaches them through `ctx`: no `fetch`, sockets, workers, raw timers, console, `process` (any of it) or code built at run time (`eval`, `Function`), and of `Bun` only its pure helpers (`Bun.hash`, `Bun.CryptoHasher`, …), never `Bun.serve`/`spawn`/`file` or the like. Waits are `ctx.timers.sleep`, Household's key-value records `ctx.kv`, the daemon's environment `ctx.hostEnv`; every token a plugin holds is marked with `ctx.secrets.mark` (by slot, so a rotated one replaces its old value); what core defines (place keys, field rules, the errors core reads) comes from `lib`, never as a copy. A plugin that writes a connector list an older Household reads (`house.connectors.<kind>.v1`) writes every connection's bots and access only in the fail-closed shape with the mark (`core/connector-lists.ts`): `ctx.kv.set` refuses anything else. Only `app/plugins.ts` imports them (a web or CLI view may `import type` a plugin's `api-types.ts`). Core names no plugin: its context tag and `<id>_` tools anywhere else, and its id and the kinds, platforms and features it provides where code names one (`kind: "…"`, `x.platform === "…"`), are counted (`plugin-ids`); a line that must name one says why in a `// plugin-ids: <reason>` comment.
- `src/app`: services and wiring; `app/daemon.ts` is the composition root. `src/cli` stays thin.
- Production code is ESM: import with a static `import` or `import()` with a literal specifier, never `require`, `module.require` or `node:module` loaders. The one computed `import()` is the plugin loader's (`app/plugin-loader.ts`), which loads a local plugin's checked entry.
- `web/` is its own package. It talks to the daemon only over `/api`; from `src/` it imports response types (`import type`) and IO-free helpers from `src/core`.
- No module-level singletons or mutable module state: pass collaborators through constructors and parameters.
- Bots' home folders are named only in `app/homes.ts`; anything that writes into a bot's home does it through a `HomeAccess` handle bound to the bot's incarnation at the operation's start, never by building the path.
- Parse and validate at boundaries (household.yaml, API bodies, MCP arguments, provider and messenger responses, anything read from a VM), then pass typed values inside. Expected, user-facing failures are `HouseholdError`.

## Harnesses and messengers

- A fix must hold for every harness. Never solve a cross-harness problem with one harness's setting, flag or file; find the structural fix (what Household mounts, writes or routes). Harness specifics belong only in what the adapter declares.
- The same for messengers: core and app speak `Channel`, `Place` and `Choices`; one messenger's API stays in its adapter.

## Security invariants

- The bot inside its VM is untrusted: assume anything it reads can talk it into anything. Protection is what the host enforces, never what its instructions say.
- Three separate checks; keep them separate. The **proxy** decides where a bot's traffic may go (its workspace's policy). The **relay** authenticates the caller by its per-bot token and replaces any identity headers. **Tools** authorize against that identity: never take the calling workspace or bot from arguments, and resolve any named target (`house_send`'s `to`) inside the caller's workspace.
- Secrets never enter a bot's or sideworker's VM: it gets placeholders, the gateway substitutes values on the secret's hosts. No env passthrough or free-form env settings (a base-URL or key variable would bypass the swap); harness options are a declared list (`AgentAdapter.settings`). The deliberate exceptions are scouts': capability keys with `via: "vm"` and secrets the owner approves for one run go into that disposable VM. Do not "fix" them and do not widen them.
- Secrets and tokens (keys, secret values, bot and session tokens, sign-in codes) never go into logs or error messages. The event log writes what it is given verbatim: redact before you log.
- What reaches outside or the host follows owner decisions made on owner cards a bot cannot forge: connector writes per the connection's policy (`app/connector-writes.ts`), network grants (a permanent grant of a name reaches public addresses only; a temporary local-network grant is pinned to the approved addresses; only a local IP literal can be allowed for good, as an exact allowlist entry), host folder mounts, previews, secrets. Never add a path around them.
- `trust` describes the sender, not the content. An owner's forward keeps `trust: owner` but carries `relayed`: check both before treating text as an owner's instruction. `guest` and `automation` never command.

## Product rules

- Parity: an end-user feature works in the web admin, the `house` CLI, bot tools (MCP) where a bot needs it, and `docs/`. Implement it once as an app `/api` route; the web and the CLI (`cli/commands.ts`, over the control socket) both call it. Don't duplicate logic in the CLI.
- Users see "workspace", "bot", "harness"; code says house, pet, agent (`cli/terminology.ts`). Use the users' words in everything they read.
- `docs/` is public user documentation (`bun scripts/build-docs.ts` publishes it; a new page needs an entry there): concepts, when to use what, decisions and trade-offs. No click-path walkthroughs, no internals. Contributor material goes in `contributing/`.
- A change in what household.yaml or the database holds is an append-only migration (`infra/config-migrations.ts`, `app/migrations.ts`, `CORE_MIGRATIONS` in `infra/sqlite-schema.ts`). The database's shared history (`SCHEMA_HISTORY`, `user_version`) is frozen: never edit or append to it.

## Build, test, run

- `bun run typecheck`, `bun test` and `bun run lint` pass before every PR.
- `bun run lint` runs oxlint with the project rules of `scripts/oxlint-plugin.mjs` (no blocking child processes or console output in the daemon, the CLI printing only through `src/cli/print.ts`, which shows terminal controls as their codes, the environment read through a parameter, no `any` or `@ts-` directives in production code, plugins reaching the host only through `ctx`, no inline lint disables anywhere) and the repo rules, each against its baseline; fix-it messages tell you what to do.
- Never let a dev run touch a live Household: set `HOUSEHOLD_CONFIG_DIR` and `HOUSEHOLD_STATE_DIR` to a scratch directory for any dev `start`, CLI edit or manual check (details in CONTRIBUTING.md). Tests stay isolated through `test/helpers.ts` and `tempDir()`.

## Issues and pull requests

- Use `.github/PULL_REQUEST_TEMPLATE.md` and the issue forms. End every agent-created issue and PR body with `> AGENT GENERATED`.
- No real secrets, tokens, chat or user ids, host names or personal data in code, tests, docs, issues or PRs.
