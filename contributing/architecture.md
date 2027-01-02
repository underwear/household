# Household architecture

How the code fits together, where to extend it, and the decisions that shape it. The rules every change follows are
in [AGENTS.md](../AGENTS.md); user-facing behaviour is in [docs/](../docs/). Module paths are relative to `src/`.

## What Household is

One daemon on the owner's machine (macOS on Apple silicon, or Linux with KVM). It runs each bot, a real coding-agent
harness such as Claude Code or Codex, in its own microVM, and connects it to the messengers the owner already uses.
The daemon is deterministic TypeScript on Bun: it holds the keys, the network policy, the owner's buttons, the
schedules and the logs. It does not think; the bots do.

Words: users see **workspace**, **bot** and **harness**; the code says **house**, **pet** and **agent**
(`cli/terminology.ts` maps the CLI's flags and commands). Other terms:

| Term | Meaning |
|---|---|
| workspace (house) | A trust zone: its bots, channels, network allowlist, secrets, connectors and skills. |
| bot (pet) | A harness with its own VM, home, instructions and thread in each channel it is placed in. |
| harness (agent adapter) | How Household builds, starts, watches and talks to one kind of agent. |
| sideworker | A helper VM a bot starts for one job, inside the same workspace and with no wider rights. |
| scout | Household's standard agent in a disposable VM that a bot starts for one errand, on the owner's Run card. |
| old scouts | Earlier releases' named scouts, capabilities, drafts and routine lists: inert since v0.29, read by `infra/legacy-scout-config.ts`. |
| channel | One chat of a workspace in one messenger. |
| connector | A bot's access to an outside account (mail, documents, chats), executed on the host. |
| inbox | A source Household polls (mail, feeds, health checks, alerts) that wakes a bot. |

## Layers

```text
cli ──► app ──► infra ──► core
         └────► agent-adapters, channel-adapters ──► core
web (own package) ──► /api of the daemon; types from src/
```

- **core**: domain types, zod schemas and pure functions: workspaces and bots, message envelopes, routing, network
  policy, secrets, channel and agent contracts, ids, prompts. No IO; it imports only pure packages (`zod`, `tldts`,
  `node:url`).
- **infra**: IO behind narrow interfaces: config file (`config-store.ts`, `config-schema.ts`), SQLite
  (`sqlite-schema.ts`, `sqlite-store.ts`, other `*-store.ts`), the gateway (`proxy-server.ts`, `mitm-server.ts`,
  `relay-server.ts`), the microVM runtime, provider clients (`mail/`,
  `whatsapp/`), inbox pollers, the web and control servers, the event log. It does not import `app`.
- **agent-adapters / channel-adapters**: one folder per harness or messenger, implementing a core contract.
  They do their own IO towards their service and may use npm packages for it, but of the repository they import
  only `core`. Only the registries (`app/agents.ts`, `app/kinds.ts`, `app/channels.ts`, `app/channel-fields.ts`,
  `app/connectors.ts`, `app/plugins.ts`) should import them; the modules that still do are debt in
  `scripts/repo-rules-baseline.json`.
- **plugins** (`src/plugins/<id>/`, from contract step 3): bundled plugins, held to the rules a local plugin is
  loaded under. A plugin imports only its own files (by path, extension included), types from `src/plugin-api`
  (types only: what a plugin sees of Household's contract) and `node:crypto`; everything else (zod, Household's
  error, its host IO) comes through `ctx`. Only `app/plugins.ts` imports a plugin, with a literal `import()` each;
  `app/plugin-loader.ts` holds the one computed `import()`, for a local plugin's checked entry. Core never names a
  plugin: a plugin's id and the names it provides are counted elsewhere by `plugin-ids` (where code names a kind,
  platform, feature or plugin; its context tag and tools anywhere), so what differs is asked of its contribution.
  `bun run lint` adds `house/plugin-ctx-only` there (no `fetch`, sockets, workers, raw timers or `process`, and of
  `Bun` only its pure helpers: no servers, processes, files or shell).
  A plugin's `ctx.storage` goes through `infra/plugin-sql.ts`: a token check, then a judgement of what SQLite compiled
  of each statement (`EXPLAIN`, triggers' subprograms included; every build has it), so it reaches only its own tables (`p_<id>__*` and legacy grants). Known limits:
  memory a statement makes from sizes computed as it runs (`printf` widths, `replace`, a recursive CTE) is not bounded,
  and no heap limit is set on the shared connection; core never writes a table a plugin owns, or a trigger the plugin
  hangs on it would run unjudged inside core's statement. The one place it does is `LegacyGrant.botRows`: it deletes a
  deleted bot's rows of tables an older Household reads by name (scheduled tasks'). No trigger may hang on those: the
  guard refuses `CREATE TRIGGER … ON` them, a plugin whose database holds one fails as it comes on, and the deletion
  itself refuses (in the records' transaction, nothing deleted, left pending) while one is there. Catalog names are
  matched as SQLite resolves them, case-insensitively. The guard is for
  a trusted plugin's honest mistakes.
  A plugin's own outbound traffic is `ctx.net.fetch` and `ctx.net.socket` (grant `outbound`, `app/plugin-net.ts`):
  only to `household.outbound.hosts` (canonical, `core/outbound.ts`; a wildcard never over a public suffix, by
  `tldts`, and never matching a name under a deeper one), https and wss only, every address the name resolves to
  screened public (`screenHost`, no local-network exception), the connection made to that screened address with TLS
  checked against the name (`infra/outbound.ts`: the address in the URL, `tls.serverName`, the `host` header,
  `proxy: false`, `keepalive: false`; sockets on Bun's `WebSocket`, which takes the same and follows no redirect),
  redirects followed only when asked and each hop checked again (across origins only the CORS-safelisted headers and
  the plugin's `keepHeaders` go, never a credential), resolving inside the request's time, response bodies (counted
  decompressed) and socket messages capped, errors naming the host only, bodies and sockets closed at the generation's
  end. A local plugin's approved hosts are kept in its record (inside `grants`' JSON, which v0.21 reads as its grants
  alone), so a replacement's new hosts are shown at `house plugin add`.
  **Adding, replacing, removing a local plugin** (`app/plugin-installs.ts`): a staged copy is shown, then confirmed by
  its digest. Replacing or removing one turned on is refused, so an add installs off and no new code starts at a later
  reload (P8.0d). Turned on is judged from household.yaml as written (`enabled: true`, or a section `pluginSection`
  refuses) and from the host (running, turning off, `isTurnedOn`: wanted or failed for a broken section as last
  reconciled, so an off written but not applied; for Household's own of the id, failed while wanted or holding work
  its failure left, unless an older local copy blocks it), and from the route's `busy` set (an enable, a retry or a disable
  from its write until its reload is queued, the pending-rows finish's retry included). `retry` and `pendingDecided`
  keep the wish (`wanted`), so it never reads as off. The confirmation and the removal run on the reload queue, with
  household.yaml read in the same hold of its lock (`ConfigStore.withCurrent`) as the install. The one exception,
  `restores`, puts back the approved code: the copy's digest and `--override` are the record's, the host failed it as
  code missing (`Entry.codeMissing`, set by discovery, cleared by any other failure) and the folder is still absent,
  written on. It starts at the next reload (the owner's `enable` starts it now); the client must send `restore: true`,
  so an older house command, which would print "off", is refused. The confirmation checks the record (digest,
  `addedAt`), the outcome and `inherits` against the preview's. An add never acts on waiting connector changes: put
  back, they wait pinned to the same build; turned off first, they were cancelled. The preview lists what the code
  takes over (`inherits`, from the file as written: settings, data, owners on its platforms) and a replacement's new
  hosts and variables. The seam is `OutboundIO`'s resolver and dialer,
  below every rule; `HOUSEHOLD_OUTBOUND_ORIGINS` sends a named host to a local test server. A socket's close waits
  `NET_CLOSE_WAIT_MS` for the server's answer, then is cut; `ping`, `onPong` and `terminate` let a messenger tell a dead
  connection. No connection is kept (Bun pools kept ones process-wide, never per plugin, and nothing can empty its
  pool), so a reset while one opens is met by one retry instead: the dialer says a failure sent nothing
  (`DialFailure.unsent`: over TLS before the certificate was checked or when its name was refused, which Bun does on
  every handshake before it writes the request; over a test origin's http, refused) and `ctx.net.fetch` dials it again
  once after a jitter (`NET_RETRY_JITTER_MS`), within its time; one the plugin marks `idempotent` (Telegram's `get…`
  methods) after any failure before an answer. The retry is pinned and admitted again (manifest, a fresh screening,
  the generation, a monotonic deadline) before it counts as dispatched. Never a stream body, never twice, never with
  less than half its time left; the options are read once, at the call. A failure that went nowhere carries
  `unsent: true`, which messengers read for their `postFailure` (`unreachable`; any other connection failure is
  `uncertain`, and Telegram words it "connection lost").
  `ctx.kv` (grant `storage`) is the records' key-value store through the host: `p.<id>.` keys and the exact keys and
  prefixes `LEGACY_GRANTS[<id>].kv` names (`list` only within its own or a granted prefix); a set of one of the five
  `house.connectors.<kind>.v1` lists passes the fail-closed shape check (`core/connector-lists.ts`, the shapes the
  connectors' registry's `LEGACY_CONNECTOR_LISTS`). `ctx.secrets.mark(slot, value, expiresAt?)` keeps keyed slots per
  plugin (`core/secret-slots.ts`, keyed by a SHA-256 of the name, 16 KiB a value and 4 MiB a plugin; host environment
  values pinned): `PluginHost.redactMarked` applies them all through one cached redactor, which the event log runs on
  every line (`EventLog.redactWith`), kept apart from the log's own bounded memory (`loggedSecrets`). `ctx.hostEnv` is the daemon's `HOUSEHOLD_P_<ID>__*` (and legacy-granted)
  variables a manifest names, read once in `runDaemon`.
  Every entry into a plugin's code runs under a `CallRecord` in an `AsyncLocalStorage` store (`PluginHost.call`), and
  a disable ends the generation in two steps (p4-design.md §2.6): `endDraining` (step 1: nothing new enters, servers
  and timers close, a pending call keeps its ctx) and `finish` (step 6, after the drain deadline: `ctx.signal`, requests,
  sockets, sleeps). `PluginHost.admits` decides each ctx call after the end: a pending call's until the deadline (net)
  or 60 s (kv); any continuation's `kv` of its own token stores for 60 s (the refresh exemption); nothing else. A
  refused ctx promise parks (`PARK_MS`), its timer cleared at `stopAll`. A plugin with `ctx.kv` is turned on again only
  once that window (kept by id, so a remove and add or an `--override` keeps it) has closed (`windowClosed` asks for a
  reload). A request to its own server never holds the drain. A stray error fails a plugin at once (`end`: no drain,
  no exemption); `stopAll` drains every plugin together within one bound, exempting nothing. A brand-carrying error
  passes a call as it is; brands and their fields are read as own data (`ownValue`), never through a getter.
  **The disable outside the queue** (p6-design.md §4.7, every kind): a reload's turning off runs step 1 only
  (`disable(…, { atStepOne })`): the generation ends, values are withdrawn, `described` goes and the state is
  `disabling`, which every registry reads as off (its kinds, harnesses, switches, sources: `needs: "plugin"` from that
  reload); the rest (`finishDisable`) runs as a host task, `finishing(id)`: the drain, step 4 (sign-in VMs with no open
  lease close), the **lease wait** (`ctx.drain.lease`: until each open lease ends, at most `LEASE_CAP_MS`, 3 min, from
  step 1, or the stop's lease deadline; those left are ended with a fixed line), then steps 5 and 6, `deactivate`, and
  `disabled` asks for a reload (on again if wanted: a reconcile skips a plugin still finishing). A direct `disable`, a
  failure and a stop await the whole protocol; a stop of one finishing joins it (`stopAll`). While a lease is open,
  `admits` lets that generation's ctx reads, kv and storage writes and sleeps through (and `exec` on a VM the lease was
  used on), never `ctx.net`, timers or new VMs; a leased exec runs on the lease's own signal (`ContainerRuntime.exec`'s
  `signal`: a stop's `cancel()` spares it, `cancel(true)` at exit ends it). The owner's turn-off answers once the
  plugin is off, or says "turning off: a sign-in renewal is finishing (N s)".
  **A key source's failure** (p6-design.md §2.10, N3; a plugin whose manifest declares a source's `utility`): a stray
  error degrades it until the breaker (5 in 10 min), as a harness's; its failure (`disable(…, "failed", { atStepOne })`,
  and `fail()` with a lease open) runs step 1 without a drain and returns (`failing`), its finish waiting for its open
  leases (the cap, outside the queue), then leaving the refresh window and asking for a reload. `admits` refuses every
  call of a failed run but its open leases' own code; its sources' `out`s are bound to the run the same way
  (`boundOut`). The owner's off during the wait (whatever was wanted before) withdraws at once and is taken up at its
  end (`offAfterFinish`); turning it on again meanwhile is refused (`stillFinishingWords`); any other failure is
  `disabling` until its awaited finish is over. Its key sources (`PluginHost.keySources`, `SourceValues`' key
  sources with `plugin`) hold each token until `min(expiresAt, failure + FAILED_SOURCE_HOLD_MS)` (8 h; one with no end
  goes at once), carried across reloads (`carryHeld`); a renewal finishing under its lease publishes into the
  generations that carried its key. Past the hold the gateway answers 403 "the key's sign-in comes from plugin <label>,
  which is not working" (`signinSourceFailed`). Turned off (also during that wait, `offAfterFinish`), its tokens go at
  once. Memory only: a restart forgets the hold.
- **A removed key's sign-in** (`app/key-deletions.ts`, p6-design.md §4.11): `DELETE /api/keys/:name` removes the key
  through `KeyDeletions.remove`. A key that is a source's sign-in gets that source's `<source>.delete.v1.<key>` record
  (`{id, at}`, nothing of its value) in the edit's `beforeWrite`, under the config's lock before household.yaml is
  written (a record that can't be written refuses the removal); a pasted key gets none. While a record of a name exists
  the name is refused (`refusal`): to every key added (`ConfigStore.guardKeys`, under its lock) and to a source's
  sign-in (`CredentialSourceDeps.removing`, at its start and again under its own lock right before it saves). A source
  saves a sign-in's data and its key in one step under that lock (Claude's `state.lock`; a stored source's, ChatGPT's
  since P6.9, is core's key mutex, `SigninKeys.locked`), the lock its `forget` takes, so the deletion
  always deletes. The task holds the key's renewals and ends the one under way at once (`LiveCredentialSource.hold`;
  Claude's renewals hold their lock only to look and for the exchange and its write, never across a VM's place, image,
  boot or removal; a stored source's renewal holds the key's lease, its dispatched holder keeping the narrow right of
  p68-design.md A6), deletes in each source on its own (tried again while it fails), and retires its own record once that
  succeeded (tried again on its own). The answer never waits for it. The stop waits for the deletions after its lease
  wait (same deadline): each finishes the step it is in, none is tried again in that run (one waiting for a retry is
  left to the next start, never holding the stop to its deadline). At the next start (`resume`, its reads tried again while they fail) a record whose name
  household.yaml still has as a sign-in of the same source is dropped (its removal never written); any other is
  deleted (no key, a pasted one, another source's, added while Household was stopped). An unreadable record keeps the
  name refused with "can't be checked right now". A removal whose edit threw after its record was written is decided the
  same way (`resumed`, by the source's provider and marker prefix), its key's renewals held meanwhile: never retired
  unread, a pasted successor keeps its key while the old sign-in goes, a sign-in of the same source is left alone; a
  refusal before the write records nothing and waits for nothing. Only a read that can tell a key is gone decides a
  deletion (`ConfigStore.conclusiveKeys`, under the config's lock): a missing, blank or unreachable household.yaml, one
  that is no file, or one with no settings mapping (comments only, a bare `---`) is tried again, never taken for "no
  keys" (`load`'s empty household is setup's). The start's config migrations leave such a document as it is (stamped,
  it would read as an empty config); its first edit writes it at the latest version. A stop wakes
  every wait and dispatches nothing more: what is left waits for the next start. The built-in sources' `forget` deletes
  through core's checked removal (`CredentialSourceDeps.removeKey`, `infra/key-folders.ts`), under their own locks: a
  source folder that is a link, or a folder named in another case, is refused and the record kept.
  With Household stopped, `house key rm` (`removeKeyStopped`, the CLI only calling it) removes a key as the daemon does:
  its record written in the edit's `beforeWrite` into the database's records (`infra/state-records.ts`: opened as they
  are, never created or migrated; a database this Household refuses to start on, a newer schema or newer core data,
  refuses the removal in the start's words before anything changes), the key out of household.yaml, its source's folder deleted by core
  (`storeDeletionSources`), the record retired, each tried once; whatever is left keeps its record and the next start's
  `resume` finishes it. Adds of the name are not refused while it is stopped. A name no longer in household.yaml is an
  unknown key, whatever folders of it remain: nothing is deleted outside a recorded removal.
- **The sign-ins' stores** (`app/signin-stores.ts`, p6-design.md §4.5): `claude-auth/<key>/{credentials,account}.json`
  and `codex-auth/<key>/auth.json`, compiled (`knownSigninStores`, `app/agents.ts`, the same on every call: data alone) from the registry
  (`LEGACY_GRANTS[<id>].signinStore`: the plugin of the store, its source, its files) and the merged source
  declarations (provider, marker with its own parser, folder, backup), never from a plugin installed now. One owner per
  plugin, source, marker prefix and folder (the compile throws otherwise). A removed key's records stay keyed by the
  source's id (`<source>.delete.v1.<key>`), and the backup's contributors are these stores' (`knownDataContributors`,
  the same declarations as before). What a plugin gets of a store, the key's lifetime, the add-only commit of an
  attempt's files with its key, deletion and reset are core's since P6.8a (`ctx.signins`, the coordinator in
  `app/plugin-signins.ts`): see "Plugin sign-ins core stores" below.
  `infra/plain-folder.ts` holds the file rules, for deletion (`infra/key-folders.ts`: a removal says `removed` or
  `absent`, and refuses what it can't tell) and for core's store (`app/signin-keys.ts`):
  `lstat` at every step with entries named exactly (APFS ignores case), a file opened `O_NOFOLLOW | O_NONBLOCK` and
  held to what was checked (device, inode, a plain file with one link), a read bounded to its limit and a byte, a write
  to a `wx` temporary file (0600) synced and renamed over the name, then the folder synced, folders 0700, only that
  write's own temporary file cleaned (and a stale one of exactly that name and a whole UUID swept), a link removed as a
  link, an entry in another case a conflict (never taken as gone), a folder's sync failure surfaced unless the file
  system can't sync folders at all. **The trust assumption:** the config's folder and these stores are the host's and private; no bot mounts them
  (`infra/volume-folders.ts`). The checks keep Household from following or clobbering what is not its own there; they
  do not contain another process of the same user renaming folders under it (no name check can), and the durability
  they give is against a process's crash, not a power loss (household.yaml's own rename is not synced).
  The gateway asks every value it filled again after a request's body is read: its rule still the bot's for that host
  and the value in its header still the current one (a managed value's keeper asked too), else 503 (never filled again
  late).
- **The stop's bound ladder** (`core/stop-bounds.ts`; every deadline from the signal, which `runDaemon` records and
  passes to `stop`): a renewal's exec (60 s) < the **lease wait** at signal + 100 s (`STOP_LEASE_WAIT_MS`: built-in
  renewals, plugin leases, then the sign-in VMs' drains, one deadline; `closeLeases` shuts the lease gate at its start,
  `endOpenLeases` ends what is left at it, with the stop's line) < the **hard stop** at signal + 120 s
  (`STOP_BOUND_MS`, `armHardStop`: exit 1; a stop that ends past it is no clean stop either, checked before one is
  recorded) < the service manager's kill at 150 s (`SERVICE_STOP_TIMEOUT_S`). From the signal on (`stopSignal`, even
  during the start, and on a failed start's path) the plugins' lease gate is shut and their open leases end at the
  lease deadline whatever the stop is doing. At a stop every plugin's drain, a claimed execute's too, is cut at the
  lease deadline + 10 s (`STOP_DRAIN_CUT_MS`, +110 s), leaving its programs' exits (2 s), `deactivate` (5 s) and the
  services the last 10 s. The rest of the stop after the lease wait is logged ("the rest of the stop took N ms"): about
  5 ms idle and about 5 s busy (a lease open to the deadline and a plugin call draining to its 5 s bound) on the gate
  fixture. The hard stop's timer runs on the daemon's own event loop: synchronous work that never yields delays it (it
  is caught by the elapsed-time check after the stop, or by the service manager's kill); a strict wall-clock kill would
  need a watchdog outside the process, which Household does not have. A crash stop (5 s) waits for no lease.
  `LEGACY_GRANTS` apply only to the bundled plugin of the id, or a local one added over it with `--override`.
  The grants that act in a bot's or an inbox's name (`REGISTRY_GRANTS`: `bot-turns`, `inbox-delivery`,
  `owner-requests`) come only from there (`LegacyGrant.grants`, with the `origins` of messages an id owns and the
  owner-request kinds it may ask for), for a bundled id or an `--override` of one: a manifest asking for one otherwise is
  refused at add and at every load. A plugin's tool is handed a caller handle (`ToolCaller`) and a bot route a route bot
  handle (`RouteBot`), each frozen and recorded in its activation generation for that call or request only
  (`app/plugin-handles.ts`, emptied at the generation's end): a `ctx` member that acts for a caller takes one and asks
  `PluginHost.vouch`, which refuses anything else (a copy, an earlier call's, another generation's or plugin's, one built
  from arguments) and checks again that the caller is still placed and admitted (`Revocations`) and that the incarnation
  the member binds (the agent's, or its bot's) is still live; `recheck` does that again later (at an owner's press).
  A scout run has no incarnation (its name, a run's id, is never reused), so its handle's `agentIncarnation` and
  `botIncarnation` are undefined (`ToolCaller.agentIncarnation` is optional, unlike p5-design.md's shape): it may bind
  its own agent, never a bot; any other caller without an incarnation binds nothing.
  `PluginTool.for: "bot"` narrows a tool to a workspace's bots within what each profile allows, and
  `LegacyGrant.toolSwitch` gates a plugin's tools by a switch it keeps from before (Household's own rule: bots only);
  `LegacyGrant.promptSwitch` has its prompt section follow one (for every role the section is for, as core's sections
  follow their features): `preview`'s, so a workspace with previews off gets no previews section while the tools stay
  ungated (m1). "Off in this workspace" names a kept switch only while its plugin is on (`PromptSections.unavailable`,
  `PromptContext.unavailable`): with the plugin off or not working, agents are told nothing of it, as of any plugin off.
  Owner requests (`ctx.ownerRequests`, registry grant `owner-requests`, p5-design.md §3.9): the kinds `preview` and
  `folder` are core's services whole (`Previews`, `VolumeRequests`); each member is `strict` (refused from disable step
  1) and `vouch`es a caller handle binding the agent, and the request carries a `Requester` (`app/owner-requests.ts`:
  the plugin, and `problem()`, which `PluginHost.requestProblem` answers: the plugin on in the activation that asked,
  the handle's caller still placed, admitted and at its incarnation). The services check it before raising the card and
  at the press (the card's `act`, and again as the decision comes back), and cancel with its words; disable step 3 (and
  a failure) calls `ownerRequests.ended`, which cancels what waits and closes the plugin's previews, awaited (bounded)
  before the disable returns. The switches core keeps reading though a plugin brings them (`KEPT_SWITCHES`: `preview`)
  have fixed readers (`previewSwitch`), and `FeatureRegistry` lists them while their plugin is off, writable, with
  `off` naming it (`offOwner`).
  Programs (`ctx.process`, grant `process`, p5-design.md §3.8; in `REGISTRY_GRANTS`, given to `mail` alone, and refused
  for every local plugin, `--override` included, at the shared manifest check, until step 8 at the earliest): a manifest's
  `household.processes` (at most 4, `python3` and a `.py` script, `concurrency` 1–4); the import scan allows a `.py`
  file only as a declared script (≤ 512 KiB) and refuses importing one. Scripts are read once at activation: a bundled
  plugin's from `BundledPlugin.scripts` (literal text-import thunks, so the binary carries them, never transpiled), a
  local one's from its digest-checked copy. `app/plugin-processes.ts` checks the program, clamps the bounds, checks
  each destination resource is the caller's (`connector:<kind>/…` of a kind it provides; or `inbox`, the inbox its call
  reads: the host's `ProcessCall.inbox` from the call record's `ownedDraft`/`ownedInbox`, over once the call or its
  `boundBy` settled, as `fetchOwned`'s binding; an `inbox:<h>/<n>` resource is refused for everyone), waits for a slot (per program, `HOST_PROCESS_CAP` 16 host-wide) within the run's deadline, then screens and
  pins each destination (`OwnerDestinations.screenResource`, or the bound inbox's `OwnedTarget.screen`) and hands
  `{host, port, address}` to the script on stdin; a screen's refusal is `ProcessDestinationRefused`, which the host turns
  into an `OwnedRequestError` for a run naming `inbox` (core's consumer words it as it words `fetchOwned`'s).
  `infra/plugin-process.ts` runs `python3 -I -X utf8 <run>/script.py` in `<stateDir>/plugins/.run/<id>/<nonce>/` (0700,
  links never followed) with `PATH`, `HOME`, `TMPDIR` and the daemon's own `SSL_CERT_FILE`/`SSL_CERT_DIR` (`certificatesOf`,
  read in `main`, absolute plain paths only; no run option sets them) only, kills with `SIGKILL` at the deadline, the signal, the
  output cap and the generation's finish, and always awaits the child; stderr is read to its end and counted, never kept.
  The runs' root is made absolute once (a relative state dir). A run that never spawned (its deadline or signal during
  the slot wait or a destination's lookup, both bounded by them) is a refusal and counts nothing as dispatched: the
  run and `dispatched` are counted in the synchronous `started` callback only. A run folder or `.run/` that can't be
  removed shows in the ledger (`leftovers`) or one warning at the start, with no path. Children share the daemon's
  process group: a dev daemon killed uncleanly leaves a running script to end by itself (launchd and systemd clean up
  the job's processes in production; the sweep takes the folders). The activation
  tracks each child and `disable` waits for their exits (`PROCESS_EXIT_WAIT_MS`); `discover` sweeps `.run/`. A run is
  refused under `activate`'s or `turns.afterDrain`'s record, parks after the end like a request, and counts in the
  call's ledger (`dispatched`).
  Names a plugin claims (D15): connector kinds and credential sources are refused at add and at every load when core
  has them, when Household keeps approvals or a list of the kind (`keptConnectorKinds`, owned by the plugin whose record
  names it, kept in its `grants` object; read at each check, claimed at add so one row alone names it, and no one's when
  several do), or another installed plugin does; two plugins with tools whose ids' tool prefixes overlap are refused;
  `ApprovalService.bind` takes an explicit owner and refuses another owner's key, and the agent API refuses a tool name
  an earlier provider has.
- **app**: services and the daemon that wires them; the web API routes (`web-routes.ts`, typed by `web-views.ts`);
  MCP tools for bots (`*-tools.ts`).
- **cli**: `cli/main.ts` and friends. Arguments in, app or infra calls out.
- **web/**: the React admin, served on `127.0.0.1` only. A checkout builds it in memory with `Bun.build` when the
  daemon starts (`infra/web-bundle.ts`); a release reads the bundle prebuilt into its assets (`webAssets` in
  `app/daemon.ts`). It calls `/api` and nothing else.

Dependencies are passed explicitly: services take stores, the runtime, a `Clock` and callbacks in their constructors
(a few modules still keep module-level state, counted as debt by `bun run check:rules`).
Unit tests replace the VM runtime with a fake (`test/app/fake-runtime.ts`) and time with `fakeClock()`
(`test/helpers.ts`); real VMs are covered by the opt-in `test/microvm-e2e.test.ts`.

## The daemon and its processes

`house start` runs the daemon in the foreground for any supervisor (launchd, systemd). `app/daemon.ts` is the
composition root: `runDaemon(paths)` takes production services from `app/runtime-services.ts` (microVM runtime,
host network plane, bot plane), `startDaemon(deps)` builds everything else from `DaemonDeps`, so tests start the
same daemon over fakes.

At startup the daemon runs pending config and state migrations (`migrateHousehold`; the database schema migrates
when it opens) and binds its listeners: the agent API and web ports are read only then, so changing
`daemon.agentPort` or `daemon.webPort` needs a restart.

A reload (`house reload`, any CLI or web edit) re-reads the config and applies it: resolve each bot's harness, model
and key (`placeEffective` in `app/agents.ts`), publish the gateway policy, reconcile the VMs, reopen what changed in the
channels. A config that does not parse stops it before anything is touched. Past that, a problem stays where it is: a
bot whose harness, model or key is wrong runs on its last working model or is unavailable (stopped and kept), and the
rest apply. A workspace whose config cannot apply as a whole (an owner its platform cannot have, on a platform it has, its enabled bots
past its budget, what else `workspaceProblems` in `core/workspace-problems.ts` finds: a channel's fields its kind
refuses, its channels' bots and defaults, a bot two workspaces share, its volumes, two secrets bots share on one
variable (earlier releases' scout sections are never judged): `workspaceVerdict` in `app/daemon.ts`, from the config alone, the same rules `ConfigStore`
refuses a save by, each said by its place, never with a value) is paused by the reload, and only by it, on every
reload until fixed, through the same unavailable path (`withHeldWorkspaces`): its agents unavailable (`needs:
"workspace"`, revoked as the verdict is in, before publication, never rolled back), its channels and inboxes closed,
its network and grants unpublished. A reader outside the reload (an approval, the grant and secret updates, an
admission, the scout timer) that finds a config that would pause a workspace refuses its own action and queues a
reload (`pausedReason`, `askReload`: joined only to one that has not read the config yet, skipped for a config the
last reload failed on); it pauses nothing itself. A grant's publication goes by the verdict of its own read, and
withholds the grant when that pauses its workspace. Pausing waits for what was being typed to its bots, and its
mailboxes stay whatever its config lists. Saving is stricter than the pause rule: it also counts the sideworkers and
scouts running. A paused workspace's config drives no cleanup (`frozen`: sideworker
records, request services, drafts, the scout timer). The reload that runs it again publishes its grants in force.
Pause reasons name fields by place, never a value of the config. Nothing of a paused workspace is ever merged with an earlier config. Every other workspace applies. Edits reach the
config in two ways: most web-admin features are `/api` routes that the CLI calls too, over the control socket
(`cli/commands.ts`); older CLI commands still edit through `ConfigStore` in-process (`cli/main.ts`) and then ask the
daemon to reload. New features take the first way.

The daemon listens on:

| Endpoint | Who uses it | Protection |
|---|---|---|
| Control socket `<state>/household.sock` | the `house` CLI | unix socket in a private directory; never TCP |
| Web server `127.0.0.1:<daemon.webPort>` (default 8780) | the admin | one-time sign-in link from `house dashboard`, session cookie, exact `Host`, same-origin checks |
| Agent API `127.0.0.1:<daemon.agentPort>` (default 7341) | the relay only | a secret random per daemon start that only the gateway holds |
| Proxy and relay, two ports chosen once in 20000–32000 (`infra/gateway-ports.ts`) | bots' VMs | a per-bot token |
| HTTP endpoint channels (beta), each on its configured address and port | outside callers | the channel's own token; only when the workspace turns the feature on; opened by the bundled `http-channel` plugin through `ctx.net.listen` (never a core port), closed when it is off |

`runDaemon` installs `guardStrayErrors` (`app/stray-errors.ts`) on `process` before the start, removed at stop: the one
owner of what an error nothing handled does. Its stack is first matched to a plugin (`pluginOfStack`, a frame under
`<stateDir>/plugins/<id>/` or `src/plugins/<id>/`, kept in the release binary by its embedded source map): after the
start, a plugin's error is one log line naming it, that plugin is failed and turned off, and it counts toward no crash
loop. Otherwise, once the start has completed, an `unhandledRejection` or `uncaughtException` (each of which ends a Bun process by default) is logged under a
ref with its kind and its words and first stack frames redacted, then cut to 2 KB, and the daemon runs on; of each
kind, those past five a minute are one count line. `redact` from `startDaemon` takes out credential shapes and every
secret value the daemon holds or has seen since its start (`secretMemory`, bounded: the config's as read or applied,
sign-in tokens as published, bots' relay tokens, connectors', every scout run's), so a token that rotated or a secret
removed is still caught; failures logged under a ref (`failureLog`) use the same set. More than five uncaught
exceptions within 60 s run the normal stop path (as a signal does) for at most 5 s, then exit 1, for the supervisor to
restart it; errors meanwhile are only counted, and the plugins' crash-loop breaker is told of the exit
(`StartMarker.exited`). During the start every error is logged and exits 1 (never a half-started daemon), recorded
first as the death of the plugin it names (`StartMarker.died`). A synchronous hang is not caught. The count since the start is `StatusReport.strayErrors`.

The web admin is optional: if its port is taken or the bundle fails, the daemon logs why and runs without it.
History search runs in a separate process (`infra/history-runner.ts`) so a slow SQLite query can be killed without
freezing the daemon.

### The login service

`house service install | remove | status | restart` is one implementation, `app/login-service.ts`
(`createLoginService`). Every change runs in the CLI (`cli/service.ts`), which is never the process it stops: nothing is
handed over from inside the daemon, deferred or detached. The daemon only shows the status (`GET /api/service`,
`app/login-service-routes.ts`; the admin's Settings page, with the commands to copy), and offers its control socket's
`/stop` (its graceful stop, as a signal does) for an install the owner confirmed and for `house stop`. The layers:

- `core/login-service.ts`: the one definition. `serviceUnit` (the launchd plist and the systemd user unit, a pure
  template of the platform, the user database's home, install.sh's `<install home>/bin/house` and the config and state
  folders when not the defaults; a path with a control character is refused), `readServiceText` (any service file of
  `house start`: its program, wrapper, folders, stop settings) and `serviceWarnings` (what it lacks of the rules, or
  what can't be told from it). Each encoding has its exact reader (XML entities, the `/bin/sh -c` word, systemd's
  command line with `%` and `$` doubled, `Environment=` with only `%` doubled), each decoded in one pass; tests hold the
  round trips. `house doctor` and the generator share the rules. The marker that makes a file Household's own is a
  comment line in a fixed place (the unit's first line, the plist's second after its XML declaration), carrying
  `SERVICE_TEMPLATE`, raised whenever the written text changes.
- `infra/service-supervisor.ts`: `Supervisor` (launchctl or systemctl, async and bounded) and `ServiceFiles`. A write is
  an exclusive temporary file beside the target, then a hard link where nothing is (it fails if anything came
  meanwhile) or a rename only after the target, read again right before, carries the marker; a removal reads the
  marker again right before.
- `infra/service-units.ts` reads the user's and the system's service files and fails closed: a regular file that can't
  be read or is too big, a binary plist that doesn't convert (`plutil` over stdin, bounded), a folder that can't be
  listed, or a scan past its limits is `unchecked`, which blocks install and restart. An absent folder is nothing. A
  root-only system plist (Tailscale's daemon ships one) blocks too, by design (v0.28 gate review): what launchd's user
  domain or a process listing can tell doesn't establish that no system job runs Household, so the refusal names the
  file and says why instead.
- `infra/instance-lock.ts` `lockHolder`: who holds the lock by `holdInstanceLock`'s own rules (alive, this user's,
  this boot).

Decisions (refuse rather than track):

- **One Household at a time.** Install and restart refuse beside another supervisor of Household: another user service
  of this state folder, any system service of `house start`, an unchecked file (unreadable, or naming `house` without
  being a property list), an unclear one (its command names `house` as a program some way not read; for a shell or
  interpreter, a `-c` string or a variable it uses, through `EnvironmentVariables` or `Environment=`, that does), or a
  service that runs the lock holder
  as its own (`Supervisor.supervisorOf`: launchd's `launchctl list`; systemd's innermost `.service` of the process's
  cgroup with its scope, counted only when its `MainPID` is that process or its `ExecStart` runs `house start`). The
  refusal says how to recover for that case, never a bare bootout. A readable file whose command names no `house` is
  someone else's, whatever its PATH or labels say, and so is a wrapper running a script file (`household-runner/sweep.sh`):
  what a script runs is not read. The real guard there is the supervisor check of the actual lock holder.
- **Only its own file, never a job by name.** Missing, ours, foreign and unreadable are four cases; only ours is ever
  written over or removed. Without our file at its place, nothing is done to a job loaded under its name. A file of
  ours for other folders, or whose command can't be read, is refused, its effective folders said.
- **Install.** No Household running: write, load, and if the load fails remove the file just written. A Household
  running outside that answers: the owner's word for its pid, then its own `/stop`, the lock waited for (170 s: the stop's 150 s and a margin), then the
  same install; if that fails, Household is started again in the background as onboarding starts it. One that doesn't
  answer is refused. An older file of ours: what runs stopped and gone first, unloaded, rewritten, loaded, put back if
  the load fails.
- **Which Household a stop is for.** `/stop` carries the pid the owner confirmed, its lock's start and the CLI's
  effective config and state folders (`StopIdentity`); the daemon compares them with its own (`stopRefusal`) and
  answers 409 before anything stops when they differ (another daemon started since under the same socket, one run with
  other folders).
- **`house stop`** (`cli/stop.ts`) stops only a daemon Household started in the background itself, and doesn't
  guess who supervises a process. `startDetached` (onboarding, `house key signin`, a failed install's recovery) alone
  hands its child the mark, bound to that one spawn: descriptor 3, a file of its own already unlinked, holding one line
  (`BACKGROUND_MARK`). `house start` reads it once and closes it (`takeBackgroundMark`: a regular file only, never a
  pipe or socket), so nothing it starts has it (an environment value would be inherited by every child whatever deletes
  it; tested with a real launcher, child and grandchild). A terminal start is `terminal` whatever the mark
  (`launchOf`). The daemon keeps how it was started (`DaemonDeps.launch`), said with its pid and the start of the lock
  it holds itself by the control route `/launch`. The CLI asks `/stop` (the lock's pid and start, the folders,
  `reason: "house-stop"`) only when `/launch` says `background` for the very pid and start the lock names, and the
  login service's own discovery, unchanged (`status()`, the service folders' scans with binary plists decoded), finds
  no service it can identify for this state folder (`serviceRefusal`): a job its manager says runs the process
  (`elsewhere`'s manager entries), a job under Household's name without its file, its own file or any service file of
  `house start` by the state folder it decodes (other Households' don't count), a file at the service's own place it
  can't read, or one whose command isn't read. Unreadable files elsewhere don't block. Refusals say how to stop it
  (Ctrl-C, `house service remove` then `house stop` again, the way it was started). The daemon refuses that reason
  itself unless it was started in the background, holds its lock of that very start and is given the start as text
  (`houseStopRefusal`); `/stop` without a reason (`house service install`'s) is main's, unchanged. A lock that goes
  away before anything is asked means "not running" only with `probeSocket` silent and the pid gone. A lost answer is
  asked again only after all of that is read afresh ("no second request was sent" otherwise); while unconfirmed it
  waits "to see whether Household exits". Then it waits until the lock no longer names that pid and start and the
  process has exited (`STOP_GONE_MS`, from that wait); past it, what still runs is said, exit 1, never a command to
  signal a pid. With no lock, "not running" needs proof (`probeSocket`, bounded and aborted). A daemon from before
  `/launch` is told apart and not stopped. It is the owner's CLI alone: `/stop` and `/launch` are control routes,
  never `/api` ones, and the admin doesn't offer it.
- **Uncertain is no answer.** `Supervisor.state` tells a confirmed absence (launchd's "could not find service") from a
  query that failed or timed out (`unknown`); `supervisorOf` says `unknown` when it can't tell. Every change refuses on
  an unknown state. A stop re-reads the job's pid after each SIGTERM and stops a process KeepAlive started meanwhile
  too (three rounds), and a bootout counts only once launchd confirms the job gone.
- **A job is never adopted.** A job loaded (or running) under Household's name without our file at its place refuses
  install, and a bootstrap that finds one already loaded is a collision, never success.
- **Completed recovery.** After a hand-over, the service's Household is confirmed (the lock's holder its process,
  answering) before success; a load that answers but brings nothing up counts as a failure. A failure takes away what
  the install put in place, starts the old Household again in the background, and says so only once it answers;
  otherwise "Household is not running: start it with house start". Rewriting an older file stages the new one first;
  any failure after the stop puts the earlier file back, loads and confirms it, and if that fails too both errors are
  said with where things stand.
- **Onboarding's offer.** `house onboard --cli` ends with "Run Household when you log in?" (`onboardingOffer`,
  `OnboardDeps.loginService`; never with `--yes`), only when no file of ours is there, no job holds its name and nothing
  else runs Household, and what runs is either nothing or a Household that answers. The yes is the take-over's
  confirmation; the install's own path runs (stop through `/stop` with the identity, install, load, confirm, the old
  Household back in the background on failure), its lines kept quiet and said only on failure. The browser setup's
  last page shows the same status as Settings (`LoginServiceLine`).
- **Known narrow race.** The ownership check right before a rename or unlink and the rename or unlink itself are two
  steps: a file put at the service's place by someone else between them is replaced or removed. Creation is safe (a
  hard link that fails if anything is there). Closing it (moving the target aside without clobbering, checking the
  captured file, publishing with no-clobber) is in the backlog.
- **launchd's cut-off.** launchd may kill a job on `bootout` or `kickstart -k` past its own limit (60 s reported). A
  stop is `launchctl kill SIGTERM`, and a bootout only once the CLI has seen that process gone (else nothing more is
  done); a bootout is waited for until launchd confirms the job gone.
- **Restart and updates act only on affirmative evidence:** our file there, the job loaded, the lock held by the very
  process the service runs (read again right before acting), and its command this installation's stable link. Then
  `launchctl kill SIGTERM` (`KeepAlive` starts it again) or `systemctl --user try-restart`, with the file as it is (an
  older one is said, for `house service install`). Anything else is `skipped`, with what to do; a stopped or failed
  service is never started. `house update` runs the new release's `house service
  restart` (exit 0: done and confirmed), or this release's own for a release without the command (exit 2).
- **Confirmed, not assumed.** After a change the CLI waits for the old Household's lock to be let go and the lock's new
  holder to be the process the service runs, and answering; a stop, for the lock let go with no process of the service
  holding it. What can't be confirmed is said, and the command exits 1. Only reads of the running daemon fall back to
  the CLI's own look (no answer, or an older daemon's 404).

Tests: `test/core/login-service.test.ts` (templates, round trips, the marker, the shared rules),
`test/app/login-service.test.ts` (every decision over a fake supervisor, the reviews' probes),
`test/infra/service-supervisor.test.ts` (the real commands against stub `launchctl` and `systemctl`, the owned write),
`test/infra/service-units.test.ts`, `test/cli/service.test.ts`, `test/cli/stop.test.ts` (`house stop` against real daemon
processes started in the background or not, and the services found), `test/app/login-service-routes.test.ts` (the status
over a real control socket and behind the sign-in), `web/login-service.test.tsx`. Nothing runs a real supervisor or
touches a real home.

## Bots and their VMs

Each bot is one microVM run by microsandbox, version pinned in `infra/microsandbox-runtime.ts`. The runtime contract
is `ContainerRuntime` in `infra/runtime.ts` (with narrower `PetRuntime` and `StorageRuntime` views);
`MicrosandboxRuntime` implements it. `app/pet-plane.ts` (`PetPlane`) reconciles wanted bots with running VMs.

- **Images.** Each adapter folder is a Docker build context. A release publishes the images and their **image lock**
  (`core/image-lock.ts`): per image, the index digest and each arch's manifest and config digests, read by
  `scripts/image-lock.ts` in `images.yml`'s last job and embedded by `scripts/build-release.ts` over the committed
  placeholder `app/release-images.json` (a checkout's: no images). A compiled Household pulls only
  `<registry>/<image>@<manifest digest>`, and `MicrosandboxRuntime.pullPinned` checks what msb holds against both
  digests before a VM boots from it; it never builds and never pulls a tag. msb 0.7.13 itself refuses a manifest,
  config or layer blob that doesn't match its digest, and layers that don't match the config's `diff_ids` (measured
  against a registry serving tampered blobs). A checkout at a clean release tag pins by that release's published lock
  (asset `release-images.json`, in `SHA256SUMS`), building if the pull fails; any other checkout builds locally with
  Docker (`app/agent-images.ts`; `HOUSEHOLD_BUILD_IMAGES=1` forces a build). `images.yml` never pushes over an existing
  tag: each build leg attests its image's provenance, and an existing tag counts as the release's, on any run (a
  rerun of all jobs, a new run of the same tag), only when every arch of it is attested by `images.yml` of this
  repository at the tag's commit on GitHub's runners, under this image's name, its config saying its slot's arch, and
  labelled with the commit (`gh attestation verify`). Where this run has digests of its own, or a dispatch finds the
  release's `release-images.json`, they must agree too. The commit is always the run's own `github.sha` (what GitHub
  writes into every attestation as its source), and the tag must name it. The lock records that commit, and
  `build-release.ts` refuses a lock of another. GHCR keeps untagged manifests, and installed releases pull them by digest: never put a
  cleanup policy on these packages.
- **Standard scout images.** One per harness, `household-scout-<harness>`, built from `src/scout-image/` (one Dockerfile
  for every harness, `tools.sh`, `browsers.sh` with `browsers.lock`, `apt-snapshot.sh`, Playwright's `package.json` and
  lockfile) `FROM` that release's harness image: General's tools plus ripgrep and unzip, nothing about Docker (it stays
  the parent's). Every input is pinned: Node.js and yt-dlp by sha256; Playwright by its lockfile, with `--ignore-scripts`;
  its browsers (Chromium, its headless shell, FFmpeg) by `browsers.lock`, each archive checked before it is unpacked
  into `/opt/household/playwright` as Playwright lays it out (Playwright's installer checks no digest, so it never
  runs; only `playwright install-deps` does, for the libraries); every Debian package, theirs included, by reading only
  Debian's snapshot of `DEBIAN_SNAPSHOT` during the build. What it holds (tools, every package and version, the
  snapshot, the browsers) is written to `/etc/household/scout-image.json`, the snapshot and browsers also as labels.
  npm's global prefix is `/usr/local`; `require("playwright")` works from any folder through Node's global folder
  (`/opt/household/node/lib/node`); `/work` links to the agent's `~/work`. `images.yml` builds each arch after its
  parent's merge (`scout-build`, `scout-merge`), on the parent it verified (`image-lock.ts parent`, passed as
  `AGENT_IMAGE` and nothing else: the `scout-image` repo rule), smoke-tests the pushed digest before attesting it
  (`scripts/scout-image.ts smoke`: `household-scout-tools --check` offline as the agent, both Chromium builds opening a
  page, the harness's files, modes, version and config the parent's, the parent's layers first), and adopts existing
  tags as it adopts harness images, plus the recorded parent and layers and, for a dispatch, every field of the
  published scout lock. Where a family was merged in this run, its digests must all be there (`--merged`); a
  published lock is read by `image-lock.ts released`, where only "not there" is absence and each must match
  `SHA256SUMS`. Their digests, parents and build times (a real UTC time, never more than a few minutes in the future)
  go in a lock of their own, `release-scout-images.json` (`core/scout-image-lock.ts`, `scoutLock: 1`), so
  `release-images.json` keeps its format and an older Household never reads the new file; `build-release.ts` embeds it
  over the placeholder `app/release-scout-images.json` only when it goes with the image lock (`scoutLockProblem`), and
  the release publishes it in `SHA256SUMS`. `house images` and `house doctor` list them read-only
  (`app/scout-images.ts`: compiled, the embedded lock; a clean release-tag checkout, the published one; another
  checkout, its folder; a missing folder, unavailable); `house images pull` pulls them as it pulls harness images.
  Every scout boots its harness's (see Scouts below). **Household's Playwright defaults** (`shim/household-playwright.cjs`):
  the global `playwright` and `playwright-core` (Node's global folder) are packages the build makes from the installed
  ones (`shim/forwarders.cjs`: each runtime export a forwarder that loads it through the shim, patterns and types left
  to the real package through a `real` link, the real name and version kept), so subpaths (`playwright/test`,
  `package.json`, `lib/*`) work; the `playwright` command runs the real CLI under `node --require
  shim/household-playwright-cli.cjs` (the `scout-image` repo rule checks the three links). The shim sets
  `PLAYWRIGHT_BROWSERS_PATH` to the image's browsers before the package loads unless one is set, so a command finds them
  with no variable and in a run's empty home: the fix is the image's, the same for every harness. It then sets
  Household's defaults on Playwright's browser types themselves (their class's launchers, once): Household's proxy for
  both schemes, with its credentials, from `HTTPS_PROXY`/`HTTP_PROXY` (Chromium takes no credentials from the
  environment, and a managed policy can carry none, so a launcher default it is; guest services play no part), and
  Chromium's own sandbox on (Playwright's default is off); a launch's own options win. Every way into the package (the
  library, its test runner, its command) launches through those. ESM `import` of `playwright` from the global folder
  was never served (Node's global folders are CommonJS only). **The Chromium sandbox is on**: QA on v0.29.0 saw
  Chromium start with it inside the scout guest on both harnesses, so the guest kernel gives it what it needs. It
  adds isolation between pages and the rest of the agent's work inside the guest; the host boundary is still the
  microVM alone (a renderer escape lands as the agent's user, which the scout's own agent already is, untrusted by
  design with sudo in its VM, and the proxy and gateway hold for both). Because Household doesn't control the guest
  kernel, a launch the shim made with the sandbox on that fails as the sandbox failing is retried once without it,
  with a note on stderr in fixed words (the error can quote what the launch was given, a storage state say, so it is
  never repeated), and only a retry that starts turns it off for the process's later launches: a guest that loses the
  sandbox degrades to the old default instead of failing every scout. The test is narrow: Playwright's own rewrite
  ("Chromium sandboxing failed!" on a line of its own, which it writes when the browser log says "No usable sandbox!"
  or names the sandbox's crbug entries), or Chromium's own diagnostic ("No usable sandbox!", "Failed to move to new
  namespace", a zygote or sandbox FATAL line) on a line of the browser's stderr as Playwright quotes it (`[pid=N][err]`,
  bare or as a call-log bullet). Never a word elsewhere: the command line in either `<launching>` form (the proxy's
  host `host.microsandbox.internal` is among its flags), an option's value, a timeout, a listener's error. Anything
  else is passed on untried, and a server (`launchServer`) is never retried at all: its browser starts before it
  listens, so a failure can come after one was started, with no handle to close it. A launch that failed in an
  unfamiliar way needs its own `chromiumSandbox: false`; QA saw sandboxed launches work on both harnesses. A launch
  that chose `chromiumSandbox` itself is never retried, and only Chromium gets the option. `tools.sh --check` opens a
  page with no `PLAYWRIGHT_BROWSERS_PATH` and an empty home too. To bump a tool, change its version and checksum (Playwright: `npm install --package-lock-only` in
  `playwright/`, then `browsers.lock` from the new playwright-core's `browsers.json` and download paths, each archive
  hashed) and keep `tools.sh` and `test/scripts/scout-image.test.ts` in step.
- **Identity and launch.** A VM carries two hashes. *Identity* (image, mounts, gateway host and ports) changing means
  a new VM (`recreate`); *launch* (environment: prompt, model, effort, mode, placeholders, token) changing means the
  same VM restarts with the new environment (`relaunch`). `petChange()` decides; reconcile follows it only. A running
  bot whose launch changes is not stopped mid-turn (`onRelaunchGate`, listed `deferred`): one whose instructions alone
  changed (a feature toggled) is relaunched by a reload the next time it is idle (`Delivery.atIdle`: nothing is held
  while it works; delivery is held only from that idle moment until the relaunch), within 10 minutes, else with
  notice; any other change (model, permission mode, effort, key) restarts it with notice at once. Restart now, a stop
  or a restart with notice supersede a pending relaunch; meanwhile it reads as `restarting`. Secret
  variables are left out of the launch hash: a new or changed secret variable waits for the VM's next start, while
  the gateway uses a new value at once (`app/pet-plane.ts`).
- **A harness gone from its VM.** `app/harness-watch.ts` looks at every placed bot's and sideworker's VM each minute,
  and at once when a message to it is refused. The runtime says `exited` when the VM runs and its main job (the
  harness) is over, whatever the harness: found so on two looks in a row, that agent alone is started again on the
  reload queue (`PetPlane.startExited`: a reconcile of that one VM, `start`, the session going on), never a whole
  reload. Only starts that happened count, at most three in 30 minutes for a bot and its sideworkers together; then
  the owner is told once, and nothing gives a budget back but the owner (a restart through the API, `house reload`)
  or the agent leaving the watch: being seen running again (another's reload started it) does not. An agent that may
  not run now (`harnessMayRecover`: held, a paused workspace, a backup's hold, restarting or relaunching, being
  deleted) is neither counted nor started.
- **Storage.** The bot's home is a host directory under `<state>/homes/`, kept across VM recreation and included in
  backups. A separate disk holds the VM's Docker data. Shared host folders are mounted at `/volumes/<name>`.
- **Ownership.** VM names are `household.<house>.<pet>`, global to the machine; VMs are labelled with their
  instance, and an instance refuses to replace a VM that belongs to another.
- **Deletion.** Only `PetPlane.deleteVm` deletes, and only what a persisted intent (`app/deletions.ts`, in the
  records) identifies: the VM by its lineage label (`household.vm`, new per agent, kept across recreations of the same
  agent's VM), read again right before it goes and removed only on that condition (`removeContainerIf`, checked gone
  after; a runtime without it removes nothing). Residual risk, accepted: msb removes by name, so an outside actor
  removing our VM and another instance creating one of the same name between the inspect and the remove (two
  back-to-back calls) is not prevented; a VM of other labels found under the name right after is reported, and its
  disk kept; another VM under the name, or another instance's, is skipped and kept. A disk is gone only when a listing
  that worked says so; a failed read keeps the intent. Disks: a VM created now mounts a disk named for its instance
  (`petScopedDisk`, recorded in `household.disk`); a VM made before keeps its legacy disk (so no existing VM changes
  identity, launch or disk). A legacy disk is removed only in the pass that confirmed and removed the VM mounting it;
  after a crash it is kept and shown. Each intent records the role of its VM (bot, sideworker, scout: its placement,
  record or run), apart from what asked for it; what follows a deletion (a helper's record or run ending, a helper
  never placed again) keys on that role. Phases `asked` → `removing` (written before the VM goes, with its disk) →
  `vm-gone` → done let a crash resume. The owner's removals run on the reload queue after a fresh inventory read;
  their intent is proposed inside the config edit with the digests of the text before and after it, marked once
  Household wrote it, then confirmed. A proposal a crash left is settled by the file's digest: the edit's text and
  Household's mark, in force; the text before, dropped; anything else, kept for the owner (Retry or Forget), deleting
  nothing. The edit written but its mark not: kept for the owner, never dropped. A removal waiting for the owner holds
  its helpers too (their own cleanup records them waiting, with their bot as `parent`): stopped, kept, no token, until
  the owner's Retry (which confirms them with it) or Forget; a scout run of such a bot is not placed meanwhile, and
  ends once its VM is deleted. Creating a VM removes nothing (a name taken meanwhile fails that pet); recreating
  removes only the VM it replaces, on its labels; utilities are removed on their instance label (a runtime that cannot
  remove on a condition removes nothing). Name-only `removeContainer` is not part of the runtime contract. A reload
  takes one snapshot of the intents, revokes (publishes without) the tokens of exactly those names, runs exactly those
  deletions, each done as soon as its VM and disk are gone, then re-expands the helpers (a run it ended, a record it
  removed, is not placed) and places what is left (`heldForDeletion` holds back names still to delete, and every
  helper deleted now); a name whose old VM was deleted gets a new token. Sideworker admission (its last checks and its
  record) runs on the reload queue too. A removal answers what became of each VM and disk (`DeletionOutcome`), or,
  behind a reload under way, that it waits (202). Reconcile never deletes: a VM of the instance no reload places is
  stopped and kept (no token), listed by `/status`, doctor and `/api/kept-vms`. Records that cannot be read are kept
  as they are; unreadable at all, every change is refused.
- **Incarnations (D-37).** A name is reused; an incarnation never (`infra/incarnation-store.ts`, table
  `incarnations`). Live, dormant or retired. Made only at events: a one-shot backfill (state migration 13: configured
  bots, running sideworkers), a bot added (a reload finds a configured bot with no live one whose name is not held:
  its dormant one is revived, else a new one, unless the home under the name is not to be its), a sideworker's spawn
  (bound to its bot's). Scout runs need none: their ids are never reused. Nothing is placed without a live incarnation
  of its role: the reload leaves it out and logs why. A name is held by a deletion in force, a running helper or scout
  run, or an unresolved home; records not in force (skipped, waiting for the owner) hold nothing. The API refuses a
  bot, and a spawn a sideworker, under a held name. A deletion records the incarnation it targets (the name's live or
  dormant one of its role) and retires exactly that id, only once pass 1 confirmed its own VM gone (or none): a
  skipped deletion leaves it as it was. One predicate says whether an agent is active (`activity`: live, no deletion
  in force), and every way in checks it: a delivery's submission (again right before it), a scheduled task, an inbox's
  events, the admin's home edits, a sideworker's spawn (its bot's incarnation checked again before the worker is
  published), a tool call. An intent whose name is another incarnation's now is superseded first, before any access
  changes. A deletion of a bot's files alone that finds any VM under the name refuses (skipped), touching nothing.
  A helper's is retired once its VM is gone (a close that fails keeps it), a sideworker's before its record is
  dropped with no deletion (a start that failed, a close); the next start drops a record left with no live
  incarnation and retires a live sideworker one with no record, no VM and no deletion. Every teardown and purge step
  first checks that the name still resolves to the intent's incarnation (dormant, live and being deleted, or retired
  by it): if another one has it now, the intent is superseded, touches nothing and ends. An intent recorded before
  incarnations (`legacy`, marked by state migration 13) keeps B5's meaning: its VM alone, no token, disk, file or
  record, never bound to whoever has the name now; a files choice given on such a name is a deletion of its own
  (`filesBeside`), bound to the name's bot now, run after the VM one. Every deferred action for a bot (D-39: a
  scout's pass to its bot, a notified restart, a reused name's session reset, a spawn's steps) binds the bot's
  incarnation when made and checks it when it runs; a scout run is bound to its bot when it starts
  (`ScoutRun.parentIncarnation`), a folder share to its bots when asked, every environment action when asked. Only
  `app/homes.ts` names homes (repo rule home-paths: an allowlist of reader files; in the daemon only lines marked
  `home-paths: <reason>`; concatenated paths and `as HomeVolume` casts flagged); the stores, the runtime's session
  reset and `send_file` take a `HomeVolume` only a handle hands out; every
  write into a home (admin edits, attachments, connector and scout files, a spawn's worktree and session) goes
  through a `HomeAccess` handle bound to the incarnation at the operation's entry (a tool call's as the request came
  in), checked again under the home lock. A workspace's deletion also takes the files of its bots already gone from
  the config (`leftNames` + `leftBehind`). While the homes are not attributed, a bot not placed before never starts
  on a home with no owner. Homes are owned by record
  (`home_owners`), never inferred. Pre-upgrade homes follow a conservative rule (D-38, `app/legacy-homes.ts`), after a
  fresh VM inventory, at the start and at each reload until one pass completes (recorded: `homes.attributed.v1`;
  until then nothing is archived, claimed or refused for whose a home is); state migration 13 claims none: a running sideworker's is its own; a
  configured bot owns its home only if the name has no sideworker history (a record, `used-by`, `used-names`, a
  `sideworker/…` placement); a bot taken out by hand only while its kept VM (placed as a bot) exists, recorded
  dormant. Every other one is archived (`archived/<ws>/legacy-<name>-<time>`, nothing deleted); one any VM under the
  name (any state) or its sideworkers' mounts, or that cannot be moved, is left (`/status` `unresolvedHomes`, doctor), holds its name, and each reload
  tries to archive it again (never to give it to a bot configured since). Placement claims a home only when it is
  its own or none is there; a new bot under a name whose home a retired incarnation owns gets that home archived
  first (`requestFiles` bound to the retired id, `formerHome`). A deletion takes only homes its incarnation or its
  sideworkers' own, and one that finds an unowned home under its name fails (in force, the name held) instead of
  reporting it gone. The deletion's config edit removes every field marked `botReference`; for a bot already taken
  out by hand that is the deletion's first step (`references: pending`, after its checks passed; a crash resumes it). Bound to the incarnation, not the
  name: the admin's home edits (captured as the route resolves its target, rechecked under the home lock), connector
  changes and mail sends (status and replay; the owner's record stays), inbox audiences (each subscriber's
  incarnation as the config is taken; admitted while that one lives).
- **A deleted bot's data.** The owner's removal of a bot (`bot remove`, a workspace's delete) carries the owner's
  choice for its files (`files`: keep or delete; the API refuses a removal without it, the CLI asks on a terminal
  and refuses otherwise) on its intent, which a bot of the config gets even with no VM, and so does a bot taken out
  by hand whose VM is gone, when it left anything (`requestFiles`). Its sideworkers' VMs, which mount its home, are
  asked with it (`parent`). A kept VM's deletion from the list (`removeKeptVm`) and a helper's own end take no files.
  A second files deletion of a name while one is in force is refused; one with files never comes into force (Retry)
  while a bot of its name is in the config. A reload first revokes the snapshot's tokens for good
  (`HostNetworkPlane.revoke`: the registry written, recorded as `revoked`, after a restart too) and takes their names
  out of chat routing; deletes every VM (a no-VM intent removes the instance's disk when no VM is under the name); then
  for each bot with `files`, only once its VM and disk are dealt with (`purging`, with `teardown`), keeping checked again
  before its VM goes, and with no VM left under its name or of its sideworkers (inventory read afresh), holding its home
  lock (`HomeLocks`: the admin's instructions and skills edits take it too, and recheck under it): (3) keeping: an
  archive named (`archive`, recorded before anything is made there) and its memory exported (`memory.md`); (4) its
  home and its sideworkers' private homes moved into `homes/archived/<workspace>/<bot>-<time>/` (`home`,
  `sideworkers/<name>`), or set aside in `homes/.deleting/<intent>[-sw-<name>]`, one rename each (another file system
  refused, at the removal already, on the workspace's archive folder itself), recorded as `homeMoved`; (5) everything
  the name keeps forgotten through one registry (`BotScopes`, built in the daemon: the records' tables in one
  transaction, `BOT_TABLES`, then every live service in order; test/app/bot-scoped.test.ts scans the schema, and the
  end-to-end test the records, for anything missed); a home made again meanwhile set aside too; (6) the intent done.
  `.deleting` is emptied in the background, off the reload queue, descriptor by descriptor (`home-remove.py`: never
  through a link, every folder moved up first, so no path grows with the tree; a `.deleting` that is a link or on another
  device is refused, and so is a mount point inside); only what the records list as set aside (`deletions.aside.v1`,
  written before each rename, marked moved once the move is recorded; only those, or those of a deletion that is over,
  are swept; nothing when the records cannot be read; the host's mount table is read before each removal, and a tree
  with a mount point inside is left); what cannot be is a leftover, swept after every reload, shown by doctor, never
  holding the name. A daemon stopping kills a sweep under way (it resumes at the next start). Every key of the records' key-value store is declared in
  `app/kv-catalog.ts` with its scope and what a deletion does with it; a test scans the source for undeclared ones. Before `homeMoved`, 3 and 4 run again
  whole after a crash; after it only 5, so a memory gone is never exported over the one saved.
- **msb's storage.** msb resolves where it keeps VMs and disks from its environment and config files on every call
  (`infra/microsandbox-paths.ts` ports that resolution). The daemon reads that config once at its start into one
  validated snapshot (`MicrosandboxStorageWatch`): the storage it resolves to and where that really is (links
  resolved), and a frozen copy of the user config with that storage written as those real places
  (`<state>/msb-config.<sha256 prefix>.json`, named by its content, written once by a private temporary file and a
  rename, mode 600; at a daemon's start, pins unused for a week and temporary files older than an hour go, never its
  own; each msb call marks its pin in use). Every msb process is pinned to it (`MSB_HOME`, `MSB_CONFIG_PATH`), so the
  user's live config no longer reaches msb and a change to it stops nothing; before each spawn the pin must be intact
  (there, a plain file of ours, mode 600, its content its name's hash), or no msb runs. The snapshot's storage and
  runtime files are protected from being shared into a bot, with what msb's config says now. What bots reach, for
  that check (`msbIsolation`, before every placement and msb spawn), is every folder mounted into a live VM, read-only
  too (reading msb's files is as much a breach), as msb records it (`sandboxes/<name>/external-mounts.json`), plus the
  shares of VMs being placed; a VM stopped to be relaunched keeps its reservation until its final stop or removal is
  confirmed. A live VM's record that cannot be read leaves that unknown, and then no msb runs. Attach and export add the
  mounts read at their own launch to the daemon's report. A total fence covers what
  pinning cannot hold: the storage an msb process would use now (the managed config now over the pin and the
  environment), resolved through the file system, must be where the snapshot's really is, and the essential folders
  (home, sandboxes, volumes, db) the same folders (one there at the start that is gone or replaced moves; one absent
  then may be made once, then is held to that); cache, logs, snapshots and secrets may be made again. Fenced, or with no snapshot at the start, no msb command of any kind runs (`PetPlane` and
  `MicrosandboxRuntime` refuse before spawning; a reload stops at its first step; monitoring probes nothing), running
  VMs are left alone, and `/status`, `house status` and doctor say why until Household is restarted. `house bot attach`
  and `house export` ask the daemon first: absent only on proof (no socket, or a connection refused), they take a
  snapshot of their own; running and unfenced, they use its pin; fenced, or not answering usably (no result, no pin:
  an older daemon to restart), they refuse. Residual
  risk, accepted: a change to `managed.json` between a check and a spawn is a trusted administrator's (the file is
  root-owned) and reaches that one process; the next check sees it and fences everything.
  *Threat model.* The bot is untrusted, but it cannot change msb's config or `managed.json`: they are host files
  outside every share, and their folders are protected from being shared. The fence and the pinning guard against an
  owner or administrator relocating msb's storage while Household runs: a safety net against operator mistakes, not a
  boundary against a trusted host user. A race between such an operator's edit and a spawn is an accepted residual
  risk. A command borrowing the daemon's pin (attach, export) holds the folders to the daemon's identities, and every
  spawn checks the fence and the pin in the same synchronous step that starts it.
- **Resources.** CPU and memory per bot, checked against the machine and the workspace's budget (`core/resources.ts`).

## Harnesses: the agent adapter contract

`AgentAdapter` (`core/agent.ts`) is everything Household needs from a harness: its image context and home, its
environment for a launch (`env(PetContext)`), models and reasoning efforts, permission modes, its own declared
settings, the providers and keys it accepts, readiness and idle checks, translating its hook or protocol events into
neutral `AgentEvent`s, sending a prompt, interrupting, and reading or answering its dialogs.

What a harness knows of keys is declared, never computed from a value: its key kinds (`KeyKindSpec`: a provider, what
people call the kind, the value's prefix and length, the placeholders its bot holds and where the gateway puts the
value, and a few words of `help` on where such a key comes from) and its uses of credential sources (`SourceUse`: the
source's marker, the placeholders for an account, the wire, what its bots do without a token). Beside its placeholders a
kind or a use may hold fixed literals that say which kind of key the placeholder stands for (Claude's sign-in scopes,
Codex's `HOUSEHOLD_CODEX_AUTH=apiKey`). A key's problem is always core's words (`keyProblemOf`): each source it accepts
with `house key signin <source> <name>`, each kind with its prefix and help.

Threat note (T4, key env): the literal guards (no key-, token- or host-like literal) catch mistakes, not a plugin
written to evade them: any value holding the word `household` counts as a placeholder and skips them. What holds
regardless is that a key's value never reaches harness code (D4), that the gateway swaps a value only on the declared
wire targets, and that no key-env name may say where requests go, placeholder or not (nor any key-env value hold
`://`), so key env can't point a bot elsewhere.

For harness authors: a harness's label and its kinds' names are refused when a word in them reads as a host, so a
product name with a dot ("Node.js", "Claude.ai") is refused there. Name it without the dot in a label or a kind, and
put the dotted name in a kind's `help`, inside a code span (`` `Claude.ai` ``), where hosts are allowed. Core's `matchKey` turns a key into its `KeyUse` from these; no harness code sees a
key's value, and model discovery (`listModels`) is told only the key's provider, kind and account. Other harness
specifics are declared the same way rather than branched on in core: the environment variable prefixes it keeps for
itself (`reservedEnv`, which no workspace secret may take), its own transport envelope around an accepted prompt
(`sameSubmission`), the answers the log treats as expected (`expectedMisses`, exact host and path) and its own limit on
a dialog's wait (`dialogWaitMs`, which Household's wait stays below).

Core has no harness of its own any more: `knownAgents()` (`app/agents.ts`) is empty, kept as the registries' core part.
Step 6 of the plugin contract is finished: Household ships four plugins of it, on by default, two per vendor (D1),
because a sign-in is shared by the harnesses that accept it: the harnesses Claude Code (`claude-code`) and Codex
(`codex`), and the sign-in sources Claude sign-in (`claude-signin`) and ChatGPT sign-in (`codex-chatgpt`).
`knownCredentialSources()` is compiled from their shipped facts (`LEGACY_GRANTS[<id>].signinSource`), never from a
plugin installed now, so the config check, offline commands, deletion and backup know the sign-ins whatever the plugins'
state. Turned off, a harness's bots, sideworkers and scout runs are unavailable (their VMs stopped and kept); a sign-in
source's keys get no token from its step 1 (Claude Code's bots stay placed and are refused 403 in the off words, Codex's
are unavailable). A failed harness keeps its bots as they are (§2.10). The notices (§4.9) follow transitions the daemon
observes between reloads, the first reload of a run noting states silently: `harnessOffWas` (each installed harness's
plugin off or not) tells each configured, enabled bot of a harness whose plugin went off, once, then
(`harnessOffNotice`); `sourceOffWas` and `toldSourceOff` (each source by id, `SourceValues.sourceOff`, which readiness,
status and doctor ask too) tell each bot depending on a source that went off (placed on its key, or held for its
token, its harness's use of the key naming that source) once per turn-off, one placed later included
(`sourceOffNotice`: "Messages wait." only for a `refuse` harness), never "sign in again"; the lapse path's notice
stands down for an off source. Never a helper, a bot turned off or one of a paused workspace. The step's gate is `test/app/plugins-gate-p6.test.ts` (its header maps each §9 row to the test that proves it).
`claude-code-tmux` (interactive Claude Code in tmux, hooks posted to the relay) is the bundled plugin `claude-code` (`src/plugins/claude-code/`, P6.6), the first real harness plugin: the §3.3 layout,
its driver's modules in the plugin's folder (`daemon.ts` gives `describe`, its declaration `CLAUDE_CODE`, and
`activate`, its driver `claudeDriver`, whose waits go through `ctx.timers.sleep`), its guest files in `image/` (no
shared files: nothing of the daemon imports from there; the Dockerfile's first line is the sentinel
`# household-image:claude-code`, which the release-build test finds absent from the compiled `house`). It imports no
value of Household's: the MCP server's name and the dialog limits are copies in `household.ts`, held equal to core's by
`test/app/claude-code-plugin.test.ts`; the sign-in's scopes are a fixed literal of its source use (A.1); its allowance
reading takes core's plain record as `Headers`. Claude sign-ins are the bundled plugin `claude-signin`
(`src/plugins/claude-signin/`, P6.8b), on core's store: see "Plugin sign-ins core stores" below. Tests use the plugin as the
daemon composes it, through `test/plugins/claude-code-kit.ts` (`claudeCodeTmux`, `withClaudeCode()`), or through a
plugin host. A bundled harness plugin's folder is a vendor home for the repo rules, as an adapter's folder was. A bundled
sign-in plugin's folder (one providing a credential source with sign-in VMs, `utility`) is the home of its own vendors
only: those its folder's name, its id, its sign-in VM's harness and its hosts name (`codex-chatgpt`: codex, openai);
naming any other vendor there is a hit like anywhere else (`pluginNames().signins`).

`codex-app-server` (Codex's app server over JSON-RPC, behind a bridge in the guest) is the bundled plugin `codex`
(`src/plugins/codex/`, P6.7), in the same layout: `daemon.ts` gives `describe` (`CODEX`) and `activate` (`codexDriver`),
and its driver reads the bridge's replies, dialogs and forwarded packets with the zod its activation hands it
(`ctx.lib.z`; `dialogs.ts`, `translate.ts` and `packets.ts` are factories over it). Its `image/` holds the guest files
(Dockerfile with the sentinel `# household-image:codex`, `entrypoint.ts`, `control.ts`, `codex/` with its lockfile) and
the two files its manifest shares with the daemon (`image.shared`: `models.ts`, `modes.ts`, IO-free, imported by
`daemon.ts` as `./image/models.ts` and `./image/modes.ts`): the only files of an image folder a release binary holds.
`.oxlintrc.json` lists the two guest entry points by path (out of `no-env-read`, `no-console` and `plugin-ctx-only`).
How a typed key is told to be a bot's placeholder is an installation fact, in the manifest (`placeholders`): `values`,
every fixed placeholder of its key kinds (the describe check holds them to it), and `suffix`, the fixed end of the
placeholders its sign-ins make per account (Codex's ChatGPT one names its account, so no key kind matches it; 8 to 128
printable characters, no space, shaped like no installed key kind and starting with no marker), with `segments`, how many
dot-separated parts they have (Codex's 3, its old predicate exactly). Core refuses a typed key that is one, or matches
that rule (`placeholderMatches`, the one matcher), wherever a typed key comes in (`typedKeyProblem`, from every installed
harness's manifest: its plugin on, off or failed), and an override keeps the bundled one's. The ChatGPT sign-in
source is the bundled plugin `codex-chatgpt` (`src/plugins/codex-chatgpt/`, P6.9) on P6.8a's core, as Claude's is on
`claude-signin`: its shipped facts (`facts.ts`, `LEGACY_GRANTS["codex-chatgpt"].signinSource`: provider `openai`, marker
`codex-chatgpt:`, folder `codex-auth`, one file `auth.json` with `parseChatgptStore`, the one strict parse of a store: no
duplicate keys, no BOM, consistent account claims, a marker-safe account id; `secrets`, the pinned exchange driver, the
pinned device page and code, `chatgpt.com` as an expected miss, Codex alone, backup `files` with the account check, what
P6.4 left in the folder) are read by core whatever the plugin's state. The store is its own metadata (`meta.fields`: its
account, email, plan and last refresh come from its tokens' claims), so core never rewrites it and no renewal writes
metadata. Its device sign-in (`flow.ts`, `DeviceFlow`; core's `SigninAttempts` device mode): Codex's own
`login --device-auth` in one long exec of a sign-in VM of Codex's image (its exec bounded by the VM's own 20 minutes),
its log read back bounded until it shows the pinned page and one code of the measured shape (anything else refuses the
start), both checked again by core (`pinnedLink`, the code pattern) before either is shown, the code marked secret; then
`finish` reads back the store once Codex exits 0, and core checks it (C0) and saves it as any sign-in: a present key is
reset then added (A2), another account under the same key name is refused before the reset (D1: a change from P6.4,
which moved the key to the other account), an absent one is added with the owner's note or the fixed one. Its keeper
(`keeper.ts`) keeps P6.4a's split and cadence on core's store: a keeper per generation only reads each key's store
(`ctx.signins`) and publishes its usable token with its cutoff and revision, asking for a renewal when `refreshDueAt` has
come and never before `reloaded` (the first-look rule); one worker per activation renews one key at a time, its backoff
(30 s doubling to 30 min) outliving keepers, a lapsed token renewed at once; it boots the VM, then takes the key's lease
(refused: the VM closed first, then `whenFree`), reads the store again under it, dispatches the pinned exchange once (the
store by stdin; a guest driver with an inner deadline that reaps Codex's process group and writes a completion marker
once it is gone), recovers the rotated store (bounded read-backs, never a second exchange), writes it into quarantine at
once, and decides it by its own claims (`promote` for the marker's account, `reject` otherwise: no VM, no status
command; a candidate left at a start is decided the same way under a verify lease). The store it sent is bound to the
lease at the spawn (`SigninFacts.exchangeStdin`): a store saved meanwhile from outside is kept and the rotation set aside
(`writeCandidate` answers `changed`). Rotated bytes in hand are tried into quarantine while core's `leaseState` says the
lease may write (`closing` during a disable's or a stop's drain), recovery reads that fail are tried again within the
deadline, and only a positive "not dispatched" skips recovery. A key whose slot a sign-in holds is waited for outside
the worker (one waiter per key and life), so other keys renew meanwhile; each job's failure is counted once, at the
worker's boundary. Every token it reads, reads back or checks is marked for the log's redaction (`ctx.secrets`). Core sweeps P6.4's leftovers at a
start under each key's mutex (`SigninFacts.legacy`, `infra/legacy-sweep.ts`). A parked restore into its store while
Household runs takes the parked lock, then each key's fence and mutex, and checks household.yaml and the removal records
again before it writes (`PluginSignins.restoring`); the keys' lives then end, so the next reload mints them afresh.
Tests use the plugin
through `test/plugins/codex-kit.ts` (`codexAppServer`, `withCodex()`; `withClaudeCode()` has both).

Harnesses are listed by name wherever they are offered (`byHarnessName`: the live registry, `describedHarnesses`,
`harnessImages`), so Claude Code comes before Codex in setup and the admin whichever of them a plugin provides.

A bundled plugin may provide harnesses too (grant `harness`, p6-design.md §2; P6.5a). Its manifest names each harness
(`provides.harnesses`: its providers, the exact hosts its keys go to, its image folder with the files the daemon shares,
its `reservedEnv`, every variable its driver sets (`envNames`) and where it keeps its files in the guest (`files`: user
and project skills, instructions, its session pointer; relative paths that stay inside, no skills path under `work` or
`.household`)); `describe` gives the static half (`DescribedHarness`, `core/plugin.ts`: what the config check and
placement read; a describe that still gives `files` fails), `activate` the driver (`HarnessDriver`). An `--override`'s
`files` and `envNames` must equal the bundled plugin's: it runs on the bundled image, and adding or removing it changes
no bot's launch. Its manifest also declares its account connectors (`accountConnectors`: the setting that turns them on
and the hosts of its `wire` only they reach, Claude Code's `mcp-proxy.anthropic.com`), which an override must keep as
the bundled one has them. The describe check holds describe to it (only that setting flags `needsAccountConnectors`;
those hosts only in a source use's `connectorWire`), and core places by the manifest alone (`placedKeyUse`: a connector
host joins a bot's wire, and so its network and credential rules, only when that setting is on and the bot is no scout;
one found in an ordinary wire is stripped). A kept placement (its harness failed, the bot placed as it last was) has them withdrawn at once
when the bot's settings no longer turn them on (`withdrawnKeyUse`, from the same manifest facts, no driver asked); a
widening waits for a working harness. The grant's words name those hosts apart, with the setting that turns them on.
A bundled plugin whose id an older Household left to local plugins declares the release it shipped in
(`BundledPlugin.since`; p6-design.md, "legacy section, FINAL", `app/plugin-inherited.ts`). It is an ordinary bundled
plugin, its `plugins.<id>` section read as its own, except while a non-override local record of its id is installed or
the records can't be read: then it is not started (`PluginHost.legacyBlocked`, failed with words that name the way out,
`house plugin remove <id>`), every write to its section is refused with the same words, and nothing is written or
cleared (no marker, no breaker reset). The CLI's offline reads and writes, `house doctor` and `house images` decide alike
(`legacyBlocks`, which reads the records read-only and never migrates the database; only a database known to be
missing, or one from before the records, counts as no copy, anything it can't tell as unreadable).
A harness may also declare the variable that tells its guest whether they are on (`accountConnectors.env`): core sets it (`connectorEnv`: "true" only for a bot that turned the
setting on, on a key whose account brings its connectors, never a scout; "false" otherwise), and it is never among
`envNames` nor among its key kinds' or sign-ins' env names, so a driver, a replacement's included, that sets it is
refused. Core decides it before the driver is asked (which gets a copy of the settings) and refuses a launch whose final
value differs. Codex declares its ChatGPT apps that way
(`chatgptApps`, `HOUSEHOLD_CODEX_APPS`) with no hosts of their own: they go to `chatgpt.com`, its sign-in's own wire.

Threat note (account apps on a shared host): the host can't tell a ChatGPT app's call from any other call to
`chatgpt.com`, which carries the sign-in's token, so it can't block app traffic there. Core's flag decides what
Household's Codex does, not what an untrusted guest can do: a bot or a scout on a ChatGPT sign-in that calls the apps'
endpoints itself reaches them as that account, as on main. Household never turns them on for scouts, and the setting
and docs say only that. Closing it needs routes the gateway can tell apart by path (a follow-up in the backlog).

The plugin host checks both (`core/harness-contract.ts`:
every wire target in the manifest; each key-env value a placeholder holding `household`, or a fixed literal under a name
that reads as no key or token, short ASCII and shaped like no key, marker, token, address or host, at least one
placeholder per kind and use, a source use's literal the same for every account; no key-env name that says where
requests go (`…_URL`, `…_HOST`, `…_BASE`, `…_ENDPOINT`), placeholder or not; every key-env name under the harness's own
`reservedEnv` prefixes or `HOUSEHOLD_`; setup prefixes of 3 characters at least overlapping a kind's; its label, kinds'
names and prefixes plain words, and `help` plain words with inline code, no host or mention outside it; setup words
printable with https links only) and
composes them into an `AgentAdapter` (`app/plugin-harnesses.ts`): each call runs as the plugin's code under its
activation, every `Exec` it is given is bound to that activation (fenced once it ends), what it gives back is shaped
before core reads it, and its `env` is checked (`core/harness-env.ts`: no proxy variable, no name core sets, no key
placeholder, nothing that reads as a key, token or base URL, at most 256 variables and 512 KiB, read once into a
snapshot that is what is launched; every name within the manifest's `envNames`: its probe at activation, over every way
a launch differs, fails the activation for a name outside, and a launch's snapshot naming one is refused, the plugin
degraded and the bot kept). The rule on names that read as a credential or an endpoint (`…_API_KEY`, `…_TOKEN`,
`…_SECRET`, `…_BASE_URL`, `…_ENDPOINT` and the like) is a deliberate addition to the design's list (which names only
core's own names): a harness's keys reach its bots only as core's placeholders through the kinds it declares, so it has
no reason to set such a name, and one that did would be the start of going around the gateway's swap. A workspace
secret's variable that a harness sets (`harnessVariables`: its `envNames`, a plugin's from its
manifest, a built-in's found once from its pure `env` by `withEnvNames`), or that an installed harness whose plugin is
off lists, is refused when an edit adds it (`configCheck`), naming the harness; one already there launches with
today's precedence (the harness's value wins) and is said by status and doctor (`harnessVariableClashes`). Exec handles live only while the call they were given to does. `HarnessRegistry` (`app/harness-registry.ts`)
is the live map placement and the config check read: core's adapters and those of the plugins on.

What core knows of a harness comes in three tiers (p6-design.md A.2.1). Its manifest (name, providers, wire, image,
`reservedEnv`, `envNames`, `files`) is read for every installed harness, on, off or failed, with no plugin code run:
names reserved, providers taken, reserved and clashing variables, skill and instruction links, images. Its describe
(the static half) is read by the daemon for the plugins on and, with no daemon, for the bundled plugins the config
wants on. Its driver runs only in the daemon. `HarnessFacts` (`core/agent.ts`) is the static half of `AgentAdapter`,
with no driver and no `env`: one maker, `harnessFacts` (`app/plugin-harnesses.ts`), makes it from describe plus the
manifest, both for the composed adapter (`composeHarness` spreads it) and for daemonless code, so the daemon and the
CLI judge from the same code. Daemonless functions (`agentOf`, `placePets`, `agentCheck`, `configCheck`,
`configWarnings`, `keyKind`, `typedKeyProblem`, `setupCatalogOf`, `expectedMissesOf`, `reservedEnvOf`,
`harnessVariableClashes`) take a `HarnessMap<A extends HarnessFacts>`; launch code keeps `AgentAdapter`, so a daemonless
caller that tried `env` or `send` would not compile. `describedHarnesses` (`app/bundled-kinds.ts`) is that map with no
daemon: core's built-ins, and each bundled plugin on, checked as the daemon checks it (one failing reads as failed,
with the words), its markers resolved by source id; `installed()` lists every bundled harness from its manifest. It
can't see the daemon's breaker. Offline means bundled plugins only: a local plugin may provide a harness only in place
of a bundled one (`--override`), and its manifest is bounded by that one's (its providers, wire and `reservedEnv` a
subset, its `envNames` and `files` equal), so the bundled manifest already says as much as reading the local one would,
or more; its describe is code, run only in the daemon after its checks. The CLI reads the
config's `plugins` sections once per process (`withPlugins` in `cli/main.ts`): it attaches the channel registry and
fills a `HarnessHolder`; every config edit awaits that read first (`ConfigStore`'s `prepare`), and reading the holder
before it is filled throws.

Core's and every bundled harness's layout (`harnessLayouts` in `app/agents.ts`: core's adapters and each bundled
plugin's manifest `files`, on or off, each once, sorted by name) is what a launch links skills for
(`HOUSEHOLD_SKILLS_LINKS`) and what a bot's retired instruction links are; a local plugin harness's own folders are
added for its own bots alone (`withOwnLayout`). The daemon hands it to `PetPlane` (`useLayouts`). A harness's skills
folders may overlap no other installed harness's paths or folder (the plugin host refuses it at add and every load):
guest skills setup moves aside what is at a skills path. A workspace secret may take no variable under an installed
harness's `reservedEnv` prefix, on or off (`reservedVariableClashes` in `configCheck`; one already there is warned),
and `/api/me` gives the admin the same prefixes. Sorted, the built-ins' string
is the one registry order gave, and turning a harness's plugin off or on changes no other bot's launch. `house images`
and `house doctor` list every harness's image (`harnessImages` in `app/harness-images.ts`): core's adapters' and every
bundled manifest's harness, on or off, by name (`household-agent-<harness>`, what the image lock pins). Where a bundled
harness's image comes from is `harnessImageOf`: in a release (compiled) lock first, whatever folder a plugin names (a
release's bundled plugins have none: `bundledFolder` gives `folder()` only in a checkout), so the composed adapter's
`imageContext` and a sign-in VM's `UtilityImage.context` are absent and `imageSources` pins the image by its name from
the embedded lock; in a checkout its folder's `image.context`, contained by realpath. `prepareImage` with no context
pulls a pin and never builds. The release build (`scripts/build-release.ts`) checks the lock against every harness's
image (`harnessImages`, core's and bundled), and `images.yml` builds each from its own folder (its matrix `context`:
`src/plugins/claude-code/image` for Claude Code), as a checkout builds it. A harness whose
plugin is off reads as `needs: "plugin"` and its fields are not judged meanwhile (`offHarness`); its names, providers
and reserved prefixes keep counting while it is installed. Harness names are reserved: core's, those a legacy grant
keeps for a bundled id (`claude-code-tmux` for `claude-code`), the config's and live agents' (`keptHarnessNames`), and
other plugins'. The `plugin-image` repo rule keeps daemon code out of a harness's image folder and every `FROM` of its
Dockerfiles pinned by digest (directly, or through a global `ARG` with a digest-pinned default that `images.yml` never
overrides with a build argument). The contract suite is
`test/plugins/harness-contract.ts`; the fixture harness plugin is `test/plugins/fixture-harness.ts`.

Decisions that hold for every adapter:

- The harness runs as its own interactive product, not through an SDK or one-shot mode, so subscription use stays
  first-party.
- Inside its VM a bot may run with broad permissions; the boundary is the VM and the network, not the harness's
  permission prompts. Permission prompts the harness does raise reach the owner as cards.
- Household's own tools are trusted inside the harness; their owner checks (network requests and the like) are done
  by Household.
- Adapter-specific choices live only in what the adapter declares (instruction file name, skills directory, settings).
  Household writes, mounts and routes the same way for every harness.
- Harness options are a declared list (`AgentAdapter.settings`), never a free-form environment: a free-form one would
  let a key or base-URL variable bypass the gateway.

## Network, keys and secrets

```text
bot VM ── only two host ports ──► proxy (CONNECT) ── policy ──► internet
                                  └─ MITM for hosts that need a credential: placeholder → real value
        └────────────────────────► relay ──► agent API (events, MCP tools)
```

- The VM has no network of its own (`--no-net` plus two rules: the proxy and relay ports). Without the daemon a bot
  has no network.
- Identity is a random token per bot (`infra/pet-token-registry.ts`), not an IP; the gateway publishes only hashes.
- A VM's environment names, in `HOUSEHOLD_COMMAND_ENV` (`pet-plane.ts` `COMMAND_ENV`, outside the launch hash as the
  secrets' variables are), the variables its agent's own commands must get as they are: its secrets' placeholders and
  `AGENT_TOOL_ENV`. A harness that passes its commands a fixed list adds exactly those: the Codex bridge puts them in
  Codex's own `shell_environment_policy.set` (applied after Codex's default filtering of KEY, SECRET and TOKEN names,
  whatever that default), never into its child's environment, never a name of Household's or Codex's own. Names and
  placeholders only: the gateway's swap stays the only way to a value.

Three checks, each in its own place:

1. **Destination (proxy, `infra/proxy-server.ts`).** A CONNECT without a known bot token gets 407; with one, the
   bot's policy decides. A workspace's policy is its allowlist and permanent grants, its bots' provider hosts and the
   bots' temporary grants. A secret's hosts are only substitution targets, never a grant. `Reach`
   (`core/network-policy.ts`) says where an allowed name may resolve: an owner's exact allowlist entry may reach a
   private address; wildcards and permanent grants reach public addresses only; a regular bot's or sideworker's
   temporary grant is pinned to the addresses shown on the owner's card (a scout's to the public addresses its approved
   name resolves to, see below). A denied bot gets one short line; the reason goes to the log. Besides CONNECT, an
   absolute-form `http://` request to port 80 (scouts v2 amendment 8; scouts get `HTTP_PROXY`) is judged by the same
   `decide()` as `host:80` and screened the same way (`Connection.place`, shared with tunnels), then sent on in origin
   form (`forward`): never to the interceptor, so no secret is ever filled in over plain HTTP (a placeholder stays a
   placeholder); `Proxy-Authorization`, `x-household-token`, the hop-by-hop headers and whatever `Connection` names are
   stripped, `Host` is the target's, `Connection: close` (one request per connection); a body needs a Content-Length
   within `PLAIN_MAX_BODY` (8 MiB; any Transfer-Encoding, more than one Content-Length, a header line with a bare CR
   or LF or folded, userinfo in the URL, and bytes past the body that came with it are refused); once the body is
   whole, or the caller's side ends first (an upload cut short), or the origin's answer ends first (a final answer before
   the body: a 417 to `Expect: 100-continue`), the upstream's write side ends and the rest of the caller's input is read
   and dropped; the answer is passed back as it comes, and once the origin's side has ended the caller's side is ended
   too and both legs are destroyed after `lingerMs` (a half-open leg never holds them). Its log line is `host:80` with `plain: true`, never the path nor userinfo. CONNECT to port 80 is still
   a tunnel.
2. **Caller (relay, `infra/relay-server.ts`).** The relay identifies the bot by its token, drops every
   `x-household-*` header the bot sent, sets the house, bot and agent-API secret itself, and limits open requests and
   body size per bot.
3. **Authorization (tools).** Each tool acts as the identity the relay set and nothing else (see "Bot tools").

- A bot asks for a host with `network_request`; the owner answers on a card (`app/network-requests.ts`). For a regular
  bot or sideworker, Household resolves the name first: one that resolves to this machine or a reserved address is
  refused without a card, otherwise the card shows the resolved addresses. Three kinds of grant come out of it:
  - **public names**: 15 minutes or forever. "Forever" is written to the workspace's `network.granted`, which reaches
    public addresses only, whatever the name resolves to later;
  - **local network, temporary**: a name or address on the local network, for 15 minutes, pinned to the addresses the
    card showed. A name on the local network gets no "forever" button;
  - **local network, permanent**: only for an IP literal. "Forever" writes it as an exact entry in `network.allow`
    (`config.allowHost` in `app/daemon.ts`), which may reach that private address.

  A scout's request works differently: its card offers temporary access only, a scout may not ask for an address or
  name on the local network, and the owner approves the name before it is resolved. Household resolves it after the
  approval and pins the grant to its public addresses; if it leads anywhere non-public, the grant is refused.
- **Owner destinations** (an address the owner typed for an inbox or a Mail connection, reached from the host) go
  through the destination screen (`core/owner-destinations.ts`, `app/owner-destinations.ts`; inboxes use it through
  `app/inbox-destinations.ts`, Mail from P5.9). Their class is fixed when the owner saves or tests one: an IP literal is `exact`,
  `localhost` or a plain literal of this machine is `loopback` (never Household's reserved ports, plugins' held ports
  or the MITM's and previews'), a name that resolved public stays `public`, one that resolved private (RFC 1918,
  unique local, CGNAT) is `local`, pinned to the addresses shown; a mix, this machine by name, or any reserved address
  is refused. Always refused, whatever the class: unspecified, multicast, broadcast, link-local, the metadata
  addresses, this machine's VM and container subnets, local-use NAT64 and Teredo. An IPv6 address carrying an IPv4 one
  (mapped, also in hex; translated; compatible; NAT64; 6to4) is judged as that IPv4 one (`unwrapV4`,
  `core/private-address.ts`), and this machine is never reached through such a form. A host that ends in a number is
  accepted only as four plain dotted numbers. The record is the KV key `destinations.v1.<resource>`; one whose host or
  port no longer matches the config is void. Adoption classifies a destination without a standing record as if saved
  then: a refused one is kept `unavailable` until the owner saves it again, a name that does not resolve stays
  unclassified (never reached), and a `local` one is listed by doctor. `screenOwned` (`OwnerDestinations.screen`)
  resolves a name once per request and screens every address again.
- Host folders reach a bot only as owner-approved volumes: a bot's request for one is decided on an owner card and
  applied through the config (`VolumeRequests` in `app/daemon.ts`).
- **Model keys** stay on the host. The adapter declares where its key goes (`KeyUse.wire`); the VM gets a placeholder
  and the MITM substitutes the real credential. Subscription sign-ins (Claude, ChatGPT) are credential sources
  (`core/credential-source.ts`): a harness with one declares it in its adapter folder and `app/agents.ts` registers it
  (`knownCredentialSources`, every source whatever harnesses run: a source keeps tokens only for keys placed bots run
  on). A harness's use of a source names it by id, and core resolves its marker from the sources' table. Their tokens
  are kept by source (`SourceValues`, below: each source's keeper is a key source, `keeperSource`), but a use is still
  accepted only from the harness named by `source.harness`, until a key-target source declares the hosts its tokens may
  go to (P6.8): another harness's wire would otherwise take them wherever it names. A typed key that is a marker is refused from the sources' table (`typedKeyProblem`), and the Keys page
  (`keyViews`) and setup's catalog find a sign-in's source by its marker, so they work with its harness off. A source's
  sign-in VM boots the image its `utility` names (`image`, `home`, `env`, checked by `utilityProblem`): the bundled
  plugin's folder for that harness from its manifest (`bundledHarnessImage`, contained by realpath; the plugin host's
  image folder is the same), else core's built-in adapter's, never the live registry, so a sign-in or renewal works
  whatever the harness plugin's state. `PetPlane.runUtility` takes that `UtilityImage` and the source's `env`; core's
  `HOME`, proxy variables and `HOUSEHOLD_UTILITY` come after it (and `utilityProblem` refuses a source env naming
  them). Every sign-in VM, a built-in source's (`launchSigninVm`) or a bundled plugin's (`ctx.agents.utility`), boots
  through `UtilityVms` (`app/utility-vms.ts`): a subject of its own (`utilitySubject`: `household-auth`, `u-<random>`,
  role `utility`, the declared hosts exactly with `reach: "public"`, so a name resolving to a local address is refused,
  `intercept: []`), no home, mount, relay token, MCP tools or guest services; at most two per source, a third queued
  (in line before its `queued` listener is told), a place let go only once the runtime confirms the VM gone (a removal
  it can't confirm is retried on its own timer, doubling from 1 s to 60 s, never through the queue); a stop
  (`UtilityVms.stop`, first in the daemon's stop) refuses new VMs, cancels those waiting and closes every VM but a
  renewal's, whose exchange the stop waits for; after that wait `UtilityVms.drain` closes what is left and waits for
  every boot that may have a VM (from `still`'s yes, never an image download) and every first removal under way, so
  the runtime's last cancel cuts none (a boot that failed or is no longer wanted is refused only after its first
  removal). All of it runs under **one deadline**, the stop's lease deadline (signal + `STOP_LEASE_WAIT_MS`, 100 s;
  the bound ladder below): the renewal and lease wait, `stop`'s closes, both drains, a close or
  a refused boot waiting for its removal (a sign-in request unwinds then) each take what is left, never time of their
  own; what still runs at the deadline is said in one line and left to the next start's sweep (`removeUtilities`,
  this instance's label only); a lifetime from its boot (20 min for a sign-in, 5 for a renewal),
  past which its exec resolves `ok: false`; refused at once while the queue job its caller belongs to runs
  (`QueueJobs`, an AsyncLocalStorage record that `enqueue` sets and timers carry: its network would wait behind that
  job); whoever asked is asked again after the network, the image and the boot (`alive`: a plugin's generation), and a
  VM it no longer wants is closed, never handed out; `close()` drops its subject (scheduling the reload, never
  awaiting it), removes the VM, and tells its asker (`UtilityAsk.closed`: the plugin host's generation forgets it). A plugin's source may declare its sign-in VMs (`provides.credentialSources[].utility`: the harness whose
  locked image it boots, home, hosts, env) only in a bundled manifest; that makes it a key source (described `target:
  "key"`, no connect flows), which is no secrets' provider. The bundled plugin the registry gives a source's shipped facts
  (`LegacyGrant.signinSource`: ChatGPT's `codex-chatgpt` since P6.9) is told its keys to keep, each `KeyRef` with the
  key's life; its files are core's (`ctx.signins`: core stores, quarantines and deletes them whatever the plugin's state);
  any other plugin describing such a source keeps nothing. A source mints and refreshes its accounts' tokens on the host (or in a throwaway sign-in
  VM that reaches only its sign-in hosts) and declares what of its data a backup carries. App code finds sources in
  the registry by what they declare, never by name. A sign-in key that no source keeps never gets a token, so its hosts
  stay closed. New sign-ins are made only in the daemon (`app/source-signins.ts`), found by source id, behind
  `/api/sources/:id/signin…`; the web, `house key signin` and `house onboard` call those routes, so the CLI never
  starts a source (a refresh rotates the refresh token: two processes would lose one). With no daemon, a sign-in from
  the CLI starts one in the background first (`ensureDaemon`, as onboarding does); `house key rm` holds the instance
  lock and deletes a removed key's folder from the sources' declared `folder`, starting none (`cli/signin.ts`).
  What the owner sees of harnesses and sign-ins is drawn from declarations too, never from vendor code in core, the
  web or the CLI: a harness's `label` and `description`, the providers and pasted keys setup offers (`setup`), a
  source's sign-in for setup (`setup`), its flow kind (`connect`) and what signing in means (`about`). Core composes
  setup's catalog (`setupCatalog` in `core/onboarding.ts`, served in `/api/me` and given to `house onboard`); the web
  has one sign-in dialog per flow kind (`web/components/signin.tsx`), and `house onboard` says what to run for a pasted
  key, running nothing. A sign-in's last days are told in its bots' chats in core's words
  (`app/signin-reminders.ts`), for a source that declares `remindDays`.
  For subscription keys the gateway reads the provider's allowance headers (`AgentAdapter.allowance`,
  `app/key-allowances.ts`) and refuses requests past the allowance unless the owner allows overage.
- **Owner secrets** (`core/secrets.ts`) name exact hosts, an environment variable and a header. The bot sees
  `household-secret-<name>`; the MITM substitutes the value only on those hosts and only where that placeholder sits
  in that header. A secret grants whatever its token can do on its hosts; narrowing it is the issuer's job.
- A bot's or sideworker's VM never gets secret values. The deliberate exceptions are scouts', whose VM is disposable:
  data the calling bot passes at the start (`values`, shown on the Run card by name and size) and a secret the calling
  bot or the owner hands a running scout after the owner approves it on a card land in its VM, in memory
  (`app/scouts.ts`, `infra/scout-storage.ts` `scoutValueCommand`). A workspace secret never does: a scout gets only its
  placeholder (below). Earlier releases' capability keys with `via: "vm"` are inert since v0.29. Keep these exceptions
  as they are: neither remove them as a "leak" nor extend them to bots.
- **Hidden from bots** (`hiddenFromBots`, `core/secrets.ts`) is any legacy restriction field on a secret
  (`onlyForCapabilities`, an empty list included, or an older `onlyForScouts`): such a secret is never placed for a bot
  or sideworker. The admin's switch (and a new secret's `hidden`, written in the same edit) writes
  `onlyForCapabilities`, which v0.28 reads the same way: `[]`, or the old scouts' capabilities whose keys name it
  (`hiddenList` in `infra/config-store.ts`), since v0.28 pauses a workspace whose capability key names a secret gone
  or not restricted to it. A list already there is never replaced; showing or deleting a secret a capability key names
  needs `confirmed` (`OldScoutsConfirm`; `confirm: "old-scouts"` in the API, `--yes` in the CLI), and so does a new variable on a secret an old scout is tied to (`oldScoutTies`: its keys' capabilities and its own list). The tests run a frozen
  copy of v0.28's checks (`test/fixtures/v028/workspace-problems.ts`) on what each edit writes. **Scouts may use**
  is the owner's record in the database (`app/scout-secret-access.ts`, KV `scouts.secret-access.v1.<workspace>`), each
  entry bound to the secret's `secretBinding` (its hosts, header, variable and source): a new value keeps it, any other
  change voids it (`ScoutSecretAccess.follow`: on every reload and secrets apply, against the config as it is then under its lock (`withCurrent`, never the reload's earlier snapshot), and on every config write, paused workspaces included, and on a CLI edit made with Household stopped, through `withStoppedState`; a workspace gone takes its record). Its record
  holds at most `SCOUT_ACCESS_MAX` entries: one more opt-in is refused in words, never made room for (a new secret's `scouts` is checked with `assertCanAllow` before the secret is saved); an unreadable
  record allows nothing and refuses every edit, left as it is. Every placement of a scout asks it: a fresh one
  (`Scouts.placeable`), a kept one (`keptSecrets` with `scoutMay`) and a hot refresh alike; a secret dropped from a
  running run is withdrawn for the rest of it (`Scouts.drop`; as the switch goes off or voids, `ScoutSecretAccess.onWithdraw` → `Scouts.withdraw`, before any refresh), its frozen decision never edited: a start under way
  compares with the decision as approved, and any withdrawal ends that start.
- **Legacy text kept.** The YAML library writes a whole document in its own layout; `keepLegacyText`
  (`infra/legacy-scout-config.ts`) puts back the text of each legacy section (`capabilities`, `scouts`,
  `defaultScout`) an edit left alone, entry by entry where an edit changed something in it, each splice kept only when
  the document still reads the same with the same comments. A routine list's alias (`*name`) is resolved when a deleted
  bot is taken off it (`removeItems`); a list shared through anchors (aliased, anchored, or holding an anchored entry)
  is refused, and every workspace's legacy sections as parsed (taken before any edit of the deletion, compared after all of them) must be unchanged but for that bot's routine entries.

## Talking to bots: channels, chat and delivery

`Channel` (`core/channel.ts`) is one configured chat of a workspace, in Household's terms: places (a bot's thread,
the inbox), posting and editing, notices, buttons (`Choices`) and their resolution, the live status message,
reactions, downloads, sender checks. References (`MessageRef`, `PostRef`) are opaque strings only the adapter reads.
A reference is its channel's own: nothing stops two messengers (a plugin's, say) minting the same string, so core
never looks one up alone. Whatever maps a reference back to something that acts (owner and dialog cards, their ends
and edits, the live message's stop button, a bot's reply buttons, the post a reaction, reply or edit names, an
approval's stored cards, `Delivery`'s repeats and edits) is keyed by the workspace, the channel that made it and the
reference (`postKey` in `app/chat.ts`, `ChannelRecords` and `chat_refs` in `infra/sqlite-store.ts`, `isCard` in
`core/approval-records.ts`). A press through another channel on the same reference moves nothing, says nothing to its
presser and is logged once; a stored card with no channel key goes by the channel its place names. A reference with a
control character is no channel's (`refShaped`, `core/channel.ts`): refused coming in and going out, since the store
keeps a colliding reference behind one.
An approval card's post carries a token (`Choices.tag`, optional under `messenger@1`): a messenger that can puts it in
its buttons' press data and gives it back with a press. Each post gets a fresh one, kept in its record's `data.cardTags`
(never in `cards`, whose entries older releases parse strictly) before the post goes out. When a post's answer is lost
(no answer in time, an unreadable one) Household never learns its reference; an owner's press naming the newest tag of a
waiting record, through the channel it was made for, on a post no confirmed tag already names, makes that post the card
(`ApprovalService.pressTagged`, `Chat.adoptCard`): in this run through the loop asking for it (`approval-cards.ts`,
`adopt`), after a restart through its provider (`adoptCard` in `connector-writes.ts`). The press then goes through the
card as any press, so the owner check, the decision rules and the single claim still hold. Details that matter:
- After a restart such a request shows "not delivered yet" and is never resent: nothing of the new run knows the
  messenger's wait, whether the place still takes a post, or whether a decision is being checked. Only a press adopts it.
- In one run, a resend and a press on the same request don't race: while a press is taking the post (`adopting`) a
  resend is refused; once a resend is asked for (`superseding`, until its fresh post starts) the old post's tag no
  longer counts.
- A split card's number is above every number of a request still waiting (`ApprovalService.highestCardNumber`, the
  chat's `cardNumbers`), so a card from before a restart never shares one with a new one.
- The tag entry keeps the split card's number («Card 3») so an adopted card keeps it; the pressed piece stands in for an
  unknown first piece as what its result replies to.
- A post being made that a press takes over says so first (`OwnerCard.takenAs`), so its answer landing later is never
  recorded, followed or called replaced.
- A press that can't be taken while the request still waits (starting, deferred, being decided, stopping, a failed
  lookup or reread, a place gone) is answered in words and leaves the buttons; one whose request ended or was claimed meanwhile
  gets the ended words and loses them. Only an unknown, older or foreign tag is "No longer relevant".
- `taggedChoices` makes the tag non-enumerable, so a messenger walking the rows with `Object.values` sees rows only.
- Slack keeps a card's text only once its post is answered; a button event brings the text back for one whose answer
  was lost, so its buttons can be taken away.
- Exports drop `data.cardTags` from every record (`scrubExportedApprovals`); the live database keeps them so a late
  press is still answered.
- The tag is not secret from someone who can read the chat: a bot reading a Slack channel through the Slack connector
  sees it in a button's value. It can't use it: only the owner's press through the messenger counts, and a bot posts no
  buttons of Household's.
A kind of channel is described by a `ChannelKindSpec` and its messenger by a `PlatformSpec` (`core/channels.ts`); the
web form and the config check are drawn from these descriptions. A channel in household.yaml is an envelope: the
config's schema reads its `kind` (any name) and what every channel has (`name`, `note`, `pets`, `default`) and passes
the rest through; its kind's `ChannelKindSpec.schema` reads that rest (`parseHousehold`, with the registry's kinds that
`ConfigStore` is given). A channel of a kind the build does not have is kept, `unavailable` (closed, its places kept,
read-only in the admin); one whose fields its kind refuses pauses its workspace.

Kinds and platforms are names, not closed lists in core: what core asks of a kind is the spec's to say (`callerOwner`,
`maxBots`, `builtin`), and the platforms are its kinds'. Kept in a read config, a channel's fields beyond those core
names are its `fields`. The messenger seam (`core/messenger.ts`, frozen as `messenger@1` with its six evolution rules
written there: additive optional members only, nothing retyped or removed within the major, tolerant input both ways,
`messenger@2` for a break, and the contract suite travelling with it; `Channel.tools()` alone stays unstable, taken only
from a plugin made for one minor version; `host` is never a plugin channel's) is a
`MessengerDescription` (its platforms, and its kinds with their schemas and field checks: a plugin's `describe`) and a
`MessengerContribution` (`reconcile`: every reload, it opens all the channels of its kinds the config wants, each the
same instance while its connection is). The HTTP endpoints' messenger is the bundled plugin `src/plugins/http-channel/`
(its `describe` gives the kind, platform and token check, and the `httpChannels` switch it keeps, legacy-granted and a
bot's only as Household's own; its `activate` the messenger, listening through `ctx.net.listen`). Telegram's is the
bundled plugin `src/plugins/telegram/` (P4.2): its `describe` gives the platform and four kinds (their schemas made with
`lib.z` and `lib.fields`, a token's shape as the described check, the private chats' owner warning as
`DescribedKind.doctor`); its `activate` the messenger (one poller per bot, one workspace and one token per bot, one mode
per chat: the later channel refused in its `reconcile`), its setup (`watch`, `checkChat`, `botName`, `watchChats`) and
the token checks that ask Telegram (`Contributions.messenger.checks`, in place of the described ones while it is on).
Its bots reach the Bot API only through `ctx.net.fetch` (`api.telegram.org`: the long poll and file downloads), keep
their offsets, threads, topics and widgets in Household's key-value records as before (`telegram.*`, a legacy prefix
grant: adopted in place), and hold each bot's one lock through `ctx.messenger`. A request or wait parked once the plugin
is off never holds up a poller that is stopping (each races its own abort). `HOUSEHOLD_TELEGRAM_API` stands for its
outbound override for one release (`LegacyGrant.originEnv`), and the setup paths it had for its setup's
(`LegacyGrant.ownRoutes`, aliased in `messengerSetupRoutes`). Slack's messenger is the bundled plugin `src/plugins/slack/`
(P4.3b): its `describe` gives the platform and the `slack-private` kind (its tokens' shapes as the described checks), its
`activate` the messenger (one socket per bot, one workspace and one app token pair per app), its setup (`resolveChat`:
a member's DM with the app, from their member ID; `botName`) and the bot token's check that asks Slack. Its client (the
Web API, files and Socket Mode, with ping/pong liveness) reaches Slack only through `ctx.net` (`netTransport` in
`transport.ts`), to exactly `slack.com`, `files.slack.com`, `wss-primary.slack.com` and `wss-backup.slack.com`, its timers
are the activation's, and its threads, cards, reactions and events seen stay in Household's key-value records as before
(`slack.*`, a legacy prefix grant). It holds no bot lock (Slack's sockets share an app's events; no inbox reads a Slack
bot). The Slack connector is not part of it: it is a plugin of its own (`src/plugins/slack-connector/`, D12), keeping its
users' tokens in its own record (`house.connectors.slack.v1`). The web chat's messenger is core's, in `app/channels.ts`.
Messengers' kinds and platforms are offered in the registry's order: the bundled plugins' first (in their registry's
order, Telegram's first), then core's. A plugin's messenger is told less than core's: each
channel's own config (a copy) and name, and of its workspace only its name, switches, bots (each with whether people see
it as the channel's own, `listedInChannel`) and owners on the plugin's platforms (`PluginWantedChannel`, made by the host), never the workspace's secrets or other channels' tokens. A kind says what core asks of it (`feature`: the switch its
channels need; `beta`; a field's `generated`), so core and the admin never name the plugin's kind. With the plugin off
its channels read as of a kind no one knows, said to need it (`ChannelRegistry.needs`, `unavailableWords`). What reads
household.yaml with no daemon to ask (the CLI's own reads, `house doctor`) describes the bundled plugins the config
wants on itself (`app/bundled-kinds.ts`); a local plugin's code runs only in the daemon.
Owner trust asks only the channels on the platform of the one a message came through (`ChatChannels.trust`).
Core's are registered in `KINDS` and `PLATFORM_SPECS` (`app/kinds.ts`), opened per config by the messengers `openChannels` holds (`app/channels.ts`),
field checks in `app/channel-fields.ts` (none of core's own kinds has one now), config shape in `infra/config-schema.ts`. A member's chat with a
new channel's bot (a Slack DM from a member ID) is the kind's plugin's setup's (`resolveChat`, reached by `memberChats`
in `app/messenger-setup-routes.ts`).
A plugin's field checks of a secret its service issues (`issued`: a bot's token) are shown in the admin as its check
says (the bot's name), redacted of the value; any other secret field of a plugin shows nothing (`fieldsShown`).
A kind with `pickChat` lets a new channel's chat be picked from the chats its bot sees (`/api/houses/:h/chat-watches`,
`app/chat-watches.ts`, shared by the web form and `house channel chats`): a bot an open channel of the workspace runs is
listed from that channel (`Channel.seenChats`), never polled a second time; any other bot by its kind's `WatchChats`
(core's `chatWatchers` in `app/channel-fields.ts`, a plugin's setup's `watchChats` through `PluginHost.chatWatchers`,
read under the lock core holds for it) for a bounded time.
**One reader per bot** (`app/bot-reservations.ts`): Telegram gives a bot's updates to one reader at a time, so the
daemon holds one lock per bot (`channelBotKey` in `app/kinds.ts`, from `PlatformSpec.botOf` of the live registry's
platforms: a plugin's, wrapped, while it is on; an inbox's by `ChannelRegistry.inboxBot`, from the messenger plugin's
description of its inbox kinds that read a bot (`MessengerDescription.inboxBots`), keyed as its channels key theirs; with
Telegram's plugin off, the registry still keys a closed Telegram channel's or inbox's bot as the plugin would, P4.2
review m1), held by the reader that actually reads it. `WrittenBots`,
the one-bot-one-workspace rule (`botKeyProblems` in the config check, `checkFields`) and the chat watches tell bots
apart by that live registry too. A reader for good, a channel's poller (`TelegramBot`, through `ctx.messenger.holdBot`) or an
inbox (`HouseInboxes`' lease: the kind's provider's `lease`, Telegram's through `ctx.messenger.holdBot`), takes it once as it starts and holds it for its whole run, between its reads too; it
waits for it in the background as long as it takes, says after 5 s who it waits for (the channel's or inbox's problem;
not running meanwhile), and reads the moment it has it. A reader for a while (the setup's wait, a chat list) never
waits on one for good: it is refused while one holds or wants the bot, and is stopped for one, its lookups cut short.
Nor does it ever get the lock of a bot the config as written gives a channel or an inbox: the lock asks `WrittenBots`
as it grants it, and every config write (`followWrittenConfig`, on `ConfigStore.onWrite`) and every reload (a hand
edit) updates that view and stops such a reader at once.
Every reader lets the lock go itself, once its last read has settled; stopping it lets nothing go. So at most one read
of a bot is ever under way, whatever reloads, failures and slow reads come in whatever order, and no reload waits on a
lock. A reader that takes a bot over says the subscription it wants (`allowed_updates`): Telegram keeps the last one a
reader gave. `house onboard` watches a new bot through the daemon's own setup wait when a daemon runs.
A messenger plugin takes the same lock through `ctx.messenger` (grant `messenger`): `holdBot` (a reader for good) and
`takeBot` (a reader for a while); core keys it `<platform>:<bot>` with the plugin's registered platform (its only one,
or the platform of one of its own kinds it names), never one it says otherwise (H1), and lets every lock it holds go at
its drain's end. `holdBot` takes only a bot one of the channels its messenger was asked to open runs on (`botOf` of the
channel's credential, `toldBots`); while it is being asked again, the bots of the call before count too, so a channel of
either that starts meanwhile is never refused. A setup's `watch` takes its bot itself (`takeBot`); core takes it for its
own kinds (`Onboarding`'s `reserve`) and for a chat list. Its setup (`Contributions.messenger.setup`: `watch`, `checkChat`, `botName`, `resolveChat`) is served
by core at `/api/plugins/<id>/setup/*` (`app/messenger-setup-routes.ts`, a path no plugin route may take): each
credential checked first by its kind's field check, what the plugin gives checked and made plain text (`WrappedSetup`
in `app/plugin-host.ts`), the wait for a new bot's first message core's `Onboarding` over the plugin's `watch`, which
reads the bot under its own lock. `house doctor` runs each bundled plugin's static check of its own channels
(`DescribedKind.doctor`, `pluginDoctorFindings` in `app/bundled-kinds.ts`), wrapped: told no secret, one plain line,
redacted, the channel named by core. A post refused for now (`RateLimited`, read by its brand) reaches the bot in core's
words (`Chat.publish`). The contract suite (`test/plugins/messenger-contract.ts`) checks O1–O8 and the tolerances on a
channel over a fake platform; `test/channel-adapters/messenger-contract.test.ts` runs it on Telegram (through its
plugin's host), Slack (likewise), the HTTP endpoint and a fixture plugin (`test/plugins/fixture-messenger.ts`), each known gap
marked with the slice that closes it.
Today: Telegram (several kinds, a bundled plugin's), Slack (a bundled plugin's), the built-in web chat, and the HTTP endpoint (a bundled plugin's).
Mailboxes (`imap`, `pop3`) are plugin Mail's since P5.9a (`src/plugins/mail/`, reserved for it by
`LEGACY_GRANTS.mail.inboxSources`, its `process` grant the registry's): its program `inbox` (`inbox-mail.py`, moved from
`src/infra/`) reads one batch per poll through `ctx.process`, naming `{ resource: "inbox" }`, and connects only to the
address in `household.connect` (its `_create_socket` overrides), checking TLS by the server's name; its items, cursors
and words are byte for byte core's reader's (`test/plugins/mail-inbox.test.ts`). The Mail connector (Email connections)
stays a core-side kind until the connector contract has an owner-consented settings and destination model and a
pinned multi-step execute.
The Telegram inbox source is the Telegram plugin's since P5.7 (`src/plugins/telegram/inbox.ts`, kind `telegram-bot`,
reserved for it by `LEGACY_GRANTS.telegram.inboxSources`): its reader, moved byte for byte (held to v0.25's by
`test/plugins/telegram-inbox.test.ts` and `test/fixtures/inbox-pollers-p56/`), reads through `ctx.net.fetch`, and its
`lease` takes the bot's lock through `ctx.messenger.holdBot`. Core's lease wrapper marks the call (`CallRecord.inboxLease`:
the inbox's own bot as core keys it, core's words "workspace W's inbox N"); from it `holdBot` holds that bot alone, as a
reader of kind `inbox`, never another (outside a lease the `toldBots` rule stands). A lease waits without holding up a
disable (`drains: false`); its lock goes at the drain's end, and the host tells core when providers come and go
(`inboxSourcesChanged(kinds)`), so inboxes let go or ask again at once. In a reload, checks of those kinds are refused
until its early pass applies the new inboxes (`HouseInboxes.gateKinds`/`openKinds`, the P5.6 admission gate on the
provider's side; a reload failing first keeps them refused); a check admitted with an activation of its provider that has
gone stops as an administrative stop (`providersChanged`: aborted, no failure counted, cursor kept). The reader awaits
each request to its end, a cancelled one too, so the lock never passes on while a request may still reach Telegram;
`ctx.timers` callbacks of a lease carry its `inboxLease` for as long as its call runs. A source of a kind that names a
bot the registry can't tell (an id over 20 digits) is unavailable with words, and a provider taking no lock for such a
source is refused: never read without its lock. The reader marks every token it uses (`ctx.secrets`, by its bot). With the disable protocol of P6.3b, the provider
goes at step 1 (`disabling`: its generation ends, `inboxSourcesChanged` fires from `markOrigins("hold")` there), so the
kind gate and the administrative stop act at step 1; its bots' locks are let go at the finish (step 6, outside the reload
queue), and only once the requests it dispatched have settled (`Generation.dispatching`, a count: each dial from its start to
its answer's end, its body read or its cancellation done, the finish's own and a late answer's included; looked at once
every finisher has run, so the order of the host's cleanup does not matter); an async timer's failure
counts only for the live run it came from. A lock's letting go the plugin calls is honoured only while its generation
lives; from its end on the host's release at the finish is the only one. Every reader of a Telegram bot (its channels'
poller, the setup's wait, a list of its groups) hands the bot on through one helper (`src/plugins/telegram/release.ts`):
once its requests have been let go by their transport (`BotApi.settled`, the answer's body included) or at the cap
(`NET_TIMEOUT_MAX_MS`), never earlier, in the background, off the reload and stop paths. A list of its groups confirms
its last read as it ends in that background wait too (the cap counting from its end), so a confirmation slow to let go
never holds up the form's close; a stop closes to new lists (one still waiting for its bot gives it back unread), then waits
for every watch that read (still listed, closing, or ended before) to end and be handed on, all within one deadline
from the stop's start (`STOP_SETTLE_MS`, `ChatWatches.stopAll`), so the confirmation still goes out before the plugins
stop. A list of chats tells core when
(`WatchChats` option `settled`), and core hands the lock it held for the list on then (`ChatWatches`, bounded by the
same cap); should the plugin's run end first, the host's word counts (its finish, then what it dispatched settled). Its skill `household-telegram-widgets` (with its
`assets/`) comes and goes with the plugin. `house doctor` no longer asks Telegram about
the configured bots (only the daemon runs a plugin's code): a token Telegram refuses is the channel's problem in the
daemon (`TelegramBot.problem`), which `house status` and a doctor with the daemon running say; the same holds for Slack's
apps (`SlackBot.problem`).
Slack's client is Household's own, with no Slack SDK: the Web API and Socket Mode (`src/plugins/slack/api.ts`,
`socket.ts`), both over the runtime's transport, `ctx.net` in the daemon (`transport.ts`), Bun's own in tests against a
fake Slack (`bunTransport` in `test/plugins/slack-kit.ts`). `test/fixtures/slack-wire.json` holds the requests and frames
of the SDK client it replaced, and `test/plugins/slack-wire.test.ts` holds the new one to them. A call, socket or file
transfer that gets no answer says why as Telegram's does: `ctx.net`'s words rebuilt from known parts (`netReason` in
`api.ts`: the host the client dialed, a transport code from an allow-list or a bounded number, never the failure's own
text), in the error a bot or the owner reads (code `request_failed` kept; "could not be reached" only when nothing was
sent, else "connection lost" or "no answer in time, so it may or may not have gone through", as Telegram words it), the
channel's problem and its log line; a body that fails as it is read (a reset after the head, the size cap) says why as
well, and a file transfer's words are a `lib.userError`, so the host passes them to its caller.

The flow of a message:

1. The adapter turns an update into an `InboundMessage` with facts (`external` shown to the bot, `kept` stored).
2. `Chat` (`app/chat.ts`) decides trust and the recipient. `trust` describes the sender: `owner` (one of the
   workspace's owners), `guest` (anyone else, marked rather than dropped) or `automation` (adapter-generated
   interactions, which cannot establish new user intent; `core/header.ts`). An owner's forward keeps `owner` but
   carries `relayed: true`: the content is someone else's, so the bot treats it as information. The recipient comes
   from `core/routing.ts`: exactly one bot per message, the same rule in every messenger.
3. `Delivery` (`app/delivery.ts`) queues it per bot (persisted in SQLite), batches consecutive messages from one person
   and place into one prompt, fetches attachments into the bot's `~/.household/inbox`, and never pastes while a
   dialog is open.
   A message origin whose plugin is off or failed (`LegacyGrant.origins`: `cron`, `inbox`) is **held** as a mask
   (p5-design.md §3.4): `Delivery.holdOrigin` adds it to its held set and to every mailbox's `PetInbox` (a mailbox
   made later takes the set before it restores its queue). Held messages stay queued and stored as `received`;
   `PetInbox.next` picks the first message, the batch and the inbox digest from unheld ones only, `deliverable` (not
   `size`) decides a retry, and the flush re-checks the mask after its awaits (`masks`). A message already being
   typed (`box.sending`) counts as handed out, as for `withdraw`: a hold that lands during its `agent.send` does not
   stop it. Withdrawal, restarts,
   `recoverInbox` and `restore` work on held messages unchanged. `releaseOrigin` clears the mask, marks inbox
   catch-up (one digest per place) and flushes; no store read. The plugin host holds an origin at disable step 2 and
   at a failure, releases it once the plugin is on (after its drain and, for a plugin with one, after its
   `turns.afterDrain` returns, just before `registered()`), and at the start holds every registry origin before
   `activateAll` (`holdOwnedOrigins`). Withdrawing queued inbox events stays an owner's
   decision: `inboxStillFor` reads the switch through core's own reader (`inboxesSwitch`), whether the plugin is on
   or not.
4. The bot answers with MCP tools (`reply`, `react`, `history`, …). With no channel named it answers where it was last
   asked; it can only name channels it is placed in.

Chat messages reach a bot as a `household-message` (or `household-batch`) block with a one-line JSON header (`core/header.ts`,
`core/message.ts`): the event, the sender with its trust, the channel and, when the message has one, its public place
(the thread or topic inside the channel, named with Household ids, never the messenger's). Two other prompt forms
exist (`promptText` in `core/message.ts`): text from `house bot send` goes in as it is, and Household's internal
messages are a `household-internal` block (`origin: "internal"`): another bot's `house_send`, and idle reminders.
A bot hears through it when one of its sideworkers, or a scout it started, has been idle a while; the reminder for a
scout the owner started goes to the owner instead, as a notice in that scout's thread (`app/scouts.ts`).
All service tags start with `household-` (`core/tags.ts`); an inbound message that carries one is rejected, so a body cannot forge a header. Ids are
Household's own and opaque: `c<n>` channels, `p<n>` people, `m<n>` messages per channel (`core/ids.ts`).

Each bot has a journal (the records it was given or wrote); `history` and `react` reach only that journal. Search is
SQLite FTS5, run in the history process.

**Looks.** Every chat record keeps how its post shows now (`PostLook`, `core/message.ts`; the `look` column, NULL as
posted): its buttons, note, replaced text and its format, link button, outcome and Household's reaction. Chat never
holds a raw channel: `ChatChannels` wraps each opened one once in a recording wrapper (`recorded`,
`app/recorded-channel.ts`), kept by a `WeakMap` so a reload that leaves the channel as it is keeps the same object
(what is keyed by channel, `accepts` and cards, goes on working). The wrapper records a change only after the channel's
call succeeded, on the channel's own promise, and a recording that fails is logged (never the text) and changes
nothing the messenger did or Chat believes. The first look of a new post (its format and buttons) waits in a bounded
map until `Chat.posted` writes the record. Household's own records also say what kind they are (`HouseholdKind`):
`notice` and `card` are Household's words; `peer` (a bot's message to another bot), `inbox` (an inbox's event) and
`relay` (a notice that quotes outside text: a person's words, a VM's output, a harness's message) are content it
passed on and are never to be shown as its own; `Chat.notice` takes the kind from its caller. A post is recorded for
the incarnation its bot had when the post started: one replaced meanwhile gets none of it (no journal, pet `''`). A
card's result in a notice of its own is in the transcript only (`look.unrouted`): replies and reactions to it are
routed as if it had no record.

Around a turn: `Live` (`app/live.ts`) keeps one status message per turn with a Stop button; `Dialogs`
(`app/dialogs.ts`) turns harness questions, plan approvals and permission requests into owner cards. Their timers
belong to Household, not to the harness, and the waits live in memory: a daemon restart ends them.

**Owner cards.** `Chat.ownerCard` runs a small state machine on one post: each state shows its buttons, only an
owner's press on a button still visible moves it, the outcome is written under the text. Network requests, connector
writes, host folder requests, previews, secret requests and scout decisions use it. Cards are Household notices, which a bot's `reply`
cannot imitate.

**Built-in channels and implicit owners.** A kind with `builtin: true` (the web chat: `channel-adapters/web/`, kind
`web`, one channel per workspace keyed `web:admin`) is listed by no config: `ChatChannels.setHouses` adds it to every
workspace, with a place of its own for every bot and every non-probe helper of a member bot, and nothing else (no
inbox, no shared place). The API refuses to add one or to add an owner on its platform. That platform names an
`implicitOwner` (`admin`: the signed-in admin, or the CLI over the control socket), an owner only through the
built-in channel (`ChatChannels.trust`): its `valid` takes no id, so no config can list it, and the admin's owner form
leaves such platforms out. The owner writes through `Channel.host` (`HostInput`: `write`, `press`, `live`), only from
the routes of `app/chat-routes.ts`, which the web admin's Chat page and `house chat` share. A write names the
incarnation it was meant for (409 when the name has another now); a press carries a token over exactly what the card
showed (`pressState`, an HMAC with a key made at the daemon's start; 409 with the entry as it is now). A `/secret`
written there is withheld: never recorded, never delivered. The views (`core/chat-view.ts`, `app/chat-views.ts`) are
masked with the log redactor (`app/chat-mask.ts`): display hygiene in the owner's own view, not a boundary (D-48). A
bot's Markdown is parsed in the browser, in a Worker within a time and size budget (`web/markdown-renderer.ts`),
never in the daemon; Household's own HTML is parsed on the server into a capped node tree (`core/rich-text.ts`).

**Two paths for what is posted for a bot.**

- **The reply path** (`Chat.destination`) is the bot's own words: the place or channel it names, else its turn's
  place, else the topic it last answered in, else its single channel. Built-in places don't count for that last
  step unless the bot has no two-way channel at all. In a web chat turn the answer comes back to the web chat.
- **The Household path** (`Chat.household`) is Household's own posts for a bot: notices, cards, dialogs, copies of
  messages between bots. A post that belongs to a conversation goes to the turn's place. A conversation is a turn
  started by a chat message addressed to the bot; a quiet group turn, an inbox event, a cron's or an internal message
  is none. Any other post goes to the bot's home.
- **What an admitted ask carries.** An ask a bot makes (a host, a folder, a scout run) carries where it was asked
  (`Admission`), and its card goes there. If that place is gone, the card falls only to the bot's private home
  (`privateHome`: a private chat, else the web chat), never to a group. Secret requests always go there.
- **The fallback.** Whatever cannot reach its target goes to the web chat.

**The home place.** `pets.<bot>.home` names the web chat (`web`) or the `chat` of a two-way channel the bot is in.
`PATCH /api/houses/:h/pets/:p` checks it on write; a hand edit that names nothing it can be is a `configCheck`
warning and counts as unset (`homeChannel`, `homeProblems` in `core/channels.ts`). Unset, it is the bot's first open
two-way private chat in config order, else the web chat: never a group, never where the bot was last written to. A
helper's home is its origin place. `Chat.home` resolves it; `Chat.homePlace` is what the bot's view shows
(`PetView.homePlace`).

**The history floor.** Each incarnation records where its chat history starts (`historyFloor` in
`infra/incarnation-store.ts`): the newest `chat_messages` id when it was made. A bot made again under a name never
reads the earlier one's messages. The floor applies to:

- the admin's and the CLI's views;
- MCP `history`;
- journal checks (`react`, `edit_reply`, channel tools);
- press refusals.

A name with only retired incarnations reads nothing (it fails closed); a scout run has no incarnation and reads from 0.

## Bot tools (MCP)

Household serves one minimal MCP server (`infra/mcp-server.ts`: streamable HTTP, JSON answers, no sessions) on the
agent API. A tool is an `McpTool<PetIdentity>`: name, description, JSON Schema with `additionalProperties: false`,
`call(caller, args, signal)`, and optional `available(caller)` to hide it from some callers. Tools come from the
`app/*-tools.ts` modules and `app/agent-routes.ts`, each through a `ToolProvider` (`id`, an optional workspace `feature`,
`tools()`) in the daemon's list (`toolProviders` in `daemon.ts`), which `agentRoutes` lists in its order. A provider
whose `tools()` throws (or a tool's `available`) offers nothing, is marked degraded (`ProviderHealth`) and is asked
again at each reload (`AgentRoutes.retry`); the others are listed and callable as before. Which tools each kind of agent
gets is its profile's (`core/agent-profile.ts`): a bot all but `SCOUT_ONLY_TOOLS`, a sideworker all but those and
`BOT_ONLY_TOOLS`, a scout only `SCOUT_TOOLS`, a sign-in VM none. A new tool only a bot should have goes into
`BOT_ONLY_TOOLS`. A provider with a `feature` offers its tools only while that workspace feature is on for the caller
(`featureEnabled` in `core/house-features.ts`: a bot configured in a workspace that has it on), checked after the
profile; a tool's own `available` comes last and says only what else it needs (a binding), never a role or a feature. The
caller's profile comes from one place, the `AgentDirectory` of the agents Household placed, built in `applyNetwork`
from the same list the gateway's tokens are published from; `agentRoutes` asks it once per request, before any tool's
`available`, and a caller it does not know gets no tool, listed or called by name. A relay token is issued for one
placement of a name (its role and a helper's parent, `placementOf`): the registry issues a new one when the name is
placed otherwise (or twice at once: `AMBIGUOUS_PLACEMENT`) and drops it when the name is placed no more, and keeps a
token from before placements only when the VM's `household.placement` label proves it. The relay passes the token's
placement and generation (its published digest) on; the directory, built with the tokens as published, answers only
a caller showing the token published for that placement now, checked when the request is dispatched (after its body),
so an old VM a failed replacement left running, or a request accepted under a token revoked since, gets nothing. The
registry takes a publication's tokens only once its secret files are written. Two agents are never placed under one
name: a new bot may not take a running helper's (`addPet`), and one configured by hand under a helper's name is held
back (the reload says so) until the helper's record is gone. A helper's parent is read from the placement
(`memoryOwnerIn`, `connectorOwner`), never from the helper services' records. The profile also says, per role, whose network rules,
connectors, memory and host folders an agent uses; check it with `profileOf(pet)` instead of testing `pet.sideworker`
or `pet.scout`.

Rules for every tool:

- The caller is the identity the relay set. A tool never takes the calling workspace or bot from its arguments.
- A target a tool names (`house_send`'s `to`, a channel id, a connector) is resolved inside the caller's workspace and
  its grants (`app/house-messages.ts` looks `to` up among the caller's workspace members); anything else is refused.
- Errors a bot sees are written for it. The server returns a thrown error's message to the bot as is
  (`infra/mcp-server.ts`), which is debt: a new tool catches internal failures and throws its own words, never
  internal error text, paths or provider responses with credentials.

Tool descriptions are part of the bot's instructions: they carry the calling details, so the system prompt and skills
do not repeat them.

## Connectors and write approvals

A connector gives a workspace's bots an outside account. Credentials and API calls stay on the host; bots call MCP
tools. Each provider has a client and an operation registry with zod schemas in `infra/<provider>/`, a service in
`app/<provider>-connectors.ts`, tools in `app/<provider>-connector-tools.ts`, admin routes in
`app/<provider>-connector-routes.ts` and a screen in `web/components/`. The registry `app/connectors.ts` builds
each kind from the dependencies they share and gives the daemon a `Connector` (its provider, `setHouses`, the
caller's accounts, tools, routes, `boundBots`, `forgetBot`, `stop`). The daemon wires the connectors through the
registry; it still passes two kind-specific dependencies to it, the WhatsApp store and the mail approval cards.

Each kind runs on its own (`isolated` in `app/connectors.ts`): a throw in its construction, `setHouses`, `accounts`,
`boundBots`, `forgetBot` or `stop` is logged (redacted) and marks it degraded in `ProviderHealth`
(`app/provider-health.ts`) with a fixed reason in the owner's words, never the error's; the others carry on, and a
reload, the start and the stop never fail for it. A degraded connector fails closed: the gate it was built with says
every caller is revoked, so its tools refuse them, until a reload's `setHouses` works again (one that could not be
made is made again then). Each service's `setHouses` reads first and swaps after, so one that fails changes nothing
and the next measures the callers lost against the workspaces it last took. A write's last check before it executes
asks the connector's own gate (`ConnectorWrites.run`'s `gate`). `forgetBot` and `boundBots` failures still reach the
deletion that asked, after every connector was asked (`everyConnector`); `BotScopes.forget` asks every scope too, then
throws the first failure. A failure's log line is redacted of the connector's own secrets (`secretValues`), its words
withheld when those cannot be read. Each kind's tools are a tool provider of their own (`connectorToolProviders`); one
of a connector that could not be made is not marked twice (`ConnectorNotWorking`), and `followCallers` asks the failed
providers again (`AgentRoutes.retry`).
Status (`degraded`), `house doctor`, `house connector ls` and the admin's Connectors page (`ConnectorSummary.trouble`)
show the marks.

A connection's bots and write policy (its binding) live in Household's own records, `ConnectorBindings`
(`app/connector-host.ts`, table `connector_bindings` of the optional owner `connector-host`, which Household 0.21 and
0.20 leave alone): each bot as `{name, incarnation}`, stamped when chosen, and only that incarnation is bound
(`liveBots`), at every call and every claim, so a bot deleted and made again never inherits. The records answer
fail-closed (no bot, read only) while they can't be read, or until the first reload of a start took in what older
Households chose: every kind still keeps its connections in its legacy list (`house.connectors.<kind>.v1`), each entry's
binding fields fail-closed with the mark (`core/connector-lists.ts`); each kind's list write goes through
`guardedConnectorList`, which throws before writing an entry naming bots. So an entry whose binding fields are anything
else was written by an older Household after a downgrade: re-adoption (`ConnectorBindings.adopt`, one transaction, before
any connector hears of the workspaces) takes it in, stamped now, and closes it again; a connection gone from its list
loses its binding; an unreadable list changes nothing (kept verbatim in `connectors.unreadable.v1` until it reads again
or is gone). Until a start took the lists in, a bot's deletion also takes its name off every entry that is still an older
Household's choice (`ConnectorBindings.forget`, as that Household's `forgetBot` did), so re-adoption never binds a bot made
again under the name. A kind whose every save renews a field (Mail's `revision`, `LEGACY_CONNECTOR_REVISIONS`) keeps it in
the binding's `fields`: an older Household's save that left the fail-closed values as they showed reads as a choice too
(no bots, read only). The other kinds have no such field: a save there that leaves exactly the mark and read only can't be
told from no save, and the records hold the choice made in this Household. A list that can't be read while a bot is
deleted before re-adoption isn't cleaned of its name (nothing of it can be told); re-adoption then changes nothing for
that kind either, and the kind isn't working until its list reads again. While a downgrade to
a pre-0.22 Household is supported, connections stay in their legacy list (a kind may not move them elsewhere, or "gone
from the list" would drop every binding); re-adoption, the guard and the mark retire together, by an appended
`connector-host` step. Any connection's bots and access change through one route
(`PATCH …/connectors/<kind>/<id>/access`, `connectorAccessRoutes`): the kind's own edit when it works, a narrowing
through the records alone when it doesn't.

A connection's bots (its bindings) are the owner's: they change on the owner's edit and on a bot's deletion (each
service's `forgetBot`, which also drops the bot from sign-ins and pairings under way), never on a reload. One rule
(`connectionCallers` in `core/connector-bindings.ts`, asked through `mayUse` by every service's tools) says who can use
a connection now: a bound bot placed by this reload and enabled, and its sideworkers; a disabled or held-back bot keeps
its binding unused. The owner's edit, Reconnect and Pair again keep bots bound already (`ownerBindings`, given the
connection's id), a reconnect only when the provider signs in to that same account (else it is a new connection, given
nothing of it); a new binding needs a bot that can be bound now. A pairing that leaves a chosen bot out says which and
why. A sign-in under way binds each bot as it was when
chosen (`chosenIncarnations`): one deleted or made again under its name meanwhile is not bound (`stillChosen`). A
reload cancels work under way through a connection only when it lost a caller, and drops a removed workspace's
connections and their bindings (`ConnectorBindings.follow`; a kind not running keeps them in `connector_pending`, to
forget once it does). A binding is something a bot leaves behind: a bot taken out of the config by hand with only bindings left
can still be deleted, which removes them.

Each connection has an owner-chosen write policy (`core/connector-write-policy.ts`): read only, ask first, or full
access. Every write goes through `ConnectorWrites` (`app/connector-writes.ts`): durable, single-use requests keyed by
the bot's `clientRequestId` and fingerprinted by their parameters, an owner card when the policy asks, and no retry
after a crash or an uncertain result (the request is marked `unknown` and the owner checks the account). Every
approval card comes from one builder (`core/approvals.ts`): each connector's prepare hook (`<provider>ApprovalPreview`
in its `infra/<provider>/operations.ts`) says whether a change is a message sent as the owner (Send / Don't send,
the message shown as itself, its recipient) or another change (said concretely); `app/approval-cards.ts` puts the card
up and writes its result on it once the change is over. An email sent through an Email connection is a stored approval
too, in a key space of its own (`smtp`, its request ids hashed as they always were): `MailConnectors.sendMessage` makes
it through the same `ApprovalService`, and everything shown of it (its cards in `app/mail-approval.ts`, the admin, the
bot's send status) is read from its record's basis. Every interface lists connectors the same way
(`ConnectorSummary`, `GET /api/houses/<workspace>/connectors`, made by each routes module).

### Plugins' connector kinds (the connector contract, p4-design.md §3)

A plugin with the grant `connector` describes each kind it provides statically (`DescribedConnector` in
`core/plugin.ts`: its flows, its operations with strict `lib.z` schemas, one approval descriptor per write operation,
an unmarked operation being a write) and contributes its operations and its flows' provider steps at `activate`
(`ConnectorContribution`). `core/connector-contract.ts` holds the static rules both are checked against (the host runs
the plugin's code, inside `call`, and hands the results there: an operation's JSON Schema is made of the very schema the
described copy wraps, and must be strict all the way down: every object `additionalProperties: false`, no records,
patterns, `any` or `custom`; one that can't be made is refused). Core's frame is `app/plugin-connectors.ts` (`PluginConnectors`), one `Connector` per installed
plugin kind beside core's own (the daemon's `allConnectors`), reading the kinds live (`PluginHost.connectorKinds`, each
call into the plugin through its `run`, async ones under a deadline):

- **Registration** is the host's (`PluginHostDeps.connectors.register`, after the contributions are checked and the
  bots' data drained, before the plugin counts as on): the removed workspaces' accounts in `connector_pending` forgotten
  through the plugin first (a failure fails it, the rows kept), then each descriptor bound to core's executor with owner
  `plugin:<id>` (`ApprovalService.bind` refuses another owner's key, which fails the plugin), and the generated tools'
  names checked against core's. What it bound goes at the generation's end.
- **Flows** (`core/connect-flows.ts` for the pure checks): core makes `state` and the PKCE verifier, fixes the redirect
  (the admin's loopback callback, or the `pasteRedirects` page the paste flow names, `redirect`, required when the
  manifest has several), tells `authorize` and a device `start` the access chosen (never the bots) so write scopes are
  asked only when needed, checks the URL `authorize` gives against
  `browserHosts`, the state, the challenge and `redirect_uri` (else the flow is refused and the plugin degraded), and
  keeps the flow as a record in memory: ten minutes, at most twenty per kind, used once, bound to the session that may
  finish it. The callback (`/api/connectors/<kind>/callback`) is authenticated by the dashboard session or the
  path-scoped `household_oauth_<port>` cookie set at begin (`web-routes.ts` accepts that cookie on that path only), and
  answers fixed text. From the control socket an oauth flow gets a one-time link, `/login?next=/api/connectors/<kind>/
  begin/<token>`: `/login` goes on to `next` only for a signed-in browser and only for that path shape
  (`signedInPath`), and the begin route binds the record to the browser's session. A pasted address is checked by core
  (`checkedPaste`) before `exchange` gets its code. A device flow's polls are core's timers, cleared at stop. A form's
  secret fields are marked for redaction before the plugin sees them, and let go (redacted an hour more) once the flow
  is over; a flow's failure is shown through the same redaction. A binding comes only from a flow's result, with
  the flow's own bots (`stillChosen`) and access; a reconnect moves its connection's binding only onto the same
  `accountId`; a fresh flow onto an account already connected drops the old connection's binding and cancels what waited
  on it once the plugin no longer lists it. `ctx.connectors` only narrows (`removed`) or renames (`relabel`).
- **Tools and the pipeline**: `household_connectors_<kind>_{accounts,operations,request}`, core's descriptions with
  the kind's `notes`, a tool provider per kind and activation. The deadlines of async calls are
  `CONNECTOR_DEADLINES_MS` (`core/connector-contract.ts`); each also aborts the call's signal, and a `files: "download"`
  read has the longer `transfer` one, whose passing is no degradation (`PluginConnectorKind.run`'s `transfer`). A flow's
  fields begin from their `default`s and, for a reconnect, from the connection's own `ConnectionView.fields`
  (`flowFieldsWithDefaults`), what was given winning: a reconnect asks for what its connection has, never more unless
  chosen; the admin's dialog starts from the same. A request: the caller from the relay's identity
  (`connectorOwner`), its binding at the live incarnation, the operation and a strict parse, the connection as the
  plugin lists it (`needsReconnect`, the service), the budget (`callsPerMinute`, bursts of 10); a read's answer capped at
  `maxResultBytes` and fenced; a write through the access and the writable service, the plugin's synchronous `validate`
  under any access, then `ConnectorWrites` (a durable record from the plugin's `prepare` and its descriptor when the
  owner is asked; at once, its request built by the descriptor, with full access: its last check requires full access still, its files' bytes count against the approvals' memory caps
  while it runs, and a call stopped meanwhile sends nothing). The executor re-checks the binding,
  the access, the account and the service right before the claim, then the plugin's `recheck`, then rebuilds the request
  from the record's id and hands it to `execute` as `built`. Lock keys are prefixed `connector:<kind>/`, but for a
  prefix the id's legacy grant names (`LegacyGrant.lockPrefixes`, P4.7's `gmail-draft:`), kept byte for byte. Files go
  through core's `ConnectorFiles` (outbox reads of at most 50 MiB, inbox saves named by core).
- **Build-pinned approvals** (§3.7): a durable record keeps `data.pin = {plugin, build, builtHash}` (no table: v0.21
  ignores the key, export scrubs `data`). The build is `bundled:<version>+<files' digest>` (`BundledPlugin.files`:
  the source folder's digest, or the release build's `HOUSEHOLD_BUNDLED_PLUGIN_FILES` define) or `local:<digest>`;
  `builtHash` is `requestDigest` (`core/approval-records.ts`: canonical JSON with bytes as `{"$sha256"}`, an own
  `$sha256` key refused), of the request built twice at ask time with equal digests (`DurableWrite.pin`). A request is
  copied once as plain data (`plainRequest`: accessors, symbol keys, hidden properties, list holes refused, never read
  twice) and frozen (`frozenRequest`); that copy is what is hashed and what `execute` gets. The build is computed once
  as the code is loaded (`Entry.build`), never on a request's path. Before the
  claim, `ApprovalService.byName` calls the executor's synchronous `build` after loading the content (then the plugin's
  `recheck`) and again right before the claim: the pin must name the running build and the rebuilt request its digest;
  what it returned is `execute`'s `built`. A mismatch found there ends the record `cancelled`, not `failed`, on purpose:
  nothing ran (`pending → failed` is no move). **Carry-over** runs in `register` (after the forgets, before binding), for
  every waiting record of the plugin's kinds: pinned to another plugin id cancelled (an `--override` of the same id is
  the same plugin); same build kept; a new build kept only by proof (op@version declared,
  blobs there, equal rebuilt digest: its pin moved, logged); a legacy row without a pin pinned under a bundled plugin,
  cancelled under a local one; anything else cancelled with `data.cause`, so its card says why.
- **Across a restart**: `claimStart` keeps records of any kind core doesn't run; once the config is read
  (`settlePluginApprovals`, before `activateAll`), those whose plugin is off or not installed end `no-provider` (a
  pinned record judged by its pin's plugin when that one provides the kind, so another row naming it can't end it). The
  first reload's `adopt` defers (its `defer`, `PluginConnectors.undecided`) the records of a kind not carried over in
  this run: they wait undecidable (409, "isn't working now") with an expiry but no fresh card, until the plugin counts as
  on (`PluginHostDeps.connectors.active` → `carried` → `adoptDeferred`, the same `restoredCheck`, then `repost`).
- **The lifecycle** (`PluginHostDeps.connectors.ended`, at the start of the host's disable or failure, before its
  executors go): turned off by the owner, every waiting record of its kinds is cancelled with the off words
  (`ApprovalService.cancelGone`; one under the deciding lock by its decision's own check, `withdrawnWith`); failed, what
  it was preparing is cancelled and what waits stays (its executor `unavailable`). A local plugin whose code can't be
  read (its copy missing) has no kinds in `connectorKinds`: its owner's off passes the record's kinds (`ended`'s
  `recorded`), so what waits on them is cancelled then too and never carried to code added later: a change pinned to
  that plugin, or one with no pin where no other plugin (installed, or a removed row) names the kind (`sole`). A broken `plugins.<id>` section is a
  failure, not a turning off (`Entry.sectionProblem`, set at `prepare` even for an entry discovery already failed, its copy missing; `connectorProvider` counts it as wanted at the start). A durable record's withdrawal
  signals are its call's and the narrowing controller's, never the plugin's generation. A claimed `execute` runs
  through `PluginConnectorKind.execute`: it drains up to `EXECUTE_DRAIN_MS` (30 s) after a disable, and if it is still
  unsettled when the run is let go (`Generation.released`, with why: `RunEnd`), or fails once the generation finished,
  its call record's ledger decides, in the words of why (off, failed, Household stopping): nothing dispatched →
  `failed`, else `unknown`. A run over before the execute could start is `{off}` (nothing ran); a synchronous throw of
  the plugin's `execute` is a rejection, judged like any other. Legacy lock prefixes are refused at the host's start
  unless at least 4 characters and outside `connector:`.
- **Narrowing**: one controller per (kind, workspace, connection, agent) with a call under way, aborted when the owner
  takes a bot off or lowers the access, a bot is deleted, a reload loses the caller, the connection is disconnected or
  removed; `OperationCall.signal` is that, the call's own, and the plugin's generation.
- **Off**: its tools go at once; `/connectors` lists its accounts from the bindings alone with `needsPlugin`; access
  stays editable; disconnecting answers 409. `GET /api/plugins/:id/pending` lists its `connector_pending` rows
  (`connectors`) for `house plugin pending` and the admin alike.
- **Google** is the first bundled connector plugin (`src/plugins/google/`, P4.7), on by default: its descriptors and
  operations are the code that ran in core (`operations.ts`, moved with `git mv` and made once per `describe` and
  `activate` from `lib`, so the request pins in `test/infra/fixtures` still hold for it, and so do approvals waiting
  since before), its MIME parsing moved with it (`mime.ts`: core had no other user), and its connections stay in
  `house.connectors.google.v1`, every entry fail-closed (`store.ts`). Its legacy grant (`LEGACY_GRANTS.google`) gives it
  that key, `HOUSEHOLD_GOOGLE_CLIENT_ID`/`_SECRET` through `hostEnv`, and the `gmail-draft:` lock prefix; its tools keep
  their names because they are made from its kind. Core keeps only what re-adoption reads of its list
  (`core/google-connectors.ts`). Its `execute` sends `built` and declared follow-ups only (an upload's bytes to the
  session it opened, a sent draft's revision check and deletion), which `test/plugins/connector-execute.test.ts` checks
  at the wire for every write of every bundled connector plugin; `test/app/google-upgrade.test.ts` starts from a
  database and blobs main's own code left (`test/fixtures/google-upgrade`).
- **The Slack connector** is the second (`src/plugins/slack-connector/`, P4.8), a plugin apart from the Slack messenger
  (D12: users' tokens there, an app's here; either runs alone). Its descriptors and operations are the code that ran in
  core (`operations.ts`, `client.ts`, `files.ts` moved with `git mv`; the schemas made from `lib`), its connections stay
  in `house.connectors.slack.v1` (`store.ts`), and its legacy grant gives it that key and `HOUSEHOLD_SLACK_CLIENT_ID`
  (no lock prefix: none of its changes holds one). It connects by `paste` (Household's Slack app; the page it ends on is
  its manifest's `pasteRedirects` entry, and core checks the pasted address) and by `form` (a user token, a secret
  field). It declares exactly four hosts: `slack.com` (the Web API and OAuth), `files.slack.com` (file downloads and the
  upload URLs Slack hands out), `files-origin.slack.com` (Slack's other authenticated file host, which a download may
  start on or be redirected to: it gets the token, as `files.slack.com` does) and `downloads.slack-edge.com` (the CDN a
  download is redirected to: never given the token, `files.ts` checks each hop). Its one service, `conversations`, is
  writable only when the token has a scope that changes anything, so core refuses a read-only token's changes and the
  admin says so (`ConnectorAccount.signInReadOnly`); each change's own scope is checked in `write.validate`. A rotating token's refresh
  is shared per connection, runs on `ctx.signal` (a call that ends stops waiting, the refresh goes on), and writes the
  new pair in one `ctx.kv.set`, so draining and the refresh exemption keep it at a disable (tested in
  `test/plugins/slack-connector.test.ts`). `test/app/slack-upgrade.test.ts` starts from what main's own code left
  (`test/fixtures/slack-upgrade`).
- **Microsoft To Do** is the third (`src/plugins/microsoft/`, P4.9), the first connector plugin with a `device` flow:
  its descriptors and operations are the code that ran in core (`operations.ts` and `client.ts` moved with `git mv`;
  the schemas made from `lib`), its connections stay in `house.connectors.microsoft.v1` (`store.ts`), and its legacy
  grant gives it that key and `HOUSEHOLD_MICROSOFT_CLIENT_ID` (no lock prefix: none of its changes holds one). Its
  `start` keeps the device code and hands core an opaque handle (the code never leaves the plugin; it is marked for
  redaction, and let go when the sign-in ends); core shows the owner the user code and Microsoft's page (checked
  against its manifest's `browserHosts`) and polls on its own timer, while `poll` keeps Microsoft's pace itself
  (`interval`, `slow_down`, `Retry-After`: a poll before then answers "pending" without asking Microsoft). A connection
  has one service, `tasks`, writable only when Microsoft granted `Tasks.ReadWrite`, so core's write checks (at the ask,
  before the claim and before `execute`) cover it, and the admin says when a sign-in allows no changes
  (`signInReadOnly`); `execute` also refuses when a refresh just took the write grant away, and `read` refuses a write
  operation outright (a change never goes out but through its approval). Graph's next-page links reach a bot only as
  checked page tokens (the link, base64url): one is taken back only if it selects the same collection on Graph's
  origin, with no parameters but Graph's own. A rotating refresh is shared per connection, on `ctx.signal`, its pair
  written in one `ctx.kv.set`. `test/app/microsoft-upgrade.test.ts` starts from what main's own code left
  (`test/fixtures/microsoft-upgrade`).

### Plugins' credential sources (p4-design.md §5.2)

A plugin with the grant `credential-source` gives values for workspace secrets: a secret whose value is
`household-source:<source id>:<account>` takes its value from that source (a token it mints) instead of a stored string.
Only a value with that prefix is a source's: a literal secret (a personal token) is never parsed, staged or withdrawn,
and is placed byte for byte as before. The source describes itself statically (`DescribedCredentialSource` in
`core/plugin.ts`: its id from `provides.credentialSources`, a label, `target: "secret"`, up to four connect flows) and
contributes `accounts(house)` (synchronous, from its own data), `keep(generation, refs, out)` and its flows' handlers
(`CredentialSourceContribution`); `core/secret-sources.ts` holds the static rules, the marker and the header restriction
(a source's secret goes in `authorization` or `x-api-key` only, refused on parse). Core's frame is `app/source-values.ts`
(`SourceValues`, which keeps the sign-ins' keys too: below), reading the sources live (`PluginHost.credentialSources`,
each call through its `run`):

- **Prepare** (every placement, `applyPlacement`): each source's secret is resolved in its own workspace: its account
  must be one the source's `accounts` lists for that workspace (another workspace's is never served, and doctor says
  so: `StatusReport.sourceSecrets`), and it is filled on the hosts its manifest names too (the rest refused, and said).
  Each source that is on is told what to keep with a new generation and that generation's `out`.
- **Publications** are checked against the `out` (superseded from the next reload's prepare on, committed or not; its
  plugin's run ended; a ref it was not handed: ignored, said once), the value checked (`sourceValueProblem`: a token a
  header can carry), marked for redaction in the plugin's own slot with its expiry, and staged: the latest per ref. The
  values staged now (`values()`) are masked in the bots' events and the web chat beside the sign-ins' live tokens. A
  value with an expiry goes when it runs out. One between reloads writes its own file at once (synchronously, so no
  apply interleaves).
- **The apply** (`petKeys`, given the stage) takes the staged value, never the marker; with none, the file is absent and
  the rule is built all the same, `managed`, on every host of the secret's. On a host its source's manifest doesn't
  name, the rule names a file that is never written (`unfilledSecret`, which `SourceValues.outlook` says is ended), so
  the gateway refuses the placeholder there (403), as for a secret its source can't fill now (its real file, never
  written). The commit writes what is staged as of the commit (N4), after the gateway's files were written and pruned:
  it is the first thing once `network.reconcile` resolves, so a failure later in the reload never leaves a file the
  gateway has that a withdrawal can't find.
- **The gateway** (`infra/mitm-server.ts`): an owned rule with `managed`, where the request carries its placeholder,
  asks `tokenComing` before it reads the file (the daemon routes `secret.*` and `unfilled.*` files to
  `SourceValues.outlook`), so what the frame holds in memory wins over a file whose deletion failed. Its source not
  available (off, failed, not installed, another workspace's account): 403 `SOURCE_UNAVAILABLE`, asked again after a
  hold too; a host its source gives no values for (`elsewhere`): 403 `SOURCE_NOT_FOR_HOST`. Nothing staged for it now,
  or a managed file the rules in force don't name as a source's (`none`): the file is not used; held while a renewal is
  under way (`HOLD_MS`), then 503 `SOURCE_VALUE_UNAVAILABLE` with `retry-after: 10`. A request without the placeholder
  passes untouched.
- **Withdrawal** (`PluginHostDeps.credentialSources.ended`, at the start of the host's disable or failure, before anything
  drains: N3): its staged values dropped and its files deleted at once; its `out`s ignored from then on; registered again
  (`register`) when it is next on. A scout's key inside its VM is never a source's secret (`scoutVmSecret`).

**Keys (P6.2, p6-design.md §4.3, D8).** `SourceValues` keeps the sign-ins' keys as well (it absorbed
`SubscriptionKeys`): a source's `target` is `"secret"` or `"key"`, and a ref is a `SecretRef` (a workspace's secret) or
a `KeyRef` (`{target: "key", key, account}`: keys are Household-wide, so no workspace). No sign-in source is built in any
more: a stored source's keys (Claude's since P6.8, ChatGPT's since P6.9) are filled by its bundled plugin's `keep`, each
publication bound to the key's life and revision; any other plugin describing `target: "key"` fills none. The built-in
keeper path (`Keeper` through `keeperSource`, `app/credential-sources.ts`, by source id) is what tests inject (`deps.keepers`).
- **Prepare** (given the bots about to be placed): each key one of them runs on that names a sign-in is resolved by the
  source its bot's harness's use names; each key source that is on is told what to keep (a generation, its `out`, none
  listed: none needed), one after another, and its first look is waited for. `SourceStage.signins` gives one snapshot of
  the tokens: `readiness` and the credentials (`petKeys`, unchanged) are made of it, so they never disagree.
- **A key's `out`** counts while its generation is pending (its publications wait for its commit) or in force (written
  at once, `key.<name>`, empty while a key has no token); once a later reload commits, or its own reload failed, what it
  publishes or ends goes nowhere. A renewal it says is under way counts whichever generation says it: the stop waits for
  it (`closeRenewals`, `settled`). The keeper in force is stopped once the next reload commits; a failed reload's keeper,
  at its cancel.
- **The commit** (one, right after `network.reconcile`, for both targets) writes every key's file as its generation's
  tokens are then, says each token it withdraws (`tokenWithdrawn`, fixed words) and tells the daemon (`changed`, for
  placement); then every `out` of the reload hears `committed` resolve `true`. A failed reload's, or one a later prepare
  replaced first, `false`. `committed` is the handover (the gateway's rules and files are this reload's, the generation
  before replaced), not the end of the reload: placing bots and starting VMs may still run, or fail, after it. A key
  file that can't be written is tried again (doubling waits, `warnings`), the new generation and its keeper in force.
- **Expiry**: a key's token published with `expiresAt` is dropped once it has passed, from the snapshot, at the commit
  (never written) and, in force, by a timer that withdraws it.
- **The first-look rule** (contract text on `SourceOut.committed` and `SourceOut.reloaded`): `keep` runs inside a
  reload, so a source's first look publishes what it has and never starts a renewal there; no renewal of that
  generation that boots a VM starts before `reloaded` resolves `true` (the reload committed **and** its queue job
  ended: `SourceValuesDeps.jobEnded`, from `QueueJobs`), whichever timer reaches it, and `false` starts nothing (the
  next `keep` decides again), never a fixed delay. Expiry and withdrawal never wait for it. Claude's keeper follows it
  (`KeeperOptions.reloaded`), and so does ChatGPT's (P6.4a: its first look only reads and publishes).
- **The gateway**: `outlook` answers key files too (the daemon sends every managed file there): a token's renewal under
  way (the generation in force's: a pending or cancelled one's never holds a request, nor lifts an end) holds the
  request (`HOLD_MS`, 5 s), then 503 `TOKEN_UNAVAILABLE` with `retry-after: 10`; an ended sign-in, 403 `SIGNIN_ENDED`;
  a key whose source is off (`KeySource.active`), `ended: "source-off"`, 403 `SIGNIN_SOURCE_OFF`. The interceptor asks
  before it uses a managed key's file, with what the file holds, and again after a hold: the generations decide, never
  the file alone. A copy that is not a current token of the generation in force (or of the one being applied) is as none
  (`none`: held, then 503; or 403 when ended or off), so a token that ran out or was withdrawn while a write failed is
  never sent. A renewal the generation in force has under way is carried into its successor at a commit for the same
  key, source and account (Claude's renewal VM places itself by a reload of its own), so requests on it stay held. While off, a source is told nothing, its publications go nowhere, and at the next reload its
  keepers end (`KeySource.off`). A key whose bot's source Household has none of is no source's that is off: its file
  stays empty and it is told 503, as before. A key ref is checked whole (`refKey`: key and account).

**Accounts (G2, `app/source-accounts.ts`).** A source's accounts are binding-free: each belongs to one workspace and is
named by that workspace's secrets, never bound to bots, so a source's flow has no bots-and-access step. Only `form`
flows are framed for sources so far: the fields checked against the spec by key (never echoing a value), the secret
fields marked in a flow slot before the plugin is handed them and released after, the result checked
(`checkedNewConnection`), several at once capped. The list shows only the form's non-secret fields of a
`ConnectionView` (a secret field never, whatever the plugin says) and redacts a plugin's strings before making them one
line, so a multi-line secret is still found. Removal goes through the contribution's optional `disconnect` and is
refused while a secret names the account or the plugin is off. Routes: `GET /api/houses/<ws>/sources`,
`POST …/sources/<id>/accounts`, `DELETE …/sources/<id>/accounts/<account>`; `POST …/secrets` with `from: {source,
revision, account}` checks the account against that workspace's and writes the marker through `ConfigStore.addSecret`'s `from`.
Every other writer of a secret (the admin's form, `house secret add|set`, a chat `/secret`) is
refused a typed marker by the config store (`TYPED_SOURCE_MARKER`); a source's secret's hosts change without its value.
`SecretView.source` says where a secret's value comes from and why it gets none. The CLI side is `cli/sources.ts`, the
admin's `web/components/source-secrets.tsx`.

**The GitHub App (`src/plugins/github-app/`).** The first source: an account is one installation of one App in one
workspace (its id the installation's), kept with its private key in `p_github_app__accounts`. Its JWTs are RS256, `iat`
60 s back, 9 minutes long (`jwt.ts`); tokens are minted narrowed to the account's repositories and permissions,
published for the refs naming the account, renewed at 50 minutes (`renewing` while under way), and on failure kept
until they expire while the account's `trouble` says why and a retry comes every 5 minutes (`source.ts`). The key is
marked whole, per line and as one line; every JWT and token in its own slot. Its manifest's `data.holdsSecrets` puts it
in an archive's top-level `pluginsHoldingSecrets` once it has data there (`secretHolders`; never a member of the strict
`plugins` entries, which 0.22 and 0.23 would refuse: `test/fixtures/backup-readers/v023.ts` is their reader), and
export and import say so (`holdsSecretsNote`). Its data's step 2 deletes the rows of the unreleased builds before core
kept its records, so no account exists that core doesn't know of. Its `submit` checks its signal right before
`accounts.put`, and every write of its table happens inside `submit` or `disconnect` before they resolve (the contract on
`CredentialSourceContribution`: a third-party source must do the same; core can't fence a plugin's writes per workspace,
as its rows are the plugin's own).

**Refuse, never clean up (G2 v4.1).** Source accounts are deleted only on the owner's word about specific accounts: one
removed; the accounts a consent names, removed before the workspace is deleted; an orphan's, pruned. No config read, no
workspace deletion and no plugin's activation deletes anything. Safety across workspaces of one name comes from
refusals:

- **No replacement, no change in place.** An add only adds: an account the workspace has is refused by the form (the
  contract on `submit`; core degrades a plugin that replaces one anyway). There is no update: changing an account (its
  narrowing, its key) is removing the secrets that use it and the account, then adding it again, a new incarnation.
- **Records** (owner `source-host`, `infra/source-house-store.ts`; steps 2–5 rewritten before release, a development
  build's database is not upgraded): `source_houses (owner, source, house, revision)` is written before every call that
  may change a source's accounts in a name (`submit`, `disconnect`), its mutation revision replaced each time
  (a write that fails refuses the call), bound to the plugin that keeps the accounts as well
  as the source's id, and cleared only by that same plugin's whole, valid, empty list inside the workspace's turn
  (`SourceAccounts.strictly`: an invalid entry, a throw, an off plugin or another plugin claiming the id keeps it).
- **Workspace deletion** (`DELETE /api/houses/<ws>`, `deleteWithAccounts` in `web-routes.ts`): refused while a source
  lists accounts there or a record's plugin can't list them. `accounts=remove&consent=…` removes exactly the accounts
  of `GET /api/houses/<ws>/source-accounts` (`WorkspaceAccountsView.consent`: a hash of this run's boot token, the
  workspace's revision, each source's mutation revision, each account's id and own revision, and the unknown sources),
  one by one, each read back from its plugin's whole list once its call settled (gone though the call failed: removed;
  past its deadline or the list unreadable: `uncertain`), then deletes only if none is left. A deletion that removes
  accounts waits for the workspace's turn and for a reload under way `READ_WAIT_MS` at most each (`exclusiveWithin`, only
  the wait for the turn bounded; `RemovalDeps.idleWithin`): before removing, past it, busy and nothing done; after
  removing, past it, refused with what was removed and "the workspace was not deleted: try again". One that removes none
  (`accounts=keep`, or no accounts) answers within one `applyWaitMs` whatever it waits behind (the turn, a reload), 202 when
  still queued; its reload gets only what is left of that wait. After the edit, a slow or failed
  reload's answer keeps the accounts removed beside its warning. Every exit once removal began is answered by one builder
  (`deleteWithAccounts`' `refusal`: 409 with `AccountsOutcome`: what was removed, what failed, what is left, the secrets
  whose markers broke, or that household.yaml couldn't be read to tell), its words formatted once by the daemon
  (`outcomeLines`); the list of what is left only in `left`, which the clients add as one line. After a refusal that
  attempted a removal (removed, failed or uncertain) the web dialog resets its choice and reads the view again (the consent is spent). `accounts=keep` records every source listed with accounts (`keepRecords`), then deletes it and keeps
  them as orphans. The config edit's `beforeWrite` (`deleteGuard`) checks the revision and that no record is left (unless
  kept), then bumps the revision, taken back (`notWritten`, `restore`) when the edit is not written after all. The
  web dialog can be confirmed only once its accounts' view was read for the page's revision (`HouseView.revision`), and
  with accounts only after a deliberate choice; the CLI reads the view before its first question.
- **Creation** (`POST /api/houses`, setup, the CLI through the daemon; `createGuard` under the config's lock): refused
  while any record of the name stands. With Household stopped, `house workspace create` and onboarding read household.db
  with their queries only (`recordedSources`), and refuse when it can't tell ("start Household first"); they write no
  revision (the deletion before them, through Household, moved it already).
- **Revisions**: `source_revisions` per name, a random token bumped in the locked edit of every creation and deletion
  through the daemon (`INITIAL_REVISION` before the first). A request carries the revision the owner saw
  (`SourceSummary.revision` for a form, pinned when it opens: a list read again for another revision ends the form;
  `HouseView.revision`; the CLI fetches it before prompting) or, for a deletion without one, takes it at route entry before
  any await; it is checked in the turn (`locked.expect`) and again in the config edit it makes (`stillGuard` on the
  marker's `addSecret`, `deleteGuard`). Removing one account, and a secret from an existing one, require its
  `SourceAccountView.version` (boot, workspace revision, the account and its own revision in `source_account_revisions`,
  replaced before a call changes it and again once it settled; never by a sibling's) beside the revision, checked in the
  turn. What hands out versions or consent (`summaries`, `inventory`, `orphans`) is read in the workspace's turn, so
  never during a change: waited for `READ_WAIT_MS`, then busy. `HouseView.revision` is read with the config under its
  lock (`snapshot`) before the bots' states; the delete dialog pins the name and revision it opened on.
- **Orphans**: names not in the config with records, `GET /api/sources/orphans` (each a `WorkspaceAccountsView`; records
  that can't be read are an error, never an empty list), status and doctor (against household.yaml as it is now, with a
  line when they can't be listed); `DELETE /api/sources/orphans/<ws>?consent=…` removes exactly those, refused for a name in the config and on a
  read that can't tell (`ConfigStore.withCurrent`'s `conclusive`: a missing or blank file, or a bare `houses:`).
- **Turns**: everything that changes a workspace's accounts, or adds a secret from one, runs alone for it
  (`SourceAccounts.exclusive`); a plugin call past its deadline is answered at once ("may have been added", "may have been removed"),
  its signal fired, never compensated, and the next turn waits until it settles or its activation finishes
  (`SourceProvider.finished`, the host's `gen.onFinish`: its storage closed); what it gives after that is ignored. A call
  holding a turn for over a minute is said in status and doctor (`SourceAccounts.held`: turn the plugin off and on).
- **Settlement**: an account's revision is `pending:`… from before the plugin's call that may change it (for a new
  account, as soon as its id is known, a late answer included) until its settled one is written; a gone account's row is
  forgotten. Never settled (the store's `INITIAL_REVISION`, a pending mark, or an earlier incarnation's row, which a new
  one's pending replaces) is `UNSETTLED`: `binding` throws it, and the account's row, status and doctor say it
  (`unsettledLines`, which also names listed accounts with no row at all: `UNRECORDED`; a pending mark of a change still
  under way, `inFlight`, is not trouble). Every late outcome while its activation owns the call (a rejection too)
  settles from the plugin's strict list; an add that failed or answered late also settles every id that appeared since
  its pre-submit list (`settleAppeared`). Marks left by an activation that ended or a crash are settled when the plugin
  comes on (`SourceAccounts.reconcile`, from the host's `credentialSources.active`, called synchronously right after
  `sourcesRegistered`, before any request or change can reach its sources: that placement is what makes it race-free;
  a deferred variant would have to settle each row in the workspace's turn): listed, a fresh settled revision; gone,
  forgotten. Before an add's submit, rows of ids its strict list lacks are forgotten (refused if that can't be written),
  and the add is refused while the workspace's secrets name an account of that source it no longer has (`secretsOf`),
  so no old marker follows a new account of the id. Every account's revision is taken right before household.yaml is
  read (`SourceAccounts.identities`, by the reload, `applySecrets`, and kept as `appliedIdentities` for placements that
  reuse the read in force) and handed to `SourceValues.prepare`: a marker whose account had none then, or another since
  (`identity`), is withheld until a read after that change confirms it (its settlement's refresh is one). An account with
  no row is told apart in `version` by the source's mutation revision; one with no row while an add is under way
  (`addsInFlight`) is not trouble yet. Every settlement, a refusal's included, asks `refresh` (an `applySecrets`); its warning travels
  with any error, in the refusal's own words.
- **Gateway bindings (G1)**: a managed rule carries `binding` (`SourceAccounts.binding`: the workspace's revision, the
  plugin, the account and its own settled revision, the secret: stable across a sibling's change). `SourceValues.outlook`
  checks the live rule against `binding` as it is now at every request (the interceptor hands the rule's binding through
  `HostNetworkPlane`'s meter to `tokenComing`; `test/app/github-app-daemon.test.ts` drives a request through the real
  gateway to a local upstream standing in for api.github.com, `upstreamAt`), on every path (a waiter, a staged value, the
  disk), equal file contents included: a rule committed for an earlier incarnation, or while it was pending, gets nothing
  until a binding for the settled one is applied, never trusting a binding cached at the last apply. It ends a rule of another binding (a waiter
  held across a rebind or a remade workspace), a value staged for another binding is never taken by an apply or written,
  and the disk fallback serves an earlier file only of the same binding and epoch (`changing`, when a change of that account
  settles, never a sibling's: a value republished while it was pending carries neither the settled binding nor the new epoch, so a
  narrowing whose write failed never serves the broader file). `applySecrets` never merges the
  secrets of a workspace whose revision moved since the last full reload into its namesake's still-placed bots.

Limits, documented in `docs/github-app.md`: hand edits (removing and adding a name in household.yaml) and running an
older Household keep a name's accounts; export and a DB-only migration restore are not paired with household.yaml yet
(a later "paired snapshots" slice). Each removal is followed by a WAL checkpoint.
`household.db` runs with `secure_delete` on, so a deleted key leaves no copy in the file's free space. `test/plugins/github-app-kit.ts` runs it in a real host over a fake GitHub with the test's clock.

### Plugin sign-ins core stores (P6.8a, p68-design.md)

A key source whose **shipped facts** Household's registry names (`LegacyGrant.signinSource`, `core/signin-facts.ts`:
its id, provider, harnesses, marker, folder, files with their schemas, metadata fields, code pattern, pinned link,
plans, fixed note, status command) has its sign-ins stored by core, whatever plugin is installed. Its id is the bundled
plugin of the grant's alone (another plugin, an override included, gets no source of that id, no `ctx.signins`, no
sign-in VM for it). The coordinator is `app/plugin-signins.ts`; its parts:

- **Name fences** (`app/signin-fences.ts`), across sources: `attempt`, `resetting`, `saving`, `removing`, `adding`,
  `startup`, `stuck`, set synchronously, released by the operation's own fence; a second operation is refused, never
  queued. Config adds take `adding` through `ConfigStore.guardKeys` (held to the edit's outcome); a commit's own add
  passes by its permit; a built-in source's start and save are refused while another source fences the name (a stored
  source's device sign-in, ChatGPT's since P6.9, fences its name itself through its attempt).
- **Lives** (`app/signin-lives.ts`): minted only by a full reload's reconciliation, from a read of the table taken before
  household.yaml; never over a fenced, suspended or changed name. A life may be withheld (`pending`, `foreign`,
  `mismatch`, `incomplete`): nothing served. Its revision moves on candidate entry, every canonical change and every
  state change; `SourceValues` binds a stored source's publication to (life, revision) and drops the gateway's copy as
  soon as either moves (`rebind`), checking again at each request.
- **The store primitive** (`app/signin-keys.ts`): a mutex per key; the lease slot (a renewal's exchange lease,
  provisional until its exchange is dispatched at spawn, once; a verify-only lease that runs only the status command,
  only while a candidate waits; a sign-in's reservation); the quarantine (`.household-candidate/`: `writeCandidate`,
  `promote`, `reject`, `writeMeta`). Store leases are drain leases (`PluginHost.openLease`): a disable and a stop wait
  for them; a stored source's renewal VM runs nothing outside one.
- **Commit, reset, recovery** (`app/signin-commits.ts`): add only, into an empty key folder, journaled in
  `.household-next/commit.json`; the reset moves the key's folder to `.household-disposal-<op>/` after a conclusive check
  under the config's lock; the start undoes every stage by whole pair (live files removed only while the canonical one
  is untouched, the journal last) and decides every quarantine, never promoting. A candidate beside a copy that is not
  its base (written meanwhile, or while Household was stopped) is decided by credential (`SigninKeys.relation`, fix
  round 1), the same live and at a start, never deleting what may be the only valid credential on local evidence: the
  copy kept the credential the exchange spent (the descriptor's `baseCredential`, bound at the spawn to the canonical file
  as it was then, whatever the exchange's stdin: H2; a source not sending the file itself reads it under the provisional
  lease, `read(file, lease)`, and its exchange is dispatched only while the file is still that read: r2 H3), rebased onto,
  pending; over an unchanged file, a rotation with its own refresh token and no fresher access token is `stale` (nothing
  written: r2 M6); it has the candidate's own credential,
  redundant when its access token expires no earlier (`fresherThan`: the two files' expiries, never the clock; said at
  info), else rebased onto; a third credential, `contested` (both kept, pending: the keeper verifies both through
  `candidate().outside`, then `keepOutside`, `promote` with `outside: "unverified"`, or `holdBoth` (`diverged`, decided
  again at every start); no complete sign-in, `conflict` (incomplete, decided again at every start, also over the very
  bytes it names: r2 M2). A foreign verdict stays with the rejected credentials rewritten (compared parsed: r2 H4); a third
  copy after it is the key's only where its own file names the account (ChatGPT), else contested (its organization checked
  before it is served). A live install that throws runs the
  same undo before its fence goes; an undo that throws too leaves the name `stuck` until a restart.
- **Saves** (`app/signin-saves.ts`) are the host's, counted through the stop: past its cutoff one not renamed yet is
  refused, one renamed finishes within the write grace. **Attempts** (`app/signin-attempts.ts`) check the link by its pin,
  the code by its pattern, and the answer (C0: schemas, metadata against the account, no echo of the code or a token,
  the safe projection persisted) before a reset.

Process-crash claims only (no power-loss durability). An import is refused while any store holds a stage or a
candidate. The owner's display of email and org name is checked again as it is shown, and never logged.

**Claude's source (P6.8b)** is the bundled plugin `claude-signin` (`src/plugins/claude-signin/`; a `<vendor>-signin`
folder is that vendor's home for the repo rules). `facts.ts` holds the shipped facts and byte formats (no imports);
`app/plugins.ts` puts them under `LEGACY_GRANTS["claude-signin"].signinSource`, adding the provider and the tokens'
hosts, and `staticSource` (`core/signin-facts.ts`) builds the declaration every consumer reads from them
(`knownCredentialSources`: typed-marker and paste-over refusals, setup, the Keys page, backups, reminders, offline
removal), never started (`CredentialSource.stored`). The plugin's `flow.ts` is the code flow (the pane's link alone
handed to core's pin: the short `claude.ai/oauth/authorize?z-…` form and the long `claude.com/cai` form with Claude
Code's client id and manual callback, measured on the pinned 2.1.354); `keeper.ts` is the cadence (90 min before
expiry, 5 min after a failure shared across keepers of the activation, hourly once ended), one job per key's life, the
first-look rule, the renewal through the store (lease, the exchange dispatched once, read-back into quarantine at once,
`claude auth status` in the renewal's folder, promote or reject, the digest its own so a turned-off run's finishing
holder needs no read) and the verification of a pending candidate (the pinned `VERIFY` command: the image's `curl`
asks `api.anthropic.com/api/oauth/profile`, the request Claude Code itself makes, for the candidate's access token, given
by stdin as its header line, the refresh token never in the VM; curl writes the final status on a line of its own after
the body, and `parseProfile` decides only on a clean 200: one JSON object with no key twice anywhere (`strictObject`),
no top-level `error` or `type: "error"`, a top-level `organization.uuid`. The marker's organization promotes, another
rejects; a redirect, an error, a duplicate or anything else ambiguous stays pending. Not `claude auth status` in a clean folder: the
pinned 2.1.354 reads the organization from a `.claude.json` such a folder lacks, starts the profile fetch and exits
before its answer, so through a proxy with any latency it never names one, QA v28rb H1; nor that folder seeded with the
expected organization, which would echo it. A test holds that the harness image installs `curl`; after a change of the
image, `bun scripts/claude-verify-probe.ts <image>` checks `VERIFY` in it offline, through a latency-adding proxy, and
that Claude Code itself still asks that profile path). New sign-ins keep the email as `ownerEmail` (`meta.legacyEmail` names v0.26's `email`:
shown, kept by renewals, never written by C0), so a downgrade's reminders never say it. Core's refusals of a sign-in VM
pass through the flow's classification by identity (`PluginHost.coreRefusals`). The gateway binds a request on a stored
key to the life it was first vetted under (`TokenOutlook.life`, asked again with it after a hold and before forwarding:
`moved` is 503 `SIGNIN_CHANGED`); a revision within the life (a promotion) is what a hold waits for. The keeper's wait for
a renewed token to be live is bounded (10 s, so a stop never waits on it longer); past it the renewal's promise resolves
`"publishing"` (`SourceOut.renewing`, both keepers): no new request is held for it, and each one held already keeps its
own 5 s for the token (P6.8b r4 M1), read against the generation the renewal belongs to now (a reload moves it); a
request has one hold bound in all, whatever it waits for (`mitm-server.ts`'s `held`). v0.26.1's source is
frozen in `test/fixtures/v0261/`: the old reader of the release gates (`claude-signin-old-reader.test.ts`) and a
VM-booting keeper for `SourceValues`' suites.


## Other subsystems

- **Inboxes** (`app/house-inboxes.ts`, plugin `src/plugins/inbox/`): host pollers, one per source, that hand new events to bots. Progress is saved
  before any chat or VM work. Everything that carries a decision goes through core's **inbox seams**
  (`app/inbox-seam.ts`, p5-design.md §3.7), whoever the consumer and the provider are (the `inbox` plugin through
  `ctx.inbox`, core's pollers and plugins' `inboxSources`):
  - **Kinds are described** in one closed form (`DescribedInboxSource`, `core/inbox-kinds.ts`): fields (strict),
    credential paths, the owner destination field, a messenger bot field, and the identity core fingerprints by
    (`{omit}` or `{botOf}`, byte-equal to the old `sourceIdentity`; `test/app/inbox-fingerprint.test.ts` pins them).
    Core describes every kind household.yaml has held (the Telegram one in `core/inbox-kinds/telegram.ts`); household.yaml's source
    schema is built from the same field schemas. `infra/inbox-pollers.ts` keeps an exhaustive registry of core's pollers.
  - **Providers** (`SourceProvider`: core's, `coreProviders`, or a plugin's contribution, called as its code by
    `PluginHost.inboxProviders`) are handed one inbox's source alone and its `alertScope` (never the install key). The
    seam validates `pollResultSchema` and masks every item (`ingestItem`) before the consumer sees it.
  - **Masking** (`app/inbox-masking.ts`) is idempotent by construction: at ingestion the raw text is masked as raw (a
    marker the source wrote is text like any other), then taken to the fixed point of the delivery mask, which splits
    on markers and masks each piece; so masking again (`remaskItem`, at every post and delivery) is a no-op on a kept
    item, and a cut to an item's length never halves a marker.
  - **The consumer side** (`list` of envelopes with core's fingerprint and availability, `audience`, `poll`, `lease`,
    `postItem`, `deliverItem`) checks the running workspace, core's own reader of the `inboxes` switch, the inbox
    (configured, enabled), the item's strict shape and, for a delivery, the audience (subscribed, not quiet, at the
    incarnation the config was taken with, still live); `Chat.deliverInbox` sets the sender (`trust: "guest"`),
    `relayed` and the frame. `ctx.inbox` exists only with the registry grant `inbox-delivery`, and its acting members
    refuse from disable step 1.
  - **Owner destinations** (`app/inbox-destinations.ts`): each inbox's destination (its kind's described field) is
    classified when the owner saves the inbox (the API answers how it is reached; refused or unresolvable, nothing is
    saved), adopted at every reload when no record stands (the upgrade, a hand edit), and at a poll attempt while
    unclassified. Core's pollers fetch through `ownedFetch` (`app/owned-fetch.ts`): only an origin the owner typed, at
    the address the screen checked (`OwnerDestinations.screen`), no redirect, no proxy; the seam screens before calling
    a provider, so an unavailable or moved destination stops the poll with the owner's words (bots get no address in a
    problem notice: `InboxDestinationError.botWords`). A plugin's `ctx.net.fetchOwned` (grant `owner-outbound`) reaches
    only its own kinds' enabled inboxes' destinations; within a provider's poll, only that inbox's record, judged at each
    request by the inbox as it stands (the seam hands the poll a binding, `CallRecord.ownedInbox`: none once the inbox is
    paused, removed, its source changed or its workspace stopped, and none once the call settled; a timer the call
    schedules through `ctx.timers`, nested ones too, carries that binding and ends with it: `CallRecord.boundBy`), and a "Test connection" draft's only within
    that call and by the draft's classification alone (`CallRecord.ownedDraft`). The owner's words of a refusal live in
    memory (the plugin's state keeps the bots'); after a restart the view says what the destination's record says now, or
    that the next check says why. A mailbox's server is screened before its provider runs (a draft's too, whoever provides
    the kind), and plugin Mail's program connects only to the address its run's screen pinned (`{ resource: "inbox" }`),
    checking TLS by the server's name.
  - **Incarnations** (`inbox_incarnations`, optional owner `inbox-host`, `infra/inbox-host-store.ts`; an older Household
    leaves its tables alone and still opens the database): an inbox's polling state (cursor, failures, backoff, queue)
    belongs to one generation of its id, handed out once (AUTOINCREMENT) when the owner makes it (`HouseInboxes.created`,
    inside the locked edit), when the owner saves one that has none (`saved`, before its pin), or when a config read
    names it with none live. A reload takes a read point just before it reads the config (`readPoint`: the mark and
    every live generation); each running entry it produces is bound to the generation that read could see
    (`setHouses`; one the reload gave itself is recorded on its read and holds across its passes), and a check goes by
    that binding alone and saves only to its own generation (`saveInboxState`, one conditional statement). Inbox
    events queued for bots record their generation in a side table (`inbox_message_generations`, keyed by message:
    core's `messages` is not altered); event ids hash the generation too, except a generation the upgrade seeded for an
    inbox that goes on (`legacy_ids`: the old ids, so nothing is posted again). A removal through Household retires at
    once (under the config's lock); every completed reload, the first after a restart too, retires the generations its
    config no longer names, only those at or below its mark, and sweeps destination records no generation stands for,
    but first reads the config as written now under its lock (`current`). Retiring touches no message: the mailboxes
    are told (`withdrawn` → `Delivery.withdrawAll`), and Delivery's one check `withdrawnNow` (generation not live,
    `rejected` in the store, or not for the bot by the config being applied: paused, unsubscribed, off; a reload hands
    Delivery its eligibility at its early pass, as its inboxes take the config, `Delivery.setEligible`) runs wherever a
    message (re)enters a queue: at the pick, when a refused send goes back to waiting, as a queue is taken up and after
    a VM restart. A message handed to the harness finishes and is kept as what happened. Events with no generation
    (queued before, or by an older Household after a downgrade) are judged by the old rules alone, by id and
    subscription, as v0.24 judges them; the config withdrawal passes take them out when their inbox goes, and a create
    through Household withdraws its id's unfinished ones. If the owner's steps fail, inboxes are unavailable with words
    (`inboxesProblem`, read once as the database opens): nothing is checked, saved or retired, nothing queued is judged
    (no generation check, no eligibility, no withdrawal pass), and their queued events are held
    (`Delivery.holdOrigin("inbox")`). A reload that turns the plugin on releases the `inbox` origin only after that same
    reload's early pass has applied the new eligibility and withdrawals (the daemon's `inboxRelease`: a release during
    `plugins.reconcile` is deferred to then; a reload that can't apply keeps holding), so an event the same edit
    unsubscribed, paused, quieted or removed is rejected, never typed. Checks wait with it: core admits none (the timer's,
    Check now) until that early pass (`HouseInboxes.gateChecks`), so nothing is posted or advanced by the config before.
    Who gets an event is core's audience, by the inbox's own config snapshot (`ctx.inbox.audience`: subscribed, admitted,
    a bot of the workspace there), never `ctx.houses` (the workspace as last placed): a subscriber still being placed is
    in it, its delivery refused by the channel until then and retried, never dropped.
  - **The consumer is the bundled plugin `src/plugins/inbox/`** (P5.6, p5-design.md §4.3): its loop (`scheduler.ts`:
    which inbox is due, each check's poll, the events' ids, the queue to post and deliver, notices, backoff, byte for
    byte what `HouseInboxes` kept), each inbox's state (`state.ts`, read through `ctx.kv`'s legacy prefix
    `house.inboxes.v1.`, which `ctx.kv` never writes: `LegacyGrant.kv.readOnly`), the journal (`journal.ts`, the tables
    `inbox_events`, `inbox_event_pets`, `inbox_event_search` adopted in place by its step 1, exact DDL), the bots' tools
    (`inbox_*`, `for: "bot"`, gated by the kept switch `inboxes`: `toolSwitch`), their section (`promptSwitch`, placed
    where core's stood, before other plugins' sections: `promptFirst`, so bots' instructions stay byte-identical), its
    status route (`/api/plugins/inbox/houses/:house/status`), and the http family's readers (`sources.ts`, on
    `ctx.net.fetchOwned` and `lib.xml`; `test/plugins/inbox-feed-equivalence.test.ts` holds them to P5.5's readers).
    Core keeps what the P5.5 guarantees hang on: `HouseInboxes` is the owner's side (incarnations, `applied`, the edit
    lock, `forgetBot`, the view, the test) and **admits each check** (`ctx.inbox.check(house, inbox, work)`: the same
    refusals and order as before; its records are what an edit stops and waits for, what a source change or removal
    aborts, what the consumer's end lets go). Within a check, and for its incarnation only, the plugin polls, saves
    (`ctx.inbox.save`: one conditional statement, only a state of the fingerprint the check was admitted with), posts
    and delivers (`{generation, delivery}`: the incarnation, and the mode the event was received under). Envelopes
    carry the bound `generation`, and a fingerprint of `null` for a kind no one describes. Core keeps describing every
    kind household.yaml has held (`KNOWN_INBOX_KINDS`: config, masking, redaction, fingerprint, destination whatever is
    on), reads no kind itself since P5.9 (`CORE_INBOX_KINDS` is empty: telegram-bot the Telegram plugin's since P5.7, imap
    and pop3 plugin Mail's since P5.9), and keeps any other
    kind as written (`configInboxSchema`), so an inbox whose plugin is off stays in the parsed config and `applied()`
    never retires it. "Check now" keeps core's path and answer and runs the plugin's `inboxes.checkNow` (409 off). Off
    or failed: nothing checked (each inbox says so: `status.off`), its locks let go, its origin held, nothing retired;
    from the first step of a disable, a poll that resolves is refused before anything is journaled, and the journal
    rows of a check follow its state's save. An inbox whose source no provider reads now (its plugin off, or settings
    its provider no longer takes) says so in `status.unavailable` (a kind of a plugin installed but off names it: "it needs
    plugin Telegram, which is off", `InboxSeam` `needs`), its kind and counts kept; with settings its provider
    does not take, core's fingerprint does not count (`InboxSeam.fingerprinted`; the envelope's is null), so what is
    kept is read as it is for counts and for the edit guard (`assertChange`: any source change refused while events wait). A messenger bot's lock is
    leased per provider activation: a new activation waits for a fresh grant; an unavailable source takes none.
    A plugin's `fetchOwned` rejects with `OwnedRequestError` (`refused`, and the owner's `words`): core words it for
    bots. A deleted bot's audience rows go at its deletion, core's (`infra/inbox-journal-rows.ts`, the one module
    exempt from P3.6 for it and the upgrade's one-time migrations): releases through v0.25 read them by name. Deletion
    discovery (`botsWithRecords`, `hasBotRecords`) finds a bot by its audience rows too, joined to their events'
    workspace, whatever the plugin is doing.
- **Scheduled tasks** are the bundled plugin `src/plugins/cron/` (P5.4, p5-design.md §4.2), on by default: its store
  over `ctx.storage` (`cron_jobs`, `cron_runs`, `cron_events`, adopted in place by its step 1 with the exact DDL of core's
  history, the dropped trigger never made again; step 2 adds `cron_jobs.target`), its scheduler on `ctx.timers` (a tick a
  second, started in `turns.afterDrain`, never `activate`), its tools (`cron_*`, `for: "bot"`), its prompt section, its
  skill (`household-schedule`, a legacy name), its owner routes (`…/pets/:p/plugins/cron/tasks`, each run with its
  `outcome` in words and `paused: "switch"` while the workspace's switch is off; the old `…/crons` paths aliased for one
  release, `LegacyGrant.botRoutes`). `LEGACY_GRANTS.cron` gives it the tables and their indexes, the key
  `cron.timezone` (the zone last planned in), the skill name, the origin `cron`, the registry grant `bot-turns`,
  `adoptFrom` and `botRows`. Its rows are ones releases through v0.24.0 read by name, so they are the records' too
  (`LegacyGrant.botRows`, infra/legacy-bot-rows.ts): `SqliteStore.forgetBot` deletes a deleted bot's tasks, runs and
  events at once, whether the plugin is on, off, failed or never activated, and `botsWithRecords`/`hasBotRecords` count
  them (the parent table on its own: a missing dependent's table keeps a deletion of a bot with rows waiting, in
  words, rather than leave rows), so no deletion misses them and none is left pending; the plugin keeps no `botData`. A task stores the turn target core issued for its bot (`ctx.turns.target`
  of the caller handle, or of the route bot handle for a task the owner makes); in `turns.afterDrain` it takes over each
  bot's rows without one (`adopt`, after the drain of deleted bots' data), re-plans if the zone changed (a task already
  due keeps its time: the catch-up fires it, its next occurrence then in the new zone), reconciles its runs and starts
  the scheduler, whose first tick is the catch-up. At each reload the host's adoption pass (`PluginHost.adoptTargetless`,
  after that reload's deletions, the config applied) calls its `turns.adopt` when rows without a target of a bot with
  scheduled tasks remain (a bot put back); `ctx.turns.adopt` works there too. As it is turned off and at a stop the host
  calls its `turns.beforeOff`, which reconciles its runs, only while the plugin is active: a run whose message ended
  while Scheduled tasks was off or failed stays unfinished in the tables, and a release through v0.24.0 would take it as
  still running (skipping its task's later times) until the plugin is on again. Each tick reconciles once a minute, then asks
  `ready(target)` of each task due: `waiting` leaves it due (fired once, late, when it may), `gone` leaves it too, said
  once. Firing is one `ctx.storage.transaction`: the run row, `ctx.turns.schedule` (joined, admitted after commit), the
  job's update; at most one unfinished run of a recurring task, missed occurrences coalesced, a dispatched task never
  rerun. Its queries are scoped to the caller's bot or the route's (the honest-plugin line, T26). The workspace switch
  `cron` (the plugin's own) gates its tools and section, and core's `turnBot` reads the switch of the plugin that owns
  origin `cron` (`PluginHost.originSwitchOn`): off, that workspace's tasks are `waiting` (a turn already queued still
  goes: the switch stops new firings only). `turnBot` also waits until what the bot had been given before a restart is
  settled (`Delivery.recoverySettled`), so a start's speed never decides a catch-up. Its owner routes answer a bot's own
  path only (a sideworker's is 404; `PluginRoute.helpers: "parent"` is memory's way to share), each bound to the bot's
  incarnation as the request is recognised, before any await (`PluginHost.botIncarnation`), checked again once the config
  is read and at dispatch. Adoption (`Turns.adopt`) issues a target only for a bot's live incarnation whose name the
  daemon's checks clear (`nameInUse`: no unfinished deletion, helper or other's home); it never makes an identity, so a
  name put back while a deletion of it is unfinished is taken over by the adoption pass after that deletion. While the
  plugin is not on with unfinished runs in its tables (`LegacyGrant.unfinished`), status and `house doctor` say to turn
  it on before going back to an older release (`PluginHost.downgradeWarnings`): the owner turns it on and checks that it
  activated (`house plugin ls`) before downgrading, which is no guarantee Household gives by itself. What a firing task's block
  means is core's line (`TASK_FRAME_MEANING`), said while that plugin runs (`PluginHost.originActive`,
  `PromptContext.scheduledTasks`). Schedules are read by `infra/schedule.ts` only (cron-parser, pinned exactly): the
  plugin through `lib.schedule`, `Lifecycles` directly (p5-design.md §3.5). cron-parser asks for its zone maths, `luxon`,
  under a range (`^3.7.2`); the root `package.json` holds it to one exact version with `overrides` (in `bun.lock` too),
  so `lib.schedule`'s answers change only with a deliberate bump of either. `lib.carriesHouseholdTag` and
  `lib.tagFreeJson` give it core's tag guard for a task's name and body and for what a bot reads back.
- **Scheduled turns** (`app/turns.ts`, `infra/scheduled-turns.ts`, `infra/turn-targets.ts`, `infra/after-commit.ts`;
  p5-design.md §3.4): what core keeps of a scheduled turn whoever schedules it. `AfterCommit` is the connection's queue
  of work that waits for a commit: status changes, deletions, scheduled turns and every plugin's
  `ctx.storage.transaction` run through it (nested ones are savepoints of the outermost), and what they deferred runs
  once the outermost commits, in order, at most once, never on a rollback. `ScheduledTurns` writes a turn's message with
  core's `household-task` frame (`taskPrompt`; what the frame means is core's prompt line, `TASK_FRAME_MEANING`) in the
  caller's transaction, admits it after commit, and tells the origin's listeners each status change and agent event
  (Delivery's `turnEvent`) after commit, a listener's throw never rolling a change back; `status()` is the truth.
  `Turns` adds who may get one: `ready` is the daemon's one predicate (`turnBot`: configured with scheduled tasks,
  placed, enabled, not suspended or held, its name active; "configured" read from household.yaml, so before the first
  reload a configured bot is `waiting`, not `gone`) and `waiting` while the origin is held. A task id must be plain
  (`[A-Za-z0-9_.:-]{1,200}`), and `block` escapes every attribute value core-wide, so nothing ends the frame's tag. For plugins
  (registry grant `bot-turns`, the registry's origin), `ctx.turns` (`PluginHost.turnsOf`) issues **turn targets**:
  opaque rows of `turn_targets` (owner `plugin-host`, one per plugin, bot and incarnation, idempotent by its unique
  index), made only from a bot's caller handle or a route bot handle through `vouch`; `ready`, `schedule` and `status`
  take a target issued in this activation (by identity) or its id, and a row of another plugin, a bot without
  scheduled tasks or an incarnation no longer live is `gone`. `adopt` (rows from before targets, named by
  `LegacyGrant.adoptFrom`, read only, scheduled rows only) works inside the plugin's `turns.afterDrain` call alone (its call record, which
  its continuations carry: not a timer firing while it awaits); the host calls that after
  the drain of deleted bots' data and before the origin's release and registration, under the activation's time (a
  throw fails the plugin, the hold kept). `target`, `adopt` and `schedule` refuse from disable step 1. A bot's deletion
  removes its targets (`forgetBot`, of the deleted incarnation), and the start sweeps those of incarnations no longer live (dormant ones kept).
  What the agents do with a scheduled turn while no one listens for its origin (its plugin off, failed, not on yet) is
  kept, bounded and cut as a `TurnEvent` carries it, in plugin-host's `turn_events_kept` (and, while some wait to be
  told, new ones behind them), each told and taken out in one transaction (a listener that throws stops the replay,
  that event and the rest kept, and fails the activation, its origin held, so nothing waits behind them while it runs),
  and told to the plugin as it
  comes on, after its drain and before its `turns.afterDrain` (`ScheduledTurns.replay`).
  `ctx.household.timezone()` and `onTimezone` (no grant) give the applied zone, told once per change
  (`PluginHost.timezoneChanged` at each reload).
- **Sideworkers** (`app/sideworkers.ts`): bots a bot starts, kept in the database rather than household.yaml (they
  survive restarts) and added at every reload, with their own VM and private home and the parent's home mounted. In a
  git repository each gets its own worktree by default (`app/sideworker-workspace.ts`).
  Same-workspace messages go through `app/house-messages.ts`.
- **Scouts** (`app/scouts.ts`, `core/scouts.ts`, `app/wiring/scouts.ts`): one standard scout. `scout_spawn` takes the task,
  `network` (`scoutNetworkOf`: "open" is `*:443` and `*:80`; a list of up to 32 names, `name:port` or `*.domain`; every
  entry `reach: "public"`; "all-ports" only on the owner's start), `secrets` (workspace secret names, each eligible by
  `ScoutSecretAccess.eligible`) and `values`; earlier releases' arguments are refused in words. The Run card
  (`runCard`) shows the whole decision, built from the task with every value masked in it first (a value in a host or
  a value's name is refused), so the card, its stored copy (`announcement.text`) and its rewrites hold none; the run
  keeps the decision in memory as its `ScoutDecision`: the entries, the harness's
  provider targets (`ScoutDeps.harness`), each secret frozen to its usable hosts (`usableHosts` of the run's entries and
  providers) with its binding, the values' names, sizes and digest, the harness, key, model, size, image and place.
  `recheck`/`authority` compare it with the config, the record, the opt-ins, the harness and image, the bot's admission
  and incarnation and the place after every wait of the start; any difference ends the run ("something you approved
  changed"). Every placement (`expanded` → `placeable`) drops a secret no longer allowed and ends a run whose secret was
  rebound; `agents.ts` `stillBound` and `keys.ts` `petKeys` (which checks a placed secret's `binding` against the
  secret it looks up by name) hold the same without the service. The subject (`agentSubjects`) is the run's entries and
  the providers, every one public; grants come on top, pinned. Values go in after the VM is up, through its exec on
  stdin (`scoutValueCommand`), into a tmpfs at `/run/household/secrets`, the decision rechecked after each one;
  nothing of them is in create arguments, a host file or a record. The owner's own run (`byOwner`, `ownerSpawn`) has no
  calling bot: the bot its thread opens beside is told nothing (`toParent`), can't act as its caller (`parent`), and the
  scout's `secret_ask` goes to the owner (`onOwnerAsk` → `ScoutSecretRequests.ask`); a delivery of the owner's value that
  fails ends the request (the scout told), and `parent_send` is refused. The record keeps each secret's
  hosts as approved (`secretHosts`, marked `dropped` once taken away) for the owner's views. A scout's VM mounts its run's empty home and Household's scout skill alone, read-only
  (`SCOUT_SKILLS`, `src/scout-skills/household-scout-run`; `pet-plane.ts` refuses to make one without it), never the
  workspace's skills. It boots its harness's standard scout image (`household-scout-<harness>`), never the harness's:
  the card's image is the runtime's own resolution (`ScoutDeps.image` → `PetPlane.scoutImage` →
  `ContainerRuntime.scoutImageSource`, once per image and process: a release's scout-lock config digest, whole, its
  identity, with the same pin's manifest digest beside it for the owner to read (`ScoutImage.manifest`: cards and `house
  scout status` show it, as `house images`, doctor and msb do; never what anything is checked by), or
  `built: "checkout"` with no digest claimed; `app/scout-image.ts` `scoutImageOf` reads the embedded scout lock for a
  runtime that can't say). After Run and before anything is placed, `ScoutDeps.imageReady` makes that image ready off
  the reload queue (`app/scout-images.ts` `ScoutImageReadiness`, keyed by `scoutImageKey`: the image, release and digest
  the card froze; `PetPlane.prepareScoutImage` → `MicrosandboxRuntime.prepareScoutImage`: a held pin only inspected, a
  cold one pulled by digest, a checkout's built from `src/scout-image` `FROM` the harness image as resolved,
  `--build-arg AGENT_IMAGE`; a pin is pulled or the run fails, never built around). The production runtime gets its resolver and folder in `app/runtime-services.ts`
  (`microvmRuntime`: `scoutImageSources`, `scoutImageContext`), the same functions `house images` and doctor read.
  Runs waiting for one key share one preparation, each on its own signal (its run's end, via `Scouts.controls`); the
  last waiter leaving aborts it (msb's pull killed, no further try; a checkout's build, export and import on that
  signal too, never a bot's build), and the daemon's stop drains it (`ScoutImageReadiness.stop` after `Scouts.stop`).
  The daemon prefetches each scouts-on workspace's image after each reload, once per key per process (a waiter until
  the stop, so a run cancelled meanwhile doesn't stop it). Until it is placed, an approved run's record still says
  `waiting_approval` (v0.28 reads it); `Scouts.live` adds `stage: "preparing"` (and why a start failed) to the owner's
  views, the resources view and its bot's `scout_status`, and its launch card says how it goes (`announce`) until its
  thread is there: its edits one at a time (`cardEdit`, the thread link among them), and every end before the thread
  (a cancel, a change of what was approved, a failure) its last word, the specific reason kept (`cardsFinal`). What was made ready must be the image approved (`sameScoutImage`: a pin by its
  config digest, a build only as built here), checked again in the reload: `PetPlane.vm` takes the prepared image
  (`Pet.scout.prepared`) and never prepares, pulls or builds for a scout; right before the create, a bounded
  `inspectImage` (never a pull, `--pull never`) refuses one gone or of other bytes (`ScoutImageMissing`, outcome
  `image-missing`). A create that fails is that scout's alone (`ScoutCreateFailed`, `create-failed`): its unfinished VM
  removed on its lineage, the reload going on; a bot's create failure is still the reload's. A look that gets no answer
  in time is `unknown` (`create-failed`), never "gone". The daemon hands every scout placement failure to
  `Scouts.placementFailed`: a failure of its initial placement (the launch its start waits for, `placing`) ends it after
  that launch returns, with no task; any later one (even while its start still waits, say on its "starts on the task"
  notice) marks it `lost` at once, so its task is never queued and its gate never opens, and ends it outside the reload
  job that said so (its cleanup asks for a reload of its own), said on its card, its launch card and in its thread
  (that notice started with its place taken while still placed; the end never waits for the messenger; a second report
  of the loss is ignored; an end whose write failed is retried by the tick). A scout's VM boots once
  (`PetPlane.onScoutMakeGate` ← `Scouts.mayMake`: `makeable` from the moment its launch is published, whichever reload
  reads it, until the first reload that makes it, `vmMade`, or fails to place it; a reload that skipped it leaves it).
  Any later reload that would boot it again (gone, made anew, a cold `stopped` VM started, a launch change restarting
  it) boots nothing, touches nothing, and fails it with `ScoutVmGone` (`vm-gone` when it is not there, `vm-lost` when
  its end removes it), so a run never goes on in a blank VM without its values and session; a running or paused one is
  adopted as ever, and one this process stopped and kept itself (`keptStopped`: its bot unavailable, say) starts again
  with its bot, as `docs/bots.md` promises. Its in-memory values do not survive that stop, so the resume is made
  honest. The plane reports the hold's stop once it is confirmed (`PetPlane.onStoppedKept` → `Scouts.vmStopped`),
  which records what it lost: a new boot (a write begun before completes as not there, never given), the names of the
  data in its memory since the last one, and each secret given or on its way (its delivery uncertain), moved to
  `lost` (kept in the run's history) as a new instance of the request. A card, an escalation, its timer, its reservation
  or a failure of the old instance decides nothing of the one asked again; a value written after the stop goes into
  the VM started again and stays. The plane reports the start the moment it succeeds (`onScoutStartedAgain`), and
  the daemon tells it after every reload, for every placed scout (`restartTold`, never a reload's failure): the scout
  and its thread, each until it has taken it and then never again, by name only, masked by the run's values (so is
  every log line of a run, `logRun`; a name asked for is refused when it holds one, and one that does is not offered
  to be asked again). `secret_ask` asks for a lost one again; a loss that could not be written is said so, and written
  first by the next `secret_ask`. After every await of its start past its launch, readiness included, a run ended or lost stops
  there (`gone`), so no late line covers why it ended; an ended run's launch card takes no edit but `markEnded`'s own,
  and `markEnded` clears `lost`, `cardsFinal` and `makeable` for every path that ends a run. A scout whose
  placement failed is not in the reload's adoption pass (`Delivery.adopt`): it has no screen, so no "waiting in the
  terminal" notice. The launch card's last word is a failed start or a lost VM even once it links to the thread
  (`announce(…, linked)`), and an ended run's card never gets "spawned". The closing notice says whether its VM was
  removed, was gone already, or never was, and no more than that it was removed if it had one for a run this process
  did not start (`closingWords`; the daemon marks each scout a reload made, `vmMade`). A scout's VM has
  no Docker disk (label `household.disk=none`: no disk in monitoring or in `deleteVm`), no guest services and no setup
  or on-start exec (`ContainerSpec.noGuestServices`, `noEnvironmentPhases`; the trust setup and the skill links still
  run); its image carries `/work`. Its environment adds `HTTP_PROXY`/`http_proxy` (bots' stays as it was). Its task goes
  through the send gate (`Delivery.gateSend` before it can be placed, `openSend` with its task first, then what was
  kept, a repeat of one kept (same ref) kept once, at most `GATE_MAX`, past which one is dropped, logged and said back (`dropped`: a message its calling bot passed is told to it); `dropSend`
  when it ends without it): the gate orders delivery and approves nothing. Its
  messages reach the calling bot only after the owner passes them; text is masked for its values first. Earlier releases' scouts are inert: the frozen
  reader (`infra/legacy-scout-config.ts`) parses their sections and `House.legacyScouts` carries names and counts only;
  `app/old-scouts.ts` lists them (`/api/scouts-legacy`) and keeps the one-time notice (KV `scouts.legacy-notice.v1`);
  run rows from before are kept as read, and new rows carry a v0.28-readable `definition` and `capabilities: []`.
- **Routines** (`core/routines.ts`, `app/routines.ts`, `app/routine-routes.ts`, `cli/routines.ts`, scouts phase 2): saved
  scout briefs. A routine grants nothing: `Scouts.routineRun` resolves it in the caller's workspace, only for a caller
  listed on it as its current incarnation (`Routines.forCaller`), parses the slot values strictly (`parseParams`: exact
  keys, typed domains, exact decimals, dates counted from `todayIn` the Household timezone, text refused with a line
  break before anything is cleaned), renders the task in one pass and calls `spawnAs` with the very arguments a
  `scout_spawn` would take (the routine reference kept apart from them): every refusal, the Run card, its freeze and
  rechecks are the spawn's. **Private end to end:** a routine's run (and the owner's start of one) works in the bot's
  private place only (`ScoutDeps.privatePlace` → `Chat.privatePlace`: its home when that is a private chat, else the
  web chat), never a place the bot names; `authority` rechecks that the place is still that private place; every card
  `ask` puts in the bot's name for a run with `fromRoutine` goes through private admission. A refusal over a routine's
  secret never names it to the bot (the owner's log and views do). The task, the card and the owner's preview come from
  one rendering (`maskedTask`/`previewTask`: hidden characters out, each value masked as given and as cleaned; a value
  in the routine's name refused). The card gains `routineLine` (Household's fixed label, the name and revision only) and
  is checked whole as composed with room for a channel's split reference (`showsWithReference`). The run records
  `fromRoutine` (id, name, revision: no slot values), never the legacy `routine` flag. Records: KV
  `scouts.routines.v1.<workspace>` and `scouts.routine-drafts.v1.<workspace>`, strict zod, each bound to the workspace's
  revision (`SourceAccounts.revision`; another revision reads as none and `follow` removes it and closes that
  workspace's Save cards, on every config write, reload and stopped CLI edit; a stopped creation forgets the name's
  records first), bots listed by incarnation (`PET_NAME_PATTERN`) and never re-bound by name except by an explicit
  owner or draft list; an unreadable record offers nothing and refuses edits. The `routines` `BotScopes` hook takes the
  deleted incarnation off every routine (moving its revision) and drops its drafts and those listing it. A bot's
  `routine_draft` is a draft with a fresh id, built from one revision of its target (id and revision carried through the
  run lookup), keeping the routine's members as stored unless it names bots, with a Save card in its private place
  (`OwnerCard.act`); the card and the admin's review compare members by incarnation. `Routines.save` compares the pending
  draft, its target by id and revision (or the name still free) and its members (kept as stored, or current), and
  consumes it with the routine's write in one transaction; a change to a routine voids drafts based on it
  (`voidStale`). A bot learns nothing of a routine it is not listed on (a draft for a new name is told no reason).
  `draftSource` copies defaults only from the caller's own successful run (`Scouts.parent`), never its task, data or a
  secret no longer eligible. The owner's start (`POST …/routines/:name/start`) is bound to the routine's id, revision and
  private place as previewed, resolved by the server at submission, and recorded the same way; one that changes the
  secrets or size is a manual run. Writes need the daemon (the CLI goes through `/api`).
- **Previews** (`app/previews.ts`, `infra/preview-gateway.ts`): after owner approval, a separate temporary HTTP origin
  that bridges to one port in the bot's VM; never persisted across restarts. Core's owner-request kind `preview`: the
  bots' tools, prompt section and skill are the bundled plugin `preview`'s (`src/plugins/preview/`), through
  `ctx.ownerRequests.preview`; the owner's routes (`/api/houses/:h/pets/:p/previews`, the Previews page,
  `house bot previews`) stay core's and work with the plugin off. A reload reconciles previews twice: as it cancels
  what its config ends, and again once it has published that config (each preview is held to the settings it was shown
  with, so one approved during placement never outlives the reload). Each pass counts what it closes per workspace; the
  reload job adds them up (`jobPreviewsClosed`) and the features route reports that job's count.
- **Memory** (`app/memory.ts`), **skills** (`infra/house-skills.ts`), **instructions** (`infra/pet-instructions.ts`),
  **volumes** (`app/volumes.ts`), **lifecycle restarts** (`app/lifecycle.ts`), **monitoring** (`app/monitoring.ts`).
- **Backup** (`app/export.ts`, `app/import.ts`, `app/backup.ts`): one private `.tar.gz` with the config, a database
  snapshot, Household's CA and the bots' homes, enough to move to a new machine. Data contributors (today the
  credential sources) declare what of theirs it carries (`core/backup-data.ts`); what a restore can't use is parked in
  the state dir (`app/parked.ts`), never dropped; the owner lists, restores or removes it through `/api/parked` (the
  admin's Backup page and `house parked`, which runs the same functions itself while the daemon is stopped). One backup or restore at a time: `infra/backup-lock.ts` (a lock with a
  nonce and a heartbeat, taken before the daemon is probed; a daemon checks it right after binding its socket). The
  state dir's two locks are taken in one order everywhere, the daemon's (`infra/instance-lock.ts`, `daemon.lock`) first,
  then the backup lock, and given up in reverse (`app/backup-guard.ts`): a daemon takes its lock, then reads the backup
  lock (giving its own up when that refuses the start); an import and `--abandon` take both; an export and `house
  parked` take both with Household stopped, and only the backup lock (daemon mode) when a daemon holds its lock, which
  then must answer (one still starting refuses them). Both locks share their machinery (`infra/takeover-lock.ts`): made
  whole and exclusively, a stale one written over in one rename under a nonce mutex while it is the very text judged
  stale, rewritten or released by nonce, a dead taker's mutex cleared by one clearer; each lock judges staleness and
  words its refusals. The
  freezer records every VM a backup pauses before it pauses it, so a pause never sticks
  (`app/backup-guard.ts`). An import records its phase; one cut off midway blocks the start until it is run again or
  `house import --abandon`. While a target (a home, a workspace's skills) is copied it is held (`app/backup-holds.ts`):
  marked first, so a launch, stop, spawn or deletion that would touch it lapses instead of waiting on the reload queue;
  its lock taken; lifecycle calls and commands in its writers drained; delivery to them paused; every VM whose mounts
  write it (msb's records, overlap by path) frozen and recorded; the copy made by the daemon into its own staging and
  streamed to the export (`/backup/save`); then re-checked and resumed. A command into a frozen VM, or one that ran
  across a freeze, is `frozen` (infra/freezes.ts), never a failure. Without a daemon the export holds by itself; a VM
  started and stopped by hand within one copy is then not seen (documented). A hold that lands between a relaunch's stop and its start leaves
  the bot stopped through the copy; the reload after the hold (one per hold, only when something lapsed) starts it.

## Instructions and built-in skills

`core/prompts.ts` builds each role's system prompt (bot, sideworker, scout) from the workspace's features. It keeps
what a harness needs on every turn and every safety rule. Ways of doing something are built-in skills in
`builtin-skills/` (see its [README](../src/builtin-skills/README.md)), and plugins' skills in their folders
(`household.guest.skills`, grant `guest-skills`). Core copies its own and each active plugin's into one folder in the
state folder (`app/skills-assembly.ts`, `infra/skill-copy.ts`: regular single-linked files only, a plugin's checked by
`core/skill-rules.ts`), at each reload before placement, and replaces or removes a skill by renaming it aside, deleted
only at the next build, so even a reader holding it open reads it whole. That folder is mounted read-only into every
VM whose harness has a skills directory and linked into the workspace's skills as `household-<name>`. A failed build
never fails a start. VMs mount the folder only while it holds every one of core's skills with its digest and nothing
of a plugin turned off; otherwise they get Household's own skills alone. Bots and owners cannot edit them; change them
in the repository. Calling details of a tool belong in its MCP description.

## Config, state and migrations

- **Config**: `household.yaml` in `HOUSEHOLD_CONFIG_DIR` (default `~/.config/household`). It is the source of truth and
  holds keys and bot tokens, so it is always written with mode 600. `ConfigStore` edits it through the `yaml`
  Document API (comments and order survive), one edit at a time under a lock file, written to a temp file and renamed
  over. The shape is zod (`infra/config-schema.ts`), a channel's own fields its kind's (`ChannelKindSpec.schema`);
  checks that need the adapters (harness, model, key, host capacity, owners) are `configCheck` in `app/kinds.ts`.
  What keeps one workspace from applying is never a reason to refuse the file (`workspaceProblems`): the daemon pauses
  that workspace, and an edit that adds such a problem is refused with the check's own words.
  What only an adapter or a registry can read is opaque to the schema, so a build without it still reads the file: a
  key's `provider` (any name; `keyFor` makes a key no harness takes unavailable, so its value goes nowhere), an owner's
  platform (any name; one without a `PlatformSpec` is kept, matches nobody and pauses nothing), a workspace's
  `features` (a record of switches: `HOUSE_FEATURES` registers the names and defaults, any other is kept and ignored),
  and `plugins` (top level and per workspace: maps core reads nothing in, reserved for `plugins.<id>`). `configWarnings`
  in `app/kinds.ts` says what is kept unused (the reload's warnings, `house doctor`). Saving still refuses such a
  provider, platform or feature with the words it always had (`ConfigStore`'s `providerOf`, `ownerOf`, the strict
  `houseFeatureSettingsSchema`); an edit keeps what it does not touch, comments included.
- **State**: `HOUSEHOLD_STATE_DIR` (default `~/.local/state/household`): the socket, `household.db` (SQLite in WAL mode;
  the history process only reads it), `events.jsonl` (rotating), gateway ports and secrets, TLS, bot homes, workspace skills,
  `metrics.db`.
- **Spawned agents' records**: every sideworker and scout run has one row in the table `agents` (core's first own
  migration moved them out of the key-value records `sideworkers.v1` and `scouts.runs.v1`). Core reads its envelope
  (`core/agent-records.ts`: the agent's own id, never an incarnation; workspace, name, role, its bot, the incarnations
  recorded at its spawn; its state, resources and launch, projected from the role's data on every write); the role
  keeps its own data in `data`, which core never reads. Sideworkers and Scouts keep their records in memory and write
  each change first, a batch in one transaction (a worker's admission: its record, its name history and its
  incarnation together). What a workspace's budget counts besides its configured bots is one function,
  `workspaceAllocations` (the records, then the bots' VMs as they run), given to every reader: `ConfigStore` (at
  construction: a save's budget and name checks), both services' admissions, `workspace_resources` and the admin.
- **Migrations**: three stores, each versioned. The database's shared schema history (`SCHEMA_HISTORY` in
  `infra/sqlite-schema.ts`, `PRAGMA user_version`) is frozen: a test pins each step's hash. Its last step made
  `owner_versions`; from there each owner of tables has its own ordered list and version (`infra/migration-registry.ts`):
  Household's core in `CORE_MIGRATIONS` (append new schema changes there), each plugin later. The frozen steps call
  only what is pinned with them: frozen copies of the core helpers they used live in `sqlite-schema.ts`. Steps are
  synchronous, and a function step gets a handle (`StepDatabase`) that stops working when it returns, never the
  connection. A step's SQL may not open or end a transaction (no BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT or RELEASE,
  no ROLLBACK conflict clause), and once SQLite has rolled the transaction back under a step nothing more is written
  and no version is stamped. An owner's pending steps run in one `BEGIN IMMEDIATE` transaction that reads its version, runs them and
  records the new version (each history step likewise), so two connections opening the database at once never run a
  step twice; the store waits for another opener's lock only while it migrates. An owner whose data is newer than the code, or whose upgrade fails, is left as it is, and the database
  still opens (`SqliteStore.dataProblems`, shown by `house status` and `house doctor`); only the core is required
  (newer or failing, the database does not open), and required owners come first. Config migrations
  (`infra/config-migrations.ts`) and state migrations (`app/migrations.ts`) share one append-only id sequence. They
  are not split per owner yet: household.yaml has one `version`, shared with the state migrations' record
  (`household.migrations.v1`), so splitting the config would split those too; and a per-owner version map in the
  YAML would itself be a config change with nothing to use it, since no plugin owns a config section yet. When one
  does, its version belongs inside its own `plugins.<id>` section (opaque to the core), migrated by the plugin host
  when the plugin is turned on. Before
  migrating, the daemon copies the config and database aside; a migration is never undone. To go back, stop the
  daemon and run `house migrate restore <backup>` (`house migrate backups` lists them). A store newer than the code
  is refused.
- **Paired snapshots** (pairs-design-v3): every copy of the config and the database together (export, migration
  backups) is taken by `snapshotPair` (`infra/pair-snapshot.ts`): the config's write count, its bytes, `VACUUM INTO`,
  its bytes, the count, in that order, retried while they differ, with no lock held. The count
  (`infra/config-count.ts`) is one strict, monotonic counter bumped before every config write, import and restore
  included; only a missing count file is 0. Archives carry the pair's digests in `manifest.pair` (checked by import
  before any change); migration folders carry `pair.json`, written last, the folder renamed from `.<name>.partial`.
  `house migrate restore` (`app/migrate-restore.ts`) backs up what it replaces (`pre-restore-*`), writes
  `migrate-restore.json` in the state dir, installs the backup's verified pair file by file, and removes the marker
  last; a rerun installs the same pair, `--abandon` rewrites the marker to name the pre-restore pair and installs that.
  While the marker is there, start, export, import, `migrate apply` and inspection, and `house parked` refuse
  (`refuseOnRestoreMarker`), and status and doctor say so before reading either store.
- **CLI writes** (pairs-design-v3 §5, `app/config-writes.ts` `editOrRoute`): a `house` command that changes household.yaml
  takes the daemon's lock first (holder `cli`, another command waited for 5 s). Held by a running Household: the
  command goes once through its existing `/api` route (`callControlOnce`: bounded, the answer's envelope checked; an
  unclear outcome is `UnknownOutcome`, never replayed nor done locally); a command with no such route is refused in
  words. Otherwise it changes the config under the lock (refused while a restore is marked or a backup runs) through a
  store whose `WriteGate` (`LockGate`) admits writes only while the lock is held, for that config, until the command's
  scope ends (admitted writes drained first). The CLI's default store is `DENY_WRITES`. `ConfigStore.onCreate` checks
  every creation of a workspace in its own edit (G2's records: the daemon's and the CLI's stores each register theirs).
- **Version**: one, `version` in `package.json`. A release is a `vX.Y.Z` tag matching it
  (`.github/workflows/release.yml`).
- **A release whose images job refuses an existing tag.** Rerunning a release (failed jobs or all of them), or
  running `images.yml` again for the same tag at the same commit, keeps what is there: those images are attested at
  that commit. It refuses a `household-agent-*:<tag>` tag that is not: one pushed from another commit (the tag moved, a
  dry run at another commit), by an older workflow without attestations, or by hand; and a `<tag>-<arch>` tag attested
  at another commit, or whose attestations cannot be listed or verified at that commit (one GitHub confirms has no
  attestation at all is simply built over; a lookup that fails stops the run, so rerun it). Then
  either bump the patch version and tag again (the safe way: nothing published is touched), or, only when no release
  of that tag was ever published and nothing installed can have pulled it, delete those tags (and their per-arch
  tags) from the GHCR packages by hand and run again. Never delete a tag or an untagged manifest of a published
  release: installed Households pull it by digest.

## Logs

`events.jsonl` in the state directory is Household's log: daemon, harness and network lines, rotated at 32 MiB with
three old files kept (`EVENT_LOG_ROTATION` in `infra/event-log.ts`, written by `infra/log-files.ts`), read by `app/household-log.ts` (`house logs`, the admin's Logs). VM logs
(setup, on-start, Docker, kernel) are read from the guest on demand (`app/pet-logs.ts`).

`EventLog` (`infra/event-log.ts`) serializes whatever it is given, agent events included, without filtering. So the
caller redacts first: key and secret values, bot and session tokens, sign-in codes, authorization headers, and any
raw text the owner's secret guard held back never reach `events.info`, `events.error` or an event's fields. Scout
events are masked (`app/scout-redaction.ts`) inside `Delivery`, before it logs them.

## Extension points

| To add | Implement | Register |
|---|---|---|
| A harness | a bundled plugin in `src/plugins/<id>/` with the grant `harness`: its manifest's `provides.harnesses` (wire, image, `reservedEnv`, `envNames`, `files`, `placeholders`), `describe` (the declaration) and `activate` (the driver), its guest files in `image/` (local harness plugins wait for step 8) | `bundledPlugins()` in `app/plugins.ts`; release image in `.github/workflows/images.yml` (its `context`; CI pins its digests in the release's image lock), and its standard scout image (`IMAGES`, `SCOUT_IMAGES` and the scout matrices' `harness-files` and `harness-version`) |
| A sign-in (a key-target credential source) | a bundled plugin in `src/plugins/<id>/` providing the source with sign-in VMs (`utility`, a harness's locked image), its flow and keeper on core's store (`ctx.signins`) | its shipped facts in `LEGACY_GRANTS` (`app/plugins.ts`); the harness that accepts it declares a `SourceUse` |
| A messenger or channel kind | `Channel`, `ChannelKindSpec` (its `schema` reads its channels' own fields), `PlatformSpec` in `channel-adapters/<name>/` | `KINDS`, `PLATFORM_SPECS` in `app/kinds.ts`; its `MessengerContribution` in `openChannels` (`app/channels.ts`); `app/channel-fields.ts` |
| A bot tool | `McpTool<PetIdentity>` in an `app/*-tools.ts` module | a `ToolProvider` in `toolProviders` in `app/daemon.ts` (its `feature` if a workspace feature switches it) |
| A VM runtime | `ContainerRuntime` in `infra/runtime.ts` | `app/runtime-services.ts` |
| An inbox source | a `DescribedInboxSource` and a `Poller` handler (core's), or a plugin's `inboxSources` (grant `inbox-source`) | core's: the kind in `core/inbox-kinds.ts`, the registry in `infra/inbox-pollers.ts`; a plugin's: `provides.inboxSources` |
| A connector | client and operations in `infra/<provider>/`, service, tools, routes, web screen | `app/daemon.ts`; writes through `ConnectorWrites` |
| A config field | zod schema, `ConfigStore` edit, one `/api` route the web form and the CLI both call, docs | a config migration if existing files must change |

## Durable decisions

- **Threat model.** An attack needs, in one agent, something valuable (keys, accounts, money, the machine), untrusted
  text and a way out. Any agent can be talked into anything, so the locks are outside the model: VMs, placeholders,
  per-workspace allowlists, connector write policies, owner cards. Household does not force the three apart: an owner
  can give one workspace broad egress together with provider keys, secrets and full-access connectors
  (`houseSubject` in `app/daemon.ts` adds whatever the owner allows; `ConnectorWrites` skips the card under full
  access). Keeping egress narrow where the access is valuable is the owner's decision, and Household supports it.
- **The workspace is the security boundary.** Bots in one workspace share trust and may talk to each other through
  Household; bots of different workspaces do not know each other. The recommended setup: a workspace with valuable
  access keeps a narrow network, one with open internet holds nothing valuable, and risky work on untrusted sites
  goes to scouts.
- **Ask, not forbid.** A bot that needs more asks; the owner decides on a card. Commands come only from owners;
  guests' words reach the bot as a guest's request; forwarded and fetched content is information.
- **Household owns time.** Schedules, waits and dialog timeouts run on the host, never in a harness. Schedules are
  persisted and survive restarts; dialog waits are in memory and end with the daemon.
- **Harness- and messenger-agnostic.** Shared behaviour (delivery, live status, cards, network, MCP) never depends on
  a specific harness or messenger; the contracts in `core` are the seams; adapters are imported only by the
  registries (today's exceptions are the baseline of `bun run check:rules`).
