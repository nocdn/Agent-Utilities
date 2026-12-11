import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config";
import { DeviceHub } from "../src/devices";
import { formatInZone, parseTime, startOfDay } from "../src/geo";
import { LocationHistory } from "../src/history";
import { createMcpHandler } from "../src/mcp";
import { buildTimeline, resolveRange } from "../src/timeline";

const MIN = 60_000;
const HOUR = 60 * MIN;
const tempDir = () => mkdtempSync(join(tmpdir(), "history-"));

// Places about 2 km apart in London.
const HOME = { lat: 51.5007, lon: -0.1246 };
const WORK = { lat: 51.5155, lon: -0.1419 };

test("times are shown and parsed in the phone's zone, across DST", () => {
  const summer = Date.UTC(2026, 6, 1, 12, 0);
  expect(formatInZone(summer, "Europe/London")).toBe("2026-07-01T13:00:00+01:00");
  expect(formatInZone(Date.UTC(2026, 11, 7, 9, 5), "Europe/London")).toBe("2026-12-07T09:05:00+00:00");
  expect(formatInZone(Date.UTC(2026, 11, 7, 9, 5), "America/New_York")).toBe("2026-12-07T04:05:00-05:00");
  expect(formatInZone(Date.UTC(2026, 11, 7, 9, 5), "Asia/Kolkata")).toBe("2026-12-07T14:35:00+05:30");
  // The day DST starts in New York is 23 hours long.
  const dstDay = startOfDay(Date.UTC(2026, 2, 8, 18), "America/New_York");
  expect(startOfDay(Date.UTC(2026, 2, 8, 18), "America/New_York", 1) - dstDay).toBe(23 * HOUR);
  expect(new Date(dstDay).toISOString()).toBe("2026-03-08T05:00:00.000Z");
  expect(new Date(parseTime("2026-07-01T09:30", "Europe/London")).toISOString()).toBe("2026-07-01T08:30:00.000Z");
  expect(new Date(parseTime("2026-07-01T09:30:00Z", "Europe/London")).toISOString()).toBe("2026-07-01T09:30:00.000Z");
  expect(new Date(parseTime("2026-07-01", "Europe/London")).toISOString()).toBe("2026-06-30T23:00:00.000Z");
  expect(parseTime("tomorrow", "UTC")).toBeNaN();
});

test("ranges: presets follow the local day, custom ranges are validated", () => {
  const now = Date.UTC(2026, 11, 7, 15, 30); // 15:30 in London
  const today = resolveRange({ range: "today" }, now, "Europe/London");
  expect(today).toEqual({ from: Date.UTC(2026, 11, 7), to: now, label: "today" });
  const yesterday = resolveRange({ range: "yesterday" }, now, "Europe/London") as { from: number; to: number };
  expect(yesterday.to - yesterday.from).toBe(24 * HOUR);
  expect(resolveRange({}, now, "UTC")).toEqual({ from: now - 24 * HOUR, to: now, label: "last_24_hours" });
  expect(resolveRange({ hours: 0.5 }, now, "UTC")).toMatchObject({ from: now - 30 * MIN, to: now });
  expect(resolveRange({ start: "2026-12-01", end: "2026-12-01" }, now, "Europe/London")).toMatchObject({
    from: Date.UTC(2026, 11, 1),
    to: Date.UTC(2026, 11, 2),
  });
  expect(resolveRange({ start: "2026-12-07T09:00" }, now, "Europe/London")).toMatchObject({ from: Date.UTC(2026, 11, 7, 9), to: now });
  expect(resolveRange({ range: "fortnight" }, now, "UTC")).toHaveProperty("error");
  expect(resolveRange({ start: "2026-12-07", end: "2026-12-06T10:00" }, now, "UTC")).toHaveProperty("error");
  expect(resolveRange({ end: "2026-12-07" }, now, "UTC")).toHaveProperty("error");
  expect(resolveRange({ days: 400 }, now, "UTC")).toHaveProperty("error");
});

test("the store ignores duplicates, joins a visit's two reports, prunes and deletes", () => {
  const history = new LocationHistory(join(tempDir(), "history.sqlite"), 30);
  const t = Date.UTC(2026, 11, 7, 8);
  expect(history.addPoint("phone", { t, ...HOME, accuracy: 65, source: "update" })).toBe(true);
  expect(history.addPoint("phone", { t, ...HOME, accuracy: 65, source: "update" })).toBe(false);
  expect(history.addPoint("phone", { t, ...HOME, accuracy: 5, source: "request" })).toBe(true);

  expect(history.addVisit("phone", { arrival: t, departure: null, ...HOME, accuracy: 40 })).toBe("added");
  expect(history.addVisit("phone", { arrival: t, departure: null, ...HOME, accuracy: 40 })).toBe("unchanged");
  expect(history.addVisit("phone", { arrival: t + 30_000, departure: t + 2 * HOUR, ...HOME, accuracy: 20, name: "Home" })).toBe("updated");
  const [visit] = history.visits("phone", t, t + HOUR);
  expect(visit).toMatchObject({ arrival: t, departure: t + 2 * HOUR, accuracy: 20, name: "Home" });
  // A visit whose arrival iOS missed.
  expect(history.addVisit("phone", { arrival: null, departure: t - HOUR, ...WORK })).toBe("added");
  expect(history.visits("phone", t - 3 * HOUR, t + 3 * HOUR)).toHaveLength(2);
  expect(history.stats("phone")).toMatchObject({ points: 2, visits: 2, firstAt: t, lastAt: t });

  expect(history.prune(t + 31 * 24 * HOUR)).toEqual({ points: 2, visits: 2 });
  history.addPoint("phone", { t, ...HOME, source: "update" });
  expect(history.deleteDevice("phone")).toEqual({ points: 1, visits: 0 });
});

test("the timeline turns visits and points into stays and journeys", () => {
  const day = Date.UTC(2026, 11, 7);
  const now = day + 18 * HOUR;
  const at = (hours: number) => day + hours * HOUR;
  const point = (hours: number, place: { lat: number; lon: number }, extra: Partial<{ accuracy: number }> = {}) => ({
    t: at(hours), ...place, source: "update", received: at(hours), accuracy: 65, ...extra,
  });
  const between = (f: number) => ({ lat: HOME.lat + (WORK.lat - HOME.lat) * f, lon: HOME.lon + (WORK.lon - HOME.lon) * f });
  const timeline = buildTimeline({
    from: day,
    to: now,
    now,
    before: point(-3, HOME),
    points: [point(8.6, between(0.3)), point(8.7, between(0.6)), point(8.8, between(0.9)), point(17.2, between(0.5)), point(17.4, between(0.1))],
    visits: [
      // Home overnight: iOS reported the arrival and the departure.
      { key: "a", arrival: at(-3), departure: at(8.5), ...HOME, accuracy: 30, name: "Home", received: 0 },
      // Work: iOS only reported the arrival; points show the user left.
      { key: "b", arrival: at(9), departure: null, ...WORK, accuracy: 25, name: "Office", received: 0 },
    ],
  });
  expect(timeline.map((e) => e.kind)).toEqual(["stay", "move", "stay", "move"]);
  const [home, commute, work, back] = timeline as any[];
  expect(home).toMatchObject({ name: "Home", start: day, end: at(8.5), startApproximate: true });
  expect(commute).toMatchObject({ from: "Home", to: "Office", start: at(8.5), end: at(9), points: 3 });
  expect(commute.distance).toBeGreaterThan(1800);
  expect(work).toMatchObject({ name: "Office", start: at(9), end: at(17.2), endApproximate: true });
  expect(back).toMatchObject({ from: "Office", start: at(17.2), points: 2 });
});

test("a long gap between points becomes an inferred stay, and an open visit stays ongoing", () => {
  const day = Date.UTC(2026, 11, 7);
  const now = day + 12 * HOUR;
  const timeline = buildTimeline({
    from: day,
    to: now,
    now,
    points: [
      { t: day + 9 * HOUR, ...WORK, source: "update", received: 0, place: "Oxford St" },
      { t: day + 11 * HOUR, ...HOME, source: "update", received: 0 },
    ],
    visits: [{ key: "a", arrival: day + 11.2 * HOUR, departure: null, ...HOME, name: "Home", received: 0 }],
  });
  const stays = timeline.filter((e) => e.kind === "stay") as any[];
  expect(stays[0]).toMatchObject({ source: "points", address: "Oxford St", start: day + 9 * HOUR, end: day + 11 * HOUR });
  expect(stays.at(-1)).toMatchObject({ name: "Home", end: null });
});

test("fixes near a place after a long gap keep the stay going instead of making a journey", () => {
  const day = Date.UTC(2026, 11, 7);
  const now = day + 10.5 * HOUR;
  const near = { lat: HOME.lat + 0.0012, lon: HOME.lon }; // about 130 m away
  const timeline = buildTimeline({
    from: now - 24 * HOUR,
    to: now,
    now,
    before: { t: day - 5 * HOUR, ...HOME, source: "update", received: 0, accuracy: 17 },
    points: [
      { t: day + 10.2 * HOUR, ...near, source: "update", received: 0, accuracy: 18 },
      { t: day + 10.21 * HOUR, ...near, source: "request", received: 0, accuracy: 18 },
    ],
    visits: [],
  });
  expect(timeline).toHaveLength(1);
  expect(timeline[0]).toMatchObject({ kind: "stay", source: "points", start: day - 5 * HOUR, end: null });
});

test("rough fixes stay out of routes and stays, but still show that the user left", () => {
  const day = Date.UTC(2026, 11, 7);
  const point = (minutes: number, place: { lat: number; lon: number }, accuracy: number) => ({
    t: day + 9 * HOUR + minutes * MIN, ...place, accuracy, source: "update", received: 0,
  });
  const far = { lat: HOME.lat + 0.05, lon: HOME.lon }; // about 5.5 km away
  const build = (points: ReturnType<typeof point>[]) => buildTimeline({ from: day, to: day + 12 * HOUR, now: day + 12 * HOUR, points, visits: [] });

  // Underground halfway: the tower's guess 5 km off the line doesn't lengthen the journey.
  const good = [point(0, HOME, 8), point(10, { lat: (HOME.lat + WORK.lat) / 2, lon: (HOME.lon + WORK.lon) / 2 }, 12), point(20, WORK, 8)];
  const journey = (entries: any[]) => entries.find((e) => e.kind === "move");
  const clean = journey(build(good));
  const withRough = journey(build([good[0]!, point(5, far, 2900), good[1]!, good[2]!]));
  expect(withRough.distance).toBeCloseTo(clean.distance, 5);
  expect(withRough.points).toBe(clean.points);

  // Two hours with nothing but a rough fix isn't a stay at the tower's guess...
  expect(build([point(0, HOME, 8), point(5, far, 1400), point(125, WORK, 8)]).filter((e) => e.kind === "stay" && e.lat === far.lat)).toEqual([]);
  // ...a rough fix that could still be at the place doesn't end the stay, one that can't does.
  const stayEnd = (rough: ReturnType<typeof point>) => (build([point(0, HOME, 8), rough, point(180, WORK, 8)]).find((e) => e.kind === "stay") as any).end;
  expect(stayEnd(point(60, far, 5200))).toBe(day + 12 * HOUR);
  expect(stayEnd(point(60, far, 1400))).toBe(day + 10 * HOUR);
});

test("a range starts from the last good point, not a rough one", () => {
  const history = new LocationHistory(join(tempDir(), "history.sqlite"), 0);
  history.addPoint("phone", { t: 1000, ...HOME, accuracy: 10, source: "update" });
  history.addPoint("phone", { t: 2000, ...WORK, accuracy: 1414, source: "update" });
  expect(history.pointBefore("phone", 3000)).toMatchObject({ t: 1000 });
  expect(history.points("phone", 0, 3000)).toHaveLength(2);
});

test("a rough fix is followed by one silent push, unless a good fix comes first", async () => {
  const setup = () => {
    const dir = tempDir();
    const pushes: any[] = [];
    const apns = { send: async (_t: string, _e: string, payload: any, options: any) => (pushes.push({ payload, options }), { ok: true, status: 200 }) };
    const hub = new DeviceHub(dir, apns as any, LocationHistory.open(dir, 0));
    hub.roughRetryDelayMs = 20;
    hub.handleMessage({
      type: "hello", device: { id: "phone", name: "iPhone", platform: "iOS" },
      permissions: { historyEnabled: true }, push: { token: "abc", environment: "sandbox" },
    });
    const fix = (accuracy: number, secondsAgo = 0) =>
      hub.handleMessage({
        type: "location", deviceId: "phone", source: "update",
        location: { latitude: HOME.lat, longitude: HOME.lon, horizontalAccuracy: accuracy, timestamp: new Date(Date.now() - secondsAgo * 1000).toISOString() },
      });
    return { pushes, fix };
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 60));

  const rough = setup();
  rough.fix(1414, 3);
  rough.fix(1000, 1);
  await wait();
  expect(rough.pushes).toHaveLength(1);
  expect(rough.pushes[0]).toMatchObject({ payload: { kind: "refix" }, options: { pushType: "background", ttlSeconds: 0 } });
  // At most two an hour.
  for (let i = 0; i < 3; i++) {
    rough.fix(900);
    await wait();
  }
  expect(rough.pushes).toHaveLength(2);

  const recovered = setup();
  recovered.fix(1414, 2);
  recovered.fix(12);
  const late = setup();
  late.fix(1414, 900);
  const fine = setup();
  fine.fix(199);
  await wait();
  expect([recovered.pushes, late.pushes, fine.pushes]).toEqual([[], [], []]);
});

function config(dataDir: string): Config {
  return {
    port: 0, host: "127.0.0.1", dataDir, authToken: "t", authTokenSource: "env", apns: null,
    defaultTimeoutMs: 5000, userResponseMs: 10000, historyRetentionDays: 365, events: { eventName: "agent-utilities.trigger.fired" },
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

test("the phone's fixes and visits reach get_location_history only while history is on", async () => {
  const dir = tempDir();
  const history = new LocationHistory(join(dir, "history.sqlite"), 365);
  const hub = new DeviceHub(dir, null, history);
  const handler = createMcpHandler(hub, config(dir));
  const hello = (historyEnabled: boolean | undefined) =>
    hub.handleMessage({
      type: "hello",
      device: { id: "phone", name: "iPhone", platform: "iOS", timeZone: "Europe/London" },
      permissions: { sharingEnabled: true, backgroundEnabled: true, historyEnabled },
      history: { visitsMonitoring: historyEnabled, significantChanges: true, pending: 0 },
    });
  const fix = (minutesAgo: number, place: { lat: number; lon: number }, source = "update") => ({
    type: "location",
    deviceId: "phone",
    source,
    location: { latitude: place.lat, longitude: place.lon, horizontalAccuracy: 50, timestamp: new Date(Date.now() - minutesAgo * MIN).toISOString() },
  });

  // An app too old to know about history: nothing is kept, and the tool says why.
  hello(undefined);
  hub.handleMessage(fix(50, HOME));
  expect((await call(handler, "get_location_history", {})).structuredContent.code).toBe("history_off");

  hello(true);
  hub.handleMessage([fix(50, HOME)][0]);
  hub.handleMessage({
    type: "visit",
    deviceId: "phone",
    visit: { latitude: HOME.lat, longitude: HOME.lon, horizontalAccuracy: 30, arrival: new Date(Date.now() - 4 * HOUR).toISOString(), departure: new Date(Date.now() - 45 * MIN).toISOString(), name: "Home" },
  });
  for (const [minutes, f] of [[40, 0.3], [30, 0.6], [20, 0.9]] as const) {
    hub.handleMessage(fix(minutes, { lat: HOME.lat + (WORK.lat - HOME.lat) * f, lon: HOME.lon + (WORK.lon - HOME.lon) * f }));
  }
  hub.handleMessage({ type: "visit", deviceId: "phone", visit: { latitude: WORK.lat, longitude: WORK.lon, arrival: new Date(Date.now() - 10 * MIN).toISOString(), name: "Office" } });
  expect(hub.handleMessage({ type: "visit", deviceId: "phone", visit: { latitude: 200, longitude: 0, arrival: new Date().toISOString() } })).toMatchObject({ ok: false });

  const result = (await call(handler, "get_location_history", { range: "last_3_hours", include_points: true })).structuredContent;
  expect(result.status).toBe("ok");
  expect(result.time_zone).toBe("Europe/London");
  expect(result.timeline.map((e: any) => e.type)).toEqual(["stay", "move", "stay"]);
  expect(result.timeline[0]).toMatchObject({ place: "Home", detected_by: "ios_visit", start_approximate: true });
  expect(result.timeline[2]).toMatchObject({ place: "Office", ongoing: true, end: null });
  expect(result.timeline[1].distance_km).toBeGreaterThan(1.5);
  expect(result.points).toHaveLength(4);
  expect(result.top_places[0].place).toBe("Home");
  expect(result.recording).toMatchObject({ enabled: true, visits_monitoring: true });

  const lastHour = (await call(handler, "get_location_history", { range: "last_hour" })).structuredContent;
  expect(lastHour.summary.points).toBe(4);
  const lastHalfHour = (await call(handler, "get_location_history", { hours: 0.6 })).structuredContent;
  expect(lastHalfHour.summary.points).toBe(2);
  expect(lastHalfHour.timeline.at(-1)).toMatchObject({ place: "Office", ongoing: true });
  const invalid = await call(handler, "get_location_history", { range: "never" });
  expect(invalid.isError).toBe(true);

  // Turned off: new fixes and visits are ignored, but what was recorded is still readable.
  hello(false);
  hub.handleMessage(fix(1, WORK, "request"));
  expect(history.stats("phone").points).toBe(4);
  const afterOff = (await call(handler, "get_location_history", { hours: 6 })).structuredContent;
  expect(afterOff.recording.enabled).toBe(false);
  expect(afterOff.notes.join(" ")).toContain("Recording is off");
});
