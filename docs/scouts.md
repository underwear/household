# Scouts

A scout is a separate agent in a disposable VM that your bot starts for one errand it shouldn't do itself: "read the reviews of this 3D printer", "find me a bus from Barcelona to Andorra tomorrow". Household's standard scout comes with a browser, base tools, the open internet when you allow it, and no context about you. It waits for your OK, reports to you, and is deleted when it's done. Household creates new workspaces with scouts off: turn them on in the workspace's **Features** or with `house features <workspace> scouts=on`.

## Why not let the bot do it

Your bot holds a lot: your files, its memory, your connected accounts. Reading forums or comparing prices means visiting sites you don't know, any of which can carry text written to trick an AI, or an exploit for its browser. Approving every site one by one is no answer either. A scout goes there instead, carrying nothing of yours but what the errand needs, so a tricked scout has little to give away, and what it read reaches your bot only if you pass it on.

## How an errand goes

Say you ask your assistant for bus tickets from Barcelona to Andorra.

1. **The bot writes the brief and asks for a scout**: the task, where it may go (the open internet, or only the hosts the errand needs), and what it brings along.
2. **You approve it.** A card in the chat shows all of it before anything starts: the task, every host it may reach with its port, the hosts of its harness's provider it always reaches, the image it runs (the very one its VM is made from: a release's by its digest, the same digest `house images` and `house doctor` show, or built from your checkout), each secret with the hosts it is filled in on, the data the bot passes by name and size, and where it reports. Nothing starts until you press **Run**.
3. **It works in its own thread**, where you can follow it and brief it yourself. A bot may instead ask to run it right in the conversation it was asked from, where the chat allows it; the card says which.
4. **It reports to you**, not to the bot. A scout has just been all over the internet and may have picked up instructions meant to trick an agent: letting it talk to your bot directly would let it talk your bot into things. Your bot automatically gets only the status: done, failed or blocked. The report itself reaches the bot only if you read it and pass it on.
5. **You close it**, which deletes its VM, or keep it for more. Nothing carries over to the next run.

## Your bot keeps an eye on it

The bot that started a scout can see how it is doing: how many steps it took, which tools it used, how many domains it visited, never which ones. If it doesn't like what it sees, it can stop the scout on its own, without asking you.

## Where it may go

- **Open internet**: any public host, on the usual web ports (443 and 80). For reading and browsing.
- **Only these hosts**: up to 32 names, a name with a port, or every subdomain of one (`*.example.com`). For an errand that carries a credential: it can reach nothing else.

Either way a scout reaches public addresses only, never your local network or this computer, and always the hosts of its harness's provider (the card lists them). Mid-errand it can ask you for one more host, for that run only. Only your own start (below) may open every port.

Plain `http://` sites on port 80 work too, under the same rules: in its browser (Playwright's library, its test runner and its `playwright` command go through Household's proxy for both kinds of address) and in command-line tools that follow `HTTP_PROXY`. Household passes such a request on as it is and never fills a secret into it: a secret's placeholder sent over plain HTTP stays a placeholder, since anyone on the way could read it. One request goes per connection, its body limited (8 MiB, with a single stated length), and a request that is malformed or names a user and password in its address is refused. The scout's own proxy credentials never go with it.

Its browser runs with Chromium's own sandbox off, as Playwright starts it by default. The scout's VM is the boundary Household relies on: the scout is treated as untrusted whatever it reads, and a page that broke out of the browser would reach only what the scout itself already can. This hasn't been tried with the sandbox on inside a scout's VM yet.

## What it brings along

**Workspace secrets, as placeholders.** A bot can name a workspace secret only if you turned on **Scouts may use** for it in **Secrets**. That switch is separate from **Hide from bots**: allowing scouts to use a secret changes nothing about which bots get it, and a secret only scouts should use is one you hide from bots (you can choose both when you add it). The scout gets a placeholder, never the token, and Household fills in the real value only on the secret's own hosts that the scout's network reaches, as the card showed. A host you allow later fills none in. Turning **Scouts may use** off, or changing where a secret goes, takes effect at once, even for a scout already running, and a secret taken away from a running scout stays away for the rest of that run; one taken away while a scout is still starting stops that start, even if you allow it again before the scout is up. A change to its hosts, header or variable turns the switch off for good, until you allow it again, even if you change it back, and even when you make the change with `house` while Household is stopped; a new value is just a rotation. Deleting a workspace takes its switches with it. A secret from a credential source, such as a [GitHub App](../github-app/), is never a scout's.

**Data the bot knows.** Some errands need what the bot already has: buying a ticket needs your passport number. The bot passes it with the scout's start; the card shows each piece by name and size, and warns when it is long. The data goes inside the scout's VM, in memory only, for that run, and is never saved.

**One more secret, mid-errand.** A scout that turns out to need another credential asks for it by name only, `secret_ask("passport_number")`, with no explanation: nothing it could use to talk your bot round. Only the bot that started it is told, and the bot decides from the task whether the request makes sense. A passport number for a ticket, perhaps; an SSH key for a production server, certainly not. It hands over a value it has, which reaches the scout only after you **Allow** it; or refuses, and that is final; or hands the question to you. Then Household asks you privately, in a private chat with the scout or else in the web chat, never in a group: you give the value for that run, and confirm it, or ignore the request and it expires. The bot never sees what you typed. The name of a request also shows to this workspace's bots in a scout's status, since a workspace is one trust zone.

Since nothing of yours is in a scout but what you approved, give it the least: a narrow network for an errand that carries a secret, no more data than the task needs.

## Starting one yourself

You can start a scout without a bot: **Start a scout** on the Scouts page, or `house scout run`. It takes the same task, network, secrets and data, needs no card, may open every port, and its thread opens beside a bot of yours, which hears nothing of it: no status, no request, no report. When such a scout needs another credential, it asks you directly, privately; if what you give can't be confirmed or put into its VM, the request ends and the scout is told; nothing is sent again by itself. It has no bot to send its report to: it shows you its work in its thread. Since there is no card, Household tells you when you start it which secrets will be filled in on which hosts, and which won't because their hosts are outside its network.

A run holds CPU and memory from the moment it waits for **Run**; see [Resources](../resources/).

## Routines

A routine is a saved scout brief: an errand you want done again and again, with blanks for what changes each time. "Find bus tickets from Barcelona to Andorra for {date}, in the {time_of_day}" is one, with a date and a choice of morning, afternoon or evening. It keeps the task, the network, the secrets it names, its size, how it reports, and which bots may use it.

**It grants nothing.** A bot uses one by name with the blanks filled in, and Household writes exactly the request the bot could have written itself: the same network rules (never every port), the same secrets you allowed for scouts, checked again at each run. Every run a bot starts still waits on its full Run card, with the routine's name and revision on top and the task as the scout will get it. So a familiar name never hides an unusual request: you read the same card as for any run, and press Run.

**It is private end to end.** A routine's task is yours, and the people in a group have not seen it. So a routine's scout works and reports only in your private chat with the bot that starts it, or in the web chat when there is none: never in a group or a group's thread, whatever the bot asks. Its Run card, its thread, and every card that quotes its task (passing a message, deleting its thread, a secret) come to you there. A routine says only whether its scout works in its own thread there or right in the private chat, and whether its bot may get what you pass on.

**Secrets can change under it.** A secret it names that scouts may no longer use (you turned **Scouts may use** off, or changed or deleted the secret) makes a bot's run of it refuse to start. The bot is told only that a secret is not available, never which: the Scouts page marks the routine as needing attention and names it to you, and Household's log says which one.

**Where routines come from.** After a run that went well, a bot can propose saving it ("do this every time I ask"): you get a card, privately, with everything the routine would hold, and nothing is saved until you press **Save**. A bot may propose a change only to a routine it may use; the card shows what each field is now, and who it would list. In the admin, **Review** opens the same proposal whole before **Save**. You can also save one from a run yourself (**Save as routine** on the Scouts page, `house routine add --from-run`), or write one from scratch: the admin's editor turns each {blank} in the task into a field where you pick its type and settings, offers the secrets scouts may use, asks you to choose the network, and previews the task filled in. Edit, rename and delete them on the Scouts page or with `house routine`; a change never touches a run already asked for.

**Blanks are typed.** A choice from a list you set, a number within a range (with up to two decimals), a date within a window of days from today (in Household's time zone), yes or no, or one line of text up to a length you set. A bot's values must fit, and text can't start a line of its own.

**Which bots.** When you save a routine you choose: every bot enabled now (listed by name then; a bot added later is not), only the bots you pick, or none, so only you start it. A bot you turn off for a while stays listed, and can use the routine again once it is on. A bot you delete is taken off every routine. One made again under its name is a different bot: it stays off, even when someone edits the routine for something else, until you list it again (the Scouts page and the proposal cards say "replaced since"). **Save as routine** offers the bot that ran the errand only while it is that very bot; otherwise you choose. A workspace deleted and made again under its name starts with no routines, also when you create it with `house` while Household is stopped.

**Starting one yourself.** **Start** on a routine, or `house routine start`, asks for its blanks and any data, shows you the task as Household fills it in (your data masked) and where it will work, privately, beside which bot, then starts exactly that, in exactly that place, as your own start (no card, like **Start a scout**). If the routine changed, was deleted and made again, or the bot's private place moved since you looked, the start is refused and you look again. Each piece of data needs a name of its own: a name given twice is refused. The run remembers which routine and revision it came from. Changing its secrets or its size for one start makes it your own manual run of that task, not the routine's.

Routines live in Household's database, not household.yaml: going back to an earlier release leaves them there unused, and runs started from them read as ordinary runs. Changes to routines need Household running.

## How long it takes to start

A scout boots its harness's standard scout image, which already holds its browser and tools: nothing is installed when it starts, and it runs no Docker. Once you press **Run**, the image is made ready first: when it is on your computer already, that is a quick check, and its VM boots in seconds. The first scout after an update, or after the image was removed, downloads it first (several hundred megabytes, once per release; Household usually has it ahead of time, see [Operating](../operating/)). Meanwhile the run reads as **getting ready** on the Scouts page and in `house scout`, its launch card says so, and the bot that asked for it is told it is starting; if the image can't be had, or the run is stopped or ends before its thread is there, the launch card and the run say why. A release's image, or a release checkout's, is downloaded or the scout doesn't start: it is never built on your computer instead. While it downloads, everything else goes on: your bots, other workspaces, restarts. Scouts waiting for the same image share one download, and stopping one leaves the download going for the others. A download Household started ahead of time for a workspace with scouts on goes on until it is done, even if the scout waiting for it is stopped; one started for scouts alone stops once none of them waits for it.

If the image goes missing between that check and its VM's start, the scout doesn't start and its card says so; run it again. A scout whose VM can't be made ends on its own, and a bot starting at the same time still starts. A running scout whose VM is gone (removed outside Household, say) or stopped ends too, failed, and its card and thread say so: Household never makes, starts or restarts a scout's VM again, since the data it was given lives in that VM's memory and its session with it. Run it again if you still need it. What you write in a scout's thread while it starts waits, and reaches it after its task, each message once. Up to 32 messages wait; more are not kept: Household's log says so, and a bot whose message you passed is told to send it again once the scout runs.

## Scouts before v0.29

Earlier releases had named scouts built from capabilities, bots' drafts of them and routine scouts that ran without asking. Since v0.29 there is one standard scout, and those are turned off but kept as they were. [Routines](#routines) take the place of routine scouts, with every run on its card. The Scouts page lists them as **Old scouts (inactive since v0.29)**, by name and count, and so does `house scout legacy`. A notice says once what stopped working, which keys that put a value inside a VM are gone, and which secrets stay hidden from bots until you allow scouts to use them; it stays until you dismiss it.

Going back to v0.28 finds them as they were. One thing can get in the way: v0.28 pauses a workspace when an old scout's capability uses a secret that is gone, or that bots get. It also pauses one when two secrets an old scout's capability uses share a variable. So showing such a secret to bots, deleting it, or changing its variable asks you to confirm first, saying so; hiding it again puts back what v0.28 needs. Deleting a bot is refused when taking it off an old scout's routine list would change anything else of the old scouts or capabilities, in any workspace (lists shared through YAML anchors): untangle them by hand first.
