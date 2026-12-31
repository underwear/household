# Network and secrets

A bot's VM has no way to the internet of its own. Everything it sends goes through Household on your machine, which lets through only the hosts on the workspace's allowlist. Secrets travel the same road: the bot holds a placeholder, and Household puts the real token in on the way out, only to the hosts you chose. A coding bot with a GitHub token opens pull requests but never sees the token.

## How it works

- **One way out,** through Household's proxy. Web requests and other TCP (SSH, a database) reach allowed hosts and ports only.
- **One allowlist per workspace,** shared by its bots and their sideworkers. Your harness's hosts, such as its model provider, are added for you.
- **Your local network opens one device at a time.** A bot can ask for a printer or a NAS by its address, and you see on the request that it is on your network. Wildcards and `*` reach public addresses only, so a name someone points at your router cannot open your network. The machine Household runs on is never granted from chat, nor are the VMs and containers on it: only an exact entry you write yourself, such as `localhost:8080`, reaches it.
- **Household sees the host, not the content,** except where it fills in a key.
- **[Connectors](../connectors/) are not on it,** so a connector that can change things is a way out the allowlist does not cover (unless it asks you first).

The allowlist limits where data can go, not what goes there:

- **An allowed host is also a way out.** `github.com` means every repository on GitHub, not only yours: a bot tricked by a web page can push what it read to an attacker's repository. So does any host where anyone can upload, such as paste sites. Allow the narrowest host that does the job.
- **Allow forever is for the whole workspace.** It opens the host to every bot and sideworker in it, today and later. For one bot's one-off need, choose **Allow 15 min**. Bots that need different reach belong in different workspaces.
- **`*` gives up the allowlist.** A tricked bot can send what it read anywhere, bots stop asking so the chat no longer shows what they reach, and secrets from the chat are refused. Keep it for a workspace whose bots hold nothing worth taking.

## The allowlist

**Workspace → Network.** Presets (Python, Node, GitHub and more) add entries in one go.

| Entry | Allows |
| --- | --- |
| `example.com` | one host, on port 443 |
| `example.com:22` | that host on another port, such as SSH |
| `*.example.com` | its subdomains at any depth, not `example.com` itself |
| `*` | any public host on port 443; `*:*` on any port |

## When a bot asks for a host

A bot asks in its chat for one exact host name, never a wildcard or a public IP address. **Allow 15 min** opens it to that bot only. **Allow forever** adds it to the workspace's allowlist. Only owners can answer.

A device on your local network is asked for by its address, such as `192.168.1.20:631`. A local name such as `printer.local` can be allowed for 15 minutes; for good, allow its address.

## Secrets

A secret is a token saved with its hosts and a variable name, say `GITHUB_TOKEN` for `api.github.com`. In the VM the variable holds a placeholder; when the bot sends it in a header to one of those hosts, Household swaps in the real token. The real value never enters a VM, so a bot cannot leak it.

**Add one** under **Workspace → Secrets**. A secret chooses where its value is filled in, not where bots may go: its hosts still have to be allowed.

**Two switches.** **Hide from bots** keeps even the placeholder from every bot and sideworker. **Scouts may use** lets a bot name the secret for a [scout](../scouts/#what-it-brings-along), on a card you approve; the scout gets the placeholder, filled in only on the secret's hosts that its network reaches. Each is set on its own (`house secret bots <workspace> <name> show|hide`, `house secret scouts <workspace> <name> on|off`). Changing a secret's hosts, header or variable turns **Scouts may use** off until you turn it on again, and the admin and `house secret set` say so; a new value doesn't. The Secrets page shows both switches on each secret, and `house ls` lists them beside it (whether scouts may use it only while Household runs, since that is kept in its database). A secret from a credential source is never a scout's.

**From a plugin.** A secret's value may come from a plugin instead of a token you paste: **Add from GitHub App** fills it with short-lived tokens of a [GitHub App](../github-app/) you own, renewed by Household. Such a secret names an account of the plugin in its own workspace; a value starting with `household-source:` is Household's to write and is refused when typed. Secrets you saved yourself are unaffected.

**Write-only.** Once saved, a secret's value never comes back in the admin or the API, the same as [provider keys](../keys/#saved-keys-are-write-only). You see only its length: a secret may be a password, and even its last characters could give it away. Keep your own copy in your password manager. An empty value keeps the old one only while the secret goes to the same hosts: adding a host needs the value again, while removing one doesn't. A [backup](../backup/) holds the value, on purpose.

**From the chat.** When a bot asks for a token, reply `/secret <value>`; a value with spaces goes in quotes. Do it in the [web chat](../chat/#give-a-bot-a-secret): there the value never reaches the bot, the chat's history or any messenger. In a messenger it works too (`!secret` in Slack), but your message has reached the messenger first: Household deletes it before the bot sees it, and in Slack, or a Telegram group where the bot cannot delete messages, you delete it yourself.

<details>
<summary>Advanced: other headers, and saving a secret unasked</summary>

A service that does not use `Authorization` gets its header under **Advanced**. Unasked, `/secret <name> <value> <domain>` saves `SECRET_<NAME>`, never overwriting one.

</details>

### What a placeholder cannot do

Substitution happens on the way out, so it works only for a token in an HTTP header to the secret's hosts, one request at a time, and only over HTTPS: over plain HTTP, which anyone on the way can read, a placeholder is sent as it is. A bot's or scout's own commands get its placeholders as variables whatever its harness: Household names them for the harness (Codex passes exactly those on to the commands it runs). Household does not relay WebSockets to such a host, since it fills the key into each request: it refuses them at once, and a client that can fall back (Codex does) uses HTTPS through the gateway instead. An SSH key, a database password, a request the bot signs itself (as with AWS keys), or a token in a URL or body needs the real value. The bot tells you so first. Send it as is, knowing the bot and its model provider see it and it stays in the chat history, or give the job to a [scout](../scouts/), which holds the value in a throwaway VM the bot never sees.
