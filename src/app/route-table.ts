/** An API route as registered: its method and the paths it answers (the one table requests are matched against). */
export interface RouteEntry { method: string; pattern: RegExp }

/** A router of the API: its answer, or undefined when the request is not one of its paths (the next router's). */
export type Router = (request: Request) => Promise<Response | undefined>;

/**
 * `router` gated by its own table: a request no entry's pattern matches is not its (undefined: the next router's), one
 * whose path matches but not with its method is a 405 as the main API's (`{"error":"method not allowed"}`, HEAD too), and only a listed route reaches the router. So the table is
 * everything the router answers, and a test can enumerate it (`routes`): a branch added without an entry is dead.
 */
export function tabled(routes: readonly RouteEntry[], router: Router): Router & { routes: readonly RouteEntry[] } {
  const gated: Router = async (request) => {
    const path = new URL(request.url).pathname;
    const matching = routes.filter(({ pattern }) => pattern.test(path));
    if (matching.length === 0) return undefined;
    // As the main API answers a method it has no route for (HEAD on a GET route too): one answer for every router.
    if (!matching.some(({ method }) => method === request.method)) return Response.json({ error: "method not allowed" }, { status: 405, headers: { "cache-control": "no-store" } });
    return router(request);
  };
  return Object.assign(gated, { routes });
}
