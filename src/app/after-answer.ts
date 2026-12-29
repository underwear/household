/*
 * Work that must wait until an answer has gone out: a change that stops the very process answering (the login
 * service's hand-over or removal, asked from inside the daemon) runs only once the answer's body has been handed to
 * the connection whole, never on a timer. The body is a stream that gives its bytes on the first read and ends on the
 * next: that second read comes once the server has taken the first chunk for the socket. A body never read whole (the
 * caller went away) runs nothing.
 *
 * The control socket reads a routed answer itself (`/api`, to wrap it in its own envelope): `takeAfter` takes the work
 * off that answer, which then runs nothing, so the control layer can put it on its own reply (`answerThen` again).
 */

const AFTER: unique symbol = Symbol("household.afterAnswer");

interface Pending { take(): (() => void) | undefined }

/** `response` with `work` to run once its body has gone out whole (`work` once at most). */
export function answerThen(response: Response, work: () => void): Response {
  let pending: (() => void) | undefined = work;
  const take = () => { const taken = pending; pending = undefined; return taken; };
  let bytes: Uint8Array | undefined;
  let given = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!given) {
        bytes ??= new Uint8Array(await response.arrayBuffer());
        given = true;
        if (bytes.byteLength) { controller.enqueue(bytes); return; }
      }
      controller.close();
      take()?.();
    },
  }, { highWaterMark: 0 });
  const answer = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  return Object.assign(answer, { [AFTER]: { take } satisfies Pending });
}

/** The work `answerThen` put on `response`, taken off it (it no longer runs when the body is read); none when it has none. */
export function takeAfter(response: Response): (() => void) | undefined {
  return (response as Response & { [AFTER]?: Pending })[AFTER]?.take();
}
