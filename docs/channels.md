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

Several bots share one channel. Talk to one in its topic or thread, by name (`Chef, plan dinner`), or by replying to it; the **default** bot gets the rest. **Stop** on a bot's message, or `/stop`, stops it. [Sideworkers](../sideworkers/) and [scouts](../scouts/) report in their bot's channel, each in a topic or thread of its own.

A channel's tokens (a Telegram or Slack bot's, an endpoint's) are write-only once saved: the admin and the API show what tells one apart, such as its bot's name and a bot token's last four characters and fingerprint, never the token. An endpoint token you typed yourself shows only that it is set, and since when: its last characters could help guess it. One made with **Generate** shows its last four and fingerprint too. To change one, paste the new token; leave the field empty to keep it. BotFather and Slack's app settings show their tokens again when you need them. An endpoint's token is shown once, in the form, when you press **Generate**: copy it before you save. A [backup](../backup/) holds them all, on purpose.

## Telegram

One Telegram bot from [@BotFather](https://t.me/BotFather) speaks for all the workspace's bots, in that workspace only. For a group, see [Before you connect Telegram](../start/#before-you-connect-telegram). For a threaded chat, turn on **Threaded Mode** in BotFather's Mini App and stop users from creating threads. For a plain chat, press **Start**.

In a plain group, bots read the whole conversation and step in when you tag the bot, name them or reply to them, or when they have something you need; the rest they leave to the people. Turn the bot's **Group Privacy** off in BotFather or make it an admin, or Telegram shows it only what is addressed to it.

Bots send formatting, buttons and files up to 20 MB. In private chats they also send small widgets, such as a checklist you tap; a tap is never your approval. To revoke, remove the channel and `/revoke` the token in BotFather.

## Slack

Bots see only your DM with the app, not your Slack channels, and the app's tokens never reach a bot. Slack keeps slash commands, so type `!stop` and `!secret`, and delete your `!secret` message yourself.

<details>
<summary>Set up the Slack app</summary>

1. At [api.slack.com/apps](https://api.slack.com/apps), create an app from Household's [manifest](https://github.com/underwear/household/blob/main/src/channel-adapters/slack/manifest.json) and install it.
2. Copy the **Bot User OAuth Token** (`xoxb-…`) and create an app-level token (`xapp-…`) with only `connections:write`.
3. Copy your member ID (profile → **More** → **Copy member ID**); it becomes an owner.

Then add the channel as **Slack Bot DM**. To revoke, remove the channel and delete the app.

</details>

## HTTP endpoint (beta)

Some callers cannot hold a chat: a Siri shortcut on a HomePod, a home automation, a script. An HTTP endpoint lets them send a bot text and get its words back, to show or read aloud. It is a beta: turn on **HTTP channels** in the workspace's features first.

An endpoint answers for one bot, at a path and port you choose. The bot sees the channel's name with every request, so name it after what calls it, and tell the bot what that is. A request carries the endpoint's token in a header; one without it is refused before the bot hears of it. A path that is no endpoint's gets the same refusal, which makes your endpoints' names hard to find by probing; refusals are logged as information, so a mistyped path shows up in the log (by its length and a short fingerprint, never as sent, since a path can carry a token), while a stranger knocking cannot fill the problems: an address's repeats are counted in one line (an IPv6 address by its /64), and only probing that keeps on is a problem, one line for it: an address refused 50 times within 10 minutes, 200 refusals from any number of addresses, or a flood too fast to log. With no bot on the endpoint, a request is answered with an error at once (503), so the caller knows nobody got it.

How long a request waits is up to you:

- **0 seconds**: the request gets your reply text at once, and the bot works on the message in the background. What it says then reaches nobody, and it is told so.
- **Up to 120 seconds**: the request waits for the bot to finish its turn and gets everything it said, or what it has said so far when time runs out, or your reply text when that is nothing. If the bot sends nothing at all during the turn that answers the request but ends that turn with words, those words are the reply.

One request waits at a time; another meanwhile gets the reply text at once, and its message still reaches the bot. Nothing can be pressed over HTTP, so the bot's questions and approval cards go to your messenger, where you last wrote to the bot.

⚠️ Whoever holds the token speaks to the bot as you: the endpoint's caller is an owner (remove that owner, and requests reach the bot as a guest's). Keep the endpoint on this computer or your home network; to reach it from outside, put HTTPS in front of it at your router. An address that keeps sending a wrong token is shut out for a while; requests with the right token still get through.

## Going further

### One bot in several channels

Add a channel and switch your bot on in it, and the same bot answers there too: in Telegram on your phone and in Slack at work, or in your private chat and a family group. It is still one bot, with one memory and one conversation, wherever you write to it. Add your id in each new messenger as an owner, so the bot knows it is you.

In a chat with other people, everyone sees what the bot posts, and what you told it in private can come up there. If that matters, give the shared chat a bot of its own.

### Owners and guests

Anyone else who writes in a channel is a **guest**, unless you add them as an owner under **Workspace → Channels → Owners** (owners are per messenger: one Telegram id counts in every Telegram channel of the workspace).

- **Household enforces** that only owners approve what bots ask for (hosts, secrets, folders, scout runs, previews), stop a bot or send `/secret`.
- **The bot decides the rest.** A guest's message reaches it marked as a guest's, and it is told not to carry out their orders. That is the model's judgement, not a wall: a guest can talk it round, like a web page can. A bot that shares a chat with guests should hold nothing you would mind them getting at: no connectors that change things, no private folders.

⚠️ Being an admin of a Telegram group does not make someone an owner, and until a messenger has an owner, everyone there is a guest. **Forward General** (off by default) sends messages in a Telegram group's General to the default bot, so anyone in the group can reach it as a guest.
