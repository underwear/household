import { SlackReadError, slackRead, slackSend, slackWrite, slackWriteRequest, type SlackFetch, type SlackWire } from "./client.ts";

/*
 * Slack's files: a download into a bot's inbox (its metadata, then its bytes from Slack's file hosts, each hop checked
 * before the token or a byte goes), and an upload in Slack's external flow (an upload URL asked for, the bytes sent to
 * it without the token, the upload completed). Every request through `ctx.net.fetch`, to Slack's declared hosts only.
 */

/** How long a whole file's transfer may take, and its most bytes. */
const TRANSFER_MS = 120_000;
export const SLACK_FILE_MAX_BYTES = 50 * 1024 * 1024;
/**
 * Slack's file hosts (each declared in the manifest, exactly): its two authenticated ones, which get the token, and the
 * CDN a download may be redirected to, which never does (its URL is signed).
 */
const authenticatedHosts = new Set(["files.slack.com", "files-origin.slack.com"]);
const downloadHosts = new Set([...authenticatedHosts, "downloads.slack-edge.com"]);

/** URLs come only from Slack, but each hop still needs validation before credentials or bytes leave the host. */
function fileURL(value: unknown, upload = false): URL {
  let url: URL;
  try { if (typeof value !== "string") throw new Error(); url = new URL(value); }
  catch { throw new SlackReadError("invalid_file_url"); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash || !(upload ? authenticatedHosts : downloadHosts).has(url.hostname)) throw new SlackReadError("invalid_file_url");
  return url;
}
async function checkStatus(response: Response) {
  if (response.ok) return;
  await response.body?.cancel();
  const retry = Number(response.headers.get("retry-after"));
  throw new SlackReadError(response.status === 429 ? "ratelimited" : `http_${response.status}`, Number.isFinite(retry) && retry > 0 ? retry : 60);
}
async function fileBytes(response: Response, signal: AbortSignal) {
  await checkStatus(response);
  if (Number(response.headers.get("content-length")) > SLACK_FILE_MAX_BYTES) {
    await response.body?.cancel();
    throw new SlackReadError("file_too_large");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SlackReadError("empty_response");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > SLACK_FILE_MAX_BYTES) throw new SlackReadError("file_too_large");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
/**
 * A file's bytes, its name as Household saves it (its id before Slack's name for it: the inbox makes it a name it takes)
 * and its type.
 */
export async function slackDownload(fetcher: SlackFetch, token: string, file: string, signal: AbortSignal) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_MS)]);
  const { data } = await slackRead(fetcher, token, "files.info", { file }, signal);
  signal.throwIfAborted();
  if (data.file?.size > SLACK_FILE_MAX_BYTES) throw new SlackReadError("file_too_large");
  let url = fileURL(data.file?.url_private_download ?? data.file?.url_private);
  for (let hops = 0; ; hops++) {
    signal.throwIfAborted();
    // A redirect is given back (never followed by the host): each hop is checked here, the token only for Slack's own.
    const response = await fetcher(url, { headers: authenticatedHosts.has(url.hostname) ? { authorization: `Bearer ${token}` } : {}, signal, timeoutMs: TRANSFER_MS, maxBytes: SLACK_FILE_MAX_BYTES + 1 });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      if (hops >= 5) throw new SlackReadError("too_many_redirects");
      const location = response.headers.get("location");
      if (!location) throw new SlackReadError("invalid_file_url");
      try { url = fileURL(new URL(location, url).href); }
      catch { throw new SlackReadError("invalid_file_url"); }
      continue;
    }
    const bytes = await fileBytes(response, signal);
    const contentType = typeof data.file?.mimetype === "string" ? data.file.mimetype : response.headers.get("content-type") ?? "application/octet-stream";
    const named = typeof data.file?.name === "string" ? (data.file.name as string).split(/[/\\]/).pop()!.trim() : "";
    const filename = `${file}-${named || "file"}`;
    return { bytes, filename, contentType };
  }
}
export interface SlackUploadParams { filename: string; title?: string; channel_id?: string; thread_ts?: string; initial_comment?: string; alt_txt?: string }
/**
 * An upload as it goes out, all but its token and the file's bytes: the request that asks Slack for an upload URL
 * (`start`, its length the file's), and what the upload is completed with besides the file id Slack answers (`complete`).
 */
export interface SlackUploadWire { start: SlackWire; complete: { title: string; channel_id?: string; thread_ts?: string; initial_comment?: string } }
/** An upload of `length` bytes as `params` describe it: the same parameters and length give the same requests. */
export function slackUploadRequest(params: SlackUploadParams, length: number): SlackUploadWire {
  return {
    start: slackWriteRequest("files.getUploadURLExternal", { filename: params.filename, length, alt_txt: params.alt_txt }),
    complete: { title: params.title ?? params.filename, ...(params.channel_id !== undefined ? { channel_id: params.channel_id } : {}), ...(params.thread_ts !== undefined ? { thread_ts: params.thread_ts } : {}), ...(params.initial_comment !== undefined ? { initial_comment: params.initial_comment } : {}) },
  };
}
export async function slackUpload(fetcher: SlackFetch, token: string, request: SlackUploadWire, bytes: Uint8Array, signal: AbortSignal) {
  if (!bytes.length || bytes.length > SLACK_FILE_MAX_BYTES) throw new SlackReadError("invalid_file_size");
  signal = AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_MS)]);
  signal.throwIfAborted();
  const { data } = await slackSend(fetcher, token, request.start, signal);
  signal.throwIfAborted();
  const url = fileURL(data.upload_url, true);
  if (typeof data.file_id !== "string" || !/^F[A-Z0-9]+$/.test(data.file_id)) throw new SlackReadError("invalid_response");
  // The upload URL itself is authorized. Never attach the OAuth token or follow a POST redirect.
  const response = await fetcher(url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes as Uint8Array<ArrayBuffer>, signal, timeoutMs: TRANSFER_MS });
  await checkStatus(response);
  await response.body?.cancel();
  signal.throwIfAborted();
  const { title, ...share } = request.complete;
  return slackWrite(fetcher, token, "files.completeUploadExternal", { files: [{ id: data.file_id, title }], ...share }, signal);
}
