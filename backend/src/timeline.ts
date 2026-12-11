import { distanceMeters, formatInZone, parseTime, startOfDay } from "./geo";
import { isRough, type HistoryPoint, type HistoryVisit } from "./history";

/** Ready-made ranges for get_location_history. Days follow the phone's time zone. */
export const RANGE_PRESETS = [
  "last_hour",
  "last_3_hours",
  "last_6_hours",
  "last_12_hours",
  "last_24_hours",
  "today",
  "yesterday",
  "last_7_days",
  "last_30_days",
] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const MAX_RANGE_DAYS = 366;

export interface ResolvedRange {
  from: number;
  to: number;
  label: string;
}

/**
 * Turns the tool's arguments into a time range: start/end win, then hours/days back from now, then a preset
 * (default last_24_hours).
 */
export function resolveRange(
  args: { range?: string; start?: string; end?: string; hours?: number; days?: number },
  now: number,
  timeZone: string,
): ResolvedRange | { error: string } {
  if (args.start !== undefined || args.end !== undefined) {
    if (args.start === undefined) return { error: "start is required when end is given." };
    const from = parseTime(String(args.start), timeZone);
    if (Number.isNaN(from)) return { error: `start isn't a date: ${args.start}. Use ISO 8601, e.g. 2026-12-07T09:00 or 2026-12-07.` };
    let to = now;
    if (args.end !== undefined) {
      const bareDate = /^\d{4}-\d{2}-\d{2}$/.test(String(args.end).trim());
      to = parseTime(String(args.end), timeZone);
      if (Number.isNaN(to)) return { error: `end isn't a date: ${args.end}. Use ISO 8601, e.g. 2026-12-07T18:00 or 2026-12-07.` };
      // A bare end date means "through that day".
      if (bareDate) to = startOfDay(to, timeZone, 1);
    }
    if (to <= from) return { error: "end must be after start." };
    if (to - from > MAX_RANGE_DAYS * DAY) return { error: `The range can be at most ${MAX_RANGE_DAYS} days.` };
    return { from, to: Math.min(to, now), label: "custom" };
  }
  if (args.hours !== undefined || args.days !== undefined) {
    const span = (Number(args.hours ?? 0) || 0) * HOUR + (Number(args.days ?? 0) || 0) * DAY;
    if (!(span > 0)) return { error: "hours or days must be a positive number." };
    if (span > MAX_RANGE_DAYS * DAY) return { error: `The range can be at most ${MAX_RANGE_DAYS} days.` };
    const label = args.days !== undefined && args.hours === undefined ? `last ${args.days} day(s)` : `last ${+(span / HOUR).toFixed(2)} hour(s)`;
    return { from: now - span, to: now, label };
  }
  const preset = (args.range ?? "last_24_hours") as RangePreset;
  switch (preset) {
    case "last_hour": return { from: now - HOUR, to: now, label: preset };
    case "last_3_hours": return { from: now - 3 * HOUR, to: now, label: preset };
    case "last_6_hours": return { from: now - 6 * HOUR, to: now, label: preset };
    case "last_12_hours": return { from: now - 12 * HOUR, to: now, label: preset };
    case "last_24_hours": return { from: now - DAY, to: now, label: preset };
    case "today": return { from: startOfDay(now, timeZone), to: now, label: preset };
    case "yesterday": return { from: startOfDay(now, timeZone, -1), to: startOfDay(now, timeZone), label: preset };
    case "last_7_days": return { from: now - 7 * DAY, to: now, label: preset };
    case "last_30_days": return { from: now - 30 * DAY, to: now, label: preset };
    default: return { error: `Unknown range "${args.range}". Use one of: ${RANGE_PRESETS.join(", ")}; or start/end; or hours/days.` };
  }
}

export interface Stay {
  kind: "stay";
  start: number;
  /** Null while the user is still there. */
  end: number | null;
  /** The stay began before the range or before iOS noticed it. */
  startApproximate: boolean;
  /** iOS never reported leaving: the end comes from the next place or point. */
  endApproximate: boolean;
  lat: number;
  lon: number;
  accuracy?: number;
  name?: string;
  address?: string;
  city?: string;
  country?: string;
  /** visit: iOS detected it. points: inferred from a long gap between location points. */
  source: "visit" | "points";
}

export interface Move {
  kind: "move";
  start: number;
  end: number;
  distance: number;
  points: number;
  from?: string;
  to?: string;
}

export type TimelineEntry = Stay | Move;

/** How far a point must be from a place before it counts as having left it. */
const LEFT_PLACE_METERS = 300;
/** A gap this long between two points is treated as a stay near the first one. */
const STAY_GAP_MS = 45 * 60_000;
/** Stays shorter than this aren't worth listing. */
const MIN_STAY_MS = 5 * 60_000;

function placeLabel(stay: Stay): string | undefined {
  return stay.name ?? stay.address ?? stay.city;
}

/**
 * Builds a chronological list of stays (from iOS visits, plus long gaps between points) and the moves
 * between them.
 */
export function buildTimeline(input: {
  points: HistoryPoint[];
  visits: HistoryVisit[];
  /** The newest point before the range: where the user was when it began. */
  before?: HistoryPoint;
  /** The first visit after the range's visits, which ends an open visit iOS never closed. */
  nextVisit?: HistoryVisit;
  from: number;
  to: number;
  now: number;
}): TimelineEntry[] {
  const { points, from, to, now } = input;
  const end = Math.min(to, now);
  const sortedVisits = [...input.visits].sort((a, b) => (a.arrival ?? a.departure ?? 0) - (b.arrival ?? b.departure ?? 0));

  // 1. Stays from visits, with open ones closed by the next visit or by the first point far from them.
  const stays: Stay[] = [];
  sortedVisits.forEach((visit, index) => {
    const start = visit.arrival ?? from;
    let stayEnd = visit.departure;
    let endApproximate = false;
    if (stayEnd === null) {
      const next = sortedVisits[index + 1] ?? (input.nextVisit && input.nextVisit.key !== visit.key ? input.nextVisit : undefined);
      const nextStart = next ? (next.arrival ?? next.departure ?? undefined) : undefined;
      const away = [...points, ...(input.before ? [input.before] : [])]
        .filter((p) => p.t > start + 60_000 && (nextStart === undefined || p.t < nextStart))
        .sort((a, b) => a.t - b.t)
        .find((p) => distanceMeters(asCoordinate(p), { latitude: visit.lat, longitude: visit.lon }) > Math.max(LEFT_PLACE_METERS, (p.accuracy ?? 0) * 1.5));
      const left = Math.min(away?.t ?? Infinity, nextStart ?? Infinity);
      if (Number.isFinite(left)) {
        stayEnd = left;
        endApproximate = true;
      }
    }
    stays.push({
      kind: "stay",
      start: Math.max(start, from),
      end: stayEnd === null ? null : Math.min(stayEnd, end),
      startApproximate: visit.arrival === null || visit.arrival < from,
      endApproximate,
      lat: visit.lat,
      lon: visit.lon,
      accuracy: visit.accuracy,
      name: visit.name,
      address: visit.address,
      city: visit.city,
      country: visit.country,
      source: "visit",
    });
  });

  const covered = (t: number) => stays.some((s) => t >= s.start - 60_000 && t <= (s.end ?? end) + 60_000);

  // 2. Stays inferred from points: significant-change updates stop while the phone stays put, so a long gap
  // after a point means the user stayed near it. Later fixes close by (GPS jitter, an agent's request) don't end
  // the stay; the first one far away does.
  const series = [...(input.before ? [input.before] : []), ...points];
  for (let i = 0; i < series.length; i++) {
    const point = series[i]!;
    // A rough fix can show the user left (it's far away even allowing for its error), but not where they stayed.
    if (isRough(point)) continue;
    let j = i + 1;
    while (j < series.length && distanceMeters(asCoordinate(series[j]!), asCoordinate(point)) <= Math.max(LEFT_PLACE_METERS, (series[j]!.accuracy ?? 0) * 1.5)) j++;
    const stayEnd = j < series.length ? series[j]!.t : null;
    if ((stayEnd ?? end) - point.t < STAY_GAP_MS) continue;
    const start = Math.max(point.t, from);
    if (covered(start + 60_000) || (stayEnd !== null && covered(stayEnd - 60_000))) continue;
    if ((stayEnd ?? end) - start < MIN_STAY_MS) continue;
    i = j - 1;
    stays.push({
      kind: "stay",
      start,
      end: stayEnd,
      startApproximate: point.t < from,
      endApproximate: true,
      lat: point.lat,
      lon: point.lon,
      accuracy: point.accuracy,
      address: point.place,
      source: "points",
    });
  }

  stays.sort((a, b) => a.start - b.start);
  const kept = mergeStays(stays.filter((s) => (s.end ?? end) - s.start >= MIN_STAY_MS || s.end === null));

  // 3. Moves: the points between one stay and the next (and before the first or after the last).
  const timeline: TimelineEntry[] = [];
  let cursor = from;
  let previous: Stay | undefined;
  const addMove = (moveStart: number, moveEnd: number, next?: Stay) => {
    // Rough fixes would zigzag the route and inflate its distance.
    const inside = points.filter((p) => p.t >= moveStart && p.t <= moveEnd && !isRough(p));
    const path = [
      ...(previous ? [{ latitude: previous.lat, longitude: previous.lon }] : []),
      ...inside.map(asCoordinate),
      ...(next ? [{ latitude: next.lat, longitude: next.lon }] : []),
    ];
    if (inside.length === 0 && !(previous && next)) return;
    let distance = 0;
    for (let i = 1; i < path.length; i++) distance += distanceMeters(path[i - 1]!, path[i]!);
    // Less than this without a stay at each end is jitter around a place, not a journey.
    if (distance < LEFT_PLACE_METERS && !(previous && next)) return;
    const start = previous ? moveStart : (inside[0]?.t ?? moveStart);
    const stop = next ? moveEnd : (inside.at(-1)?.t ?? moveEnd);
    if (stop <= start && inside.length < 2) return;
    timeline.push({
      kind: "move",
      start,
      end: Math.max(stop, start),
      distance,
      points: inside.length,
      from: previous ? placeLabel(previous) : undefined,
      to: next ? placeLabel(next) : undefined,
    });
  };
  for (const stay of kept) {
    addMove(cursor, stay.start, stay);
    timeline.push(stay);
    cursor = stay.end ?? end;
    previous = stay;
  }
  if (cursor < end) addMove(cursor, end);
  return timeline;
}

/** Joins back-to-back stays at the same place (iOS sometimes splits one visit, or a gap repeats a visit). */
function mergeStays(stays: Stay[]): Stay[] {
  const merged: Stay[] = [];
  for (const stay of stays) {
    const last = merged.at(-1);
    if (
      last &&
      stay.start <= (last.end ?? Infinity) + 10 * 60_000 &&
      distanceMeters({ latitude: last.lat, longitude: last.lon }, { latitude: stay.lat, longitude: stay.lon }) < 200
    ) {
      if (last.end !== null) last.end = stay.end === null ? null : Math.max(last.end, stay.end);
      last.endApproximate = stay.endApproximate;
      if (last.source === "points" && stay.source === "visit") {
        Object.assign(last, { lat: stay.lat, lon: stay.lon, accuracy: stay.accuracy, name: stay.name, address: stay.address, city: stay.city, country: stay.country, source: "visit" });
      }
      continue;
    }
    // A stay that starts inside the previous one (overlapping reports): cut the previous one short.
    if (last && last.end !== null && stay.start < last.end) last.end = stay.start;
    if (last && last.end === null) last.end = stay.start;
    merged.push({ ...stay });
  }
  return merged;
}

/** Total time per place, most time first. */
export function topPlaces(timeline: TimelineEntry[], now: number, limit = 8) {
  const places: { label: string; lat: number; lon: number; minutes: number; stays: number; address?: string }[] = [];
  for (const entry of timeline) {
    if (entry.kind !== "stay") continue;
    const minutes = ((entry.end ?? now) - entry.start) / 60_000;
    const label = placeLabel(entry) ?? `${entry.lat.toFixed(4)}, ${entry.lon.toFixed(4)}`;
    const match = places.find(
      (p) => (entry.name && p.label === entry.name) || distanceMeters({ latitude: p.lat, longitude: p.lon }, { latitude: entry.lat, longitude: entry.lon }) < 150,
    );
    if (match) {
      match.minutes += minutes;
      match.stays += 1;
    } else {
      places.push({ label, lat: entry.lat, lon: entry.lon, minutes, stays: 1, address: entry.address });
    }
  }
  return places.sort((a, b) => b.minutes - a.minutes).slice(0, limit);
}

/** Evenly thins points to at most `max`, always keeping the first and last. */
export function downsample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  if (max <= 2) return [items[0]!, items.at(-1)!].slice(0, Math.max(max, 1));
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]!);
}

/** Rough mode of travel from average straight-line speed (km/h); sparse points underestimate it. */
export function likelyMode(kmh: number): string {
  if (kmh < 1) return "stationary or unknown";
  if (kmh < 7) return "walking";
  if (kmh < 20) return "cycling, running or slow traffic";
  if (kmh < 250) return "driving or public transport";
  return "flight";
}

const round = (value: number | undefined, digits: number) => (value === undefined ? undefined : Math.round(value * 10 ** digits) / 10 ** digits);

/** The timeline as agents see it: local times with offsets, minutes, kilometers. */
export function describeTimeline(timeline: TimelineEntry[], timeZone: string, now: number) {
  return timeline.map((entry) => {
    if (entry.kind === "stay") {
      const stop = entry.end ?? now;
      return {
        type: "stay",
        place: entry.name ?? entry.address ?? undefined,
        address: entry.name && entry.address !== entry.name ? entry.address : undefined,
        city: entry.city,
        start: formatInZone(entry.start, timeZone),
        end: entry.end === null ? null : formatInZone(entry.end, timeZone),
        ongoing: entry.end === null || undefined,
        duration_minutes: Math.round((stop - entry.start) / 60_000),
        start_approximate: entry.startApproximate || undefined,
        end_approximate: entry.endApproximate || undefined,
        latitude: round(entry.lat, 5),
        longitude: round(entry.lon, 5),
        accuracy_meters: round(entry.accuracy, 0),
        detected_by: entry.source === "visit" ? "ios_visit" : "inferred_from_points",
      };
    }
    const hours = (entry.end - entry.start) / HOUR;
    const kmh = hours > 0 ? entry.distance / 1000 / hours : 0;
    return {
      type: "move",
      from: entry.from,
      to: entry.to,
      start: formatInZone(entry.start, timeZone),
      end: formatInZone(entry.end, timeZone),
      duration_minutes: Math.round((entry.end - entry.start) / 60_000),
      distance_km: round(entry.distance / 1000, 2),
      avg_speed_kmh: hours > 0 ? round(kmh, 1) : undefined,
      likely_mode: hours > 0 ? likelyMode(kmh) : undefined,
      points: entry.points,
    };
  });
}

function asCoordinate(point: { lat: number; lon: number }) {
  return { latitude: point.lat, longitude: point.lon };
}
