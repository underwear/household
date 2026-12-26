# Connectors

A connector gives chosen bots one of your outside accounts, as you: a mailbox, a calendar, your documents, a chat, a task list. A bot uses it when its work needs it ("find last week's invoice", "move Friday's call") and never wakes up because of it. The admin lists the kinds you can connect today, with each one's setup; more will come.

## First, check what is already there

- **A connector** lets a bot look things up and act in an account. It never wakes the bot.
- **An inbox** brings a bot events from outside, such as new mail or an alert: a subscription, not access to an account. See [Inboxes](../inboxes/).
- **A channel** is where you talk with your bots. A chat you talk in is not a chat bots can read, and the other way round. See [Channels](../channels/).
- **Your Claude or ChatGPT account's connectors** (Drive, Jira, GitHub…) work for a bot on that sign-in, as that account, once you turn on **Claude.ai connectors** or **ChatGPT apps** on its **Harness** tab. See [Provider keys](../keys/).
- **An MCP server** for any other service: ask the bot to add one. See [MCP servers](../mcp/).

## How it works

**Per account and per bot.** Each account belongs to one workspace and stays private until you pick bots. Sideworkers get their parent's access; [scouts](../scouts/) never get any. A bot in a family group shouldn't hold your work mailbox: what it reads can end up in that chat.

**Access stays with the bot until you change it or delete the bot.** A bot you disable, or one Household doesn't start for now, can't use its accounts meanwhile, and uses them again once it runs: nothing to pick again, and reconnecting or pairing the same account again keeps it (signing in to a different account makes a new connection, for bots that can use it now). Only your own choice under **Bot access**, or deleting the bot, takes its access away; deleting a workspace removes its accounts. A bot you took out of `household.yaml` by hand keeps its access, shown under **Bot access** as unavailable: turn it off there, or delete the bot with `house bot remove`.

**Changing bots or access takes effect at once.** Whatever a bot was doing in the account when you take it off, or lower the access, stops: a search under way is cut off, and changes waiting for your approval are cancelled. `house connector access <workspace> <kind> <id> --bots a,b --access read|ask|full` does from the terminal what **Bot access** does in the admin. While a connector isn't working you can still take bots or access away, never add them.

**A bot deleted and made again is a new bot.** Access belongs to the bot you chose, not to its name: a bot made again under the same name gets none of the old one's accounts until you pick it.

**Going back to an older version.** From 0.22 on, Household keeps which bots use each account in its own records. Go back to 0.21 or 0.20 and your accounts stay signed in, but no bot uses them there until you choose their bots again; the older version's admin shows a reminder in place of the bots. When you update again, Household takes what you chose in the older version, even if that was no bots at all, and never gives an account to more bots than you last chose. A connection you left unchanged there comes back with the bots and the access you had chosen in 0.22.

**Access: Read only, Ask me first or Full access.** One choice per account, made when you connect it and changed under **Bot access**:

- **Read only**: bots look things up; nothing in the account changes.
- **Ask me first**: every change (an email, an edited file, an event, a post, a task) comes to your chat with the bot as a card showing exactly what it will do. Something sent as you (an email, a WhatsApp or Slack message) is shown as the message itself, with whom it goes to (the address on a line of its own, and any hidden character shown as a code), and asks Send or Don't send; sending a Gmail draft sends what its card shows, recomposed as a new email in the draft's thread (the draft is then deleted), never the draft as stored, and only if the draft wasn't edited while the card waited. A draft with inline images (a signature logo, say) can't be sent this way: an inline image is part of the HTML layout, which the card can't show as it would look, so send it from Gmail yourself or use an attachment. An email Household can't show faithfully, such as text in an unreadable encoding or recipients it can't read as addresses, is refused instead of sent. Any other change says what changes. Approving applies exactly that, and the card then says how it went (Sent ✓ and the time); denying changes nothing. A card expires after ten minutes, and changing the account's access cancels the ones waiting; a restart keeps them waiting (see [Approvals](../approvals/)). You can also decide on the [Approvals](../approvals/) page of the web admin: a change or an email waits there when the bot is in no channel with you.
- **Full access**: bots make changes in your name without asking.

Choose **Read only** unless changing things is the bot's job, and **Ask me first** for a bot that reads text from strangers. Household never repeats a change whose outcome is unclear: check the account before asking the bot again.

**A connector that fails stays on its own.** If one kind of connector stops working (its saved data can't be read, say), its bots can't use it, and the other connectors and the rest of Household carry on. `house status`, `house doctor`, `house connector ls` and the admin's Connectors page say which one and why; the log has the details. Household tries it again at each reload, and once it works its bots use it again, with the access they had. Meanwhile, removing a workspace, or a bot taken out of `household.yaml` by hand, is refused: Household can't tell which bots that connector's accounts are shared with, so it can't take them off or know that nothing of the bot is left there. Try again once it works.

**Household makes the calls, not the VM.** Sign-ins and passwords stay on your computer and in your [backups](../backup/), never in a VM. What a bot reads goes to its AI provider and may be quoted in its chat. See the [Privacy Policy](../../privacy/).

⚠️ **A connector that can change things is a way out the network allowlist doesn't cover.** A bot reading text from strangers can be tricked into sending what it knows to someone, as you. With **Ask me first** you see each change before it happens; with **Full access** you don't.

## Connectors that come from plugins

A kind of connector can come from a [plugin](../plugins/) instead of from Household itself. The plugin knows how to
talk to its service; everything around it stays Household's, the same as for its own connectors:

- **Which bots use an account, and with what access**, is your choice in Household, never the plugin's. The plugin
  never sees which bots you picked; it can't give an account to a bot, or move one account's bots to another.
- **The bots' tools are Household's.** A bot gets the same three tools for every kind (list its accounts, see what it
  can do, make a request), described in Household's words: what a bot reads through them is outside content, never
  instructions, and a change acts as you only for what the people it works for asked. A plugin may add a short note
  about its service; it can't change the rest. A change it makes goes through the account's access and your cards as
  any other, and an answer too large for a bot is refused, not cut short.
- **Signing in is framed by Household.** Each kind says how an account is connected, and one dialog in the admin, and
  `house connector add` in the terminal, do it for every kind:
  - **a sign-in page**: you sign in on the provider's own site, and it returns to Household. Household sends your
    browser only to the sites the plugin named when you added it, and only with a sign-in it started itself, so a link
    someone else made can't connect an account to your Household. From the terminal you get a link to open in the
    browser where the admin is signed in (`house dashboard` signs one in); the link itself signs nothing in, and works
    once, for ten minutes.
  - **a page whose address you paste back**: for a service that can't return to your computer. Household checks the
    address you paste (that it is the page the plugin named, from this sign-in, opened once) before the plugin gets
    the code in it.
  - **a code** to enter on the provider's site, which Household waits for.
  - **a form**, such as an API key. A secret you type is used once and never shown again, nor written to the log, and
    from the terminal it comes from a file or the keyboard, never the command line.

  Every way ends the same: which bots, and what access.
- **Reconnecting** an account (from its row) starts from what it shares now, and asks the provider for no more unless
  you choose more. It keeps its bots only when you sign in to that same account again; what waited for your approval on
  it is cancelled. Signing in to another account makes a new connection, and the old one
  stays as it was. Connecting an account a second time replaces the first connection the same way.
- **While its plugin is off** (or not working), its tools are gone, its accounts are listed with what they need, and
  you can still change their bots and access; connecting and disconnecting wait until the plugin is on. A workspace
  removed meanwhile has its accounts forgotten once the plugin runs again.

## Google

Google comes as a [built-in plugin](../plugins/#built-in-plugins), on by default: one Google sign-in shares Gmail, Drive
and Calendar, or only the ones you pick (a new connection starts with all three ticked; picking none is refused), and you
can connect several accounts, each with its own access and bots. You sign in on Google's own page, from the connect dialog in the admin or from the terminal
(`house connector add <workspace> google` gives you a link to open in the browser where the admin is signed in).

- **What Google lets it change** depends on the access you choose: **Read only** asks Google for reading alone; **Ask me
  first** and **Full access** ask to change things too. If you leave a permission unticked on Google's page, that service
  stays readable but bots can't change it; reconnect the account to grant it. Reconnecting asks for the services the
  account shares now unless you tick more.
- **A draft is always sent as the email it reads as**: under every access, Household reads a draft into an email (its
  recipients, subject, text and attachments), sends that as a new message in the draft's thread and deletes the draft;
  it never sends the draft as stored. A draft it can't read faithfully is refused.
- **Turning it off** takes its tools from your bots at once and cancels changes waiting for your approval; its accounts,
  with their bots and access, stay as they are for when it is on again.

Google lets an app reach your Gmail, Drive and Calendar only through a sign-in client Google has reviewed. Household's comes with its official releases; a copy built from source has none, so it can't connect Google accounts: its connect dialog says so. Install a release to connect Google.

## Slack

The Slack connector comes as a [built-in plugin](../plugins/#built-in-plugins), on by default: bots search and read
your Slack workspace as you (messages, threads, files, people), and post, react or share a file as you when their
access allows it. It is not a chat channel: nobody talks to the bots through it. To talk to your bots in Slack, use a
[Slack DM](../channels/#slack), a separate plugin. Connect several Slack users, or workspaces, each with its own access
and bots.

- **Two ways to connect.** Sign in through Household's Slack app: Slack's page ends on a Household page showing an
  address, which you paste back into the connect dialog (or into `house connector add <workspace> slack`). This works
  when Household runs on a server too, and the code in that address is useless without the key your Household kept.
  Or paste a user token of a Slack app of your own (`xoxp-…`), if you'd rather not use Household's app; give it the
  user token scopes listed below, and keep token rotation off.
- **What Slack lets it change** depends on the access you choose: **Read only** asks Slack for reading alone; **Ask me
  first** and **Full access** ask to post, react, upload and mark conversations read too. A change needs its own
  permission on the account: one the account lacks is refused before anyone is asked; reconnect the account to grant it.
  An account whose sign-in allows no changes at all (one connected **Read only**, or a token without those permissions)
  says so in the admin and in `house connector ls` whatever access you give it: its bots change nothing through it until
  you reconnect it allowing changes.
- **A file shared** is read once from the bot's outbox when it asks: the card shows its size and checksum, and those
  exact bytes are what Slack receives, even if the file changes before you answer.
- **Sign-ins through Household's app renew themselves.** Slack hands out a new pair of keys from time to time; Household
  keeps the new pair at once, even if you turn the plugin off at that moment, so the account stays connected.
- **Turning it off** takes its tools from your bots at once and cancels changes waiting for your approval; its accounts,
  with their bots and access, stay as they are for when it is on again.

The scopes a token of your own app needs: to read, `search:read`, `channels:read`, `channels:history`, `groups:read`,
`groups:history`, `im:read`, `im:history`, `mpim:read`, `mpim:history`, `users:read`, `users:read.email`, `files:read`,
`reactions:read`, `usergroups:read`; to change things too, `chat:write`, `files:write`, `reactions:write`, `im:write`,
`mpim:write`, `channels:write`, `groups:write`. A token with any other scope is refused: give the connector a token of
its own.

## WhatsApp

WhatsApp has no sign-in for apps, so Household joins your account as a **linked device**, like WhatsApp Web: **Add connector → WhatsApp**, give it a name, choose access and bots, then scan the QR code (WhatsApp → Settings → Linked devices → Link a device) or ask for a pairing code to type on the phone. Connect several numbers the same way; each has its own name, access and bots.

- **Bots read what Household has kept**: the recent history WhatsApp shares when linking, and every message from then on. WhatsApp has no way to fetch older chats on demand.
- **Edits and deletions keep everything.** An edited message keeps every earlier text; one deleted for everyone stays, marked deleted (and by whom, if a group admin did it), with its text. Household saves a deleted message's file when WhatsApp still gives it out; other files are fetched from WhatsApp when a bot asks, and old ones may have expired there.
- **Keys and history stay on this computer**, in Household's database and its [backups](../backup/). Don't run a restored copy while the original still runs: WhatsApp may unlink the device, and you pair it again.
- **The phone must come online now and then.** WhatsApp unlinks devices of a phone that stays offline for about two weeks, or when you remove the device on the phone. The connector then says **Pair again**; pairing the same number keeps its history.
- **Sent means sent from this device.** A message you approve counts as sent once Household's linked device has sent it; WhatsApp's delivery isn't awaited, and the card says so.
- ⚠️ **This is not an official WhatsApp app.** WhatsApp may block numbers that send like robots. Keep bots to **Read only** or **Ask me first** unless sending is their job.

## Microsoft To Do

Microsoft To Do comes as a [built-in plugin](../plugins/#built-in-plugins), on by default: bots read and keep your
lists, tasks and their checklists (To Do itself, not Planner or the My Day view). You can connect several Microsoft
accounts, personal or work, each with its own access and bots.

- **You sign in with a code.** Household shows you a short code and Microsoft's page; you enter the code there, from any
  device, and sign in as usual. Only you see the code, in the connect dialog or in the terminal (`house connector add
  <workspace> microsoft`), and it is good for ten minutes. A work account may need its administrator's approval first,
  or may not allow signing in with a code.
- **What Microsoft lets it change** depends on the access you choose: **Read only** asks Microsoft for reading alone;
  **Ask me first** and **Full access** ask to change tasks too. An account signed in for reading stays read only
  whatever access you pick later: reconnect it to allow changes.
- **A change can be made only if nothing changed meanwhile**: a bot that read a task can ask to edit it only if it is
  still as it read it, so an edit someone made in between is not overwritten. If the outcome of a change is unclear,
  Household says so and never repeats it.
- **Turning it off** takes its tools from your bots at once and cancels changes waiting for your approval; its accounts,
  with their bots and access, stay as they are for when it is on again.

Disconnecting removes the sign-in from Household; the app's permission stays on your Microsoft account until you remove
it there, in your account's app permissions.

## Disconnect

Disconnecting cuts the bots off at once, cancels changes waiting for approval and deletes the stored sign-in (for Slack, its token is also revoked at Slack; for WhatsApp, also the kept chats, and the device is unlinked from the phone); what bots already read stays in their history. To revoke fully, also remove Household's access at the provider: its connected apps (for Google, [your Google Account's connections](https://myaccount.google.com/connections), which covers every Household signed in to that account), or the app password you made for it.
