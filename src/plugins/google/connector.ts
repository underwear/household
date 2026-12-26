import type { ApprovalBlob, ApprovalContext, ConnectionView, ConnectorContribution, NewConnection, OperationCall, PluginContext, PluginFetchInit } from "../../plugin-api/index.ts";
import { createHash, randomUUID } from "node:crypto";
import { boundedBytes, boundedText, googleClient, googleJson, GoogleHttpError, MAX_DRIVE_FILE_BYTES, type GoogleFetch } from "./client.ts";
import { decodeMail, draftMessage, DRIVE_EXPORTS, googleOperations, MAX_DRAFT_ATTACHMENT_BYTES, recipientAddresses, recipientLine, type DraftSendContent, type GoogleWire, type UploadContent } from "./operations.ts";
import { GOOGLE_SCOPES, GOOGLE_SERVICES, GOOGLE_WRITE_SCOPES, scopesFor, type GoogleService } from "./services.ts";
import { connectionList, MARK, type Connection } from "./store.ts";

/*
 * Google's connector kind as `activate` gives it (p4-design.md §3.1): its connections (its list, as Household always kept
 * it), its sign-in's provider steps (Household frames the flow: state, PKCE, the callback, the bots and the access), its
 * reads, and its changes: what an approval holds (a draft read into an email's fields, a file's bytes), the draft checked
 * again before it is sent, and the request Household built and pinned, sent as it is with its declared follow-ups only
 * (an upload's bytes to the session it opens, a sent draft's cleanup). Every request goes through `ctx.net.fetch`, to
 * Google's declared hosts only; tokens stay in its list and are redacted from every log line (`ctx.secrets.mark`).
 */

/** How long a whole file's transfer may take (an upload's bytes, a download), against a request's 30 s. */
const TRANSFER_MS = 300_000;
const MEDIA_TYPES: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic", tif: "image/tiff", tiff: "image/tiff",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", json: "application/json", xml: "application/xml",
  doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet", zip: "application/zip",
  mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", mp4: "video/mp4", mov: "video/quicktime",
};
const mediaTypeOf = (name: string) => MEDIA_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";
/** What each Google Workspace type exports as (Drive's export formats, of those Household offers). */
const EXPORTABLE: Record<string, (keyof typeof DRIVE_EXPORTS)[]> = {
  document: ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"],
  spreadsheet: ["application/pdf", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "text/csv"],
  presentation: ["application/pdf", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "text/plain"],
  drawing: ["application/pdf", "image/png"],
};
/** A Drive name as it is saved: an export's extension added when missing (Household makes it a name its inbox takes). */
export function inboxName(original: string, extension?: string) {
  const name = original.trim() || "drive-file";
  return extension && !name.toLowerCase().endsWith(`.${extension}`) ? `${name}.${extension}` : name;
}
/** A path's last part (an outbox path has no empty parts). */
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** The sign-ins under way kept at most, and for how long (Household's own flows last ten minutes). */
const ASKED_MAX = 100;
const ASKED_MS = 600_000;

/** A Google request with the connection's token, within `timeoutMs` (a file's bytes take longer than its metadata). */
type Send = (target: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> }, timeoutMs?: number, maxBytes?: number) => Promise<Response>;

/** Whether `content` is a draft's to send (`DraftSendContent`, parsed by its descriptor: no other content has these). */
const isDraftSend = (content: unknown): content is DraftSendContent => !!content && typeof content === "object" && typeof (content as { draftId?: unknown }).draftId === "string" && typeof (content as { revision?: unknown }).revision === "string";
/** Whether `request` opens a Drive resumable upload session (whose bytes are its follow-up). */
const isResumable = (request: GoogleWire) => {
  const url = URL.parse(request.url);
  return url?.pathname === "/upload/drive/v3/files" && url.searchParams.get("uploadType") === "resumable";
};

export function googleConnector(ctx: PluginContext): ConnectorContribution {
  const { lib, net, kv } = ctx;
  if (!net?.fetch || !kv) throw lib.userError("it has no grant to reach Google or to keep its accounts");
  const netFetch = net.fetch;
  const fetcher: GoogleFetch = (url, init) => netFetch(url, init);
  const client = googleClient(ctx.hostEnv ?? {});
  if (client.secret) ctx.secrets.mark("google/client-secret", client.secret);
  const operations = googleOperations(lib);
  const list = connectionList(kv);
  const refreshes = new Map<string, Promise<string>>();
  /** Whether each sign-in under way asked to change things, by its PKCE challenge (its exchange has only the verifier). */
  const asked = new Map<string, { write: boolean; expires: number }>();
  /** Errors whose words are meant to be read (`lib.userError`, `lib.NotDone`, …): Household's, told as they are. */
  const userErrorProto = Object.getPrototypeOf(lib.userError("")) as object;
  const isUserError = (error: unknown): error is Error => error instanceof Error && userErrorProto.isPrototypeOf(error);
  const refuse = (message: string) => lib.userError(message);
  const markTokens = (c: Connection) => {
    ctx.secrets.mark(`google/${c.id}/access`, c.accessToken, c.expiresAt);
    ctx.secrets.mark(`google/${c.id}/refresh`, c.refreshToken);
  };
  // Every token it keeps is redacted from every log line from the start (a list it can't read now fails its calls later).
  try { for (const c of list.read()) markTokens(c); } catch { /* its calls say so */ }

  const expiry = (seconds: unknown) => Date.now() + (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000;
  const token = (params: Record<string, string>, signal?: AbortSignal) => {
    // Marked again at each use: the most recent of its marks, so no number of rotated tokens ever evicts it.
    if (client.secret) ctx.secrets.mark("google/client-secret", client.secret);
    return googleJson(fetcher, "https://oauth2.googleapis.com/token", { method: "POST", body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...params }), ...(signal ? { signal } : {}) });
  };
  /** A connection gone: its tokens' slots let go (redacted an hour more, then dropped). */
  const releaseTokens = (id: string) => { ctx.secrets.release(`google/${id}/access`); ctx.secrets.release(`google/${id}/refresh`); };
  /** A draft as Gmail's `full` format gives it may hold its attachments' bytes: read up to what Household sends, encoded. */
  const DRAFT_JSON_MAX = Math.ceil(MAX_DRAFT_ATTACHMENT_BYTES * 4 / 3) + 256 * 1024;

  /** Connection `id` of `house`, still signed in to `accountId` (the account the call or the approval is for). */
  const connectionFor = (house: string, id: string, accountId: string): Connection => {
    const c = list.read().find((each) => each.house === house && each.id === id);
    if (!c) throw refuse("This Google connection is gone");
    if (c.subject !== accountId) throw refuse("This Google connection is signed in to another account now, so the change was not made");
    if (c.needsReconnect) throw refuse("Reconnect this Google account in the workspace's Connectors page");
    return c;
  };

  /**
   * `c`'s access token, refreshed when it is about to expire: one refresh per connection at a time (shared), its new
   * tokens written in one go before they are used, on the plugin's own signal (never a call's: a call may end first).
   */
  const access = async (c: Connection): Promise<string> => {
    if (c.expiresAt > Date.now() + 60_000) return c.accessToken;
    const running = refreshes.get(c.id);
    if (running) return running;
    const refresh = (async () => {
      try {
        const tokens = await token({ grant_type: "refresh_token", refresh_token: c.refreshToken }, ctx.signal);
        if (typeof tokens.access_token !== "string") throw new Error("missing token");
        const items = list.read(), current = items.find((i) => i.id === c.id);
        if (!current) throw refuse("Connection was removed");
        current.accessToken = tokens.access_token; current.expiresAt = expiry(tokens.expires_in);
        if (typeof tokens.refresh_token === "string") current.refreshToken = tokens.refresh_token;
        markTokens(current);
        list.write(items); return current.accessToken;
      } catch (error) {
        if (error instanceof GoogleHttpError && error.reason === "invalid_grant") {
          const items = list.read(), current = items.find((i) => i.id === c.id);
          if (current) { current.needsReconnect = true; list.write(items); }
          throw refuse("Google authorization expired or was revoked; reconnect this account");
        }
        throw refuse("Could not refresh Google authorization; retry or reconnect this account");
      }
    })();
    refreshes.set(c.id, refresh);
    try { return await refresh; } finally { refreshes.delete(c.id); }
  };

  /** A request with `bearer`'s token, checked first against `signal` (one whose caller lost the connection sends nothing). */
  const sender = (bearer: string, signal: AbortSignal, before?: () => void): Send => (target, init = {}, timeoutMs = 30_000, maxBytes) => {
    signal.throwIfAborted();
    before?.();
    const request: PluginFetchInit = { ...(init.method ? { method: init.method } : {}), headers: { ...init.headers, authorization: `Bearer ${bearer}` }, ...(init.body !== undefined ? { body: init.body } : {}), signal, timeoutMs, ...(maxBytes ? { maxBytes } : {}) };
    return fetcher(target, request);
  };

  /** A read's failure in words a bot may read (never Google's own). */
  const readError = (error: unknown): Error => {
    if (isUserError(error)) return error;
    if (error instanceof GoogleHttpError) return refuse(`Google returned ${error.status}. Check access, enabled APIs and permissions; reconnect if authorization was revoked.`);
    if (error instanceof Error && error.message.startsWith("Google response too large")) return refuse(error.message);
    return refuse("Google request failed or was cancelled; retry with a narrower request");
  };

  /** A stored file as is, or a Google Docs, Sheets, Slides or Drawings file exported (PDF by default). */
  const download = async (send: Send, url: URL, params: { id: string; exportMimeType?: keyof typeof DRIVE_EXPORTS }) => {
    const head = await send(url);
    if (!head.ok) { await head.body?.cancel(); throw new GoogleHttpError(head.status); }
    const meta = JSON.parse(await boundedText(head));
    if (typeof meta.name !== "string" || typeof meta.mimeType !== "string") throw new Error("invalid Drive metadata");
    if (meta.mimeType === "application/vnd.google-apps.folder") throw refuse("A folder cannot be downloaded; list its files with drive.files.list, q: '<folder id>' in parents");
    const workspace = meta.mimeType.startsWith("application/vnd.google-apps.");
    const formats = workspace ? EXPORTABLE[meta.mimeType.slice("application/vnd.google-apps.".length)] : undefined;
    if (workspace && !formats) throw refuse(`This Drive item (${meta.mimeType}) cannot be downloaded or exported`);
    if (formats && params.exportMimeType && !formats.includes(params.exportMimeType)) throw refuse(`This file exports as ${formats.join(", ")}; not as ${params.exportMimeType}`);
    if (!workspace && params.exportMimeType) throw refuse("exportMimeType is only for Google Docs, Sheets, Slides and Drawings; omit it to download this file as is");
    if (!workspace && Number(meta.size) > MAX_DRIVE_FILE_BYTES) throw refuse("This Drive file exceeds 50 MiB, the download limit");
    const exportType = workspace ? params.exportMimeType ?? "application/pdf" : undefined;
    const target = new URL(url); target.search = "";
    if (exportType) { target.pathname += "/export"; target.searchParams.set("mimeType", exportType); }
    else { target.searchParams.set("alt", "media"); target.searchParams.set("supportsAllDrives", "true"); }
    const response = await send(target, {}, TRANSFER_MS, MAX_DRIVE_FILE_BYTES + 1024);
    if (!response.ok) {
      await response.body?.cancel();
      if (exportType && response.status === 403) throw refuse("Google refused to export this file (403); exports are limited to 10 MB. Open it in Drive and download it from there.");
      throw new GoogleHttpError(response.status);
    }
    const bytes = await boundedBytes(response, MAX_DRIVE_FILE_BYTES, "Google response too large: this Drive file exceeds 50 MiB, the download limit");
    const extension = exportType ? DRIVE_EXPORTS[exportType] : undefined;
    return { id: typeof meta.id === "string" ? meta.id : params.id, name: inboxName(meta.name, extension), mimeType: exportType ?? meta.mimeType, size: bytes.length, bytes };
  };

  /** A draft's current revision (its message id, new with every edit), or undefined when it is gone. */
  const draftRevision = async (draftId: string, bearer: string, signal?: AbortSignal): Promise<string | undefined> => {
    // Fenced as every provider request of the call is: checked first, and aborted with it.
    signal?.throwIfAborted();
    try {
      const now = await googleJson(fetcher, `https://www.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=minimal`, { headers: { authorization: `Bearer ${bearer}` }, ...(signal ? { signal } : {}) });
      return typeof now.message?.id === "string" ? now.message.id : undefined;
    } catch (error) {
      if (error instanceof GoogleHttpError && error.status === 404) return undefined;
      throw error;
    }
  };

  /**
   * A draft read for sending as a new message (its approval's content): its fields at the revision read, and its
   * attachments as blobs; refused (nothing sent) when it can't be shown faithfully.
   */
  const readDraft = async (call: OperationCall, draftId: string): Promise<{ content: DraftSendContent; blobs: ApprovalBlob[]; review: Record<string, unknown> }> => {
    const bearer = await access(connectionFor(call.caller.house, call.connection, call.accountId));
    call.signal.throwIfAborted();
    const preparing = () => AbortSignal.any([call.signal, AbortSignal.timeout(30_000)]);
    const unshowable = (why: string) => refuse(`Household can't show this draft for review (${why}), so it won't send it. Nothing was sent.`);
    const tooLarge = "Household can't show this draft for review (it is larger than the 18 MiB Household sends), so it won't send it. Nothing was sent.";
    let full: { message?: { id?: unknown; payload?: unknown } };
    try { full = await googleJson(fetcher, `https://www.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=full`, { headers: { authorization: `Bearer ${bearer}` }, signal: preparing() }, DRAFT_JSON_MAX, tooLarge); }
    catch (error) { throw error instanceof Error && error.message === tooLarge ? refuse(tooLarge) : error; }
    if (typeof full.message?.id !== "string" || !full.message.payload) throw refuse("The Gmail draft changed or could not be reviewed. Read it again before requesting approval.");
    const revision = full.message.id;
    const read = draftMessage(decodeMail(full.message, true));
    if ("why" in read) throw unshowable(read.why);
    const blobs: ApprovalBlob[] = [];
    let total = 0;
    for (const file of read.files) {
      let bytes: Uint8Array;
      if (file.data !== undefined) bytes = Buffer.from(file.data, "base64url");
      else {
        // Its bytes come base64url in JSON: up to 18 MiB of file is about 24 MiB of answer (past `ctx.net`'s 16 MiB default).
        const response = await fetcher(`https://www.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(revision)}/attachments/${encodeURIComponent(file.attachmentId!)}`, { headers: { authorization: `Bearer ${bearer}` }, signal: preparing(), timeoutMs: 30_000, maxBytes: Math.ceil(MAX_DRAFT_ATTACHMENT_BYTES * 4 / 3) + 4096 });
        if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
        let body: { data?: unknown };
        try { body = JSON.parse(Buffer.from(await boundedBytes(response, Math.ceil(MAX_DRAFT_ATTACHMENT_BYTES * 4 / 3) + 4096)).toString("utf8")); } catch { throw unshowable("an attachment of it is larger than the 18 MiB Household sends, or could not be read"); }
        if (typeof body.data !== "string") throw unshowable("an attachment of it could not be read");
        bytes = Buffer.from(body.data, "base64url");
      }
      total += bytes.length;
      if (total > MAX_DRAFT_ATTACHMENT_BYTES) throw unshowable("its attachments are larger than the 18 MiB Household sends");
      blobs.push({ name: file.name, type: file.type, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), bytes });
    }
    const descriptor = operations.GOOGLE_APPROVAL_OPERATIONS.find((each) => each.id === "gmail.drafts.send")!;
    const parsed = descriptor.content.safeParse({ draftId, revision, fields: read.fields });
    if (!parsed.success) throw unshowable("a recipient, its subject or a reference is too long or malformed for an email");
    const content = parsed.data as DraftSendContent;
    const attachments = blobs.map(({ name, type, size, sha256 }) => ({ name, type, size, sha256 }));
    return { content, blobs, review: { id: draftId, ...content.fields, ...(attachments.length ? { attachments } : {}) } };
  };

  /**
   * An upload's file, read once from the bot's outbox: the owner approves, and Drive receives, exactly these bytes, and a
   * retry never needs the file again.
   */
  const snapshot = async (call: OperationCall, p: { path: string; name?: string; contentType?: string; parents?: string[]; description?: string }) => {
    let bytes: Uint8Array;
    try { bytes = await call.files!.read(p.path, MAX_DRIVE_FILE_BYTES); } catch (error) {
      throw refuse(`Could not read ~/.household/outbox/${p.path} (${isUserError(error) ? error.message : "unreadable"}); files up to 50 MiB can be uploaded. Nothing was uploaded.`);
    }
    const name = p.name ?? basename(p.path), contentType = p.contentType ?? mediaTypeOf(name);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const content: UploadContent = { path: p.path, name, contentType, ...(p.parents ? { parents: p.parents } : {}), ...(p.description !== undefined ? { description: p.description } : {}) };
    return { content, blobs: [{ name, type: contentType, size: bytes.length, sha256, bytes }], review: { ...p, name, contentType, size: bytes.length, sha256 } };
  };

  /**
   * Drive's resumable upload: the session opened by `request` (as built), then the bytes sent to it. The session must stay
   * on the upload endpoint asked for: a token never goes anywhere a response points, and the session is kept nowhere.
   */
  const upload = async (send: Send, request: GoogleWire, bytes: Uint8Array, contentType: string, opened: () => void) => {
    const start = await send(request.url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}) });
    await start.body?.cancel();
    if (!start.ok) throw new GoogleHttpError(start.status);
    const url = new URL(request.url);
    const session = URL.parse(start.headers.get("location") ?? "");
    if (!session || session.protocol !== "https:" || session.host !== url.host || session.pathname !== url.pathname || session.username || session.password) throw refuse("Google did not open a usable upload session; nothing was uploaded. Retry shortly.");
    opened();
    const response = await send(session, { method: "PUT", body: bytes as Uint8Array<ArrayBuffer>, headers: { "content-type": contentType } }, TRANSFER_MS);
    if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
    return JSON.parse(await boundedText(response));
  };

  /**
   * A draft sent: it goes, so it is not sent twice, but only the revision sent; a newer one (edited meanwhile) stays.
   * A draft that stays is said so, never an error (the email went).
   */
  const draftCleanup = async (content: DraftSendContent, bearer: string, send: Send, signal: AbortSignal): Promise<string> => {
    let cleanup: "deleted" | "kept" | "edited" | "unchecked" = "unchecked";
    try {
      const unchanged = (await draftRevision(content.draftId, bearer, signal)) === content.revision;
      if (!unchanged) cleanup = "edited";
      else {
        cleanup = "kept";
        if (await send(new URL(`/gmail/v1/users/me/drafts/${encodeURIComponent(content.draftId)}`, "https://www.googleapis.com"), { method: "DELETE" }).then(async (response) => { await response.body?.cancel(); return response.ok; }, () => false)) cleanup = "deleted";
      }
    } catch { /* unchecked */ }
    return cleanup === "deleted" ? "deleted" : cleanup === "kept" ? "kept: Household could not delete it; delete it in Gmail so it is not sent again" : cleanup === "edited" ? "kept: it was edited after it was sent; the newer version stays in your drafts" : "kept: Household could not check it; delete it in Gmail if it is the version that was sent, so it is not sent again";
  };

  /**
   * The services a sign-in shares: exactly those chosen (Household fills in the field's default for a new connection, and
   * what a reconnected one has, when the owner gave none), never more; none chosen is refused.
   */
  const servicesOf = (fields: Record<string, unknown>): GoogleService[] => {
    const chosen = Array.isArray(fields.services) ? GOOGLE_SERVICES.filter((service) => (fields.services as unknown[]).includes(service)) : [];
    if (!chosen.length) throw refuse("Choose at least one Google service to share: Gmail, Drive or Calendar");
    return chosen;
  };

  return {
    kind: "google",
    connections: (house): ConnectionView[] => list.read().filter((c) => c.house === house).map((c) => ({
      id: c.id, account: c.email, accountId: c.subject, services: [...c.services], writable: [...(c.writable ?? [])], ...(c.needsReconnect ? { needsReconnect: true } : {}),
      // Signing in to it again asks for what it shares now, unless the owner ticks more.
      fields: { services: [...c.services] },
    })),
    flows: {
      oauth: {
        authorize: ({ fields, access: chosen, state, challenge, redirectUri }) => {
          if (!client.id || !client.secret) throw refuse("This copy of Household can't connect Google accounts: Google sign-in comes with the official releases");
          const write = chosen !== "disabled";
          const now = Date.now();
          for (const [key, each] of asked) if (each.expires <= now || asked.size >= ASKED_MAX) asked.delete(key);
          asked.set(challenge, { write, expires: now + ASKED_MS });
          const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
          url.search = new URLSearchParams({ client_id: client.id, redirect_uri: redirectUri, response_type: "code", scope: scopesFor(servicesOf(fields), write).join(" "), state, code_challenge: challenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent select_account" }).toString();
          return url;
        },
        exchange: async ({ house, fields, code, verifier, redirectUri, signal }): Promise<NewConnection> => {
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          const write = asked.get(challenge)?.write;
          asked.delete(challenge);
          const id = randomUUID();
          let kept = false;
          try {
            const tokens = await token({ code, redirect_uri: redirectUri, code_verifier: verifier, grant_type: "authorization_code" }, signal);
            if (typeof tokens.access_token !== "string" || typeof tokens.refresh_token !== "string") throw new Error("missing tokens");
            ctx.secrets.mark(`google/${id}/access`, tokens.access_token);
            ctx.secrets.mark(`google/${id}/refresh`, tokens.refresh_token);
            const identity = await googleJson(fetcher, "https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${tokens.access_token}` }, signal });
            if (typeof identity.sub !== "string" || typeof identity.email !== "string" || identity.email_verified !== true) throw new Error("invalid identity");
            const granted = new Set(typeof tokens.scope === "string" ? tokens.scope.split(" ") : []);
            const services = servicesOf(fields).filter((s) => GOOGLE_SCOPES[s].every((scope) => granted.has(scope)));
            if (!services.length) throw refuse("No requested service was authorized; connect again and allow at least one service");
            // A write scope left unticked on Google's screen leaves its service readable, not gone.
            const writing = write ?? GOOGLE_SERVICES.some((s) => GOOGLE_WRITE_SCOPES[s].every((scope) => granted.has(scope)));
            const writable = writing ? services.filter((s) => GOOGLE_WRITE_SCOPES[s].every((scope) => granted.has(scope))) : [];
            // Ended meanwhile (cancelled, its workspace removed, the plugin turned off): nothing is kept of it.
            signal.throwIfAborted();
            const items = list.read();
            // Reconnecting replaces this account's grants and services; no accumulated hidden permissions. Household
            // cancels what waited on the connection it replaces, and binds the new one from the sign-in's own choice.
            const old = items.find((c) => c.house === house && c.subject === identity.sub);
            const c: Connection = { id, house, subject: identity.sub, email: identity.email, services, writable, pets: [MARK], writePolicy: "disabled", connectedAt: new Date().toISOString(), accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: expiry(tokens.expires_in), needsReconnect: false };
            list.write([...items.filter((i) => i !== old), c]);
            kept = true;
            markTokens(c);
            if (old) releaseTokens(old.id);
            return { connection: id, account: identity.email, accountId: identity.sub };
          } catch (error) {
            if (isUserError(error)) throw error;
            throw refuse("Google connection failed; check the enabled APIs and OAuth permissions, then try again");
          } finally { if (!kept) releaseTokens(id); }
        },
      },
    },
    // Google's revocation would take the whole shared client grant away (other workspaces, other installations): a
    // disconnect deletes this connection here only; the docs point to Google's account-wide revocation.
    disconnect: async (house, id) => { list.write(list.read().filter((c) => c.house !== house || c.id !== id)); releaseTokens(id); },
    forget: async (house, id) => { list.write(list.read().filter((c) => c.house !== house || c.id !== id)); releaseTokens(id); },
    read: async (call, operation, params) => {
      const { url, spec } = operations.googleRequest(operation, params);
      try {
        const c = connectionFor(call.caller.house, call.connection, call.accountId);
        const send = sender(await access(c), call.signal);
        if (spec.file === "download") {
          const { bytes, ...meta } = await download(send, url, params as { id: string; exportMimeType?: keyof typeof DRIVE_EXPORTS });
          let path: string;
          try { path = await call.files!.save(meta.name, bytes); } catch { throw refuse("The file was downloaded but could not be saved into your inbox; retry shortly"); }
          return { ...meta, name: basename(path), path };
        }
        const response = await send(url);
        if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
        const raw = await boundedText(response);
        return spec.text ? { text: raw } : !raw.trim() ? { done: true } : spec.message ? decodeMail(JSON.parse(raw)) : JSON.parse(raw);
      } catch (error) { throw readError(error); }
    },
    write: {
      // The owner approves where an email goes, and a bot sends only there: recipients its card could not read as
      // addresses are refused, not guessed, whatever the access.
      validate: (_call, operation, params, policy) => {
        if (operation !== "gmail.messages.send") return;
        const mail = params as { to: string[]; cc?: string[]; bcc?: string[] };
        for (const each of [mail.to, mail.cc ?? [], mail.bcc ?? []]) {
          if (recipientAddresses(recipientLine(each)) === undefined) throw refuse(`Household can't read "${each.join(", ")}" as email addresses, so it won't send this email${policy === "approval" ? " for approval" : ""}. Write each recipient as name@example.org or Name <name@example.org>. Nothing was sent.`);
        }
      },
      prepare: async (call, operation, params) => {
        // A draft is not sent as it is: it is read into an email's fields, the card shows them, and a new message
        // composed from exactly those is sent in its thread, then the draft is deleted. What can't be read so is refused.
        if (operation === "gmail.drafts.send") {
          try { return await readDraft(call, (params as { id: string }).id); } catch (error) { throw readError(error); }
        }
        if (operation === "drive.files.upload") return snapshot(call, params as { path: string });
        return { content: params, blobs: [], review: params as Record<string, unknown> };
      },
      // Approved: a draft is read again, and sent only if it is still the revision the owner saw.
      recheck: async (context, content, signal) => {
        if (!isDraftSend(content)) return;
        const bearer = await access(connectionFor(context.house, context.connection ?? "", context.accountId));
        const now = await draftRevision(content.draftId, bearer, signal).catch(() => { throw refuse("Household could not check the draft again before sending it, so it didn't send it. Ask again shortly."); });
        if (now !== content.revision) throw refuse("The draft changed (or was removed) after you were asked to approve it, so Household didn't send it. Nothing was sent; ask again to send it as it is now.");
      },
      // One card per draft at a time, per Gmail account (connected in any workspace), across restarts: a second waits
      // for the first. The key is the one Household kept before Google was a plugin (legacy-granted, byte for byte).
      lockKey: (call, operation, params) => operation === "gmail.drafts.send"
        ? { key: `gmail-draft:${call.accountId}/${(params as { id: string }).id}`, words: "A card to send this draft is already waiting for the owner's answer; wait for it instead of asking again. Nothing was sent." }
        : undefined,
      execute: (context, content, blobs, built, signal) => executeBuilt(context, content, blobs, built as GoogleWire, signal),
    },
  };

  /**
   * A change carried out: `request` (Household built it from the approved content and pinned it) sent as it is, with the
   * token fetched now; then its declared follow-ups only: an upload's bytes to the session it opened, a sent draft's
   * cleanup. Nothing sent yet (the token, the account, a refusal Google guarantees had no effect): `NotDone`. Anything
   * after a byte went out may have happened: Household says so and never retries.
   */
  async function executeBuilt(context: ApprovalContext, content: unknown, blobs: readonly ApprovalBlob[], request: GoogleWire, signal: AbortSignal): Promise<unknown> {
    let bearer: string;
    try {
      bearer = await access(connectionFor(context.house, context.connection ?? "", context.accountId));
      // Still the account the owner approved for, after the token fetch (a reconnect meanwhile): else nothing is sent.
      connectionFor(context.house, context.connection ?? "", context.accountId);
    } catch (error) {
      throw new lib.NotDone(`${isUserError(error) ? error.message.replace(/\.?$/, ".") : "Household could not get Google's authorization."} Nothing was done.`);
    }
    /** Whether a request went out whose effect is not known: from then on a failure may have changed the account. */
    let sent = false;
    const send = sender(bearer, signal, () => { sent = true; });
    const resumable = isResumable(request);
    /** An upload's session opened: its bytes may be at Drive from then on. */
    let opened = false;
    try {
      let data: unknown;
      if (resumable) {
        const blob = blobs[0];
        if (!blob) throw new lib.NotDone("The file to upload is missing. Nothing was uploaded.");
        data = await upload(send, request, blob.bytes, (content as UploadContent).contentType, () => { opened = true; });
      } else {
        const response = await send(request.url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}) });
        if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
        // Confirmed: a change whose answer cannot be read to its end any more (cut off meanwhile) is done all the same.
        let raw = "";
        try { raw = await boundedText(response); } catch { raw = ""; }
        try { data = raw.trim() ? JSON.parse(raw) : { done: true }; } catch { data = { done: true }; }
      }
      if (isDraftSend(content)) data = { ...(data as Record<string, unknown>), draft: await draftCleanup(content, bearer, send, signal) };
      return data;
    } catch (error) {
      if (error instanceof lib.NotDone) throw error;
      if (!sent || (resumable && !opened)) throw new lib.NotDone(error instanceof GoogleHttpError ? `Google refused the change (${error.status}). Nothing was done. Check access, enabled APIs and permissions; reconnect if authorization was revoked.` : isUserError(error) ? error.message : "Nothing was sent to Google: its bot lost its access, or the change was stopped. Nothing was done.");
      if (!resumable && error instanceof GoogleHttpError && error.status >= 400 && error.status < 500) throw new lib.NotDone(`Google refused the change (${error.status}). Nothing was done. Check access, enabled APIs and permissions; reconnect if authorization was revoked.`);
      throw refuse("Google write outcome is unknown; inspect the account before trying again");
    }
  }
}
