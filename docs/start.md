# Quick start

From a bare machine to a bot that answers you in your messenger.

## What you need

- **A machine:** a Mac with Apple silicon, or Linux with KVM (`/dev/kvm`), with `python3` and `openssl`.
- **A model account** your bots' harness can use: for Claude Code, a Claude subscription or an Anthropic API key; for Codex, a ChatGPT subscription or an OpenAI API key.
- **A messenger** such as Telegram (an account is enough) or Slack (a workspace where you can install an app).

Prefer to let your coding assistant do it? Give it this prompt:

```text
Read https://agents-household.dev/llms.txt and help me set up Household on my machine.
```

## Install

```sh
curl -fsSL https://agents-household.dev/install.sh | sh
house doctor
```

The installer puts Household into `~/.household`, without Docker or sudo, and ends with what to do next: the two ways to set up below. Before that it notes anything to fix first: `~/.household/bin` missing from your `PATH` (with the line that adds it), or another `house` that comes first on your `PATH`, such as an older copy, which would run instead of this one. Until you fix those, run Household by its full path, `~/.household/bin/house`, as the installer shows. Fix the ✗ lines `house doctor` shows about the machine; the ones about the config and daemon settle after setup.

⚠️ On Linux, bots cannot start without a usable `/dev/kvm`. Add yourself to the group that owns it and log in again, or pick a VM or VPS with KVM.

## Set it up

Setup asks for three things:

1. **Account**: what your bots run on: sign in to your subscription, or paste a token or an API key. See [Provider keys](../keys/).
2. **Workspace**: a name, and how much CPU and memory it may use.
3. **Channel**: a private chat with a Telegram bot of yours, threaded or plain, a Telegram group with topics, a Slack DM, or another kind from [Channels](../channels/).

Then it makes your first bot, **Assistant**, on its harness's default model and reasoning effort; you can pick others for it before setup makes it. Setup turns on no helpers: [scouts](../scouts/) and [sideworkers](../sideworkers/) are yours to turn on later, in the workspace's settings. Run setup one of two ways:

- **In the browser:** run `house onboard`. It starts Household if it isn't running and opens the admin's guided setup with a one-time sign-in link. With no browser at hand (over SSH, say), it prints the link instead.
- **In a terminal:** run `house onboard --cli`. It asks the same things, one at a time, and when it is done offers to run Household when you log in (its login service) or to start it.

In v0.27 and earlier, `house onboard` is the terminal's setup, and the admin's opens with `house start`, then `house dashboard` in a second terminal.

### Before you connect Telegram

Every Telegram channel starts with a bot of yours: open [@BotFather](https://t.me/BotFather), send `/newbot`, and choose a name and a username. It gives you a token. For a threaded private chat, also turn on **Threaded Mode** in BotFather's bot settings. For a group with topics, also create a group, or open one of yours, turn on **Topics** in its settings, and make your bot an admin with **Manage topics** and **Delete messages**.

Then paste the token into setup. Household asks you to send the bot a private message (pressing **Start** works): that is how it learns who you are and makes you the owner. For a group, it finds the group itself and tells you if anything is missing. Household reads a bot's messages itself, so a bot that sends them to a webhook (one another service set up) can't be used as it is: setup says so and offers to remove the webhook, and does it only if you agree. The removal happens right away, before setup saves anything, and messages still waiting for that webhook are discarded, so none of them is taken for yours. Keep the webhook, and you type your ids instead; the bot answers only once the webhook is gone.

## Start it

If setup did not start Household already, run `house start`. The first start downloads the bot's VM image, so give it a minute or two; `house status` shows your bot as `running` when it is ready.

`house start` stops when you close the terminal. To keep Household running without a terminal, from each login and through a reboot, run it as a login service: `house service install` (`house onboard --cli` offers it at its end; the admin's Settings page, and the browser setup's last page, show whether it is on); see [Run it in the background](../operating/#run-it-in-the-background). A Household that setup started in the background runs until you stop it with `house stop` (see [Stop Household](../operating/#stop-household)).

## Write to your bot

Write to it where you connected it, such as its topic in your Telegram group: "What can you do?" is a good first message. Its replies, files and approval cards show up there too.

To open the admin later, run `house dashboard`; it signs you in with a one-time link. The admin is reachable only from this machine; for a remote server, see [The admin does not open](../operating/#the-admin-does-not-open).

## What to do next

- [Instructions, skills and memory](../instructions/): tell your bot who it is and how to work.
- [Connectors](../connectors/): let it use your mail, documents or calendar.
- [Inboxes](../inboxes/): subscribe it to new mail, feeds or alerts (off until you turn them on in workspace settings).
