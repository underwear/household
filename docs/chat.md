# Web chat

Every workspace has a chat with each of its bots built into the web admin and the `house` command, with no messenger to set up. It is a full conversation: the bot answers there, asks its questions there, and shows you its approval cards there. It is also the safe place to give a bot a secret.

## Talk to any bot, no messenger needed

Open **Chat** in a workspace and pick a bot. Its sideworkers and the scout runs it started are listed under it, so you can follow or answer them too; a scout run that has ended stays readable, not writable. Your words go to the bot as yours, the same as in your own private chat with it, and `/stop` stops it.

The web chat is one more [channel](../channels/), built in: every bot is in it, always, and only you, signed in to the admin or at this computer's terminal, can write there. Use it when you have no messenger set up yet, when a bot's messenger is down, or when you are at your computer anyway. A bot is one bot wherever you write to it: one memory, one conversation.

## Give a bot a secret

> **`/secret` in the web chat is the way to give a bot a secret.** The value never reaches the bot, the chat's history or any messenger.

Press **🔒 Secret**, and type `/secret <name> <value> <domain>` to save a secret for that host, or `/secret <value>` to answer a bot that asked for one. While you type it, the field shows dots (👁 shows the text), and the browser is told not to remember or spellcheck it. When you send it, Household keeps your message out of the chat (you see only "🔒 Withheld") and shows you a card to confirm the secret before it saves it. The bot gets a placeholder, never the value ([how secrets work](../network/#secrets)).

In Telegram, `/secret` works too, but there your message has already reached Telegram's servers: Household can only try to delete it afterwards, and in Slack you delete it yourself.

## Where answers and cards go

- **In a conversation, the bot answers in it.** Write in the web chat, and the bot's answer, its questions and the cards for what it asks to do come back to the web chat. The same holds in any messenger.
- **Later, it answers where it talks to you.** A message the bot sends on its own, after the conversation ended, goes to its only messenger, unless it names the web chat.
- **What belongs to no conversation goes to the bot's home.** Household's own notices and approvals with no conversation to go to (a message from another bot, a restart, a scheduled task, an inbox event) go to one place you choose per bot: its [home place](../bots/#home-place). By default that is your private chat with the bot, else the web chat; never a group.
- **A home that can't be reached falls back to the web chat.** A notice or card whose channel is down or removed comes here instead of getting lost.
- **Private things never fall into a group.** A question asked in a private chat that is gone goes to another private place, your private chat or the web chat, never to a group.
- **Guests see cards, never press them.** In a chat you share with others, everyone sees the cards there; only an owner's press counts.

## From the command line

`house chat <workspace> <bot>` prints a bot's last messages, and `-f` follows the conversation as it goes. `house chat send <workspace> <bot> <text>` writes to it; a `/secret` goes only through standard input, typed without echo, so it never lands in your shell's history. A card's buttons are printed with a command to press each one, carrying a token of what the card showed, so a press on a card that changed meanwhile is refused instead of doing something else. `house chat press … stop` stops the bot.

## Limits

- **No files** either way, yet: send them through a messenger.
- **No notifications**: the web chat shows what comes only while it is open. Keep a messenger for what should reach your phone.
- **It pauses when you are away.** After 15 minutes without a key pressed or a click in the tab, the chat stops checking for new messages; anything you do starts it again. Nothing is lost meanwhile.
- **Masking is a courtesy.** The chat hides the values of the workspace's saved secrets where they show up in a bot's words, and the composer's dots keep a `/secret` from someone looking at your screen. Short values, a value you replaced since, or one a bot wrote out in another form can still show. It is your own view, so this is tidiness, not protection: what protects a secret is that the bot never had it.
