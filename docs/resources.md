# Resources

Every bot, sideworker and scout runs in its own VM, which takes some of your computer's CPU and memory. Each workspace has one budget for all of them, so a busy afternoon of sideworkers and scouts cannot starve your bots or the machine.

## How the budget works

- **Each bot reserves its size**, running or not. Only making it smaller or removing it frees that share; disabling it does not.
- **Scouts and sideworkers share the rest.** Each holds its VM's full size from the moment it is requested until its VM is gone.
- **A start that doesn't fit is refused.** The bot is told what is free and can pick a smaller VM, wait, or close a sideworker or scout. Nothing running is stopped to make room.
- **Bots bigger together than the budget are refused when you save**, and so is a change that would leave no room for the sideworkers and scouts running then. The admin's capacity dialog and `house workspace budget` go by the same rule. A disabled bot isn't counted here, but its size stays reserved, so sideworkers and scouts can't use it. The same sizes typed into `household.yaml` by hand pause that workspace until they fit: its bots wait, stopped with everything of theirs kept, and the other workspaces apply as usual ([how](../operating/#a-workspace-is-paused)).

## How big to make things

| What | Default | Starting point |
| --- | --- | --- |
| A bot | 2 vCPU, 1 GiB | Enough to chat, read mail and run small scripts. A coding bot: 2–4 GiB. |
| A scout run | 2 vCPU, 2 GiB | Enough for a browser. |
| A sideworker | none | The bot sizes each one for its job. |

Leave room for the sideworkers and scouts you expect at once: four default bots fill a new workspace's 8 vCPU, and then no scout or sideworker can start.

Change the workspace's total on **Workspace → Resources**, and a bot's size on its **Resources** tab; a new bot size applies on its next restart.

## Storage

A bot keeps its files in three places, and only two of them have a size:

- **Its home** is a folder on your computer, not a disk. It has no size of its own and grows into the free space of the disk it is on, but between two starts of its VM it can grow only by so much: 4 GiB by default, microsandbox's allowance. A restart gives it a fresh allowance. A bot that renders video or downloads datasets can use up that allowance long before your disk fills up.
- **Its system disk** holds what is installed outside the home, on top of the image. It has a fixed size, 4 GiB by default.
- **Its Docker disk** holds Docker's images, containers and volumes. It has a fixed size, 10 GiB by default; a bot made before a default changed keeps the disk it was given.

The admin and `house bot show` count each place by what it really holds, also while a bot is stopped or disabled:

- **The home** shows its size on your computer, never a bar or a total, since it has none. That size is measured at most once every 30 minutes, because walking a big folder is slow, so it comes with when it was measured. A home too large to measure within a minute says so, and is tried again only hours later.
- **The room left before the next restart** is microsandbox's own estimate, shown as "about X more (estimate)". It is counted lazily, so it can be off, mostly low after files are deleted. Where the free space on the disk holding the home is known and smaller, that is shown instead. Right after a restart it says it is not measured yet, until the first measurement of the new start; when the start cannot be verified, it says the room is unknown.
- **The two disks** show used of their own size, which is a real limit, and what they take on your computer: only what has been written to them, never their full size up front.

Free space on your computer is the outer limit for all of them. It is shown once for each disk that holds homes, system disks or Docker disks, so storage that microsandbox's configuration moves to another disk gets its own figure. Wherever that configuration puts microsandbox's storage, no bot can be given those folders as a volume. The system and Docker disks' fill and the home's size are kept for seven days with the other measurements.

A scout has a home of its own run (deleted with it) and a system disk, but no Docker disk: it runs no Docker. Its image, the standard scout image of its harness, is kept on your computer once per release, apart from any one scout, and `house images` shows it.

A bot and a sideworker see these figures, free space included, for themselves through their `disk_status` tool, since `df` inside the VM cannot tell them: it shows the home as what was there at the VM's start plus the allowance, which is no disk. A sideworker also sees the size of its bot's home, which it works in. Scouts do not get the tool.
