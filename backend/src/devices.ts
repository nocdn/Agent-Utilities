import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { Apns, ApnsEnvironment, PushResult } from "./apns";
import { sanitizeToolsets, type DeviceToolset } from "./deviceTools";
import { distanceMeters } from "./geo";
import { healthCommandNames } from "./healthTools";
import { isRough, type LocationHistory } from "./history";
import type { BatteryTriggers } from "./batteryTriggers";
import { sanitizePlaces, type PlaceTriggers, type SavedPlace } from "./places";
import type { NotificationPrompts, PromptOption } from "./prompts";

export { distanceMeters };

export interface DevicePermissions {
  /** notDetermined | restricted | denied | whenInUse | always */
  authorization?: string;
  /** full | reduced */
  accuracy?: string;
  sharingEnabled?: boolean;
  backgroundEnabled?: boolean;
  /** The owner keeps a location history (Settings → Location history). Older builds don't send it. */
  historyEnabled?: boolean;
  notificationsAuthorized?: boolean;
  /** Settings → Location access: show a receipt when an agent reads the location. Off unless the app says so. */
  notifyOnLocationAccess?: boolean;
  /** Settings → Battery checks: show a receipt when an agent reads the battery. Off unless the app says so. */
  notifyOnBatteryAccess?: boolean;
  /** Settings → Location requests: false means never ask the owner to tap for a location. Older builds don't send it. */
  notifyOnLocationRequest?: boolean;
  /** Per-feature switches and permission states reported by the app, e.g. { reminders: "fullAccess" }. */
  features?: Record<string, { enabled?: boolean; authorization?: string }>;
}

export interface BatteryReading {
  /** 0 to 1, in iOS's 5% steps; -1 when the phone doesn't know. */
  level?: number;
  /** charging | full | unplugged | unknown */
  state?: string;
  low_power_mode?: boolean;
}

export interface DeviceRecord {
  id: string;
  name: string;
  model?: string;
  platform?: string;
  systemVersion?: string;
  appVersion?: string;
  battery?: BatteryReading;
  /** When the phone last reported its battery (hello or a battery read). */
  batteryAt?: string;
  timeZone?: string;
  permissions: DevicePermissions;
  push?: { token: string; environment: ApnsEnvironment };
  /** Tool names this device can run (reported in hello). Older iPhone builds don't send it. */
  capabilities?: string[];
  /** Tools the device declares itself (the Mac's browser tools), listed to agents with their prefix. */
  toolsets?: DeviceToolset[];
  /** How the phone's history recording is doing (reported in hello), for list_devices and debugging. */
  history?: DeviceHistoryStatus;
  /** Places the owner saved in the app (Home, Work…); the phone keeps a geofence on each. */
  places?: SavedPlace[];
  /** Found locations (find_location) the phone has a geofence on, for place triggers (reported in hello). */
  watching?: string[];
  lastSeenAt: string;
}

export interface DeviceHistoryStatus {
  /** Visit monitoring is registered with iOS. */
  visitsMonitoring?: boolean;
  /** Significant-change monitoring is registered with iOS. */
  significantChanges?: boolean;
  /** Points and visits waiting on the phone to be uploaded. */
  pending?: number;
  /** Saved places with a geofence registered with iOS. */
  placesMonitored?: number;
  /** The moving geofence that wakes the phone every few hundred metres is registered. */
  leash?: boolean;
  lastEventAt?: string;
  lastUploadAt?: string;
  lastError?: string;
}

/** How long a battery check waits: the notification extension answers in a few seconds, or the phone is off or offline. */
const BATTERY_TIMEOUT_MS = 15_000;

/** What every iPhone build can do; newer ones report the rest in their hello. */
const LEGACY_IPHONE_CAPABILITIES = new Set([
  "get_current_location", "get_last_known_location", "send_notification", "list_reminder_lists", "list_reminders",
  "get_reminder", "create_reminder", "create_reminders", "update_reminder", "complete_reminder", "delete_reminder",
  "create_reminder_list", "update_reminder_list", "delete_reminder_list", "search_contacts", "get_motion_activity",
  "get_steps", "get_device_status", "get_battery_level", "get_location_history",
]);

/** Tools served from the server's own records about a phone: any iPhone build can be asked. */
const SERVER_TOOLS = [
  "list_places", "find_location", "create_place_trigger", "cancel_place_trigger", "test_place_trigger",
  "create_battery_trigger", "cancel_battery_trigger", "test_battery_trigger",
];

export interface LocationFix {
  latitude: number;
  longitude: number;
  horizontalAccuracy?: number;
  altitude?: number;
  verticalAccuracy?: number;
  speed?: number;
  course?: number;
  /** ISO-8601 time the fix was taken on the device. */
  timestamp: string;
  address?: { full?: string; short?: string; city?: string; country?: string };
  /** Why the device sent this fix: request | update | wake */
  source?: string;
  receivedAt: string;
}

export type RequestState = "sent" | "acknowledged" | "locating" | "running" | "awaiting_user";
export type RequestKind = "location" | "command";

interface Settlement {
  location?: LocationFix;
  result?: unknown;
  error?: { code: string; message: string };
}

export type CommandOutcome =
  | { status: "ok"; result: unknown; deliveries: string[]; latencyMs: number }
  | { status: "error" | "timeout" | "offline"; code: string; message: string; /** What the phone is waiting for its owner to do. */ reason?: string; deliveries: string[]; latencyMs: number };

export interface AgentNotification {
  title: string;
  body: string;
  subtitle?: string;
  mediaJobId?: string;
  /** Interactive prompt id and choices (shown in the notification's long-press menu and in-app sheet). */
  promptId?: string;
  options?: PromptOption[];
  expiresAt?: number;
  /** passive | active | time_sensitive */
  interruptionLevel?: "passive" | "active" | "time_sensitive";
  sound?: boolean;
  url?: string;
  thread?: string;
  /** Name shown as the sender (defaults to the title). */
  sender?: string;
  /** An app build ready to install. `native`: the app opens iOS's install prompt itself; otherwise `url` has the page. */
  build?: { id: string; bundleId: string; native: boolean };
}

export type LocationOutcome =
  | { status: "ok"; device: DeviceRecord; location: LocationFix; cached: boolean; latencyMs: number; deliveries: string[] }
  | {
      status: "error" | "timeout" | "offline";
      device: DeviceRecord;
      code: string;
      message: string;
      deliveries: string[];
      lastKnown?: LocationFix;
    };

interface PendingRequest {
  id: string;
  deviceId: string;
  kind: RequestKind;
  command?: string;
  params?: Record<string, unknown>;
  /** Read-only command: its fallback push is passive (no banner or sound) and removed once answered. */
  quiet?: boolean;
  /**
   * The server's own battery check for a trigger, not an agent's: the phone leaves no receipt, and the push is for the
   * notification extension only (it doesn't start the app) and is dropped if the phone is offline.
   */
  background?: boolean;
  createdAt: number;
  state: RequestState;
  stateMessage?: string;
  /** Why the phone waits for its owner (`locked`: Health can only be read once they unlock it). */
  stateCode?: string;
  settled: boolean;
  resolve: (result: Settlement) => void;
  /** Called when the owner is shown a notification and has to act; extends the wait. */
  onUserPrompt?: () => void;
}

export interface DeviceSocketData {
  deviceId?: string;
}

type DeviceSocket = ServerWebSocket<DeviceSocketData>;

interface PersistedState {
  devices: Record<string, DeviceRecord>;
  locations: Record<string, LocationFix>;
}

const PENDING_RETENTION_MS = 10 * 60 * 1000;

/** Apple allows 64 bytes: long bundle ids keep their end, which tells apps apart. */
const collapseBuild = (bundleId: string) => `build-${bundleId.slice(-58)}`;

function nowIso(): string {
  return new Date().toISOString();
}

function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[devices]", ...parts);
}

export class DeviceHub {
  private devices = new Map<string, DeviceRecord>();
  private locations = new Map<string, LocationFix>();
  private sockets = new Map<string, DeviceSocket>();
  private pending = new Map<string, PendingRequest>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Devices whose last history fix was rough, waiting to be asked for a better one. */
  private roughRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** When each device was last asked, to stay inside iOS's small budget of silent pushes. */
  private roughRetriesSent = new Map<string, number[]>();
  /** How long after a rough fix to ask again: time to come back above ground, well before iOS's next update (5 min). */
  roughRetryDelayMs = 75_000;
  private statePath: string;

  constructor(
    dataDir: string,
    private apns: Apns | null,
    readonly history: LocationHistory | null = null,
    readonly triggers: PlaceTriggers | null = null,
    readonly prompts: NotificationPrompts | null = null,
    readonly batteryTriggers: BatteryTriggers | null = null,
    private readonly defaultMac?: string,
  ) {
    this.statePath = join(dataDir, "state.json");
    this.load();
    setInterval(() => this.prunePending(), 60_000).unref?.();
  }

  // MARK: Persistence

  private load() {
    if (!existsSync(this.statePath)) return;
    try {
      const state = JSON.parse(readFileSync(this.statePath, "utf8")) as PersistedState;
      for (const [id, device] of Object.entries(state.devices ?? {})) this.devices.set(id, device);
      for (const [id, fix] of Object.entries(state.locations ?? {})) this.locations.set(id, fix);
      log(`loaded ${this.devices.size} device(s) from ${this.statePath}`);
    } catch (error) {
      log("could not read saved state:", error);
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const state: PersistedState = {
        devices: Object.fromEntries(this.devices),
        locations: Object.fromEntries(this.locations),
      };
      const tmp = `${this.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2));
      renameSync(tmp, this.statePath);
    }, 500);
  }

  // MARK: Queries

  device(deviceId: string): DeviceRecord | undefined {
    return this.devices.get(deviceId);
  }

  isConnected(deviceId: string): boolean {
    return this.sockets.has(deviceId);
  }

  lastLocation(deviceId: string): LocationFix | undefined {
    return this.locations.get(deviceId);
  }

  list(): DeviceRecord[] {
    return [...this.devices.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  /** Every toolset devices declared, the most recently seen device first. */
  toolsets(): { device: DeviceRecord; toolset: DeviceToolset }[] {
    return this.list().flatMap((device) => (device.toolsets ?? []).map((toolset) => ({ device, toolset })));
  }

  /** Finds a device by id or (partial, case-insensitive) name. Defaults to the most recently seen device. */
  supports(device: DeviceRecord, capability: string): boolean {
    if (device.platform === "macOS") return device.capabilities?.includes(capability) ?? false;
    return SERVER_TOOLS.includes(capability) || LEGACY_IPHONE_CAPABILITIES.has(capability) || Boolean(device.capabilities?.includes(capability));
  }

  /** True when this device is the configured default Mac (DEFAULT_MAC). */
  isPreferredMac(device: DeviceRecord): boolean {
    if (!this.defaultMac || device.platform !== "macOS") return false;
    const target = this.defaultMac.toLowerCase();
    return device.id.toLowerCase() === target || device.name.toLowerCase() === target;
  }

  /** The device to run a tool on: the one named, or the default/most recently active one that supports the tool. */
  find(query?: string, capability?: string): DeviceRecord | undefined {
    const devices = this.list().filter((d) => !capability || this.supports(d, capability));
    const pick = (list: DeviceRecord[]) =>
      list.find((d) => this.isConnected(d.id) && this.isPreferredMac(d)) ??
      list.find((d) => this.isConnected(d.id)) ??
      list.find((d) => this.isPreferredMac(d)) ??
      list[0];
    if (!query) return pick(devices);
    const needle = query.toLowerCase();
    const exactId = devices.filter((d) => d.id.toLowerCase() === needle);
    if (exactId.length) return pick(exactId);
    const exactName = devices.filter((d) => d.name.toLowerCase() === needle);
    if (exactName.length) return pick(exactName);
    const partial = devices.filter((d) => d.name.toLowerCase().includes(needle));
    return partial.length ? pick(partial) : undefined;
  }

  /** Sends a connected device a message without waiting for an answer. */
  sendMessage(deviceId: string, message: Record<string, unknown>): boolean {
    const socket = this.sockets.get(deviceId);
    return Boolean(socket && socket.send(JSON.stringify(message)) !== 0);
  }

  /** Called with each hello and status a device sends, once its record is up to date. */
  onHello?: (device: DeviceRecord, message: Record<string, unknown>) => void;

  // MARK: Device messages (shared by the WebSocket and HTTP endpoints)

  handleMessage(message: any, socket?: DeviceSocket): unknown {
    if (!message || typeof message !== "object") return { ok: false, error: "Invalid message" };

    switch (message.type) {
      case "hello":
      case "status": {
        const device = this.upsertDevice(message);
        if (!device) return { ok: false, error: "Missing device.id" };
        if (socket) this.attachSocket(device.id, socket);
        this.onHello?.(device, message);
        return { ok: true, type: "welcome", deviceId: device.id, pending: this.pendingFor(device.id), ...this.watchFor(device.id) };
      }
      case "location": {
        const deviceId = this.deviceIdFor(message, socket);
        if (!deviceId) return { ok: false, error: "Unknown device" };
        const fix = this.recordLocation(deviceId, message.location, message.source ?? (message.requestId ? "request" : "update"));
        if (!fix) return { ok: false, error: "Invalid location" };
        if (message.requestId) this.settle(message.requestId, { location: fix });
        // A fix taken after a request started answers that request too. Older fixes (e.g. the cached
        // location iOS hands over when significant-change monitoring relaunches the app) never do.
        const takenAt = Date.parse(fix.timestamp);
        for (const request of this.pending.values()) {
          if (request.kind === "location" && request.deviceId === deviceId && !request.settled && takenAt >= request.createdAt - 5_000) {
            this.settle(request.id, { location: fix });
          }
        }
        return { ok: true };
      }
      case "visit": {
        const deviceId = this.deviceIdFor(message, socket);
        if (!deviceId) return { ok: false, error: "Unknown device" };
        return this.recordVisit(deviceId, message.visit);
      }
      case "place": {
        const deviceId = this.deviceIdFor(message, socket);
        if (!deviceId) return { ok: false, error: "Unknown device" };
        if (!this.triggers) return { ok: true, result: "ignored" };
        return this.triggers.handleEvent(deviceId, message);
      }
      case "notification_response": {
        const deviceId = this.deviceIdFor(message, socket);
        if (!deviceId) return { ok: false, error: "Unknown device" };
        if (!this.prompts) return { ok: false, error: "Notification prompts unavailable" };
        return this.prompts.recordResponse(deviceId, message);
      }
      case "location_error": {
        if (message.requestId) {
          this.settle(message.requestId, {
            error: { code: String(message.code ?? "unavailable"), message: String(message.message ?? "Location unavailable") },
          });
        }
        return { ok: true };
      }
      case "command_result": {
        if (message.requestId) {
          this.settle(
            message.requestId,
            message.ok === false
              ? { error: { code: String(message.error?.code ?? "failed"), message: String(message.error?.message ?? "The command failed") } }
              : { result: message.result ?? null },
          );
        }
        return { ok: true };
      }
      case "request_state": {
        const request = this.pending.get(message.requestId);
        if (request && !request.settled) {
          request.state = message.state as RequestState;
          request.stateMessage = message.message;
          request.stateCode = message.code;
          log(`request ${request.id} → ${request.state}${request.stateMessage ? ` (${request.stateMessage})` : ""}`);
          if (request.state === "awaiting_user") request.onUserPrompt?.();
        }
        return { ok: true };
      }
      case "pong":
        return { ok: true };
      default:
        return { ok: false, error: `Unknown message type: ${message.type}` };
    }
  }

  private deviceIdFor(message: any, socket?: DeviceSocket): string | undefined {
    const id = socket?.data.deviceId ?? message.deviceId ?? message.device?.id;
    return id && this.devices.has(id) ? id : undefined;
  }

  private upsertDevice(message: any): DeviceRecord | undefined {
    const info = message.device ?? {};
    const id: string | undefined = info.id ?? message.deviceId;
    if (!id) return undefined;

    const existing = this.devices.get(id);
    const device: DeviceRecord = {
      ...existing,
      id,
      name: info.name ?? existing?.name ?? "Unnamed device",
      model: info.model ?? existing?.model,
      platform: info.platform ?? existing?.platform,
      systemVersion: info.systemVersion ?? existing?.systemVersion,
      appVersion: info.appVersion ?? existing?.appVersion,
      battery: message.battery ?? existing?.battery,
      batteryAt: message.battery ? nowIso() : existing?.batteryAt,
      timeZone: info.timeZone ?? existing?.timeZone,
      capabilities: Array.isArray(message.capabilities) ? message.capabilities.map(String) : existing?.capabilities,
      // A device that sends the field states its toolsets (an empty list removes them); older builds don't send it.
      toolsets: "toolsets" in message ? sanitizeToolsets(message.toolsets) : existing?.toolsets,
      history: message.history && typeof message.history === "object" ? sanitizeHistoryStatus(message.history) : existing?.history,
      // A build that sends the field states its places (an empty list removes them).
      places: "places" in message ? sanitizePlaces(message.places) : existing?.places,
      watching: Array.isArray(message.watching)
        ? message.watching.filter((id: unknown): id is string => typeof id === "string").slice(0, 20)
        : existing?.watching,
      permissions: { ...existing?.permissions, ...message.permissions },
      push: message.push?.token
        ? { token: String(message.push.token), environment: message.push.environment === "production" ? "production" : "sandbox" }
        : existing?.push,
      lastSeenAt: nowIso(),
    };
    if (!existing) log(`registered device "${device.name}" (${id})`);
    this.devices.set(id, device);
    this.scheduleSave();
    if (message.battery) this.batteryTriggers?.noteReading(id, message.battery);
    return device;
  }

  private recordLocation(deviceId: string, raw: any, source: string): LocationFix | undefined {
    const latitude = Number(raw?.latitude);
    const longitude = Number(raw?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;

    const optional = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
    const fix: LocationFix = {
      latitude,
      longitude,
      horizontalAccuracy: optional(raw.horizontalAccuracy),
      altitude: typeof raw.altitude === "number" ? raw.altitude : undefined,
      verticalAccuracy: optional(raw.verticalAccuracy),
      speed: optional(raw.speed),
      course: optional(raw.course),
      timestamp: typeof raw.timestamp === "string" ? raw.timestamp : nowIso(),
      address: raw.address,
      source,
      receivedAt: nowIso(),
    };

    // Keep an address from a previous fix if the new one is essentially the same place.
    const previous = this.locations.get(deviceId);
    if (!fix.address && previous?.address && distanceMeters(previous, fix) < 75) fix.address = previous.address;

    // Never replace the stored location with an older one.
    if (!previous || Date.parse(fix.timestamp) >= Date.parse(previous.timestamp)) this.locations.set(deviceId, fix);
    const device = this.devices.get(deviceId);
    if (device) device.lastSeenAt = nowIso();
    this.scheduleSave();
    this.recordPoint(deviceId, fix, raw.address);
    if (device) this.followRoughFix(device, fix);
    return fix;
  }

  /** Whether fixes and visits from this device go into the location history. */
  recordsHistory(deviceId: string): boolean {
    return Boolean(this.history) && this.devices.get(deviceId)?.permissions.historyEnabled === true;
  }

  private recordPoint(deviceId: string, fix: LocationFix, address?: LocationFix["address"]) {
    if (!this.history || !this.recordsHistory(deviceId)) return;
    const taken = Date.parse(fix.timestamp);
    if (!Number.isFinite(taken)) return;
    const name = this.devices.get(deviceId)?.name ?? deviceId;
    try {
      const added = this.history.addPoint(deviceId, {
        t: taken,
        lat: fix.latitude,
        lon: fix.longitude,
        accuracy: fix.horizontalAccuracy,
        altitude: fix.altitude,
        speed: fix.speed,
        course: fix.course,
        source: fix.source ?? "update",
        place: address?.short ?? address?.full,
      });
      const age = Math.round((Date.now() - taken) / 1000);
      historyLog(`${name}: ${added ? "+point" : "duplicate point"} ${fix.source} ±${Math.round(fix.horizontalAccuracy ?? -1)}m, taken ${formatAge(age)} ago`);
    } catch (error) {
      historyLog(`${name}: could not store a point: ${String(error)}`);
    }
  }

  private recordVisit(deviceId: string, raw: any): { ok: boolean; error?: string; result?: string } {
    const name = this.devices.get(deviceId)?.name ?? deviceId;
    if (!this.history) return { ok: true, result: "ignored" };
    if (!this.recordsHistory(deviceId)) {
      historyLog(`${name}: visit ignored (history is off for this device)`);
      return { ok: true, result: "ignored" };
    }
    const latitude = Number(raw?.latitude);
    const longitude = Number(raw?.longitude);
    const time = (value: unknown) => {
      if (typeof value !== "string" || !value) return null;
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? ms : null;
    };
    const arrival = time(raw?.arrival);
    const departure = time(raw?.departure);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return { ok: false, error: "Invalid visit coordinate" };
    }
    if (arrival === null && departure === null) return { ok: false, error: "A visit needs an arrival or a departure" };
    try {
      const result = this.history.addVisit(deviceId, {
        arrival,
        departure,
        lat: latitude,
        lon: longitude,
        accuracy: typeof raw.horizontalAccuracy === "number" && raw.horizontalAccuracy >= 0 ? raw.horizontalAccuracy : undefined,
        name: raw.name,
        address: raw.address?.short ?? raw.address?.full,
        city: raw.address?.city,
        country: raw.address?.country,
      });
      const clock = (ms: number | null) => (ms === null ? "?" : new Date(ms).toISOString().slice(11, 16) + "Z");
      historyLog(
        `${name}: visit ${result} (arrived ${clock(arrival)}, ${departure === null ? "still there" : `left ${clock(departure)}`}) ±${Math.round(raw.horizontalAccuracy ?? -1)}m${raw.name || raw.address ? ", named" : ""}`,
      );
      return { ok: true, result };
    } catch (error) {
      historyLog(`${name}: could not store a visit: ${String(error)}`);
      return { ok: false, error: "Could not store the visit" };
    }
  }

  // MARK: Sockets

  private attachSocket(deviceId: string, socket: DeviceSocket) {
    const previous = this.sockets.get(deviceId);
    if (previous === socket) return;
    if (previous) {
      try {
        previous.close(4000, "Replaced by a newer connection");
      } catch {}
    }
    socket.data.deviceId = deviceId;
    this.sockets.set(deviceId, socket);
    log(`device ${this.devices.get(deviceId)?.name ?? deviceId} connected`);
  }

  detachSocket(socket: DeviceSocket) {
    const deviceId = socket.data.deviceId;
    if (deviceId && this.sockets.get(deviceId) === socket) {
      this.sockets.delete(deviceId);
      log(`device ${this.devices.get(deviceId)?.name ?? deviceId} disconnected`);
    }
  }

  // MARK: Requests to the device

  /** The found locations an iPhone should watch, as sent in welcome, `watch` and the pending list. */
  watchFor(deviceId: string): { watch?: SavedPlace[] } {
    if (!this.triggers || this.devices.get(deviceId)?.platform === "macOS") return {};
    return { watch: this.triggers.watchList(deviceId) };
  }

  /**
   * Tells the phone which found locations to watch: over its socket, or (for a new one) with a silent push that
   * wakes the app to say hello and collect them. If iOS holds the push back, the app still collects them the next
   * time it runs, which the moving geofence makes happen as soon as the owner moves.
   */
  async sendWatch(deviceId: string, wake: boolean) {
    const device = this.devices.get(deviceId);
    if (!device) return;
    const socket = this.sockets.get(deviceId);
    if (socket) {
      socket.send(JSON.stringify({ type: "watch", ...this.watchFor(deviceId) }));
      return;
    }
    if (!wake || !this.apns || !device.push) return;
    const result = await this.apns.send(device.push.token, device.push.environment, { aps: { "content-available": 1 }, kind: "watch" }, {
      pushType: "background",
      priority: 5,
      ttlSeconds: 3600,
      collapseId: undefined,
    });
    log(`background push to ${device.name} (watch): ${result.ok ? "delivered to APNs" : `failed (${result.status} ${result.reason ?? ""})`}`);
    this.handleFailedPush(device, result);
  }

  /**
   * A rough fix (no GPS or Wi-Fi where the phone was) gets one more try a little later. A suspended app can't wake
   * itself, so the server does it with a silent push, unless a good fix arrives first. iOS allows only a few silent
   * pushes an hour and agents' location requests need them too, so it asks at most twice an hour.
   */
  private followRoughFix(device: DeviceRecord, fix: LocationFix) {
    const age = Date.now() - Date.parse(fix.timestamp);
    if (age > 2 * 60_000) return; // Uploaded late: it says nothing about where the phone is now.
    if (!isRough({ accuracy: fix.horizontalAccuracy })) {
      clearTimeout(this.roughRetries.get(device.id));
      this.roughRetries.delete(device.id);
      return;
    }
    if (!this.apns || !device.push || !this.recordsHistory(device.id) || this.roughRetries.has(device.id)) return;
    const recent = (this.roughRetriesSent.get(device.id) ?? []).filter((at) => Date.now() - at < 3_600_000);
    if (recent.length >= 2) return;
    const timer = setTimeout(() => {
      this.roughRetries.delete(device.id);
      void this.sendRoughRetry(device.id, recent);
    }, this.roughRetryDelayMs);
    timer.unref?.();
    this.roughRetries.set(device.id, timer);
  }

  private async sendRoughRetry(deviceId: string, recent: number[]) {
    const device = this.devices.get(deviceId);
    if (!device?.push || !this.apns) return;
    this.roughRetriesSent.set(deviceId, [...recent, Date.now()]);
    const result = await this.apns.send(device.push.token, device.push.environment, { aps: { "content-available": 1 }, kind: "refix" }, {
      pushType: "background",
      priority: 5,
      ttlSeconds: 0,
    });
    log(`background push to ${device.name} (refix): ${result.ok ? "delivered to APNs" : `failed (${result.status} ${result.reason ?? ""})`}`);
    this.handleFailedPush(device, result);
  }

  /** Waits until the phone reports that it watches this found location. */
  async waitForWatching(deviceId: string, locationId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.devices.get(deviceId)?.watching?.includes(locationId)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  pendingFor(deviceId: string) {
    return [...this.pending.values()]
      .filter((r) => r.deviceId === deviceId && !r.settled)
      .map((r) => ({ ...this.requestMessage(r), createdAt: new Date(r.createdAt).toISOString() }));
  }

  private requestMessage(request: PendingRequest): Record<string, unknown> {
    return request.kind === "location"
      ? { type: "location_request", requestId: request.id }
      : { type: "command", requestId: request.id, command: request.command, params: request.params ?? {} };
  }

  private settle(requestId: string, result: Settlement) {
    const request = this.pending.get(requestId);
    if (!request || request.settled) return;
    request.settled = true;
    request.resolve(result);
  }

  private prunePending() {
    const cutoff = Date.now() - PENDING_RETENTION_MS;
    for (const [id, request] of this.pending) {
      if (request.createdAt < cutoff) this.pending.delete(id);
    }
  }

  private handleFailedPush(device: DeviceRecord, result: PushResult) {
    if (!result.ok && (result.reason === "BadDeviceToken" || result.reason === "Unregistered")) {
      device.push = undefined;
      this.scheduleSave();
    }
  }

  private async push(device: DeviceRecord, kind: "background" | "alert", request: PendingRequest): Promise<string | null> {
    if (!this.apns || !device.push) return null;
    // The request travels inside the push so the app (or its notification extension) can act on it
    // straight away. Oversized parameters are left out; the app then fetches them from /api/device/pending.
    let body: Record<string, unknown> = { ...this.requestMessage(request), kind: request.kind === "location" ? "location_request" : "command" };
    if (JSON.stringify(body).length > 3_000) body = { ...body, params: undefined, fetch: true };
    const alert = alertText(request);
    const payload =
      kind === "background"
        ? { aps: { "content-available": 1 }, ...body }
        : {
            aps: {
              alert,
              sound: request.quiet ? undefined : "default",
              "content-available": request.background ? undefined : 1,
              "mutable-content": 1,
              "interruption-level": request.quiet ? "passive" : undefined,
              "thread-id": request.kind === "location" ? "location-requests" : request.quiet ? "agent-reads" : "agent-requests",
            },
            ...body,
          };
    const result = await this.apns.send(device.push.token, device.push.environment, payload, {
      pushType: kind,
      priority: kind === "background" ? 5 : 10,
      ttlSeconds: request.background ? 0 : kind === "background" ? 60 : PENDING_RETENTION_MS / 1000,
      collapseId: kind === "alert" ? `request-${request.id}`.slice(0, 64) : undefined,
    });
    log(`${kind} push to ${device.name} (${request.command ?? request.kind}): ${result.ok ? "delivered to APNs" : `failed (${result.status} ${result.reason ?? ""})`}`);
    this.handleFailedPush(device, result);
    return result.ok ? `${kind}_push` : null;
  }

  /**
   * Delivers a request to the device and waits for its answer. Escalates from the WebSocket to a silent
   * push (wakes the app) to a visible notification (handled by the notification extension, or tapped by
   * the owner). Once the owner is asked to act, the wait is extended to give them time.
   */
  private async dispatch(
    device: DeviceRecord,
    spec: { kind: RequestKind; command?: string; params?: Record<string, unknown>; quiet?: boolean; background?: boolean },
    options: { timeoutMs: number; userResponseMs: number },
  ): Promise<{ settlement: Settlement | null; offline: boolean; deliveries: string[]; latencyMs: number; request: PendingRequest }> {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const deliveries: string[] = [];
    let request!: PendingRequest;
    const settled = new Promise<Settlement>((resolve) => {
      request = { id: requestId, deviceId: device.id, createdAt: started, state: "sent", settled: false, resolve, ...spec };
      this.pending.set(requestId, request);
    });

    const socket = this.sockets.get(device.id);
    if (socket) {
      socket.send(JSON.stringify(this.requestMessage(request)));
      deliveries.push("websocket");
    }

    const canPush = Boolean(this.apns && device.push);
    if (!socket && !canPush) {
      request.settled = true;
      return { settlement: null, offline: true, deliveries, latencyMs: 0, request };
    }

    const timers: ReturnType<typeof setTimeout>[] = [];
    if (canPush) {
      const silentDelay = socket ? 4_000 : 0;
      const isWaiting = () => !request.settled && request.state === "sent";
      // Commands go straight to the visible push: the notification extension runs them within about a
      // second even when iOS is holding back silent pushes, and the push also wakes the app. Location
      // requests need the app itself, so they try a silent push first.
      const isCommand = request.kind === "command";
      if (!isCommand) {
        timers.push(
          setTimeout(async () => {
            if (!isWaiting()) return;
            const sent = await this.push(device, "background", request);
            if (sent) deliveries.push(sent);
          }, silentDelay),
        );
      }
      const mayAsk = isCommand || device.permissions.notifyOnLocationRequest !== false;
      if (mayAsk) timers.push(
        setTimeout(async () => {
          if (!isWaiting()) return;
          const sent = await this.push(device, "alert", request);
          if (sent) {
            deliveries.push(sent);
            if (!request.quiet) request.onUserPrompt?.();
          }
        }, isCommand ? silentDelay : silentDelay + 6_000),
      );
    }

    let deadline = started + options.timeoutMs;
    let wake: (() => void) | null = null;
    request.onUserPrompt = () => {
      const extended = Math.min(Date.now() + options.userResponseMs, started + 120_000);
      if (extended > deadline) {
        deadline = extended;
        log(`request ${requestId} waiting for the owner until ${new Date(deadline).toISOString()}`);
        wake?.();
      }
    };
    const timeout = new Promise<null>((resolve) => {
      const arm = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return resolve(null);
        const timer = setTimeout(arm, remaining);
        timers.push(timer);
        wake = () => {
          clearTimeout(timer);
          arm();
        };
      };
      arm();
    });
    const settlement = await Promise.race([settled, timeout]);
    timers.forEach(clearTimeout);
    // Health data is only sent while an agent waits for it: unlocking the phone later must not still answer.
    const tooLate = !settlement && request.stateCode === "locked";
    if (device.platform === "macOS" || request.background || tooLate) this.pending.delete(requestId);
    return { settlement, offline: false, deliveries, latencyMs: Date.now() - started, request };
  }

  async requestLocation(
    device: DeviceRecord,
    options: { timeoutMs: number; maxAgeMs: number; userResponseMs: number },
  ): Promise<LocationOutcome> {
    const lastKnown = this.locations.get(device.id);

    if (options.maxAgeMs > 0 && lastKnown && Date.now() - Date.parse(lastKnown.timestamp) <= options.maxAgeMs) {
      return { status: "ok", device, location: lastKnown, cached: true, latencyMs: 0, deliveries: ["cache"] };
    }

    if (device.permissions.sharingEnabled === false) {
      return {
        status: "error",
        device,
        code: "sharing_disabled",
        message: "Location sharing is turned off in the Agent Utilities app on this device.",
        deliveries: [],
        lastKnown,
      };
    }

    const { settlement, offline, deliveries, latencyMs, request } = await this.dispatch(device, { kind: "location" }, options);

    if (offline) {
      return {
        status: "offline",
        device,
        code: "offline",
        message:
          "The device is not connected and push wake-ups are not configured, so it cannot be reached right now. The last known location (if any) is included.",
        deliveries,
        lastKnown,
      };
    }
    if (settlement?.location) {
      return { status: "ok", device, location: settlement.location, cached: false, latencyMs, deliveries };
    }
    if (settlement?.error) {
      return { status: "error", device, ...settlement.error, deliveries, lastKnown: this.locations.get(device.id) };
    }

    const waitingOnUser = request.state === "awaiting_user";
    return {
      status: "timeout",
      device,
      code: waitingOnUser ? "awaiting_user" : "timeout",
      message: waitingOnUser
        ? `The device asked its owner to share their location via a notification (${request.stateMessage ?? "location access needs approval"}). Once they tap it, the fresh location becomes available via get_last_known_location.`
        : `The device did not answer within ${Math.round(latencyMs / 1000)}s. If the owner opens the app or taps the notification later, the location will be available via get_last_known_location.`,
      deliveries,
      lastKnown: this.locations.get(device.id),
    };
  }

  /** Runs a command on the device (reminders, contacts, motion, device status…) and returns its result. */
  async runCommand(
    device: DeviceRecord,
    command: string,
    params: Record<string, unknown>,
    options: { timeoutMs: number; userResponseMs: number; readOnly?: boolean; background?: boolean },
  ): Promise<CommandOutcome> {
    const { settlement, offline, deliveries, latencyMs, request } = await this.dispatch(
      device,
      { kind: "command", command, params, quiet: options.readOnly, background: options.background },
      options,
    );
    if (offline) {
      return {
        status: "offline",
        code: "offline",
        message: "The device is not connected and push wake-ups are not configured, so it cannot be reached right now.",
        deliveries,
        latencyMs,
      };
    }
    if (settlement?.error) return { status: "error", ...settlement.error, deliveries, latencyMs };
    if (settlement) return { status: "ok", result: settlement.result, deliveries, latencyMs };

    const waitingOnUser = request.state === "awaiting_user";
    return {
      status: "timeout",
      code: waitingOnUser ? "awaiting_user" : "timeout",
      message: waitingOnUser
        ? `The device asked its owner to approve this via a notification (${request.stateMessage ?? "a permission is needed"}). It will run as soon as they tap it; check again shortly.`
        : `The device did not answer within ${Math.round(latencyMs / 1000)}s. If the owner taps the notification, the command still runs.`,
      reason: waitingOnUser ? request.stateMessage : undefined,
      deliveries,
      latencyMs,
    };
  }

  /**
   * A receipt for an agent reading a location the server already had (live fixes get theirs from the phone).
   * Only when the owner asked for them in the app; never delays or fails the read itself.
   */
  noteLocationRead(device: DeviceRecord, body: string) {
    if (device.permissions.notifyOnLocationAccess === true) this.sendReceipt(device, "location_read", "Location shared", body, "location-shared");
  }

  /** The same for a battery reading the server already had. */
  noteBatteryRead(device: DeviceRecord) {
    if (device.permissions.notifyOnBatteryAccess === true) {
      this.sendReceipt(device, "battery_read", "Battery checked", "An agent read your last reported battery level.", "battery-access");
    }
  }

  /** `receipt-<thread>` is also the id of the app's own receipts, so only the newest one shows. */
  private sendReceipt(device: DeviceRecord, kind: string, title: string, body: string, thread: string) {
    if (!this.apns || !device.push) return;
    const payload = { aps: { alert: { title, body }, "mutable-content": 1, "thread-id": thread }, kind };
    this.apns
      .send(device.push.token, device.push.environment, payload, { pushType: "alert", priority: 10, ttlSeconds: 3600, collapseId: `receipt-${thread}` })
      .then((result) => this.handleFailedPush(device, result))
      .catch((error) => log(`${kind} receipt to ${device.name} failed: ${String(error)}`));
  }

  /**
   * Asks the phone for its battery level and keeps the reading, for checks moments later or while the phone is away.
   * `background`: the server's own check for a battery trigger, which the phone mentions to nobody.
   */
  async readBattery(deviceId: string, options: { background?: boolean } = {}): Promise<CommandOutcome> {
    const { background } = options;
    const outcome = await this.runCommand(this.devices.get(deviceId)!, "get_battery_level", background ? { background } : {}, {
      timeoutMs: BATTERY_TIMEOUT_MS,
      userResponseMs: 0,
      readOnly: true,
      background,
    });
    const reading = outcome.status === "ok" ? (outcome.result as BatteryReading | null) : null;
    // A hello during the check replaced the record, so look it up again.
    const device = this.devices.get(deviceId);
    if (typeof reading?.level === "number" && device) {
      device.battery = { level: reading.level, state: reading.state, low_power_mode: reading.low_power_mode };
      device.batteryAt = nowIso();
      this.scheduleSave();
      this.batteryTriggers?.noteReading(deviceId, device.battery);
    }
    return outcome;
  }

  /** Shows a notification from an agent on the device. Doesn't need the app to be running. */
  async sendNotification(device: DeviceRecord, notification: AgentNotification): Promise<PushResult & { reason?: string }> {
    if (!this.apns) return { ok: false, status: 0, reason: "Push notifications are not configured on the server (APNS_* settings)." };
    if (!device.push) return { ok: false, status: 0, reason: "This device has not registered for push notifications yet. Open the app once." };
    const level = notification.interruptionLevel ?? "active";
    const isPrompt = Boolean(notification.promptId && notification.options?.length);
    const compactOptions = isPrompt
      ? notification.options!.map((o) => ({
          id: o.id,
          label: o.label,
          ...(o.destructive ? { destructive: true } : {}),
          ...(o.requireUnlock ? {} : { unlock: false }),
        }))
      : undefined;

    const buildPayload = (body: string) =>
      JSON.parse(
        JSON.stringify({
          aps: {
            alert: { title: notification.title, subtitle: notification.subtitle, body },
            sound: notification.sound === false || level === "passive" ? undefined : "default",
            "mutable-content": 1,
            category: isPrompt ? "agent_prompt" : undefined,
            "interruption-level": level === "time_sensitive" ? "time-sensitive" : level,
            "thread-id": notification.thread ?? "agent-messages",
            "relevance-score": level === "time_sensitive" ? 1 : 0.5,
          },
          kind: notification.mediaJobId ? "media_proxy" : notification.build?.native ? "app_install" : isPrompt ? "agent_prompt" : "agent_message",
          build_id: notification.build?.native ? notification.build.id : undefined,
          bundle_id: notification.build?.native ? notification.build.bundleId : undefined,
          media_job_id: notification.mediaJobId,
          prompt_id: isPrompt ? notification.promptId : undefined,
          options: compactOptions,
          expires_at: isPrompt && notification.expiresAt ? new Date(notification.expiresAt).toISOString() : undefined,
          sender: notification.sender,
          url: notification.url,
        }),
      );

    // APNs caps alert payloads at 4096 bytes. Trim body if needed so options always arrive intact.
    const MAX_PAYLOAD_BYTES = 3800;
    let body = notification.body;
    let payload = buildPayload(body);
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_PAYLOAD_BYTES) {
      const overhead = Buffer.byteLength(JSON.stringify(buildPayload("")), "utf8");
      if (overhead + 4 > MAX_PAYLOAD_BYTES) {
        return { ok: false, status: 0, reason: "Notification payload (title, options, URL) exceeds Apple Push Notification size limit." };
      }
      // Binary-search the longest prefix of body that fits cleanly within MAX_PAYLOAD_BYTES.
      let lo = 0;
      let hi = body.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candidate = `${body.slice(0, mid).trimEnd()}…`;
        if (Buffer.byteLength(JSON.stringify(buildPayload(candidate)), "utf8") <= MAX_PAYLOAD_BYTES) lo = mid;
        else hi = mid - 1;
      }
      body = lo > 0 ? `${body.slice(0, lo).trimEnd()}…` : "";
      payload = buildPayload(body);
    }

    const ttlSeconds = notification.mediaJobId
      ? 2 * 60 * 60
      : isPrompt && notification.expiresAt
        ? Math.max(60, Math.min(7 * 24 * 60 * 60, Math.ceil((notification.expiresAt - Date.now()) / 1000)))
        : notification.build
          ? 3 * 24 * 60 * 60
          : 24 * 60 * 60;

    const result = await this.apns.send(device.push.token, device.push.environment, payload, {
      pushType: "alert",
      priority: level === "passive" ? 5 : 10,
      ttlSeconds,
      // A newer build of an app takes the place of the older one's notification.
      collapseId: isPrompt ? `prompt-${notification.promptId}`.slice(0, 64) : notification.build ? collapseBuild(notification.build.bundleId) : undefined,
    });
    log(`notification to ${device.name}: ${result.ok ? "delivered to APNs" : `failed (${result.status} ${result.reason ?? ""})`}`);
    this.handleFailedPush(device, result);
    return result;
  }
}

/** Text of the visible fallback notification for a request the app couldn't answer silently. */
function alertText(request: PendingRequest): { title: string; body: string } {
  if (request.kind === "location") {
    return { title: "Location requested", body: "An agent wants your current location. Tap to share it." };
  }
  const p = (request.params ?? {}) as Record<string, unknown>;
  const quoted = (value: unknown) => (typeof value === "string" && value ? ` “${value.slice(0, 80)}”` : "");
  const actions: Record<string, string> = {
    create_reminder: `add the reminder${quoted(p.title)}`,
    create_reminders: `add ${Array.isArray(p.reminders) ? p.reminders.length : "some"} reminders`,
    get_reminder: "read a reminder",
    update_reminder_list: "change a reminder list",
    delete_reminder_list: `delete the reminder list${quoted(p.list)}`,
    update_reminder: "update a reminder",
    complete_reminder: "complete a reminder",
    delete_reminder: "delete a reminder",
    list_reminders: "read your reminders",
    list_reminder_lists: "read your reminder lists",
    create_reminder_list: `create the reminder list${quoted(p.title)}`,
    search_contacts: `look up${quoted(p.query) || " a contact"} in your contacts`,
    get_motion_activity: "read your recent motion activity",
    get_steps: "read your step count",
    get_device_status: "check your phone's status",
    get_battery_level: "check your battery level",
    ...Object.fromEntries([...healthCommandNames].map((name) => [name, "read your health data"])),
  };
  const action = actions[request.command ?? ""] ?? "run a command";
  return { title: "Agent request", body: `An agent wants to ${action}. Tap to continue.` };
}

function historyLog(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[history]", ...parts);
}

function formatAge(seconds: number): string {
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function sanitizeHistoryStatus(raw: any): DeviceHistoryStatus {
  const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined);
  const string = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 300) : undefined);
  return {
    visitsMonitoring: bool(raw.visitsMonitoring),
    significantChanges: bool(raw.significantChanges),
    pending: typeof raw.pending === "number" && raw.pending >= 0 ? Math.round(raw.pending) : undefined,
    placesMonitored: typeof raw.placesMonitored === "number" && raw.placesMonitored >= 0 ? Math.round(raw.placesMonitored) : undefined,
    leash: bool(raw.leash),
    lastEventAt: string(raw.lastEventAt),
    lastUploadAt: string(raw.lastUploadAt),
    lastError: string(raw.lastError),
  };
}
