/**
 * Health and Fitness tools. The iPhone answers them live from Apple Health (ios/Shared/HealthReader.swift); nothing is
 * stored on this server, and requests are logged without their arguments.
 */

export interface HealthCommand {
  name: string;
  title: string;
  description: string;
  properties: Record<string, unknown>;
  required?: string[];
}

const period = (fallback: string) => ({
  start: { type: "string", description: "First day or moment: 'YYYY-MM-DD' (from midnight, the phone's time zone) or ISO 8601." },
  end: { type: "string", description: "Last day (included in full) or moment. Default: now." },
  days: { type: "integer", minimum: 1, maximum: 36500, description: `Instead of start: this many days, counting the last one. Default ${fallback}.` },
});
const text = (description: string) => ({ type: "string", description });
const whole = (description: string, minimum: number, maximum: number) => ({ type: "integer", minimum, maximum, description });
const flag = (description: string) => ({ type: "boolean", description });
const activity = "running, walking, cycling, swimming, hiking, strength, hiit, yoga, soccer… (matches loosely)";

export const healthCommands: HealthCommand[] = [
  {
    name: "get_health_summary",
    title: "Get health summary",
    description:
      "The user's health and fitness day by day, live from Apple Health on their iPhone: activity rings and goals, steps, distance, active and resting energy, exercise and stand time, average/lowest/highest heart rate, resting heart rate, HRV, breathing rate, blood oxygen, wrist temperature, sleep (with stages), workouts, weight, daylight, noise, food and water, and the latest value of things measured now and then. Start here for 'how am I doing?', today, yesterday or a week. Up to 31 days; for longer trends use query_health_data.",
    properties: period("1, today so far"),
  },
  {
    name: "get_workouts",
    title: "Get workouts",
    description:
      "Lists the user's workouts, newest first, live from Apple Health: activity, start and end, duration, distance, pace or speed, energy, average and highest heart rate, elevation, effort score and the app that recorded it. totals adds up every workout in the period by activity. Pass an id to get_workout for one in full.",
    properties: { ...period("30"), activity: text(`Only this activity: ${activity}.`), limit: whole("Most workouts to list (default 20). totals always cover all of them.", 1, 200) },
  },
  {
    name: "get_workout",
    title: "Get workout",
    description:
      "One workout in full, live from Apple Health: everything recorded with it (energy, heart rate, power, cadence, stride, ground contact time…), splits with pace and heart rate, time in heart rate zones, laps, pauses, the parts of a multisport or interval workout, heart rate over time, heart rate recovery, weather, and the GPS route if asked for. Without an id it returns the latest workout, or the latest of an activity.",
    properties: {
      id: text("Workout id from get_workouts. Default: the latest."),
      activity: text(`Without id: the latest of this activity: ${activity}.`),
      splits: { type: "string", enum: ["km", "mile", "none"], description: "Split length (default km)." },
      series: { type: "array", items: { type: "string" }, maxItems: 10, description: "What to return over the course of the workout, e.g. ['heart_rate', 'running_power', 'running_speed', 'cycling_cadence']. Default ['heart_rate']; [] for none. statistics shows what this workout has." },
      series_points: whole("About how many points per series (default 60).", 1, 1000),
      route: flag("Include the GPS route as [seconds, latitude, longitude, altitude, speed] points (default false; has_route says whether there is one)."),
      route_points: whole("Most route points (default 200).", 2, 5000),
    },
  },
  {
    name: "get_sleep",
    title: "Get sleep",
    description:
      "The user's sleep, night by night, live from Apple Health: hours asleep, when they fell asleep and woke up, deep, REM, core and awake minutes, awakenings, time in bed, efficiency, naps, and overnight heart rate, HRV, breathing rate, blood oxygen, wrist temperature and breathing disturbances, plus averages for the period. A night belongs to the day it ended, so last night is today's.",
    properties: {
      ...period("7"),
      stages: flag("Include every sleep stage segment with its times (default false; long)."),
      vitals: flag("Include overnight heart rate, HRV, breathing and so on (default true for up to 14 nights)."),
    },
  },
  {
    name: "query_health_data",
    title: "Query health data",
    description:
      "Reads any Apple Health data type over any period, live from the iPhone: single readings, or totals and averages per hour, day, week, month or year. This is the flexible one: about 200 types. Common ones: steps, heart_rate, resting_heart_rate, hrv_sdnn, vo2_max, active_energy, exercise_time, walking_running_distance, weight, body_fat, blood_oxygen, respiratory_rate, blood_pressure, blood_glucose, body_temperature, sleeping_wrist_temperature, walking_speed, time_in_daylight, dietary_energy, dietary_protein, dietary_water, dietary_caffeine, mindful_session, symptoms (headache, fatigue, fever…), activity_rings, state_of_mind, ecg, food, medications, medication_doses. list_health_data shows every type that has data. Totals per bucket count a walk recorded by both watch and phone once; raw readings (bucket: raw) don't, so never add those up yourself.",
    properties: {
      types: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20, description: "Type names, e.g. ['steps', 'resting_heart_rate']." },
      ...period("7"),
      bucket: {
        type: "string",
        enum: ["auto", "raw", "minute", "5min", "15min", "hour", "day", "week", "month", "year", "total"],
        description: "How to group. auto (default) picks hour, day, week or month to suit the period; raw returns single readings, newest first; total gives one figure for the whole period.",
      },
      source: text("Only data from this device or app, e.g. 'Watch' (matches part of the name)."),
      limit: whole("Most rows per type (default 500). raw returns next_end to continue with older readings.", 1, 5000),
      details: flag("With raw or records: add metadata and device, and the waveform of an ECG or beats of a heartbeat series (default false)."),
    },
    required: ["types"],
  },
  {
    name: "list_health_data",
    title: "List health data",
    description:
      "Lists every Apple Health data type that has data on the user's iPhone, with its unit, first and latest dates and latest value, and names the ones without any. Use it to find out what can be asked of query_health_data.",
    properties: {
      group: {
        type: "string",
        enum: ["activity", "heart", "sleep", "body", "vitals", "mobility", "nutrition", "mindfulness", "medications", "symptoms", "reproductive", "environment", "hearing", "hygiene", "vision"],
        description: "Only this group. Default: all.",
      },
    },
  },
  {
    name: "get_health_profile",
    title: "Get health profile",
    description:
      "Facts about the user from Apple Health that put other figures in context: age, sex, height, weight, BMI, body fat, blood type, resting heart rate, VO2 max, daily activity goals, heart rate zones and medications (as far as they filled them in and shared them).",
    properties: {},
  },
];

export const healthCommandNames = new Set(healthCommands.map((command) => command.name));

/** Past this an answer would fill an agent's context, so it's asked to narrow the question instead. */
export const MAX_HEALTH_ANSWER = 300_000;

const FIRST = ["status", "device", "type", "name", "date", "id", "activity", "start", "end", "at_seconds", "time_zone", "as_of", "bucket", "unit", "split", "zone"];
const LAST = ["columns", "rows", "records", "note"];

/** The phone's answers arrive with their fields in any order: what it is first, then figures, then tables and notes. */
export function orderFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderFields);
  if (value === null || typeof value !== "object") return value;
  const rank = (key: string, entry: unknown) => {
    if (FIRST.includes(key)) return FIRST.indexOf(key);
    if (LAST.includes(key)) return 200 + LAST.indexOf(key);
    return entry !== null && typeof entry === "object" ? 101 : 100;
  };
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a, x], [b, y]) => rank(a, x) - rank(b, y) || (a < b ? -1 : 1))
      .map(([key, entry]) => [key, orderFields(entry)]),
  );
}

/** JSON with short lists and objects on one line: a table of readings takes a line per row, not one per number. */
export function compactJson(value: unknown, indent = ""): string {
  const flat = JSON.stringify(value) ?? "null";
  if (value === null || typeof value !== "object") return flat;
  const entries = Array.isArray(value) ? value : Object.values(value);
  const simple = entries.every((entry) => entry === null || typeof entry !== "object");
  if (entries.length === 0 || (simple && (Array.isArray(value) || flat.length <= 160)) || flat.length <= 100) return flat;
  const inner = `${indent} `;
  const lines = Array.isArray(value)
    ? value.map((entry) => inner + compactJson(entry, inner))
    : Object.entries(value).map(([key, entry]) => `${inner}${JSON.stringify(key)}: ${compactJson(entry, inner)}`);
  const [open, close] = Array.isArray(value) ? "[]" : "{}";
  return `${open}\n${lines.join(",\n")}\n${indent}${close}`;
}
