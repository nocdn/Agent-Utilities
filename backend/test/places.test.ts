import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { LocationHistory } from "../src/history";
import { createMcpHandler } from "../src/mcp";
import { DELIVERY_GIVE_UP_MS, type EventsConfig } from "../src/outbox";
import { findPlace, LEAVE_CONFIRM_MS, PlaceTriggers, sanitizePlaces, STALE_EVENT_MS, type SavedPlace } from "../src/places";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SECRET = "whsec_test";
const EVENTS: EventsConfig = { webhookUrl: "https://hooks.example/api/webhooks/app/sub", webhookSecret: SECRET, eventName: "agent-utilities.trigger.fired" };
const HOME: SavedPlace = { id: "place-home", name: "Home", latitude: 51.5007, longitude: -0.1246, radius: 150 };
const WORK: SavedPlace = { id: "place-work", name: "Work", latitude: 51.5155, longitude: -0.1419, radius: 200 };

const tempDir = () => mkdtempSync(join(tmpdir(), "au-places-"));

/** A webhook that records what it received and answers with the queued statuses (200 once they run out). */
function fakeWebhook() {
  const received: { body: string; json: any; signature: string | null }[] = [];
  const statuses: number[] = [];
  const send = (async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    received.push({ body, json: JSON.parse(body), signature: new Headers(init.headers).get("x-agent-utilities-signature") });
    const status = statuses.shift() ?? 200;
    if (status === 0) throw new Error("connection refused");
    return new Response(status === 200 ? "ok" : "nope", { status });
  }) as unknown as typeof fetch;
  return { received, statuses, send };
}

function setup(config: EventsConfig = EVENTS) {
  const webhook = fakeWebhook();
  const store = new PlaceTriggers(join(tempDir(), "triggers.sqlite"), config, webhook.send);
  const notified: { title: string; body: string }[] = [];
  store.attach({
    device: () => ({ name: "iPhone", timeZone: "Europe/London", places: [HOME, WORK] }),
    notify: async (_id, title, body) => {
      notified.push({ title, body });
      return true;
    },
  });
  const event = (kind: string, place: SavedPlace, t: number, now = t) =>
    store.handleEvent("phone", { kind, place: { id: place.id, name: place.name }, timestamp: new Date(t).toISOString() }, now);
  return { store, webhook, notified, event };
}

test("saved places are cleaned up and found by name", () => {
  const places = sanitizePlaces([
    HOME,
    { id: "x", name: "Bad", latitude: 200, longitude: 0 },
    { id: "", name: "No id", latitude: 1, longitude: 1 },
    { ...WORK, radius: undefined },
    HOME,
  ]);
  expect(places.map((p) => p.name)).toEqual(["Home", "Work"]);
  expect(places[1]!.radius).toBe(150);
  expect(sanitizePlaces("nope")).toEqual([]);
  expect(findPlace(places, "home")?.id).toBe("place-home");
  expect(findPlace(places, "wo")?.id).toBe("place-work");
  expect(findPlace(places, "place-work")?.name).toBe("Work");
  expect(findPlace(places, "gym")).toBeUndefined();
});

test("an arrival fires the armed trigger once, with a signed event", async () => {
  const { store, webhook, event } = setup();
  const t0 = Date.now() - 10 * MIN;
  // Before anything is armed, arriving wakes nobody.
  event("arrive", HOME, t0 - HOUR);
  event("leave", HOME, t0 - 50 * MIN);
  store.confirmDepartures(t0);
  await store.deliverDue();
  expect(webhook.received).toHaveLength(0);

  const trigger = store.createTrigger("phone", HOME, { on: "arrive", note: "Remind them to take out the trash" }, t0);
  expect(trigger).toMatchObject({ status: "active", on: "arrive", placeName: "Home", repeat: false });
  expect(event("arrive", HOME, t0 + MIN).result).toContain(`fired ${trigger.id}`);
  await store.deliverDue();

  expect(webhook.received).toHaveLength(1);
  const sent = webhook.received[0]!;
  expect(sent.signature).toBe(`sha256=${createHmac("sha256", SECRET).update(sent.body).digest("hex")}`);
  expect(sent.json).toMatchObject({ trigger: trigger.id, place: "Home", kind: "arrive" });
  expect(sent.json.id).toMatch(/^evt_/);
  expect(sent.json.data).toMatchObject({ trigger_id: trigger.id, place: "Home", kind: "arrive", note: "Remind them to take out the trash", test: false, time_zone: "Europe/London" });
  expect(sent.json.data.summary).toContain("arrived at Home");
  expect(store.trigger("phone", trigger.id)).toMatchObject({ status: "done", firedCount: 1, lastDelivery: { state: "delivered" } });

  // The phone resends the same arrival (a retried batch): nothing new.
  expect(event("arrive", HOME, t0 + MIN).result).toBe("duplicate");
  // Next time home: the trigger already fired once.
  event("leave", HOME, t0 + 2 * MIN);
  store.confirmDepartures(t0 + 10 * MIN);
  event("arrive", HOME, t0 + 9 * MIN, t0 + 10 * MIN);
  await store.deliverDue();
  expect(webhook.received).toHaveLength(1);
  expect(store.placeStatus("phone", HOME.id)).toMatchObject({ inside: true, since: t0 + 9 * MIN });
});

test("GPS drift (out and back within 2 minutes) fires nothing; a real departure fires after 2 minutes", async () => {
  const { store, webhook, event } = setup();
  const t0 = Date.now() - HOUR;
  event("inside", HOME, t0);
  const arrive = store.createTrigger("phone", HOME, { on: "arrive", repeat: true }, t0);
  const leave = store.createTrigger("phone", HOME, { on: "leave", repeat: true }, t0);

  // A state report never fires, and a second "inside" is just state.
  expect(event("inside", HOME, t0 + 1000).result).toBe("there now");
  // Out and straight back in: drift.
  expect(event("leave", HOME, t0 + MIN).result).toContain("leaving");
  expect(store.placeStatus("phone", HOME.id)).toMatchObject({ inside: false, leaving: true });
  expect(event("arrive", HOME, t0 + MIN + 30_000).result).toContain("drift");
  store.confirmDepartures(t0 + 10 * MIN);
  await store.deliverDue();
  expect(webhook.received).toHaveLength(0);
  expect(store.placeStatus("phone", HOME.id).inside).toBe(true);

  // A real departure: confirmed once 2 minutes have passed.
  event("leave", HOME, t0 + 20 * MIN);
  store.confirmDepartures(t0 + 20 * MIN + LEAVE_CONFIRM_MS - 1000);
  expect(webhook.received).toHaveLength(0);
  store.confirmDepartures(t0 + 20 * MIN + LEAVE_CONFIRM_MS);
  await store.deliverDue();
  expect(webhook.received.map((r) => r.json.trigger)).toEqual([leave.id]);

  // Arriving back fires the repeating arrival trigger; a duplicate arrival doesn't.
  event("arrive", HOME, t0 + 40 * MIN);
  expect(event("arrive", HOME, t0 + 41 * MIN).result).toContain("already there");
  await store.deliverDue();
  expect(webhook.received.map((r) => r.json.trigger)).toEqual([leave.id, arrive.id]);
  expect(store.triggers("phone").map((t) => t.status)).toEqual(["active", "active"]);

  // A departure and the next arrival uploaded together, long after: the departure is confirmed on the way.
  event("leave", HOME, t0 + 45 * MIN, t0 + 59 * MIN);
  event("arrive", HOME, t0 + 55 * MIN, t0 + 59 * MIN);
  await store.deliverDue();
  expect(webhook.received.map((r) => r.json.trigger)).toEqual([leave.id, arrive.id, leave.id, arrive.id]);
});

test("old events, expired and cancelled triggers, and triggers made after the event don't fire", async () => {
  const { store, webhook, event } = setup();
  const now = Date.now();
  const work = store.createTrigger("phone", WORK, { on: "arrive" }, now - 13 * HOUR - MIN);
  // Uploaded 13 hours late (the phone was offline): recorded, not fired.
  expect(event("arrive", WORK, now - 13 * HOUR, now).result).toContain("late");
  expect(STALE_EVENT_MS).toBeLessThan(13 * HOUR);

  const expired = store.createTrigger("phone", HOME, { on: "arrive", expires: now - HOUR }, now - 2 * HOUR);
  const cancelled = store.createTrigger("phone", HOME, { on: "arrive" }, now - 2 * HOUR);
  store.cancelTrigger("phone", cancelled.id);
  const later = store.createTrigger("phone", HOME, { on: "arrive" }, now);
  event("arrive", HOME, now - 5 * MIN, now);
  await store.deliverDue();
  expect(webhook.received).toHaveLength(0);
  expect(store.trigger("phone", expired.id)?.status).toBe("expired");
  expect(store.trigger("phone", cancelled.id)?.status).toBe("cancelled");
  expect(store.trigger("phone", later.id)?.status).toBe("active");
  expect(store.triggers("phone").map((t) => t.id)).toEqual([later.id, work.id]);
  expect(store.handleEvent("phone", { kind: "teleport", place: { id: "x" } })).toMatchObject({ ok: false });
  expect(store.handleEvent("phone", { kind: "arrive" })).toMatchObject({ ok: false });
});

test("delivery retries until the webhook answers, gives up on a permanent error and tells the owner", async () => {
  const { store, webhook, notified, event } = setup();
  const t0 = Date.now() - 30 * MIN;
  const trigger = store.createTrigger("phone", HOME, { on: "arrive", note: "Take out the trash" }, t0);
  webhook.statuses.push(500, 0);
  event("arrive", HOME, t0 + MIN, t0 + MIN);
  await store.deliverDue(t0 + MIN);
  expect(store.trigger("phone", trigger.id)?.lastDelivery).toMatchObject({ state: "retrying", error: "HTTP 500: nope" });
  await store.deliverDue(t0 + MIN + 5_000); // not due yet
  expect(webhook.received).toHaveLength(1);
  await store.deliverDue(t0 + MIN + 10_000);
  expect(store.trigger("phone", trigger.id)?.lastDelivery?.error).toBe("connection refused");
  await store.deliverDue(t0 + MIN + 50_000);
  expect(webhook.received).toHaveLength(3);
  // Retries resend the same event id, so the receiver can drop duplicates.
  expect(new Set(webhook.received.map((r) => r.json.id)).size).toBe(1);
  expect(webhook.received.map((r) => r.json.attempt)).toEqual([1, 2, 3]);
  expect(store.trigger("phone", trigger.id)?.lastDelivery?.state).toBe("delivered");
  expect(notified).toHaveLength(0);

  // A wrong secret (401) won't get better: give up and notify the owner with the note.
  const second = store.createTrigger("phone", WORK, { on: "arrive", note: "Ask how the meeting went" }, t0);
  webhook.statuses.push(401);
  event("arrive", WORK, t0 + 2 * MIN, t0 + 2 * MIN);
  await store.deliverDue(t0 + 2 * MIN);
  expect(store.trigger("phone", second.id)?.lastDelivery?.state).toBe("failed");
  expect(notified).toEqual([{ title: "Arrived at Work", body: expect.stringContaining("Ask how the meeting went") }]);

  // A webhook that stays down: retried for hours, then the owner is told.
  const third = store.createTrigger("phone", HOME, { on: "leave" }, t0);
  event("leave", HOME, t0 + 3 * MIN, t0 + 3 * MIN);
  webhook.statuses.push(...Array(30).fill(503));
  let now = t0 + 3 * MIN + LEAVE_CONFIRM_MS;
  store.confirmDepartures(now);
  while (store.trigger("phone", third.id)?.lastDelivery?.state === "retrying" && now < t0 + 10 * HOUR) {
    await store.deliverDue(now);
    now += 15 * MIN;
  }
  expect(store.trigger("phone", third.id)?.lastDelivery?.state).toBe("failed");
  expect(now - t0).toBeGreaterThanOrEqual(DELIVERY_GIVE_UP_MS);
  expect(notified.at(-1)?.title).toBe("Left Home");
});

test("a test event goes out once, marked test, and leaves the trigger armed", async () => {
  const { store, webhook } = setup();
  const trigger = store.createTrigger("phone", HOME, { on: "arrive", note: "hi" });
  const result = await store.testTrigger("phone", trigger.id);
  expect(result.ok).toBe(true);
  expect(webhook.received[0]!.json.data).toMatchObject({ test: true, trigger_id: trigger.id });
  expect(store.trigger("phone", trigger.id)).toMatchObject({ status: "active", firedCount: 0, lastDelivery: { state: "delivered", test: true } });
  webhook.statuses.push(500);
  expect(await store.testTrigger("phone", trigger.id)).toMatchObject({ ok: false, status: 500 });
  expect(webhook.received).toHaveLength(2);
  expect((await store.testTrigger("phone", "trg_nope")).error).toBe("not_found");

  const { store: unconfigured, notified } = setup({ eventName: "x" });
  expect(unconfigured.configured).toBe(false);
  const lonely = unconfigured.createTrigger("phone", HOME, { on: "arrive", note: "still reminded" });
  unconfigured.handleEvent("phone", { kind: "arrive", place: { id: HOME.id }, timestamp: new Date().toISOString() });
  await unconfigured.deliverDue();
  expect(unconfigured.trigger("phone", lonely.id)?.lastDelivery?.state).toBe("failed");
  expect(notified[0]?.body).toContain("still reminded");
});

function config(dataDir: string): Config {
  return {
    port: 0, host: "127.0.0.1", dataDir, authToken: "t", authTokenSource: "env", apns: null,
    defaultTimeoutMs: 5000, userResponseMs: 10000, historyRetentionDays: 365, events: EVENTS,
  };
}

async function call(handler: (req: Request) => Promise<Response>, name: string, args: Record<string, unknown>) {
  const response = await handler(
    new Request("http://x/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  return ((await response.json()) as any).result;
}

test("agents see places, arm, test and cancel triggers through MCP; reminders take a saved place", async () => {
  const dir = tempDir();
  const webhook = fakeWebhook();
  const store = new PlaceTriggers(join(dir, "triggers.sqlite"), EVENTS, webhook.send);
  const history = new LocationHistory(join(dir, "history.sqlite"), 365);
  const hub = new DeviceHub(dir, null, history, store);
  store.attach({
    device: (id) => {
      const d = hub.device(id);
      return d && { name: d.name, timeZone: d.timeZone, places: d.places ?? [] };
    },
    notify: async () => true,
  });
  const handler = createMcpHandler(hub, config(dir));
  const hello = (places: unknown) =>
    hub.handleMessage({
      type: "hello",
      device: { id: "phone", name: "iPhone", platform: "iOS", timeZone: "Europe/London" },
      permissions: { sharingEnabled: true, backgroundEnabled: true, historyEnabled: true },
      history: { placesMonitored: 2, leash: true },
      places,
    });

  hello([]);
  const none = (await call(handler, "list_places", {})).structuredContent;
  expect(none.places).toEqual([]);
  expect(none.notes.join(" ")).toContain("Settings → Places");

  hello([HOME, WORK]);
  hub.handleMessage({ type: "place", deviceId: "phone", kind: "inside", place: { id: HOME.id }, timestamp: new Date().toISOString() });
  const listed = (await call(handler, "list_places", {})).structuredContent;
  expect(listed.places.map((p: any) => [p.name, p.state])).toEqual([["Home", "there"], ["Work", "unknown"]]);

  const unknown = await call(handler, "create_place_trigger", { place: "Gym", on: "arrive" });
  expect(unknown.isError).toBe(true);
  expect(unknown.structuredContent.message).toContain('"Home", "Work"');

  const created = (await call(handler, "create_place_trigger", { place: "home", on: "arrive", note: "Remind them about the bins" })).structuredContent;
  expect(created.trigger).toMatchObject({ place: "Home", on: "arrive", status: "active", subscribe: { event: "agent-utilities.trigger.fired" } });
  expect(created.trigger.subscribe.filters.trigger).toBe(created.trigger.id);
  expect(created.next_steps).toContain(created.trigger.id);
  expect(created.notes.join(" ")).toContain("at Home right now");

  const tested = (await call(handler, "test_place_trigger", { id: created.trigger.id })).structuredContent;
  expect(tested.status).toBe("ok");
  expect(webhook.received[0]!.json.data.test).toBe(true);

  // Leaving (a device message) and coming back 10 minutes later fires it for real.
  const t0 = Date.now();
  expect(hub.handleMessage({ type: "place", deviceId: "phone", kind: "leave", place: { id: HOME.id }, timestamp: new Date(t0).toISOString() })).toMatchObject({ ok: true });
  store.confirmDepartures(t0 + 3 * MIN);
  store.handleEvent("phone", { kind: "arrive", place: { id: HOME.id }, timestamp: new Date(t0 + 10 * MIN).toISOString() }, t0 + 10 * MIN);
  await store.deliverDue(t0 + 10 * MIN);
  expect(webhook.received.at(-1)!.json).toMatchObject({ trigger: created.trigger.id, kind: "arrive", data: { test: false, note: "Remind them about the bins" } });

  const again = (await call(handler, "create_place_trigger", { place: "Work", on: "leave", repeat: true })).structuredContent;
  const cancelled = (await call(handler, "cancel_place_trigger", { id: again.trigger.id })).structuredContent;
  expect(cancelled.trigger.status).toBe("cancelled");
  expect((await call(handler, "list_places", {})).structuredContent.triggers).toEqual([]);

  // A reminder alarm at a saved place gets its coordinates and radius (the phone isn't reachable here, so
  // it ends offline, but a bad place name is caught first).
  const badReminder = await call(handler, "create_reminder", { title: "Bins", location_alarm: { place: "Gym", trigger: "arriving" } });
  expect(badReminder.structuredContent.code).toBe("invalid");
  const reminder = await call(handler, "create_reminder", { title: "Bins", location_alarm: { place: "Home", trigger: "arriving" } });
  expect(reminder.structuredContent.code).toBe("offline");

  // Stays at a saved place carry its name in the history.
  hub.handleMessage({
    type: "visit",
    deviceId: "phone",
    visit: { latitude: HOME.latitude + 0.0003, longitude: HOME.longitude, arrival: new Date(Date.now() - 2 * HOUR).toISOString(), name: "10 Downing St" },
  });
  const timeline = (await call(handler, "get_location_history", { hours: 3 })).structuredContent.timeline;
  expect(timeline.at(-1)).toMatchObject({ place: "Home", address: "10 Downing St" });
});

test("found locations: kept by id, watched while an armed trigger needs them, dropped once it fires", async () => {
  const { store, webhook } = setup();
  const changes: boolean[] = [];
  store.attach({
    device: () => ({ name: "iPhone", timeZone: "Europe/London", places: [HOME] }),
    notify: async () => true,
    watchChanged: (_id, added) => changes.push(added),
  });
  const t0 = Date.now();
  const [station, other] = store.saveLocations("phone", [
    { name: "Chelmsford", address: "Duke St, Chelmsford CM1 1HT", category: "Train station", latitude: 51.7365, longitude: 0.4686 },
    { name: "Chelmsford Bus Station", latitude: 51.7357, longitude: 0.4677 },
  ], t0);
  expect(station!.id).toStartWith("loc_");
  expect(store.location("phone", station!.id)).toMatchObject({ name: "Chelmsford", category: "Train station" });
  expect(store.location("other-phone", station!.id)).toBeUndefined();
  expect(store.watchList("phone")).toEqual([]);

  // Arming watches it (radius clamped to what iOS can do); a second trigger at the same place doesn't duplicate it.
  const once = store.createLocationTrigger("phone", station!, 20, { on: "arrive", note: "Text Sam" }, t0);
  const every = store.createLocationTrigger("phone", station!, 300, { on: "leave", repeat: true }, t0);
  expect(changes).toEqual([true, true]);
  expect(store.watchList("phone")).toEqual([{ id: station!.id, name: "Chelmsford", latitude: 51.7365, longitude: 0.4686, radius: 300 }]);
  const expiring = store.createLocationTrigger("phone", other!, 200, { on: "arrive", expires: t0 + HOUR }, t0);
  expect(store.watchList("phone", t0 + 2 * HOUR).map((w) => w.id)).toEqual([station!.id]);
  store.cancelTrigger("phone", expiring.id);
  expect(changes.at(-1)).toBe(false);

  // Arriving fires the one-shot trigger with the location's name; the repeating one keeps it watched.
  store.handleEvent("phone", { kind: "outside", place: { id: station!.id }, timestamp: new Date(t0 + MIN).toISOString() }, t0 + MIN);
  const arrived = store.handleEvent("phone", { kind: "arrive", place: { id: station!.id }, timestamp: new Date(t0 + HOUR).toISOString() }, t0 + HOUR);
  expect(arrived.result).toContain(`fired ${once.id}`);
  await store.deliverDue(t0 + HOUR);
  expect(webhook.received.at(-1)!.json).toMatchObject({ trigger: once.id, place: "Chelmsford", kind: "arrive", data: { note: "Text Sam" } });
  expect(store.trigger("phone", once.id)?.status).toBe("done");
  expect(store.watchList("phone", t0 + HOUR).map((w) => w.id)).toEqual([station!.id]);

  // Cancelling the last trigger stops the watch; unused results are pruned after 30 days, used ones kept.
  store.cancelTrigger("phone", every.id);
  expect(store.watchList("phone", t0 + HOUR)).toEqual([]);
  expect(changes.at(-1)).toBe(false);
  const [unused] = store.saveLocations("phone", [{ name: "Unused", latitude: 1, longitude: 1 }], t0);
  store.prune(t0 + 31 * 86_400_000);
  expect(store.location("phone", unused!.id)).toBeUndefined();
  expect(store.location("phone", station!.id)).toBeDefined();
});

/** A connected iPhone that answers searches from `results` and confirms the locations it's told to watch. */
function fakePhone(hub: DeviceHub, results: unknown[], options: { confirms?: boolean } = {}) {
  const received: any[] = [];
  const hello = (extra: Record<string, unknown> = {}) =>
    hub.handleMessage(
      {
        type: "hello",
        device: { id: "phone", name: "iPhone", platform: "iOS", timeZone: "Europe/London" },
        permissions: { sharingEnabled: true, backgroundEnabled: true, historyEnabled: true },
        history: { placesMonitored: 1, leash: true },
        places: [HOME],
        ...extra,
      },
      socket as any,
    ) as any;
  const socket = {
    data: {} as { deviceId?: string },
    close() {},
    send(text: string) {
      const message = JSON.parse(text);
      received.push(message);
      setTimeout(() => {
        if (message.type === "command" && message.command === "search_locations") {
          hub.handleMessage({ type: "command_result", requestId: message.requestId, ok: true, result: { results } }, socket as any);
        } else if (message.type === "watch" && options.confirms !== false) {
          hello({ watching: message.watch.map((w: SavedPlace) => w.id) });
        }
      }, 5);
    },
  };
  return { received, hello };
}

test("agents find a location, arm a trigger there, and the phone is told to watch it", async () => {
  const dir = tempDir();
  const webhook = fakeWebhook();
  const store = new PlaceTriggers(join(dir, "triggers.sqlite"), EVENTS, webhook.send);
  const hub = new DeviceHub(dir, null, null, store);
  store.attach({
    device: (id) => {
      const d = hub.device(id);
      return d && { name: d.name, timeZone: d.timeZone, places: d.places ?? [] };
    },
    notify: async () => true,
    watchChanged: (id, added) => void hub.sendWatch(id, added),
  });
  const handler = createMcpHandler(hub, config(dir));
  const phone = fakePhone(hub, [
    { name: "Chelmsford", address: "Duke St, Chelmsford, CM1 1HT, England", category: "Train station", latitude: 51.7365, longitude: 0.4686 },
    { name: "Chelmsford Station Car Park", address: "Station Approach, Chelmsford", category: "Parking", latitude: 51.7372, longitude: 0.4673 },
    { name: "Broken", latitude: "x", longitude: 0 },
  ]);
  expect(phone.hello().watch).toEqual([]);
  hub.handleMessage({ type: "location", deviceId: "phone", location: { latitude: 51.5007, longitude: -0.1246, horizontalAccuracy: 10, timestamp: new Date().toISOString() } });

  const searched = (await call(handler, "find_location", { query: "Chelmsford train station" })).structuredContent;
  const search = phone.received.find((m) => m.type === "command");
  expect(search.params).toMatchObject({ query: "Chelmsford train station", latitude: 51.5007, longitude: -0.1246 });
  expect(searched.count).toBe(2);
  expect(searched.guidance).toContain("ask them to choose");
  const station = searched.results[0];
  expect(station).toMatchObject({ name: "Chelmsford", kind: "Train station", address: "Duke St, Chelmsford, CM1 1HT, England" });
  expect(station.location_id).toStartWith("loc_");
  expect(station.distance_km).toBeGreaterThan(40);
  expect(station.distance_km).toBeLessThan(50);

  // Exactly one of place and location; an unknown id says to search.
  expect((await call(handler, "create_place_trigger", { on: "arrive" })).structuredContent.code).toBe("invalid");
  expect((await call(handler, "create_place_trigger", { place: "Home", location: station.location_id, on: "arrive" })).structuredContent.code).toBe("invalid");
  expect((await call(handler, "create_place_trigger", { location: "loc_nope", on: "arrive" })).structuredContent.message).toContain("find_location");
  expect((await call(handler, "create_place_trigger", { place: "Chelmsford station", on: "arrive" })).structuredContent.message).toContain("find_location");

  const created = (await call(handler, "create_place_trigger", { location: station.location_id, on: "arrive", note: "Remind them to buy a ticket" })).structuredContent;
  expect(created.armed_on_phone).toBe(true);
  expect(created.trigger).toMatchObject({ place: "Chelmsford", on: "arrive", watched_on_phone: true, location: { radius_meters: 200, address: station.address } });
  expect(created.trigger.place_removed).toBeUndefined();
  expect(created.next_steps).toContain("Duke St");
  const watch = phone.received.find((m) => m.type === "watch");
  expect(watch.watch).toEqual([{ id: station.location_id, name: "Chelmsford", latitude: 51.7365, longitude: 0.4686, radius: 200 }]);
  expect(phone.hello().watch.map((w: SavedPlace) => w.id)).toEqual([station.location_id]);

  // The phone's geofence fires it; then the phone is told to stop watching.
  hub.handleMessage({ type: "place", deviceId: "phone", kind: "arrive", place: { id: station.location_id }, timestamp: new Date().toISOString() });
  await store.deliverDue();
  expect(webhook.received.at(-1)!.json).toMatchObject({ trigger: created.trigger.id, place: "Chelmsford", data: { note: "Remind them to buy a ticket" } });
  await Bun.sleep(20);
  expect(phone.received.at(-1)).toEqual({ type: "watch", watch: [] });

  // At most five found locations are watched at once.
  for (let i = 0; i < 5; i++) {
    const [extra] = store.saveLocations("phone", [{ name: `Place ${i}`, latitude: 51 + i / 100, longitude: 0 }]);
    expect((await call(handler, "create_place_trigger", { location: extra!.id, on: "arrive" })).structuredContent.status).toBe("ok");
  }
  const full = (await call(handler, "create_place_trigger", { location: station.location_id, on: "arrive" })).structuredContent;
  expect(full.code).toBe("limit");
});

test("a phone that doesn't confirm in time still gets the trigger, with a note", async () => {
  const dir = tempDir();
  const store = new PlaceTriggers(join(dir, "triggers.sqlite"), EVENTS, fakeWebhook().send);
  const hub = new DeviceHub(dir, null, null, store);
  store.attach({ device: () => ({ name: "iPhone", places: [] }), notify: async () => true, watchChanged: (id, added) => void hub.sendWatch(id, added) });
  const handler = createMcpHandler(hub, { ...config(dir) });
  const phone = fakePhone(hub, [], { confirms: false });
  phone.hello();
  const none = (await call(handler, "find_location", { query: "Nowhere at all" })).structuredContent;
  expect(none).toMatchObject({ count: 0, searched_near: "anywhere (no recent location for the user)" });
  expect(none.guidance).toContain("more detail");
  const [spot] = store.saveLocations("phone", [{ name: "Spot", latitude: 51, longitude: 0 }]);
  const started = Date.now();
  const created = (await call(handler, "create_place_trigger", { location: spot!.id, on: "leave" })).structuredContent;
  expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
  expect(created).toMatchObject({ status: "ok", armed_on_phone: false });
  expect(created.notes.join(" ")).toContain("next time the app checks in");
}, 20_000);
