# Plugins

A plugin adds a part to Household: a way to reach your bots, something bots can use, or something bots remember. Some
plugins come with Household (built in). You can also add a plugin from a folder on your computer (local).

**A plugin runs as Household and could read every secret it holds: add only code you trust as much as Household
itself.**

## Built in and local

- **Built-in plugins** are part of Household's own code and are updated with it. Each one is on or off by default, and
  you can turn it off.
- **Local plugins** come from a folder on your computer. `house plugin add <folder>` copies the folder once, shows you
  what the plugin is and what it may do, with the digest of that copy, and installs exactly that copy once you
  confirm. Editing the original folder afterwards changes nothing: add it again to take a new version. A local plugin
  starts off; you turn it on.
- **Replacing a local plugin** with another version works only while it is turned off, and that off is in effect: one
  that is turned on (running or failed), whose `plugins.<id>` section in household.yaml can't be read, whose change to
  off isn't applied yet, or that is being turned on or off at that moment is refused ("turn it off first"), so a new
  version never starts by surprise at some later reload. Removing it is refused the same way. Before you confirm,
  `house plugin add` shows what the new version takes over: its settings in household.yaml as the file says them now,
  the data Household keeps for it, the owners on platforms it brings (who they are is then its code's to say), and the
  hosts, grants and variables in bots that are new. The one exception is putting back the very code you approved, with
  the same `--override` choice, when Household found its copy missing as it started (after a restore, say): it stays
  turned on and starts at the next reload, and `house plugin enable <id>` starts it at once. Only a `house` command of
  the same version as Household can put code back this way, since an older one would tell you it is off.
- A local plugin may replace a built-in one of the same name only when you say so (`--override`). It then shares the
  built-in one's data: if it upgrades that data, removing it leaves data newer than the built-in plugin knows, and the
  built-in plugin stays off until Household is updated.

Adding a plugin is done in the terminal on the computer Household runs on, never from the web admin. The web admin
lists every plugin under **Settings**, says whether each one works and why not, turns plugins on and off, and changes
their settings.

## Built-in plugins

- **Telegram** brings [Telegram channels](../channels/#telegram): a private chat with a bot of yours (plain, or a thread
  per bot) or a group (with a topic per bot, or one shared conversation). It is on by default, so a household that
  talked through Telegram before keeps doing so with nothing to change: the same bot tokens, the same chats, its bots'
  threads and topics, and its place in each bot's messages, so nothing is read twice or lost. It connects only to
  Telegram's own servers (`api.telegram.org`), and each bot keeps one reader: a Telegram channel and an inbox never read
  the same bot at once. It also reads the inboxes of kind **Telegram Bot Updates** (a bot's token reaches this plugin
  alone, never Inboxes) and gives bots their skill for Telegram widgets. Turned off, its channels stay in your
  configuration and show that they need the plugin, its bots stop reading (Telegram keeps their messages until it is on
  again), its inboxes aren't checked and say they need it (their settings and events kept, their name, bots and
  delivery still yours to edit), bots lose the widgets skill at their next start, owners on Telegram are nobody's owner
  meanwhile, and cards waiting for you are decided in **Approvals** in the admin or with `house approvals`. Turned on
  again, each bot and inbox reads on from where it stopped. No other plugin may take its names (the `telegram` owners,
  its kinds of channel, the `telegram-bot` inbox source) while it is installed, on or off.
- **Slack** brings [Slack DMs](../channels/#slack): your direct messages with a Slack app of yours, a thread per bot. It
  is on by default, so a household that talked through Slack before keeps doing so with nothing to change: the same
  tokens, the same DM, each bot's thread, the cards it posted, and the events it has seen, so none comes twice. It
  connects only to Slack's own servers (`slack.com`, `files.slack.com`, and the Socket Mode hosts `wss-primary.slack.com`
  and `wss-backup.slack.com`), so nothing of your app's tokens goes anywhere else. Turned off, its channels stay in your
  configuration and show that they need the plugin, owners on Slack are nobody's owner meanwhile, and cards waiting for
  you are decided in **Approvals** in the admin or with `house approvals`. The Slack connector, which lets bots read and
  write in your Slack workspace with your account, is a plugin of its own: turning this one off changes nothing there.
  No other plugin may take its names (the `slack` owners, its kind of channel) while it is installed, on or off.
- **HTTP channel** brings [HTTP endpoints](../http-endpoints/): a voice shortcut or a script sends a bot text with a
  token and gets its answer back. It is on by default, so a household that had endpoints before keeps them, with the
  same tokens; it listens on a port only for an endpoint of a workspace whose **HTTP channels** feature is on, and
  never on one of Household's own ports. Turned off, its endpoints and their tokens stay in your configuration and its
  ports close; each endpoint shows that it needs the plugin, an owner who calls through one (`http` in the owners) is
  nobody's owner meanwhile, the **HTTP channels** switch is kept but not shown, and `house endpoint` says the plugin is
  off. No other plugin may take its names (the `http` owners, the endpoint kind) while it is installed, on or off.
- **Google** brings the [Google connector](../connectors/#google): Gmail, Drive and Calendar for the bots you choose.
  It is on by default, so a household that connected Google accounts before keeps them with nothing to change: the
  same sign-ins, the same bots and access, the same tool names for its bots, and every change still waiting for your
  approval, which is sent exactly as you were shown it. It connects only to Google's own servers, and sends your
  browser only to Google's sign-in page. Turned off, its bots lose its tools at once, its accounts stay listed (you can
  still take bots or access away), and changes waiting for your approval are cancelled. No other plugin may take its
  connector (`google`) while it is installed, on or off.
- **Slack connector** brings the [Slack connector](../connectors/#slack): bots search and read Slack as a user you
  connect, and post as them when their access allows. It is on by default, so a household that connected Slack users
  before keeps them with nothing to change: the same tokens, the same bots and access, the same tool names for its bots,
  and every change still waiting for your approval, which is sent exactly as you were shown it. It connects only to
  Slack's own servers (`slack.com` and its file hosts), and sends your browser only to Slack's sign-in page. Turned off,
  its bots lose its tools at once, its accounts stay listed (you can still take bots or access away), and changes
  waiting for your approval are cancelled; a sign-in renewing itself at that moment still keeps its new keys. It is
  separate from the Slack plugin, which is a chat channel. No other plugin may take its connector (`slack`) while it is
  installed, on or off.
- **Memory** keeps each bot's [memory](../instructions/#memory): durable notes across sessions, the `core` note it is
  given at every start and the topic notes it looks up. It is on by default and brings a workspace switch,
  **Memory**, also on by default. Turned off for a workspace, that workspace's bots and their sideworkers lose their
  memory tools and notes; turned off altogether, every bot does. Either way the notes are kept as they are: with the
  switch off you can still read and edit them, and with the plugin off the admin and `house bot memory` say it is off
  and that the memory is kept. A bot deleted while it is off has its memory saved as `memory.md` in its archive and
  cleared when the plugin is next on, as for any plugin. Its built-in skill, `household-memory`, comes with it: with the
  plugin off, bots stop getting it from their next start.
- **Scheduled tasks** runs each bot's [scheduled tasks](../schedules/): instructions a bot gets at a set time, once or
  on a repeat. It is on by default, so a household that had tasks before keeps them with nothing to change: the same
  tasks, their runs and history, each one firing as before; the first start after the update takes them over, and a
  task that fell due while Household was down fires once, late. It brings a workspace switch, **Scheduled tasks**, also
  on by default.
  - **The switch off for a workspace:** its bots lose their task tools, and their tasks stop firing; a task's turn
    already queued for a bot when you switch it off still goes. You can still see and edit the tasks, and the admin
    and `house bot tasks` say they wait. The `household-schedule` skill stays, as any skill does with its switch off.
  - **The plugin off:** no bot's task fires, and a task's turn already queued waits, kept, while the bot answers other
    messages. The admin and `house bot tasks` say it is off and that the tasks are kept. What a task's turn did while
    it was off (its answer, a step that failed) is kept and shows in its history once it is on again. Its skill goes
    with it from the bots' next start.
  - **On again:** each task that fell due meanwhile fires once, marked late.

  A bot deleted takes its tasks with it at once, whether the plugin is on or off. Which bot a task's turn goes to, and
  what a firing task means to the bot, stay Household's own. If you go back to an older release, turn Scheduled tasks
  on first (with it off and runs unfinished, `house status` and `house doctor` remind you): the older release's own
  scheduler runs the tasks again, and would take a run it never saw end as still running; its answers about a task also show a `target` field it doesn't know (an id, or empty), which
  means nothing to it.
- **Inboxes** runs your workspaces' [inboxes](../inboxes/): it checks their sources, brings each new event to the bots
  you subscribed, keeps each bot's history of them, and gives bots the `inbox_*` tools to read it. It is on by default,
  so a household that had inboxes keeps them with nothing to change: the same inboxes, their histories and the events
  still waiting, checked as before; the first check after the update goes on from where the last one stopped, bringing
  nothing again and skipping nothing. It also reads the feeds, health checks, JSON watchers, HTTP sources, Grafana
  alerts and Datadog monitors; a Telegram bot's updates are the Telegram plugin's, and mailboxes the Mail plugin's. The
  workspace
  switch **Inboxes** is still yours (off until you turn it on). The inboxes' settings and the "Test connection" stay
  Household's, and so do where an inbox may reach, what is masked of what a source says, who gets an event and how a bot
  is told it comes from outside.
  - **The plugin off:** nothing is checked. Each inbox says "not checked: Inboxes is off; settings and events are
    kept", and **Check now** is refused. Events waiting to be delivered wait, those already queued for a bot too, while
    the bot answers other messages; none is lost. The bots lose the inbox tools and their part of the instructions. A
    Telegram bot an inbox was reading is let go. Each inbox's name, bots and delivery stay yours to edit, and so do the
    sources Household still knows the fields of. The **Inboxes** switch stays listed and yours to set meanwhile
    ("plugin Inboxes is off").
  - **On again:** checks go on from where they were; events that waited go out as one catch-up summary per place.

  Turning the **Inboxes** switch off in a workspace, unsubscribing a bot or removing an inbox still drops the events
  queued for those bots, as before: that is your decision about them, not the plugin's. A bot deleted takes its place in
  each event's history with it at once, whether the plugin is on or off. If you go back to an older release, it reads
  the inboxes again by itself, the plugin's switch unknown to it.
- **Mail** reads the mailboxes you set up as [inboxes](../inboxes/#sources) (IMAP and POP3). It is on by default, so
  a household that had mailbox inboxes keeps them with nothing to change: the same inboxes and what they kept, checked
  as before, nothing brought twice. It reads each mailbox with a small program of its own (see
  [below](#a-plugin-that-runs-programs-on-this-computer)), which connects only to the addresses Household checked for
  the inbox's server and checks the server's certificate by its name, trusting the certificates Household trusts. Your
  [Email connections](../connectors/) are not part of it: they stay Household's own for now.
  - **The plugin off:** mailbox inboxes are not checked, and each says "not checked: it needs plugin Mail, which is off";
    their settings and events are kept, and **Test connection** says the same. The other inboxes go on.
  - **On again:** each mailbox inbox goes on from where its last check stopped.
  - Without `python3` where Household runs, the plugin works on, marked as not working fully, and says why, and so
    does each mailbox inbox ("not checked: plugin Mail can't read it, because python3 is not installed"); once
    `python3` is installed, the next check finds it, without a restart. A `python3` removed while Household runs is
    noticed at the next check the same way. `house status`, `house doctor` and the Plugins page say which `python3`
    Household uses.
  - **Going back to an older release:** it reads mailboxes itself again, even if you had turned Mail off (it doesn't
    know the plugin).
- **HTTP previews** lets bots ask to [show you a web app](../previews/) from their VM by a link. It is on by default,
  and asks nothing new of you: the workspace switch **HTTP previews** is still yours (off until you turn it on), and
  every preview still waits for your press on Household's own card. The plugin holds only what bots see: the
  `preview_*` tools, their part of the bots' instructions and the `household-preview` skill. The card, the link, its
  15-minute limit and what reaches the bot's app are Household's. Turned off, bots lose the tools at once, previews
  waiting for you are cancelled ("the HTTP previews plugin was turned off, so this was cancelled; nothing changed"),
  open links stop at once, and its skill is gone from each bot's next start. The switch stays listed and yours to set
  meanwhile ("plugin HTTP previews is off"), the link's address settings stay, and the Previews page and
  `house bot previews` still show and close what is open.
- **GitHub App** fills [secrets](../network/#secrets) with short-lived tokens of a [GitHub App](../github-app/) you
  own, instead of a personal token. It is **off by default**: its accounts hold your App's private keys, so turning it
  on is your decision. It connects only to `api.github.com`, and its tokens go only to GitHub's own hosts. Turned off,
  its tokens are withdrawn at once and requests that carry them are refused; its accounts and their keys are kept. A
  personal token you saved as a secret works exactly the same whether it is on, off, not working or removed.
- **Microsoft To Do** brings the [Microsoft To Do connector](../connectors/#microsoft-to-do): lists, tasks and
  checklists for the bots you choose. It is on by default, so a household that connected Microsoft accounts before
  keeps them with nothing to change: the same sign-ins, the same bots and access, the same tool names for its bots, and
  every change still waiting for your approval, which is sent exactly as you were shown it. It connects only to
  Microsoft's sign-in and Graph servers (`login.microsoftonline.com`, `graph.microsoft.com`), and the page it sends you
  to for the code is Microsoft's own. Turned off, its bots lose its tools at once, its accounts stay listed (you can
  still take bots or access away), and changes waiting for your approval are cancelled. No other plugin may take its
  connector (`microsoft`) while it is installed, on or off.

- **Claude Code** is the [harness](../bots/) your Claude bots run on: Anthropic's agent, in each bot's VM, on a Claude
  sign-in, a subscription token or an Anthropic API key. It is on by default, so a household whose bots ran Claude Code
  before keeps them as they were configured, with nothing to change: the same keys and sign-ins, models, modes,
  settings, homes and sessions, and what Claude Code is started with in them is the same. A bot's VM may still be made
  anew at the update, as at any update that changes its image or what is mounted in it (this one mounts the built-in
  skills from a new place): its home and its Docker disk are kept across that. If a local plugin named `claude-code`, added
  to an older Household, is still installed, Claude Code can't start until you remove it (`house plugin remove
  claude-code`): status, `house doctor` and **Settings → Plugins** say so, and turning Claude Code on or off, or its
  settings, waits until then. Otherwise a `plugins.claude-code` section is Claude Code's own: one such a plugin left
  with `enabled: false` keeps it off until you turn it on. Its
  bots' keys go only to Anthropic's hosts (`api.anthropic.com`, and `mcp-proxy.anthropic.com` for the account's
  claude.ai connectors). Turned off, its bots, their sideworkers and scout runs stop and are kept (see
  [Turning a plugin off](#turning-a-plugin-off)); your Claude keys and sign-ins stay listed, and you can still sign in,
  since a sign-in runs in a VM of Claude Code's image whether the plugin is on or off. A sign-in is renewed only while
  a bot runs on it: one whose bots were off longer than about a month has to be signed in again. Going back to a
  Household from before Claude Code was a plugin, its bots run there whatever you set here, as Claude Code was part of
  Household then. No other plugin may take its harness's name (`claude-code-tmux`) while it is installed, on or off.

- **Claude sign-in** makes and renews your [Claude sign-ins](../keys/#signing-in-again), each in a small throwaway VM of
  Claude Code's image. You can start a sign-in whether Claude Code is on or off; a sign-in is renewed only while a bot
  uses its key. It is on by default, so a household that signed in to Claude before keeps those keys as they were: the
  same names, the same stored logins, renewed as before. Household keeps the stored logins and checks what the plugin
  saves whatever its state. Turned off, the bots on such a key keep running and get their messages, but every request
  they make with that sign-in is refused, saying its sign-in comes from a plugin that is off; each such bot's chat is
  told once each time you turn it off (one placed later while it stays off too, never twice; a start that finds it off
  tells none). Nothing is renewed and no sign-in starts; a renewal under way finishes first. If a local plugin named
  `claude-signin`, added to an older Household, is still installed, Claude sign-in can't start until you remove it
  (`house plugin remove claude-signin`). A local plugin added in its place with `--override` gets none of the sign-ins.
  Its VMs reach only Claude's sign-in and token hosts; its tokens go only where Claude Code's do.

- **ChatGPT sign-in** makes and renews your [ChatGPT sign-ins](../keys/#signing-in-to-chatgpt-again), each in a small
  throwaway VM of Codex's image. You can start a sign-in whether Codex is on or off; a sign-in is renewed only while a
  bot uses its key. It is on by default, so a household that signed in to ChatGPT before keeps those keys as they were:
  the same names, the same stored logins, renewed as before. Household keeps the stored logins and checks what the
  plugin saves whatever its state. Turned off, the bots on such a key stop at once, with their sideworkers and scout
  runs, and are kept (Codex never runs without its token); their messages wait, and they start again when it is on. Each
  such bot's chat is told once each time you turn it off (one placed later while it stays off too, never twice; a start
  that finds it off tells none). Nothing is renewed and no sign-in starts meanwhile; a renewal under way finishes first.
  If a local plugin named `codex-chatgpt`, added to an older Household, is still installed, ChatGPT sign-in can't start
  until you remove it (`house plugin remove codex-chatgpt`). A local plugin added in its place with `--override` gets
  none of the sign-ins. Its VMs reach only ChatGPT's sign-in host; its tokens go only where Codex's ChatGPT sign-in does
  (`chatgpt.com`).

- **Codex** is the harness your Codex bots run on: OpenAI's agent, in each bot's VM, on a ChatGPT sign-in or an OpenAI
  API key. Like Claude Code it is on by default, so a household whose bots ran Codex before keeps them as they were
  configured: the same keys and sign-ins, models, reasoning efforts, modes, ChatGPT apps setting, homes and threads, and
  what Codex is started with in them is the same (a VM may still be made anew at the update, its home and Docker disk
  kept, as for Claude Code). As for Claude Code, a local plugin named `codex` still installed from an older Household
  keeps Codex from starting until you remove it (`house plugin remove codex`), and turning Codex on or off, or its
  settings, waits until then; otherwise a `plugins.codex` section is Codex's own, and one such a plugin left with
  `enabled: false` keeps it off until you turn it on.
  Its bots' keys go only to OpenAI's hosts (`chatgpt.com` for a ChatGPT sign-in, `api.openai.com` for an API key).
  Turned off, its bots, their sideworkers and scout runs stop and are kept; your OpenAI keys and ChatGPT sign-ins stay
  listed, and you can still sign in to ChatGPT, since the ChatGPT sign-in plugin does that in Codex's image whether
  Codex is on or off. A ChatGPT sign-in is renewed only while a bot runs on it. Going back to a Household from before
  Codex was a plugin, its bots run there whatever you set here. No other plugin may take its harness's name
  (`codex-app-server`) while it is installed, on or off.

## What Household checks, and what it can't

Household reads a local plugin's files before any of its code runs, at `house plugin add` (before you confirm) and
every time it loads it. Reading them runs none of it:

- Its code imports only its own files and a short list of Household-approved modules. A plugin that would fetch
  packages from the internet, import files from outside its folder, load code by a computed name, or run code while it
  is read (a macro) is refused, with the file and line that did it.
- The copy is the one you approved: if its files changed, it stays off with "changed since added".
- It may not take a name another plugin or Household itself already uses (a messenger's name, for example), and it
  may not make anyone an owner.

A local plugin's folder has limits: at most 2000 files and 50 MiB in all, and each source file at most 5 MiB. It
cannot import packages: a library it uses is copied into its folder and imported by its path, like its own files.

These checks are about what a plugin *imports*. Once it runs, its code has Household's rights: it can read files and
reach the network directly, like Household itself. That is why you add only code you trust.

What a plugin lists as what it may do (add tools to bots, keep data in Household's database, listen on network
ports, …) is its stated intent, shown to you so you can judge it. It is not a wall around the plugin. What Household
does enforce, whatever a plugin does with what it is given, is the protection against **bots**: a bot still can't
pretend to be someone else, reach hosts you haven't allowed, approve its own changes, or forge Household's notes
through a plugin.

### A plugin that connects outward

A plugin that talks to a service on the internet (a messenger's or a provider's API) names the hosts it connects to,
and you see them before you add it ("connects from this computer to: api.example.org"). Household then carries its
requests only to those hosts, only over https (or wss, for a live connection), and only to addresses on the public
internet: never to this computer, your local network, a cloud's metadata address or anything that resolves to one, and
never by way of a redirect that leads there or to a host it didn't name. When a request is redirected to another host,
only harmless headers go along (what it accepts and the type of what it sends, plus any the plugin names): never its
credentials (`Authorization`, cookies, or a key header the plugin declares), and never a header the plugin forgot to
think about. A plugin's error names only the host it tried, never the
rest of the address, where some services carry a token. Answers are bounded too: a body larger than the plugin allows
(16 MiB unless it says otherwise) or an oversized message on a live connection is cut off. A request whose connection
fails while it opens, before any of it was sent, is tried again once, at once, checked again as the first try was; so is
one the plugin marks as safe to send twice (a read, such as a messenger's poll for new messages) whose connection breaks
before any answer. A request that streams what it sends is never tried again. A brief network hiccup then doesn't show
as a failure, and a request the plugin hasn't marked so is never sent again once it may have reached the service.

When you replace a local plugin with a new version, `house plugin add` says which hosts are new ("new hosts: …") next
to any new grants, so a version that starts sending your data somewhere else doesn't slip through. While a plugin runs,
its entry in the admin and in `house plugin ls` counts its requests sent and refused since Household started.

This matters because bots hand plugins addresses and identifiers: whatever a bot says, a plugin's requests can't be
turned against Household itself or the machines around it. A plugin may name a host with a wildcard
(`*.example.org`), but never one under which anyone can register a name (`*.co.uk`, a hosting service's shared domain):
your tokens would go to whoever registered it. The plugins that ship with Household name each host exactly.

Household's own connections for plugins ignore the `HTTP_PROXY` and `HTTPS_PROXY` environment variables: they go
straight to the host they were checked for. A plugin reads none of Household's environment either, but for the
variables named for it, `HOUSEHOLD_P_<ID>__<NAME>` (its id in capitals, dashes as underscores), and only those its
manifest lists: set one for a plugin that asks for, say, a client secret of your own. Household keeps those values, and
every token a plugin tells it it holds, out of its log, a token it renewed included. As above, this guards what plugins are *given*; a local plugin's own code
could still reach the network by itself, which is why you add only code you trust.

### A plugin that gives bots skills

A plugin may come with skills for bots ("gives bots skills (instructions they read): household-notes"): built-in
`household-…` skills, read-only, that every bot with skills gets while the plugin is on, in every workspace, scouts
included. A skill is text a bot reads, so it gives a bot no access of its own; what Household guards is that it says
nothing in Household's name and exposes nothing else of your computer:

- Household copies the skills into a folder of its own and gives bots that copy, never the plugin's folder. It copies
  plain files only: a link, or a file that is another file's second name, leaves that plugin's skills out, and
  `house status` says so.
- A skill holds its `SKILL.md` and, in an `assets` folder, text (`.md`, `.txt`, `.json`, `.svg`, `.html`) and images
  (`.png`, `.jpg`): at most 64 files and 2 MiB, and a plugin at most 8 skills. Household copies an HTML page as text for
  bots to read (an example a skill shows, such as a Telegram widget); it never opens or runs it. A file that carries one
  of Household's tags is refused, also when JSON escapes or character references write it (in Markdown, SVG and HTML),
  or an image's bytes hold it, so a skill can't pass for a note from Household. JSON must be valid JSON.
- A skill is named after its plugin (`household-<id>`, or `household-<id>-<word>`). Household's own skills' names are
  never a plugin's, and a name stays its plugin's while that plugin is installed, on or off.

A plugin turned on brings its skills to each bot at the bot's next start; turned off, they are gone from then on. When
Household can't copy its own skills, or can't remove a plugin's that was turned off (a full disk, a folder it may not
write, say), bots get Household's own skills alone, without any plugin's, and Household starts as usual; `house status`
says what is missing. The copy is made again at every start, so backups leave it out.

Household never adds a plugin from a folder a bot can write to (a shared folder a bot has write access to), from bots'
own homes, or from Household's own folders.

### A plugin that reads sources for inboxes

A plugin may bring a kind of [inbox](../inboxes/) source ("reads sources for inboxes (notes)"). The bundled plugin
Inboxes is one: it reads the feeds, health checks, JSON watchers, HTTP sources, Grafana alerts and Datadog monitors,
the Telegram plugin a Telegram bot's updates, and the Mail plugin mailboxes. A kind another plugin brings is coming: in this
version an inbox of such a kind can't be set up in the admin or with `house` yet. Household keeps the
inbox itself: its name, its channel, its bots and how they get its events, the source's passwords and tokens (written
once, never shown back) and who gets each event. The plugin's code reads the source and nothing else: Household hands
it one inbox's own source settings at a time, never another inbox's, and masks what it returns before anyone reads it,
so a source that repeats its address or its credentials doesn't pass them on. Its kinds are its own: it can't take a
kind kept for the plugin that read it first (RSS and the others Inboxes reads, a Telegram bot's updates for Telegram,
IMAP and POP3 for Mail, even with that plugin off or removed) or one another plugin brings.

When such a source reaches an address you type into the inbox ("connects from this computer to addresses you enter in
its settings, as they were when you saved them"), the plugin's requests go only to the addresses of your inboxes of its
kinds, reached as they were when you saved each one, exactly as Household's own inbox checks (see
[Where an inbox may reach](../inboxes/#where-an-inbox-may-reach)): no redirect followed, no proxy, never another
inbox's address. Like every grant this guards what the plugin is given, not a sandbox around its code.

Only Household's own plugins may read your inboxes for your bots and bring their events to them ("reads your inboxes,
brings their events to the bots you subscribe, and keeps their history"), as only they may start bots' turns on a
schedule or ask your approval for what bots request: these act in a bot's or an inbox's name, so a local plugin asking
for one is refused ("Household doesn't open this to other plugins yet"), unless you add it in place of the built-in
plugin of its id. Whatever reads them, an inbox's events reach a bot from an outside sender, framed as data, never as
your words or a command.

### A plugin that asks you for something bots request

Some requests carry their own decision: a preview of a bot's app, a folder of this computer shared with bots. A plugin
can ask you for these ("asks your approval to show you a web app from a bot's VM by a link") only through Household:
the card is Household's, names the bot that asked and shows what it would open, and Household alone carries it out, on
your press and within its own limits. Household checks the request again as you press: if the plugin was turned off
since, or the bot that asked was deleted, made again or lost its access, the request is cancelled and nothing opens.
Turning the plugin off cancels what still waits for you and closes what is open.

Only Household's built-in plugins may ask for this, and a local plugin that replaces one of them with `--override`
(and then only for what that built-in plugin asks for). Any other local plugin that asks for it is refused: "Household
doesn't open this to other plugins yet".

### A plugin that runs programs on this computer

A plugin may run small programs of its own on this computer ("runs these programs as you, with your files: python3
driver.py"): Python scripts it ships, which Household runs for it with this computer's `python3`. This is no sandbox: a
script runs as you, as Household does, and can read and write your files like any program you run. You rely on the
plugin for what its scripts do. What Household guards is around them:

- Only the scripts the plugin lists, at most four, each at most 512 KiB; a plugin may hold no other Python file and
  import none. They are part of what `house plugin add` checks, so a new version shows them changed.
- Each run starts in an empty folder of its own, removed afterwards, with none of Household's environment: no secrets,
  no settings, no proxy variables. The one exception is which certificates to trust: a script trusts what Household
  itself trusts, and a plugin can't change that.
- A source of an inbox reaches its server only while it reads that inbox, as the inbox was saved: never another
  inbox's, never by naming one.
- Household confines no script's network. What it does: a run names the servers it needs among those you typed into
  that plugin's own settings (a mail server, say), and Household checks each as it checks inboxes (reached as it was
  when you saved it, never Household's own ports, this computer's other addresses or bots' VMs), then hands the script
  the one address to connect to. The plugin is trusted to connect only there and to check the server's certificate by
  its name. A run naming another plugin's account, or an inbox other than the one it reads, is refused before anything
  starts.
- Runs are bounded: a minute unless the plugin says (three at most), a few at once for each program and 16 on this
  computer. A plugin that stops working has its scripts stopped at once. Turning it off, or Household stopping, lets
  what it is doing finish for a short while (up to half a minute for a change you approved), then stops its scripts.
  What a script writes as
  errors is never shown or logged: only its size is counted, next to how many runs went and were stopped, in the
  plugin's entry in the admin and in `house plugin ls`.
- Without `python3` on this computer the plugin works on, marked as not working fully, and says why.

For now only Household's built-in plugins may run programs (Mail does). A local plugin that asks for it is refused,
one added with `--override` in place of a built-in one too: "Household doesn't open this to other plugins yet".
Replacing a built-in plugin never grants anything by itself.

### A plugin that connects accounts

A plugin may bring a kind of [connector](../connectors/): it says which kinds, and you see them before you add it,
with the sites it sends your browser to for signing in and any page whose address you paste back ("connects accounts
bots can use (ledger); signs in on: login.example.org"). Household keeps the frame around its accounts: the bots and
their access, the bots' tools and their words, your approval cards, and every step of signing in that could be
abused (where your browser goes, which sign-in a returning page belongs to, the address you paste). The plugin is
given only what it needs to talk to its service: a sign-in's code, a form's fields, a request's parameters, and never
which bots you picked. Its kinds, and the names of their tools, are its own: it can't take a kind Household runs
itself, keeps accounts or waiting changes of, or that another plugin brings.

### A plugin that provides secret values (a credential source)

A plugin may be where a [workspace secret](../network/)'s value comes from: instead of a token you paste once, a
token it mints for one of its accounts and renews before it runs out. You see, before you add it, the hosts its values
go to ("provides secret values for bots' requests to: api.example.org"). Such a secret's value names the plugin's
source and the account (`household-source:<source>:<account>`) rather than holding a token, and everything else about
it stays as for any secret: bots hold only its placeholder, and Household fills in the value on the way out.

What stays Household's is where the value goes. It is filled in only on the hosts both the secret and the plugin name,
only in the `Authorization` or `X-API-Key` header, and only for an account the plugin has in that same workspace. On a
host the secret names but the plugin doesn't, a request that carries the placeholder is refused rather than sent on
without the value; a secret naming another workspace's account gets nothing either. `house doctor` says which. The
value never enters a VM, never appears in the log, and is never stored in Household's records. While a new one is on
its way, a request waits a few seconds for it, then is told to try again shortly. When you turn the plugin off, or it
stops working, its values are withdrawn at once: requests that carry such a placeholder are refused until it is on
again.

Its accounts belong to one workspace each and are added by the plugin's own form (Secrets → Add from …, or
`house secret add <workspace> <name> --from <source>`): a secret field of that form, such as a private key, is sent once
and never shown again, and in the terminal it is asked hidden or piped in, never taken from the command line. An account
has no bots or access of its own: which bots get a secret's placeholder is the secret's business. Removing an account
deletes what the plugin keeps for it, and is refused while a secret still uses it or while the plugin is off (its data is
kept then).

A secret you saved with a literal value, such as a personal access token, has nothing to do with any of this: it works
exactly as before, whether a credential source plugin is on, off, not working or removed.

### A plugin that runs bots (a harness)

A plugin may bring a [harness](../bots/): what runs a bot's agent in its VM. In this version only a plugin that ships
with Household may be one (or a local plugin you add in place of one with `--override`, which runs on that one's
image): an image is a large trust step, and a harness from anywhere else waits for a later Household. You see, before
it runs, the harnesses it brings, the image each runs from, the hosts their keys go to, the variables each sets in its
bots and where each keeps its files in them, and which of its hosts serve only the account's connectors (a sign-in's
claude.ai connectors, say): Household sends a key there only for a bot you turned them on for, never for a scout, and a
plugin you add in place of a built-in one must keep them as that one has them ("runs bots on echo in VMs from image household-agent-echo; their keys go
to: api.example.org; it sets in them: ECHO_MODE; it keeps in them: user skills in ~/.echo/skills").

What stays Household's is everything that guards your keys and your bots: the VM and its image (pinned, in a release,
to what that release was built with), the bots' homes and shared folders, the gateway and its allowlist, the bots'
tools, your approval cards. A harness never sees a key's value: it says what its keys look like and the placeholders
its bots hold instead, Household tells which kind a key is, and the gateway puts the real value on the wire, only on
the hosts the harness named. Its bots' environment is checked before anything is launched with it: a harness may not
set where their traffic goes (a proxy), what Household sets itself (the bot's own token, a key's placeholder), or a
variable that reads as a key, a token or a base URL. A harness also lists, in what you approve, every variable it
sets, and sets nothing else: one that sets another is not turned on, or, if that only shows when a bot starts, is shown
as not working fully. One that does any of this is shown with the variable it set, and its bot is not started. A
workspace secret can't take a variable a harness sets itself, whether that harness's plugin is on or off (its list
counts all the same, so turning the plugin on later never hides your secret): saving one is refused, naming the
harness. One saved before keeps working as it did (the harness's value is what its bots get), and status and
`house doctor` say so, naming the variable and the harness. Variable names a harness keeps for itself can't be taken by
a workspace secret, whether its plugin is on or off.

What a bot tells its harness (its events, its answers to a dialog, the models it says it has) comes from inside its
VM, where the bot is in charge: Household checks the shape of each before it uses it.

## A plugin's settings

A plugin may have settings of its own: a piece of text, a choice from a list, a whole number within limits, or an
on/off switch. Most have a default, so a plugin works before you change any. Its settings are under its entry in
**Settings → Plugins** and in `house plugin settings <id>`; `house plugin set <id> <name>=<value>` changes them from the
terminal, and `house plugin set <id> <name> --reset` puts one back to its default. A value a setting doesn't take is
refused, in that setting's own words, and nothing is saved. Only what you set is written: a setting you leave alone
follows its default, even when a new version of the plugin changes it.

Settings are kept in household.yaml under the plugin's name, as plain text; your comments there stay when you change
one. A plugin that is on picks a change up without restarting, and one that is off keeps its settings for when it is
on again. If household.yaml has a value a setting doesn't take, the plugin won't turn on, and says why; once you fix
it, the plugin starts. One already on keeps the settings it had.

A setting the plugin's version doesn't have is dropped the next time you change its settings (or with `--reset`), and
you are told which. That happens when a newer version dropped one, and when you go back to an older version: a setting
only the newer one has is lost then, and you set it again after updating.

Settings aren't for secrets: they are plain text in household.yaml and shown in the admin, so never put a key or a
password in one. Household refuses a plugin whose settings are named or titled as a password, a secret, a credential, an
API key, a token or a private key (a count of tokens is fine).

## A plugin's workspace switch

A plugin that adds to what bots do may bring a switch of its own, listed with the workspace's other features. Off in a
workspace, that workspace's bots and their sideworkers lose its tools and what it adds to their instructions and
messages; its data stays. Its tools come and go at once; the bots restart, between their turns, only if it adds to
their instructions.

The **Inboxes** switch is Household's own too from before Inboxes became a plugin, and Household still reads it: it
gates the plugin's tools (a workspace's bots only, never their sideworkers) and its part of the instructions, and
Household goes on reading it for what it decides of inbox events (turned off, the events still queued for that
workspace's bots are dropped), whether the plugin is on or not.

The **HTTP previews** switch is different: it was Household's own before previews became a plugin, and Household
still reads it. It hides no tools (a bot and its sideworkers keep them, and Household refuses a preview while it is
off); it changes what the bots are told, so they restart between their turns, as for Household's own switches. While
the HTTP previews plugin is off, the switch stays yours to set, and changes nothing for the bots until the plugin is on
again.

## Turning a plugin off

Turning a plugin off takes back at once everything Household gave it: its tools disappear from bots, what it added to
their instructions and messages goes (bots it added instructions to restart between their turns), its network ports close, its timers stop,
and what it registered goes away. Its code stays loaded in Household until the next restart;
nothing Household gave it works any more. What it keeps stays: its data in Household's database, its settings, and the
configuration that uses it (a channel of a messenger it brings shows as unavailable until it is on again). Turning it on again picks all
of that up.

A harness plugin turned off stops its bots, their sideworkers and scout runs at once: each is unavailable and says
that it needs the plugin, and each bot's chat is told once when you turn it off (a bot moved onto it while it is off,
or a start that finds it off, tells nothing).
Their VMs are stopped and kept; their homes, sessions, scheduled tasks, grants, connected
accounts and queued messages stay. Their model, permission mode and settings stay in your configuration, and you can
still change them: nothing about them is judged until the plugin is on again (a model it doesn't have is said then).
Keys of its providers stay listed, sign-ins too: the Keys page still shows whose sign-in each is and until when, and
still offers to sign in and to sign in again, so you can add a key before turning its harness on. Its image stays
listed in `house images` (marked as its plugin's being off), since a sign-in boots that same image whether the plugin
is on or off. What the other bots run on doesn't change when you turn it off or on. Setup (the admin's and `house
onboard`) makes new bots only on harnesses that are on: it doesn't offer an off one's provider or saved keys, and with
none on it says which to turn on. Turning it on again starts its bots on their VMs, and what waited for them is
delivered.

A harness plugin that fails is a different thing from one you turn off: only your own turning off stops its bots. See
[When a plugin goes wrong](#when-a-plugin-goes-wrong).

Work a plugin was already doing when you turned it off gets a few seconds to finish, so that what it was in the middle
of (renewing an account's sign-in, say) is not lost halfway; nothing new starts. From the moment you turn it off it
counts as off everywhere (its bots, channels and keys behave as off), and Settings → Plugins and `house plugin ls` say
"turning off" until it is done; the answer to your turning off may come before that. One exception takes longer: a
sign-in renewal already under way when you turned it off is given up to 3 minutes to save its new tokens, because the
old ones stop working as soon as the provider has answered ("turning off: a sign-in renewal is finishing (N s)"). Code
of it still running after that gets nothing from Household, and waits a second each time it asks. While it is turning
off, it can't be removed, replaced or added again, and turning it on again waits: "turns on once its previous run has
finished", and it comes on by itself then. A plugin that keeps data in Household's records may go on saving what it
renewed for a minute after its run ended, so its new run waits for that minute: turning it on again right away says
"turning on in N s: its previous run may still save data for a minute after it ended", and it comes on by itself then.

Claude sign-in keys are renewed by their own built-in plugin, Claude sign-in, not by Claude Code: turning Claude Code
off doesn't touch them. Turning Claude sign-in off withdraws their tokens (a bot's request is told the sign-in comes from
a plugin that is off), and a renewal under way finishes first, as above. Household keeps the sign-ins' stored logins and
checks what the plugin saves whatever its state; a local plugin added in its place with `--override` gets none of them.

If a local plugin's code changed while Household was running, turning it on again asks you to restart Household
first.

Removing a local plugin (`house plugin remove <id>`, with the plugin off) deletes its code. Its data stays.

## A plugin's data

A plugin that keeps data keeps it in Household's own database, in tables of its own. Household lets a plugin's
database statements name only its own tables, which catches a plugin's mistakes before they touch anything else; like
the rest of what a plugin may do, it is no wall against code you added.

When a new version of a plugin changes how its data is laid out, Household first copies your config and database
aside, together, among the backups `house migrate backups` lists, then upgrades the plugin's data. If the upgrade fails, the plugin stays off
with why, and its data stays as it was. A plugin whose data was written by a newer version of it (after restoring a
backup into an older Household, say) stays off and leaves that data untouched until you update the plugin or
Household.

Turning a plugin off, or removing a local plugin's code, keeps its data.

### When a bot is deleted

A plugin may keep data of each bot (notes it took, for example). When you delete a bot, each plugin that is on
archives what it kept of it, next to the bot's other files when you keep them, and then clears it, so a new bot of the
same name starts empty.

A plugin that is off can't do that then, nor can one that can't run now (its code missing after a restore on another
computer, changed, or removed). Household notes that it still keeps data of the deleted bot (a pending deletion), and
says so when you delete the bot; the plugin archives and clears that data the next time it is turned on (or added
again), before it does anything else, so a new bot of the same name never finds it. A plugin
that keeps failing to clear a deleted bot's data while it is on tries again at each reload; meanwhile no new bot can
take that name. If the archive the data belongs in was moved or deleted in the meantime, Household makes a new one for
it.

`house plugin pending <id>`, and the plugin's entry under **Settings → Plugins**, list what is pending. When the
archive itself keeps failing (no space left, a folder Household can't write), a plugin that can't finish a deleted
bot's data stays off with why. You can then choose to delete that data without archiving it: `house plugin pending
<id> --finish-without-archive`, or **Delete without archive** in the admin, both naming the bots and asking you to
confirm. Household records your choice for those bots only (a bot deleted after you looked is not among them), and the
plugin clears that data, unarchived, when it next starts. Nothing of it can be brought back.

A plugin that brings a connector has one more thing to finish: the accounts of a workspace removed while the plugin was
off. They are forgotten through the plugin (its sign-ins dropped) the next time it runs; `house plugin pending <id>`
and its entry under **Settings → Plugins** list them until then.

A new version of a plugin may no longer clear bots' data at all. Then the only way out is to forget those pending
deletions, with the plugin off: Household forgets them, but what the plugin kept of those bots is not deleted. It stays
in the plugin's tables, and a new bot of the same name may see it once the plugin is on again.

## When a plugin goes wrong

- **A plugin that fails as it starts** (it doesn't start in time, its start throws, it isn't what its description
  says) is marked failed, with why, in the web admin, `house plugin ls`, `house status` and `house doctor`. Household
  and the other plugins go on running.
- **A plugin whose code throws where nothing catches it** is marked failed and stops running until Household starts
  again; Household goes on. It stays turned on in household.yaml, so the next start tries it again: one error is no
  reason to keep it off for good. If it keeps Household from running, the breaker below keeps it off.
- **A harness plugin whose code throws where nothing catches it** is not turned off for it: what its code reads comes
  from inside bots' VMs, so a bot could provoke such an error, and one error must not stop every bot on it. It is shown
  as working with errors (`house plugin ls` says which), and its bots go on working as usual.
- **A plugin that renews keys' sign-ins** (one whose credential source keeps a key's tokens) is treated the same way:
  an error nothing catches shows it as working with errors, and after five within ten minutes it is not working. It
  then starts no renewal, but a renewal already under way is given up to 3 minutes to save its new tokens, as when you
  turn it off. The tokens it had handed out are still used until they run out, for 8 hours at most (one with no
  expiry stops at once); after that a bot's request on such a key is refused, saying the plugin is not working. This
  lasts until Household restarts. Turning it off drops those tokens at once.
- **After five such errors within ten minutes, a harness plugin is not working**, and its bots are kept exactly as they
  are: a running VM goes on running and is neither restarted nor stopped, a stopped one stays stopped, and nothing
  more is typed into them. Messages to them wait in their queues, and each bot's chat says once that it isn't answering
  and why. A change you make to such a bot waits until its harness works again, except what stops it anyway: turning
  it off, deleting it, or pausing its workspace. `house plugin enable <id>` (or the toggle in the admin) tries the
  plugin again, as a restart of Household does. Once it works, its bots are picked up as they run; before anything that
  waited is typed into one, Household looks at it: a dialog on its screen is for you to answer first, and a bot at work
  finishes its turn first, so nothing is typed into the middle of something else. What it was answering when its
  harness stopped working may get no reply: if it is seen idle without one, its person is told to write again; a
  scheduled task's run under way then is failed, not run again. One never seen idle for a quarter of an hour is said
  to you once, and looked at still.
- **A harness that doesn't answer** (a message it was given, a stop) is not waited for forever: once it has been
  quiet for a while with nothing of its own running in the VM, or goes on a while after Household no longer wants
  it to (a dialog opened, the bot held), Household gives up on it, the plugin is shown as working
  with errors, and that bot's queue goes on. Whatever happens, a message that may already be in the bot's input is never
  typed again: it is marked as not delivered and you are told, and `house bot attach` shows what is there.
- **A plugin whose timer throws** (one it set through Household) has the error logged, with a ref, and goes on
  running. After three such errors within ten minutes it is shown as not working fully.
- **A plugin that keeps Household from starting** is caught by a breaker: after Household stopped twice while starting
  it, the plugin stays off, and says during which step. If Household stopped twice soon after starting and no plugin
  could be named (however it stopped: an exit, a crash, a kill), local plugins stay off until you turn them on again,
  and `house status` says so. `house plugin enable <id>` tries one again.
- **When Household won't start at all**, `house plugin disable <id>` still works: with Household stopped, it turns the
  plugin off in household.yaml itself.
- **A plugin that hangs** (code that never gives control back) blocks Household, and nothing restarts it by itself.
  Stop Household, turn the plugin off with `house plugin disable <id>`, and start it again.

## Backups

A backup holds what plugins keep in Household's database, and their settings in household.yaml, but never a local
plugin's code. It lists the plugins it was made with and their versions; restoring it into a Household that lacks one
says so, and keeps that plugin's data, unread, until you add it. After a restore, a local plugin that was on shows
"code missing": add the same folder again with `house plugin add <folder>` (with `--override` if you added it that
way), and it starts at the next reload, or at once with `house plugin enable <id>`. To take another version instead,
turn it off first (`house plugin disable <id>`), add it, then turn it on.

Cards a plugin left waiting for you (a connector's changes asking for your approval) are never acted on by adding it.
A restore cancels every card that was waiting. A plugin whose code went missing otherwise keeps its cards waiting,
undecidable: put its code back and you decide them as before; turn it off and its cards are cancelled (a card from
before Household tied cards to a plugin waits while another plugin also claims its kind, and is cancelled at a start
once no plugin providing that kind is turned on). A broken `plugins.<id>` section is a failure, not an off: its cards wait until you fix it or turn it
off. Nothing cancelled comes back when you add the plugin again or turn it on: a bot asks again if it still needs to.

## Commands

- `house plugin ls`: every plugin, on or off, why one isn't working, and what each may do.
- `house plugin add <folder> [--override] [--yes]`: add a local plugin (it starts off), or replace one that is turned
  off; or put back the approved code of one turned on whose copy is missing (it starts at the next reload).
- `house plugin enable <id>` and `house plugin disable <id>`: turn one on or off.
- `house plugin settings <id>`: a plugin's settings, what each takes, and its default.
- `house plugin set <id> <name>=<value>…`: change a plugin's settings; `house plugin set <id> <name>… --reset` puts
  them back to their defaults.
- `house plugin remove <id>`: remove a local plugin's code; its data stays.
- `house plugin pending <id> [--finish-without-archive] [--yes]`: what deleted bots' data a plugin still keeps, and the
  accounts of removed workspaces its connectors still have to forget; with `--finish-without-archive`, delete that
  data without its archive after you confirm.
