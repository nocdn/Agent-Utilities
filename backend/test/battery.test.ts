import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { createMcpHandler } from "../src/mcp";

/** A phone whose app answers battery checks over its socket with `answer` (null: stays silent). */
function setup(answer: object | null, permissions: Record<string, unknown> = {}, battery?: object) {
  const dir = mkdtempSync(join(tmpdir(), "au-battery-"));
  const pushes: any[] = [];
  const asked: string[] = [];
  const apns = { send: async (_t: string, _e: string, payload: any, options: any) => (pushes.push({ payload, options }), { ok: true, status: 200 }) };
  const hub = new DeviceHub(dir, apns as any);
  const socket: any = {
    data: {},
    close() {},
    send(raw: string) {
      const message = JSON.parse(raw);
      if (message.type !== "command" || !answer) return;
      asked.push(message.command);
      queueMicrotask(() => hub.handleMessage({ type: "command_result", requestId: message.requestId, ...answer }));
    },
  };
  hub.handleMessage(
    { type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS" }, permissions, push: { token: "abc", environment: "sandbox" }, battery },
    socket,
  );
  const handler = createMcpHandler(hub, { defaultTimeoutMs: 5000, userResponseMs: 10_000, dataDir: dir } as Config);
  const call = async (name: string, args = {}) => {
    const response = await handler(
      new Request("http://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }),
      "http://x",
    );
    return ((await response.json()) as any).result;
  };
  return { call, pushes, asked };
}

test("a battery check asks the phone, then reuses the reading for a moment", async () => {
  const { call, asked, pushes } = setup({ ok: true, result: { level: 0.85, state: "charging", low_power_mode: false } });
  const live = (await call("get_battery_level")).structuredContent;
  expect(live).toMatchObject({ status: "ok", device: "iPhone", source: "live", battery_percent: 85, state: "charging", plugged_in: true, low_power_mode: false });
  expect((await call("get_battery_level")).structuredContent).toMatchObject({ source: "recent", battery_percent: 85 });
  expect(asked).toEqual(["get_battery_level"]);
  expect((await call("get_battery_level", { max_age_seconds: 0 })).structuredContent.source).toBe("live");
  expect(asked).toHaveLength(2);
  expect(pushes).toEqual([]);
});

test("a reused reading tells the owner only when they asked to hear about battery checks", async () => {
  const battery = { level: 0.4, state: "unplugged" };
  const quiet = setup(null, {}, battery);
  expect((await quiet.call("get_battery_level")).structuredContent).toMatchObject({ source: "recent", battery_percent: 40, plugged_in: false });
  expect(quiet.pushes).toEqual([]);
  const loud = setup(null, { notifyOnBatteryAccess: true }, battery);
  await loud.call("get_battery_level");
  expect(loud.pushes.map((p) => [p.payload.kind, p.options.collapseId])).toEqual([["battery_read", "receipt-battery-access"]]);
});

test("an unreachable phone gives its last known level; an old app and an unknown level are explained", async () => {
  const away = await setup(null, {}, { level: 0.1, state: "unplugged" }).call("get_battery_level", { max_age_seconds: 0 });
  expect(away.isError).toBeUndefined();
  expect(away.structuredContent).toMatchObject({ status: "timeout", last_known: { battery_percent: 10 } });
  const old = await setup({ ok: false, error: { code: "unknown_command", message: "?" } }).call("get_battery_level");
  expect(old.isError).toBe(true);
  expect(old.structuredContent.message).toContain("too old");
  const unknown = await setup({ ok: true, result: { level: -1, state: "unknown" } }).call("get_battery_level");
  expect(unknown.structuredContent).toMatchObject({ status: "error", code: "unknown" });
}, 30_000);

test("list_devices leaves the battery to get_battery_level", async () => {
  const { call } = setup(null, {}, { level: 0.4, state: "unplugged" });
  expect(JSON.stringify((await call("list_devices")).structuredContent)).not.toContain("battery");
});
