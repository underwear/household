# Provider keys

A provider key is the model account your bots run on: a Claude or ChatGPT subscription or a pay-per-use API key. One Claude Max sign-in can run all the family bots. Bots never hold it; Household adds it to their requests, like any [secret](../network/).

## Subscription or API key

- **A subscription** costs its monthly price and no more. Its use comes in windows, such as 5 hours and 7 days, shared by every bot on the key and your own use of that account. When a window is used up, the bots get no answers until it resets. Best for personal bots and everyday use.
- **An API key** is billed per token, with no windows and no refusals. A bot that wakes for every inbox event adds up. Best for a busy, unattended bot, or to keep bots off your own subscription.

Start with a sign-in. Move a bot to an API key or a second subscription when it crowds out your own use.

| Kind | For | Billed | Renew | Account connectors |
| --- | --- | --- | --- | --- |
| **Sign in to Claude** | Claude Pro, Max or Team | Subscription | Sign in again about once a month | claude.ai connectors |
| **Claude subscription token** (`claude setup-token`) | Claude Pro, Max or Team | Subscription | After a year | None |
| **Sign in to ChatGPT** | ChatGPT Plus or Pro | Subscription | Household keeps it fresh | ChatGPT apps |
| **Anthropic API key** / **OpenAI API key** | Your Console or Platform account | Per use | Never | None |

Claude keys fit Claude Code; ChatGPT and OpenAI keys fit Codex. A sign-in doesn't touch the Claude Code or ChatGPT on your computer.

## What you decide

- **Overage.** Once a Claude window is used up, Household refuses the bots' requests. Turn on **Go on in overage** under the key's **Edit** if a bot must not stop; Claude bills the extra usage apart.
- **Which workspaces.** Every workspace may use every key unless you tick the ones it is for under **Edit**.
- **Auto mode's checks on an API key.** Claude Code's auto mode checks risky actions first. On a subscription those checks are free; where they can't reach the session, as can happen on an API key or an Enterprise sign-in, Claude Code would run them as its own requests, billed to the key's account, and asks first. Household brings you that question as a card: **Continue** keeps auto mode for the rest of that session: its classifier requests may be billed to the key's account, and it won't ask again in that session (on that bot, for up to a day). **Cancel** stops the action and the turn, and it asks again before the next such action. If a Claude Code update words the notice differently, it waits in the terminal instead.
- **Account connectors.** A bot on a sign-in can use the connectors or apps set up in that account: a switch on its **Harness** tab, off by default. Its sideworkers get them too; Household never turns them on for scouts. For a ChatGPT sign-in the switch tells Codex in the bot's VM whether to use the account's apps; it is not network isolation: the apps answer on the same host as the model, so a bot on that sign-in could still reach them itself.

⚠️ With account connectors, the bot acts as you, with every connector of that account and whatever access you gave each one there. For narrower access, such as read-only on one mailbox, use the workspace's own [Connectors](../connectors/).

## Saved keys are write-only

Once saved, a key's value never comes back in the admin or the API, and `house ls` doesn't print it either. You see what tells keys apart: for an API key or token, its last four characters, its length and a fingerprint (the start of the value's SHA-256), so you can match it with your own copy. Keep that copy in your password manager.

To change a key, paste the new value. An empty field keeps the old value, but only while the destination stays the same: moving a key to another provider needs the value again. So anyone who gets into your admin session can replace your keys, but can't read them or send them somewhere else.

Two things do hold the values, on purpose:

- **Backups.** [`house export`](../backup/) writes your keys, secrets and tokens in plain form, so a restore works. Keep the file private: it is written readable by you only, so store it where you keep passwords, or encrypt it.
- **The config file** on this computer, readable only by your user.

Removing a key removes everything Household keeps for it: for a sign-in to Claude or ChatGPT, its stored login and tokens go too (copies in backups made earlier stay), also when you remove it with Household stopped. A removal that is interrupted, or whose stored login can't be deleted at that moment, is finished the next time Household starts. The sign-in may still be listed in that account's own settings, where you can revoke it as well.

Removing a key stops any renewal of its sign-in that hasn't reached the provider yet at once (one that already handed its refresh token in may save what it got, which is then deleted with the rest; it never delays the deletion), and its stored login is deleted within moments; if Household stops or crashes before then, it finishes the deletion when it starts again. The name can be used again once the sign-in data is gone, normally within moments. One that takes longer (its stored login can't be deleted right now) is said when you remove the key, and `house status` and `house doctor` list it, with why, until it is gone. Until then, while Household runs, adding a key of that name or signing in under it is refused ("key 'claude' is still being removed: try again in a moment, or use another name"), so a new sign-in is never mixed up with the one being deleted. With Household stopped, a key of that name can be added; the old sign-in's data is then deleted when Household next starts. A sign-in key can't be changed into a pasted key in place: remove it first, then add the pasted key.

`house dashboard` doesn't show a key either: it prints a one-time sign-in link for the admin that expires within a minute.

## When a sign-in has no token

Household renews a sign-in's token before it runs out. If a renewal fails, the token in use goes on until it runs out; then Household tries again at once and says in its log that the token was withdrawn. Meanwhile a bot's request on that key is told to try again shortly, or refused at once if the sign-in has ended. Nothing goes out without a token.

What happens to the bots depends on the harness:

- **A ChatGPT sign-in:** if no token is back within a minute, its bots become **unavailable**, needing their key, and each bot's chat says so once. Messages to them wait. When the sign-in works again (renewed, or signed in again), they start again by themselves.
- **A Claude sign-in:** its bots keep running and get no answers until it has a token again, then answer at once with no restart. A sign-in that ends is reminded in their chats.

Either way, `house status` and `house doctor` name the key and its bots until it has a token again.

## Signing in again

**Sign in again** on the Keys page (or `house key signin claude-signin <name>` again) keeps the key and every bot on it. Household first runs the whole new sign-in: the link, your code, and a check that it is the same account. Only then does it replace the stored login with the new one, so the bots go without a token for a few seconds, not for as long as you take on the provider's page. If anything fails before that point, the previous sign-in is left unchanged.

A Claude key stays with the one account it was first signed in to: its organization, your personal Claude or your team. A sign-in for another organization is refused before anything changes ("that Claude sign-in is of another account than key 'claude'"). To use the other account, sign it in under another key name, or remove the key first.

Household tells accounts apart only by their organization. Two people of one Claude organization count as one account to it. So if another member of your team signs in again under a team key, the bots on it use that member's claude.ai connectors from then on.

Removing a key or signing it in again while its sign-in is being saved is refused, not queued: try again in a moment. If Household stops or crashes in the middle of saving a sign-in, the next start undoes the unfinished save and says so; sign in again.

## When Household holds a sign-in back

Household serves a Claude sign-in's token only when it is sure the token belongs to the key's organization. When it isn't, the key's bots get no answers, and the Keys page and `house ls` say why and what to do (with Household running: `house ls` asks it), as do `house status` and `house doctor` for a key a bot runs on:

- **A renewal's new tokens couldn't be confirmed yet.** Each renewal is confirmed before its tokens are used: Claude says which account the new tokens belong to, and it has to be the key's. If that check didn't complete (Household stopped in the middle, say), Household asks Claude again automatically while the Claude sign-in plugin is on and a bot uses the key: after 5 minutes, then less often, up to about four hours in all. The log has a line for each check that couldn't confirm the account, and bots on the key are told that the renewed sign-in is waiting for a check. When it can't confirm the account in the end, it says so. With no bot on the key, or if it stays this way, sign in again.
- **A renewal came back signed in to another account.** Household keeps those tokens aside and never uses them, also after a restart. Sign in again, or remove the key.
- **Its sign-in data doesn't match the key.** The stored login names another organization than the key, or one of its files is missing. Sign in again.
- **A crash left its sign-in data unfinished.** Sign in again, or remove the key.
- **Another sign-in was saved beside a renewal, and neither could be confirmed.** See the next section. Sign in again to be sure, or remove the key.
- **It couldn't be checked as Household started.** Restart Household to check again, sign in again, or remove the key.

### A sign-in saved beside a renewal

A renewal uses up the old refresh token and gets a new one. If the key's stored login changes meanwhile (an older Household, a copy put back by hand, a backup restored while Household was stopped), Household decides by which refresh token that copy holds, and never deletes a copy that might be the only working one on local evidence:

- **The copy still has the refresh token the renewal used up**, rewritten or with another access token: the renewal's result is its successor. It is checked as usual, then used.
- **The copy has the renewal's own refresh token**: both are the same sign-in. Household keeps whichever access token runs longer, judged from the two files themselves, not from this computer's clock, and never holds the key back for it. When it can't tell, it keeps the copy.
- **The copy has a refresh token of its own** (a newer sign-in made elsewhere, or an older backup): Household keeps both and checks each with Claude. A copy Claude confirms is kept, also when both are confirmed; otherwise a renewal Claude confirms is used. When neither can be confirmed, both stay and the key is held back ("another sign-in was saved beside a renewal"); the next start checks them again. Sign in again to be sure, or remove the key.
- **The copy is no sign-in of the key** (half a file, another account's): Household keeps both and holds the key back for repair; once the copy is a sign-in of the key again, the next start decides as above.

Sign-ins saved by Household 0.26 or earlier are kept as they are, and so are sign-ins saved by 0.26 if you go back to it and then update again. Household can tell when such a sign-in's files don't match its key, and then serves nothing. It can't tell when 0.26 stored another organization's tokens under the key's own details: a renewal that 0.26 got back for another account, or a 0.26 crash in the middle of saving. Those tokens are then used as the key's. If a key from 0.26 behaves as if it belonged to someone else, sign in again.

Your Claude account's email and organization name are shown only to you, in the admin's Keys page and `house ls`, and only when they look like an email and a name. Bots never see them: not in their chats, their tools or the reminders. A key added by a sign-in has the note "Claude sign-in"; a note an older Household wrote from the account's details shows as "Claude sign-in" too, while a note you wrote stays yours.

## Signing in to ChatGPT again

**Sign in again** on the Keys page (or `house key signin codex-chatgpt <name>` again) keeps the key and every bot on it. Household first runs the whole new sign-in: ChatGPT's device page, the code you enter there, and a check that it is the same account. Only then does it replace the stored login with the new one, so the bots go without a token for a few seconds, not for as long as you take on ChatGPT's page. If anything fails before that point, the previous sign-in is left unchanged.

A ChatGPT key stays with the one account it was first signed in to. A sign-in for another ChatGPT account under the same key name is refused before anything changes; earlier Households moved the key's bots to the other account instead. To use the other account, sign it in under another key name, or remove the key first.

Removing a key or signing it in again while its sign-in is being saved is refused, not queued: try again in a moment. If Household stops or crashes in the middle of saving a sign-in, the next start undoes the unfinished save and says so; sign in again.

## When Household holds a ChatGPT sign-in back

Household serves a ChatGPT sign-in's token only when the stored login is of the key's own account. When it isn't, the key's bots get no answers, and the Keys page and `house ls` say why and what to do, as do `house status` and `house doctor` for a key a bot runs on:

- **A renewal's new login waits to be checked.** Each renewal's new login is checked against the key's account before it is used. Household retries automatically while the ChatGPT sign-in plugin is on and a bot uses the key; if it stays this way, sign in again.
- **A sign-in was saved beside a renewal.** If the key's stored login changes while a renewal is under way or Household is stopped (an older Household, a copy put back by hand, a backup restored), Household decides by the refresh token that copy holds, as for Claude sign-ins: a copy that still has the refresh token the renewal used up is replaced by the renewal's result once it is checked; a copy with the renewal's own refresh token is the same sign-in, and Household keeps whichever access token runs longer (the copy when it can't tell), never holding the key back for it. A copy with a refresh token of its own (a newer sign-in made elsewhere, or an older backup) can't be checked with ChatGPT the way Claude sign-ins are: ChatGPT's tokens say only whose they are. Household uses the copy whose tokens were issued later, judged from the two files' own tokens, not from this computer's clock, and keeps the other aside, never deleting it. If ChatGPT then refuses the copy in use at its next renewal, Household switches to the one kept aside, once; if that is refused too, it holds the key back. When the two were issued at the same time, or it can't tell, it keeps both and holds the key back. Sign in again, or remove the key. If what is left there is no usable sign-in, Household keeps both and holds the key back for repair until it is one again.
- **A renewal came back signed in to another account.** Household keeps that login aside and never uses it, also after a restart. Sign in again, or remove the key.
- **Its sign-in data doesn't match the key.** The stored login is of another account than the key, or can't be read. Sign in again.
- **Its sign-in data was left unfinished.** A crash, or an older Household stopped in the middle of writing it, left it so; Household keeps what is there for repair. Sign in again, or remove the key.

ChatGPT sign-ins saved by earlier Households are kept as they are, and keep working if they match their key. Your ChatGPT account's email and plan are shown only to you, in the admin's Keys page and `house ls`. A key added by a ChatGPT sign-in has the note "Household ChatGPT subscription" unless you give it one.

## A key Household can't use

A key's provider belongs to the harnesses that take it. When `household.yaml` has a key of a provider no harness of this Household takes (its harness was removed, or the file comes from a newer Household), the rest still works:

- **The key is kept and unused.** Its values and comments stay in the file, and its value goes nowhere: no bot runs on it, and the admin shows nothing of the value. **Settings → Keys**, `house doctor` and the reload's warnings say why.
- **Its bots are unavailable,** needing a key: stopped with everything of them kept, until the harness is back or you pick another key on each bot's **Harness** tab. Every other bot runs, and you can add, change and remove other keys meanwhile; the key itself can be removed once no bot names it.
- **Saving refuses such a provider.** Household adds or changes a key only to a provider it has; editing the key's note or workspaces keeps its provider as it is.

## Set it up

Add keys under **Household → Settings → Keys** and pick one on a bot's **Harness** tab. A sign-in gives a link to open on any device; an API key comes from the [Claude Console](https://platform.claude.com/settings/keys) or [OpenAI Platform](https://platform.openai.com/api-keys).

Sign-ins are made by the running Household, whether you start one in the admin, with `house key signin claude-signin <name>` or `house key signin codex-chatgpt <name>` (`house key claude` and `house key codex` still work) or in `house onboard`: Household is the one place that holds and renews them, so a sign-in at the terminal and a renewal never get in each other's way. If Household isn't running, `house key signin` starts it in the background first, as `house onboard` does.

Like a Claude sign-in, a ChatGPT sign-in is made and renewed by the provider's own program in a small throwaway VM, here one of the Codex image, so Household carries no Codex of its own. On a computer that has never run a Codex bot, the first ChatGPT sign-in or renewal downloads that image first, which can take a few minutes. While you enter the code, a ChatGPT sign-in holds that small VM for up to 15 minutes; it goes as soon as you finish or cancel. Household only ever shows you ChatGPT's own device page and the code from it.

For a key you paste, the admin's setup and `house onboard --cli` show the steps to get one (for a Claude subscription token, the command to run on any computer); neither runs a program for you.

Claude sign-ins come from the built-in plugin **Claude sign-in**. Turned off, its keys get no token: their bots keep running and get their messages, but each request they make with that sign-in is refused, saying the sign-in's plugin is off; each such bot's chat is told once each time you turn it off (a start that finds it off tells none); Household keeps their stored logins whatever the plugin's state. With Claude Code turned off you can still sign in to Claude; a sign-in is renewed only while a bot runs on it.

ChatGPT sign-ins come from the built-in plugin **ChatGPT sign-in**. Turned off, its keys get no token: their bots stop, with their sideworkers and scout runs, their messages waiting, and start again once it is on (Codex never runs without its token); each such bot's chat is told once each time you turn it off (a start that finds it off tells none); Household keeps their stored logins whatever the plugin's state. With Codex turned off you can still sign in to ChatGPT; a sign-in is renewed only while a bot runs on it, so with Codex off its logins are kept as they are until Codex is on again.

Before a Claude sign-in ends, Household reminds you in the bots' chats; once it has, press **Sign in again**. Do the same after a [restore](../backup/).
