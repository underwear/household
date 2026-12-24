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
lists every plugin under **Settings**, says whether each one works and why not, and turns plugins on and off.

## Built-in plugins

- **HTTP channel** brings [HTTP endpoints](../http-endpoints/): a voice shortcut or a script sends a bot text with a
  token and gets its answer back. It is on by default, so a household that had endpoints before keeps them, with the
  same tokens; it listens on a port only for an endpoint of a workspace whose **HTTP channels** feature is on, and
  never on one of Household's own ports. Turned off, its endpoints and their tokens stay in your configuration and its
  ports close; each endpoint shows that it needs the plugin, an owner who calls through one (`http` in the owners) is
  nobody's owner meanwhile, the **HTTP channels** switch is kept but not shown, and `house endpoint` says the plugin is
  off. No other plugin may take its names (the `http` owners, the endpoint kind) while it is installed, on or off.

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

Household never adds a plugin from a folder a bot can write to (a shared folder a bot has write access to), from bots'
own homes, or from Household's own folders.

## A plugin's workspace switch

A plugin that adds to what bots do may bring a switch of its own, listed with the workspace's other features. Off in a
workspace, that workspace's bots and their sideworkers lose its tools and what it adds to their instructions and
messages; its data stays. Its tools come and go at once; the bots restart, between their turns, only if it adds to
their instructions.

## Turning a plugin off

Turning a plugin off takes back at once everything Household gave it: its tools disappear from bots, what it added to
their instructions and messages goes (bots it added instructions to restart between their turns), its network ports close, its timers stop,
and what it registered goes away. Its code stays loaded in Household until the next restart;
nothing Household gave it works any more. What it keeps stays: its data in Household's database, its settings, and the
configuration that uses it (a channel of a messenger it brings shows as unavailable until it is on again). Turning it on again picks all
of that up.

If a local plugin's code changed while Household was running, turning it on again asks you to restart Household
first.

Removing a local plugin (`house plugin remove <id>`, with the plugin off) deletes its code. Its data stays.

## When a plugin goes wrong

- **A plugin that fails** (it doesn't start in time, its code throws, it isn't what its description says) is marked
  failed, with why, in the web admin, `house plugin ls`, `house status` and `house doctor`. Household and the other
  plugins go on running.
- **A plugin whose code throws where nothing catches it** is marked failed and turned off; Household goes on.
- **A plugin that keeps Household from starting** is caught by a breaker: after Household stopped twice while starting
  it, the plugin stays off, and says during which step. If Household stopped twice soon after starting and no plugin
  could be named, local plugins stay off until you turn them on again. `house plugin enable <id>` tries one again.
- **When Household won't start at all**, `house plugin disable <id>` still works: with Household stopped, it turns the
  plugin off in household.yaml itself.
- **A plugin that hangs** (code that never gives control back) blocks Household, and nothing restarts it by itself.
  Stop Household, turn the plugin off with `house plugin disable <id>`, and start it again.

## Backups

A backup holds what plugins keep in Household's database, and their settings in household.yaml, but never a local
plugin's code. After a restore, a local plugin that was on shows "code missing": add it again with
`house plugin add <folder>`.

## Commands

- `house plugin ls`: every plugin, on or off, why one isn't working, and what each may do.
- `house plugin add <folder> [--override] [--yes]`: add a local plugin (it starts off).
- `house plugin enable <id>` and `house plugin disable <id>`: turn one on or off.
- `house plugin set <id> <name>=<value>…`: change a plugin's settings.
- `house plugin remove <id>`: remove a local plugin's code; its data stays.
