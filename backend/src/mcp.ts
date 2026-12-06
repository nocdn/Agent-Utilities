import type { DeviceHub, DeviceRecord, LocationFix, LocationOutcome } from "./devices";
import type { Config } from "./config";
import { macCommands, macCommandNames, validateMacArgs } from "./macTools";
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

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "agent-utilities", title: "Agent Utilities", version: "1.0.0" };

const INSTRUCTIONS = `Agent Utilities connects you to the user's own devices (iPhone and Mac) through the Agent Utilities app.
Use get_current_location when you need to know where the user is right now — it asks the phone for a fresh GPS fix, which usually takes a few seconds.
Use get_last_known_location for a quick answer when a recent position is good enough. Use list_devices to see which devices are registered and whether location sharing is allowed.
Use send_notification to message the user on their phone (title, up to ~4 lines of body, optional link); it arrives even when the app is closed.
Reminders (Apple Reminders, synced via iCloud): list_reminder_lists, list_reminders (filter by list, status, due range, text), get_reminder, create_reminder, create_reminders (batch: prefer it for several items), update_reminder (also moves, completes or reopens), complete_reminder, delete_reminder, create_reminder_list, update_reminder_list, delete_reminder_list. Reminders support due dates (all-day or timed), alerts, location alerts (arriving/leaving a place), repeats, priority, notes and links.
Also: search_contacts (names, phone numbers, emails, addresses, birthdays), get_motion_activity (walking/driving/stationary timeline), get_steps (pedometer) and get_device_status (battery, network, storage, permissions).
Mac tools (run by the Agent Utilities menu bar app on the user's Mac, which must be awake and online):
- Apple Notes (synced with the iPhone via iCloud): list_note_folders, list_notes, search_notes (full text, ranked, with excerpts), get_note (Markdown by default), create_note and update_note (Markdown in; append, prepend, replace or exact find-and-replace edits), move_note, delete_note (to Recently Deleted), create_note_folder, rename_note_folder, delete_note_folder, show_note.
- Messages, read-only (iMessage, SMS and RCS history synced to the Mac): list_chats, search_messages (text plus filters for person, conversation, dates, direction, service, attachments, read state; optional context), get_chat_messages (transcripts with paging), get_message, list_message_attachments, get_unread_messages, get_message_stats. People can be named by contact name, phone number or email. Never quote private messages beyond what the user asked for.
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
  run: (args: any) => Promise<ToolResult>;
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
    battery_percent: device.battery?.level !== undefined && device.battery.level >= 0 ? Math.round(device.battery.level * 100) : undefined,
    battery_state: device.battery?.state,
    location_sharing_enabled: device.permissions.sharingEnabled,
    location_authorization: device.permissions.authorization,
    location_accuracy: device.permissions.accuracy,
    background_updates_enabled: device.permissions.backgroundEnabled,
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
  const onMac = macCommandNames.has(tool) || hub.toolsets().some(({ toolset }) => tool.startsWith(toolset.prefix));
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
    description: "Remind the user when they arrive at or leave a place (needs location access).",
    properties: {
      latitude: { type: "number" },
      longitude: { type: "number" },
      radius_meters: { type: "number", description: "Default 150." },
      trigger: { type: "string", enum: ["arriving", "leaving"] },
      name: { type: "string", description: "Place name shown in the reminder, e.g. 'Home' or 'Tesco'." },
    },
    required: ["latitude", "longitude", "trigger"],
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

export function createMcpHandler(hub: DeviceHub, config: Config) {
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
        return jsonResult({ status: "ok", device: device.name, source: fix.source, ...strip(describeFix(fix)) });
      },
    },
    {
      name: "list_devices",
      title: "List devices",
      description:
        "Lists the devices running Agent Utilities that have registered with this server, including whether they are connected, their location permission, and battery level.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => jsonResult({ devices: hub.list().map((d) => strip(describeDevice(d, hub))) }),
    },
    {
      name: "send_notification",
      title: "Send notification",
      description:
        "Shows a notification on the user's iPhone, from you. Use it to tell the user something when they're away from the conversation: a finished task, a reminder, an alert. The title is the bold first line; the body can be several sentences (the banner shows about four lines, the rest is visible when expanded). Delivered through Apple Push Notifications, so it arrives even when the app is closed.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Bold first line, e.g. who/what it is from or a short headline. Keep it under ~40 characters." },
          body: { type: "string", description: "The message text. About four lines fit in the banner; tapping the notification opens the full text in the app, so longer messages are fine." },
          subtitle: { type: "string", description: "Optional second line between title and body." },
          interruption_level: {
            type: "string",
            enum: ["passive", "active", "time_sensitive"],
            description:
              "passive: silent, no banner when the screen is on. active (default): normal banner and sound. time_sensitive: breaks through Focus modes and stays on the Lock Screen longer; use only for things that really need attention now.",
          },
          sound: { type: "boolean", description: "Play the notification sound (default true; ignored for passive)." },
          url: { type: "string", description: "Optional link, shown with the message when the user opens it." },
          thread: { type: "string", description: "Optional thread id to group related notifications together." },
          device: deviceProperty,
        },
        required: ["body"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async (args) => {
        const device = hub.find(args?.device, "send_notification");
        if (!device) return noDevice(hub, args?.device, "send_notification");
        const body = String(args?.body ?? "").trim();
        if (!body) return jsonResult({ status: "error", code: "invalid", message: "body is required." }, true);
        const title = String(args?.title ?? "").trim() || "Agent";
        const result = await hub.sendNotification(device, {
          title,
          body,
          subtitle: args?.subtitle ? String(args.subtitle) : undefined,
          interruptionLevel: args?.interruption_level,
          sound: args?.sound,
          url: args?.url ? String(args.url) : undefined,
          thread: args?.thread ? String(args.thread) : undefined,
        });
        return result.ok
          ? jsonResult({ status: "ok", device: device.name, message: "Notification delivered to Apple Push Notification service." })
          : jsonResult({ status: "error", code: "push_failed", device: device.name, message: result.reason ?? `APNs returned ${result.status}` }, true);
      },
    },
    ...commandTools(hub, config, deviceProperty),
  ];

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

  async function dispatch(message: JsonRpcRequest): Promise<unknown | null> {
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
          // Browser calls can carry typed passwords and whole files: log which arguments came, not their values.
          const shown = tool.name.startsWith("browser_") ? Object.keys(args).join(",") : JSON.stringify(args);
          console.log(new Date().toISOString(), "[mcp]", `tools/call ${tool.name}`, shown);
          return reply(await tool.run(message.params?.arguments ?? {}));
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

  return async function handleMcp(req: Request): Promise<Response> {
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
      const responses = (await Promise.all(body.map((m) => dispatch(m)))).filter((r) => r !== null);
      return responses.length ? Response.json(responses) : new Response(null, { status: 202 });
    }

    const response = await dispatch(body as JsonRpcRequest);
    return response === null ? new Response(null, { status: 202 }) : Response.json(response);
  };
}
