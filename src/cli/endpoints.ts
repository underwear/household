import type { HouseView, MeView, WriteView } from "../app/web-views";
import type { PluginsView } from "../app/plugin-routes";
import { HouseholdError } from "../core/errors";
import type { Paths } from "../infra/paths";
import { api } from "./commands";
import { UsageError } from "./usage";
import { say } from "./print";

/*
 * HTTP endpoints (beta) from the CLI: the admin's Channels routes (`/api/houses/<workspace>/channels`, the token from
 * `/api/endpoint-token`), the same checks and errors. Their defaults are the kind's own, as the admin's form has them.
 */

export const ENDPOINT_USAGE = `  house endpoint ls <workspace>  its HTTP endpoints (beta): where requests go, the bot, the header, how long it waits,
                                 and whether callers speak as an owner
  house endpoint add <workspace> <path> --bot <bot> --port <port> [--listen <address>] [--header <name>] [--wait-seconds <s>] [--reply <text>] [--name <name>] [--note <text>] --owner|--guest
                                 a bot answers POST /<path> on that port (httpChannels on first: house features); its
                                 token is made here and shown once. Say whom whoever holds it speaks as: --owner (an
                                 owner, http <path>, removed with the endpoint) or --guest (the bot takes no orders)
  house endpoint token <workspace> <path>  a new token in place of its own, shown once; the old one stops working
  house endpoint rm <workspace> <path>     remove it, and its callers' owner with it`;

export interface EndpointValues {
  pet?: string;
  port?: string;
  listen?: string;
  header?: string;
  "wait-seconds"?: string;
  reply?: string;
  name?: string;
  note?: string;
  guest?: boolean;
  owner?: boolean;
}

// `house endpoint` is the HTTP channel plugin's own command, kept in core until plugins bring CLI commands (p3-design.md
// Q10): its kind, its callers' platform and its id are named here and nowhere else in core.
const KIND = "http-endpoint"; // plugin-ids: the HTTP channel's command (Q10)
const PLATFORM = "http"; // plugin-ids: the HTTP channel's command (Q10)
const PLUGIN_ID = "http-channel"; // plugin-ids: the HTTP channel's command (Q10)
const enc = encodeURIComponent;
const channels = (house: string) => `/api/houses/${enc(house)}/channels`;

/** A token as the admin's Generate makes it: by the daemon, which notes it was made there (never typed). */
const newToken = async (paths: Paths) => (await api<{ token: string }>(paths, "POST", "/api/endpoint-token")).token;

/** Where an endpoint's requests go: `POST http://127.0.0.1:8790/homepod`. */
function where(fields: Record<string, string>, path: string): string {
  const host = fields.bindAddress?.includes(":") ? `[${fields.bindAddress}]` : fields.bindAddress;
  return `POST http://${host}:${fields.port}/${path}`;
}

/**
 * The workspace as the admin shows it, with endpoint `path` in it, and that endpoint's id (what its edits name it by:
 * never a chat another channel may share): the one refusal for a path it has none at.
 */
async function withEndpoint(paths: Paths, house: string, path: string): Promise<{ view: HouseView; id: string }> {
  const view = await api<HouseView>(paths, "GET", `/api/houses/${enc(house)}`);
  const endpoint = view.channels.find((channel) => channel.kind === KIND && !channel.unavailable && channel.chat === path);
  if (!endpoint) throw new HouseholdError(`workspace '${house}' has no HTTP endpoint ${path}: house endpoint ls ${house}`);
  return { view, id: endpoint.id };
}

/**
 * The HTTP channel plugin is on (or on with a problem): else none of these commands can do anything, and it is said
 * why, and how to bring it back. Its endpoints are kept in household.yaml meanwhile, their ports closed.
 */
async function pluginOn(paths: Paths): Promise<void> {
  const { plugins } = await api<PluginsView>(paths, "GET", "/api/plugins");
  const plugin = plugins.find((each) => each.id === PLUGIN_ID);
  if (!plugin) throw new HouseholdError("this Household has no HTTP channel plugin: HTTP endpoints are not available here");
  if (plugin.state === "active" || plugin.state === "degraded") return;
  throw new HouseholdError(plugin.state === "failed"
    ? `HTTP endpoints need plugin ${plugin.label}, which is not working (${plugin.reason ?? "house plugin ls says why"}): its endpoints are kept, their ports closed; \`house plugin enable ${plugin.id}\` tries it again, and then an endpoint can be changed or removed (here, or with \`house channel rm\`)`
    : `HTTP endpoints need plugin ${plugin.label}, which is off: its endpoints are kept, their ports closed; turn it on with \`house plugin enable ${plugin.id}\` (or Settings → Plugins in the admin) to change or remove one (here, or with \`house channel rm\`)`);
}

/** Runs one of these commands; false when `command` is none of them. */
export async function runEndpoints(paths: Paths, command: string | undefined, args: string[], values: EndpointValues): Promise<boolean> {
  if (command !== "endpoint") return false;
  const [verb, house, path] = args;
  if (verb === "ls" && house && args.length === 2) {
    await pluginOn(paths);
    const view = await api<HouseView>(paths, "GET", `/api/houses/${enc(house)}`);
    const endpoints = view.channels.filter((channel) => channel.kind === KIND);
    if (endpoints.length === 0) say("no HTTP endpoints");
    for (const endpoint of endpoints) {
      const owner = view.owners.some((each) => each.platform === PLATFORM && each.id === endpoint.chat);
      const waits = endpoint.fields.waitSeconds === "0" ? "answers at once" : `waits ${endpoint.fields.waitSeconds} s`;
      say(`${endpoint.chat}  ${where(endpoint.fields, endpoint.chat)}  bot: ${endpoint.pets.join(", ") || "-"}  header ${endpoint.fields.authHeader}  ${endpoint.secrets.token ? "token set" : "no token"}  ${waits}  callers: ${owner ? "owner" : "guests"}${endpoint.problem ? `  ! ${endpoint.problem}` : ""}`);
    }
    return true;
  }
  if (verb === "add" && house && path && args.length === 3) {
    if (!values.pet) throw new UsageError("an endpoint answers for one bot: --bot <bot>");
    if (!values.port) throw new UsageError("an endpoint listens on a port of this computer: --port <port>");
    // Owner trust is never assumed: the owner says which.
    if (values.owner === values.guest) throw new UsageError("say whom the endpoint's callers speak as: --owner or --guest");
    await pluginOn(paths);
    const me = await api<MeView>(paths, "GET", "/api/me");
    const spec = me.channelKinds.find((kind) => kind.kind === KIND);
    if (!spec) throw new HouseholdError("this Household has no HTTP endpoints");
    // What the admin's form starts with, for what is not given.
    const initial = Object.fromEntries(spec.fields.flatMap((field) => (field.initial === undefined ? [] : [[field.key, field.initial]])));
    const token = await newToken(paths);
    const own = { ...initial, token, port: values.port, ...(values.listen === undefined ? {} : { bindAddress: values.listen }), ...(values.header === undefined ? {} : { authHeader: values.header }), ...(values["wait-seconds"] === undefined ? {} : { waitSeconds: values["wait-seconds"] }), ...(values.reply === undefined ? {} : { replyText: values.reply }) };
    await api<WriteView>(paths, "POST", channels(house), { kind: KIND, chat: path, ...own, pets: [values.pet], owner: values.owner === true, ...(values.name === undefined ? {} : { name: values.name }), ...(values.note === undefined ? {} : { note: values.note }) });
    say(`endpoint ${path} of workspace '${house}' added: ${where(own, path)}, bot ${values.pet}; ${values.guest ? "callers are guests" : `callers speak as an owner (owner http ${path})`}`);
    say(`token (shown once: copy it now): ${token}`);
    return true;
  }
  if (verb === "token" && house && path && args.length === 3) {
    await pluginOn(paths);
    const { id } = await withEndpoint(paths, house, path);
    const token = await newToken(paths);
    await api<WriteView>(paths, "PATCH", `${channels(house)}/${enc(id)}`, { token });
    say(`endpoint ${path} of workspace '${house}' has a new token; the old one no longer works`);
    say(`token (shown once: copy it now): ${token}`);
    return true;
  }
  if (verb === "rm" && house && path && args.length === 3) {
    await pluginOn(paths);
    const { view, id } = await withEndpoint(paths, house, path);
    const owner = view.owners.some((each) => each.platform === PLATFORM && each.id === path);
    await api<WriteView>(paths, "DELETE", `${channels(house)}/${enc(id)}`);
    say(`endpoint ${path} removed from workspace '${house}'${owner ? `, and its callers' owner http ${path} with it` : ""}`);
    return true;
  }
  return false;
}
