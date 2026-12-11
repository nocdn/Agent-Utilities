import { Database } from "bun:sqlite";
import { join } from "node:path";
import { distanceMeters } from "./geo";

/**
 * Location history, kept in SQLite (bun:sqlite, no dependencies) next to state.json.
 *
 * Points come from every fix the phone reports: significant-change updates, agent requests and manual sends.
 * Visits come from iOS's visit monitoring (arriving at and leaving a place). Both are idempotent, keyed by
 * device and time, so the phone can safely resend a queued batch.
 */

/**
 * Fixes worse than this are rough: a cell tower's guess when the phone had no GPS or Wi-Fi (the Tube), often
 * kilometres off. They're stored, but never drawn into a route or used as where a stay was. The phone's
 * `LocationHistoryRecorder.roughAbove` is the same number.
 */
export const ROUGH_ACCURACY_M = 200;

export function isRough(fix: { accuracy?: number }): boolean {
  return (fix.accuracy ?? 0) > ROUGH_ACCURACY_M;
}

export interface HistoryPoint {
  /** When the phone took the fix (ms since epoch). */
  t: number;
  lat: number;
  lon: number;
  accuracy?: number;
  altitude?: number;
  speed?: number;
  course?: number;
  /** update (significant change) | geofence (moving geofence) | retry (after a rough fix) | request (agent asked) | manual */
  source: string;
  /** A short address, when the phone looked one up for this fix. */
  place?: string;
  /** When the server received it (ms since epoch). */
  received: number;
}

export interface HistoryVisit {
  key: string;
  /** Null when iOS didn't see the arrival (the stay began before monitoring did). */
  arrival: number | null;
  /** Null while the user is still there. */
  departure: number | null;
  lat: number;
  lon: number;
  accuracy?: number;
  name?: string;
  address?: string;
  city?: string;
  country?: string;
  received: number;
}

export interface HistoryStats {
  points: number;
  visits: number;
  firstAt?: number;
  lastAt?: number;
  lastReceivedAt?: number;
}

type Row = Record<string, any>;

const optional = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const text = (value: unknown, max = 300) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);

export function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[history]", ...parts);
}

export class LocationHistory {
  private db: Database;

  constructor(
    path: string,
    /** Points and visits older than this are deleted; 0 keeps everything. */
    readonly retentionDays: number,
  ) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS points (
        device_id TEXT NOT NULL,
        t INTEGER NOT NULL,
        source TEXT NOT NULL,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        accuracy REAL,
        altitude REAL,
        speed REAL,
        course REAL,
        place TEXT,
        received INTEGER NOT NULL,
        PRIMARY KEY (device_id, t, source)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS visits (
        device_id TEXT NOT NULL,
        key TEXT NOT NULL,
        arrival INTEGER,
        departure INTEGER,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        accuracy REAL,
        name TEXT,
        address TEXT,
        city TEXT,
        country TEXT,
        received INTEGER NOT NULL,
        PRIMARY KEY (device_id, key)
      );
      CREATE INDEX IF NOT EXISTS visits_by_start ON visits (device_id, arrival);
    `);
  }

  static open(dataDir: string, retentionDays: number): LocationHistory {
    const path = join(dataDir, "history.sqlite");
    const history = new LocationHistory(path, retentionDays);
    const totals = history.db.query("SELECT (SELECT count(*) FROM points) AS points, (SELECT count(*) FROM visits) AS visits").get() as Row;
    log(`database ${path}: ${totals.points} point(s), ${totals.visits} visit(s); keeping ${retentionDays > 0 ? `${retentionDays} days` : "everything"}`);
    return history;
  }

  close() {
    this.db.close();
  }

  /** Stores a fix. Returns false for a duplicate (the same fix sent twice). */
  addPoint(deviceId: string, point: Omit<HistoryPoint, "received"> & { received?: number }): boolean {
    const result = this.db
      .query(
        `INSERT OR IGNORE INTO points (device_id, t, source, lat, lon, accuracy, altitude, speed, course, place, received)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        deviceId,
        Math.round(point.t),
        point.source,
        point.lat,
        point.lon,
        optional(point.accuracy) ?? null,
        optional(point.altitude) ?? null,
        optional(point.speed) ?? null,
        optional(point.course) ?? null,
        text(point.place) ?? null,
        point.received ?? Date.now(),
      );
    return result.changes > 0;
  }

  /**
   * Stores a visit. iOS reports a visit twice: on arrival (no departure yet) and again on departure, with the
   * same arrival time. The second report completes the first. Returns what happened.
   */
  addVisit(deviceId: string, visit: Omit<HistoryVisit, "key" | "received"> & { received?: number }): "added" | "updated" | "unchanged" {
    const received = visit.received ?? Date.now();
    const arrival = visit.arrival === null ? null : Math.round(visit.arrival);
    const departure = visit.departure === null ? null : Math.round(visit.departure);
    if (arrival === null && departure === null) return "unchanged";

    // Find the report this one completes: same arrival (give or take two minutes) at the same place.
    let existing: Row | null = null;
    if (arrival !== null) {
      const candidates = this.db
        .query("SELECT * FROM visits WHERE device_id = ? AND arrival BETWEEN ? AND ? ORDER BY abs(arrival - ?) LIMIT 3")
        .all(deviceId, arrival - 120_000, arrival + 120_000, arrival) as Row[];
      existing = candidates.find((row) => distanceMeters({ latitude: row.lat, longitude: row.lon }, { latitude: visit.lat, longitude: visit.lon }) < 250) ?? null;
    } else {
      existing = this.db.query("SELECT * FROM visits WHERE device_id = ? AND key = ?").get(deviceId, `d:${departure}`) as Row | null;
    }

    if (existing) {
      const merged = {
        departure: departure ?? existing.departure,
        // The departure report's coordinate averages the whole stay, so it's the better one.
        lat: departure !== null ? visit.lat : existing.lat,
        lon: departure !== null ? visit.lon : existing.lon,
        accuracy: departure !== null ? (optional(visit.accuracy) ?? existing.accuracy) : existing.accuracy,
        name: text(visit.name) ?? existing.name,
        address: text(visit.address) ?? existing.address,
        city: text(visit.city, 120) ?? existing.city,
        country: text(visit.country, 120) ?? existing.country,
      };
      const changed = (Object.keys(merged) as (keyof typeof merged)[]).some((k) => (merged[k] ?? null) !== (existing![k] ?? null));
      if (!changed) return "unchanged";
      this.db
        .query(
          `UPDATE visits SET departure = ?, lat = ?, lon = ?, accuracy = ?, name = ?, address = ?, city = ?, country = ?, received = ?
           WHERE device_id = ? AND key = ?`,
        )
        .run(merged.departure ?? null, merged.lat, merged.lon, merged.accuracy ?? null, merged.name ?? null, merged.address ?? null,
          merged.city ?? null, merged.country ?? null, received, deviceId, existing.key);
      return "updated";
    }

    this.db
      .query(
        `INSERT OR IGNORE INTO visits (device_id, key, arrival, departure, lat, lon, accuracy, name, address, city, country, received)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(deviceId, arrival !== null ? `a:${arrival}` : `d:${departure}`, arrival, departure, visit.lat, visit.lon,
        optional(visit.accuracy) ?? null, text(visit.name) ?? null, text(visit.address) ?? null, text(visit.city, 120) ?? null,
        text(visit.country, 120) ?? null, received);
    return "added";
  }

  /** Points taken within [from, to], oldest first. */
  points(deviceId: string, from: number, to: number): HistoryPoint[] {
    return (this.db
      .query("SELECT * FROM points WHERE device_id = ? AND t BETWEEN ? AND ? ORDER BY t")
      .all(deviceId, from, to) as Row[]).map(toPoint);
  }

  /** The newest point before a time (where the user was when a range starts), leaving out rough ones. */
  pointBefore(deviceId: string, time: number): HistoryPoint | undefined {
    const row = this.db.query("SELECT * FROM points WHERE device_id = ? AND t < ? AND coalesce(accuracy, 0) <= ? ORDER BY t DESC LIMIT 1").get(deviceId, time, ROUGH_ACCURACY_M) as Row | null;
    return row ? toPoint(row) : undefined;
  }

  /** Visits that overlap [from, to], oldest first. Open visits (no departure) overlap everything after their arrival. */
  visits(deviceId: string, from: number, to: number): HistoryVisit[] {
    return (this.db
      .query(
        `SELECT * FROM visits WHERE device_id = ? AND coalesce(arrival, departure) <= ? AND coalesce(departure, 8640000000000000) >= ?
         ORDER BY coalesce(arrival, departure)`,
      )
      .all(deviceId, to, from) as Row[]).map(toVisit);
  }

  /** The first visit that starts after a time: it ends an open visit whose departure iOS never reported. */
  visitAfter(deviceId: string, time: number): HistoryVisit | undefined {
    const row = this.db
      .query("SELECT * FROM visits WHERE device_id = ? AND coalesce(arrival, departure) > ? ORDER BY coalesce(arrival, departure) LIMIT 1")
      .get(deviceId, time) as Row | null;
    return row ? toVisit(row) : undefined;
  }

  stats(deviceId: string): HistoryStats {
    const row = this.db
      .query(
        `SELECT (SELECT count(*) FROM points WHERE device_id = $id) AS points,
                (SELECT count(*) FROM visits WHERE device_id = $id) AS visits,
                (SELECT min(t) FROM points WHERE device_id = $id) AS firstAt,
                (SELECT max(t) FROM points WHERE device_id = $id) AS lastAt,
                (SELECT max(received) FROM (SELECT received FROM points WHERE device_id = $id
                   UNION ALL SELECT received FROM visits WHERE device_id = $id)) AS lastReceivedAt`,
      )
      .get({ id: deviceId }) as Row;
    return {
      points: row.points,
      visits: row.visits,
      firstAt: row.firstAt ?? undefined,
      lastAt: row.lastAt ?? undefined,
      lastReceivedAt: row.lastReceivedAt ?? undefined,
    };
  }

  /** Deletes everything stored for a device (the owner pressed Delete Location History). */
  deleteDevice(deviceId: string): { points: number; visits: number } {
    const points = this.db.query("DELETE FROM points WHERE device_id = ?").run(deviceId).changes;
    const visits = this.db.query("DELETE FROM visits WHERE device_id = ?").run(deviceId).changes;
    log(`deleted history of ${deviceId}: ${points} point(s), ${visits} visit(s)`);
    return { points, visits };
  }

  /** Drops data older than the retention period. */
  prune(now = Date.now()): { points: number; visits: number } {
    if (this.retentionDays <= 0) return { points: 0, visits: 0 };
    const cutoff = now - this.retentionDays * 86_400_000;
    const points = this.db.query("DELETE FROM points WHERE t < ?").run(cutoff).changes;
    const visits = this.db.query("DELETE FROM visits WHERE coalesce(departure, arrival) < ?").run(cutoff).changes;
    if (points || visits) log(`pruned ${points} point(s) and ${visits} visit(s) older than ${this.retentionDays} days`);
    return { points, visits };
  }
}

function toPoint(row: Row): HistoryPoint {
  return {
    t: row.t,
    lat: row.lat,
    lon: row.lon,
    accuracy: row.accuracy ?? undefined,
    altitude: row.altitude ?? undefined,
    speed: row.speed ?? undefined,
    course: row.course ?? undefined,
    source: row.source,
    place: row.place ?? undefined,
    received: row.received,
  };
}

function toVisit(row: Row): HistoryVisit {
  return {
    key: row.key,
    arrival: row.arrival ?? null,
    departure: row.departure ?? null,
    lat: row.lat,
    lon: row.lon,
    accuracy: row.accuracy ?? undefined,
    name: row.name ?? undefined,
    address: row.address ?? undefined,
    city: row.city ?? undefined,
    country: row.country ?? undefined,
    received: row.received,
  };
}
