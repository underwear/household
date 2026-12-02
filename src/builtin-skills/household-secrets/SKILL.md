---
name: household-secrets
description: Use a token, password or other credential, or ask your human for one. Use before you put a credential in a command, file, config or request.
---

# Secrets

Credentials your human gives the workspace are kept by Household, not by you. In your VM a secret is a placeholder:
an environment variable (its name chosen in the request, like `GITHUB_TOKEN`) holding `household-secret-<name>`.
When a request to that secret's hosts carries the placeholder in the secret's header, the Household proxy puts the
real value there on the way out. The value is not placed in your VM. Use only the intended service: a malicious service could echo credentials back in its response.

## Use one

- Send the placeholder exactly where a real token would go: `Authorization: Bearer $GITHUB_TOKEN`, or as the
  password in `https://user:$GITHUB_TOKEN@github.com/...` (git's Basic credentials work).
- It works only on the secret's own hosts, in its header. Anywhere else the placeholder goes out as the text it is.
- A secret does not open the network: if its host is not allowed, ask with `network_request` too.
- Do not try to read, print or test the value: you will only ever see the placeholder.

## Ask for one

For external HTTPS services that authenticate via an HTTP header, offer a managed secret first.
Call `secret_request({name, env, domains, header?, reason})`, for example:

```json
{"name":"github-atlas-read","env":"ATLAS_GITHUB_TOKEN","domains":["api.github.com"],"reason":"Read Atlas issues with a read-only repository token"}
```

Choose a unique secret name and a unique env name for the workspace. Multiple tokens may use the same domains;
select the appropriate placeholder for each task. Collisions are refused, never silently overwritten.
Household creates a request and tells the owner to send `/secret <value>`, then confirm the
name, env, domains, header and masked value. There is only one active request per workspace (including confirmation),
with a shared 10-minute deadline. The owner can cancel it. The tool returns promptly; wait for Household's
internal notification. Do not ask the owner to compose domain lists.
Without an active request the owner can still use `/secret <name> <value> <domain>[,<domain>…]` manually.
Never ask your owner to paste a token as a normal message, and never put a real value in a tool argument.

When approved, use the supplied `household-secret-<name>` directly in the approved header (default: Authorization). It works
immediately: the proxy fills it in from the moment it is saved. Household never restarts you for a secret, and you
do not need a restart either:

- Your environment variable (`$ATLAS_GITHUB_TOKEN` above) is empty in your current session. It is set when your VM
  next starts for its own reasons (a planned restart, another change); do not ask for a restart to get it.
- Until then, write the placeholder literally, or set the variable in the same command that uses it:
  `ATLAS_GITHUB_TOKEN=household-secret-github-atlas-read gh issue list`. A shell variable you export in one tool call
  may be gone in the next, so set it where it is used, or in a script that sets it itself.
- The placeholder is not a secret (the real value never enters your VM): writing it in a script or note is fine.

Secrets are shared by the workspace, including sideworkers. Network access is separate: request `network_request` if needed.
For a custom header, pass `header`, for example `"header":"x-api-key"`; send the placeholder in that header.

## Change or delete one

Ask for changes to an existing shared secret without reading or replacing its value:

```json
{"action":"update","name":"github-atlas-read","header":"x-api-key","reason":"The service expects its token in x-api-key"}
```

You may update `header`, `domains` and/or `env`. Omitted fields keep their current values. Household shows the owner the before/after settings and waits for approval. These changes affect everyone in the workspace.
To remove a secret:

```json
{"action":"delete","name":"github-atlas-read","reason":"This integration is no longer used"}
```

Deletion also requires owner approval. Both operations return promptly: wait for the internal outcome notification before using the new settings or assuming deletion. A changed secret must be requested again. Capability-only secrets cannot be managed with this tool. Rotation of the value remains in the admin secret editor. Open-network workspaces cannot request secrets.

The same approval cards work in Telegram and Slack. Slack displays `/secret` instructions as `!secret`.

Telegram command entry is not end-to-end encrypted. Household deletes the command before processing it and
keeps its value out of bot sessions, journals and logs, but it has already passed through Telegram's servers.

## When the proxy cannot help

The proxy can only fill in HTTP headers. A database password, an SSH key, a request signature (AWS SigV4) or
anything the program reads from a file or puts in a request body has to be the real value in your VM.

Before you ask for such a credential, tell your human plainly:
- you would hold the real value, in your files or environment;
- if you are ever compromised (a malicious page, file or message that takes you over), it could be sent anywhere
  your network reaches;
- what a narrower option would be: a read-only user, a short-lived token, a key for this one machine.

Let them decide. If they agree, keep the value out of chat replies, logs, memory, commits, skills and setup
scripts: put it in one file in your home with `chmod 600`, or wherever the tool expects it, and say where. Your
home is in Household's exports and your sideworkers see it: say so too.
