# HTTP endpoints

Some callers cannot hold a chat: a Siri shortcut on a HomePod, a home automation, a script. An HTTP endpoint lets them send a bot text and get its words back, to show or read aloud. It is a kind of [channel](../channels/), and a beta: turn on **HTTP channels** in the workspace's features first. You add and manage endpoints in the admin or with `house endpoint`; both do the same.

Endpoints come with the **HTTP channel**, a [built-in plugin](../plugins/#built-in-plugins) that is on unless you turn it off. Turned off, it keeps everything: your endpoints, their tokens and their owners stay as they are, but their ports close, each endpoint shows that it needs the plugin, and `house endpoint` says so too. Turn it on again and the same tokens work.

## When to use one

- **Use an endpoint** when something without a messenger should talk to a bot and wait for its answer: a voice shortcut, a button on a dashboard, a cron job on another machine.
- **Use an [inbox](../inboxes/)** when a source should only bring the bot events (a feed, an alert, mail) and nobody waits for an answer.
- **Use a messenger channel** for anything a person reads and answers: the bot's questions and approval cards cannot be pressed over HTTP, so they go to the bot's [home place](../bots/#home-place): the home you chose for it, by default your private chat with it, else the [web chat](../chat/).

## How it works

An endpoint answers for one bot, at a path and port of this computer you choose. The bot sees the endpoint's name with every request, so name it after what calls it, and tell the bot what that is.

How long a request waits is up to you:

- **0 seconds**: the request gets your reply text at once, and the bot works on the message in the background. What it says then reaches nobody, and it is told so.
- **Up to 120 seconds**: the request waits for the bot to finish its turn and gets everything it said, or what it has said so far when time runs out, or your reply text when that is nothing. If the bot sends nothing at all during the turn that answers the request but ends that turn with words, those words are the reply.

One request waits at a time; another meanwhile gets the reply text at once, and its message still reaches the bot. With no bot on the endpoint, a request is answered with an error at once (503), so the caller knows nobody got it. When its bot [can't run as configured](../bots/#when-a-bot-can-t-run-as-configured), every request is answered with 202 instead, whatever it waits for: its message is kept and reaches the bot once it can (in JSON, `queued` and `unavailable` are `true`). A request that doesn't wait for a turn may take up to two seconds longer to get its answer, while Household takes its message.

## The token, and who the caller is

A request carries the endpoint's token in a header; one without it is refused before the bot hears of it. A path that is no endpoint's gets the same refusal, so your endpoints' names are hard to find by probing. Refusals are logged as information, never as sent (a path can carry a token); only probing that keeps on is logged as a problem. An address that keeps sending a wrong token is shut out for a while; requests with the right token still get through.

The token is shown once, when the endpoint is made or given a new one: copy it then. Household keeps it and never shows it again; a new token replaces it, and the old one stops working at once. A [backup](../backup/) holds it, on purpose.

**You decide who the caller is** when you add an endpoint:

- **An owner**: whoever holds the token speaks to the bot as you, and the bot takes their requests as yours. The endpoint adds an owner for its path to the workspace, and removing the endpoint removes that owner too, so a later endpoint at the same path starts with no trust.
- **A guest**: the bot answers, but does not take orders from the caller.

⚠️ An owner's token is as good as your own voice to that bot. Keep the endpoint on this computer or your home network; to reach it from outside, put HTTPS in front of it at your router.
