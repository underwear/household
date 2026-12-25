/*
 * Where a plugin's owner routes (`Contributions.routes`, grant `owner-api`) live: under its own id, never anywhere else
 * of the API, and always behind the owner's sign-in (the API's, which every `/api/` path has). Two places:
 * - `/api/plugins/<id>/…`: the plugin's own (not `enable`, `disable`, `settings`, `pending` or `setup`: the host's, its
 *   messenger's setup served by core);
 * - `/api/houses/:house/pets/:pet/plugins/<id>/…`: a bot's, the workspace and bot resolved by core before the plugin is
 *   called (a bot of the config, or 404).
 * The rest is literal segments and `:name` parameters. Pure: the dispatch is app/plugin-routes.ts.
 */

/** A segment of a route's path: literal, or a parameter (`:name`). */
export type RouteSegment = { literal: string } | { param: string };

/** The host's own words under `/api/plugins/<id>/`: no plugin route may start with one. */
const HOST_ACTIONS = new Set(["enable", "disable", "settings", "pending", "setup"]);
const LITERAL = /^[A-Za-z0-9._~-]{1,64}$/;
const PARAM = /^:[a-z][a-zA-Z0-9]{0,30}$/;

/** A route's path as its segments, or why it is none of plugin `id`'s (a phrase). */
export function routeSegments(id: string, path: string): RouteSegment[] | string {
  if (typeof path !== "string" || path.length > 300) return "a route's path must be a short string";
  const parts = path.split("/");
  if (parts[0] !== "") return "a route's path starts with /api/";
  const own = ["api", "plugins", id];
  const bots = ["api", "houses", ":house", "pets", ":pet", "plugins", id];
  const prefix = parts.slice(1, 1 + own.length).join("/") === own.join("/") ? own : parts.slice(1, 1 + bots.length).join("/") === bots.join("/") ? bots : undefined;
  if (!prefix) return `a route's path is under /api/plugins/${id}/, or under plugins/${id}/ of a bot's own API path`;
  const rest = parts.slice(1 + prefix.length);
  if (rest.length === 0 || rest.some((part) => (!LITERAL.test(part) || /^\.+$/.test(part)) && !PARAM.test(part))) return "a route's path goes on past its place, in plain segments and :parameters";
  if (prefix === own && HOST_ACTIONS.has(rest[0]!)) return `a route's path may not start with ${rest[0]} (Household's own)`;
  const segments = [...prefix, ...rest].map((part): RouteSegment => (PARAM.test(part) ? { param: part.slice(1) } : { literal: part }));
  const names = segments.flatMap((segment) => ("param" in segment ? [segment.param] : []));
  if (new Set(names).size !== names.length) return "a route's path names a parameter twice";
  return segments;
}

/** The parameters of `pathname` (a request's, as sent) on `segments`, decoded; undefined when it is not that path. */
export function matchSegments(segments: readonly RouteSegment[], pathname: string): Record<string, string> | undefined {
  const parts = pathname.split("/").slice(1);
  if (parts.length !== segments.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, segment] of segments.entries()) {
    const part = parts[index]!;
    if ("literal" in segment) { if (part !== segment.literal) return undefined; continue; }
    let value: string;
    try { value = decodeURIComponent(part); } catch { return undefined; }
    if (!value || value.includes("/")) return undefined;
    params[segment.param] = value;
  }
  return params;
}

/** The plugin a request's path is under, and the workspace and bot for a bot's route; undefined for any other path. */
export function routePlace(pathname: string): { id: string; house?: string; pet?: string } | undefined {
  const decode = (part: string | undefined) => { try { return part === undefined ? undefined : decodeURIComponent(part); } catch { return undefined; } };
  const own = /^\/api\/plugins\/([^/]+)\/[^/]/.exec(pathname);
  if (own) { const id = decode(own[1]); return id ? { id } : undefined; }
  const bot = /^\/api\/houses\/([^/]+)\/pets\/([^/]+)\/plugins\/([^/]+)\/[^/]/.exec(pathname);
  if (!bot) return undefined;
  const [house, pet, id] = [decode(bot[1]), decode(bot[2]), decode(bot[3])];
  return house && pet && id ? { id, house, pet } : undefined;
}
