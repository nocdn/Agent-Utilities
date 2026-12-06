import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceHub } from "../src/devices";
import { createMcpHandler } from "../src/mcp";
import { deviceToolTimeoutMs, prefixToolNames, sanitizeToolsets, toolOutput } from "../src/deviceTools";
import type { Config } from "../src/config";

const config = { defaultTimeoutMs: 30_000, userResponseMs: 30_000 } as Config;

const browserToolset = {
  prefix: "browser_",
  source: "OpenCode Browse",
  version: "0.3.1",
  instructions: "Call `snapshot` before acting; pass the `tab` to `click`.",
  tools: [
    {
      name: "snapshot",
      description: "A compact outline of the page.",
      inputSchema: { type: "object", properties: { tab: { type: ["integer", "string"] } }, additionalProperties: false },
    },
    {
      name: "screenshot",
      description: "Capture the viewport.",
      inputSchema: { type: "object", properties: { tab: { type: ["integer", "string"] } } },
    },
    { name: "click", description: "Click a ref.", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object" } },
  ],
};

function setup() {
  const hub = new DeviceHub(mkdtempSync(join(tmpdir(), "agent-utilities-")), null);
  const sent: any[] = [];
  const socket: any = { data: {}, send: (text: string) => sent.push(JSON.parse(text)), close: () => {} };
  hub.handleMessage(
    { type: "hello", device: { id: "mac", name: "MacBook", platform: "macOS" }, capabilities: ["browser_snapshot", "browser_screenshot", "browser_click"], toolsets: [browserToolset] },
    socket,
  );
  const mcp = createMcpHandler(hub, config);
  const rpc = async (method: string, params: unknown = {}) => {
    const response = await mcp(new Request("http://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
    return ((await response.json()) as any).result;
  };
  return { hub, sent, socket, rpc };
}

test("malformed toolsets and tools are dropped", () => {
  const clean = sanitizeToolsets([
    { prefix: "Bad Prefix", tools: [] },
    { prefix: "browser_", source: "x", tools: [{ name: "ok", inputSchema: { type: "object" } }, { name: "No Caps", inputSchema: {} }, { name: "noschema" }] },
    "nonsense",
  ]);
  expect(clean.length).toBe(1);
  expect(clean[0].tools.map((t) => t.name)).toEqual(["ok"]);
  expect(sanitizeToolsets(undefined)).toEqual([]);
});

test("declared tools are listed with their prefix, a device property and the toolset's notes", async () => {
  const { rpc } = setup();
  const { tools } = await rpc("tools/list");
  const snapshot = tools.find((t: any) => t.name === "browser_snapshot");
  expect(snapshot.title).toBe("Browser: snapshot");
  expect(snapshot.inputSchema.properties.device).toBeDefined();
  expect(snapshot.inputSchema.properties.tab).toBeDefined();
  expect(snapshot.annotations.readOnlyHint).toBe(true);
  expect(tools.find((t: any) => t.name === "browser_click").outputSchema).toEqual({ type: "object" });
  expect(tools.find((t: any) => t.name === "list_devices")).toBeDefined();
  const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
  expect(init.instructions).toContain("`browser_snapshot`");
  expect(init.instructions).toContain("`tab`");
  expect(init.instructions).toContain("browser_* tools are run by MacBook");
});

test("a call reaches the device and its text and image content come back unchanged", async () => {
  const { hub, sent, socket, rpc } = setup();
  const call = rpc("tools/call", { name: "browser_screenshot", arguments: { tab: 7, device: "MacBook" } });
  await Bun.sleep(10);
  const command = sent.find((m) => m.type === "command");
  expect(command.command).toBe("browser_screenshot");
  expect(command.params).toEqual({ tab: 7 });
  hub.handleMessage(
    {
      type: "command_result",
      requestId: command.requestId,
      ok: true,
      result: { content: [{ type: "text", text: "tab 7" }, { type: "image", data: "aGk=", mimeType: "image/png" }, { type: "bogus" }] },
    },
    socket,
  );
  const result = await call;
  expect(result.content).toEqual([
    { type: "text", text: "tab 7" },
    { type: "image", data: "aGk=", mimeType: "image/png" },
  ]);
  expect(result.isError).toBeUndefined();
});

test("browser tools of a device that stopped offering them explain why", async () => {
  const { hub, rpc } = setup();
  hub.handleMessage({ type: "status", device: { id: "mac" }, toolsets: [] });
  const { tools } = await rpc("tools/list");
  expect(tools.some((t: any) => t.name.startsWith("browser_"))).toBe(false);
  const result = await rpc("tools/call", { name: "browser_snapshot", arguments: {} });
  expect(result.isError).toBe(true);
  expect(result.structuredContent.code).toBe("feature_disabled");
});

test("a hello without the field keeps the toolsets, an older iPhone build keeps none", () => {
  const { hub } = setup();
  hub.handleMessage({ type: "status", device: { id: "mac" } });
  expect(hub.toolsets().length).toBe(1);
  hub.handleMessage({ type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS" } });
  expect(hub.toolsets().map((t) => t.device.id)).toEqual(["mac"]);
});

test("waits cover the device's own limits, within 90 s and 15 minutes", () => {
  expect(deviceToolTimeoutMs("snapshot", {})).toBe(90_000);
  expect(deviceToolTimeoutMs("navigate", { timeout: 120_000 })).toBe(150_000);
  expect(deviceToolTimeoutMs("handoff", {})).toBe(630_000);
  expect(deviceToolTimeoutMs("handoff", { timeoutSeconds: 60 })).toBe(90_000);
  expect(deviceToolTimeoutMs("execute", {})).toBe(90_000);
  expect(deviceToolTimeoutMs("execute", { timeoutMs: 0 })).toBe(900_000);
  expect(deviceToolTimeoutMs("wait_for", { ms: 50_000, timeout: 40_000 })).toBe(120_000);
  expect(deviceToolTimeoutMs("execute", { timeoutMs: 10 ** 9 })).toBe(900_000);
});

test("only backticked tool names get the prefix, and odd replies become text", () => {
  const toolset = sanitizeToolsets([browserToolset])[0];
  expect(prefixToolNames("Use `click` on the `tab`; click again.", toolset)).toBe("Use `browser_click` on the `tab`; click again.");
  expect(toolOutput({ hello: 1 }).content[0].text).toContain("hello");
  expect(toolOutput({ content: [], isError: true })).toEqual({ content: [{ type: "text", text: "(no output)" }], isError: true });
});
