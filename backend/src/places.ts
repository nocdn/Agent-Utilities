import { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { formatInZone, isValidTimeZone } from "./geo";

/**
 * Saved places and place triggers.
 *
 * The owner saves places (Home, Work…) in the iPhone app, which keeps a geofence on each and reports every
 * arrival and departure here. An agent arms a trigger ("when they arrive at Home"); when that happens, the
 * server POSTs a signed event to the configured webhook (the Executor app, which raises it as an MCP event the
 * agent subscribed to). Only armed triggers send anything: arriving home with nothing armed wakes nobody.
 *
 * Agents can also arm a trigger at a location they looked up (find_location, Apple Maps on the phone): the server
 * keeps it, and the phone watches it with a geofence until no armed trigger needs it. Watched locations travel to
 * the phone in the welcome that answers each hello (and in a `watch` message when they change).
 *
 * Logs name places and triggers by id only: place names and notes are the owner's.
 */

export interface SavedPlace {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  /** Geofence radius in metres. */
  radius: number;
}

/** A location found with find_location, kept so a trigger can use it by id (its id starts with "loc_"). */
export interface FoundLocation {
  id: string;
  name: string;
  address?: string;
  category?: string;
  latitude: number;
  longitude: number;
  /** Geofence radius in metres, set when a trigger uses the location. */
  radius?: number;
  created: number;
}

export type PlaceEventKind = "arrive" | "leave" | "inside" | "outside";
export type TriggerOn = "arrive" | "leave";
export type TriggerStatus = "active" | "done" | "cancelled" | "expired";

export interface PlaceTrigger {
  id: string;
  deviceId: string;
  placeId: string;
  /** The place's name when the trigger was made (the place may be renamed or removed later). */
  placeName: string;
  on: TriggerOn;
  note?: string;
  /** Fires on every arrival/departure instead of once. */
  repeat: boolean;
  created: number;
  expires?: number;
  status: TriggerStatus;
  firedCount: number;
  lastFired?: number;
  /** The latest delivery of this trigger: delivered, retrying or failed. */
  lastDelivery?: { at: number; state: "delivered" | "retrying" | "failed"; test: boolean; error?: string };
}

export interface PlaceStatus {
  /** Whether the phone is inside the place's geofence; null when it hasn't said yet. */
  inside: boolean | null;
  since?: number;
  /** A departure that's waiting to be confirmed (see LEAVE_CONFIRM_MS). */
  leaving?: boolean;
  lastArrival?: number;
  lastDeparture?: number;
}

export interface EventsConfig {
  /** Where fired triggers are POSTed (the Executor app's webhook). Unset: triggers can't be made. */
  webhookUrl?: string;
  /** Key for the HMAC-SHA256 `x-agent-utilities-signature: sha256=<hex>` header over the raw body. */
  webhookSecret?: string;
  /** The event agents subscribe to, e.g. agent-utilities.trigger.fired. */
  eventName: string;
}

export interface TriggerHost {
  device(deviceId: string): { name: string; timeZone?: string; places: SavedPlace[] } | undefined;
  /** Shows the owner a notification; used when a fired trigger can't reach the agent. */
  notify(deviceId: string, title: string, body: string): Promise<boolean>;
  /** The locations a device should watch changed: tell it (and wake it when one was added). */
  watchChanged?(deviceId: string, added: boolean): void;
}

/** A departure only counts once the phone has been outside this long: an arrival sooner was GPS drift. */
export const LEAVE_CONFIRM_MS = 2 * 60_000;
/** Events that reach the server later than this (the phone was offline) are recorded but don't fire triggers. */
export const STALE_EVENT_MS = 12 * 3600_000;
/** A fired trigger is retried this long, then the owner gets a notification instead. */
export const DELIVERY_GIVE_UP_MS = 6 * 3600_000;
const RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000];
const MAX_NOTE = 1000;
const MAX_PLACES = 20;
/**
 * Found locations a phone watches at once. iOS gives an app 20 geofences: up to 14 saved places, the moving
 * geofence, and these.
 */
export const MAX_WATCHED_LOCATIONS = 5;
/** Geofence radius for a found location unless the agent picks one; iOS can't do much better than 100 m. */
export const DEFAULT_LOCATION_RADIUS = 200;
export const MIN_LOCATION_RADIUS = 100;
export const MAX_LOCATION_RADIUS = 2000;
/** Search results no trigger used are forgotten after this long. */
const LOCATION_RETENTION_MS = 30 * 86_400_000;

export function isLocationId(id: string): boolean {
  return id.startsWith("loc_");
}

type Row = Record<string, any>;

export function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[places]", ...parts);
}

/** The places a device reported in hello, cleaned up. */
export function sanitizePlaces(raw: unknown): SavedPlace[] {
  if (!Array.isArray(raw)) return [];
  const places: SavedPlace[] = [];
  for (const item of raw) {
    const id = typeof item?.id === "string" ? item.id.trim().slice(0, 100) : "";
    const name = typeof item?.name === "string" ? item.name.trim().slice(0, 100) : "";
    const latitude = Number(item?.latitude);
    const longitude = Number(item?.longitude);
    const radius = Number(item?.radius);
    if (!id || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || places.some((p) => p.id === id)) continue;
    places.push({ id, name, latitude, longitude, radius: Number.isFinite(radius) && radius > 0 ? Math.round(radius) : 150 });
    if (places.length >= MAX_PLACES) break;
  }
  return places;
}

/** Finds a saved place by id or name (exact, then prefix, then contained; case-insensitive). */
export function findPlace(places: SavedPlace[], query: string): SavedPlace | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return (
    places.find((p) => p.id.toLowerCase() === needle) ??
    places.find((p) => p.name.toLowerCase() === needle) ??
    places.find((p) => p.name.toLowerCase().startsWith(needle)) ??
    places.find((p) => p.name.toLowerCase().includes(needle))
  );
}

export class PlaceTriggers {
  private db: Database;
  private host: TriggerHost | null = null;
  private running: Promise<void> | null = null;
  private kickAgain = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    path: string,
    readonly config: EventsConfig,
    private readonly send: typeof fetch = fetch,
  ) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS place_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        place_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        t INTEGER NOT NULL,
        received INTEGER NOT NULL,
        status TEXT NOT NULL,
        UNIQUE (device_id, place_id, kind, t)
      );
      CREATE INDEX IF NOT EXISTS place_events_by_place ON place_events (device_id, place_id, t);
      CREATE TABLE IF NOT EXISTS triggers (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        place_id TEXT NOT NULL,
        place_name TEXT NOT NULL,
        on_event TEXT NOT NULL,
        note TEXT,
        repeat INTEGER NOT NULL,
        created INTEGER NOT NULL,
        expires INTEGER,
        status TEXT NOT NULL,
        fired_count INTEGER NOT NULL DEFAULT 0,
        last_fired INTEGER
      );
      CREATE INDEX IF NOT EXISTS triggers_by_place ON triggers (device_id, place_id, on_event, status);
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        test INTEGER NOT NULL,
        created INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL,
        delivered INTEGER,
        failed INTEGER,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (delivered, failed, next_attempt);
      CREATE TABLE IF NOT EXISTS locations (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        name TEXT NOT NULL,
        address TEXT,
        category TEXT,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        radius INTEGER,
        created INTEGER NOT NULL
      );
    `);
  }

  static open(dataDir: string, config: EventsConfig): PlaceTriggers {
    return new PlaceTriggers(join(dataDir, "triggers.sqlite"), config);
  }

  attach(host: TriggerHost) {
    this.host = host;
  }

  /** Confirms departures and retries deliveries in the background. */
  start() {
    this.timer ??= setInterval(() => void this.tick(), 10_000);
    this.timer.unref?.();
    void this.tick();
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.db.close();
  }

  /** Whether fired triggers have somewhere to go. */
  get configured(): boolean {
    return Boolean(this.config.webhookUrl && this.config.webhookSecret);
  }

  async tick(now = Date.now()) {
    this.confirmDepartures(now);
    await this.deliverDue(now);
  }

  // MARK: Place events from the phone

  /** An arrival, departure or state report from the phone's geofences. Idempotent: the phone may resend. */
  handleEvent(deviceId: string, raw: any, now = Date.now()): { ok: boolean; error?: string; result?: string } {
    const kind = raw?.kind as PlaceEventKind;
    if (!["arrive", "leave", "inside", "outside"].includes(kind)) return { ok: false, error: "Invalid place event kind" };
    const placeId = typeof raw?.place?.id === "string" ? raw.place.id.trim().slice(0, 100) : "";
    if (!placeId) return { ok: false, error: "A place event needs place.id" };
    const parsed = typeof raw?.timestamp === "string" ? Date.parse(raw.timestamp) : NaN;
    const t = Number.isFinite(parsed) ? Math.min(parsed, now) : now;

    const inserted = this.db
      .query("INSERT OR IGNORE INTO place_events (device_id, place_id, kind, t, received, status) VALUES (?, ?, ?, ?, ?, 'new') RETURNING id")
      .get(deviceId, placeId, kind, t, now) as Row | null;
    const who = `${this.deviceName(deviceId)}: place ${shortId(placeId)}`;
    if (!inserted) {
      log(`${who} ${kind} resent (already recorded)`);
      return { ok: true, result: "duplicate" };
    }
    const result = this.apply(deviceId, placeId, kind, t, Number(inserted.id), now);
    const late = now - t > 60_000 ? `, ${formatAge(now - t)} late` : "";
    log(`${who} ${kind} → ${result}${late}`);
    return { ok: true, result };
  }

  private apply(deviceId: string, placeId: string, kind: PlaceEventKind, t: number, eventId: number, now: number): string {
    const setStatus = (id: number, status: string) => this.db.query("UPDATE place_events SET status = ? WHERE id = ?").run(status, id);
    if (kind === "inside" || kind === "outside") {
      setStatus(eventId, "state");
      return kind === "inside" ? "there now" : "not there now";
    }
    const previous = this.db
      .query(
        `SELECT id, kind, t, status FROM place_events
         WHERE device_id = ? AND place_id = ? AND id != ? AND t <= ? AND status IN ('applied', 'pending', 'state')
         ORDER BY t DESC, id DESC LIMIT 1`,
      )
      .get(deviceId, placeId, eventId, t) as Row | null;

    if (kind === "arrive") {
      if (previous?.status === "pending") {
        // Back inside soon after "leaving": the departure was drift, and so is this arrival.
        if (t - previous.t < LEAVE_CONFIRM_MS) {
          setStatus(previous.id, "drift");
          setStatus(eventId, "drift");
          return "ignored (back within 2 minutes of leaving: GPS drift)";
        }
        this.confirmDeparture(previous as Row & { id: number; t: number }, deviceId, placeId, now);
      } else if (previous && (previous.kind === "arrive" || previous.kind === "inside")) {
        setStatus(eventId, "duplicate");
        return "ignored (already there)";
      }
      setStatus(eventId, "applied");
      return `arrived${this.fire(deviceId, placeId, "arrive", t, now)}`;
    }

    if (previous && (previous.kind === "leave" || previous.kind === "outside")) {
      setStatus(eventId, "duplicate");
      return "ignored (already away)";
    }
    setStatus(eventId, "pending");
    return "leaving (confirmed after 2 minutes away)";
  }

  /** Departures that stayed departures for LEAVE_CONFIRM_MS. */
  confirmDepartures(now = Date.now()) {
    const due = this.db
      .query("SELECT id, device_id, place_id, t FROM place_events WHERE status = 'pending' AND t <= ?")
      .all(now - LEAVE_CONFIRM_MS) as Row[];
    for (const row of due) this.confirmDeparture(row, row.device_id, row.place_id, now);
  }

  private confirmDeparture(row: Row, deviceId: string, placeId: string, now: number) {
    this.db.query("UPDATE place_events SET status = 'applied' WHERE id = ?").run(row.id);
    const fired = this.fire(deviceId, placeId, "leave", Number(row.t), now);
    log(`${this.deviceName(deviceId)}: place ${shortId(placeId)} left (confirmed)${fired}`);
  }

  /** Fires the armed triggers for this arrival or departure. Returns a note for the log. */
  private fire(deviceId: string, placeId: string, on: TriggerOn, t: number, now: number): string {
    if (now - t > STALE_EVENT_MS) return ` (reached the server ${formatAge(now - t)} late: triggers not fired)`;
    const rows = this.db
      .query("SELECT * FROM triggers WHERE device_id = ? AND place_id = ? AND on_event = ? AND status = 'active' ORDER BY created")
      .all(deviceId, placeId, on) as Row[];
    const fired: string[] = [];
    let unwatched = false;
    for (const row of rows) {
      const trigger = toTrigger(row);
      if (trigger.expires !== undefined && trigger.expires < t) {
        this.db.query("UPDATE triggers SET status = 'expired' WHERE id = ?").run(trigger.id);
        unwatched ||= isLocationId(placeId);
        continue;
      }
      // Made after this happened (an old event the phone uploaded late).
      if (trigger.created > t) continue;
      this.enqueue(trigger, t, false, now);
      this.db
        .query("UPDATE triggers SET fired_count = fired_count + 1, last_fired = ?, status = ? WHERE id = ?")
        .run(t, trigger.repeat ? "active" : "done", trigger.id);
      fired.push(trigger.id);
      unwatched ||= isLocationId(placeId) && !trigger.repeat;
    }
    // A found location nothing waits on any more: the phone can stop watching it.
    if (unwatched) this.host?.watchChanged?.(deviceId, false);
    if (fired.length) void this.deliverDue(now);
    return fired.length ? `, fired ${fired.join(", ")}` : "";
  }

  // MARK: State

  placeStatus(deviceId: string, placeId: string): PlaceStatus {
    const events = this.db
      .query(
        `SELECT kind, t, status FROM place_events
         WHERE device_id = ? AND place_id = ? AND status IN ('applied', 'pending', 'state')
         ORDER BY t DESC, id DESC LIMIT 50`,
      )
      .all(deviceId, placeId) as Row[];
    const latest = events[0];
    const status: PlaceStatus = { inside: latest ? latest.kind === "arrive" || latest.kind === "inside" : null };
    if (latest && latest.status !== "state") status.since = Number(latest.t);
    if (latest?.status === "pending") status.leaving = true;
    const arrival = events.find((e) => e.kind === "arrive" && e.status === "applied");
    const departure = events.find((e) => e.kind === "leave" && e.status !== "state");
    if (arrival) status.lastArrival = Number(arrival.t);
    if (departure) status.lastDeparture = Number(departure.t);
    return status;
  }

  // MARK: Triggers

  createTrigger(
    deviceId: string,
    place: SavedPlace,
    options: { on: TriggerOn; note?: string; repeat?: boolean; expires?: number },
    now = Date.now(),
  ): PlaceTrigger {
    const id = `trg_${randomBytes(6).toString("hex")}`;
    const note = options.note?.trim().slice(0, MAX_NOTE) || null;
    this.db
      .query(
        `INSERT INTO triggers (id, device_id, place_id, place_name, on_event, note, repeat, created, expires, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      )
      .run(id, deviceId, place.id, place.name, options.on, note, options.repeat ? 1 : 0, now, options.expires ?? null);
    log(`${this.deviceName(deviceId)}: trigger ${id} armed (${options.on}, place ${shortId(place.id)}${options.repeat ? ", every time" : ", once"})`);
    return this.trigger(deviceId, id)!;
  }

  /** Arms a trigger at a found location; the phone is told to start watching it. */
  createLocationTrigger(
    deviceId: string,
    location: FoundLocation,
    radius: number,
    options: { on: TriggerOn; note?: string; repeat?: boolean; expires?: number },
    now = Date.now(),
  ): PlaceTrigger {
    const meters = Math.round(Math.min(Math.max(radius, MIN_LOCATION_RADIUS), MAX_LOCATION_RADIUS));
    this.db.query("UPDATE locations SET radius = ? WHERE id = ? AND device_id = ?").run(meters, location.id, deviceId);
    const trigger = this.createTrigger(
      deviceId,
      { id: location.id, name: location.name, latitude: location.latitude, longitude: location.longitude, radius: meters },
      options,
      now,
    );
    this.host?.watchChanged?.(deviceId, true);
    return trigger;
  }

  // MARK: Found locations

  /** Keeps search results so a trigger can use one by id. */
  saveLocations(deviceId: string, items: Omit<FoundLocation, "id" | "created">[], now = Date.now()): FoundLocation[] {
    const insert = this.db.query(
      "INSERT INTO locations (id, device_id, name, address, category, latitude, longitude, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    return items.map((item) => {
      const id = `loc_${randomBytes(6).toString("hex")}`;
      insert.run(id, deviceId, item.name, item.address ?? null, item.category ?? null, item.latitude, item.longitude, now);
      return { ...item, id, created: now };
    });
  }

  location(deviceId: string, id: string): FoundLocation | undefined {
    const row = this.db.query("SELECT * FROM locations WHERE device_id = ? AND id = ?").get(deviceId, id.trim()) as Row | null;
    return row ? toLocation(row) : undefined;
  }

  /** The found locations a device should watch: those an armed, unexpired trigger waits on. */
  watchList(deviceId: string, now = Date.now()): SavedPlace[] {
    const rows = this.db
      .query(
        `SELECT * FROM locations WHERE device_id = ? AND id IN (
           SELECT place_id FROM triggers WHERE device_id = ? AND status = 'active' AND (expires IS NULL OR expires > ?)
         ) ORDER BY created`,
      )
      .all(deviceId, deviceId, now) as Row[];
    return rows.map((row) => {
      const location = toLocation(row);
      return { id: location.id, name: location.name, latitude: location.latitude, longitude: location.longitude, radius: location.radius ?? DEFAULT_LOCATION_RADIUS };
    });
  }

  trigger(deviceId: string, id: string): PlaceTrigger | undefined {
    const row = this.db.query("SELECT * FROM triggers WHERE device_id = ? AND id = ?").get(deviceId, id.trim()) as Row | null;
    return row ? this.withDelivery(toTrigger(row)) : undefined;
  }

  triggers(deviceId: string, which: "active" | "all" = "active"): PlaceTrigger[] {
    const rows = (
      which === "active"
        ? this.db.query("SELECT * FROM triggers WHERE device_id = ? AND status = 'active' ORDER BY created DESC").all(deviceId)
        : this.db.query("SELECT * FROM triggers WHERE device_id = ? ORDER BY created DESC LIMIT 100").all(deviceId)
    ) as Row[];
    return rows.map((row) => this.withDelivery(toTrigger(row)));
  }

  cancelTrigger(deviceId: string, id: string): PlaceTrigger | undefined {
    const trigger = this.trigger(deviceId, id);
    if (!trigger) return undefined;
    if (trigger.status === "active") {
      this.db.query("UPDATE triggers SET status = 'cancelled' WHERE id = ?").run(trigger.id);
      log(`${this.deviceName(deviceId)}: trigger ${trigger.id} cancelled`);
      if (isLocationId(trigger.placeId)) this.host?.watchChanged?.(deviceId, false);
    }
    return this.trigger(deviceId, trigger.id);
  }

  /** Sends a test event for a trigger right away (it stays armed). One attempt; the result says how it went. */
  async testTrigger(deviceId: string, id: string, now = Date.now()): Promise<{ ok: boolean; eventId: string; status?: number; error?: string }> {
    const trigger = this.trigger(deviceId, id);
    if (!trigger) return { ok: false, eventId: "", error: "not_found" };
    const eventId = this.enqueue(trigger, now, true, now);
    const row = this.db.query("SELECT * FROM deliveries WHERE id = ?").get(eventId) as Row;
    const result = await this.attempt(row, now);
    return { eventId, ...result };
  }

  private withDelivery(trigger: PlaceTrigger): PlaceTrigger {
    const row = this.db
      .query("SELECT created, delivered, failed, last_error, test FROM deliveries WHERE trigger_id = ? ORDER BY created DESC LIMIT 1")
      .get(trigger.id) as Row | null;
    if (row) {
      trigger.lastDelivery = {
        at: Number(row.delivered ?? row.failed ?? row.created),
        state: row.delivered ? "delivered" : row.failed ? "failed" : "retrying",
        test: row.test === 1,
        ...(row.last_error && !row.delivered ? { error: String(row.last_error) } : {}),
      };
    }
    return trigger;
  }

  // MARK: Delivery

  private enqueue(trigger: PlaceTrigger, t: number, test: boolean, now: number): string {
    const device = this.host?.device(trigger.deviceId);
    const timeZone = isValidTimeZone(device?.timeZone) ? device!.timeZone! : "UTC";
    const place = device?.places.find((p) => p.id === trigger.placeId)?.name ?? trigger.placeName;
    const id = `evt_${randomBytes(9).toString("base64url")}`;
    const clock = formatInZone(t, timeZone).slice(11, 16);
    const happened = trigger.on === "arrive" ? `arrived at ${place}` : `left ${place}`;
    const data = strip({
      trigger_id: trigger.id,
      place,
      kind: trigger.on,
      occurred_at: formatInZone(t, timeZone),
      time_zone: timeZone,
      note: trigger.note,
      repeat: trigger.repeat,
      test,
      device: device?.name,
      summary: test
        ? `Test event for trigger ${trigger.id} (${trigger.on} ${place}). Nothing happened; the subscription works.${trigger.note ? ` Note: ${trigger.note}` : ""}`
        : `The user ${happened} at ${clock}.${trigger.note ? ` Note: ${trigger.note}` : ""}`,
    });
    const payload = { id, trigger: trigger.id, place, kind: trigger.on, occurred_at_ms: t, data };
    this.db
      .query("INSERT INTO deliveries (id, trigger_id, device_id, payload, test, created, next_attempt) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, trigger.id, trigger.deviceId, JSON.stringify(payload), test ? 1 : 0, now, now);
    return id;
  }

  /**
   * Sends whatever is due. Safe to call often: one run at a time; a call during a run makes it go round again,
   * and resolves when that run is done.
   */
  deliverDue(now?: number): Promise<void> {
    if (this.running) {
      this.kickAgain = true;
      return this.running;
    }
    const run = async () => {
      do {
        this.kickAgain = false;
        const due = this.db
          .query("SELECT * FROM deliveries WHERE delivered IS NULL AND failed IS NULL AND next_attempt <= ? ORDER BY created LIMIT 20")
          .all(now ?? Date.now()) as Row[];
        for (const row of due) await this.attempt(row, now ?? Date.now());
      } while (this.kickAgain);
    };
    // Cleared in a later microtask, so a run that finishes synchronously can't leave a stale promise behind.
    const running: Promise<void> = run()
      .catch((error) => log(`delivery run failed: ${String(error)}`))
      .finally(() => {
        if (this.running === running) this.running = null;
      });
    this.running = running;
    return running;
  }

  private async attempt(row: Row, now: number): Promise<{ ok: boolean; status?: number; error?: string }> {
    const attempts = Number(row.attempts) + 1;
    const test = row.test === 1;
    if (!this.configured) {
      this.db.query("UPDATE deliveries SET failed = ?, attempts = ?, last_error = ? WHERE id = ?").run(now, attempts, "no webhook configured", row.id);
      log(`event ${row.id} (trigger ${row.trigger_id}) not sent: no webhook configured`);
      if (!test) await this.fallback(row);
      return { ok: false, error: "No webhook is configured on the server (EVENTS_WEBHOOK_URL and EVENTS_WEBHOOK_SECRET)." };
    }
    const body = JSON.stringify({ ...JSON.parse(row.payload), sent_at: new Date(now).toISOString(), attempt: attempts });
    const signature = `sha256=${createHmac("sha256", this.config.webhookSecret!).update(body).digest("hex")}`;
    let status = 0;
    let error: string | undefined;
    const started = performance.now();
    try {
      const response = await this.send(this.config.webhookUrl!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "agent-utilities",
          "x-agent-utilities-event": String(row.id),
          "x-agent-utilities-signature": signature,
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      status = response.status;
      if (response.ok) {
        this.db.query("UPDATE deliveries SET delivered = ?, attempts = ?, last_error = NULL WHERE id = ?").run(Date.now(), attempts, row.id);
        log(`event ${row.id} (trigger ${row.trigger_id}${test ? ", test" : ""}) delivered: HTTP ${status} in ${Math.round(performance.now() - started)} ms, attempt ${attempts}`);
        return { ok: true, status };
      }
      const text = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
      error = `HTTP ${status}${text ? `: ${text}` : ""}`;
    } catch (caught) {
      error = (caught as Error)?.name === "TimeoutError" ? "timed out after 15 s" : String((caught as Error)?.message ?? caught);
    }

    // A 4xx other than a rate limit won't get better by retrying (a wrong secret, a removed webhook).
    const permanent = status >= 400 && status < 500 && ![408, 425, 429].includes(status);
    if (test || permanent || now - Number(row.created) >= DELIVERY_GIVE_UP_MS) {
      this.db.query("UPDATE deliveries SET failed = ?, attempts = ?, last_error = ? WHERE id = ?").run(now, attempts, error ?? null, row.id);
      log(`event ${row.id} (trigger ${row.trigger_id}${test ? ", test" : ""}) failed for good after ${attempts} attempt(s): ${error}`);
      if (!test) await this.fallback(row);
      return { ok: false, status: status || undefined, error };
    }
    const delay = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)]!;
    this.db.query("UPDATE deliveries SET attempts = ?, last_error = ?, next_attempt = ? WHERE id = ?").run(attempts, error ?? null, now + delay, row.id);
    log(`event ${row.id} (trigger ${row.trigger_id}) attempt ${attempts} failed (${error}); retrying in ${Math.round(delay / 1000)} s`);
    return { ok: false, status: status || undefined, error };
  }

  /** The agent couldn't be reached: tell the owner directly, so the reminder isn't lost. */
  private async fallback(row: Row) {
    if (!this.host) return;
    try {
      const payload = JSON.parse(row.payload);
      const title = payload.kind === "arrive" ? `Arrived at ${payload.place}` : `Left ${payload.place}`;
      const note = payload.data?.note ? String(payload.data.note) : "A place trigger fired.";
      const sent = await this.host.notify(row.device_id, title, `${note}\n(Your assistant couldn't be reached, so this came straight from Agent Utilities.)`);
      log(`event ${row.id}: owner notified directly ${sent ? "" : "(failed)"}`.trim());
    } catch (error) {
      log(`event ${row.id}: couldn't notify the owner: ${String(error)}`);
    }
  }

  // MARK: Upkeep

  deliveryStats(): { pending: number; failedLastDay: number } {
    const pending = this.db.query("SELECT count(*) AS n FROM deliveries WHERE delivered IS NULL AND failed IS NULL").get() as Row;
    const failed = this.db.query("SELECT count(*) AS n FROM deliveries WHERE failed >= ? AND test = 0").get(Date.now() - 86_400_000) as Row;
    return { pending: Number(pending.n), failedLastDay: Number(failed.n) };
  }

  prune(now = Date.now()) {
    const cutoff = now - 90 * 86_400_000;
    this.db.query("DELETE FROM place_events WHERE t < ?").run(cutoff);
    this.db.query("DELETE FROM deliveries WHERE created < ?").run(now - 30 * 86_400_000);
    this.db.query("DELETE FROM triggers WHERE status != 'active' AND coalesce(last_fired, created) < ?").run(cutoff);
    this.db
      .query("DELETE FROM locations WHERE created < ? AND id NOT IN (SELECT place_id FROM triggers)")
      .run(now - LOCATION_RETENTION_MS);
  }

  private deviceName(deviceId: string): string {
    return this.host?.device(deviceId)?.name ?? deviceId.slice(0, 8);
  }
}

function toTrigger(row: Row): PlaceTrigger {
  return {
    id: row.id,
    deviceId: row.device_id,
    placeId: row.place_id,
    placeName: row.place_name,
    on: row.on_event,
    note: row.note ?? undefined,
    repeat: row.repeat === 1,
    created: Number(row.created),
    expires: row.expires === null ? undefined : Number(row.expires),
    status: row.status,
    firedCount: Number(row.fired_count),
    lastFired: row.last_fired === null ? undefined : Number(row.last_fired),
  };
}

function toLocation(row: Row): FoundLocation {
  return {
    id: row.id,
    name: row.name,
    address: row.address ?? undefined,
    category: row.category ?? undefined,
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    radius: row.radius === null ? undefined : Number(row.radius),
    created: Number(row.created),
  };
}

function strip<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as T;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function formatAge(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}
