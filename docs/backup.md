# Back up and move

One command saves your whole Household (every workspace and every bot) into a single file. Another puts it back, on this computer or a new one.

## What a backup holds

Your settings, keys, secrets and bot tokens; chat history, memory, scheduled tasks and connected accounts; every bot's home folder, and every sideworker's, its session with it (not the archived homes of deleted bots); the shared skills, ChatGPT sign-ins and the certificate the bots trust; and its own secret, which it uses to recognise what it has already seen, so a restored one remembers what it knew: when each key and token last changed, which tokens it made, which inbox alerts are already firing. A backup made by an earlier version has no such secret: restored from one, Household makes a new one and takes the alerts firing at that moment as already known, without telling the bots about them again.

It does not hold:

- **Claude sign-ins.** Each renewal ends the one before, so a copy would be dead within hours. After a restore, use **Sign in again** on the **Keys** page.
- **What a bot installed outside its home.** Its setup script brings that back.
- **[Shared folders](../volumes/).** Back up your own files the way you back up the rest of your computer.
- **Logs.**
- **[Local plugins'](../plugins/) code.** What they keep in Household's database and their settings are in it, and the backup lists every plugin it was made with; after a restore, a local plugin that was on shows "code missing" until you add it again with `house plugin add <folder>`, and a plugin this Household lacks is named, its data kept until you add it.
- **Changes waiting for approval.** A change or an email that waits for your decision is never carried: in the backup it is cancelled, without what it would send. Chat history is carried as it is, though, and an approval card posted in a chat is part of it: what a card showed (an email's recipients and text, a message to send) is in the backup with the rest of the chat.

⚠️ **A backup contains your keys and tokens in plain form**, on purpose: the admin never shows them, and a restore needs them. Anyone who gets the file gets your keys. Household writes it readable by you only; keep it like a password file, or encrypt it before it leaves this computer. A plugin whose data holds secrets of its own, such as the [GitHub App](../github-app/#the-private-key)'s private keys, is named in the backup, and `house export` and `house import` say so; Household 0.22 and 0.23 still restore such a backup.

## Make a backup

```sh
house export                          # household-YYYYMMDD-HHMM.tar.gz in the current folder
house export ~/backups/house.tar.gz   # or where you say
```

Household can keep running. While a bot's files are copied, everything that writes them pauses for a moment: the bot itself and any [sideworker](../sideworkers/) working in its home. Messages wait, and a stop is applied when the copy ends. Without Household running, don't start or stop bots by hand with `msb` while an export runs: Household can't see a bot that starts and stops again within one copy.

One backup or restore runs at a time, and Household doesn't start while an export without it, a restore, or `house parked` without it is running. An export started while Household is still starting is refused: run it again once Household is up. If an export is cut off while a bot is paused, the next start or export resumes the bot; `house doctor` says so, with the command, if that fails. An export or import works on a full copy of what it carries, keys included, in Household's own state folder (readable only by you), never in a shared temporary folder; one cut off leaves that copy behind until the next start, export or import removes it, and `house doctor` says where it is meanwhile. The archive itself is written beside the file you name, under a hidden name, and takes that name only once it is whole: an export cut off leaves no file under your name, and its part goes the same way as the copy. An existing file is never written over. Versions before 0.19 made that copy in the system's temporary folder: `house doctor` says what such a copy left there holds, as a problem while it has keys, data or homes and as a warning when it is empty or has none of them. Household never removes it from that shared folder: delete it yourself once no export or import runs.

## Restore or move

1. To move, [install Household](../start/) on the new machine but skip setup: your settings come from the backup.
2. Stop Household ([`house stop`](../operating/#stop-household) for one setup started in the background), then run `house import <file>`, `house doctor` and `house start`.
3. Sign in to Claude again if your keys use a Claude sign-in.

A backup records its settings and its database as one pair, taken at one moment, even while Household changes settings meanwhile; import checks the pair before it changes anything, and refuses a backup whose settings or database were changed or swapped since. (The one change the pairing can't see is a config you edit by hand and then put back to the very same text while the export runs: it reads as unchanged, which it then is.) A backup from an earlier release has no such record and is restored as before. Household 0.22 and later still restore a backup made now.

Import refuses to overwrite an existing Household. `--force` replaces it: your current settings, database and certificate are moved aside as `*.bak-…` files, and the bots' home folders are replaced. A backup from a newer Household is refused: run `house update` first.

Import also refuses while a sign-in of this Household was being saved or checked when it last stopped, `--force` included: start Household once so it finishes; if it stays, sign that key in again or remove it, then import. It also refuses while any bot or sideworker of this Household is still running: stop them first. Open sideworkers are restored with their sessions; one that was still starting gets its task again, and its bot's chat says so. A home larger than 20 GiB, or a whole backup larger than 200 GiB, is refused when it is made, since a restore would refuse it; a restore first checks there is room for it: it needs free space of about twice the backup's size, to unpack it and then to put the homes in place. If a restore stops midway, Household won't start on half of it. Run the import again with `--force`, or run `house import --abandon` to put back what it had moved aside; what the restore had written is kept beside it as `*.abandoned-…`, never deleted. Only the very backup it was installing finishes it: a different backup is refused until the stopped restore is abandoned, and so is any import once its abandon has begun. If the abandon finds something it had moved aside missing, Household stays stopped: check the settings and the database as they are, then `house import --abandon --yes` accepts that and lets it start. The same command clears a restore record that can't be read, keeping the file aside and putting nothing back. The bots' home folders it had already replaced can't be put back. For a home it was in the middle of restoring, `--abandon` or the import run again to its end removes the restore's half-made copy, as it does the restore's working copy (until then Household doesn't start, so a start removes neither); `--abandon` also puts the old home back if the restore had moved it aside and nothing is in its place yet. Otherwise the old home is kept beside the homes, never deleted, and `house doctor` says where it is, so you can move it back or delete it.

### Data Household can't use

A backup can hold something the restoring Household has no use for: sign-in data of a harness this version doesn't have, data newer than it reads, or a home or shared skills of a bot or workspace the restored settings don't have. Household never drops that and never puts it where it would be used. It parks it in its own state folder, out of reach of every bot, and `house status` and `house doctor` list it, each with its folder. A later backup carries parked data along. To use it, update Household, or sign in again where you're told to. `house parked` lists it, and the admin's Backup page shows it, each with what it needs. Once Household can use an entry (after an update, say), `house parked restore <entry>` puts it back where it belongs, never over a file already there: replacing one needs Household stopped and `--force`, and what was there is kept aside. A parked ChatGPT sign-in goes back, with Household running, only into a key that still names that account and has no sign-in being saved, checked or removed at that moment; the key then uses it from its next reload. While a key's sign-in is parked rather than where the key uses it, an export refuses instead of leaving it out, and says which entry to put back (or sign that key in again, or remove it). `house parked remove <entry>` deletes an entry for good. A sign-in file larger than 1 MiB (the most a sign-in keeps) is neither backed up nor restored: sign that key in again instead. An export refuses while a parked sign-in holds such a file, rather than carry what no restore could take back: remove that entry first. Parked homes and shared skills of bots or workspaces you no longer have can only be removed this way, or taken out of the folder by hand.

⚠️ When you move, stop Household on the old machine before you start it on the new one (`house service remove` if it runs as a login service there; see [Stop Household](../operating/#stop-household)). Otherwise both would answer the same bots.

## Crashes and power cuts

What Household writes for a backup, a restore and its settings is on disk before it counts as done, so a crash of Household or of the computer leaves each file either as it was or as it became, never half written. On a Mac, the disk may still hold recent writes in its own cache: a power cut (a Mac without a battery, say) can lose them. Household's database behaves the same way.
