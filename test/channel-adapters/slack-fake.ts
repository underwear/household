import { createHash } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";

/**
 * A local Slack for the Slack client's tests: the Web API under `/api/`, Socket Mode's WebSocket at `/link/`, the
 * upload URL Slack hands out (`/upload/…`) and private file URLs (`/files-pri/…`). It records every request as it
 * arrives (headers, body bytes) and every frame a client sends, and never reaches the real Slack.
 */
export interface WireRequest {
  method: string;
  path: string;
  query: string;
  /** The headers a client chose (lowercased), and the names of every header sent. */
  authorization?: string;
  contentType?: string;
  accept?: string;
  headerNames: string[];
  body: string;
}
export interface WireSocket {
  /** The path and query the client opened, and the names of its upgrade request's headers. */
  path: string;
  query: string;
  headerNames: string[];
  /** Text frames the client sent, in order; `binary:<hex>` for a binary one. */
  frames: string[];
  /** The close code the client's close frame carried, once it sent one. */
  closedBy?: number;
  pings: string[];
  ws: ServerWebSocket<{ index: number }>;
}
type Reply = Response | Record<string, unknown>;
export interface FakeSlack {
  readonly port: number;
  /** The Web API base, as SlackWebApi and Socket Mode take it. */
  readonly api: string;
  readonly http: WireRequest[];
  readonly sockets: WireSocket[];
  /** The next call of `method` gets `reply` (in the order given), then the default replies again. */
  once(method: string, ...replies: Reply[]): void;
  /** Every call of `method` from now on gets what `reply` returns (undefined: the default). */
  on(method: string, reply: (params: Record<string, unknown>, request: WireRequest) => Reply | undefined): void;
  /** Sends an envelope (or raw text) to the newest socket. */
  send(envelope: object | string, socket?: number): void;
  stop(): void;
}

/** What the transport sends that is not the client's choice: left out of `headerNames`. */
const TRANSPORT_HEADERS = new Set(["host", "content-length", "connection", "accept-encoding", "sec-websocket-key", "transfer-encoding"]);

export function fakeSlack(options: { socketUrl?: (port: number, index: number) => string } = {}): FakeSlack {
  const http: WireRequest[] = [];
  const sockets: WireSocket[] = [];
  const queued = new Map<string, Reply[]>();
  const handlers = new Map<string, (params: Record<string, unknown>, request: WireRequest) => Reply | undefined>();
  let serial = 0;
  const server: Server<{ index: number }> = Bun.serve<{ index: number }>({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/link/")) {
        const index = sockets.length;
        sockets.push({ path: url.pathname, query: url.search, headerNames: names(request.headers), frames: [], pings: [], ws: undefined as never });
        if (server.upgrade(request, { data: { index } })) return undefined;
        return new Response("bad upgrade", { status: 400 });
      }
      const body = Buffer.from(await request.arrayBuffer());
      const wire: WireRequest = {
        method: request.method, path: url.pathname, query: url.search, headerNames: names(request.headers),
        ...(request.headers.has("authorization") ? { authorization: request.headers.get("authorization")! } : {}),
        ...(request.headers.has("content-type") ? { contentType: request.headers.get("content-type")! } : {}),
        ...(request.headers.has("accept") ? { accept: request.headers.get("accept")! } : {}),
        body: url.pathname.startsWith("/upload/") ? `bytes:${body.toString("hex")}` : body.toString("utf8"),
      };
      http.push(wire);
      if (url.pathname.startsWith("/upload/")) return new Response("OK - 10", { status: 200 });
      if (url.pathname.startsWith("/files-pri/")) return new Response("file bytes", { headers: { "content-type": "text/plain" } });
      const method = url.pathname.replace(/^\/api\//, "");
      const params = parse(wire);
      const next = queued.get(method)?.shift();
      const reply = next ?? handlers.get(method)?.(params, wire) ?? defaults(method, params, server.port!, sockets.length, options.socketUrl);
      return reply instanceof Response ? reply : Response.json(reply);
    },
    websocket: {
      open(ws) { sockets[ws.data.index]!.ws = ws; ws.send(JSON.stringify({ type: "hello", num_connections: 1, debug_info: { host: "applink-fake" }, connection_info: { app_id: "ATEST" } })); },
      message(ws, message) { sockets[ws.data.index]!.frames.push(typeof message === "string" ? message : `binary:${Buffer.from(message).toString("hex")}`); },
      ping(ws, data) { sockets[ws.data.index]!.pings.push(Buffer.from(data).toString()); },
      close(ws, code) { sockets[ws.data.index]!.closedBy ??= code; },
    },
  });
  function defaults(method: string, params: Record<string, unknown>, port: number, socketCount: number, socketUrl?: (port: number, index: number) => string): Reply {
    if (method === "apps.connections.open") return { ok: true, url: socketUrl?.(port, socketCount) ?? `ws://127.0.0.1:${port}/link/?ticket=fake-ticket-${socketCount}&app_id=ATEST` };
    if (method === "auth.test") return { ok: true, url: "https://test.slack.com/", team: "Test", user: "household", team_id: "TTEST", user_id: "UBOT", bot_id: "BBOT" };
    if (method === "conversations.info") return { ok: true, channel: { id: params.channel, is_im: true } };
    if (method === "conversations.open") return { ok: true, channel: { id: "DTEST", user: params.users, is_im: true } };
    if (method === "chat.postMessage") return { ok: true, channel: params.channel, ts: `1700000000.${String(++serial).padStart(6, "0")}` };
    if (method === "chat.getPermalink") return { ok: true, permalink: `https://test.slack.com/archives/${params.channel}/p${String(params.message_ts).replace(".", "")}` };
    if (method === "files.getUploadURLExternal") return { ok: true, upload_url: "https://files.slack.com/upload/v1/CwABAAAAXgo?x=1", file_id: "F0UPLOAD1" };
    if (method === "files.info") return { ok: true, file: { id: params.file, size: 10, url_private: "https://files.slack.com/files-pri/TTEST-F0FILE1/a.txt", url_private_download: "https://files.slack.com/files-pri/TTEST-F0FILE1/download/a.txt" } };
    return { ok: true };
  }
  return {
    port: server.port!,
    api: `http://127.0.0.1:${server.port}/api/`,
    http, sockets,
    once(method, ...replies) { queued.set(method, [...queued.get(method) ?? [], ...replies]); },
    on(method, reply) { handlers.set(method, reply); },
    send(envelope, socket = sockets.length - 1) { sockets[socket]!.ws.send(typeof envelope === "string" ? envelope : JSON.stringify(envelope)); },
    stop() { server.stop(true); },
  };
}

function names(headers: Headers): string[] {
  return [...headers.keys()].map(name => name.toLowerCase()).filter(name => !TRANSPORT_HEADERS.has(name)).sort();
}
/** A Web API call's parameters as Slack reads them: form fields (JSON-looking values left as text) or a JSON body. */
export function parse(wire: WireRequest): Record<string, unknown> {
  if (wire.contentType?.includes("json")) return wire.body ? JSON.parse(wire.body) : {};
  return Object.fromEntries(new URLSearchParams(wire.body));
}

/**
 * A bare WebSocket server over TCP, for what Bun's server does by itself: it answers pings only when told to
 * (`pong`) and answers no close frame unless told to (`echoClose`), as a stalled or half-dead peer would.
 */
export function rawSocketServer(options: { onOpen?(connection: RawConnection): void; pong?: boolean; echoClose?: boolean }) {
  const connections: RawConnection[] = [];
  const server = Bun.listen<{ buffer: Buffer; connection?: RawConnection }>({
    hostname: "127.0.0.1", port: 0,
    socket: {
      open(socket) { socket.data = { buffer: Buffer.alloc(0) }; },
      data(socket, chunk) {
        socket.data.buffer = Buffer.concat([socket.data.buffer, Buffer.from(chunk)]);
        if (!socket.data.connection) {
          const end = socket.data.buffer.indexOf("\r\n\r\n");
          if (end < 0) return;
          const head = socket.data.buffer.subarray(0, end).toString();
          socket.data.buffer = socket.data.buffer.subarray(end + 4);
          const key = /sec-websocket-key: *(.+)/i.exec(head)?.[1]?.trim() ?? "";
          const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
          socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
          const connection = new RawConnection(socket);
          socket.data.connection = connection;
          connections.push(connection);
          options.onOpen?.(connection);
        }
        for (;;) {
          const buffer = socket.data.buffer;
          if (buffer.length < 2) return;
          const op = buffer[0]! & 0x0f;
          let length = buffer[1]! & 0x7f, offset = 2;
          if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
          else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
          const mask = buffer[1]! & 0x80 ? buffer.subarray(offset, offset + 4) : undefined;
          if (mask) offset += 4;
          if (buffer.length < offset + length) return;
          const data = Buffer.from(buffer.subarray(offset, offset + length));
          if (mask) for (let i = 0; i < data.length; i++) data[i]! ^= mask[i % 4]!;
          socket.data.buffer = buffer.subarray(offset + length);
          const connection = socket.data.connection!;
          connection.received.push({ op, data: data.toString() });
          if (op === 9) { connection.pings++; if (options.pong) connection.frame(10, data); }
          if (op === 8) { connection.closedBy = data.length >= 2 ? data.readUInt16BE(0) : 1005; if (options.echoClose) { connection.frame(8, data); connection.end(); } }
        }
      },
      close(socket) { if (socket.data.connection) socket.data.connection.ended = true; },
    },
  });
  return { port: server.port, connections, stop() { for (const connection of connections) connection.end(); server.stop(true); } };
}
export class RawConnection {
  readonly received: { op: number; data: string }[] = [];
  pings = 0;
  closedBy?: number;
  ended = false;
  constructor(private readonly socket: { write(data: Uint8Array | string): number; end(): void }) {}
  frame(op: number, data: Buffer | string): void {
    const payload = Buffer.from(data);
    const head = payload.length < 126 ? Buffer.from([0x80 | op, payload.length]) : Buffer.from([0x80 | op, 126, payload.length >> 8, payload.length & 255]);
    this.socket.write(Buffer.concat([head, payload]));
  }
  text(text: string): void { this.frame(1, text); }
  end(): void { try { this.socket.end(); } catch { /* already gone */ } }
}
