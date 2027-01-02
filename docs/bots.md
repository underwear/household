# Bots

A bot is a long-lived assistant: a coding-agent harness such as Claude Code or Codex, running in its own microVM on your machine and answering you in your messenger. Unlike a chat window, it stays, and remembers that Anna is allergic to nuts. Claude Code and Codex come as built-in [plugins](../plugins/#built-in-plugins), on by default, which you can turn off like any other.

## Bots, sideworkers, scouts

| | Bot | Sideworker | Scout |
| --- | --- | --- | --- |
| What | Your long-lived assistant | Extra hands for one job | A disposable agent for one risky errand |
| Lives | Until you remove it | Until its job is closed | One run |
| Sees | Its home, memory, folders | Its bot's | Nothing of the bot |
| Access | The workspace's | Its bot's | Only what you approve on its card |
| Starts | When you add it | When its bot decides | When you press **Run** |

Projects and long-lived context belong to a bot, a parallel job to a [sideworker](../sideworkers/), an errand on a site you don't trust, or a purchase with your card, to a [scout](../scouts/). Household creates new workspaces with the last two off: turn them on in the workspace's **Features**.

## How it works

- **Its own computer.** It sees only folders you share and reaches out only through Household, holding placeholders, not your keys ([how it keeps you safe](../#how-it-keeps-you-safe)). For a new host, secret or folder it asks and waits.
- **Owners give orders.** It answers in the workspace's [channels](../channels/) and acts only for [owners](../channels/#owners-and-guests).
- **Messages wait their turn.** What comes while it works waits in its queue, in order, and goes once it is free. If its harness keeps refusing messages for 5 minutes (text left in its input box, say), its chat is told once that they wait, and why: clear it in its terminal or restart the bot.

### What survives what

| | Restart | New VM | Harness switch |
| --- | --- | --- | --- |
| Home folder, Docker, memory, skills, tasks | Stay | Stay | Stay |
| Packages outside home (**Setup** rebuilds them) | Stay | Gone | Gone |
| Running processes (**On start** restarts them) | Gone | Gone | Gone |
| The conversation | Fresh | Depends on harness | Fresh |

A new VM comes with each Household update and each change of harness or shared folders. [MCP servers](../mcp/) the bot added don't follow a harness switch: ask it to add them again.

## What you decide

- **One bot or several.** Separate bots when jobs touch different things: each has its own VM, files, memory, connectors and inboxes, so a mail bot tricked by a hostile email cannot reach the coding bot's projects. Each reserves [resources](../resources/). Bots share their workspace's hosts and secrets; for different ones, make another workspace.
- **Harness and key.** Anything the harness can do, the bot can do; the [key](../keys/) decides whose account pays.
- **Permission mode.** How often the harness asks before acting; Household's approvals apply in every mode. Keep the default, or go stricter for a bot with read-write folders you can't afford to lose.
- **Nightly restart.** Each night it writes a handoff note and resumes in a fresh session, staying sharp. Set it on the **Lifecycle** tab.

<details>
<summary>Why let a harness run without asking?</summary>

A harness that stops for every command is no use from a phone, and its prompts guard your own computer, which a bot does not run on. The VM is the boundary instead: a bot can break only its VM and what you shared with it, and reach only what the workspace allows. What crosses that boundary (a host, a secret, a folder, a scout run) still waits for you.

</details>

## Home place

Most of what a bot posts belongs to a conversation and stays in it. Some of Household's own posts belong to none: a message from another bot, a restart or a startup problem, a scheduled task, an inbox event, a sideworker whose thread is gone. Those notices and approvals go to the bot's **home place**, one per bot, so you know where to look.

- **By default** it is your private chat with the bot (the first of them, in the order of your channels, if it has several), else the [web chat](../chat/). Never a group: a family chat doesn't get your bot's approvals because someone talked there last.
- **Choose another** on the bot's **Channels** tab, or with `house bot set <workspace> <bot> --home <chat|web|default>`: the chat of a two-way channel the bot is in, or `web`. A negative chat id (a Telegram group's) is taken as it is: `--home -100…`.
- **A group as home** shows those notices and cards to everyone there; only owners can press them.
- **If its channel is down**, they go to the web chat until it is back.
- **If its channel was removed, or the bot left it**, it counts as no home set: they go to the default above, and the bot's Channels tab warns that the home names nothing any more.

## Set it up

Add a bot under **Workspace → Bots** with a [key](../keys/) and usually a [channel](../channels/). Mind three fields:

- **Name** is permanent; the display name isn't.
- **Channels**: a bot in no channel hears no one.
- **Size**: under 1 GiB a harness may run out of memory.

Its **Setup** script runs once per new VM, **On start** on every boot; failures show in **Logs**. Keep secrets out of both.

**Restart** gives a fresh session; **Disable** stops the VM and keeps everything; **Remove** deletes the bot.

A feature you toggle while a bot works restarts it between its turns. A new model, permission mode or key restarts it at once, with notice: the restart starts immediately, and the notice to save its work comes when its current turn ends, waited for up to 3 minutes, so a tool call that runs longer is restarted without it.

### When a bot can't run as configured

One bot whose settings don't work holds up no other: the rest of the workspace, and every other workspace, apply as usual.

- **A wrong model or reasoning effort** (a typo, a model the harness no longer has): a bot that has run since Household last started keeps running on the last model and effort that worked for it, on the same harness. After a restart of Household that memory is gone, and such a bot is unavailable until you fix it. Status, the admin and `house status` say it runs on its last working settings, and what is wrong. A change of harness, permission mode, settings or key is never undone this way: those your bot gets as you set them, or not at all.
- **Anything else** (a harness this Household doesn't have, a harness of a [plugin](../plugins/#turning-a-plugin-off) that is off, a key that is missing or not the harness's kind, a sign-in with no token, or a new bot with a wrong model): the bot is **unavailable**. Its VM is stopped and kept, never removed, and its conversation is not reset. Its home, memory, scheduled tasks, network grants, pending requests and connected-account bindings stay; its sideworkers and scout runs wait with it, and a sideworker it was starting starts once it is back (a scout run comes back without the data and secrets it held in memory, and is told so: see [Scouts](../scouts/#what-it-brings-along)); a scout run that was just starting is cancelled instead, and nothing but the run's own VM goes. Its scheduled tasks don't fire meanwhile.
- **A harness that is not working** (its [plugin failed](../plugins/#when-a-plugin-goes-wrong), not turned off): the bot is **kept as it is**, not made unavailable. Its VM is neither stopped nor restarted, and nothing is typed into it until its harness works again; changes you make to it wait until then (turning it off, deleting it or pausing its workspace still apply).
- **Messages for it** are kept in its queue, in order. Whoever writes is told once that it can't run right now (not why: that is for you); a bot using `house_send` and every request to an [HTTP endpoint](../http-endpoints/) are told so in their answer.
- **Fix it** and reload (saving in the admin does): the bot starts again on its own VM and gets what waited for it.

Status, the bot's card and page in the admin and `house status` say which bots are kept as they are, and why. These and `house doctor` say which bots are unavailable and what each needs: its harness, model, key, the plugin its harness comes from, its bot (for a sideworker or a scout run), or its workspace (one that is [paused](../operating/#a-workspace-is-paused)).

### Removing, disabling, taking out by hand

- **Disable** (or turning off a harness, a plugin or a channel) never deletes anything: the bot comes back as it was.
- **Remove**, in the admin or with `house bot remove`, deletes the bot: its VM, Docker disk and sideworkers, its memory, scheduled tasks, queued messages, history, last reply place, network grants, pending approvals, drafts and connected-account bindings, and its token. It also leaves every place in `household.yaml` that names it: channels, folders, scouts' routine lists, inbox subscriptions. A bot you add later under the same name starts empty and inherits none of it, not even its sideworkers' names. A bot that alone gets an inbox's events silently can't be removed until you subscribe another bot to that inbox or have it announce.
- Its **home folder**, with its sideworkers' own homes, is your choice, asked each time: **keep** it (the default) or **delete** it. A kept home moves to Household's archive of homes, `homes/archived/<workspace>/<bot>-<time>` in its state folder, with the bot's memory saved beside it as `memory.md`, so what it knew isn't lost. Household never gives an archived home to a bot again; copy from it what you need. Archives aren't part of [backups](../backup/), and stay until you delete them. A deleted home that can't be removed at once is listed by `house doctor` and removed on a later reload; it doesn't hold the bot's name.
- Deleting a workspace deletes all of its bots, with one choice for all their home folders.
- A bot added under the name of a deleted one gets the same thread or topic in each channel: that is the channel's place for the name, not the bot's data, and it stays.
- An inbox event that comes while a bot added again is waiting for its name's earlier deletion isn't delivered to it; it gets the events that come after it starts.
- A name in use by a sideworker or a scout run, or with an earlier deletion still under way, can't be given to a new bot until it is free.
- A new bot never takes over a home folder that was another agent's under its name, such as a closed sideworker's: that folder is archived first, and the bot starts with an empty home.
- Home folders from before Household recorded whose each one is get an owner when Household first starts after the upgrade, only when that is certain: a bot of your config keeps its home if its name was never a sideworker's, and a bot you had taken out by hand keeps its home while its VM is still kept (put it back and it is the same bot). Every other such folder is moved to the archive of homes as `legacy-<name>-<time>`, nothing deleted, and a bot of that name starts with an empty home; copy from the archive what you need. One a running VM uses waits until it doesn't; one Household can't move (a link, another disk) is left in place, `house doctor` lists it, and no bot of that name starts until you move it away yourself.
- A sideworker or a scout run is never removed as a bot: close it from its bot instead. A name a bot's sideworker once had is never given to another bot's sideworker, and if a bot of your config has that name now, deleting the first bot never touches it.
- A bot you take out of `household.yaml` by hand is only stopped: its VM, Docker disk, home and memory stay, and the admin's workspace list, `house kept` and `house doctor` show it. Put it back under the same name to run it again, delete only its VM there, or delete the whole bot with `house bot remove`.

Nothing of a bot goes before its VM is gone. A deletion that fails, or that a restart cuts off, is finished later, and a bot added back under that name waits for it, then starts on a new VM with a new, empty home; removing it again meanwhile is refused until the first deletion is done. A removal that waits for your confirmation while a bot of that name is back in `household.yaml` can't be confirmed: it would take that bot's files. Remove the bot again instead, choosing what happens to its files. When Household cannot tell that a VM is the one you asked to delete, it keeps it. Keeping a home needs it on the same disk as the archive: Household moves a home in one step and never copies one halfway, so a home elsewhere can only be deleted.
