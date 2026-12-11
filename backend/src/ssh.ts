import { randomBytes } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import type { CommandOutcome, DeviceRecord } from "./devices";
import { connectScript, setupScript } from "./sshClient";

/**
 * Temporary SSH sessions: an agent's cloud computer runs commands on the owner's Mac with a normal `ssh`.
 *
 * Cloud computers usually only get out over HTTPS, through a proxy, and the Mac sits behind a home router, so the two
 * meet here: the agent's ssh speaks through a small client (ProxyCommand, see sshClient.ts) over a WebSocket, or plain
 * HTTPS requests where a proxy doesn't pass WebSockets. The Mac dials in for each connection and hands it to its own
 * sshd. This server only passes the encrypted bytes along; it never holds a key that could log in.
 *
 * - `open`: the Mac makes a host key and an sshd config for the session (RemoteShell.swift); the agent gets a link to
 *   a setup script. The unguessable session id in the link is the credential until a key is paired.
 * - The setup script makes a key pair on the agent's computer and sends the public half to `/ssh/<id>/key`. The first
 *   key wins and no other is ever accepted, so a link that leaks later opens nothing.
 * - Sessions end by themselves (`expires`), by close_ssh_session, from the Mac's menu, or when its switch goes off.
 *
 * Both ends keep at most WINDOW bytes on the way (`ack:<total received>` text frames), so a big copy to a slow
 * receiver doesn't pile up here. Logs show the first characters of a session id only.
 */

export const MIN_SESSION_MINUTES = 5;
export const MAX_SESSION_MINUTES = 480;
export const DEFAULT_SESSION_MINUTES = 60;
const MAX_SESSIONS = 5;
const MAX_CHANNELS = 32;
/** Unacknowledged bytes allowed in each direction of a connection. The Mac and the client use the same number. */
export const WINDOW = 4 * 1024 * 1024;
const ACK_EVERY = 256 * 1024;
/** How long an agent's connection waits for the Mac to dial in. */
const MAC_TIMEOUT_MS = 15_000;
/** A long poll returns by now even without data: proxies cut quiet requests off. */
const POLL_MS = 20_000;
/** A client using plain requests that hasn't asked for this long is gone. */
const POLL_GONE_MS = 60_000;
const MAX_POLL_BYTES = 1024 * 1024;
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]{68}(?: [\x20-\x7e]{0,100})?$/;

export interface SshSession {
  id: string;
  deviceId: string;
  user: string;
  /** The session's own host key ("ssh-ed25519 AAAA…"), pinned by the client. */
  hostKey: string;
  publicKey?: string;
  expires: number;
}

/** What the hub does for sessions. */
export interface SshHost {
  device(id: string): DeviceRecord | undefined;
  isConnected(id: string): boolean;
  /** Runs a command on the Mac and waits for its answer. */
  run(device: DeviceRecord, command: string, params: Record<string, unknown>): Promise<CommandOutcome>;
  /** Sends the Mac a message without waiting. False when it isn't connected. */
  send(deviceId: string, message: Record<string, unknown>): boolean;
}

/** Either end of a connection: a WebSocket, or an agent using plain requests (PollEnd). */
interface End {
  data(bytes: Uint8Array): void;
  text(message: string): void;
  close(reason: string): void;
}

interface Channel {
  id: string;
  session: SshSession;
  agent: End;
  mac?: End;
  /** Sent by the agent before the Mac dialled in. */
  early: (Uint8Array | string)[];
  earlyBytes: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface SshSocketData {
  ssh?: { channel?: Channel; session?: SshSession; side: "agent" | "mac" };
}
type Socket = ServerWebSocket<SshSocketData>;

export type OpenResult = { ok: true; session: SshSession } | { ok: false; code: string; message: string };

function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[ssh]", ...parts);
}

const short = (id: string) => id.slice(0, 8);
const text = (body: string, status = 200) => new Response(body.endsWith("\n") ? body : `${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export class SshSessions {
  private readonly sessions = new Map<string, SshSession>();
  private readonly channels = new Map<string, Channel>();
  /** Ended here: a report the Mac sent just before it heard about that doesn't bring one back. */
  private readonly ended = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly host: SshHost,
    private readonly macTimeoutMs = MAC_TIMEOUT_MS,
  ) {
    this.timer = setInterval(() => this.sweep(), 5_000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    for (const channel of [...this.channels.values()]) this.drop(channel, "The server is restarting.");
  }

  // MARK: Sessions

  async open(device: DeviceRecord, minutes: number, now = Date.now()): Promise<OpenResult> {
    if (this.list(device.id).length >= MAX_SESSIONS) {
      return { ok: false, code: "limit", message: `${device.name} already has ${MAX_SESSIONS} SSH sessions open. Close one with close_ssh_session first.` };
    }
    const id = randomBytes(24).toString("base64url");
    const outcome = await this.host.run(device, "ssh_open", { session: id, seconds: minutes * 60 });
    if (outcome.status !== "ok") return { ok: false, code: outcome.code, message: outcome.message };
    const { user, host_key } = (outcome.result ?? {}) as { user?: string; host_key?: string };
    if (!user || !/^[\w.-]+$/.test(user) || !host_key || !PUBLIC_KEY.test(host_key)) {
      return { ok: false, code: "failed", message: `${device.name} gave an unexpected answer. Ask the user to update Agent Utilities on the Mac.` };
    }
    const session: SshSession = { id, deviceId: device.id, user, hostKey: host_key, expires: now + minutes * 60_000 };
    this.sessions.set(id, session);
    log(`${device.name}: session ${short(id)} open for ${minutes} min`);
    return { ok: true, session };
  }

  /** Makes a session last `minutes` from now. */
  async extend(session: SshSession, minutes: number, now = Date.now()): Promise<OpenResult> {
    const device = this.host.device(session.deviceId);
    if (!device) return { ok: false, code: "not_found", message: "That Mac is gone." };
    const outcome = await this.host.run(device, "ssh_extend", { session: session.id, seconds: minutes * 60 });
    if (outcome.status !== "ok") return { ok: false, code: outcome.code, message: outcome.message };
    session.expires = now + minutes * 60_000;
    log(`${device.name}: session ${short(session.id)} extended to ${minutes} min from now`);
    return { ok: true, session };
  }

  async close(session: SshSession) {
    this.forget(session, "The session was closed.");
    const device = this.host.device(session.deviceId);
    if (device && this.host.isConnected(device.id)) await this.host.run(device, "ssh_close", { session: session.id });
    log(`${device?.name ?? session.deviceId}: session ${short(session.id)} closed`);
  }

  get(id: string, now = Date.now()): SshSession | undefined {
    const session = this.sessions.get(id);
    return session && session.expires > now ? session : undefined;
  }

  list(deviceId?: string, now = Date.now()): SshSession[] {
    return [...this.sessions.values()].filter((s) => s.expires > now && (!deviceId || s.deviceId === deviceId));
  }

  connections(session: SshSession): number {
    return [...this.channels.values()].filter((c) => c.session.id === session.id).length;
  }

  /**
   * The Mac says which sessions it has open (in each hello). Ones the owner ended there are over here too, and ones
   * this server doesn't know (it restarted meanwhile) carry on.
   */
  sync(deviceId: string, raw: unknown) {
    if (!Array.isArray(raw)) return;
    const open = new Map<string, SshSession>();
    for (const item of raw) {
      const expires = Number(item?.expires_at_ms);
      if (typeof item?.session !== "string" || !/^[\w-]{32}$/.test(item.session) || !(expires > Date.now())) continue;
      if (!PUBLIC_KEY.test(String(item.host_key)) || !/^[\w.-]+$/.test(String(item.user))) continue;
      open.set(item.session, {
        id: item.session, deviceId, user: item.user, hostKey: item.host_key, expires,
        publicKey: PUBLIC_KEY.test(String(item.public_key)) ? item.public_key : undefined,
      });
    }
    for (const session of this.list(deviceId)) {
      if (!open.has(session.id)) this.forget(session, "The session was ended on the Mac.");
    }
    for (const [id, session] of open) {
      if (this.sessions.has(id) || this.ended.has(id)) continue;
      this.sessions.set(id, session);
      log(`session ${short(id)} resumed from the Mac's report`);
    }
  }

  private forget(session: SshSession, reason: string) {
    this.sessions.delete(session.id);
    this.ended.add(session.id);
    for (const channel of [...this.channels.values()]) if (channel.session.id === session.id) this.drop(channel, reason);
  }

  private sweep(now = Date.now()) {
    for (const session of [...this.sessions.values()]) {
      if (session.expires > now) continue;
      log(`session ${short(session.id)} expired`);
      this.forget(session, "The session's time is up.");
    }
    for (const channel of this.channels.values()) {
      if (channel.agent instanceof PollEnd && channel.agent.gone(now)) this.drop(channel, "The client went away.");
    }
  }

  // MARK: Requests

  /** `/ssh/<id>/…`: the agent's side. Returns undefined once the request became a WebSocket. */
  async fetch(req: Request, url: URL, server: Server<SshSocketData>, origin: string): Promise<Response | undefined> {
    const [, , id = "", action = "", channelId = ""] = url.pathname.split("/");
    const session = this.get(id);
    if (!session) return text("This SSH session has ended or never existed. Open a new one with open_ssh_session.", 404);
    const base = `${origin}/ssh/${session.id}`;

    switch (`${req.method} ${action}`) {
      case "GET setup":
        return text(setupScript({ base, session, name: this.host.device(session.deviceId)?.name ?? "Mac" }));
      case "GET connect.py":
        return text(connectScript);
      case "POST key":
        return this.pair(session, (await req.text()).trim());
      case "GET connect": {
        const refused = this.refusal(session);
        if (refused) return refused;
        const data: SshSocketData = { ssh: { session, side: "agent" } };
        return server.upgrade(req, { data }) ? undefined : text("Expected a WebSocket upgrade", 426);
      }
      case "POST poll": {
        server.timeout(req, 0);
        if (!channelId) {
          const refused = this.refusal(session);
          if (refused) return refused;
          const agent = new PollEnd();
          const channel = this.start(session, agent);
          agent.forward = (bytes) => this.fromAgent(channel, bytes);
          agent.acknowledge = (total) => channel.mac?.text(`ack:${total}`);
          return text(channel.id);
        }
        const agent = this.polled(session, channelId);
        if (!agent) return text("This connection is closed.", 410);
        return (await agent.receive(Number(url.searchParams.get("at")), new Uint8Array(await req.arrayBuffer()))) ? text("ok") : text("This connection is closed.", 410);
      }
      case "GET poll": {
        server.timeout(req, 0);
        const agent = this.polled(session, channelId);
        if (!agent) return text("This connection is closed.", 410);
        const bytes = await agent.take(Number(url.searchParams.get("from")));
        if (!bytes) return text(agent.reason || "This connection is closed.", 410);
        return new Response(bytes, { status: bytes.length ? 200 : 204, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
      }
      case "DELETE poll": {
        const channel = this.channels.get(channelId);
        if (channel?.session.id === session.id) this.drop(channel, "The client disconnected.");
        return text("ok");
      }
      default:
        return text("Not found", 404);
    }
  }

  /** `/device/ssh?channel=…`: the Mac dialling in for one connection (the caller checked its token). */
  macFetch(req: Request, url: URL, server: Server<SshSocketData>): Response | undefined {
    const channel = this.channels.get(url.searchParams.get("channel") ?? "");
    if (!channel || channel.mac) return text("No connection is waiting.", 404);
    const data: SshSocketData = { ssh: { channel, side: "mac" } };
    return server.upgrade(req, { data }) ? undefined : text("Expected a WebSocket upgrade", 426);
  }

  private refusal(session: SshSession): Response | undefined {
    if (!session.publicKey) return text("Run the setup script first: this session has no key yet.", 409);
    if (!this.host.isConnected(session.deviceId)) return text("The Mac is offline or asleep right now. Try again in a moment.", 503);
    if (this.connections(session) >= MAX_CHANNELS) return text(`Too many connections at once (${MAX_CHANNELS}).`, 429);
    return undefined;
  }

  /** Accepts the session's one key, and answers with the line for known_hosts. */
  private async pair(session: SshSession, key: string): Promise<Response> {
    if (!PUBLIC_KEY.test(key)) return text("Send one ssh-ed25519 public key.", 400);
    const bare = key.split(" ").slice(0, 2).join(" ");
    if (session.publicKey && session.publicKey !== bare) {
      return text("This session is already paired with another computer. Open a new one with open_ssh_session.", 409);
    }
    if (!session.publicKey) {
      const device = this.host.device(session.deviceId);
      // Claimed before asking the Mac, so two keys racing can't both be accepted.
      session.publicKey = bare;
      const outcome = device && (await this.host.run(device, "ssh_authorize", { session: session.id, public_key: bare }));
      if (outcome?.status !== "ok") {
        session.publicKey = undefined;
        return text(outcome?.message ?? "The Mac is gone.", 502);
      }
      log(`session ${short(session.id)} paired`);
    }
    return text(`agent-utilities-mac ${session.hostKey}`);
  }

  // MARK: Connections

  private start(session: SshSession, agent: End): Channel {
    const channel: Channel = { id: randomBytes(18).toString("base64url"), session, agent, early: [], earlyBytes: 0 };
    this.channels.set(channel.id, channel);
    channel.timer = setTimeout(() => this.drop(channel, "The Mac didn't answer."), this.macTimeoutMs);
    if (!this.host.send(session.deviceId, { type: "ssh_connect", session: session.id, channel: channel.id })) {
      this.drop(channel, "The Mac is offline or asleep right now.");
    }
    return channel;
  }

  private polled(session: SshSession, channelId: string): PollEnd | undefined {
    const channel = this.channels.get(channelId);
    if (channel) return channel.session.id === session.id && channel.agent instanceof PollEnd ? channel.agent : undefined;
    // Closed, but the client may not have fetched the last bytes yet.
    return this.closing.get(channelId);
  }
  private readonly closing = new Map<string, PollEnd>();

  private fromAgent(channel: Channel, message: Uint8Array | string) {
    if (channel.mac) return typeof message === "string" ? channel.mac.text(message) : channel.mac.data(message);
    channel.early.push(message);
    channel.earlyBytes += message.length;
    if (channel.earlyBytes > WINDOW) this.drop(channel, "Too much data before the Mac answered.");
  }

  private drop(channel: Channel, reason: string) {
    if (!this.channels.delete(channel.id)) return;
    clearTimeout(channel.timer);
    if (channel.agent instanceof PollEnd) {
      this.closing.set(channel.id, channel.agent);
      setTimeout(() => this.closing.delete(channel.id), POLL_GONE_MS).unref?.();
    }
    channel.agent.close(reason);
    channel.mac?.close(reason);
  }

  readonly socket = {
    open: (ws: Socket) => {
      const ssh = ws.data.ssh!;
      const end = socketEnd(ws);
      if (ssh.side === "agent") {
        ssh.channel = this.start(ssh.session!, end);
        return;
      }
      const channel = ssh.channel!;
      if (channel.mac || !this.channels.has(channel.id)) return end.close("No connection is waiting.");
      clearTimeout(channel.timer);
      channel.mac = end;
      for (const message of channel.early.splice(0)) this.fromAgent(channel, message);
    },
    message: (ws: Socket, raw: string | Buffer) => {
      const { channel, side } = ws.data.ssh!;
      if (!channel || !this.channels.has(channel.id)) return;
      if (side === "agent") this.fromAgent(channel, raw);
      else if (typeof raw === "string") channel.agent.text(raw);
      else channel.agent.data(raw);
    },
    close: (ws: Socket) => {
      const { channel, side } = ws.data.ssh!;
      if (channel) this.drop(channel, side === "mac" ? "The Mac closed the connection." : "The client disconnected.");
    },
  };
}

function socketEnd(ws: Socket): End {
  return {
    data: (bytes) => void ws.sendBinary(bytes),
    text: (message) => void ws.sendText(message),
    // Close reasons are at most 123 bytes; everything sent before arrives first.
    close: (reason) => ws.close(1000, reason.slice(0, 120)),
  };
}

/**
 * The agent's end when it can't use a WebSocket: POSTs carry its bytes, long GETs bring the Mac's. Every request names
 * its place in the stream, so one that a proxy repeats, or whose answer got lost, changes nothing.
 */
export class PollEnd implements End {
  forward: (bytes: Uint8Array) => void = () => {};
  /** Tells the Mac how much the agent has fetched. */
  acknowledge: (total: number) => void = () => {};
  reason = "";
  private closed = false;
  private received = 0;
  private macReceived = 0;
  private outgoing: Uint8Array[] = [];
  /** Place in the Mac's stream of the first byte of `outgoing`. */
  private start = 0;
  private waiting = 0;
  private acknowledged = 0;
  private lastSeen = Date.now();
  private busy = 0;
  private waiters = new Set<() => void>();

  // From the Mac

  data(bytes: Uint8Array) {
    // The socket's buffer is reused after this call.
    this.outgoing.push(bytes.slice());
    this.waiting += bytes.length;
    this.wake();
  }

  text(message: string) {
    if (message.startsWith("ack:")) this.macReceived = Number(message.slice(4)) || this.macReceived;
    this.wake();
  }

  close(reason: string) {
    this.closed = true;
    this.reason = reason;
    this.wake();
  }

  // From the agent

  gone(now: number): boolean {
    return this.busy === 0 && now - this.lastSeen > POLL_GONE_MS;
  }

  /** Bytes at `at` in the agent's stream. Answers once the Mac has room for more; false when the connection is over. */
  async receive(at: number, bytes: Uint8Array): Promise<boolean> {
    return this.during(async () => {
      if (this.closed || !Number.isInteger(at) || at > this.received) return false;
      const fresh = bytes.subarray(this.received - at);
      if (fresh.length) {
        this.received += fresh.length;
        this.forward(fresh);
      }
      const deadline = Date.now() + POLL_MS;
      while (!this.closed && this.received - this.macReceived > WINDOW - MAX_POLL_BYTES && Date.now() < deadline) await this.change(deadline);
      return true;
    });
  }

  /** The Mac's bytes from `from` on (what came before has arrived). Empty after a quiet while, undefined at the end. */
  async take(from: number): Promise<Uint8Array | undefined> {
    return this.during(async () => {
      if (!Number.isInteger(from) || from < this.start || from > this.start + this.waiting) return undefined;
      while (this.outgoing.length && from >= this.start + this.outgoing[0]!.length) {
        const first = this.outgoing.shift()!;
        this.start += first.length;
        this.waiting -= first.length;
      }
      if (from - this.acknowledged >= ACK_EVERY) {
        this.acknowledged = from;
        this.acknowledge(from);
      }
      const deadline = Date.now() + POLL_MS;
      while (!this.closed && from === this.start + this.waiting && Date.now() < deadline) await this.change(deadline);
      if (from === this.start + this.waiting) return this.closed ? undefined : new Uint8Array();
      const parts: Uint8Array[] = [];
      let size = 0;
      for (const [index, part] of this.outgoing.entries()) {
        const piece = index === 0 ? part.subarray(from - this.start) : part;
        if (size && size + piece.length > MAX_POLL_BYTES) break;
        parts.push(piece);
        size += piece.length;
      }
      return Buffer.concat(parts);
    });
  }

  private async during<T>(work: () => Promise<T>): Promise<T> {
    this.busy++;
    try {
      return await work();
    } finally {
      this.busy--;
      this.lastSeen = Date.now();
    }
  }

  private wake() {
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
  }

  private change(deadline: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(deadline - Date.now(), 0));
      const waiters = this.waiters;
      function done() {
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      }
      waiters.add(done);
    });
  }
}
