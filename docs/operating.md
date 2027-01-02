# Updates and troubleshooting

Keep Household current, keep it running, and find what went wrong.

## Update Household

```sh
house update            # the newest release; `house update v0.10.2` for a given one
```

The new release takes over when Household restarts: `house update` restarts it through its [login service](#run-it-in-the-background) when it runs as one; otherwise restart it yourself: stop it (Ctrl-C, or [`house stop`](#stop-household) for one setup started in the background), then `house start`. On its first start it copies your config and database aside, then converts them if needed.

A restart of Household does not restart the bots: a bot's VM runs on through it, and a bot in the middle of an answer usually still finishes it and replies. Household tells you that no reply will come only when it sees the answer was really lost: the bot stopped without replying, or it had to be restarted itself (a changed setting, a new VM). If a bot still hasn't replied 15 minutes after the restart and Household can't tell whether it is still working, it says the reply may not come. Changes waiting for your approval keep waiting through a restart, whatever the connector, with a fresh card (see [Approvals](../approvals/)).

**To go back**, the order matters: restore with the release you have now, then go back to the older one.

1. Stop Household, and keep it from being started again meanwhile: Ctrl-C where it runs in a terminal, [`house stop`](#stop-household) for one setup started in the background, or, if it runs as a login service, `house service remove` (an automatic restart would start it in the middle).
2. With the current release, restore the copy:

   ```sh
   house migrate backups               # the copies, newest first, each with what it holds
   house migrate restore <backup>
   ```

3. Then `house update <previous tag>`, and start Household again: `house start`, or `house service install` (a release from before it has no `house service`: set the service up yourself, as in [Run it in the background](#run-it-in-the-background)).

An older release refuses a config or database a newer one has changed, so restore the copy too. An older release also restores without the checks below, so finish the restore (or its abandon) before you go back.

A copy holds your config and your database as they were at one moment, and a restore puts back both, checked against what was recorded when the copy was made: never the database of one moment beside the config of another. Restoring rolls back every change to your settings made since the copy, not only the data, and changes that were waiting for your approval in the restored database are cancelled when Household starts: they belong to another run. One edit is beyond what the check can see: a config you change by hand and then change back to the very same text, while Household writes nothing in between, reads as never changed. Before it replaces anything, Household copies what is there now the same way (`pre-restore-<time>` in the list), so a restore can be undone by restoring that copy. The copies Household takes before a plugin upgrades its data hold your config too, with its keys and tokens, readable by you only, like the copies taken before a release migrates.

If a restore stops midway, nothing changes until it is finished: Household won't start, export, import or migrate, and `house` commands won't change settings. `house migrate restore <backup>` again finishes it, and `house migrate restore --abandon` puts back what was there before it. `house status` and `house doctor` say which. Each can be run again if it stops too.

Copies made by earlier releases aren't checked as a pair (`house migrate backups` marks them "older"). One that holds only the database (an older release's copy before a plugin upgrade) is restored only with `house migrate restore <backup> --database-only`, which puts back the database and keeps your config as it is now. Do that only if you know what changed since: a workspace or bot you deleted and made again since the copy would see the old one's data, such as its connected accounts and history. The restore says so again when it is done; check your workspaces before you start Household.

If an update finds records of sideworkers or scout runs it cannot read, it keeps them aside, as they were, and runs without them; `house doctor` says how many. Once you have looked, `house migrate forget-unreadable` drops them.

Updating to v0.29 changes nothing in your config or database for scouts. Earlier releases' named scouts, capabilities, routine lists and bots' drafts are kept exactly where they were, turned off ([Scouts before v0.29](../scouts/#scouts-before-v029)): `house scout legacy` lists them, `house status` shows a notice about them until `house scout legacy --dismiss`, and `house doctor` notes what is left. Going back to v0.28 is a matter of installing it again: it finds them as they were. "Hide from bots" is written in a form v0.28 reads the same way, and "Scouts may use" is kept in the database, where v0.28 does not look.

### How Household checks the images bots run on

Every bot runs in a VM booted from its harness's image, which a release downloads from the registry it was published to. A name and a version tag in a registry can be pointed at other files later, by anyone who can publish there, so Household does not trust them. Each release carries the exact digests (content fingerprints) of the images it was built and tested with. Household downloads an image only by its digest, and checks what it got against the digest before any bot starts on it. An image that doesn't match is refused, and Household never falls back to a tag or to some other image.

What this protects against: an image replaced in the registry after the release, and a download altered on its way to you. It doesn't protect against a release that was compromised when it was built: the digests are the ones its build produced.

`house update` downloads and checks the new release's images before it switches to it, so the restart doesn't wait for a download. The first update into a release that pins its images comes from an older `house`, which doesn't do this yet: that once, the images download when Household starts. Once an image has been downloaded, Household keeps it and starts bots without the network. If a pinned image isn't there yet and can't be downloaded (you're offline, the registry is down), the bots on that harness don't start, and Household's log and `house doctor` say why. Each restart or `house reload` tries the download again. `house images` shows each harness's image and whether it is downloaded and verified, a harness plugin's too whether it is on or off, and `house images pull` downloads them now.

A release also publishes a standard scout image for each harness: the harness's image with a browser, Node.js, Python, ffmpeg, yt-dlp, git and the usual command-line tools already in it, every one of them pinned, and the image itself pinned by digest like the harness images. Every scout boots it, so a scout installs nothing when it starts. It is a separate download of several hundred megabytes on top of its harness's image, once per release, kept on your disk like the harness images (`house images` lists both). Household downloads it ahead of time for each workspace whose scouts are on, when it starts and after each reload, once per image while it runs (if it is removed later, the next scout downloads it again), and `house update` and `house images pull` download it with the harness images; a scout that finds it missing downloads it before its VM is made. That download never holds up anything else: your bots, other workspaces and restarts go on meanwhile. `house doctor` and `house images` say whether each one is downloaded and verified.

Running Household from a source checkout is different. A checkout of a release tag, with the images' sources unchanged, pulls them by the digests published with that release, as an installed release does (and builds them from the checkout if it can't). Any other checkout builds them itself, and `house doctor` says so; it builds the scout image on the harness image it resolved, the first time a scout needs it (or ahead of a run while some workspace has scouts on). Until then `house images` and `house doctor` say, for each harness whose scout image is built here, that it is built with Docker on first use, and `house images pull` doesn't build it. A scout image pinned by a release needs no Docker. A scout's card names its image by the release's digest, the one `house images` shows, or says it is built from your checkout, and a scout approved on a digest never starts on an image built here instead.

## Change settings from the command line

The `house` commands that change settings work whether Household runs or not. While it runs, a command goes through it, as the admin does: the same checks, the same change, applied at once. If Household doesn't answer clearly (it stops, fails midway, or takes longer than a minute), the command says it may or may not be done and is never repeated by itself: look with `house ls` or the admin before you run it again. While Household is stopped, the command changes household.yaml itself; meanwhile Household won't start, and a restore or an import won't run (they say a command is running). A second `house` command waits a few seconds for the first, then says which one is running.

A few changes have no counterpart in the admin, so they're refused while Household runs, with what to do instead:

- `house secret set --keep-value` with a `--host` the secret didn't go to: sending a typed secret's saved value to another host. The admin asks for the value again instead; give it with `--value`, or stop Household first. Narrowing a secret's hosts, or adding a host to a value a credential source gives, goes through.
- `house onboard --cli` for a workspace you already have: with Household running, onboarding makes a new workspace through Household's own setup, so it offers only a new one. Change an existing workspace, or its channels, in the admin (`house dashboard`).

A page or a command that saves a whole setting at once saves only over what it showed. That covers a shared folder, a workspace's budget and features, an inbox and a bot's subscription to it, the scouts' size and harness, and a connection's bots and access. It covers sideworker profiles too, which only the admin edits. If the setting changed since (in another tab, a command, a bot's approved request, or a save that Household hasn't applied yet), the save is refused with "changed since you looked" and nothing is written: look again and make your change there. A stale page can't put back a bot you removed from a folder, an inbox or a mailbox, for example. The scouts' size and harness are saved together, so a refusal saves neither. For a setting kept in household.yaml, Household can't tell after a restart what an older page showed, so that page's save is refused too; the one exception is a setting the page showed as not set, which is still checked against that. A connection's bots and access are checked against what the page showed, restart or not. `house inbox show` prints the inbox's revision, and `house inbox set` with it in the file is refused the same way; a file without it is saved as given.

`house onboard --cli` asks everything first and saves at the end, as one change: if something it chose changed while you answered (another command or the admin wrote the settings meanwhile, a key was replaced), it stops, and nothing is written. A key you sign in to on the way is saved as you sign in, and stays; a bot's webhook you agree to remove is removed right away.

## Run it in the background

`house start` runs Household in your terminal, and it stops when you close it. To keep it running without a terminal, from each login and through a reboot, run it as a login service:

```sh
house service install    # run Household when you log in, and again whenever it exits
house service status     # whether it is on, what runs now, and what it still lacks
house service remove     # stop Household and stop running it at login
```

Turning it on or off is a command in a terminal on this computer, never the admin: turning it on can stop the very Household the admin talks to. The admin's **Settings** page shows whether it is on, what runs, and what it lacks, with these commands to copy. `house onboard --cli` offers it at its end ("Run Household when you log in?"), where nothing else runs Household yet; the answer yes is your word to stop the Household that setup started and run it under the service.

On a Mac the service is a launchd agent of your user: it runs while you are logged in, and stops when you log out (a Household that runs with nobody logged in is a system service, which an administrator sets up and Household leaves alone, below). On Linux it is a systemd user service, which runs while you are logged out only with lingering (below). What it guarantees:

- **It starts Household again whenever it exits**, a clean exit too: a service that restarts it only after a failure can leave it down.
- **It gives Household time to stop.** A stop takes at most 120 seconds from its signal, up to 100 of them waiting for a sign-in renewal under way to save its new tokens (the only live ones until then). The service asks its manager for 150 seconds before a kill, and on Linux it sends the stop to Household alone, not to the renewal it waits for. launchd may hold a service to a shorter limit (60 seconds has been reported) when it is unloaded or force-restarted, so Household never has launchd kill it: it asks Household to stop, waits until it is gone, and only then unloads the service. A service that kills Household sooner can lose that sign-in, and you sign in again.
- **It survives updates.** It runs the `house` that install.sh links to the current release, so an update changes nothing in it, and on a Mac it starts Household through `/bin/sh`: macOS ties a background service to the exact program it starts, and `/bin/sh` stays the same across updates, so it comes up on the first try after one. `house update` restarts Household through the service once the new release is in place (`house service restart` does the same by hand), and says so when the service's settings are older than the new release's: `house service install` then updates them. If the new release fails to start, the service stays installed and keeps trying, and its log says why; go back as below.
- **One Household at a time.** `house service install` while Household runs in a terminal or in the background asks first, then asks that Household to stop, waits until it has, and installs the service, which starts it again; its bots keep running. Only the Household you confirmed stops: one started since, or run with other folders, refuses. If the install fails, the Household that ran is started again in the background, and the command says so once it answers, or tells you to start it. A Household that doesn't answer is never stopped for you: stop it first. While the service runs Household, stop and restart it through the service, not with Ctrl-C or `house start` (`house stop` refuses it).
- **It touches only its own file.** Installing it again changes nothing when it is already there and current; one from an older release is rewritten, keeping the config and state folders it gives Household. A file Household didn't write at its place (a service you set up by hand, or another program's) is never replaced or removed, and a job loaded under its name without its file is never taken over or stopped: `house service install` and `house service remove` refuse, and say what to do.
- **A restart acts only on evidence.** `house service restart`, and so `house update`, restarts Household only when its file is there, the service is loaded, the Household running is the one the service runs, and the service runs this installation's `house`: never while Household runs outside it, nor a service you stopped by hand or one whose last start failed. Each says so, and what to do instead.

`house doctor` warns about a service of this Household in your own folders (`~/Library/LaunchAgents`, `~/.config/systemd/user`) that lacks these settings, runs one release's `house` instead of the link, or whose command can't be read from its file (a script of yours, say: its settings are checked, what the script does isn't). System services are not checked by doctor; `house service install` only looks whether one runs Household.

**On Linux, lingering** decides whether your user services run while you are logged out. Without it, the service starts when you log in and stops when you log out. `house service status` says when it is off; to keep Household running after you log out, enable it once (it may need an administrator): `sudo loginctl enable-linger $USER`.

**The service's PATH** has to find `python3` and `openssl`. On a Mac it is Homebrew's folders and the system's; on Linux, systemd's default for user services. `house service status` says when one isn't found there.

**If you run Household some other way**, as a system service of a dedicated user, under another supervisor, or with a service of your own, `house service install` sees that and refuses to install a second one beside it: keep managing it that way, or remove the other one first. It refuses too while a service file or folder can't be read, or a service runs `house` some other way than `house start`, as it can't tell whether that one runs Household, and a second Household under it would compete with this one. That includes a system service file your user isn't allowed to read at all (some programs install one only the administrator can read): Household names the file. Make it readable, or run Household without its login service: `house start` yourself, or a service of your own (below). A service that doesn't run `house` at all is someone else's, whatever its PATH or paths name. A service you wrote yourself needs the same settings as the one Household writes (below).

<details>
<summary>Managing it yourself</summary>

`house service install` writes `~/Library/LaunchAgents/dev.agents-household.house.plist` on a Mac, with your home in place of `/Users/YOU` (and a `HOUSEHOLD_CONFIG_DIR` or `HOUSEHOLD_STATE_DIR` when you use other folders than the default ones):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.agents-household.house</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>exec "/Users/YOU/.household/bin/house" start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>150</integer>
  <key>StandardOutPath</key><string>/Users/YOU/Library/Logs/household.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/household.log</string>
</dict>
</plist>
```

- Start it: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.agents-household.house.plist`
- Restart it: `launchctl kill SIGTERM gui/$(id -u)/dev.agents-household.house`. Household stops in its own time and `KeepAlive` starts it again. Never `launchctl kickstart -k` or `bootout` while it runs: both kill Household once launchd's own limit passes (60 seconds has been reported, whatever `ExitTimeOut` says).
- Stop it: send it that SIGTERM, wait until its process is gone (`ps -p <pid>` with the pid `house service status` shows finds nothing: Household stops answering before it has finished stopping), then `launchctl bootout gui/$(id -u)/dev.agents-household.house`. After a change to the plist, start it again with `bootstrap`; if that reports an I/O error right after `bootout`, run it again a moment later.
- Its output: `~/Library/Logs/household.log`

On Linux it writes `~/.config/systemd/user/household.service`:

```ini
[Unit]
Description=Household

[Service]
ExecStart=%h/.household/bin/house start
Restart=always
RestartSec=5
TimeoutStopSec=150
KillMode=mixed

[Install]
WantedBy=default.target
```

- Start it, and at every login: `systemctl --user daemon-reload && systemctl --user enable --now household`
- Stop it: `systemctl --user disable --now household`
- Restart it: `systemctl --user restart household`
- Its output: `journalctl --user -u household`

A service set up from an earlier version of these examples may lack `ExitTimeOut`, `TimeoutStopSec` or `KillMode`, or start `house` itself instead of through `/bin/sh` (macOS then refuses its first start after each update, and launchd tries again ten seconds later): add what it lacks, or stop it, delete it and run `house service install` (which never replaces a file it didn't write).

</details>

## Stop Household

```sh
house stop
```

`house stop` stops a Household that Household itself started in the background: the one `house onboard` or `house key signin` starts when none runs (and the one `house service install` starts again if the install fails), which has no terminal to press Ctrl-C in. It stops it the same way Ctrl-C does: it takes no new work, lets work under way save (a sign-in being renewed can take up to two minutes to keep its new tokens), and exits. The command waits until Household has really exited and let go of its state folder, and says so. If that takes longer than two and a half minutes, it says what is still running and exits with an error: Household gives itself two minutes, so something holds it up, and its log says what it was doing. With nothing running, it says so, and that is no error.

A stop doesn't stop your bots' VMs: as through a restart, they run on, and Household picks them up again when it starts. While it is stopped they get no messages and reach no network.

A Household started any other way is stopped the way it was started, and `house stop` refuses it, stopping nothing, with how:

- **In a terminal** (`house start`): Ctrl-C there.
- **By its [login service](#run-it-in-the-background)**: `house service remove` stops it the same graceful way and keeps it from starting again, until `house service install`; `house service restart` restarts it.
- **By another service, a script, anything else**: the way that was set up.

`house stop` also refuses while a service it can identify is set up for the same Household, even for a Household started in the background, since such a service may start it again once it stops: its login service for this Household, on or off (turn it off with `house service remove`, then run `house stop` again), a job its service manager says runs it, any service file of `house start` for the same state folder (yours or the system's), or one that runs `house` some way it doesn't read. A service of another Household, with other folders, doesn't count. A file at the login service's own place that can't be read refuses too, saying so; unreadable files elsewhere (some programs install a system service only the administrator may read) don't. It doesn't guess which process supervises which: it relies on how Household was started, which Household records itself when it starts it, and on the same look for services as `house service status`.

A Household from a release before `house stop` (right after an update, say) doesn't say how it was started, so it isn't stopped either: Ctrl-C where it runs in a terminal, or, for one setup started in the background, SIGTERM to its process, which is the same stop. `house stop` never suggests a command to end a process by its number: by then that number may be another process's.

Stopping is a command in a terminal on this computer, not something the admin offers: once Household stops there is no admin left to start it again, and bots never get a way to stop it.

## Check that it runs and read the logs

`house status` shows whether Household and each bot run; `house doctor` lists what the machine, config and keys still need (with Household running, also a Telegram bot whose token Telegram refuses, or a Slack app whose token Slack refuses), and the VMs of bots taken out of `household.yaml` by hand, kept until you remove or restore them.

```sh
house logs --problems                       # only what went wrong
house logs --bot <bot> -f                   # one bot, following new lines
house logs --bot <bot> --kind network       # its network requests, and why one was denied
house bot logs <workspace> <bot> --source setup
```

The admin shows them under **Logs** on a bot's page. A bot that keeps trying a host its network policy does not allow gets one line for the first denial and, some minutes later, one that counts the repeats and how long they went on ("×129 more in 6 min"), not a line each. Requests an [HTTP endpoint](../channels/) refuses are counted the same way, and are no problem unless one address keeps on. Backups: [Back up and move](../backup/).

An error inside Household that nothing else handled does not stop it once it has started: its log says "an unexpected error" with a ref, its kind and its words with every secret taken out, and it runs on; `house status` and `house doctor` count them since the start. Please report one with its log line. If such errors come in a loop (more than five in a minute that would each have crashed it), Household stops cleanly and exits with an error, so that its service starts it afresh; your bots' VMs run on through that. One during the start still stops the start. An error that comes from a [plugin](../plugins/)'s code turns that plugin off and leaves the rest running. Something that keeps Household busy without failing (a hang) is not caught this way: if `house status` gets no answer, restart Household.

What a bot or its VM wrote (its logs, its screen, its files, scripts and memory) reaches your terminal with its control characters shown as codes (`\x1b[2K`), so nothing in it can move the cursor, hide or rewrite lines, or set your clipboard. Line breaks and tabs stay as they are. For a file's exact text, `house skills cat --json` and the `--json` of the scout and capability commands give its text as JSON.

## Troubleshooting

### Household won't install or start

- **`house: command not found`.** Add `~/.household/bin` to your `PATH`.
- **No virtualization.** On Linux, join the group of `/dev/kvm` and log in again; on a VPS, pick one with KVM.
- **`python3` or `openssl` missing.** Install it; for a service, check that its `PATH` finds it.
- **"a daemon is already running".** Your service probably runs it: `house service status`. In the service's log, a few of these lines right after `house service install` are the service waiting for the Household it takes over to stop.
- **It stops right after starting.** Read its last lines or the service's log, and run `house doctor`.

### A bot doesn't start or answer

- The first start takes a minute or two; if longer, read its setup log and fix a failing setup script on its **Environment** tab.
- Check that you are an owner and the bot is in that channel; see [Channels](../channels/).
- Look at **Console**: the harness may be waiting for an answer on screen.
- **Its harness stopped** inside its running VM (a crash, out of memory): Household notices within a couple of minutes, or as soon as a message can't reach it, and starts that harness again in the same VM, its conversation going on; its chat says it started. What it was answering then is lost: write again. Quitting the harness yourself in `house bot attach` counts too: it is back within about two minutes; to keep it stopped, stop the bot instead. If it keeps stopping (three starts in half an hour, for a bot and its sideworkers together), Household leaves it stopped, tells you once in its chat, and keeps its messages: fix the cause, then restart the bot or run `house reload`, and it is watched again. A restart or stop of a bot whose harness isn't running goes ahead at once: there is nothing to save its work. A bot paused for a backup, disabled or unavailable is never started this way.
- Use each Telegram bot token in one place only; `house status` and `house doctor` (with Household running) flag a channel that does not receive.
- **Unavailable** on its card, or in `house status`: its settings don't work as they are, and it says what it needs (its harness, model, key or sign-in). It is stopped with everything of it kept; fix that and it starts again. See [when a bot can't run as configured](../bots/#when-a-bot-can-t-run-as-configured).
- **A banner over the whole workspace**: the workspace is paused, because its config can't apply as written. See below.

### A workspace is paused

Household refuses some settings when you save in the admin or the CLI: an owner whose id its messenger can't have or listed on the web chat, bots that together are bigger than the workspace's budget, a channel whose messenger doesn't take its settings or that lists a bot the workspace doesn't have, a volume for such a bot or inside another, a scout blueprint or capability that names what isn't there, two secrets on one variable. A save never adds such a problem. Typed into `household.yaml` by hand, such a workspace holds up no other: every other workspace applies as usual, and the next reload **pauses** this one until you fix it. Until that reload, whatever reads the config meanwhile (an approval, a new secret, a sideworker's start) finds it and refuses: it grants nothing, and asks for the reload itself.

- **Its bots wait.** Each is unavailable, needing its workspace: stopped with its VM, home, memory, scheduled tasks, grants and connected accounts kept, and its conversation not reset. This is the same whether it was running before or Household just started.
- **Nothing of it runs or opens.** Its channels are closed and its inboxes aren't checked, its bots reach no host and get no secret, and no sideworker or scout starts in it, whether a bot or you ask. A network approval decided meanwhile grants nothing.
- **It stays yours to see and edit.** Its bots, channels, inboxes, connected accounts and scheduled tasks are listed as they are written, its channels and inboxes marked paused. An inbox you edit meanwhile is saved without its connection test, and checked once the workspace runs. Its web chat stays open on this computer: you read its history there, and what you write is kept for the bot until it runs again. A question a bot asked before the pause takes no answer meanwhile: nothing reaches its VM. A disabled bot still reads as disabled.
- **Saving into it works** when the save adds no problem (renaming a bot, editing an inbox, or a budget still too small that it already had): Household takes it, and the admin and the CLI say the workspace is still paused, and why. A save that adds a problem, or changes the budget or a bot's size and still doesn't fit, is refused as anywhere else.
- **Nothing of it is cleaned up meanwhile.** Its sideworkers, scout runs, grants and requests stay as they are, even for a bot the same edit removed or a feature it turned off; that takes effect once the workspace runs again.
- **What reaches its bots waits.** Messages and inbox events stay in their queues, in order, and are delivered once it runs.
- **Where it shows:** a banner on each of the workspace's pages and its bots' in the admin, `house status`, `house doctor` and the reload's warnings say "workspace … is paused", and why. The reason names the thing by its place and says what is wrong with it ("channel 2's settings: port: a port is 1 to 65535", "volume 1 is for a bot this workspace doesn't have"), never what you typed; saving the same change in the admin says it with the names.
- **Fix it** (the owner's id, a bot's size, turn a bot off or remove it, raise the budget, or correct the setting it names) and reload: the workspace starts as written, with the temporary access you had granted its bots and that hasn't run out. What pauses a workspace is its config alone: its enabled bots at the sizes you gave them against its budget. Sideworkers and scouts never pause it: each starts only if it fits.

### Settings this Household doesn't have

A `household.yaml` from a newer Household, or one whose harness, messenger or feature was removed, may hold what this one can't use. It starts all the same and keeps each such part's values and comments, whatever you save elsewhere:

- **A key of a provider no harness takes:** kept, and its value goes nowhere; its bots are unavailable until they get a key that works. See [Provider keys](../keys/#a-key-household-can-t-use).
- **An owner on a messenger Household doesn't have:** kept, and makes nobody an owner. It doesn't pause the workspace: its other owners and the web chat's stay. See [Channels](../channels/#owners-and-guests).
- **A channel of a kind Household doesn't have:** unavailable, its bots running in their other places. See [Channels](../channels/#a-channel-household-can-t-use).
- **A feature Household doesn't have** under a workspace's `features`: kept and ignored. The features it has keep their switches and defaults.
- **A `plugins` section,** for the whole Household or under a workspace: reserved for plugins. Household reads nothing in it and keeps its values and comments. It must be a map, and a whole number in it past 9007199254740991 (2^53 − 1) must be quoted: YAML would round it, so Household refuses the file until it is.

`house doctor` and each reload's warnings list them; none of them pauses anything. Saving through the admin or the CLI still refuses a provider, messenger or feature Household doesn't have.

### The model stops answering

A Claude sign-in ends about once a month and after a restore: sign in again in **Settings → Keys**. Until then its bots run but get no answers, and `house status` and `house doctor` name the key. A ChatGPT sign-in that can't be renewed makes its bots unavailable after a minute, and each bot's chat says so; they start again by themselves once it works. A used-up allowance stops answers until it resets. See [Provider keys](../keys/#when-a-sign-in-has-no-token).

### A bot can't reach a site

`house logs --bot <bot> --kind network` says why a request was denied. See [Network and secrets](../network/).

### The admin does not open

- **"That link expired or was used".** Run `house dashboard` again.
- **"port 8780 is taken".** Set `daemon.webPort` in `~/.config/household/household.yaml` and restart.
- **On a remote server**, forward the port from your computer (`ssh -L 8780:127.0.0.1:8780 <server>`), run `house dashboard --no-open` on the server, and open the link on your computer.

### Something broke after an update

Go back to the release before, as in [Update Household](#update-household), and report the problem on [GitHub](https://github.com/underwear/household/issues).
