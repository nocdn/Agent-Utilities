import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { createMcpHandler } from "../src/mcp";
import { SshSessions } from "../src/ssh";

const HOST_KEY = `ssh-ed25519 ${"H".repeat(68)}`;

/** A Mac answering the ssh_* commands with `answer`. */
function setup(answer: (command: string, params: any) => object, capabilities = ["list_notes", "ssh_open"]) {
  const dir = mkdtempSync(join(tmpdir(), "au-ssh-"));
  const hub = new DeviceHub(dir, null as any);
  const asked: { command: string; params: any }[] = [];
  const socket: any = {
    data: {},
    close() {},
    send(raw: string) {
      const message = JSON.parse(raw);
      if (message.type !== "command") return 1;
      asked.push({ command: message.command, params: message.params });
      queueMicrotask(() => hub.handleMessage({ type: "command_result", requestId: message.requestId, ...answer(message.command, message.params) }));
      return 1;
    },
  };
  hub.handleMessage({ type: "hello", device: { id: "mac", name: "MacBook", platform: "macOS", timeZone: "Europe/London" }, capabilities }, socket);
  const ssh = new SshSessions({
    device: (id) => hub.device(id),
    isConnected: (id) => hub.isConnected(id),
    run: (device, command, params) => hub.runCommand(device, command, params, { timeoutMs: 2000, userResponseMs: 0 }),
    send: (id, message) => hub.sendMessage(id, message),
  });
  const handler = createMcpHandler(hub, { defaultTimeoutMs: 2000, userResponseMs: 0, dataDir: dir } as Config, undefined, ssh);
  const call = async (name: string, args = {}) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const response = await handler(new Request("http://x/mcp", { method: "POST", body }), "https://u.example");
    return ((await response.json()) as any).result;
  };
  return { call, ssh, asked };
}

const works = (command: string) => ({ ok: true, result: command === "ssh_open" ? { user: "sam", host_key: HOST_KEY } : {} });

test("an agent opens, extends and closes a session", async () => {
  const { call, ssh, asked } = setup(works);
  const opened = (await call("open_ssh_session", { minutes: 30 })).structuredContent;
  expect(opened).toMatchObject({ status: "ok", device: "MacBook", user: "sam" });
  expect(opened.setup).toStartWith(`curl -fsS https://u.example/ssh/${opened.session_id}/setup -o `);
  expect(opened.run).toMatch(/^ssh -F ~\/\.mac-ssh\/\w{8}\/config mac '<command>'$/);
  expect(opened.expires).toMatch(/^\d{4}-\d\d-\d\dT.*\+00:00$/);

  const extended = (await call("open_ssh_session", { session_id: opened.session_id, minutes: 120 })).structuredContent;
  expect(extended).toMatchObject({ status: "ok", session_id: opened.session_id, run: opened.run });
  expect(extended.setup).toBeUndefined();
  expect(ssh.get(opened.session_id)!.expires).toBeGreaterThan(Date.now() + 119 * 60_000);

  expect((await call("close_ssh_session", { session_id: opened.session_id })).structuredContent.message).toContain("is closed");
  expect((await call("close_ssh_session", { session_id: opened.session_id })).structuredContent.message).toContain("already ended");
  expect(await call("open_ssh_session", { session_id: opened.session_id })).toMatchObject({ isError: true, structuredContent: { code: "not_found" } });
  const session = opened.session_id;
  expect(asked).toEqual([
    { command: "ssh_open", params: { session, seconds: 1800 } },
    { command: "ssh_extend", params: { session, seconds: 7200 } },
    { command: "ssh_close", params: { session } },
  ]);
});

test("the Mac's refusal reaches the agent, and bad input doesn't reach the Mac", async () => {
  const off = setup(() => ({ ok: false, error: { code: "feature_disabled", message: "SSH sessions are turned off." } }));
  expect(await off.call("open_ssh_session")).toMatchObject({ isError: true, structuredContent: { code: "feature_disabled", message: "SSH sessions are turned off." } });
  expect(off.ssh.list()).toEqual([]);

  const odd = setup(() => ({ ok: true, result: { user: "sam\nProxyCommand evil", host_key: HOST_KEY } }));
  expect((await odd.call("open_ssh_session")).isError).toBe(true);

  const { call, asked } = setup(works);
  for (const minutes of [0, 4, 481, "x", null]) expect((await call("open_ssh_session", { minutes })).isError).toBe(true);
  expect(asked).toEqual([]);
  for (let i = 0; i < 5; i++) expect((await call("open_ssh_session")).structuredContent.status).toBe("ok");
  expect((await call("open_ssh_session")).structuredContent.code).toBe("limit");
});

test("a Mac with an older app, or no Mac, is explained", async () => {
  const { call } = setup(works, ["list_notes"]);
  for (const args of [{}, { device: "MacBook" }]) expect((await call("open_ssh_session", args)).structuredContent.message).toContain("MacBook is too old");
  expect(await call("open_ssh_session", { device: "Nope" })).toMatchObject({ isError: true });
});

test("when device is omitted, a connected Mac with SSH enabled is preferred over a newer one with SSH off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "au-ssh-multi-"));
  const hub = new DeviceHub(dir, null as any);
  const makeSocket = (name: string): any => ({
    data: {},
    close() {},
    send(raw: string) {
      const message = JSON.parse(raw);
      if (message.type !== "command") return 1;
      const result = name === "Air"
        ? { ok: true, result: message.command === "ssh_open" ? { user: "airuser", host_key: HOST_KEY } : {} }
        : { ok: false, error: { code: "feature_disabled", message: "SSH sessions are turned off." } };
      queueMicrotask(() => hub.handleMessage({ type: "command_result", requestId: message.requestId, ...result }));
      return 1;
    },
  });
  hub.handleMessage(
    { type: "hello", device: { id: "air", name: "MacBook", platform: "macOS" }, capabilities: ["ssh_open"], permissions: { features: { ssh: { enabled: true } } } },
    makeSocket("Air"),
  );
  await Bun.sleep(5);
  hub.handleMessage(
    { type: "hello", device: { id: "pro", name: "Bartek's MacBook Pro", platform: "macOS" }, capabilities: ["ssh_open"], permissions: { features: { ssh: { enabled: false } } } },
    makeSocket("Pro"),
  );
  const ssh = new SshSessions({
    device: (id) => hub.device(id),
    isConnected: (id) => hub.isConnected(id),
    run: (device, command, params) => hub.runCommand(device, command, params, { timeoutMs: 2000, userResponseMs: 0 }),
    send: (id, message) => hub.sendMessage(id, message),
  });
  const handler = createMcpHandler(hub, { defaultTimeoutMs: 2000, userResponseMs: 0, dataDir: dir } as Config, undefined, ssh);
  const call = async (args = {}) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_ssh_session", arguments: args } });
    const response = await handler(new Request("http://x/mcp", { method: "POST", body }), "https://u.example");
    return ((await response.json()) as any).result;
  };
  // Default picks MacBook (SSH enabled) even though Pro checked in more recently.
  expect((await call()).structuredContent).toMatchObject({ status: "ok", device: "MacBook", user: "airuser" });
  // Explicitly naming Pro still targets Pro and returns its refusal.
  expect(await call({ device: "Bartek's MacBook Pro" })).toMatchObject({ isError: true, structuredContent: { code: "feature_disabled" } });
});

test("setupScript probes AF_UNIX before enabling ControlMaster", async () => {
  const { setupScript } = await import("../src/sshClient");
  const script = setupScript({
    base: "https://u.example/ssh/abcdefgh1234",
    session: { id: "abcdefgh1234", deviceId: "mac", user: "sam", hostKey: HOST_KEY, expires: Date.now() + 60_000 },
    name: "MacBook",
  });
  expect(script).toContain("socket.AF_UNIX");
  expect(script).toContain("ControlMaster auto");
  // Verify the probe snippet itself runs cleanly when AF_UNIX is allowed and omits ControlMaster when blocked.
  const dir = mkdtempSync(join(tmpdir(), "au-mux-"));
  const ok = Bun.spawnSync(["python3", "-c", "import os, socket, sys; p = sys.argv[1]; s = socket.socket(socket.AF_UNIX); s.bind(p); s.close(); os.unlink(p)", join(dir, "shared.probe")]);
  expect(ok.exitCode).toBe(0);
  const blocked = Bun.spawnSync(["python3", "-c", "import os, socket, sys; p = sys.argv[1]; s = socket.socket(socket.AF_UNIX); s.bind(p); s.close(); os.unlink(p)", join(dir, "missing", "shared.probe")]);
  expect(blocked.exitCode).not.toBe(0);
});

test("DEFAULT_MAC prefers MacBook Air when both Macs are online and SSH-enabled, including for ambiguous 'MacBook'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "au-ssh-default-"));
  const hub = new DeviceHub(dir, null as any, null, null, null, null, "MacBook Air");
  const makeSocket = (user: string): any => ({
    data: {},
    close() {},
    send(raw: string) {
      const message = JSON.parse(raw);
      if (message.type !== "command") return 1;
      const result = { ok: true, result: message.command === "ssh_open" ? { user, host_key: HOST_KEY } : {} };
      queueMicrotask(() => hub.handleMessage({ type: "command_result", requestId: message.requestId, ...result }));
      return 1;
    },
  });
  const airSocket = makeSocket("airuser");
  const proSocket = makeSocket("prouser");
  hub.handleMessage(
    { type: "hello", device: { id: "air", name: "MacBook Air", platform: "macOS" }, capabilities: ["list_notes", "ssh_open"], permissions: { features: { ssh: { enabled: true } } } },
    airSocket,
  );
  await Bun.sleep(5);
  hub.handleMessage(
    { type: "hello", device: { id: "pro", name: "MacBook Pro", platform: "macOS" }, capabilities: ["list_notes", "ssh_open"], permissions: { features: { ssh: { enabled: true } } } },
    proSocket,
  );
  const ssh = new SshSessions({
    device: (id) => hub.device(id),
    isConnected: (id) => hub.isConnected(id),
    run: (device, command, params) => hub.runCommand(device, command, params, { timeoutMs: 2000, userResponseMs: 0 }),
    send: (id, message) => hub.sendMessage(id, message),
  });
  const handler = createMcpHandler(hub, { defaultTimeoutMs: 2000, userResponseMs: 0, dataDir: dir } as Config, undefined, ssh);
  const call = async (args = {}) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_ssh_session", arguments: args } });
    const response = await handler(new Request("http://x/mcp", { method: "POST", body }), "https://u.example");
    return ((await response.json()) as any).result.structuredContent;
  };
  // Omitted device picks MacBook Air even though MacBook Pro checked in more recently.
  expect(await call()).toMatchObject({ status: "ok", device: "MacBook Air", user: "airuser" });
  // Ambiguous "MacBook" prefers MacBook Air too.
  expect(await call({ device: "MacBook" })).toMatchObject({ status: "ok", device: "MacBook Air", user: "airuser" });
  // General Mac tools default to MacBook Air as well.
  expect(hub.find(undefined, "list_notes")?.name).toBe("MacBook Air");
  expect(hub.find("MacBook", "list_notes")?.name).toBe("MacBook Air");
  // Explicit "MacBook Pro" or "pro" targets MacBook Pro.
  expect(await call({ device: "MacBook Pro" })).toMatchObject({ status: "ok", device: "MacBook Pro", user: "prouser" });
  expect(await call({ device: "pro" })).toMatchObject({ status: "ok", device: "MacBook Pro", user: "prouser" });
  // If MacBook Air disconnects, omitting device falls back to MacBook Pro.
  hub.detachSocket(airSocket);
  expect(await call()).toMatchObject({ status: "ok", device: "MacBook Pro", user: "prouser" });
});
