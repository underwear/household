# Channels

A channel connects one of your messengers to your bots: a Telegram group with a topic per bot, say, or a DM with your own Slack app. You write there, bots answer there, and their questions and approval cards come to you there. Messengers are added over time; each one is a kind of channel.

The usual setup is one channel with just you in it and your bots in it. That is what [Quick start](../start/) makes, and most people never need more. Sharing a bot with other people or putting it in more chats are extras, further down.

## First, check what is already there

- **A channel** is for talking. Bots see only the chat you connect.
- **A [connector](../connectors/)** lets bots act in your accounts, such as your mail or your Slack workspace. A Slack channel is not a Slack connector.
- **An [inbox](../inboxes/)** brings a bot events from outside: new mail, an alert, a feed.

## Your channel

You are its **owner**: setup adds your messenger id, and bots take orders and approvals from you.

| Kind | Each bot gets | Pick it for |
| --- | --- | --- |
| **Telegram group with topics** | its own topic | several bots, each in its own place |
| **Telegram private chat, threaded** | its own thread | the same, without a group |
| **Telegram private chat, plain** | a share of one conversation | a single bot |
| **Telegram group, plain** | a seat in the group's conversation | bots among people: a family or team chat |
| **Slack DM** | the default in Messages, others in threads | you live in Slack |
| **HTTP endpoint** (beta) | requests to answer, one bot only | a voice shortcut or a script |
| **Web chat** (built in) | its own conversation | no messenger needed, and giving secrets |

Several bots share one channel. Talk to one in its topic or thread, by name (`Chef, plan dinner`), or by replying to it; the **default** bot gets the rest. **Stop** on a bot's message, or `/stop`, stops it. [Sideworkers](../sideworkers/) and [scouts](../scouts/) report in their bot's channel, each in a topic or thread of its own.

A channel's tokens (a Telegram or Slack bot's, an endpoint's) are write-only once saved: the admin and the API show what tells one apart, such as its bot's name and a bot token's last four characters and fingerprint, never the token. An endpoint token you typed yourself shows only that it is set, and since when: its last characters could help guess it. One made with **Generate** shows its last four and fingerprint too. To change one, paste the new token; leave the field empty to keep it. BotFather and Slack's app settings show their tokens again when you need them. An endpoint's token is shown once, in the form, when you press **Generate**: copy it before you save. A [backup](../backup/) holds them all, on purpose.

## The web chat

Every workspace has one more channel that you don't add: the [web chat](../chat/), in the web admin and the `house` command. Every bot is in it, always, and only you write there. It is where Household's notices and cards go when the channel they were meant for is down, and the safe place to type a `/secret`.

## Telegram

One Telegram bot from [@BotFather](https://t.me/BotFather) speaks for all the workspace's bots, in that workspace only. For a group, see [Before you connect Telegram](../start/#before-you-connect-telegram). You don't need a group's id: once you give the bot's token, the admin and `house channel chats` list the groups the bot is in, to pick from. A bot no channel runs yet is watched for two minutes, while you add it to the group or mention it there. Anyone can add a bot to a group of theirs under any name, so the groups an owner added it to come first and the rest are marked as someone else's. A bot an inbox reads is never listed: one bot has one reader. For a threaded chat, turn on **Threaded Mode** in BotFather's Mini App and stop users from creating threads. For a plain chat, press **Start**.

In a plain group, bots read the whole conversation and step in when you tag the bot, name them or reply to them, or when they have something you need; the rest they leave to the people. Turn the bot's **Group Privacy** off in BotFather or make it an admin, or Telegram shows it only what is addressed to it.

Bots send formatting, buttons and files up to 20 MB. In private chats they also send small widgets, such as a checklist you tap; a tap is never your approval. To revoke, remove the channel and `/revoke` the token in BotFather.

A chat of one bot is connected in one mode: a private chat threaded or plain, a group with topics or without. A second channel of the same bot and chat in another mode stays closed and says why. Telegram comes as a [built-in plugin](../plugins/#built-in-plugins), on by default: with it off, Telegram channels wait, kept as they are, until it is on again.

## Slack

Bots see only your DM with the app, not your Slack channels, and the app's tokens never reach a bot. Slack keeps slash commands, so type `!stop` and `!secret`, and delete your `!secret` message yourself.

<details>
<summary>Set up the Slack app</summary>

1. At [api.slack.com/apps](https://api.slack.com/apps), create an app from Household's [manifest](https://github.com/underwear/household/blob/main/src/plugins/slack/slack-app-manifest.json) and install it.
2. Copy the **Bot User OAuth Token** (`xoxb-…`) and create an app-level token (`xapp-…`) with only `connections:write`.
3. Copy your member ID (profile → **More** → **Copy member ID**); it becomes an owner.

Then add the channel as **Slack Bot DM**. To revoke, remove the channel and delete the app.

Slack comes as a [built-in plugin](../plugins/#built-in-plugins), on by default: with it off, Slack channels wait, kept as they are, until it is on again.

If Slack later refuses the app-level token (revoked, or the app removed), the channel stops receiving: the admin, `house status` and `house doctor` say so, and it receives again as soon as Slack accepts the token.

</details>

## HTTP endpoint (beta)

Some callers cannot hold a chat: a Siri shortcut, a home automation, a script. An HTTP endpoint lets them send a bot text and get its words back. Whoever holds its token is an owner or a guest, as you choose when you add it. Endpoints come with the built-in [HTTP channel plugin](../plugins/#built-in-plugins). See [HTTP endpoints](../http-endpoints/).

## Going further

### One bot in several channels

Add a channel and switch your bot on in it, and the same bot answers there too: in Telegram on your phone and in Slack at work, or in your private chat and a family group. It is still one bot, with one memory and one conversation, wherever you write to it. Add your id in each new messenger as an owner, so the bot knows it is you.

In a chat with other people, everyone sees what the bot posts, and what you told it in private can come up there. If that matters, give the shared chat a bot of its own.

### A channel Household can't use

A channel's settings belong to its messenger. When `household.yaml` lists a channel of a kind this Household doesn't have (its messenger was removed, or the file comes from a newer Household), the rest still works:

- **The channel is unavailable.** It stays in the file exactly as you wrote it, comments included, and Household opens nothing for it. The admin, `house status` and the reload's warnings say so, naming the channel and its kind.
- **Its bots keep running.** They are only missing that channel; a bot that had no other one is still yours in the web chat.
- **Nothing of it is lost.** Its conversations, history and the bots' last places in it are kept for when the messenger is back.
- **It can be removed, not edited.** Household can't check settings it doesn't know, so it shows only the channel's kind, name and bots, never its settings (its chat and token included); edit the file to change them. Saving refuses a new channel of a kind it doesn't have.

A channel of a kind Household has, but with settings its messenger doesn't take (a typo made by hand), is a problem of its workspace: the workspace is paused until it is fixed, and the channel says its settings need fixing, which setting is wrong and why, without showing what you typed. You can fix it in the admin: its edit shows the settings Household could read (never a token), leaves the wrong one empty with what is wrong beside it, and saving a right value resumes the workspace. Its chat is the exception: it names the channel, so a wrong one means removing the channel and adding it again. A bare number too long for YAML to keep exactly (a chat id of 20 digits, say) is refused wherever it is in a channel: quote it.

### Owners and guests

Anyone else who writes in a channel is a **guest**, unless you add them as an owner under **Workspace → Channels → Owners** (owners are per messenger: one Telegram id counts in every Telegram channel of the workspace).

- **Household enforces** that only owners approve what bots ask for (hosts, secrets, folders, scout runs, previews), stop a bot or send `/secret`.
- **Cards are visible, not pressable, to guests.** In a chat you share, everyone sees the cards a bot's request brings; a guest's press does nothing.
- **Group chatter doesn't move your notices.** Household's notices that belong to no conversation go to the bot's [home place](../bots/#home-place), however lively a group is; so do the cards of a turn the bot took only to follow a group's talk, not because someone addressed it.
- **Cards from a conversation that is gone go somewhere private.** When the chat a request was made in can no longer be reached, its card goes to the bot's private home: your private chat with it, else the web chat; never to a group.
- **An owner on a messenger this Household doesn't have** (one removed, or the file comes from a newer Household) is kept in the file and listed with why, and makes nobody an owner: it pauses nothing, and the workspace's other owners stay owners. You can remove it, not edit it; saving refuses adding one.
- **The bot decides the rest.** A guest's message reaches it marked as a guest's, and it is told not to carry out their orders. That is the model's judgement, not a wall: a guest can talk it round, like a web page can. A bot that shares a chat with guests should hold nothing you would mind them getting at: no connectors that change things, no private folders.

⚠️ Being an admin of a Telegram group does not make someone an owner, and until a messenger has an owner, everyone there is a guest. **Forward General** (off by default) sends messages in a Telegram group's General to the default bot, so anyone in the group can reach it as a guest.
