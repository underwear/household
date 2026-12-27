import { InboxPollError } from "../../core/house-inboxes";

/**
 * How a source's request is made: a GET with the source's headers. The app gives one screened and pinned to the inbox's
 * owner destination, which follows no redirect (p5-design.md §3.6).
 */
export type SourceFetch = (url: URL | string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
export async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new InboxPollError("Source returned an empty body");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2_000_000) throw new InboxPollError("Source response exceeds 2 MB");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}
export async function readJson(response: Response): Promise<unknown> {
  const text = await readText(response);
  try { return JSON.parse(text); }
  catch { throw new InboxPollError("Source did not return valid JSON"); }
}
