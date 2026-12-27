# Acting as a GitHub App

Bots that work on your code need a GitHub token. The simplest one is a personal token saved as a
[secret](../network/#secrets): it works, and keeps working exactly as before whatever you do with this page. The
**GitHub App** plugin is the other way: Household acts as a GitHub App you own, and fills a secret with a short-lived
token of that App instead of a token of yours.

## When to use it

- **A personal token** is quickest to set up. It acts as you, on everything you can reach, until it expires or you
  revoke it, and what a bot does with it shows up under your name.
- **A GitHub App** acts as itself: its commits, comments and pull requests show the App, not you. Each installation
  reaches only the repositories it was installed on, and Household narrows every token further to the repositories and
  permissions you choose. A token lasts an hour, and Household renews it before it runs out, so nothing long-lived ever
  sits in a secret. It takes a few minutes more: you make the App on GitHub, install it, and generate its private key.

Pick the App when bots act for a team or an organisation, when what they do should not look like you, or when you want
each workspace's bots limited to a few repositories with a few permissions. Pick a personal token for your own projects
when that is enough.

The plugin is built in and **off by default**: turn it on under **Settings → Plugins** or with
`house plugin enable github-app`.

## How it works

An **account** is one installation of your App in one workspace: its App ID, the installation's ID, the App's private
key, and what its tokens are narrowed to (some repositories, some permissions; left empty, everything the installation
was granted). When you add one, Household signs a request with the key and asks GitHub for a token as a proof: if GitHub
refuses (a wrong key, an installation that doesn't have those repositories), nothing is kept and you are told GitHub's
reason. An account is never changed in place, and an installation a workspace has already can't be added there again.
To change its repositories, its permissions or its key: remove the secrets that use it, remove the account, then add it
again as you want it now (and the secrets). Its secrets never get a token made for what it was before. While a secret
still names an installation the workspace no longer has (its account removed, the secret left), no GitHub App account
can be added there: remove that secret first. Its name is free then, to add it again from an account the workspace
has once there is one. So a secret never follows an account it was not made for, not even for a moment while Household
applies the change.

While an account is being added or removed, its secrets get no token. If Household couldn't record how that ended
(for example, a full disk), it says so on the account's row, in `house status` and in `house doctor`, and that account's
secrets get nothing: turning the plugin off and on settles it once Household can write again, and a change cut short by
a stop or a crash is settled the same way, the next time the plugin starts. An account Household has no record of at
all is said too; remove it (and the secrets that use it) and add it again.

A **secret from the App** names one account of its own workspace, instead of holding a token. Everything else about it
is as for any secret: bots get a placeholder in its variable, and Household's gateway puts the current token in its
place on the way out, only in the `Authorization` (or `X-API-Key`) header, and only on GitHub's hosts (`api.github.com`,
`github.com`, `uploads.github.com`, `codeload.github.com`) among those the secret names. Git over HTTPS works as with a
personal token. The token never enters a VM.

Add one under **Workspace → Secrets → Add from GitHub App**, or in the terminal:

```sh
house secret add work github --from github-app --env GITHUB_TOKEN \
  --set appId=123456 --set installationId=7654321 --set repositories=web,api --set permissions=contents:write < app.pem
house secret add work github-ro --from github-app --account 7654321 --env GITHUB_RO_TOKEN
house secret source ls work
```

## Renewal and failures

Household asks for a new token 50 minutes after the last one, and a request that needs the token while the first one is
on its way waits a few seconds for it. If GitHub doesn't answer or refuses, the account says so (in the Secrets list and
in `house secret source ls`), Household tries again every 5 minutes, and the token it has stays in use until it
expires. With no token at all, a bot's request that carries the placeholder is told to try again shortly; it is never
sent on with the placeholder.

Turned off, or not working, the plugin's tokens are withdrawn at once: requests that carry their placeholders are
refused until it is on again. Its accounts are kept, keys included, and the Secrets list says why those secrets get
nothing.

## The private key

The App's private key is the one secret here that lasts: whoever has it can act as your App on every installation. You
choose to keep it on Household's side, in its database, and so in its [backups](../backup/). Household treats it as it
treats the secrets it already holds:

- **Write-only.** You enter it once. It is never shown again, in the admin, the API or `house` output; to change it,
  remove the installation (and the secrets that use it) and add it again. In the terminal it is pasted when asked (hidden) or piped in, never typed on the command line,
  where the shell's history and the process list would keep it.
- **Never sent.** Only signatures made with it go to GitHub, to `api.github.com` alone. It never enters a bot's,
  sideworker's or scout's VM.
- **Kept out of logs.** The key, every signed request and every token are taken out of Household's logs, error messages
  and `house doctor`.
- **In backups, on purpose.** `house export` and `house import` say that the backup may hold the App's private keys (it
  does once an account was ever added, unless all were removed since) and is to be kept as safely as the secrets it
  already holds. A Household restored without the plugin keeps the keys unread.
- **Removed with its account, and only on your word.** Removing an account (in the Secrets list, or
  `house secret source rm`) deletes its key at once; an account a secret still uses can't be removed. Turning the
  plugin off keeps the keys, as any plugin's data is kept. Household never deletes an account because of what
  household.yaml says: a blank or half-saved file deletes nothing.

## Deleting a workspace, and orphans

A workspace whose GitHub App accounts are still there isn't deleted as it is: you choose what becomes of them.

- **Remove its accounts, then delete.** The admin's delete dialog lists them; in the terminal,
  `house workspace delete <workspace> --remove-accounts`. Exactly the accounts you saw are removed, keys and all, then
  the workspace goes. If one was added or removed meanwhile, nothing happens and you are asked to look again; if a
  removal stops half-way, you are told exactly which were removed and what is left, the workspace is kept, and the
  dialog reads its accounts again for you to review before trying again.
- **Delete anyway, keep them.** `--keep-accounts` (or the dialog's second choice): the workspace goes, its accounts
  stay as **orphans**. While the plugin is off, this is the only way, since its accounts can't be listed: or turn it on
  first.

Orphans are listed by `house doctor`, `house status` and the admin's Plugins section, and deleted with
`house secret source prune <workspace>` (or there): exactly the ones listed. While a name has orphans, Household
refuses to create a workspace of that name (in the admin, setup, `house workspace create`), so a new workspace never
starts with accounts it didn't add. To keep them on purpose, add the workspace back to household.yaml by hand.

Every change Household makes to a workspace's accounts or secrets is bound to the workspace as you saw it: a form or
a confirmation opened before a workspace of that name was deleted and made again, or before the account was removed and
added again, is refused, never applied to what is there now. Look again, and choose again. While a change of a
workspace's accounts is under way, its lists wait for it; past a moment, Household answers that it is busy: try again
shortly. The same holds for deleting a workspace with **Remove its accounts** while Household is applying another
change (a bot starting, say): it waits a moment, then answers that it is busy; if its accounts were removed already,
the answer says which, and that the workspace was not deleted: try again. A deletion that removes no account answers
within a moment whatever it waits for, and if it is still waiting then, it goes on in the background ("queued"), as
any deletion does. If GitHub is slow, the answer may say the account "may have been added": look again before trying
again.

**What this does not cover.** Editing household.yaml by hand is deliberate: a workspace removed and added back under
the same name by hand keeps its accounts, as does one deleted and made again with an older Household (remove a
workspace's GitHub App secrets before going back to a version before this plugin). A full `house import` replaces
household.yaml and the database together, accounts included, as they were in the backup. Two cases aren't paired yet:
an export taken while a workspace is being deleted and made again, and `house migrate restore` of a database copy
without the household.yaml beside it; a workspace of the same name then sees the copy's accounts. Avoid both until a
later release pairs them. `house workspace create` with Household stopped reads its database to check for orphans,
and if it can't tell, it asks you to start Household first.

## Copies

- **Copies made before an update.** Household copies its database aside before it migrates it (in `backups/` of its
  state folder); a key removed later is still in those copies, as in any backup made while it was there.

Keep your own copy of the key where you keep other secrets: GitHub won't show it again either, and you can always
generate a new one for the App and add the installation again.
