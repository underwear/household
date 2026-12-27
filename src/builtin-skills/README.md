# Household's built-in skills

Skills Household gives every bot whose harness has a user skills directory. They are part of Household: copied with
each active plugin's skills into one folder in the state folder (`guest/skills/`, app/skills-assembly.ts), mounted
read-only into each VM at `/opt/household/builtin-skills` and linked into the workspace's shared skills as
`household-<name>` at every VM start. Bots and the owner cannot edit them; change them here, in the repository.

Core's own skills live here. A plugin's skills live in its folder (`src/plugins/<id>/skills/`, named in its manifest's
`household.guest.skills`) and come and go with the plugin: `household-memory` is the memory plugin's, `household-preview` the HTTP
previews plugin's, `household-schedule` the scheduled tasks plugin's (`src/plugins/cron/`), `household-telegram-widgets`
(with its `assets/`) the Telegram plugin's.

The system prompt (`src/core/prompts.ts`) keep what a harness needs on every turn and every rule about
safety. A skill holds a way of doing something the harness recognises it is about to do. Calling details of one tool
belong in that tool's MCP description.
