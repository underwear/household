# Inboxes

An inbox is where events from the outside world come in for your bots: new mail, a new post in a feed, an alert, a message to a Telegram bot, an event from your own app. Think of it as a subscription. Household watches the source, drops each new event into the inbox, and the bots subscribed to it get the event, the way you get mail.

You don't need an inbox for a bot to check something now and then: it can do that itself on a [schedule](../schedules/). An inbox takes the watching off its hands. Household checks the source, and the bot hears only when something actually arrived.

## How it works

- **Off until you turn it on,** under **Workspace → Settings → Features → Inboxes**. Turned off, Household stops checking and delivering; your inboxes, histories and undelivered events wait until you turn it back on.
- **A built-in plugin,** [Inboxes](../plugins/#built-in-plugins), on by default, does the checking and keeps the history. Turned off in **Settings → Plugins**, nothing is checked and each inbox says so; settings, histories and the events still waiting are kept, and go on from where they were when you turn it on again. An inbox whose source nothing reads now (the plugin that reads its kind is off, or its settings are not ones that plugin takes now) says so the same way, its history and waiting events kept. Where an inbox may reach, what is masked and who gets an event stay Household's either way.
- **Household checks the source** from its own computer, every 5 minutes by default. Passwords and tokens never reach a bot's VM. Its checks never go through a proxy set in Household's environment (`HTTP_PROXY`, `HTTPS_PROXY`).
- **Bots see an inbox's name and type, never its address.** Household never gives a bot an inbox's subscription address, its server or its username: not in events, titles, errors or its history, and not in an inbox's name or ID (one that contains them is refused). New inboxes are named by their type, such as "RSS feed 1". What the source itself publishes is its content and may name its own site: a feed's item links, a message's own headers (its sender and recipients), which a bot reads with the message. What a source repeats of the subscription address or its credentials (the address, its query's values, a key or token in a link) is masked as it arrives, and a link that would carry them is left out. A feed's relative links follow the site the feed names itself; without one they are left out.
- **History from before this version is hidden.** Inbox events, posts and queued deliveries kept before this version read as hidden (their times stay), and inbox names and IDs that were made from an address are renamed, removed inboxes' too; bots still find an inbox by its old ID.
- **Saved credentials are write-only.** A password, a bot token, a header's value or everything after a URL's host (shown as `…`) never come back in the admin or the API, nor in what an inbox records when a source echoes it. An empty field keeps the saved one only while the destination stays the same: the same server, port, user and TLS settings for a mailbox, the same address for a URL or a header. Point an inbox somewhere else, or trust another certificate, and Household asks for the password, header or URL again, so no one can redirect it to their own server.
- **Sources stay as they are.** IMAP leaves messages unread, POP3 never deletes, a watched Telegram bot never sends.
- **Each new event is saved, then delivered** to the subscribed bots. A stopped bot gets a short catch-up summary later.
- **Each bot keeps a searchable history** of its events, included in [backups](../backup/).
- **Events are outside data, never your instructions.** Anyone can email you or write in a feed, so a bot reads an event like a stranger's message.

## Who gets the events

Each bot in the inbox's channel is **Receives** or **Silent**, and the inbox can **Post events in the channel**:

| Mode | What happens | Use it for |
| --- | --- | --- |
| **Receives** | The bot is woken for each event. | What needs attention soon: a site down, an alert. |
| **Silent** | The event goes to the bot's history only; the bot finds it when you ask or on a schedule. | Volume you want summarised: newsletters, a morning mail digest. |
| **Post only** | No bot receives; each event is posted in the channel. | A plain feed for a group: releases, a status page. |

With posting on, everyone in the channel sees each event, guests included: keep it off for mail and anything private.

On its first check an inbox skips what is already there, unless you ask for the newest 50; the rest of the archive never comes. After that each check brings what is new, at most 50 at a time, oldest first. A new inbox made with the ID of a removed one starts clean: its first check, its events and its deliveries are its own, and nothing still queued from the old one reaches a bot (the old one's history stays under the ID, as removing it says). Once Household has applied it (usually within seconds), a bot taken off an inbox, or an inbox paused or removed, gets nothing more of it, and its events already queued in the bot's mailbox are dropped; an event already being delivered at that moment finishes. An inbox with no bots still posts in its channel until you pause it.

Taking an inbox out of household.yaml by hand removes it as removing it in Household does: at the next reload its progress (what it has already seen, its retry timing) and its events queued for bots are dropped, and putting it back later starts it fresh, with a first check again. Its history stays.

If you go back to v0.24 after updating, a few inbox items may arrive twice.

## Where an inbox may reach

An inbox reaches its address as it was when you saved it. Household checks the address once, when you save the inbox, and from then on every check goes only where that check allowed:

| You typed | Household reaches |
| --- | --- |
| an IP address of another machine | that address only |
| `localhost`, `127.0.0.1`, or this computer's own address | this computer only, never Household's own ports |
| a name on the internet | public addresses only, never your network |
| a name on your network (`grafana.lan`, a Tailscale name) | the addresses it had when you saved it, nothing else |

So a name that later starts pointing somewhere else can't turn an inbox against your router, a service on this computer or your bots: Household refuses a name that now points from the internet into your network, and a local name that moved to another address. If a local service really moved, save the inbox again: Household checks the new address and shows it.

Pausing an inbox always works, even while its address is down or its name doesn't resolve: it changes nothing else. A pause takes effect once Household has applied it, usually within seconds; from then on nothing is checked or delivered, and its events already queued in a bot's mailbox are dropped. An event the inbox had taken in but not yet handed to a bot stays with the inbox, and is delivered once it is resumed. Resuming it checks its address again, as saving does.

Some addresses are never reached, whatever you type: Household's own ports, your bots' VMs, cloud-metadata addresses, and a name that points both to the internet and to your network. Saving such an inbox is refused with the reason. A check never follows a redirect: a health check compares a redirect's status with the one you expect, any other source reports it as the status it returned.

Inboxes you had before this version were checked once at the upgrade, as if you had saved them then. Each one pinned to a local address is listed by `house doctor` with the address, so you can see what was decided without you; one the new rules refuse shows as unavailable until you save it with an address Household can reach; and one whose name didn't resolve at the time (Household started before the network) waits for its address and is checked once the name resolves.

## Sources

- **Mail.** **IMAP** watches one folder, **POP3** the mailbox. Mail arrives as plain text, without attachments. Many providers want an app password; for a local bridge such as Proton Mail Bridge, paste its exported certificate under **Trusted certificate**, never the private key. The [Mail](../plugins/#built-in-plugins) plugin reads it, connecting only to the address Household checked for the server and checking its certificate by the server's name: with that plugin off, such an inbox isn't checked and says so, its settings and events kept, and its password never reaches the Inboxes plugin.
- **RSS / Atom** delivers new entries.
- **Health check** sends one "down" event after a few failures in a row, then "recovered".
- **JSON watcher** sends an event when a JSON answer changes, or only the fields you pick, such as `/price`.
- **Alerts** from Grafana or Datadog: their state changes. Give their tokens read access only.
- **Telegram Bot Updates** delivers what people send to a Telegram bot, such as a public feedback bot. Make one with BotFather just for this: an inbox takes all of a bot's updates, so don't reuse a bot from your channels. The [Telegram](../plugins/#built-in-plugins) plugin reads it: with that plugin off, such an inbox isn't checked and says so, its settings and events kept, and the bot's token never reaches the Inboxes plugin.
- **Custom HTTP** reads your own app's events from an endpoint you run (format below).

<details>
<summary>The Custom HTTP format</summary>

Household calls `GET <your URL>?limit=50`, adding `cursor=<value>` once you return one. Answer `200` with events oldest first:

```json
{
  "version": 1,
  "items": [{ "id": "ticket-184:rev-3", "title": "Payment latency", "text": "p95 over 2 s." }],
  "nextCursor": "184"
}
```

Each event needs a stable `id` (a new one when it changes), a `title` and plain `text`; `url`, `occurredAt` and `metadata` are optional. Without cursors, return recent events: Household skips IDs it has seen.

</details>

## Good to know

- After 3 failed checks in a row the inbox's bots are told, and again when it recovers.
- An alert that fires and clears between two checks is missed: check alert sources often.
- Changing the address, server, account or folder starts the inbox over, as on a first check.
