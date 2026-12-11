import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BatteryTriggers, batteryPercent, checkDelay } from "../src/batteryTriggers";
import type { Config } from "../src/config";
import { DeviceHub, type BatteryReading } from "../src/devices";
import { createMcpHandler } from "../src/mcp";
import { DELIVERY_GIVE_UP_MS, type EventsConfig } from "../src/outbox";
import { PlaceTriggers } from "../src/places";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 11, 9, 0);
const EVENTS: EventsConfig = { webhookUrl: "https://hooks.example/api/webhooks/app/sub", webhookSecret: "whsec_test", eventName: "agent-utilities.trigger.fired" };

function fakeWebhook() {
  const received: any[] = [];
  let status = 200;
  const send = (async (_url: string, init: RequestInit) => {
    received.push(JSON.parse(String(init.body)));
    return new Response("", { status });
  }) as unknown as typeof fetch;
  return { received, send, fail: (code: number) => (status = code) };
}

/** A phone with a battery that tests set or drain; `answers` false: switched off. */
function setup() {
  const webhook = fakeWebhook();
  const places = new PlaceTriggers(join(mkdtempSync(join(tmpdir(), "au-bt-")), "triggers.sqlite"), EVENTS, webhook.send);
  const store = new BatteryTriggers(places.db, places.outbox);
  const notified: { title: string; body: string; thread: string }[] = [];
  places.attach({
    device: () => undefined,
    notify: async (_id, title, body, thread) => (notified.push({ title, body, thread }), true),
  });
  const phone = { percent: 100, state: "unplugged", answers: true, checks: [] as number[] };
  const device: { name: string; timeZone: string; battery?: BatteryReading; batteryAt?: string } = { name: "iPhone", timeZone: "Europe/London" };
  const clock = { now: T0 };
  const report = () => {
    // iOS's 5% steps.
    device.battery = { level: (Math.round(phone.percent / 5) * 5) / 100, state: phone.state };
    device.batteryAt = new Date(clock.now).toISOString();
    store.noteReading("phone", device.battery, clock.now);
  };
  store.attach({
    device: () => device,
    check: async () => {
      phone.checks.push(clock.now);
      if (phone.answers) report();
      return phone.answers;
    },
  });
  /** Lets time pass a minute at a time, the battery draining by `perHour`, until it's over or an event arrived. */
  const pass = async (ms: number, perHour: number, stopOnEvent = false) => {
    const end = clock.now + ms;
    const events = webhook.received.length;
    while (clock.now < end && !(stopOnEvent && webhook.received.length > events)) {
      clock.now += MIN;
      phone.percent = Math.min(100, Math.max(0, phone.percent - perHour / 60));
      await store.tick(clock.now);
      await places.deliverDue(clock.now);
    }
  };
  const set = (percent: number, state = "unplugged") => {
    Object.assign(phone, { percent, state });
    report();
    return places.deliverDue(clock.now);
  };
  return { store, places, webhook, notified, phone, clock, pass, set };
}

test("checks are rare far from the level, at least 10 minutes apart near it, and slower when idle or plugged in", () => {
  expect(checkDelay(85, 0, false)).toBe(85 * MIN);
  expect(checkDelay(5, 0, false)).toBe(10 * MIN);
  expect(checkDelay(5, HOUR, false)).toBe(15 * MIN);
  expect(checkDelay(5, 10 * HOUR, false)).toBe(20 * MIN);
  expect(checkDelay(5, 0, true)).toBe(30 * MIN);
  expect(checkDelay(85, 0, true)).toBe(85 * MIN);
  expect(batteryPercent({ level: -1 })).toBeUndefined();
  expect(batteryPercent({ level: 0.15 })).toBe(15);
});

test("a day's drain fires once at the level, soon after it's reached and with few checks", async () => {
  const { store, webhook, phone, pass, set, clock } = setup();
  await set(100);
  const trigger = store.createTrigger("phone", { percent: 15, note: "Text Sam: my phone is nearly dead" }, clock.now);
  await pass(DAY, 6, true);
  expect(webhook.received).toHaveLength(1);
  expect(webhook.received[0]).toMatchObject({
    trigger: trigger.id,
    kind: "battery",
    data: { trigger_id: trigger.id, kind: "battery", battery_percent: 15, trigger_percent: 15, plugged_in: false, note: "Text Sam: my phone is nearly dead", repeat: false, test: false, device: "iPhone", time_zone: "Europe/London" },
  });
  expect(webhook.received[0].place).toBeUndefined();
  expect(webhook.received[0].data.summary).toContain("battery was at 15%");
  expect(phone.percent).toBeGreaterThan(16);
  expect(phone.checks.length).toBeLessThan(35);
  expect(store.trigger("phone", trigger.id)).toMatchObject({ status: "done", firedCount: 1 });

  // Done: the phone is left alone from here on.
  const checks = phone.checks.length;
  await pass(DAY, 1);
  expect(phone.checks).toHaveLength(checks);
  expect(webhook.received).toHaveLength(1);
});

test("a fast drain is still caught near the level, also after hours of sitting idle", async () => {
  const fast = setup();
  await fast.set(100);
  fast.store.createTrigger("phone", { percent: 15 }, fast.clock.now);
  await fast.pass(DAY, 40, true);
  expect(fast.phone.percent).toBeGreaterThan(8);

  const idle = setup();
  await idle.set(21);
  idle.store.createTrigger("phone", { percent: 15 }, idle.clock.now);
  await idle.pass(6 * HOUR, 0);
  expect(idle.phone.checks.length).toBeLessThan(25);
  await idle.pass(DAY, 30, true);
  expect(idle.webhook.received).toHaveLength(1);
  expect(idle.phone.percent).toBeGreaterThan(5);
});

test("nothing is checked without a trigger, and readings that arrive anyway push checks back or fire", async () => {
  const { store, webhook, phone, pass, set, clock } = setup();
  await set(40);
  await pass(3 * HOUR, 0);
  expect(phone.checks).toEqual([]);

  store.createTrigger("phone", { percent: 15 }, clock.now);
  await pass(1 * MIN, 0);
  phone.checks.length = 0;
  for (let i = 0; i < 6; i++) {
    await set(40); // the app keeps saying hello on its own
    await pass(20 * MIN, 0);
  }
  expect(phone.checks).toEqual([]);
  await set(10);
  expect(webhook.received.map((e) => e.data.battery_percent)).toEqual([10]);
});

test("a repeating trigger fires once per drop, not again after a short top-up", async () => {
  const { store, webhook, set, clock } = setup();
  await set(10);
  // Already low: the first event is the next drop.
  const trigger = store.createTrigger("phone", { percent: 15, repeat: true }, clock.now);
  expect(trigger.armed).toBe(false);
  await set(10);
  expect(webhook.received).toHaveLength(0);
  await set(80, "charging");
  for (const percent of [20, 15, 10, 20, 15]) await set(percent);
  expect(webhook.received).toHaveLength(1);
  await set(25, "charging");
  await set(15);
  expect(webhook.received).toHaveLength(2);
  expect(store.trigger("phone", trigger.id)).toMatchObject({ status: "active", firedCount: 2 });
});

test("an unreachable phone is asked less and less; the trigger fires when it's back", async () => {
  const { store, webhook, phone, clock, pass, set } = setup();
  await set(20);
  store.createTrigger("phone", { percent: 15 }, clock.now);
  phone.answers = false;
  await pass(6 * HOUR, 2);
  const gaps = phone.checks.slice(1).map((t, i) => Math.round((t - phone.checks[i]!) / MIN));
  expect(gaps.slice(0, 4)).toEqual([10, 20, 40, 60]);
  expect(Math.max(...gaps)).toBe(60);
  expect(webhook.received).toHaveLength(0);
  await set(5);
  expect(webhook.received).toHaveLength(1);
});

test("cancelled and expired triggers never fire", async () => {
  const { store, webhook, clock, pass, set, phone } = setup();
  await set(30);
  const cancelled = store.createTrigger("phone", { percent: 15 }, clock.now);
  expect(store.cancelTrigger("phone", cancelled.id)!.status).toBe("cancelled");
  expect(store.cancelTrigger("phone", "trg_nope")).toBeUndefined();
  const expired = store.createTrigger("phone", { percent: 15, expires: clock.now + HOUR }, clock.now);
  await pass(2 * HOUR, 0);
  expect(store.trigger("phone", expired.id)!.status).toBe("expired");
  expect(store.triggers("phone")).toEqual([]);
  phone.checks.length = 0;
  await pass(DAY, 5);
  await set(5);
  expect(phone.checks).toEqual([]);
  expect(webhook.received).toEqual([]);
});

test("a test event is sent once, even when the background run comes along meanwhile", async () => {
  const { store, places, webhook, clock, set } = setup();
  await set(50);
  const trigger = store.createTrigger("phone", { percent: 15 }, clock.now);
  const sending = store.testTrigger("phone", trigger.id, clock.now);
  await places.deliverDue(clock.now);
  expect((await sending).ok).toBe(true);
  expect(webhook.received.map((e) => e.data.test)).toEqual([true]);
});

test("if the agent can't be reached, the owner gets the note", async () => {
  const { store, places, webhook, notified, clock, set } = setup();
  await set(50);
  store.createTrigger("phone", { percent: 15, note: "Text Sam" }, clock.now);
  webhook.fail(503);
  await set(15);
  await places.deliverDue(clock.now + DELIVERY_GIVE_UP_MS + MIN);
  expect(notified).toHaveLength(1);
  expect(notified[0]).toMatchObject({ title: "Battery at 15%", thread: "battery-triggers" });
  expect(notified[0]!.body).toStartWith("Text Sam\n");
});

/** The real hub and MCP endpoint with a phone that only push reaches; `level` null: it doesn't answer. */
function server(level: number | null, events: EventsConfig = EVENTS) {
  const dir = mkdtempSync(join(tmpdir(), "au-bt-"));
  const webhook = fakeWebhook();
  const pushes: any[] = [];
  const battery = { level };
  const places = new PlaceTriggers(join(dir, "triggers.sqlite"), events, webhook.send);
  const store = new BatteryTriggers(places.db, places.outbox);
  const apns = {
    send: async (_token: string, _environment: string, payload: any, options: any) => {
      pushes.push({ payload, options });
      if (battery.level !== null) {
        queueMicrotask(() => hub.handleMessage({ type: "command_result", requestId: payload.requestId, ok: true, result: { level: battery.level, state: "unplugged", low_power_mode: false } }));
      }
      return { ok: true, status: 200 };
    },
  };
  const hub = new DeviceHub(dir, apns as any, null, places, null, store);
  store.attach({ device: (id) => hub.device(id), check: async (id) => (await hub.readBattery(id, { background: true })).status === "ok" });
  hub.handleMessage({ type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS", timeZone: "Europe/London" }, push: { token: "abc", environment: "sandbox" }, capabilities: ["get_battery_level"] });
  const handler = createMcpHandler(hub, { defaultTimeoutMs: 5000, userResponseMs: 10_000, dataDir: dir, events } as Config);
  const call = async (name: string, args = {}) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return ((await (await handler(new Request("http://x/mcp", { method: "POST", body }), "http://x")).json()) as any).result;
  };
  return { hub, store, webhook, pushes, battery, call };
}

test("an agent arms, tests, lists and cancels a trigger, and the event comes from a quiet check", async () => {
  const { call, store, webhook, pushes, battery } = server(0.4);
  const made = (await call("create_battery_trigger", { percent: 15, note: "Text Sam" })).structuredContent;
  expect(made).toMatchObject({ status: "ok", battery_percent: 40, plugged_in: false, trigger: { percent: 15, note: "Text Sam", repeat: false, status: "active" } });
  const id = made.trigger.id;
  expect(made.trigger.subscribe).toEqual({ event: EVENTS.eventName, filters: { trigger: id } });
  expect((await call("get_battery_level")).structuredContent.triggers.map((t: any) => t.id)).toEqual([id]);

  expect((await call("test_battery_trigger", { id })).structuredContent.status).toBe("ok");
  expect(webhook.received[0]).toMatchObject({ trigger: id, data: { test: true } });

  // The agent's own read is an ordinary one; the server's check doesn't wake the app, isn't kept for later and says so.
  expect(pushes).toHaveLength(1);
  expect(pushes[0].payload.params).toEqual({});
  battery.level = 0.15;
  await store.tick(Date.now() + HOUR);
  await Bun.sleep(1);
  expect(pushes).toHaveLength(2);
  expect(pushes[1].payload).toMatchObject({ command: "get_battery_level", params: { background: true }, aps: { "mutable-content": 1, "interruption-level": "passive" } });
  expect(pushes[1].payload.aps["content-available"]).toBeUndefined();
  expect(pushes[1].options).toMatchObject({ pushType: "alert", ttlSeconds: 0 });
  expect(webhook.received[1]).toMatchObject({ trigger: id, kind: "battery", data: { test: false, battery_percent: 15, note: "Text Sam" } });
  expect((await call("get_battery_level")).structuredContent.triggers).toBeUndefined();

  battery.level = 0.6;
  await call("get_battery_level", { max_age_seconds: 0 });
  const other = (await call("create_battery_trigger", { percent: 20 })).structuredContent.trigger.id;
  expect((await call("cancel_battery_trigger", { id: other })).structuredContent.trigger.status).toBe("cancelled");
  expect((await call("cancel_battery_trigger", { id: "trg_nope" })).structuredContent.code).toBe("not_found");
  expect((await call("test_battery_trigger", { id: "trg_nope" })).structuredContent.code).toBe("not_found");
});

test("an agent hears when the level is already reached, the number is wrong or events aren't set up", async () => {
  const low = server(0.1);
  const reached = await low.call("create_battery_trigger", { percent: 15 });
  expect(reached.isError).toBeFalsy();
  expect(reached.structuredContent).toMatchObject({ status: "already_reached", battery_percent: 10 });
  expect(low.store.triggers("phone")).toEqual([]);
  expect((await low.call("create_battery_trigger", { percent: 15, repeat: true })).structuredContent.trigger.waiting_for_charge).toBe(true);
  for (const percent of [0, 4, 96, 12.5, "low", undefined]) {
    expect((await low.call("create_battery_trigger", { percent })).structuredContent.code).toBe("invalid");
  }
  const off = server(0.5, { eventName: EVENTS.eventName });
  expect((await off.call("create_battery_trigger", { percent: 15 })).structuredContent.code).toBe("not_configured");
});

test("a trigger can be made while the phone is unreachable", async () => {
  const { call } = server(null);
  const made = (await call("create_battery_trigger", { percent: 15 })).structuredContent;
  expect(made.status).toBe("ok");
  expect(made.notes[0]).toContain("keeps trying");
}, 30_000);
