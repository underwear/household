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
  the same bot at once. Turned off, its channels stay in your configuration and show that they need the plugin, its
  bots stop reading (Telegram keeps their messages until it is on again), owners on Telegram are nobody's owner
  meanwhile, and cards waiting for you are decided in **Approvals** in the admin or with `house approvals`. Turned on
  again, each bot reads on from where it stopped. No other plugin may take its names (the `telegram` owners, its kinds
  of channel) while it is installed, on or off.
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
  skills from a new place): its home and its Docker disk are kept across that. A `plugins.claude-code` section
  an older Household wrote belonged to a local plugin of that id (Claude Code ran whatever it said). While such a local
  copy is still installed, Claude Code runs as Household's own and that section is the copy's: Household neither reads
  nor changes it, so turning Claude Code on or off, or its settings, waits until you remove the copy (`house plugin
  remove claude-code`); status, `house doctor` and **Settings → Plugins** say so. With no copy installed, the first start
  of this release deletes such a section (it says so once, and in the log), and from then on the section is yours like
  any plugin's. Before that first start, `house plugin disable claude-code` with Household stopped asks you to start it
  first. A crash history that local plugin left doesn't count against Claude Code. Its
  