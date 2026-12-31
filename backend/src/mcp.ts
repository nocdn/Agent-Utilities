import type { AppBuilds } from "./builds";
import { buildInstructions, buildTools } from "./buildTools";
import { mediaTools } from "./media/tools";
import type { MediaJobs } from "./media/jobs";
import type { DeviceHub, DeviceRecord, LocationFix, LocationOutcome } from "./devices";
import type { Config } from "./config";
import { macCommands, macCommandNames, validateMacArgs } from "./macTools";
import { distanceMeters, formatInZone, isValidTimeZone } from "./geo";
import { compactJson, orderFields, healthCommandNames, healthCommands, MAX_HEALTH_ANSWER, type HealthCommand } from "./healthTools";
import { isRough, ROUGH_ACCURACY_M } from "./history";
import {
  DEFAULT_LOCATION_RADIUS,
  findPlace,
  isLocationId,
  MAX_LOCATION_RADIUS,
  MAX_WATCHED_LOCATIONS,
  MIN_LOCATION_RADIUS,
  type FoundLocation,
  type PlaceTrigger,
  type SavedPlace,
} from "./places";
import {
  DEFAULT_PROMPT_EXPIRES_MINUTES,
  DEFAULT_WAIT_SECONDS,
  MAX_OPTION_LABEL,
  MAX_PROMPT_EXPIRES_MINUTES,
  MAX_PROMPT_OPTIONS,
  MAX_WAIT_SECONDS,
  MIN_PROMPT_EXPIRES_MINUTES,
  MIN_PROMPT_OPTIONS,
  parsePromptOptions,
  type NotificationPrompt,
} from "./prompts";
import { batteryPercent, isPluggedIn, MAX_TRIGGER_PERCENT, MIN_TRIGGER_PERCENT, type BatteryTrigger, type BatteryTriggers } from "./batteryTriggers";
import { DEFAULT_SESSION_MINUTES, MAX_SESSION_MINUTES, MIN_SESSION_MINUTES, type SshSession, type SshSessions } from "./ssh";
import { sessionFolder } from "./sshClient";
import { buildTimeline, describeTimeline, downsample, RANGE_PRESETS, resolveRange, topPlaces, type Move } from "./timeline";
import {
  annotationsFor,
  deviceToolTimeoutMs,
  prefixToolNames,
  toolOutput,
  withDeviceProperty,
  type ToolContent,
} from "./deviceTools";

/**
 * A small, dependency-free MCP server speaking the Streamable HTTP transport in stateless mode:
 * every JSON-RPC message is POSTed to /mcp and answered with a single JSON response.
 */

/** How long create_place_trigger waits for the phone to confirm it watches a found location. */
const WATCH_CONFIRM_MS = 10_000;
/** Reported by Macs whose app can open SSH sessions. */
const SSH_CAPABILITY = "ssh_open";
/** A battery reading this fresh is still right, so repeated checks don't wake the phone. */
const BATTERY_MAX_AGE_S = 30;
/** A new battery trigger only needs to know roughly where the battery is. */
const BATTERY_TRIGGER_MAX_AGE_S = 300;
/** Health reads: the phone gives up after 24 s by itself, and a locked phone gets a while to be unlocked. */
const HEALTH_TIMEOUT_MS = 35_000;
const HEALTH_UNLOCK_MS = 45_000;
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "agent-utilities", title: "Agent Utilities", version: "1.0.0" };

const INSTRUCTIONS = `Agent Utilities connects you to the user's own devices (iPhone and Mac) through the Agent Utilities app.
Use get_current_location when you need to know where the user is right now — it asks the phone for a fresh GPS fix, which usually takes a few seconds.
Use get_last_known_location for a quick answer when a recent position is good enough. Use list_devices to see which devices are registered and whether location sharing is allowed.
Use get_location_history for where the user has been: places they stayed (with arrival and departure times) and journeys between them, for a ready-made range (last_hour, today, yesterday, last_7_days…), a number of hours or days back, or start/end. It reads the server's record and never wakes the phone.
Places and triggers: list_places shows the places the user saved in the app (Home, Work…) and whether they're at one now. To do something when the user arrives at or leaves a place ("when I get home, remind me to…"), call create_place_trigger, then subscribe to the event it names, filtered to the trigger's id: the event wakes you when it happens. For somewhere that isn't a saved place ("when I get to Chelmsford station"), look it up with find_location first and pass the chosen result's location id. Be certain it's the place the user means: if more than one result could fit, or the request is vague, ask the user to choose and wait for their answer; never guess. For a plain reminder, create_reminder with location_alarm.place is simpler: the phone shows it by itself, offline too.
Battery triggers: to do something when the iPhone's battery gets low ("when my battery gets to 15%, text my brother"), call create_battery_trigger, then subscribe to the event it names, filtered to the trigger's id, the same way. Agent Utilities can read Messages but not send them, so check you have another way to do what the user asked before promising it.
Use send_notification to message the user on their phone (title, up to ~4 lines of body, optional link); it arrives even when the app is closed. Prefer plain notifications without options by default — only attach options (2 to 10 choices) when you genuinely need a decision or confirmation from the user (e.g. an approval or a choice that blocks what to do next). When options are given, they appear in the notification's long-press menu (and in the app sheet if tapped): send_notification waits up to wait_seconds (0–20s, default 15s) for a quick reply, and if still pending returns a prompt_id so you can subscribe to the notification.responded event (filtered by prompt) to be woken whenever they respond later, or poll with get_notification_response.
Reminders (Apple Reminders, synced via iCloud): list_reminder_lists, list_reminders (filter by list, status, due range, text), get_reminder, create_reminder, create_reminders (batch: prefer it for several items), update_reminder (also moves, completes or reopens), complete_reminder, delete_reminder, create_reminder_list, update_reminder_list, delete_reminder_list. Reminders support due dates (all-day or timed), alerts, location alerts (arriving/leaving a place), repeats, priority, notes and links.
Also: search_contacts (names, phone numbers, emails, addresses, birthdays), get_motion_activity (walking/driving/stationary timeline), get_steps (pedometer), get_battery_level (how charged the iPhone is and whether it's charging) and get_device_status (network, storage, thermal state, permissions, and the battery too).
Health and Fitness (Apple Health on the iPhone, read-only, always live): get_health_summary (days at a glance), get_workouts and get_workout (splits, zones, route), get_sleep, query_health_data (any of about 200 types over any period, raw or per hour/day/week/month), list_health_data (what there is) and get_health_profile (age, height, weight, goals, zones). iOS locks this data about 10 minutes after the phone is locked: with code locked or awaiting_user, tell the user to unlock their iPhone and try again; don't keep retrying. Empty results mean nothing was recorded or the user doesn't share that type, which iOS doesn't reveal, so don't state that they have no such data. This is private: use it only for what the user asked, and don't pass it to other people or services. You aren't their doctor: describe what the data shows, and suggest a professional for anything worrying.
Mac tools (run by the Agent Utilities menu bar app on the user's Mac, which must be awake and online):
- Apple Notes (synced with the iPhone via iCloud): list_note_folders, list_notes, search_notes (full text, ranked, with excerpts), get_note (Markdown by default), create_note and update_note (Markdown in; append, prepend, replace or exact find-and-replace edits), move_note, delete_note (to Recently Deleted), create_note_folder, rename_note_folder, delete_note_folder, show_note.
- Messages, read-only (iMessage, SMS and RCS history synced to the Mac): list_chats, search_messages (text plus filters for person, conversation, dates, direction, service, attachments, read state; optional context), get_chat_messages (transcripts with paging), get_message, list_message_attachments, get_unread_messages, get_message_stats. People can be named by contact name, phone number or email. Never quote private messages beyond what the user asked for.
- SSH: open_ssh_session gives you a temporary, ordinary ssh connection to the Mac, to run commands from your own computer or shell. Dangerous commands are blocked on the Mac; never try to work around a block, ask the user instead.
Phone tools usually answer within a second or two. If the app needs the user (for example to grant a permission), they get a notification and the call waits for them; errors come back with a code such as permission_needed, denied, feature_disabled, not_found or invalid, plus a message to relay.
Dates: use ISO 8601 with the user's UTC offset ('YYYY-MM-DD' for all-day); list_devices and get_device_status report the phone's time zone.`;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  run: (args: any, origin: string) => Promise<ToolResult>;
}

interface ToolResult {
  content: ToolContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function round(value: number | undefined, digits: number): number | undefined {
  if (value === undefined) return undefined;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function describeFix(fix: LocationFix) {
  const ageSeconds = Math.max(0, Math.round((Date.now() - Date.parse(fix.timestamp)) / 1000));
  return {
    latitude: round(fix.latitude, 6),
    longitude: round(fix.longitude, 6),
    accuracy_meters: round(fix.horizontalAccuracy, 1),
    altitude_meters: round(fix.altitude, 1),
    speed_mps: round(fix.speed, 2),
    course_degrees: round(fix.course, 1),
    address: fix.address?.full ?? fix.address?.short,
    city: fix.address?.city,
    country: fix.address?.country,
    timestamp: fix.timestamp,
    age_seconds: ageSeconds,
    apple_maps_url: `https://maps.apple.com/?ll=${fix.latitude},${fix.longitude}&q=Current%20Location`,
    google_maps_url: `https://www.google.com/maps/search/?api=1&query=${fix.latitude},${fix.longitude}`,
  };
}

function describeBattery(device: DeviceRecord) {
  const percent = batteryPercent(device.battery);
  if (percent === undefined) return undefined;
  return strip({
    battery_percent: percent,
    state: device.battery?.state,
    plugged_in: isPluggedIn(device.battery),
    low_power_mode: device.battery?.low_power_mode,
    age_seconds: device.batteryAt ? Math.max(0, Math.round((Date.now() - Date.parse(device.batteryAt)) / 1000)) : undefined,
  });
}

function describeDevice(device: DeviceRecord, hub: DeviceHub) {
  return {
    id: device.id,
    name: device.name,
    model: device.model,
    platform: device.platform,
    system_version: device.systemVersion,
    time_zone: device.timeZone,
    app_version: device.appVersion,
    capabilities: device.capabilities,
    connected: hub.isConnected(device.id),
    push_wake_available: Boolean(device.push),
    last_seen: device.lastSeenAt,
    location_sharing_enabled: device.permissions.sharingEnabled,
    location_authorization: device.permissions.authorization,
    location_accuracy: device.permissions.accuracy,
    background_updates_enabled: device.permissions.backgroundEnabled,
    location_history:
      device.permissions.historyEnabled === undefined && !device.history
        ? undefined
        : strip({
            enabled: device.permissions.historyEnabled,
            significant_changes: device.history?.significantChanges,
            visits_monitoring: device.history?.visitsMonitoring,
            pending_on_phone: device.history?.pending,
            moving_geofence: device.history?.leash,
            last_event: device.history?.lastEventAt,
            last_upload: device.history?.lastUploadAt,
            last_error: device.history?.lastError,
          }),
    saved_places: device.places ? strip({ count: device.places.length, watched: device.history?.placesMonitored }) : undefined,
    notifications_allowed: device.permissions.notificationsAuthorized,
    // Per feature: whether the owner turned it on in the app, and the iOS permission state.
    features: device.permissions.features,
  };
}

function strip<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function jsonResult(data: Record<string, unknown>, isError = false): ToolResult {
  const clean = JSON.parse(JSON.stringify(data));
  return {
    content: [{ type: "text", text: JSON.stringify(clean, null, 2) }],
    structuredContent: clean,
    ...(isError ? { isError } : {}),
  };
}

function outcomeResult(outcome: LocationOutcome): ToolResult {
  if (outcome.status === "ok") {
    return jsonResult({
      status: "ok",
      device: outcome.device.name,
      source: outcome.cached ? "cached" : "live",
      response_time_ms: outcome.latencyMs,
      ...strip(describeFix(outcome.location)),
    });
  }
  return jsonResult(
    {
      status: outcome.status,
      code: outcome.code,
      device: outcome.device.name,
      message: outcome.message,
      last_known_location: outcome.lastKnown ? strip(describeFix(outcome.lastKnown)) : null,
    },
    !outcome.lastKnown,
  );
}



function noDevice(hub: DeviceHub, query: string | undefined, tool: string): ToolResult {
  const onMac = macCommandNames.has(tool) || tool === SSH_CAPABILITY || hub.toolsets().some(({ toolset }) => tool.startsWith(toolset.prefix));
  const named = query ? hub.find(query) : undefined;
  let message: string;
  if (named) message = `${named.name} can't run ${tool}. ${onMac ? "It needs the Agent Utilities app on a Mac." : "It needs the Agent Utilities app on an iPhone."} Leave out device to pick one automatically.`;
  else if (query) message = `No device matches "${query}". Use list_devices to see registered devices.`;
  else if (onMac) message = "No Mac is set up for this yet. Open Agent Utilities on the Mac, grant its permissions and connect it to this server in its Settings.";
  else message = "No iPhone has connected yet. Open the Agent Utilities app on the iPhone and set this server's URL and token in Settings.";
  return jsonResult({ status: "error", code: "no_device", message }, true);
}

const reminderFields = {
  notes: { type: "string", description: "Free-text notes." },
  list: { type: "string", description: "Name or id of the reminder list. Defaults to the user's default list." },
  due: {
    type: "string",
    description:
      "Due date. Use 'YYYY-MM-DD' for an all-day reminder, or a full ISO 8601 date-time with the user's UTC offset (see list_devices time_zone), e.g. '2026-12-06T17:30:00+00:00'. Pass an empty string to remove the due date when updating.",
  },
  notify: {
    type: "boolean",
    description: "Alert the user at the due time (default true when the due date has a time). Ignored when `alarms` is given.",
  },
  priority: { type: "string", enum: ["none", "low", "medium", "high"] },
  url: { type: "string", description: "A link attached to the reminder." },
  alarms: {
    type: "array",
    description: "Explicit alerts. Each is either an absolute time or minutes before the due date. Replaces existing alarms when updating.",
    items: {
      type: "object",
      properties: {
        at: { type: "string", description: "ISO 8601 date-time with offset." },
        minutes_before: { type: "number", description: "Minutes before the due date." },
      },
      additionalProperties: false,
    },
  },
  location_alarm: {
    type: "object",
    description: "Remind the user when they arrive at or leave a place (needs location access). Give a saved place (see list_places) or coordinates.",
    properties: {
      place: { type: "string", description: "A place the user saved in the app, e.g. 'Home' (see list_places). Use instead of latitude/longitude." },
      latitude: { type: "number" },
      longitude: { type: "number" },
      radius_meters: { type: "number", description: "Default 150, or the saved place's radius." },
      trigger: { type: "string", enum: ["arriving", "leaving"] },
      name: { type: "string", description: "Place name shown in the reminder, e.g. 'Home' or 'Tesco'." },
    },
    required: ["trigger"],
    additionalProperties: false,
  },
  recurrence: {
    type: "object",
    description: "Repeat rule. Requires a due date.",
    properties: {
      frequency: { type: "string", enum: ["daily", "weekly", "monthly", "yearly"] },
      interval: { type: "number", description: "Every N periods (default 1)." },
      days_of_week: {
        type: "array",
        items: { type: "string", enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] },
        description: "For weekly repeats on specific days.",
      },
      end_date: { type: "string", description: "Stop repeating after this date (YYYY-MM-DD)." },
      count: { type: "number", description: "Stop after this many occurrences." },
    },
    required: ["frequency"],
    additionalProperties: false,
  },
} as const;

/** Turns location_alarm.place (a saved place's name) into the coordinates the phone needs. */
function resolvePlaceAlarms(device: DeviceRecord, params: Record<string, any>): string | undefined {
  const alarms = [params.location_alarm, ...(Array.isArray(params.reminders) ? params.reminders.map((r: any) => r?.location_alarm) : [])];
  for (const alarm of alarms) {
    if (!alarm || typeof alarm !== "object" || typeof alarm.place !== "string") continue;
    const place = findPlace(device.places ?? [], alarm.place);
    if (!place) return unknownPlace(device, alarm.place);
    alarm.latitude = place.latitude;
    alarm.longitude = place.longitude;
    alarm.radius_meters ??= place.radius;
    alarm.name ??= place.name;
    delete alarm.place;
  }
  return undefined;
}

function unknownPlace(device: DeviceRecord, query: string): string {
  const names = (device.places ?? []).map((p) => `"${p.name}"`);
  return names.length
    ? `No saved place matches "${query}". Saved places on ${device.name}: ${names.join(", ")}. The user can add more in the Agent Utilities app: Settings → Places.`
    : `${device.name} has no saved places yet. Ask the user to add them in the Agent Utilities app: Settings → Places (e.g. Home and Work).`;
}

/** Tools that run on the phone itself through the Agent Utilities app. */
function commandTools(hub: DeviceHub, config: Config, deviceProperty: Record<string, unknown>): Tool[] {
  const define = (
    name: string,
    title: string,
    description: string,
    properties: Record<string, unknown>,
    options: { required?: string[]; readOnly: boolean; destructive?: boolean },
  ): Tool => ({
    name,
    title,
    description,
    inputSchema: {
      type: "object",
      properties: { ...properties, device: deviceProperty },
      ...(options.required ? { required: options.required } : {}),
      additionalProperties: false,
    },
    annotations: { readOnlyHint: options.readOnly, destructiveHint: options.destructive ?? false, openWorldHint: false },
    run: async (args) => {
      const { device: deviceQuery, ...params } = args ?? {};
      const invalid = validateMacArgs(name, params);
      if (invalid) return jsonResult({ status: "error", code: "invalid", message: invalid }, true);
      const device = hub.find(deviceQuery, name);
      if (!device) return noDevice(hub, deviceQuery, name);
      const placeError = resolvePlaceAlarms(device, params);
      if (placeError) return jsonResult({ status: "error", code: "invalid", device: device.name, message: placeError }, true);
      console.log(new Date().toISOString(), "[mcp]", `command ${name}`);
      const outcome = await hub.runCommand(device, name, params, {
        timeoutMs: config.defaultTimeoutMs,
        userResponseMs: config.userResponseMs,
        readOnly: options.readOnly,
      });
      if (outcome.status === "ok") {
        const result = outcome.result && typeof outcome.result === "object" ? (outcome.result as Record<string, unknown>) : { result: outcome.result };
        return jsonResult({ status: "ok", device: device.name, ...result });
      }
      const message =
        outcome.code === "offline" && device.platform === "macOS"
          ? `${device.name} isn't connected right now: the Mac may be asleep or offline, or Agent Utilities isn't running on it.`
          : outcome.message;
      return jsonResult({ status: outcome.status, code: outcome.code, device: device.name, message }, true);
    },
  });

  const reminderId = { id: { type: "string", description: "Reminder id from list_reminders or create_reminder." } };

  return [
    define(
      "list_reminder_lists",
      "List reminder lists",
      "Lists the user's Apple Reminders lists (name, id, colour, number of open reminders, and which is the default).",
      {},
      { readOnly: true },
    ),
    define(
      "list_reminders",
      "List reminders",
      "Lists reminders from Apple Reminders on the user's iPhone. By default returns open (incomplete) reminders from all lists, soonest due first. Each reminder includes its id, list, title, notes, due date, priority, completion state, alarms and recurrence.",
      {
        list: { type: "string", description: "Only this list (name or id)." },
        status: { type: "string", enum: ["incomplete", "completed", "all"], description: "Default incomplete." },
        due_before: { type: "string", description: "Only reminders due before this ISO 8601 date/time." },
        due_after: { type: "string", description: "Only reminders due after this ISO 8601 date/time." },
        query: { type: "string", description: "Case-insensitive text to match in the title or notes." },
        limit: { type: "number", description: "Maximum reminders to return (default 50, max 500)." },
      },
      { readOnly: true },
    ),
    define(
      "create_reminder",
      "Create reminder",
      "Adds a reminder to Apple Reminders on the user's iPhone (syncs to their other Apple devices via iCloud). Supports due dates and times, alerts, location-based alerts (arriving/leaving a place), repeats, priority, notes, links and choosing the list.",
      { title: { type: "string", description: "What to be reminded about." }, ...reminderFields },
      { required: ["title"], readOnly: false },
    ),
    define(
      "create_reminders",
      "Create several reminders",
      "Adds several reminders in one call, e.g. a shopping list or the steps of a plan. Each entry takes the same fields as create_reminder. They are validated first and saved together: if any entry is invalid, none are saved. Prefer this over repeated create_reminder calls.",
      {
        list: { type: "string", description: "Default list for entries that don't name one." },
        reminders: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            properties: { title: { type: "string" }, ...reminderFields },
            required: ["title"],
            additionalProperties: false,
          },
        },
      },
      { required: ["reminders"], readOnly: false },
    ),
    define("get_reminder", "Get reminder", "Returns one reminder with all its details.", reminderId, {
      required: ["id"],
      readOnly: true,
    }),
    define(
      "update_reminder",
      "Update reminder",
      "Changes an existing reminder. Only the fields you pass are changed. Set completed to true/false to tick it off or reopen it, or pass list to move it.",
      {
        ...reminderId,
        title: { type: "string" },
        completed: { type: "boolean" },
        ...reminderFields,
      },
      { required: ["id"], readOnly: false },
    ),
    define("complete_reminder", "Complete reminder", "Marks a reminder as completed.", reminderId, {
      required: ["id"],
      readOnly: false,
    }),
    define("delete_reminder", "Delete reminder", "Permanently deletes a reminder.", reminderId, {
      required: ["id"],
      readOnly: false,
      destructive: true,
    }),
    define(
      "create_reminder_list",
      "Create reminder list",
      "Creates a new list in Apple Reminders.",
      {
        title: { type: "string", description: "List name." },
        color: { type: "string", description: "Optional hex colour, e.g. '#FF9500'." },
      },
      { required: ["title"], readOnly: false },
    ),
    define(
      "update_reminder_list",
      "Update reminder list",
      "Renames a reminder list or changes its colour.",
      {
        list: { type: "string", description: "Current name or id of the list." },
        title: { type: "string", description: "New name." },
        color: { type: "string", description: "New hex colour, e.g. '#34C759'." },
      },
      { required: ["list"], readOnly: false },
    ),
    define(
      "delete_reminder_list",
      "Delete reminder list",
      "Permanently deletes a reminder list and every reminder in it. Requires the list's exact name or id. Confirm with the user first.",
      { list: { type: "string", description: "Exact name or id of the list." } },
      { required: ["list"], readOnly: false, destructive: true },
    ),
    define(
      "search_contacts",
      "Search contacts",
      "Searches the user's contacts by name, phone number or email address and returns matching people with their phone numbers, email addresses, postal addresses, organisation, job title and birthday.",
      {
        query: { type: "string", description: "A name (or part of one), phone number or email address." },
        limit: { type: "number", description: "Maximum contacts to return (default 10, max 50)." },
      },
      { required: ["query"], readOnly: true },
    ),
    define(
      "get_motion_activity",
      "Get motion activity",
      "Returns what the user has been doing physically, from the iPhone's motion coprocessor: the current activity (stationary, walking, running, cycling, driving) and a timeline of activity segments over the last few hours. Doesn't use location.",
      { hours: { type: "number", description: "How far back to look (default 3, max 168)." } },
      { readOnly: true },
    ),
    define(
      "get_steps",
      "Get steps",
      "Returns the user's step count, walking/running distance and floors climbed from the iPhone's pedometer for a time range (default: today so far). Data is kept for about 7 days.",
      {
        start: { type: "string", description: "ISO 8601 start (default: start of today on the device)." },
        end: { type: "string", description: "ISO 8601 end (default: now)." },
      },
      { readOnly: true },
    ),
    define(
      "get_device_status",
      "Get device status",
      "Returns the iPhone's live status: battery level and charging state, Low Power Mode, thermal state, network (Wi-Fi/cellular), free storage, time zone, and which Agent Utilities features and permissions are enabled.",
      {},
      { readOnly: true },
    ),
    ...macCommands.map((c) => define(c.name, c.title, c.description, c.fields, c)),
  ];
}

export function createMcpHandler(hub: DeviceHub, config: Config, media?: MediaJobs, ssh?: SshSessions, builds?: AppBuilds) {
  const deviceProperty = {
    type: "string",
    description: "Device name or id. Defaults to a device that supports this tool, preferring a connected device.",
  };

  const tools: Tool[] = [
    {
      name: "get_current_location",
      title: "Get current location",
      description:
        "Asks the user's iPhone for its current location and waits for a fresh fix (usually a few seconds). Returns latitude, longitude, accuracy, a human-readable address when available, and Apple Maps and Google Maps links. If the phone can't answer on its own, its owner gets a notification and the call waits for them to tap it. If the phone cannot be reached, the last known location is returned with its age.",
      inputSchema: {
        type: "object",
        properties: {
          device: deviceProperty,
          max_age_seconds: {
            type: "number",
            minimum: 0,
            description: "Accept a stored location if it is at most this many seconds old instead of waking the phone. Default 0 (always fresh).",
          },
          timeout_seconds: {
            type: "number",
            minimum: 5,
            maximum: 120,
            description: `How long to wait for the phone. Default ${config.defaultTimeoutMs / 1000}. If the owner is asked to tap a notification, the wait is extended to give them at least ${config.userResponseMs / 1000}s.`,
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async (args) => {
        const device = hub.find(args?.device, "get_current_location");
        if (!device) return noDevice(hub, args?.device, "get_current_location");
        const timeoutSeconds = Math.min(Math.max(Number(args?.timeout_seconds ?? config.defaultTimeoutMs / 1000), 5), 120);
        const maxAgeSeconds = Math.max(Number(args?.max_age_seconds ?? 0), 0);
        const outcome = await hub.requestLocation(device, {
          timeoutMs: timeoutSeconds * 1000,
          maxAgeMs: maxAgeSeconds * 1000,
          userResponseMs: config.userResponseMs,
        });
        const stored = outcome.status === "ok" ? outcome.cached : Boolean(outcome.lastKnown);
        if (stored) hub.noteLocationRead(device, "An agent read your last known location.");
        return outcomeResult(outcome);
      },
    },
    {
      name: "get_last_known_location",
      title: "Get last known location",
      description:
        "Returns the most recent location the user's iPhone reported, without contacting the phone. Check age_seconds to judge freshness; call get_current_location for a live fix.",
      inputSchema: {
        type: "object",
        properties: { device: deviceProperty },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const device = hub.find(args?.device, "get_last_known_location");
        if (!device) return noDevice(hub, args?.device, "get_last_known_location");
        const fix = hub.lastLocation(device.id);
        if (!fix) {
          return jsonResult(
            { status: "error", code: "no_location", device: device.name, message: "This device has not reported a location yet." },
            true,
          );
        }
        hub.noteLocationRead(device, "An agent read your last known location.");
        return jsonResult({ status: "ok", device: device.name, source: fix.source, ...strip(describeFix(fix)) });
      },
    },
    {
      name: "get_location_history",
      title: "Get location history",
      description:
        "Where the user has been. Returns a timeline of places they stayed (name and address when known, arrival and departure, duration) and the journeys between them (distance, duration, likely mode of travel), the places they spent the most time at, and where they were last seen. Reads the server's record, so it's instant and never wakes the phone. Pick a ready-made range (last_hour, today, yesterday, last_7_days…), hours or days back from now, or start/end. The iPhone records a point every few hundred metres of movement (about once a minute in a car) and when the user arrives at or leaves a place, so expect few points while they stay put. Stays at a saved place (see list_places) carry its name, e.g. Home.",
      inputSchema: {
        type: "object",
        properties: {
          range: {
            type: "string",
            enum: [...RANGE_PRESETS],
            description: "Ready-made range; days follow the phone's time zone. Default last_24_hours. Ignored when start, hours or days is given.",
          },
          hours: { type: "number", exclusiveMinimum: 0, description: "Look back this many hours from now, e.g. 2 or 0.5." },
          days: { type: "number", exclusiveMinimum: 0, description: "Look back this many days from now." },
          start: {
            type: "string",
            description: "Start of a custom range: ISO 8601 such as 2026-12-07T09:00 (without an offset it's the phone's local time) or a date such as 2026-12-07 (local midnight).",
          },
          end: { type: "string", description: "End of a custom range, same formats; a bare date includes that whole day. Default now." },
          include_points: { type: "boolean", description: "Also return the raw location points, thinned to max_points. Default false." },
          max_points: { type: "integer", minimum: 2, maximum: 2000, description: "Most points to return with include_points. Default 300." },
          device: deviceProperty,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => locationHistory(args ?? {}),
    },
    {
      name: "list_places",
      title: "List saved places",
      description:
        "The places the user saved in the Agent Utilities app (Home, Work…), whether they're at one right now (from the phone's geofences, no phone wake-up needed), when they last arrived and left, and the place triggers waiting on them.",
      inputSchema: { type: "object", properties: { device: deviceProperty }, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => listPlaces(args ?? {}),
    },
    {
      name: "find_location",
      title: "Find a location",
      description:
        "Looks up a place in Apple Maps on the user's iPhone, e.g. \"Chelmsford train station\", searching around where the user is. Returns the matches, best first, with name, address, kind of place, distance from the user and a location id for create_place_trigger. " +
        "Before using one, be certain it's the place the user means. If more than one result could be it, the request is vague (\"the station\", \"Tesco\"), or the best result's name or town doesn't clearly match what they said, ask the user to choose: list each option's name, address and distance, and wait for their answer. Never pick for them when unsure; if nothing fits, ask for more detail (a town, a postcode or the full name) and search again. " +
        "The user's saved places (list_places) don't need this.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to look for, as the user said it, plus any town they gave, e.g. 'Chelmsford train station' or 'Tesco Extra Chelmsford'." },
          device: deviceProperty,
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      run: async (args) => findLocation(args ?? {}),
    },
    {
      name: "create_place_trigger",
      title: "Create place trigger",
      description:
        "Wakes you when the user arrives at or leaves a place: one of their saved places (\"when I get home, remind me to take out the trash\") or a location you found with find_location (\"when I get to Chelmsford station\"). The server raises an event when it happens; after creating the trigger, subscribe to the event this returns, filtered to the trigger's id, and act on it when it arrives (the event carries the place, the time and your note). Fires once unless repeat is true. Leaving only counts after 2 minutes away, so GPS drift doesn't fire it. For a found location, the phone starts watching it with a geofence; afterwards tell the user exactly which place you set (name and address).",
      inputSchema: {
        type: "object",
        properties: {
          place: { type: "string", description: "A saved place's name, e.g. 'Home' (see list_places). Give this or location." },
          location: { type: "string", description: "A location id from find_location (loc_…), for somewhere that isn't a saved place. Only one the user clearly meant or picked." },
          radius_meters: {
            type: "number",
            minimum: MIN_LOCATION_RADIUS,
            maximum: MAX_LOCATION_RADIUS,
            description: `With location: how close counts as being there. Default ${DEFAULT_LOCATION_RADIUS} m, which suits a shop or a station; use 300–500 for a big site (a hospital, a university), 1000+ for an airport. iOS can't tell much under 100 m.`,
          },
          on: { type: "string", enum: ["arrive", "leave"], description: "arrive: when the user gets there. leave: when they go." },
          note: { type: "string", description: "What you want to do when it fires, in your own words. It comes back in the event, e.g. 'Remind them to take out the trash'." },
          repeat: { type: "boolean", description: "Fire every time instead of once. Default false." },
          expires_in_days: { type: "number", exclusiveMinimum: 0, description: "Stop waiting after this many days. Default: no limit." },
          device: deviceProperty,
        },
        required: ["on"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async (args) => createPlaceTrigger(args ?? {}),
    },
    {
      name: "cancel_place_trigger",
      title: "Cancel place trigger",
      description: "Stops a place trigger so it never fires (see list_places for the ids).",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "The trigger id, e.g. trg_1a2b3c4d5e6f." }, device: deviceProperty },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: async (args) => {
        const found = placeDevice(args ?? {}, "cancel_place_trigger");
        if ("error" in found) return found.error;
        const trigger = hub.triggers!.cancelTrigger(found.device.id, String(args?.id ?? ""));
        if (!trigger) return jsonResult({ status: "error", code: "not_found", message: `No trigger "${args?.id}". list_places shows the active ones.` }, true);
        return jsonResult({ status: "ok", trigger: describeTrigger(trigger, found.timeZone, found.device) });
      },
    },
    {
      name: "test_place_trigger",
      title: "Test place trigger",
      description:
        "Sends a test event for a trigger right now, marked test: true, so you can check your subscription receives it. The trigger stays armed. Returns whether the server handed the event over.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "The trigger id." }, device: deviceProperty },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async (args) => {
        const found = placeDevice(args ?? {}, "test_place_trigger");
        if ("error" in found) return found.error;
        if (!hub.triggers!.configured) return notConfigured();
        const result = await hub.triggers!.testTrigger(found.device.id, String(args?.id ?? ""));
        if (result.error === "not_found") return jsonResult({ status: "error", code: "not_found", message: `No trigger "${args?.id}". list_places shows the active ones.` }, true);
        return testResult(result);
      },
    },
    {
      name: "get_battery_level",
      title: "Get battery level",
      description:
        "Returns how charged the user's iPhone is (battery_percent), whether it's charging, full or unplugged, and whether Low Power Mode is on. Asks the phone live, usually within a second or two, even when the app is closed. iOS reports the level in 5% steps, so treat it as approximate. If the phone can't be reached, last_known has its last reported level with age_seconds. triggers lists the battery triggers waiting on it.",
      inputSchema: {
        type: "object",
        properties: {
          device: deviceProperty,
          max_age_seconds: {
            type: "number",
            minimum: 0,
            description: `Accept a reading at most this many seconds old instead of asking the phone. Default ${BATTERY_MAX_AGE_S}; 0 always asks.`,
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => batteryLevel(args ?? {}),
    },
    {
      name: "create_battery_trigger",
      title: "Create battery trigger",
      description:
        "Wakes you when the user's iPhone battery drops to a level (\"when my battery gets to 15%, text my brother\"). The server raises an event when it happens; after creating the trigger, subscribe to the event this returns, filtered to the trigger's id, and act on it when it arrives (the event carries the level, the time and your note). Fires once unless repeat is true. The level comes in 5% steps and is checked every 10 minutes or so when it's close, so it can fire a few percent late. Before you promise the user something, check you can do it yourself when the event arrives: Agent Utilities can't send texts. Only for a falling battery, not for charging up to a level.",
      inputSchema: {
        type: "object",
        properties: {
          percent: {
            type: "integer",
            minimum: MIN_TRIGGER_PERCENT,
            maximum: MAX_TRIGGER_PERCENT,
            description: "Fire when the battery is at or below this, e.g. 15. Best as a multiple of 5.",
          },
          note: { type: "string", description: "What you want to do when it fires, in your own words, with everything you'll need. It comes back in the event, e.g. 'Text their brother Sam: my phone is about to die'." },
          repeat: { type: "boolean", description: "Fire every time the battery drops to the level instead of once. Default false." },
          expires_in_days: { type: "number", exclusiveMinimum: 0, description: "Stop waiting after this many days, e.g. 1 for 'if it gets that low today'. Default: no limit." },
          device: deviceProperty,
        },
        required: ["percent"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async (args) => createBatteryTrigger(args ?? {}),
    },
    {
      name: "cancel_battery_trigger",
      title: "Cancel battery trigger",
      description: "Stops a battery trigger so it never fires (get_battery_level lists the active ones).",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "The trigger id, e.g. trg_1a2b3c4d5e6f." }, device: deviceProperty },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: async (args) => {
        const found = batteryDevice(args ?? {}, "cancel_battery_trigger");
        if ("error" in found) return found.error;
        const trigger = found.store.cancelTrigger(found.device.id, String(args?.id ?? ""));
        return trigger ? jsonResult({ status: "ok", trigger: describeBatteryTrigger(trigger, found.device) }) : noBatteryTrigger(args?.id);
      },
    },
    {
      name: "test_battery_trigger",
      title: "Test battery trigger",
      description:
        "Sends a test event for a battery trigger right now, marked test: true, so you can check your subscription receives it. The trigger stays armed. Returns whether the server handed the event over.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "The trigger id." }, device: deviceProperty },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async (args) => {
        const found = batteryDevice(args ?? {}, "test_battery_trigger");
        if ("error" in found) return found.error;
        if (!found.store.configured) return notConfigured();
        const result = await found.store.testTrigger(found.device.id, String(args?.id ?? ""));
        return result.error === "not_found" ? noBatteryTrigger(args?.id) : testResult(result);
      },
    },
    {
      name: "open_ssh_session",
      title: "Open SSH session",
      description:
        "Opens a temporary SSH connection to the user's Mac, so you can run commands on it from your own computer (your cloud computer or sandbox's shell) with a normal ssh: shell commands, scripts, git, builds, scp and sftp. It returns a setup command to run once in your shell, then you use ssh. The Mac sits behind home NAT with macOS Remote Login off and dials out to the user's self-hosted Agent Utilities server, so every client connects via WebSocket over HTTPS (set MAC_SSH_TRANSPORT=websocket to use WebSockets only), following your environment's proxy settings. Check list_devices when more than one Mac is registered. " +
        "Commands run as the user, in their home folder, with their tools on the PATH. The Mac blocks dangerous ones for every command and script: deleting or moving the home folder, its main folders or system folders, erasing disks, firewall and other security settings, administrator commands (sudo), and anything that would keep running or give access after the session. If something is blocked (\"Blocked by Agent Utilities\", or \"Operation not permitted\" on a protected file), don't look for a way around it: tell the user. " +
        "Be careful with what isn't blocked too: it's the user's real computer. Delete only what they asked you to. The session ends by itself, and everything started in it stops then; close it with close_ssh_session when you're done.",
      inputSchema: {
        type: "object",
        properties: {
          minutes: {
            type: "number",
            minimum: MIN_SESSION_MINUTES,
            maximum: MAX_SESSION_MINUTES,
            description: `How long the session lasts. Default ${DEFAULT_SESSION_MINUTES}. Ask for about as long as the task needs.`,
          },
          session_id: { type: "string", description: "Give the id of a session you opened to make it last `minutes` from now instead of opening another." },
          device: { type: "string", description: "The Mac's name or id (check list_devices when more than one Mac is registered). Defaults to a connected Mac with SSH enabled." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async (args, origin) => openSshSession(args ?? {}, origin),
    },
    {
      name: "close_ssh_session",
      title: "Close SSH session",
      description: "Ends an SSH session opened with open_ssh_session: its connections close, what was started in it stops, and its key no longer works.",
      inputSchema: {
        type: "object",
        properties: { session_id: { type: "string", description: "The session_id from open_ssh_session." } },
        required: ["session_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: async (args) => {
        const session = ssh?.get(String(args?.session_id ?? ""));
        if (session) await ssh!.close(session);
        return jsonResult({ status: "ok", message: session ? "The SSH session is closed." : "That session had already ended." });
      },
    },
    {
      name: "list_devices",
      title: "List devices",
      description:
        "Lists the devices running Agent Utilities that have registered with this server, including whether they are connected, and their location permission. For the battery use get_battery_level.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => jsonResult({ devices: hub.list().map((d) => strip(describeDevice(d, hub))) }),
    },
    {
      name: "send_notification",
      title: "Send notification",
      description:
        `Shows a notification on the user's iPhone, from you. Prefer plain notifications without options by default; only pass options (${MIN_PROMPT_OPTIONS} to ${MAX_PROMPT_OPTIONS} choices) when you genuinely need a decision or confirmation from the user that determines what to do next. Options appear in the notification's long-press menu (and in the app sheet if tapped): the call waits up to wait_seconds (default ${DEFAULT_WAIT_SECONDS}s) and returns the choice immediately if answered in time, or returns status "pending" with a prompt_id so you can subscribe to the notification.responded event (for replies minutes or hours later) or check with get_notification_response. Delivered through Apple Push Notifications, so it arrives even when the app is closed.`,
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Bold first line, e.g. who/what it is from or a short headline. Keep it under ~40 characters." },
          body: { type: "string", description: "The message text. About four lines fit in the banner; holding or tapping the notification shows the full text and any options." },
          subtitle: { type: "string", description: "Optional second line between title and body." },
          interruption_level: {
            type: "string",
            enum: ["passive", "active", "time_sensitive"],
            description:
              "passive: silent, no banner when the screen is on. active (default): normal banner and sound. time_sensitive: breaks through Focus modes and stays on the Lock Screen longer; use only for things that really need attention now.",
          },
          sound: { type: "boolean", description: "Play the notification sound (default true; ignored for passive)." },
          url: { type: "string", description: "Optional http(s) link, shown with the message when the user opens it." },
          thread: { type: "string", description: "Optional thread id to group related notifications together." },
          options: {
            type: "array",
            minItems: MIN_PROMPT_OPTIONS,
            maxItems: MAX_PROMPT_OPTIONS,
            description:
              `Optional interactive choices (${MIN_PROMPT_OPTIONS}–${MAX_PROMPT_OPTIONS} items, the iOS expanded notification menu limit) shown when the user holds or taps the notification. Leave omitted for normal informational notifications; use only when a reply/decision is actually needed. Keep labels short and clear (up to ${MAX_OPTION_LABEL} chars).`,
            items: {
              type: "object",
              properties: {
                label: { type: "string", description: `Button text shown to the user (1–${MAX_OPTION_LABEL} characters).` },
                id: { type: "string", description: "Optional stable identifier returned when chosen (1–32 chars: letters, numbers, '-' or '_'). Defaults to opt_1, opt_2, …" },
                destructive: { type: "boolean", description: "Highlight the button in red for destructive or irreversible choices. Always requires device unlock." },
                require_unlock: { type: "boolean", description: "Require Face ID / Touch ID / passcode before firing on a locked screen (defaults to the prompt's require_unlock; always true when destructive)." },
              },
              required: ["label"],
              additionalProperties: false,
            },
          },
          wait_seconds: {
            type: "number",
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            description: `When options are given, how long to wait synchronously for the user's answer before returning status "pending" (0–${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}). Pass 0 to return immediately and subscribe to the event.`,
          },
          expires_in_minutes: {
            type: "number",
            minimum: MIN_PROMPT_EXPIRES_MINUTES,
            maximum: MAX_PROMPT_EXPIRES_MINUTES,
            description: `When options are given, how long the choices stay valid (${MIN_PROMPT_EXPIRES_MINUTES}–${MAX_PROMPT_EXPIRES_MINUTES} minutes, default ${DEFAULT_PROMPT_EXPIRES_MINUTES} = 24 hours).`,
          },
          require_unlock: {
            type: "boolean",
            description: "When options are given, require Face ID / Touch ID / passcode before an option can be triggered from a locked screen (default true).",
          },
          note: {
            type: "string",
            description: "Optional private context returned back to you in the response and notification.responded event (not shown to the user).",
          },
          device: deviceProperty,
        },
        required: ["body"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async (args) => sendNotificationTool(args ?? {}),
    },
    {
      name: "get_notification_response",
      title: "Get notification response",
      description:
        `Checks or waits for the user's answer to an interactive notification sent with send_notification. Returns status "answered" (with the chosen option), "dismissed", "expired", or "pending".`,
      inputSchema: {
        type: "object",
        properties: {
          prompt_id: { type: "string", description: "The prompt_id returned by send_notification." },
          wait_seconds: {
            type: "number",
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            description: `Seconds to wait for a response if still pending (0–${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}). Pass 0 for an instant check.`,
          },
        },
        required: ["prompt_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => getNotificationResponseTool(args ?? {}),
    },
    ...commandTools(hub, config, deviceProperty),
    ...healthCommands.map((command): Tool => ({
      name: command.name,
      title: command.title,
      description: command.description,
      inputSchema: {
        type: "object",
        properties: { ...command.properties, device: deviceProperty },
        ...(command.required ? { required: command.required } : {}),
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      run: async (args) => readHealth(command, args ?? {}),
    })),
  ];

  if (media) {
    tools.push(...mediaTools(media).map(({ run, ...definition }): Tool => ({
      ...definition,
      async run(args, origin) {
        const result = await run(args, origin);
        return jsonResult(result, result.status === "error" || result.status === "failed");
      },
    })));
  }

  if (builds) {
    tools.push(...buildTools(hub, builds, deviceProperty).map(({ run, ...definition }): Tool => ({
      ...definition,
      async run(args, origin) {
        const result = await run(args ?? {}, origin);
        return jsonResult(result, result.status === "error");
      },
    })));
  }

  function describePrompt(prompt: NotificationPrompt, startedMs?: number): Record<string, unknown> {
    const device = hub.device(prompt.deviceId);
    const timeZone = isValidTimeZone(device?.timeZone) ? device!.timeZone! : "UTC";
    const time = (ms: number | undefined) => (ms === undefined ? undefined : formatInZone(ms, timeZone));
    const webhookAvailable = Boolean(hub.prompts?.webhookConfigured);
    const eventName = hub.prompts?.eventName;
    const choice =
      prompt.status === "answered" && prompt.selectedOptionId && prompt.selectedLabel
        ? { id: prompt.selectedOptionId, label: prompt.selectedLabel }
        : undefined;
    const nextSteps =
      prompt.status === "pending"
        ? webhookAvailable && eventName
          ? `Waiting for the user's choice. Subscribe to ${eventName} with filter prompt = "${prompt.id}" to be woken as soon as they respond (even hours later), then call get_notification_response once with wait_seconds = 0 in case they answered while you were subscribing — or call get_notification_response to wait again.`
          : `Waiting for the user's choice. Call get_notification_response with prompt_id = "${prompt.id}" to check or wait for their answer.`
        : undefined;
    return strip({
      status: prompt.status,
      prompt_id: prompt.id,
      device: device?.name,
      title: prompt.title,
      options: prompt.options.map((o) => strip({ id: o.id, label: o.label, destructive: o.destructive || undefined })),
      choice,
      note: prompt.note,
      created_at: time(prompt.createdAt),
      expires_at: time(prompt.expiresAt),
      responded_at: time(prompt.respondedAt),
      response_time_ms:
        prompt.respondedAt !== undefined && startedMs !== undefined ? Math.max(0, prompt.respondedAt - startedMs) : undefined,
      subscribe:
        prompt.status === "pending" && webhookAvailable && eventName
          ? { event: eventName, filters: { prompt: prompt.id } }
          : undefined,
      next_steps: nextSteps,
    });
  }

  /** Asks the phone about Health data. Never kept here: the answer goes to the agent and nowhere else. */
  async function readHealth(command: HealthCommand, { device: query, ...params }: Record<string, any>): Promise<ToolResult> {
    const unknown = Object.keys(params).find((key) => !Object.hasOwn(command.properties, key));
    if (unknown) return jsonResult({ status: "error", code: "invalid", message: `Unknown field: ${unknown}. Allowed: ${Object.keys(command.properties).join(", ") || "none"}.` }, true);
    const device = hub.find(query, command.name);
    if (!device) {
      const phone = hub.list().find((d) => d.platform !== "macOS" && (!query || hub.find(query)?.id === d.id));
      if (!phone) return noDevice(hub, query, command.name);
      return jsonResult({ status: "error", code: "update_needed", device: phone.name, message: `${phone.name}'s Agent Utilities app is too old to read Health data. Ask the user to update it, then open it once.` }, true);
    }
    console.log(new Date().toISOString(), "[mcp]", `command ${command.name}`);
    const outcome = await hub.runCommand(device, command.name, params, {
      timeoutMs: Math.max(config.defaultTimeoutMs, HEALTH_TIMEOUT_MS),
      userResponseMs: Math.max(config.userResponseMs, HEALTH_UNLOCK_MS),
      readOnly: true,
    });
    if (outcome.status !== "ok") {
      const message =
        outcome.code === "awaiting_user"
          ? `${device.name} asked its owner for help and they haven't responded yet: ${outcome.reason ?? "the phone has to be unlocked"} Ask them to unlock the iPhone (or open Agent Utilities), then call this again.`
          : outcome.message;
      return jsonResult({ status: outcome.status, code: outcome.code, device: device.name, message }, true);
    }
    const result = orderFields({ ...(outcome.result as Record<string, unknown>), status: "ok", device: device.name }) as Record<string, unknown>;
    const text = compactJson(result);
    if (text.length > MAX_HEALTH_ANSWER) {
      return jsonResult({ status: "error", code: "too_long", device: device.name, message: "That's more data than fits in one answer. Ask for a shorter period, fewer types, a larger bucket or a lower limit." }, true);
    }
    return { content: [{ type: "text", text }], structuredContent: result };
  }

  async function batteryLevel(args: Record<string, any>): Promise<ToolResult> {
    const device = hub.find(args.device, "get_battery_level");
    if (!device) return noDevice(hub, args.device, "get_battery_level");
    const maxAge = Math.max(Number(args.max_age_seconds ?? BATTERY_MAX_AGE_S) || 0, 0);
    const { body, failed } = await readBattery(device, maxAge);
    const waiting = hub.batteryTriggers?.triggers(device.id) ?? [];
    return jsonResult(strip({ ...body, triggers: waiting.length ? waiting.map((t) => describeBatteryTrigger(t, device)) : undefined }), failed);
  }

  /** The battery level for an agent: the phone's last reading if it's at most `maxAge` seconds old, else a live one. */
  async function readBattery(device: DeviceRecord, maxAge: number): Promise<{ body: Record<string, unknown>; failed: boolean }> {
    const stored = describeBattery(device);
    if (stored?.age_seconds !== undefined && stored.age_seconds < maxAge) {
      hub.noteBatteryRead(device);
      return { body: { status: "ok", device: device.name, source: "recent", ...stored }, failed: false };
    }
    console.log(new Date().toISOString(), "[mcp]", "command get_battery_level");
    const outcome = await hub.readBattery(device.id);
    if (outcome.status === "ok") {
      const live = describeBattery(hub.device(device.id) ?? device);
      if (live) return { body: { status: "ok", device: device.name, source: "live", ...live }, failed: false };
      return { body: { status: "error", code: "unknown", device: device.name, message: `${device.name} doesn't know its battery level right now.` }, failed: true };
    }
    const message =
      outcome.code === "unknown_command"
        ? `${device.name}'s Agent Utilities app is too old to answer battery checks; ask the user to update it.`
        : `${device.name} couldn't be reached for a live reading; it may be off, out of battery or offline.`;
    if (stored) hub.noteBatteryRead(device);
    return { body: { status: outcome.status, code: outcome.code, device: device.name, message, last_known: stored }, failed: !stored };
  }

  function batteryDevice(args: Record<string, any>, tool: string): { device: DeviceRecord; store: BatteryTriggers } | { error: ToolResult } {
    const device = hub.find(args.device, tool);
    if (!device) return { error: noDevice(hub, args.device, tool) };
    if (!hub.batteryTriggers) return { error: jsonResult({ status: "error", code: "unavailable", message: "This server doesn't keep battery triggers." }, true) };
    return { device, store: hub.batteryTriggers };
  }

  function noBatteryTrigger(id: unknown): ToolResult {
    return jsonResult({ status: "error", code: "not_found", message: `No battery trigger "${id}". get_battery_level lists the active ones.` }, true);
  }

  function describeBatteryTrigger(trigger: BatteryTrigger, device: DeviceRecord) {
    const timeZone = isValidTimeZone(device.timeZone) ? device.timeZone : "UTC";
    return strip({
      id: trigger.id,
      percent: trigger.percent,
      ...triggerState(trigger, timeZone),
      waiting_for_charge: trigger.status === "active" && !trigger.armed ? true : undefined,
    });
  }

  async function createBatteryTrigger(args: Record<string, any>): Promise<ToolResult> {
    const found = batteryDevice(args, "create_battery_trigger");
    if ("error" in found) return found.error;
    const { device, store } = found;
    if (!store.configured) return notConfigured();
    const percent = Number(args.percent);
    if (!Number.isInteger(percent) || percent < MIN_TRIGGER_PERCENT || percent > MAX_TRIGGER_PERCENT) {
      return jsonResult({ status: "error", code: "invalid", message: `percent must be a whole number from ${MIN_TRIGGER_PERCENT} to ${MAX_TRIGGER_PERCENT}.` }, true);
    }
    const repeat = args.repeat === true;
    const { body: battery } = await readBattery(device, BATTERY_TRIGGER_MAX_AGE_S);
    if (battery.code === "unknown_command") return jsonResult(battery, true);
    const current = battery.status === "ok" ? Number(battery.battery_percent) : undefined;
    if (current !== undefined && current <= percent && !repeat) {
      return jsonResult(
        strip({
          status: "already_reached",
          device: device.name,
          battery_percent: current,
          plugged_in: battery.plugged_in,
          message:
            `No trigger was made: the battery is already at ${current}%${battery.plugged_in ? " and charging" : ""}, at or below ${percent}%. ` +
            `If the user wants this done now, do it now. If they meant the next time it drops to ${percent}% after a charge, or a lower level, ask them.`,
        }),
      );
    }
    const days = Number(args.expires_in_days);
    const expires = Number.isFinite(days) && days > 0 ? Date.now() + days * 86_400_000 : undefined;
    const trigger = store.createTrigger(device.id, { percent, note: typeof args.note === "string" ? args.note : undefined, repeat, expires });
    const notes: string[] = [];
    if (current === undefined) notes.push(`${device.name} didn't answer just now. The server keeps trying, so the trigger works once the phone is back; if the battery is already at or below ${percent}% by then, it fires straight away.`);
    if (!trigger.armed) notes.push(`The battery is already at ${current}%, so this first fires the next time it drops to ${percent}%, after it has been charged.`);
    return jsonResult({
      status: "ok",
      trigger: describeBatteryTrigger(trigger, device),
      battery_percent: current,
      plugged_in: battery.plugged_in,
      next_steps:
        `Subscribe to the ${config.events.eventName} event with the filter trigger = "${trigger.id}", so only this trigger wakes you. ` +
        `Then you can call test_battery_trigger with this id to check the event reaches you. ` +
        `When the battery gets to ${percent}%, the event's data has the level, the time and your note. ` +
        (repeat ? "It fires every time until cancelled." : "It fires once; afterwards you can end the subscription."),
      notes: notes.length ? notes : undefined,
    });
  }

  async function openSshSession(args: Record<string, any>, origin: string): Promise<ToolResult> {
    if (!ssh) return jsonResult({ status: "error", code: "unavailable", message: "This server doesn't offer SSH sessions." }, true);
    const minutes = args.minutes === undefined ? DEFAULT_SESSION_MINUTES : Number(args.minutes);
    if (!(minutes >= MIN_SESSION_MINUTES && minutes <= MAX_SESSION_MINUTES)) {
      return jsonResult({ status: "error", code: "invalid", message: `minutes must be from ${MIN_SESSION_MINUTES} to ${MAX_SESSION_MINUTES}.` }, true);
    }
    const existing = args.session_id === undefined ? undefined : ssh.get(String(args.session_id));
    if (args.session_id !== undefined && !existing) {
      return jsonResult({ status: "error", code: "not_found", message: "That session has ended. Call open_ssh_session without session_id for a new one." }, true);
    }
    const sshEnabled = hub
      .list()
      .filter((d) => hub.supports(d, SSH_CAPABILITY) && hub.isConnected(d.id) && d.permissions.features?.ssh?.enabled === true);
    const device = existing
      ? hub.device(existing.deviceId)
      : args.device === undefined
        ? (sshEnabled.find((d) => hub.isPreferredMac(d)) ?? sshEnabled[0] ?? hub.find(undefined, SSH_CAPABILITY))
        : hub.find(args.device, SSH_CAPABILITY);
    if (!device) {
      const mac = args.device === undefined ? hub.list().find((d) => d.platform === "macOS") : hub.find(args.device);
      if (mac?.platform !== "macOS") return noDevice(hub, args.device, SSH_CAPABILITY);
      return jsonResult({ status: "error", code: "unavailable", device: mac.name, message: `Agent Utilities on ${mac.name} is too old for SSH sessions. Ask the user to update it.` }, true);
    }
    if (!hub.isConnected(device.id)) {
      return jsonResult({ status: "error", code: "offline", device: device.name, message: `${device.name} is offline or asleep. Ask the user to wake it and check that Agent Utilities is running.` }, true);
    }
    const opened = existing ? await ssh.extend(existing, minutes) : await ssh.open(device, minutes);
    if (!opened.ok) return jsonResult({ status: "error", code: opened.code, device: device.name, message: opened.message }, true);
    return jsonResult(describeSshSession(opened.session, device, origin, Boolean(existing)));
  }

  function describeSshSession(session: SshSession, device: DeviceRecord, origin: string, extended: boolean) {
    const folder = sessionFolder(session);
    const timeZone = isValidTimeZone(device.timeZone) ? device.timeZone : "UTC";
    return strip({
      status: "ok",
      session_id: session.id,
      device: device.name,
      user: session.user,
      expires: formatInZone(session.expires, timeZone),
      setup: extended ? undefined : `curl -fsS ${origin}/ssh/${session.id}/setup -o /tmp/mac-ssh.sh && sh /tmp/mac-ssh.sh`,
      run: `ssh -F ${folder}/config mac '<command>'`,
      script: `ssh -F ${folder}/config mac 'zsh -s' < script.sh`,
      copy: `scp -F ${folder}/config mac:'~/Desktop/file.txt' . (and the other way round)`,
      next_steps: extended
        ? "Nothing to set up again: the same ssh command keeps working until the new time."
        : "Run the setup command once in your own computer's shell, then use the run command for anything on the Mac. The setup script is short: read it first if you like. It makes a key pair on your computer and only that key can use this session.",
      tips: [
        "Commands share one connection, so many small ones are fine. Exit codes, stdin and stdout work as usual.",
        "For something long, start it with nohup … > log 2>&1 & and check the log, so a dropped connection doesn't stop it. Everything started in the session stops when the session ends: extend it (open_ssh_session with session_id) if the work needs longer.",
        "sudo isn't available, and osascript can't control the Terminal app.",
        "brew install, swift build and xcodebuild work as usual. Other tools that start a macOS sandbox of their own can't inside the session: start Chrome and Electron apps with --no-sandbox.",
      ],
    });
  }

  async function sendNotificationTool(args: Record<string, any>): Promise<ToolResult> {
    const device = hub.find(args.device, "send_notification");
    if (!device) return noDevice(hub, args.device, "send_notification");
    const body = String(args.body ?? "").trim();
    if (!body) return jsonResult({ status: "error", code: "invalid", message: "body is required." }, true);
    const title = String(args.title ?? "").trim() || "Agent";
    const subtitle = args.subtitle ? String(args.subtitle).trim() || undefined : undefined;
    const thread = args.thread ? String(args.thread).trim() || undefined : undefined;

    let url: string | undefined;
    if (args.url !== undefined && args.url !== null && String(args.url).trim() !== "") {
      const candidate = String(args.url).trim();
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return jsonResult({ status: "error", code: "invalid", message: "url must use http:// or https://." }, true);
        }
        url = parsed.toString();
      } catch {
        return jsonResult({ status: "error", code: "invalid", message: "url must be a valid http(s) URL." }, true);
      }
    }

    if (args.options === undefined) {
      const result = await hub.sendNotification(device, {
        title,
        body,
        subtitle,
        interruptionLevel: args.interruption_level,
        sound: args.sound,
        url,
        thread,
      });
      return result.ok
        ? jsonResult({ status: "ok", device: device.name, message: "Notification delivered to Apple Push Notification service." })
        : jsonResult({ status: "error", code: "push_failed", device: device.name, message: result.reason ?? `APNs returned ${result.status}` }, true);
    }

    if (!hub.prompts) {
      return jsonResult({ status: "error", code: "unavailable", message: "Interactive notification prompts are not enabled on this server." }, true);
    }
    const requireUnlock = args.require_unlock !== false;
    const parsedOptions = parsePromptOptions(args.options, requireUnlock);
    if ("error" in parsedOptions) {
      return jsonResult({ status: "error", code: "invalid", message: parsedOptions.error }, true);
    }

    let waitSeconds = DEFAULT_WAIT_SECONDS;
    if (args.wait_seconds !== undefined) {
      const n = Number(args.wait_seconds);
      if (!Number.isFinite(n) || n < 0 || n > MAX_WAIT_SECONDS) {
        return jsonResult({ status: "error", code: "invalid", message: `wait_seconds must be between 0 and ${MAX_WAIT_SECONDS}.` }, true);
      }
      waitSeconds = n;
    }

    let expiresInMinutes = DEFAULT_PROMPT_EXPIRES_MINUTES;
    if (args.expires_in_minutes !== undefined) {
      const n = Number(args.expires_in_minutes);
      if (!Number.isFinite(n) || n < MIN_PROMPT_EXPIRES_MINUTES || n > MAX_PROMPT_EXPIRES_MINUTES) {
        return jsonResult(
          { status: "error", code: "invalid", message: `expires_in_minutes must be between ${MIN_PROMPT_EXPIRES_MINUTES} and ${MAX_PROMPT_EXPIRES_MINUTES}.` },
          true,
        );
      }
      expiresInMinutes = n;
    }

    const started = Date.now();
    const prompt = hub.prompts.create(
      device.id,
      {
        title,
        subtitle,
        body,
        url,
        note: typeof args.note === "string" ? args.note : undefined,
        options: parsedOptions.options,
        requireUnlock,
        expiresInMinutes,
      },
      started,
    );

    const pushResult = await hub.sendNotification(device, {
      title,
      body,
      subtitle,
      interruptionLevel: args.interruption_level,
      sound: args.sound,
      url,
      thread,
      promptId: prompt.id,
      options: prompt.options,
      expiresAt: prompt.expiresAt,
    });
    if (!pushResult.ok) {
      hub.prompts.remove(prompt.id);
      return jsonResult(
        { status: "error", code: "push_failed", device: device.name, message: pushResult.reason ?? `APNs returned ${pushResult.status}` },
        true,
      );
    }

    const latest = (await hub.prompts.waitForResponse(prompt.id, waitSeconds * 1000)) ?? prompt;
    return jsonResult(describePrompt(latest, started));
  }

  async function getNotificationResponseTool(args: Record<string, any>): Promise<ToolResult> {
    if (!hub.prompts) {
      return jsonResult({ status: "error", code: "unavailable", message: "Interactive notification prompts are not enabled on this server." }, true);
    }
    const promptId = typeof args.prompt_id === "string" ? args.prompt_id.trim() : "";
    if (!promptId) return jsonResult({ status: "error", code: "invalid", message: "prompt_id is required." }, true);

    let waitSeconds = DEFAULT_WAIT_SECONDS;
    if (args.wait_seconds !== undefined) {
      const n = Number(args.wait_seconds);
      if (!Number.isFinite(n) || n < 0 || n > MAX_WAIT_SECONDS) {
        return jsonResult({ status: "error", code: "invalid", message: `wait_seconds must be between 0 and ${MAX_WAIT_SECONDS}.` }, true);
      }
      waitSeconds = n;
    }

    const prompt = await hub.prompts.waitForResponse(promptId, waitSeconds * 1000);
    if (!prompt) {
      return jsonResult({ status: "error", code: "not_found", message: `No notification prompt "${promptId}" was found.` }, true);
    }
    return jsonResult(describePrompt(prompt));
  }

  function notConfigured(alternative = ""): ToolResult {
    return jsonResult(
      {
        status: "error",
        code: "not_configured",
        message: `Triggers aren't set up on this server: it has nowhere to send events (EVENTS_WEBHOOK_URL and EVENTS_WEBHOOK_SECRET).${alternative}`,
      },
      true,
    );
  }

  function testResult(result: { ok: boolean; eventId: string; error?: string }): ToolResult {
    return result.ok
      ? jsonResult({
          status: "ok",
          event_id: result.eventId,
          message: `Test event sent as ${config.events.eventName}. If you're subscribed with this trigger's id, it should reach you within a minute (its data has test: true).`,
        })
      : jsonResult({ status: "error", code: "delivery_failed", event_id: result.eventId, message: `The server couldn't hand the event over: ${result.error}` }, true);
  }

  function placeDevice(args: Record<string, any>, tool: string): { device: DeviceRecord; timeZone: string } | { error: ToolResult } {
    const device = hub.find(args.device, tool);
    if (!device) return { error: noDevice(hub, args.device, tool) };
    if (!hub.triggers) return { error: jsonResult({ status: "error", code: "unavailable", message: "This server doesn't keep places." }, true) };
    return { device, timeZone: isValidTimeZone(device.timeZone) ? device.timeZone : "UTC" };
  }

  function describeTrigger(trigger: PlaceTrigger, timeZone: string, device: DeviceRecord) {
    const place = (device.places ?? []).find((p) => p.id === trigger.placeId);
    const location = isLocationId(trigger.placeId) ? hub.triggers!.location(device.id, trigger.placeId) : undefined;
    return strip({
      id: trigger.id,
      place: place?.name ?? trigger.placeName,
      place_removed: place || location ? undefined : true,
      location: location ? describeLocation(location, device) : undefined,
      watched_on_phone: location && trigger.status === "active" ? (device.watching ?? []).includes(location.id) : undefined,
      on: trigger.on,
      ...triggerState(trigger, timeZone),
    });
  }

  function triggerState(trigger: PlaceTrigger | BatteryTrigger, timeZone: string) {
    const time = (ms: number | undefined) => (ms === undefined ? undefined : formatInZone(ms, timeZone));
    return {
      note: trigger.note,
      repeat: trigger.repeat,
      status: trigger.status,
      created: time(trigger.created),
      expires: time(trigger.expires),
      fired_count: trigger.firedCount || undefined,
      last_fired: time(trigger.lastFired),
      last_delivery: trigger.lastDelivery
        ? strip({ state: trigger.lastDelivery.state, at: time(trigger.lastDelivery.at), test: trigger.lastDelivery.test || undefined, error: trigger.lastDelivery.error })
        : undefined,
      subscribe: trigger.status === "active" ? { event: config.events.eventName, filters: { trigger: trigger.id } } : undefined,
    };
  }

  function describeLocation(location: FoundLocation, device: DeviceRecord) {
    const here = hub.lastLocation(device.id);
    return strip({
      location_id: location.id,
      name: location.name,
      address: location.address,
      kind: location.category,
      distance_km: here ? Math.round(distanceMeters(here, location) / 100) / 10 : undefined,
      radius_meters: location.radius,
      latitude: Math.round(location.latitude * 1e5) / 1e5,
      longitude: Math.round(location.longitude * 1e5) / 1e5,
      map: `https://maps.apple.com/?ll=${location.latitude},${location.longitude}&q=${encodeURIComponent(location.name)}`,
    });
  }

  async function findLocation(args: Record<string, any>): Promise<ToolResult> {
    const found = placeDevice(args, "find_location");
    if ("error" in found) return found.error;
    const { device } = found;
    const query = String(args.query ?? "").trim().slice(0, 200);
    if (!query) return jsonResult({ status: "error", code: "invalid", message: "query is required, e.g. 'Chelmsford train station'." }, true);
    // Search around where the user was last seen, if it's at all recent.
    const here = hub.lastLocation(device.id);
    const near = here && Date.now() - Date.parse(here.timestamp) < 14 * 86_400_000 ? here : undefined;
    console.log(new Date().toISOString(), "[mcp]", "command search_locations");
    const outcome = await hub.runCommand(
      device,
      "search_locations",
      { query, ...(near ? { latitude: near.latitude, longitude: near.longitude } : {}) },
      { timeoutMs: config.defaultTimeoutMs, userResponseMs: config.userResponseMs, readOnly: true },
    );
    if (outcome.status !== "ok") {
      const message =
        outcome.code === "unknown_command"
          ? `${device.name}'s Agent Utilities app is too old to search for places; ask the user to update it.`
          : outcome.message;
      return jsonResult({ status: outcome.status, code: outcome.code, device: device.name, message }, true);
    }
    const raw = (outcome.result as { results?: unknown } | null)?.results;
    const items = (Array.isArray(raw) ? raw : [])
      .map((item: any) => ({
        name: typeof item?.name === "string" ? item.name.trim().slice(0, 120) : "",
        address: typeof item?.address === "string" && item.address.trim() ? item.address.trim().slice(0, 300) : undefined,
        category: typeof item?.category === "string" && item.category.trim() ? item.category.trim().slice(0, 60) : undefined,
        latitude: Number(item?.latitude),
        longitude: Number(item?.longitude),
      }))
      .filter((item) => item.name && Number.isFinite(item.latitude) && Number.isFinite(item.longitude) && Math.abs(item.latitude) <= 90 && Math.abs(item.longitude) <= 180)
      .slice(0, 10);
    // In Apple Maps' order (best match first, searched around the user), not re-sorted by distance.
    const locations = hub.triggers!.saveLocations(device.id, items);
    const guidance =
      locations.length === 0
        ? "Nothing found. Ask the user for more detail (a town, a postcode or the full name) and search again."
        : locations.length === 1
          ? "One match. Use it only if its name and town clearly fit what the user said; otherwise check with them first."
          : "Several matches. Unless exactly one clearly fits what the user said (name and town), ask them to choose: list each option's name, address and distance, and wait for their answer before creating the trigger.";
    return jsonResult({
      status: "ok",
      device: device.name,
      query,
      searched_near: near ? "the user's last known location" : "anywhere (no recent location for the user)",
      count: locations.length,
      results: locations.map((location) => describeLocation(location, device)),
      guidance,
    });
  }

  function describePlace(place: SavedPlace, device: DeviceRecord, timeZone: string) {
    const time = (ms: number | undefined) => (ms === undefined ? undefined : formatInZone(ms, timeZone));
    const status = hub.triggers!.placeStatus(device.id, place.id);
    return strip({
      name: place.name,
      here_now: status.inside ?? undefined,
      state: status.inside === null ? "unknown" : status.inside ? "there" : status.leaving ? "just left (confirming)" : "away",
      since: time(status.since),
      last_arrived: time(status.lastArrival),
      last_left: time(status.lastDeparture),
      radius_meters: place.radius,
      latitude: Math.round(place.latitude * 1e5) / 1e5,
      longitude: Math.round(place.longitude * 1e5) / 1e5,
    });
  }

  function listPlaces(args: Record<string, any>): ToolResult {
    const found = placeDevice(args, "list_places");
    if ("error" in found) return found.error;
    const { device, timeZone } = found;
    const places = device.places ?? [];
    const notes: string[] = [];
    if (places.length === 0) notes.push(unknownPlace(device, ""));
    if (places.length && device.history?.placesMonitored === 0) {
      notes.push(`${device.name} isn't watching its places right now: it needs "Update location in the background" on and location access set to Always.`);
    }
    if (places.length) hub.noteLocationRead(device, "An agent read your saved places and whether you're at one.");
    if (!hub.triggers!.configured) notes.push("Place triggers aren't set up on this server, so create_place_trigger is unavailable.");
    return jsonResult({
      status: "ok",
      device: device.name,
      time_zone: timeZone,
      places: places.map((p) => describePlace(p, device, timeZone)),
      triggers: hub.triggers!.triggers(device.id).map((t) => describeTrigger(t, timeZone, device)),
      notes: notes.length ? notes : undefined,
    });
  }

  async function createPlaceTrigger(args: Record<string, any>): Promise<ToolResult> {
    const found = placeDevice(args, "create_place_trigger");
    if ("error" in found) return found.error;
    const { device, timeZone } = found;
    if (!hub.triggers!.configured) return notConfigured(" For a plain reminder, use create_reminder with location_alarm instead.");
    const on = args.on === "leave" ? "leave" : args.on === "arrive" ? "arrive" : null;
    if (!on) return jsonResult({ status: "error", code: "invalid", message: "on must be arrive or leave." }, true);
    const placeQuery = typeof args.place === "string" ? args.place.trim() : "";
    const locationId = typeof args.location === "string" ? args.location.trim() : "";
    if (Boolean(placeQuery) === Boolean(locationId)) {
      return jsonResult(
        { status: "error", code: "invalid", message: "Give either place (a saved place's name, see list_places) or location (an id from find_location), not both." },
        true,
      );
    }
    if (locationId) return createLocationTrigger(device, timeZone, locationId, on, args);
    const place = findPlace(device.places ?? [], placeQuery);
    if (!place) {
      return jsonResult(
        {
          status: "error",
          code: "not_found",
          device: device.name,
          message: `${unknownPlace(device, placeQuery)} For somewhere that isn't a saved place, look it up with find_location and pass its location id.`,
        },
        true,
      );
    }
    const days = Number(args.expires_in_days);
    const expires = Number.isFinite(days) && days > 0 ? Date.now() + days * 86_400_000 : undefined;
    const trigger = hub.triggers!.createTrigger(device.id, place, { on, note: typeof args.note === "string" ? args.note : undefined, repeat: args.repeat === true, expires });
    const status = hub.triggers!.placeStatus(device.id, place.id);
    const notes: string[] = [];
    if (on === "arrive" && status.inside) notes.push(`The user is at ${place.name} right now, so this fires the next time they arrive.`);
    if (on === "leave" && status.inside === false) notes.push(`The user isn't at ${place.name} right now, so this fires the next time they leave it.`);
    if (device.history?.placesMonitored === 0) notes.push(`Warning: ${device.name} isn't watching its places right now (it needs "Update location in the background" and Always location access), so this can't fire until that's fixed.`);
    return jsonResult({
      status: "ok",
      trigger: describeTrigger(trigger, timeZone, device),
      next_steps:
        `Subscribe to the ${config.events.eventName} event with the filter trigger = "${trigger.id}", so only this trigger wakes you. ` +
        `Then you can call test_place_trigger with this id to check the event reaches you. ` +
        `When the user ${on === "arrive" ? "arrives at" : "leaves"} ${place.name}, the event's data has the place, the time and your note. ` +
        (trigger.repeat ? "It fires every time until cancelled." : "It fires once; afterwards you can end the subscription."),
      notes: notes.length ? notes : undefined,
    });
  }

  async function createLocationTrigger(
    device: DeviceRecord,
    timeZone: string,
    locationId: string,
    on: "arrive" | "leave",
    args: Record<string, any>,
  ): Promise<ToolResult> {
    const store = hub.triggers!;
    const location = store.location(device.id, locationId);
    if (!location) {
      return jsonResult(
        { status: "error", code: "not_found", device: device.name, message: `No location "${locationId}". Look it up with find_location and use an id it returns.` },
        true,
      );
    }
    const watched = store.watchList(device.id);
    if (!watched.some((w) => w.id === location.id) && watched.length >= MAX_WATCHED_LOCATIONS) {
      return jsonResult(
        {
          status: "error",
          code: "limit",
          device: device.name,
          message: `The phone already watches ${watched.length} found locations for triggers, the most it can (${watched.map((w) => w.name).join(", ")}). Cancel a trigger you no longer need (list_places shows them), or ask the user to save the place in the app instead.`,
        },
        true,
      );
    }
    const requested = Number(args.radius_meters);
    const radius = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_LOCATION_RADIUS;
    const days = Number(args.expires_in_days);
    const expires = Number.isFinite(days) && days > 0 ? Date.now() + days * 86_400_000 : undefined;
    const trigger = store.createLocationTrigger(device.id, location, radius, {
      on,
      note: typeof args.note === "string" ? args.note : undefined,
      repeat: args.repeat === true,
      expires,
    });
    // The phone confirms in its next hello, normally within a few seconds.
    const armed = await hub.waitForWatching(device.id, location.id, WATCH_CONFIRM_MS);
    const notes: string[] = [];
    if (armed) {
      const status = store.placeStatus(device.id, location.id);
      if (on === "arrive" && status.inside) notes.push(`The user is at ${location.name} right now, so this fires the next time they arrive.`);
    } else {
      notes.push(
        `${device.name} hasn't confirmed it yet. It starts watching this location the next time the app checks in with the server, which happens as soon as the user moves a few hundred metres or opens the app, so nothing else is needed. list_places shows watched_on_phone once it has.`,
      );
    }
    if (device.history?.placesMonitored === 0 && (device.places?.length ?? 0) > 0) {
      notes.push(`Warning: ${device.name} isn't watching places right now (it needs "Update location in the background" and Always location access), so this can't fire until that's fixed.`);
    }
    return jsonResult({
      status: "ok",
      // Each hello replaces the device record, so read the one that has the phone's confirmation.
      trigger: describeTrigger(store.trigger(device.id, trigger.id)!, timeZone, hub.device(device.id) ?? device),
      armed_on_phone: armed,
      next_steps:
        `Subscribe to the ${config.events.eventName} event with the filter trigger = "${trigger.id}", so only this trigger wakes you. ` +
        `Tell the user exactly which place you set (${location.name}${location.address ? `, ${location.address}` : ""}) so they can correct you if it's the wrong one. ` +
        (trigger.repeat ? "It fires every time until cancelled." : "It fires once; afterwards the phone stops watching the location and you can end the subscription."),
      notes: notes.length ? notes : undefined,
    });
  }

  function locationHistory(args: Record<string, any>): ToolResult {
    const device = hub.find(args.device, "get_location_history");
    if (!device) return noDevice(hub, args.device, "get_location_history");
    const store = hub.history;
    if (!store) return jsonResult({ status: "error", code: "unavailable", message: "This server isn't keeping location history." }, true);
    const started = performance.now();
    const timeZone = isValidTimeZone(device.timeZone) ? device.timeZone : "UTC";
    const now = Date.now();
    const range = resolveRange(args, now, timeZone);
    if ("error" in range) return jsonResult({ status: "error", code: "invalid", message: range.error }, true);

    const recording = hub.recordsHistory(device.id);
    const stats = store.stats(device.id);
    if (!recording && stats.points === 0 && stats.visits === 0) {
      const why =
        device.permissions.historyEnabled === undefined
          ? `${device.name}'s Agent Utilities app is too old to record location history; ask the user to update it.`
          : `Location history is off on ${device.name}. Ask the user to open Agent Utilities → Settings and turn on "Update location in the background" and "Location history".`;
      return jsonResult({ status: "error", code: "history_off", device: device.name, message: why }, true);
    }

    hub.noteLocationRead(device, "An agent read your location history.");
    const points = store.points(device.id, range.from, range.to);
    const rough = points.filter(isRough).length;
    const visits = store.visits(device.id, range.from, range.to);
    const before = store.pointBefore(device.id, range.from);
    const latestStart = Math.max(range.from, ...visits.map((v) => v.arrival ?? v.departure ?? 0));
    const nextVisit = visits.some((v) => v.departure === null) ? store.visitAfter(device.id, latestStart) : undefined;
    const timeline = buildTimeline({ points, visits, before, nextVisit, from: range.from, to: range.to, now });
    // Stays at a saved place get its name ("Home"), keeping the looked-up name as the address.
    for (const entry of timeline) {
      if (entry.kind !== "stay") continue;
      const place = (device.places ?? []).find((p) => distanceMeters({ latitude: entry.lat, longitude: entry.lon }, p) <= p.radius + Math.min(entry.accuracy ?? 0, 100));
      if (place) {
        entry.address ??= entry.name;
        entry.name = place.name;
      }
    }
    const end = Math.min(range.to, now);
    const MAX_ENTRIES = 300;
    const entries = describeTimeline(timeline.slice(-MAX_ENTRIES), timeZone, end);
    const distance = timeline.filter((e): e is Move => e.kind === "move").reduce((sum, e) => sum + e.distance, 0);
    const time = (ms: number | undefined) => (ms === undefined ? undefined : formatInZone(ms, timeZone));
    const last = hub.lastLocation(device.id);
    const maxPoints = Math.min(Math.max(Math.round(Number(args.max_points ?? 300)) || 300, 2), 2000);

    const notes: string[] = [
      "Recorded from the iPhone's low-power location updates: a point every few hundred metres of movement (about once a minute in a car, from a geofence that moves with the user) and on arriving at or leaving a place. Few points while the user stays put is normal; journey distances join the points with straight lines, so real routes are a little longer.",
    ];
    if (rough) notes.push(`${rough} point(s) were rough guesses (worse than ±${ROUGH_ACCURACY_M} m, usually underground or without signal). They're left out of routes and distances, and marked rough in points.`);
    if (!recording) notes.push(`Recording is off on ${device.name} right now; this is what was recorded before it was turned off.`);
    if (stats.firstAt !== undefined && range.from < stats.firstAt) notes.push(`The history starts at ${time(stats.firstAt)}; nothing was recorded before that.`);
    if (timeline.length > MAX_ENTRIES) notes.push(`Only the latest ${MAX_ENTRIES} of ${timeline.length} timeline entries are shown; ask for a shorter range for the rest.`);
    if ((device.history?.pending ?? 0) > 0) notes.push(`${device.history!.pending} point(s) are still waiting on the phone to be uploaded (it was offline); they arrive the next time it wakes.`);

    const result = strip({
      status: "ok",
      device: device.name,
      time_zone: timeZone,
      range: { label: range.label, start: time(range.from), end: time(end) },
      timeline: entries,
      summary: {
        stays: timeline.filter((e) => e.kind === "stay").length,
        moves: timeline.filter((e) => e.kind === "move").length,
        distance_km: Math.round(distance / 10) / 100,
        points: points.length,
        rough_points: rough || undefined,
        visits: visits.length,
      },
      top_places: topPlaces(timeline, end).map((p) =>
        strip({ place: p.label, address: p.address !== p.label ? p.address : undefined, minutes: Math.round(p.minutes), stays: p.stays }),
      ),
      last_known_location: last
        ? strip({
            time: time(Date.parse(last.timestamp)),
            age_minutes: Math.round((now - Date.parse(last.timestamp)) / 60_000),
            latitude: Math.round(last.latitude * 1e5) / 1e5,
            longitude: Math.round(last.longitude * 1e5) / 1e5,
            accuracy_meters: last.horizontalAccuracy === undefined ? undefined : Math.round(last.horizontalAccuracy),
            address: last.address?.full ?? last.address?.short,
          })
        : undefined,
      points: args.include_points
        ? downsample(points, maxPoints).map((p) =>
            strip({
              time: time(p.t),
              latitude: Math.round(p.lat * 1e5) / 1e5,
              longitude: Math.round(p.lon * 1e5) / 1e5,
              accuracy_meters: p.accuracy === undefined ? undefined : Math.round(p.accuracy),
              rough: isRough(p) || undefined,
              speed_kmh: p.speed === undefined ? undefined : Math.round(p.speed * 36) / 10,
              source: p.source,
              place: p.place,
            }),
          )
        : undefined,
      points_note: args.include_points && points.length > maxPoints ? `Thinned from ${points.length} to ${maxPoints} points.` : undefined,
      recording: strip({
        enabled: recording,
        significant_changes: device.history?.significantChanges ?? device.permissions.backgroundEnabled,
        visits_monitoring: device.history?.visitsMonitoring,
        history_starts: time(stats.firstAt),
        last_point: time(stats.lastAt),
        last_received: time(stats.lastReceivedAt),
        last_phone_error: device.history?.lastError,
      }),
      notes,
    });
    console.log(
      new Date().toISOString(),
      "[history]",
      `get_location_history ${device.name} ${range.label}: ${points.length} point(s), ${visits.length} visit(s) → ${timeline.length} entr${timeline.length === 1 ? "y" : "ies"} in ${Math.round(performance.now() - started)} ms`,
    );
    return jsonResult(result);
  }

  /** Tools devices declare themselves (the Mac's browser tools), named with their toolset's prefix. */
  function deviceTools(): Tool[] {
    const seen = new Set(tools.map((t) => t.name));
    const list: Tool[] = [];
    for (const { toolset } of hub.toolsets()) {
      const label = toolset.prefix.slice(0, -1).replace(/^./, (c) => c.toUpperCase());
      for (const spec of toolset.tools) {
        const name = toolset.prefix + spec.name;
        if (seen.has(name)) continue;
        seen.add(name);
        list.push({
          name,
          title: `${label}: ${spec.name.replace(/_/g, " ")}`,
          description: spec.description,
          inputSchema: withDeviceProperty(spec.inputSchema, deviceProperty),
          ...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
          annotations: annotationsFor(spec.name),
          run: (args) => runDeviceTool(name, spec.name, args),
        });
      }
    }
    return list;
  }

  async function runDeviceTool(name: string, tool: string, args: any): Promise<ToolResult> {
    const { device: deviceQuery, ...params } = args && typeof args === "object" && !Array.isArray(args) ? args : ({} as Record<string, unknown>);
    const device = hub.find(deviceQuery, name);
    if (!device) return noDevice(hub, deviceQuery, name);
    console.log(new Date().toISOString(), "[mcp]", `device tool ${name} on ${device.name}`);
    if (tool === "handoff" || tool === "demonstrate") void tellPhone(device, tool, params);
    const outcome = await hub.runCommand(device, name, params, {
      timeoutMs: deviceToolTimeoutMs(tool, params),
      userResponseMs: config.userResponseMs,
    });
    if (outcome.status === "ok") return toolOutput(outcome.result);
    const mac = device.platform === "macOS";
    const message =
      outcome.code === "offline" && mac
        ? `${device.name} isn't connected right now: the Mac may be asleep or offline, or Agent Utilities isn't running on it.`
        : outcome.code === "timeout" && mac
          ? `${device.name} didn't answer within ${Math.round(outcome.latencyMs / 1000)}s. The call may still be running there: check the page (${toolsetPrefix(name)}snapshot) before repeating it.`
          : outcome.message;
    return jsonResult({ status: outcome.status, code: outcome.code, device: device.name, message }, true);
  }

  function toolsetPrefix(name: string): string {
    return name.slice(0, name.indexOf("_") + 1);
  }

  /** A handoff waits for the user at the Mac, who may be away from it: tell them on the iPhone too. */
  async function tellPhone(mac: DeviceRecord, tool: string, params: Record<string, unknown>) {
    const phone = hub.list().find((d) => d.push && d.id !== mac.id && hub.supports(d, "send_notification"));
    if (!phone) return;
    const asked = typeof params.message === "string" ? params.message.trim() : "";
    const demonstrate = tool === "demonstrate";
    try {
      await hub.sendNotification(phone, {
        title: demonstrate ? "Your agent wants you to show it something" : "Your agent needs you in Chrome",
        body: `${asked || (demonstrate ? "Show the agent a step in Chrome." : "Finish a step in Chrome for the agent.")}\nOn ${mac.name}: click Continue on the page when you're done.`,
        interruptionLevel: "time_sensitive",
        thread: "browser-handoff",
        sender: "Agent Utilities",
      });
    } catch (error) {
      console.log(new Date().toISOString(), "[mcp]", `handoff notification failed: ${String(error)}`);
    }
  }

  /** The server instructions, plus each declared toolset's own notes with its tool names prefixed. */
  function instructions(): string {
    const sections = [INSTRUCTIONS];
    if (builds) sections.push(buildInstructions);
    if (media) sections.push("For media, call download_media with a source URL and desired tracks and format. If it is still running, use get_media_download with the job_id. Give the user the final download_url or use it in their requested workflow.");
    const seen = new Set<string>();
    for (const { device, toolset } of hub.toolsets()) {
      if (seen.has(toolset.prefix) || toolset.tools.length === 0) continue;
      seen.add(toolset.prefix);
      const example = toolset.tools[0]?.name ?? "navigate";
      sections.push(
        `${toolset.prefix}* tools are run by ${device.name} through ${toolset.source}. Their descriptions name each other without the prefix (${example} means ${toolset.prefix}${example}).` +
          (toolset.instructions ? `\n${prefixToolNames(toolset.instructions, toolset)}` : ""),
      );
    }
    return sections.join("\n");
  }

  function allTools(): Tool[] {
    return [...tools, ...deviceTools()];
  }

  async function dispatch(message: JsonRpcRequest, origin: string): Promise<unknown | null> {
    const isNotification = message.id === undefined || message.id === null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
    const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id: message.id ?? null, error: { code, message: text } });

    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return fail(-32600, "Invalid Request");
    }
    if (isNotification) return null;

    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        return reply({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: instructions(),
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: allTools().map(({ run, ...definition }) => definition),
        });
      case "tools/call": {
        const tool = allTools().find((t) => t.name === message.params?.name);
        if (!tool && String(message.params?.name ?? "").startsWith("browser_")) {
          return reply(
            jsonResult(
              {
                status: "error",
                code: "feature_disabled",
                message:
                  "No Mac offers browser tools right now: Control Chrome is off in Agent Utilities on the Mac, or browse isn't set up there. Check list_devices, or ask the user.",
              },
              true,
            ),
          );
        }
        if (!tool) return fail(-32602, `Unknown tool: ${message.params?.name}`);
        try {
          const args = message.params?.arguments ?? {};
          // Browser, media and notification calls (and the note of a battery trigger, often a message to send) can carry
          // sensitive text or files, what's asked about someone's health is private too, and the id of an SSH
          // session or an app install is its key: log which arguments came, not their values.
          const shown =
            tool.name.startsWith("browser_") || healthCommandNames.has(tool.name) || ["download_media", "send_notification", "create_battery_trigger", "open_ssh_session", "close_ssh_session", "get_app_install"].includes(tool.name)
              ? Object.keys(args).join(",")
              : JSON.stringify(args);
          console.log(new Date().toISOString(), "[mcp]", `tools/call ${tool.name}`, shown);
          return reply(await tool.run(args, origin));
        } catch (error) {
          return reply({ content: [{ type: "text", text: `Tool failed: ${String(error)}` }], isError: true });
        }
      }
      case "resources/list":
        return reply({ resources: [] });
      case "prompts/list":
        return reply({ prompts: [] });
      default:
        return fail(-32601, `Method not found: ${message.method}`);
    }
  }

  return async function handleMcp(req: Request, origin = new URL(req.url).origin): Promise<Response> {
    if (req.method === "GET" || req.method === "DELETE") {
      // Stateless server: no standalone SSE stream and no sessions to terminate.
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
    }

    if (Array.isArray(body)) {
      const responses = (await Promise.all(body.map((m) => dispatch(m, origin)))).filter((r) => r !== null);
      return responses.length ? Response.json(responses) : new Response(null, { status: 202 });
    }

    const response = await dispatch(body as JsonRpcRequest, origin);
    return response === null ? new Response(null, { status: 202 }) : Response.json(response);
  };
}
