import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { DeviceHub } from "../src/devices";
import { macCommands, validateMacArgs } from "../src/macTools";

test("an iPhone without a capabilities list and a connected Mac serve different tools", () => {
  const hub = new DeviceHub(mkdtempSync(join(tmpdir(), "agent-utilities-")), null);
  hub.handleMessage({ type: "hello", device: { id: "phone", name: "Phone", platform: "iOS" } });
  hub.handleMessage({ type: "hello", device: { id: "mac", name: "Mac", platform: "macOS" },
    capabilities: macCommands.map(c => c.name) });
  for (const c of macCommands) {
    expect(hub.find(undefined, c.name)?.id).toBe("mac");
    expect(hub.find("phone", c.name)).toBeUndefined();
  }
  for (const tool of ["get_current_location","get_last_known_location","send_notification","create_reminders","get_steps"]) {
    expect(hub.find(undefined,tool)?.id).toBe("phone");
    expect(hub.find("mac",tool)).toBeUndefined();
  }
});

test("Mac commands reject missing selectors and invalid pagination", () => {
  expect(validateMacArgs("delete_note",{})).toBeDefined();
  expect(validateMacArgs("get_chat_messages",{chat_id:2,limit:-1})).toBeDefined();
  expect(validateMacArgs("search_messages",{direction:"sent",query:"hello",limit:25})).toBeUndefined();
});
