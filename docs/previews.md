# Previews

A bot can show you a web app running in its VM, such as a site it is building, through a link you open in your browser. You approve each link.

## How it works

- **Off until you turn it on,** under **Workspace → Settings → Features → HTTP previews**. Off closes the links open
  now.
- **The bot asks** to show one port of its VM, with a reason. You answer on a card in the chat: **Open for 15 minutes** or **Cancel**.
- **You get a link.** Pages, live reload and WebSockets work; other connections do not.
- **It closes** when the bot is done, when you close it, when the bot or Household restarts, or after 15 minutes at most. The app keeps running; showing it again needs a new approval.
- **[Sideworkers](../sideworkers/)** can show previews the same way.
- **You see them** on the bot's page and on **Workspace → Previews**, and with `house bot previews <workspace> <bot>`;
  each can be closed there (`--close <id>`), or its card cancelled.

## The HTTP previews plugin

The bots' side of previews (the tools, their instructions and the skill) is the built-in [plugin](../plugins/) **HTTP
previews**, on by default. Turning it off under **Settings → Plugins** takes previews away from every bot at once:
cards still waiting are cancelled and say so, open links stop. Your settings stay as they are, and so does the
workspace switch, which you can still change. Each preview still asks you on Household's own card, which no plugin
can skip or change.

## Who can open the link

Set it on **Workspace → Previews**, or with
`house features <workspace> --preview-listen <address> --preview-host <host>` (`house features <workspace>` shows it).
A change closes the links open now:

- **This computer only** (the default): links on `127.0.0.1` that open only on this machine.
- **Another address:** Household listens on an address of this machine (say `0.0.0.0`) and writes links with the host people will open (say `mac-mini.local`). Who can reach it is up to your network and firewall: Household opens no ports or tunnels.

Keep the default unless you need another device, such as your phone at home.

⚠️ **Links have no login.** Anyone who can reach a link sees the app while it is open. Approve only what you would show on a shared screen.
