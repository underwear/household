# Contributing to Household

Thanks for helping. Household is TypeScript on [Bun](https://bun.sh), licensed AGPL-3.0. Before you change code,
read [AGENTS.md](AGENTS.md) (the rules, for people and coding agents alike) and
[contributing/architecture.md](contributing/architecture.md) (how the pieces fit and where to extend them).

## Set up and test

```sh
bun run setup        # bun install for the root package and for web/
bun run typecheck    # tsc --noEmit over src/, test/ and web/
bun test             # unit and integration tests, web/ included
bun run lint         # oxlint with the project rules, then check:rules; each against its baseline
bun run check:rules  # only the layer, vendor-name and module-state rules of AGENTS.md
```

CI runs the typecheck and the tests on Linux and macOS, `bun run lint` on Linux, plus a job that drives a real
Claude Code in tmux inside Docker. Locally, the tests that need real VMs, Docker or a local harness skip unless you
opt in:

| Test | Enable with | Needs |
|---|---|---|
| `test/microvm-e2e.test.ts` | `E2E_MICROVM=1` | microsandbox, Docker to build images, `openssl`, hardware virtualization |
| `test/agent-adapters/claude-tmux-native.test.ts` | `E2E_CLAUDE_TMUX=1` and `CLAUDE_QA_IMAGE=<tag>` | Docker and the pinned image: `docker build --tag household-qa-claude:ci src/plugins/claude-code/image` |
| the native adapter smoke tests | `HOUSEHOLD_NATIVE_ADAPTER_SMOKE=1` | `claude` installed locally |

`test/helpers.ts`, preloaded for every test, removes `HOUSEHOLD_*` and proxy variables from the environment so the
machine running the tests cannot leak into them. It keeps the opt-in ones: `HOUSEHOLD_QA_*`,
`HOUSEHOLD_NATIVE_ADAPTER_SMOKE` and `HOUSEHOLD_PRIVATE_BACKUP`.
It also gives the run a temp tree of its own (`household-test-*` in the temp dir), with a home and `TMPDIR` inside it:
what the tests, the code under test and the processes they start put in a temp folder is removed with it when the run
ends, and a later run sweeps the tree of one that was killed. Use `tempDir()` for a test's folders.

## The rules check and its baseline

`bun run check:rules` (`scripts/check-repo-rules.ts`) checks the production code under `src/` and `web/` for the
rules of AGENTS.md a script can see: which layer imports which (plugins included: what a bundled plugin may import,
what only types `src/plugin-api` holds, what a harness plugin's daemon may take from its image folder), CommonJS module loaders and the plugin loader's single computed `import()`,
where vendor names appear, where a bundled plugin's id and names appear (`plugin-ids`, read from
`src/plugins/*/package.json`), and mutable module state. Each failure names its rule, the file and line, and what to do instead; `--list` prints
every hit. The rules catch honest mistakes; they are not a security boundary against code written to evade them.

The code has older exceptions, so the check is a ratchet: `scripts/repo-rules-baseline.json` holds, per rule, how
many hits each file has. A file may not go above its count, and a file that isn't listed (a new one, say) has 0.
When a count goes down, the check fails as well until you run `bun scripts/check-repo-rules.ts --write` and commit the
lower baseline, so the debt cannot creep back. `--write` refuses to raise a count. If you only moved existing code
from one file to another, `--write --allow-increase` accepts it; say so in the pull request, where reviewers see the
baseline change.

## Lint

`bun run lint` (`scripts/lint.ts`) runs the pinned [oxlint](https://oxc.rs/docs/guide/usage/linter) under Bun with
`.oxlintrc.json` over `src/`, `web/`, `scripts/` and `test/`, then the rules check above. The config turns on
oxlint's `correctness` category (minus a few rules that are style or misfire here, each turned off by name) and a
short list of `suspicious` and React rules. Every rule is `error` or `off`: the ratchet counts every hit alike, so a
rule set to `warn` stops the check. Its project rules live in `scripts/oxlint-plugin.mjs`; each says what to
do instead. Like the repo rules, they catch honest mistakes and are not a security boundary.

Every hit counts against `scripts/lint-baseline.json`, per rule and per file, with the same ratchet as the rules
check: `bun scripts/lint.ts --list` prints every hit, `bun scripts/lint.ts --write` locks in improvements of both
baselines (it writes both or neither), and `--write --allow-increase` is for moved code, said in the pull request.
`--only=oxlint` or `--only=rules` runs, and writes, just one of the two. A rule that stops reporting drops out of the
baseline at the next `--write`. An inline `oxlint-disable…` or `eslint-disable…` comment counts as a
hit of `lint/inline-disable`, so it cannot hide a hit from the ratchet: fix the code, or turn the rule off for that
file in `.oxlintrc.json`, where reviewers see it.

To add a project rule:

1. Write it in `scripts/oxlint-plugin.mjs` (the ESLint rule API: `create(context)` returns AST visitors) and register
   it under `rules`. Its message names the fix and, where there is one, the AGENTS.md rule.
2. Turn it on in `.oxlintrc.json`, in an `overrides` entry whose `files` and `excludeFiles` say where it applies.
3. Add cases that must hit and cases that must not to `test/scripts/lint.test.ts`, which runs the real config.
4. Run `bun scripts/lint.ts --only=oxlint --write --allow-increase` to put today's hits into the lint baseline
   (`--only` keeps the repo-rules baseline out of it), and say so in the PR.

A built-in oxlint rule is the same from step 2 on: `bunx oxlint --rules` lists them.

## Run it from a checkout

A checkout's `house` reads `~/.config/household` and `~/.local/state/household`, the same files an installed
Household on that account uses, unless told otherwise. Never run a dev daemon or a CLI edit against them:

```sh
dev="$HOME/household-dev"   # any directory outside the repository, used only for this
export HOUSEHOLD_CONFIG_DIR="$dev/config" HOUSEHOLD_STATE_DIR="$dev/state"
bun src/cli/main.ts --help
```

Before you `start` it:

- give its config other `daemon.agentPort` and `daemon.webPort` values than the defaults (7341 and 8780);
- use workspace names of its own: VM names (`household.<workspace>.<bot>`) are shared by the whole machine;
- have microsandbox exactly at the pinned version (`MICROSANDBOX_VERSION` in `src/infra/microsandbox-runtime.ts`), as
  `msb` on `PATH` or at the path in `HOUSEHOLD_MSB`;
- have Docker running: a checkout builds the bots' images locally unless its adapter code matches a release tag (then
  it pulls them by the digests in that release's published `release-images.json`, and builds if it cannot);
- have `python3` and `openssl`. `house doctor` says what is still missing.

To point a plugin's outbound traffic (`ctx.net`) at a local fake of its service, set
`HOUSEHOLD_OUTBOUND_ORIGINS="api.example.org=http://127.0.0.1:9911,…"` for the daemon: each named host (an exact host,
`:port` when not 443) goes to that server on this machine, unscreened and over plain http if the origin says so, while
the plugin still asks for `https://api.example.org/…` and every other rule holds. `house status` and `house doctor`
warn while it is set. Tests use `DaemonDeps.outbound` instead, which replaces only the resolver and the dialer.
`HOUSEHOLD_TELEGRAM_API=http://127.0.0.1:9911` (the old way to point Telegram at a fake Bot API) still works for one
more release: it stands for `HOUSEHOLD_OUTBOUND_ORIGINS="api.telegram.org=…"` unless that names Telegram's host already.
It now takes only a local server's origin (`http://127.0.0.1:<port>`): a path, another host or a list is left out, and
said in the log.

## Where things live

| Path | What |
|---|---|
| `src/core` | domain types, schemas and pure logic (no IO) |
| `src/infra` | IO: config, SQLite, the network gateway, the VM runtime, provider clients |
| `src/app` | services, the daemon (`daemon.ts`), web API routes, bot tools |
| `src/agent-adapters` | the Claude and ChatGPT sign-in sources (until they become plugins) |
| `src/plugins` | the bundled plugins: messengers, connectors, memory, scheduled tasks, previews, the Claude Code and Codex harnesses |
| `src/channel-adapters` | one folder per messenger |
| `src/cli` | the `house` command |
| `src/builtin-skills`, `src/scout-skills` | skills every bot gets; the one skill a scout gets |
| `web/` | the web admin (its own package) |
| `test/` | tests, mirroring `src/` |
| `docs/` | public user documentation (built into the site by `scripts/build-docs.ts`) |
| `contributing/` | documentation for contributors |

## Changes

- Every user-facing feature ships with its web admin screen, CLI command, bot tool where a bot needs it, and a
  `docs/` page or section. Build it once as an `/api` route that the web and the CLI both call.
- A change to the config file or the database comes with a migration.
- Add tests that fail before your change and pass after it.
- Open an issue before a large feature or a UI change, so we can agree on the shape first.
- Fill in the pull request template. If an agent wrote the PR, its body ends with `> AGENT GENERATED`.

## Issues

Use the forms under **New issue**: a bug report or a feature request. A good bug report lets someone else reproduce
the problem without asking you anything: the version (`house --version`), your OS, the harness and messenger
involved, exact steps, what you expected and what happened, and the relevant lines of `house logs --problems`.
Remove tokens, ids and personal data from anything you paste.
