import { afterAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { DeviceRecord } from "../src/devices";
import { PollEnd, SshSessions, WINDOW, type SshSocketData } from "../src/ssh";

const HOST_KEY = `ssh-ed25519 ${"A".repeat(67)}h`;
const KEY = `ssh-ed25519 ${"A".repeat(67)}k`;
const CLIENT = join(import.meta.dir, "../src/connect.py");
const MAC = { id: "mac", name: "MacBook" } as DeviceRecord;
const stops: (() => void)[] = [];
afterAll(() => stops.forEach((stop) => stop()));

/**
 * The relay behind a real HTTP server, with a stand-in Mac that answers every connection itself: "echo" sends
 * everything back, "greet" says one thing and hangs up, "silent" never dials in.
 */
function setup(mode: "echo" | "greet" | "silent" = "echo", options: { noWebSocket?: boolean } = {}) {
  const commands: { command: string; params: any }[] = [];
  const state = { online: true, closes: 0, requests: 0, maxWaiting: 0 };
  const dial = (channel: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/device/ssh?channel=${channel}`);
    ws.binaryType = "arraybuffer";
    let got = 0, reported = 0, sent = 0, acked = 0;
    const queue: Uint8Array[] = [];
    const flush = () => {
      while (queue.length && sent - acked < WINDOW) {
        const next = queue.shift()!;
        sent += next.length;
        ws.send(next);
      }
    };
    ws.onopen = () => {
      if (mode === "greet") {
        ws.send(new TextEncoder().encode("hello from the mac"));
        ws.close();
      }
    };
    ws.onmessage = ({ data }) => {
      if (typeof data === "string") {
        if (data.startsWith("ack:")) acked = Number(data.slice(4));
        return flush();
      }
      got += data.byteLength;
      if (got - reported >= 256 * 1024) ws.send(`ack:${(reported = got)}`);
      for (let at = 0; at < data.byteLength; at += 65536) queue.push(new Uint8Array(data.slice(at, at + 65536)));
      flush();
      state.maxWaiting = Math.max(state.maxWaiting, sent - acked);
    };
    ws.onclose = () => state.closes++;
  };
  const ssh = new SshSessions(
    {
      device: (id) => (id === "mac" ? MAC : undefined),
      isConnected: () => state.online,
      run: async (_device, command, params) => {
        commands.push({ command, params });
        return { status: "ok", result: { user: "me", host_key: HOST_KEY }, deliveries: [], latencyMs: 0 };
      },
      send: (_id, message) => {
        if (!state.online) return false;
        if (mode !== "silent") queueMicrotask(() => dial(String(message.channel)));
        return true;
      },
    },
    600,
  );
  const server = Bun.serve<SshSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const url = new URL(req.url);
      state.requests++;
      if (url.pathname === "/device/ssh") return ssh.macFetch(req, url, server);
      // A proxy that doesn't pass WebSockets.
      if (options.noWebSocket && url.pathname.endsWith("/connect")) return new Response("<html>Bad request</html>", { status: 400 });
      return ssh.fetch(req, url, server, url.origin);
    },
    websocket: { ...ssh.socket, maxPayloadLength: 4 * 1024 * 1024 },
  });
  stops.push(() => (ssh.stop(), server.stop(true)));
  const open = async (paired = true) => {
    const result = await ssh.open(MAC, 60);
    if (!result.ok) throw new Error(result.message);
    const base = `http://127.0.0.1:${server.port}/ssh/${result.session.id}`;
    if (paired) expect((await fetch(`${base}/key`, { method: "POST", body: KEY })).status).toBe(200);
    return { session: result.session, base };
  };
  return { ssh, server, commands, state, open };
}

/** Runs the real client the way ssh does. */
function client(base: string, input: Uint8Array | "open", env: Record<string, string> = {}) {
  const process_ = Bun.spawn(["python3", CLIENT, base], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, ...env },
  });
  if (input !== "open") process_.stdin.write(input);
  return process_;
}

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

for (const [name, options, env] of [
  ["WebSocket", {}, {}],
  ["plain requests", {}, { MAC_SSH_TRANSPORT: "requests" }],
  ["plain requests, because a proxy refuses the WebSocket", { noWebSocket: true }, {}],
] as const) {
  test(`20 MB survive the round trip over ${name}, never more than the window on the way`, async () => {
    const { open, state } = setup("echo", options);
    const { base } = await open();
    const sent = randomBytes(20 * 1024 * 1024 + 12_345);
    const run = client(base, sent, env);
    const received: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of run.stdout) {
      received.push(chunk);
      size += chunk.length;
      if (size >= sent.length) break;
    }
    expect(size).toBe(sent.length);
    expect(sha(Buffer.concat(received))).toBe(sha(sent));
    expect(state.maxWaiting).toBeLessThanOrEqual(WINDOW + 65536);
    // ssh hangs up: the Mac's end closes too.
    run.stdin.end();
    expect(await run.exited).toBe(0);
    await Bun.sleep(200);
    expect(state.closes).toBe(1);
  }, 60_000);

  test(`a last message arrives before the end over ${name}`, async () => {
    const { open } = setup("greet", options);
    const { base } = await open();
    const run = client(base, "open", env);
    expect(await new Response(run.stdout).text()).toBe("hello from the mac");
    expect(await run.exited).toBe(0);
  }, 30_000);
}

test("the first key wins, the same one again is fine, and nothing connects before", async () => {
  const { open, commands } = setup();
  const { base, session } = await open(false);
  const early = client(base, "open");
  expect(await early.exited).toBe(1);
  expect(await new Response(early.stdout).text()).toContain("Run the setup script first");

  const pair = (key: string) => fetch(`${base}/key`, { method: "POST", body: key });
  expect((await pair("ssh-rsa AAAA")).status).toBe(400);
  expect((await pair(`${KEY}\n${KEY}`)).status).toBe(400);
  const [first, race] = await Promise.all([pair(`${KEY} agent`), pair(`ssh-ed25519 ${"B".repeat(68)}`)]);
  expect(await first.text()).toBe(`agent-utilities-mac ${HOST_KEY}\n`);
  expect(race.status).toBe(409);
  expect((await pair(KEY)).status).toBe(200);
  expect(commands.filter((c) => c.command === "ssh_authorize")).toEqual([{ command: "ssh_authorize", params: { session: session.id, public_key: KEY } }]);
});

test("the client explains itself when the Mac is away, doesn't answer or the session is over", async () => {
  const errorOf = async (base: string) => {
    const run = client(base, "open");
    const [code, message] = await Promise.all([run.exited, new Response(run.stdout).text()]);
    // Said the way an SSH server would, because that's what ssh shows.
    expect(message).toStartWith("SSH-2.0-AgentUtilities\r\n");
    return { code, message };
  };
  const away = setup();
  const one = await away.open();
  away.state.online = false;
  expect(await errorOf(one.base)).toMatchObject({ code: 1, message: expect.stringContaining("offline or asleep") });

  away.state.online = true;
  await away.ssh.close(one.session);
  expect((await errorOf(one.base)).message).toContain("has ended");
  expect(away.commands.at(-1)).toEqual({ command: "ssh_close", params: { session: one.session.id } });

  const silent = setup("silent");
  const two = await silent.open();
  expect(await errorOf(two.base)).toMatchObject({ code: 1, message: expect.stringContaining("The Mac didn't answer") });
  expect(silent.ssh.connections(two.session)).toBe(0);
}, 30_000);

test("time's up, the Mac ending it, or closing it cuts live connections", async () => {
  for (const end of ["expire", "mac", "close"] as const) {
    const { open, ssh } = setup();
    const { base, session } = await open();
    const run = client(base, new Uint8Array([1]));
    await run.stdout.getReader().read();
    expect(ssh.connections(session)).toBe(1);
    if (end === "expire") {
      session.expires = Date.now() - 1;
      (ssh as any).sweep();
    } else if (end === "mac") ssh.sync("mac", []);
    else await ssh.close(session);
    expect(await run.exited).toBe(0);
    expect(ssh.get(session.id)).toBeUndefined();
    expect((await fetch(`${base}/setup`)).status).toBe(404);
  }
}, 30_000);

test("after a server restart the Mac's report brings its sessions back", async () => {
  const before = setup();
  const { session } = await before.open();
  const after = setup();
  const report = { session: session.id, user: "me", host_key: HOST_KEY, public_key: KEY, expires_at_ms: session.expires };
  after.ssh.sync("mac", [report, { ...report, session: "../etc" }, { ...report, session: "x".repeat(32), host_key: "nope" }, { ...report, session: "y".repeat(32), expires_at_ms: 1 }]);
  expect(after.ssh.list().map((s) => s.id)).toEqual([session.id]);
  const run = client(`http://127.0.0.1:${after.server.port}/ssh/${session.id}`, new TextEncoder().encode("still here"));
  const { value } = await run.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toBe("still here");
  run.kill();
  // One that was closed here isn't brought back by a report that was already on its way.
  await before.ssh.close(session);
  before.ssh.sync("mac", [report]);
  expect(before.ssh.list()).toHaveLength(0);
  // A Mac that doesn't report sessions (older app, or an iPhone) changes nothing.
  after.ssh.sync("mac", undefined);
  expect(after.ssh.list()).toHaveLength(1);
});

test("ssh stopping the client ends the connection on the Mac too", async () => {
  for (const transport of ["websocket", "requests"]) {
    const { open, ssh } = setup();
    const { base, session } = await open();
    const run = client(base, new Uint8Array([1]), { MAC_SSH_TRANSPORT: transport });
    await run.stdout.getReader().read();
    run.kill("SIGHUP");
    await run.exited;
    await Bun.sleep(100);
    expect(ssh.connections(session)).toBe(0);
  }
}, 30_000);

test("repeated and lost requests don't repeat or lose bytes", async () => {
  const end = new PollEnd();
  const forwarded: number[] = [];
  end.forward = (bytes) => forwarded.push(...bytes);
  expect(await end.receive(0, new Uint8Array([1, 2, 3]))).toBe(true);
  expect(await end.receive(0, new Uint8Array([1, 2, 3]))).toBe(true); // the answer got lost, the client asks again
  expect(await end.receive(2, new Uint8Array([3, 4]))).toBe(true);
  expect(forwarded).toEqual([1, 2, 3, 4]);
  expect(await end.receive(9, new Uint8Array([1]))).toBe(false);

  end.data(new Uint8Array([5, 6, 7]));
  end.data(new Uint8Array([8]));
  expect([...(await end.take(0))!]).toEqual([5, 6, 7, 8]);
  expect([...(await end.take(0))!]).toEqual([5, 6, 7, 8]);
  expect([...(await end.take(2))!]).toEqual([7, 8]);
  end.close("bye");
  expect([...(await end.take(3))!]).toEqual([8]);
  expect(await end.take(4)).toBeUndefined();
});
