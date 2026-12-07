export interface Coordinate {
  latitude: number;
  longitude: number;
}

/** Great-circle distance in meters. */
export function distanceMeters(a: Coordinate, b: Coordinate): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** Calendar parts of an instant in a time zone. */
function zonedParts(ms: number, timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(ms))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour! % 24, minute: parts.minute!, second: parts.second! };
}

/** The zone's UTC offset at an instant, in minutes (60 for UTC+1). */
export function offsetMinutes(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

export function isValidTimeZone(timeZone: string | undefined): timeZone is string {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** ISO 8601 in the zone's local time with its offset, e.g. 2026-12-07T14:05:00+00:00. */
export function formatInZone(ms: number, timeZone: string): string {
  const p = zonedParts(ms, timeZone);
  const offset = offsetMinutes(ms, timeZone);
  const pad = (n: number, width = 2) => String(Math.abs(n)).padStart(width, "0");
  const sign = offset < 0 ? "-" : "+";
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

/** The instant a local wall-clock time happens in a zone (the later one if a DST change repeats it). */
export function zonedTime(timeZone: string, year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = wall - offsetMinutes(wall, timeZone) * 60_000;
  guess = wall - offsetMinutes(guess, timeZone) * 60_000;
  return guess;
}

/** Local midnight of the day containing `ms`, shifted by whole days. */
export function startOfDay(ms: number, timeZone: string, dayOffset = 0): number {
  const p = zonedParts(ms, timeZone);
  return zonedTime(timeZone, p.year, p.month, p.day + dayOffset);
}

/**
 * Parses a time an agent gave: an ISO 8601 instant with Z or an offset, a local date-time without one (read in
 * the user's zone), or a bare date (local midnight). Returns NaN when it isn't a date.
 */
export function parseTime(value: string, timeZone: string): number {
  const trimmed = value.trim();
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/.exec(trimmed);
  if (local) {
    const [, y, mo, d, h, mi, s] = local;
    return zonedTime(timeZone, Number(y), Number(mo), Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0));
  }
  return Date.parse(trimmed);
}
