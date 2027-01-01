# Approvals

When a connection's access is **Ask me first**, every change a bot wants to make in that account waits for you:
an email it would send, a file it would upload, an event it would create. You decide each one on a card in your chat
with the bot, or on the **Approvals** page of the web admin. Whichever you use first counts.

## Where you decide

- **In the chat.** The bot's card shows exactly what it would do, and has two buttons: **Send** or **Don't send** for
  a message, **Approve change** or **Don't change** for anything else.
- **In the web admin, under Approvals.** Every change waiting for you, across your workspaces, with the soonest to
  expire first. It shows exactly what the card shows, and works whatever your messengers do: nothing on it goes through
  a chat. It is the fallback when you can't answer in the chat, for example when the bot is in no channel with you,
  or the messenger is down. A change or an email that couldn't be put to you in a chat waits there until it expires.
- **From the terminal.** `house approvals` lists what waits; `house approvals show <id>` prints one in full, with
  its fingerprint; `house approvals approve <id> --fingerprint <fingerprint>` approves it (the short fingerprint `show`
  prints, or the full one the API returns), and `house approvals deny <id>` denies it. `house approvals resend <id>`
  posts its card in the chat again when it didn't arrive.

A change decided in the web admin or from the CLI closes its chat card, which then says how it ended and where it was
decided (**Changed ✓ 13:48 · decided in the admin**). Pressing its old buttons afterwards tells you the same.

## When a card doesn't arrive

A card can fail to reach the chat: the messenger may be unreachable, refuse it or ask Household to wait, or its channel
may restart while the card is on its way or up. Household keeps track of the card apart from the decision:

- **It tries again on its own** a few times, never sooner than the messenger asked. A post that may still have
  arrived (the messenger didn't answer in time, answered with something Household can't read, or had trouble of its
  own) is never repeated by itself.
- **A card that arrived anyway can still be answered.** If Household couldn't confirm that its latest card reached the
  chat, you can still answer that card in Telegram or Slack while the change waits, even after a restart, and its
  outcome is written on it. If a replacement card arrives, answer that one instead: the older one no longer counts. If
  the buttons don't work (another messenger, say), decide on the Approvals page, or resend the card while Household
  hasn't restarted since.
- **Until a card is confirmed up,** the change shows **Card not delivered** on the Approvals page, in
  `house approvals` and in `house status` (`house doctor` warns about it too), with why. The bot learns the same when
  it checks on the request, but only the kind of failure, never what the messenger said. The change keeps waiting and
  nothing is done.
- **Decide it there,** or send its card again: **Resend card** on the page, `house approvals resend <id>`, or the bot
  repeating the request with the same request id. A resend is possible a short while after a failed post, and only
  once the messenger's own wait is over; the page and `house approvals show` say from when. A bot can resend a card at
  most once a minute.
- **After a restart,** a change whose card had been confirmed up, and whose fresh card couldn't go where that card was,
  has no card to answer: decide it on the Approvals page or from the terminal. Its card can't be resent then. One whose
  latest card was never confirmed can still be answered there if you see it; it isn't resent: otherwise decide it on
  the Approvals page. If the messenger was down when Household
  started, the old card is closed once a fresh card gets through.
- **A card replaced by a newer one** (its channel restarted while it was up) loses its buttons and says to answer the
  newer card, where the messenger still lets Household edit it. If it doesn't (the channel now uses another bot), the
  old card keeps its buttons, but pressing them does nothing.

However many cards it takes, the first decision counts and the change runs at most once.

## What you approve is what is done

- **You decide on what you see.** Each change has a fingerprint of everything it would do and everything it shows
  you. A decision carries the fingerprint of what you saw. If anything changed since, the decision is refused, and
  you look again. That's why the terminal asks for the fingerprint.
- **Nothing is hidden from you.** A character you couldn't see (a control character, an invisible one, a line break
  in a subject) is shown as its code, such as `⟨U+001B⟩`, on the card, the Approvals page and in the terminal alike.
- **Everything is checked again before it runs.** The bot must still have access to the connection, the connection's
  access must still allow changes, and the workspace must be running. If any of that changed, nothing is done, and
  you're told why. If the connector isn't working at that moment, your decision is refused and the change keeps
  waiting until it works again.
- **A file goes as it was when the bot asked.** A file a change carries (an upload, a file sent on WhatsApp, an
  attachment) is read once, as the bot asks, and the card shows its size and its SHA-256 hash (or the hash's start).
  What is sent is that file, even if it changes in the bot's outbox before you decide.
- **A change runs once.** If Household can't tell whether it happened (the connection dropped while it was being
  made), it's marked **May have happened**, and it is never tried again: check the account first. The bot has to ask
  again, as a new change, for it to be retried.
- **An email is sent before its copy is saved.** Once the mail server accepts an email, it counts as sent and is never
  sent again, whatever happens to its copy in your Sent folder. If Household stops while it saves that copy, or the
  copy fails, the card, the Approvals page, `house approvals show` and the Email page say the copy is not confirmed
  (or not saved); look in your Sent folder.

## How long it waits

- **Ten minutes.** A change nobody decides on in that time expires, and nothing is done.
- **A restart.** A change waiting when Household restarts or is stopped keeps waiting until its ten minutes run out,
  whatever the connector: Google, Microsoft To Do, Email (an email to send included), Slack or WhatsApp. For a moment
  after the start Household checks that the bot that asked is still there and still allowed; until then deciding
  answers "Household is still starting". Its old card in the chat then says to answer
  the new card below, and a fresh card follows in the same place (when at least two minutes remain, at most three
  times); otherwise decide on the Approvals page. A press on an old card's buttons says the same and decides nothing
  (a latest card whose delivery was never confirmed is the exception: see When a card doesn't arrive).
  A change that was being carried out when Household stopped is marked **May have happened** and never runs again. Until Household's WhatsApp linked device is back online after a
  restart, deciding on a WhatsApp change answers that WhatsApp is not connected, and the change keeps waiting: decide
  again a minute later.
- **A connector that's gone.** If a connector isn't available at all after a restart, its waiting changes are
  cancelled and their cards say why; turning it back on doesn't bring them back. A connector that is only not working
  keeps them waiting.
- **A connector from a plugin.** A change waiting on a [plugin's](../plugins/) connector is tied to the plugin's code
  as it was when you were asked, and to exactly what that code would send. Approving it sends exactly that; if what the
  plugin would send now differs in any way, nothing is sent and the card says the plugin changed: ask again.
  - **The plugin is updated** while the change waits: a new Household version updates a plugin it ships, and the change
    keeps waiting only if the new code would send exactly the same thing; otherwise it is cancelled, and its card says
    Household updated the plugin. A local plugin is replaced only once it is turned off, which cancels its waiting
    changes, so a new version of it never inherits them; putting back the very code you approved, when its copy went
    missing without a restore (a restore cancels what waited), keeps them waiting, decided as before. A change asked before its connector became a plugin keeps
    waiting when the plugin is one Household ships; under a local copy of it nothing proves what it would send, so it
    is cancelled.
  - **You turn the plugin off, or remove it:** its waiting changes are cancelled, saying so on their cards, even one
    you are deciding at that moment.
  - **The plugin isn't working** (it failed, or failed to start): its changes keep waiting but can't be decided until
    it works again, and expire as usual; no fresh card is posted for them meanwhile. Once it works, they get their
    fresh cards and can be decided.
  - **The plugin is off in the config when Household starts:** its waiting changes are cancelled, naming the plugin.
  - **It is turned off while carrying out a change you approved:** it has up to 30 seconds to finish. If it hasn't by
    then, the change says nothing was done when the plugin hadn't sent anything yet, and **May have happened** when it
    had: check the account. It never runs again.
- **Exports never carry them.** An export cancels, in its copy, every change still waiting, and restoring a backup
  from another install cancels them too. Files a change carries are kept apart from the database and never go into a
  backup or an export, and neither does what the change would send. Once a restored Household starts, the old cards
  of those changes lose their buttons and keep only their first line, with why they ended ("Exported while it
  waited").
- **The bot withdraws it, loses access, or is deleted,** or its workspace is paused: what waits is cancelled.
- **An Email connection changes.** Saving its settings (binding or unbinding a bot included), or deleting a bot bound
  to it, cancels every email waiting to go through it: what you approve is sent only as that connection was when it was
  asked.

## How much may wait

So that one bot can't crowd out the others, each bot can have at most 5 changes waiting or under way at once, and each
workspace at most 20, holding at most 64 MiB of files between them. Past that, the bot is told to wait.

## History

The Approvals page keeps the last week of ended changes, including those made without asking under **Full access**:
how each ended, and who decided. Household keeps a change's record for 30 days.
