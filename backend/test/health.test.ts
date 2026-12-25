import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { compactJson, healthCommands, orderFields } from "../src/healthTools";
import { createMcpHandler } from "../src/mcp";

const NAMES = healthCommands.map((command) => command.name);

/** An iPhone whose app answers over its socket. `old`: a build from before Health, which reports no capabilities. */
function setup(answer: (command: string, params: any, id: string, hub: DeviceHub) => object | null, { old = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "au-health-"));
  const pushes: any[] = [];
  const asked: { command: string; params: any }[] = [];
  const apns = { send: async (_t: string, _e: string, payload: any, options: any) => (pushes.push({ payload, options }), { ok: true, status: 200 }) };
  const hub = new DeviceHub(dir, apns as any);
  const socket: any = {
    data: {},
    close() {},
    send(raw: string) {
      const message = JSON.parse(raw);
      if (message.type !== "command") return;
      asked.push({ command: message.command, params: message.params });
      queueMicrotask(() => {
        const reply = answer(message.command, message.params, message.requestId, hub);
        if (reply) hub.handleMessage({ type: "command_result", requestId: message.requestId, ...reply });
      });
    },
  };
  hub.handleMessage(
    { type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS" }, permissions: {}, push: { token: "abc", environment: "sandbox" }, ...(old ? {} : { capabilities: ["list_reminders", ...NAMES] }) },
    socket,
  );
  const handler = createMcpHandler(hub, { defaultTimeoutMs: 5000, userResponseMs: 10_000, dataDir: dir } as Config);
  const rpc = async (method: string, params: object) =>
    ((await (await handler(new Request("http://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), "http://x")).json()) as any).result;
  return { call: (name: string, args = {}) => rpc("tools/call", { name, arguments: args }), rpc, pushes, asked, dir, hub };
}

test("health questions go to the phone as asked, and the answer comes back compact", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => [`2026-12-${i}`, 60 + i, 50, 90]);
  const { call, asked } = setup(() => ({ ok: true, result: { results: [{ type: "heart_rate", columns: ["time", "avg", "min", "max"], rows }] } }));
  const params = { types: ["heart_rate"], days: 40, bucket: "day" };
  const result = await call("query_health_data", { ...params, device: "iphone" });
  expect(asked).toEqual([{ command: "query_health_data", params }]);
  expect(result.structuredContent).toMatchObject({ status: "ok", device: "iPhone", results: [{ type: "heart_rate" }] });
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  // One line per row, not one per number.
  expect(result.content[0].text.split("\n").length).toBeLessThan(60);
});

test("every health tool is listed as read-only and runs on a phone that reports it", async () => {
  const { call, rpc, asked } = setup(() => ({ ok: true, result: { days: [] } }));
  const tools = (await rpc("tools/list", {})).tools.filter((tool: any) => NAMES.includes(tool.name));
  expect(tools).toHaveLength(7);
  for (const tool of tools) expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  for (const name of NAMES) expect((await call(name, name === "query_health_data" ? { types: ["steps"] } : {})).structuredContent.status).toBe("ok");
  expect(asked.map((request) => request.command)).toEqual(NAMES);
});

test("a phone without the update is told apart from no phone, and keeps its other tools", async () => {
  const { call, asked } = setup(() => ({ ok: true, result: { reminders: [] } }), { old: true });
  const result = await call("get_sleep");
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ code: "update_needed", device: "iPhone" });
  expect((await call("list_reminders")).structuredContent.status).toBe("ok");
  expect(asked.map((request) => request.command)).toEqual(["list_reminders"]);
});

test("a new phone still has the tools every phone has, and none of the Mac's", async () => {
  const { hub } = setup(() => null);
  const phone = hub.list()[0]!;
  for (const tool of ["get_battery_level", "get_current_location", "send_notification", "create_place_trigger"]) expect(hub.supports(phone, tool)).toBe(true);
  for (const tool of ["ssh_open", "list_notes", "no_such_tool"]) expect(hub.supports(phone, tool)).toBe(false);
});

test("a locked phone says so, and answers the same request once it's unlocked", async () => {
  const locked = await setup(() => ({ ok: false, error: { code: "locked", message: "Health data can't be read while the iPhone is locked." } })).call("get_sleep");
  expect(locked.structuredContent).toMatchObject({ status: "error", code: "locked" });

  const { call } = setup((_command, _params, requestId, hub) => {
    hub.handleMessage({ type: "request_state", requestId, state: "awaiting_user", message: "Health data can't be read while the iPhone is locked.", deviceId: "phone" });
    setTimeout(() => hub.handleMessage({ type: "command_result", requestId, ok: true, result: { nights: [] }, deviceId: "phone" }), 300);
    return null;
  });
  expect((await call("get_sleep")).structuredContent).toMatchObject({ status: "ok", nights: [] });
});

test("unlocking the phone after the agent stopped waiting sends nothing", async () => {
  const { hub } = setup((command, _params, requestId, hub) => {
    const code = command === "get_sleep" ? "locked" : "permission_needed";
    hub.handleMessage({ type: "request_state", requestId, state: "awaiting_user", code, message: "Waiting.", deviceId: "phone" });
    return null;
  });
  const options = { timeoutMs: 20, userResponseMs: 40, readOnly: true };
  expect(await hub.runCommand(hub.list()[0]!, "get_sleep", {}, options)).toMatchObject({ code: "awaiting_user" });
  expect(hub.pendingFor("phone")).toEqual([]);
  // A permission the owner still has to allow keeps its request, so tapping the notification can ask for it.
  await hub.runCommand(hub.list()[0]!, "list_reminders", {}, options);
  expect(hub.pendingFor("phone")).toMatchObject([{ command: "list_reminders" }]);
});

test("mistyped fields are caught here, and an answer too long for an agent is refused", async () => {
  const { call, asked } = setup(() => ({ ok: true, result: { rows: "x".repeat(400_000) } }));
  expect((await call("get_workouts", { sport: "running" })).structuredContent).toMatchObject({ code: "invalid", message: expect.stringContaining("activity") });
  expect(asked).toEqual([]);
  const long = await call("get_workouts");
  expect(long.structuredContent.code).toBe("too_long");
  expect(JSON.stringify(long).length).toBeLessThan(1000);
});

test("neither the question nor the answer is logged or stored", async () => {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...parts) => void lines.push(parts.join(" ")));
  try {
    const { call, dir, hub } = setup(() => ({ ok: true, result: { results: [{ type: "phq9", records: [{ score: 77123 }] }] } }));
    await call("query_health_data", { types: ["phq9"], start: "2026-01-02" });
    hub.handleMessage({ type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS" }, capabilities: NAMES });
    await Bun.sleep(1500);
    expect(lines.join("\n")).toContain("tools/call query_health_data types,start");
    const stored = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => readFileSync(join(dir, name), "utf8"));
    for (const text of [lines.join("\n"), ...stored]) {
      expect(text).not.toContain("phq9");
      expect(text).not.toContain("77123");
    }
  } finally {
    log.mockRestore();
  }
});

test("compact JSON reads back the same", () => {
  const value = { a: [], b: {}, c: null, d: [[1, "x", null], [2, "ÿ", 3.5]], e: { f: [{ g: 1 }, { h: ["a".repeat(120), "b"] }] }, i: "line\nbreak" };
  expect(JSON.parse(compactJson(value))).toEqual(value);
});

test("fields come in a readable order, whatever order the phone sent", () => {
  const sent = { rows: [[1]], note: "n", max: 9, zone_minutes: { b: 1, a: 2 }, columns: ["x"], avg: 5, end: "2", start: "1", type: "steps" };
  expect(Object.keys(orderFields(sent) as object)).toEqual(["type", "start", "end", "avg", "max", "zone_minutes", "columns", "rows", "note"]);
  expect(orderFields(sent)).toEqual(sent);
});
