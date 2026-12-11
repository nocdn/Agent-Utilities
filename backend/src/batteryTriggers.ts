import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { BatteryReading } from "./devices";
import { formatInZone, isValidTimeZone } from "./geo";
import { newEventId, type EventDelivery, type EventOutbox } from "./outbox";
import { MAX_NOTE, type TriggerStatus } from "./places";

/**
 * Battery triggers: "when my battery gets to 15%, …".
 *
 * iOS doesn't wake an app at a battery level, so the server asks the phone, but only while a trigger is armed and only
 * about as often as the battery could get there: rarely while it's far from the level, every 10 minutes just above it
 * (see checkDelay). A check is one push that the notification extension answers in well under a second, without
 * starting the app. Readings that arrive anyway (a hello, an agent's check) count too and push the next check back.
 *
 * When the level is reached, the trigger sends its event the way place triggers do (see EventOutbox).
 */

export interface BatteryTrigger {
  id: string;
  deviceId: string;
  /** Fires once the battery is at or below this. */
  percent: number;
  note?: string;
  /** Fires every time the battery drops to the level instead of once. */
  repeat: boolean;
  /** Waiting for the level. A repeating trigger that fired waits for a charge first (see REARM_PERCENT). */
  armed: boolean;
  created: number;
  expires?: number;
  status: TriggerStatus;
  firedCount: number;
  lastFired?: number;
  lastDelivery?: EventDelivery;
}

export interface BatteryHost {
  device(deviceId: string): { name: string; timeZone?: string; battery?: BatteryReading; batteryAt?: string } | undefined;
  /** Asks the phone for its battery, which comes back through `noteReading`. False when it didn't answer. */
  check(deviceId: string): Promise<boolean>;
}

/** iOS reports 5% steps, so 0% is the only reading below 5, and 100% the only one above 95. */
export const MIN_TRIGGER_PERCENT = 5;
export const MAX_TRIGGER_PERCENT = 95;
/** A repeating trigger fires again only after the battery was this far above its level, so a short top-up doesn't count. */
const REARM_PERCENT = 10;

const MINUTE = 60_000;
/**
 * The fastest drain the checks keep up with: 1% a minute, about twice what a game on a bright screen takes. From full to
 * 15% that's some 30 checks a day.
 */
const MS_PER_PERCENT = MINUTE;
const MIN_CHECK_MS = 10 * MINUTE;
/** For a phone that has sat at the same level for over an hour; someone may still pick it up and play a game. */
const MAX_IDLE_CHECK_MS = 20 * MINUTE;
const MIN_PLUGGED_CHECK_MS = 30 * MINUTE;
const MAX_RETRY_MS = 60 * MINUTE;

type Row = Record<string, any>;

function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[battery]", ...parts);
}

/** The reading in whole percent; undefined when the phone doesn't know. */
export function batteryPercent(reading: BatteryReading | undefined): number | undefined {
  return typeof reading?.level === "number" && reading.level >= 0 ? Math.round(reading.level * 100) : undefined;
}

export function isPluggedIn(reading: BatteryReading | undefined): boolean | undefined {
  if (reading?.state === "charging" || reading?.state === "full") return true;
  return reading?.state === "unplugged" ? false : undefined;
}

/**
 * How long the battery can be left alone.
 * - `distance`: how many percent it has to move before anything can fire.
 * - `unchangedMs`: how long it has read the same. A phone that sits idle for hours isn't asked every 10 minutes.
 */
export function checkDelay(distance: number, unchangedMs: number, pluggedIn: boolean): number {
  const delay = Math.max(distance * MS_PER_PERCENT, MIN_CHECK_MS, Math.min(unchangedMs / 4, MAX_IDLE_CHECK_MS));
  // It only drops after being unplugged, by when it has charged some more.
  return pluggedIn ? Math.max(delay, MIN_PLUGGED_CHECK_MS) : delay;
}

export class BatteryTriggers {
  private host: BatteryHost | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly checking = new Set<string>();
  /** Checks a phone didn't answer, since its last reading. */
  private readonly failures = new Map<string, { count: number; at: number }>();
  /** The last reading of each phone and since when it has been the same. */
  private readonly unchanged = new Map<string, { percent: number; since: number }>();

  constructor(
    private readonly db: Database,
    private readonly outbox: EventOutbox,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS battery_triggers (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        percent INTEGER NOT NULL,
        note TEXT,
        repeat INTEGER NOT NULL,
        armed INTEGER NOT NULL,
        created INTEGER NOT NULL,
        expires INTEGER,
        status TEXT NOT NULL,
        fired_count INTEGER NOT NULL DEFAULT 0,
        last_fired INTEGER
      );
      CREATE INDEX IF NOT EXISTS battery_triggers_active ON battery_triggers (status, device_id);
    `);
  }

  attach(host: BatteryHost) {
    this.host = host;
  }

  /** Checks batteries in the background, as long as a trigger waits on one. */
  start() {
    this.timer ??= setInterval(() => void this.tick(), MINUTE);
    this.timer.unref?.();
    void this.tick();
  }

  close() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Whether fired triggers have somewhere to go. */
  get configured(): boolean {
    return this.outbox.configured;
  }

  // MARK: Checks

  async tick(now = Date.now()) {
    this.db.query("UPDATE battery_triggers SET status = 'expired' WHERE status = 'active' AND expires <= ?").run(now);
    const devices = this.db.query("SELECT DISTINCT device_id FROM battery_triggers WHERE status = 'active'").all() as Row[];
    await Promise.all(devices.map((row) => this.checkIfDue(row.device_id, now)));
  }

  private async checkIfDue(deviceId: string, now: number) {
    if (!this.host || this.checking.has(deviceId) || now < this.nextCheck(deviceId, now)) return;
    this.checking.add(deviceId);
    const answered = await this.host.check(deviceId).catch(() => false);
    this.checking.delete(deviceId);
    if (answered) return;
    const count = (this.failures.get(deviceId)?.count ?? 0) + 1;
    this.failures.set(deviceId, { count, at: now });
    log(`${this.deviceName(deviceId)}: no answer (${count}), asking again in ${minutes(this.nextCheck(deviceId, now) - now)}`);
  }

  /** When the phone should be asked next; in the past when it's due. */
  nextCheck(deviceId: string, now = Date.now()): number {
    const failure = this.failures.get(deviceId);
    if (failure) return failure.at + Math.min(MIN_CHECK_MS * 2 ** (failure.count - 1), MAX_RETRY_MS);
    const device = this.host?.device(deviceId);
    const percent = batteryPercent(device?.battery);
    const at = Date.parse(device?.batteryAt ?? "");
    if (percent === undefined || !Number.isFinite(at)) return 0;
    const distance = Math.min(
      ...this.triggers(deviceId).map((trigger) => {
        if (trigger.armed) return Math.max(percent - trigger.percent, 0);
        const rearm = rearmPercent(trigger.percent);
        return Math.max(rearm - percent, 0) + rearm - trigger.percent;
      }),
    );
    const unchangedMs = Math.max(at - (this.unchanged.get(deviceId)?.since ?? at), 0);
    return at + checkDelay(distance, unchangedMs, isPluggedIn(device?.battery) === true);
  }

  /** The phone just reported its battery, whatever for: fires what the level was low enough for. */
  noteReading(deviceId: string, reading: BatteryReading, now = Date.now()) {
    const percent = batteryPercent(reading);
    if (percent === undefined) return;
    this.failures.delete(deviceId);
    if (this.unchanged.get(deviceId)?.percent !== percent) this.unchanged.set(deviceId, { percent, since: now });

    const waiting = this.triggers(deviceId);
    const fired: string[] = [];
    for (const trigger of waiting) {
      if (trigger.expires !== undefined && trigger.expires <= now) continue;
      if (trigger.armed && percent <= trigger.percent) {
        this.enqueue(trigger, reading, percent, false, now);
        this.db
          .query("UPDATE battery_triggers SET fired_count = fired_count + 1, last_fired = ?, armed = 0, status = ? WHERE id = ?")
          .run(now, trigger.repeat ? "active" : "done", trigger.id);
        fired.push(trigger.id);
      } else if (!trigger.armed && percent >= rearmPercent(trigger.percent)) {
        this.db.query("UPDATE battery_triggers SET armed = 1 WHERE id = ?").run(trigger.id);
      }
    }
    if (fired.length) void this.outbox.deliverDue(now);
    if (waiting.length) log(`${this.deviceName(deviceId)}: ${percent}% ${reading.state ?? ""}`.trim() + (fired.length ? `, fired ${fired.join(", ")}` : ""));
  }

  // MARK: Triggers

  createTrigger(
    deviceId: string,
    options: { percent: number; note?: string; repeat?: boolean; expires?: number },
    now = Date.now(),
  ): BatteryTrigger {
    const id = `trg_${randomBytes(6).toString("hex")}`;
    const current = batteryPercent(this.host?.device(deviceId)?.battery);
    // Already that low: a repeating trigger waits for the next time.
    const armed = !(options.repeat && current !== undefined && current <= options.percent);
    this.db
      .query(
        `INSERT INTO battery_triggers (id, device_id, percent, note, repeat, armed, created, expires, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      )
      .run(id, deviceId, options.percent, options.note?.trim().slice(0, MAX_NOTE) || null, options.repeat ? 1 : 0, armed ? 1 : 0, now, options.expires ?? null);
    log(`${this.deviceName(deviceId)}: trigger ${id} armed (${options.percent}%${options.repeat ? ", every time" : ", once"})`);
    return this.trigger(deviceId, id)!;
  }

  trigger(deviceId: string, id: string): BatteryTrigger | undefined {
    const row = this.db.query("SELECT * FROM battery_triggers WHERE device_id = ? AND id = ?").get(deviceId, id.trim()) as Row | null;
    return row ? this.toTrigger(row) : undefined;
  }

  /** The active triggers, newest first. */
  triggers(deviceId: string): BatteryTrigger[] {
    const rows = this.db.query("SELECT * FROM battery_triggers WHERE device_id = ? AND status = 'active' ORDER BY created DESC").all(deviceId) as Row[];
    return rows.map((row) => this.toTrigger(row));
  }

  cancelTrigger(deviceId: string, id: string): BatteryTrigger | undefined {
    const trigger = this.trigger(deviceId, id);
    if (trigger?.status !== "active") return trigger;
    this.db.query("UPDATE battery_triggers SET status = 'cancelled' WHERE id = ?").run(trigger.id);
    log(`${this.deviceName(deviceId)}: trigger ${trigger.id} cancelled`);
    return this.trigger(deviceId, trigger.id);
  }

  /** Sends a test event for a trigger right away (it stays armed). One attempt; the result says how it went. */
  async testTrigger(deviceId: string, id: string, now = Date.now()): Promise<{ ok: boolean; eventId: string; status?: number; error?: string }> {
    const trigger = this.trigger(deviceId, id);
    if (!trigger) return { ok: false, eventId: "", error: "not_found" };
    const reading = this.host?.device(deviceId)?.battery;
    const eventId = this.enqueue(trigger, reading, batteryPercent(reading) ?? trigger.percent, true, now);
    return { eventId, ...(await this.outbox.sendNow(eventId, now)) };
  }

  prune(now = Date.now()) {
    this.db.query("DELETE FROM battery_triggers WHERE status != 'active' AND coalesce(last_fired, created) < ?").run(now - 90 * 86_400_000);
  }

  private enqueue(trigger: BatteryTrigger, reading: BatteryReading | undefined, percent: number, test: boolean, now: number): string {
    const device = this.host?.device(trigger.deviceId);
    const timeZone = isValidTimeZone(device?.timeZone) ? device!.timeZone! : "UTC";
    const occurredAt = formatInZone(now, timeZone);
    const pluggedIn = isPluggedIn(reading);
    const note = trigger.note ? ` Note: ${trigger.note}` : "";
    const data = {
      trigger_id: trigger.id,
      kind: "battery",
      battery_percent: percent,
      trigger_percent: trigger.percent,
      ...(pluggedIn === undefined ? {} : { plugged_in: pluggedIn }),
      occurred_at: occurredAt,
      time_zone: timeZone,
      ...(trigger.note ? { note: trigger.note } : {}),
      repeat: trigger.repeat,
      test,
      ...(device ? { device: device.name } : {}),
      summary: test
        ? `Test event for trigger ${trigger.id} (battery at ${trigger.percent}%). Nothing happened; the subscription works.${note}`
        : `The user's iPhone battery was at ${percent}%${pluggedIn ? " and charging" : ""} at ${occurredAt.slice(11, 16)}, reaching the ${trigger.percent}% this trigger waited for.${note}`,
    };
    const id = newEventId();
    this.outbox.add(trigger.id, trigger.deviceId, { id, trigger: trigger.id, kind: "battery", occurred_at_ms: now, data }, test, now);
    return id;
  }

  private toTrigger(row: Row): BatteryTrigger {
    return {
      id: row.id,
      deviceId: row.device_id,
      percent: Number(row.percent),
      note: row.note ?? undefined,
      repeat: row.repeat === 1,
      armed: row.armed === 1,
      created: Number(row.created),
      expires: row.expires === null ? undefined : Number(row.expires),
      status: row.status,
      firedCount: Number(row.fired_count),
      lastFired: row.last_fired === null ? undefined : Number(row.last_fired),
      lastDelivery: this.outbox.last(row.id),
    };
  }

  private deviceName(deviceId: string): string {
    return this.host?.device(deviceId)?.name ?? deviceId.slice(0, 8);
  }
}

function rearmPercent(percent: number): number {
  return Math.min(percent + REARM_PERCENT, 100);
}

function minutes(ms: number): string {
  return `${Math.round(ms / MINUTE)}m`;
}
