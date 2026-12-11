import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { LocationHistory } from "../src/history";
import { createMcpHandler } from "../src/mcp";

function setup(permissions: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "au-receipts-"));
  const pushes: any[] = [];
  const apns = { send: async (_t: string, _e: string, payload: any, options: any) => (pushes.push({ payload, options }), { ok: true, status: 200 }) };
  const hub = new DeviceHub(dir, apns as any, LocationHistory.open(dir, 0));
  hub.handleMessage({
    type: "hello",
    device: { id: "phone", name: "iPhone", platform: "iOS", timeZone: "Europe/London" },
    permissions: { sharingEnabled: true, historyEnabled: true, ...permissions },
    push: { token: "abc", environment: "sandbox" },
  });
  hub.handleMessage({ type: "location", deviceId: "phone", source: "update", location: { latitude: 51.5, longitude: -0.12, timestamp: new Date().toISOString() } });
  const handler = createMcpHandler(hub, { defaultTimeoutMs: 5000, userResponseMs: 10_000, dataDir: dir } as Config);
  const call = async (name: string, args = {}) => {
    const response = await handler(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      "http://x",
    );
    return ((await response.json()) as any).result.structuredContent;
  };
  return { pushes, call };
}

const READS: [string, object][] = [["get_last_known_location", {}], ["get_location_history", { range: "today" }], ["get_current_location", { max_age_seconds: 600 }]];

test("reading the location is silent unless the owner turned receipts on", async () => {
  for (const permissions of [{}, { notifyOnLocationAccess: false }]) {
    const { pushes, call } = setup(permissions);
    for (const [name, args] of READS) expect((await call(name, args)).status).toBe("ok");
    expect(pushes).toEqual([]);
  }
});

test("with receipts on, every stored-location read tells the owner", async () => {
  const { pushes, call } = setup({ notifyOnLocationAccess: true });
  for (const [name, args] of READS) await call(name, args);
  expect(pushes.map((p) => p.payload.kind)).toEqual(["location_read", "location_read", "location_read"]);
  expect(pushes[1].payload.aps.alert.body).toContain("location history");
});

test("location request alerts can be turned off; the silent wake-up still goes out", async () => {
  const kinds = async (permissions: object) => {
    const { pushes, call } = setup(permissions as any);
    await call("get_current_location", { timeout_seconds: 7 });
    return pushes.map((p) => p.options.pushType);
  };
  const [on, off] = await Promise.all([kinds({}), kinds({ notifyOnLocationRequest: false })]);
  expect(on).toEqual(["background", "alert"]);
  expect(off).toEqual(["background"]);
}, 40_000);
