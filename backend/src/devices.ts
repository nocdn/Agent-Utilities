import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { Apns, ApnsEnvironment } from "./apns";

export interface DevicePermissions {
  /** notDetermined | restricted | denied | whenInUse | always */
  authorization?: string;
  /** full | reduced */
  accuracy?: string;
  sharingEnabled?: boolean;
  backgroundEnabled?: boolean;
  notificationsAuthorized?: boolean;
}

export interface DeviceRecord {
  id: string;
  name: string;
  model?: string;
  platform?: string;
  systemVersion?: string;
  appVersion?: string;
  battery?: { level?: number; state?: string };
  permissions: DevicePermissions;
  push?: { token: string; environment: ApnsEnvironment };
  lastSeenAt: string;
}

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

export type RequestState = "sent" | "acknowledged" | "locating" | "awaiting_user";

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
  createdAt: number;
  state: RequestState;
  stateMessage?: string;
  settled: boolean;
  resolve: (result: { location?: LocationFix; error?: { code: string; message: string } }) => void;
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
  private statePath: string;

  constructor(
    dataDir: string,
    private apns: Apns | null,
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

  isConnected(deviceId: string): boolean {
    return this.sockets.has(deviceId);
  }

  lastLocation(deviceId: string): LocationFix | undefined {
    return this.locations.get(deviceId);
  }

  list(): DeviceRecord[] {
    return [...this.devices.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  /** Finds a device by id or (partial, case-insensitive) name. Defaults to the most recently seen device. */
  find(query?: string): DeviceRecord | undefined {
    const devices = this.list();
    if (!query) return devices.find((d) => this.isConnected(d.id)) ?? devices[0];
    const needle = query.toLowerCase();
    return (
      devices.find((d) => d.id.toLowerCase() === needle) ??
      devices.find((d) => d.name.toLowerCase() === needle) ??
      devices.find((d) => d.name.toLowerCase().includes(needle))
    );
  }

  // MARK: Device messages (shared by the WebSocket and HTTP endpoints)

  handleMessage(message: any, socket?: DeviceSocket): unknown {
    if (!message || typeof message !== "object") return { ok: false, error: "Invalid message" };

    switch (message.type) {
      case "hello":
      case "status": {
        const device = this.upsertDevice(message);
        if (!device) return { ok: false, error: "Missing device.id" };
        if (socket) this.attachSocket(device.id, socket);
        return { ok: true, type: "welcome", deviceId: device.id, pending: this.pendingFor(device.id) };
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
          if (request.deviceId === deviceId && !request.settled && takenAt >= request.createdAt - 5_000) {
            this.settle(request.id, { location: fix });
          }
        }
        return { ok: true };
      }
      case "location_error": {
        if (message.requestId) {
          this.settle(message.requestId, {
            error: { code: String(message.code ?? "unavailable"), message: String(message.message ?? "Location unavailable") },
          });
        }
        return { ok: true };
      }
      case "request_state": {
        const request = this.pending.get(message.requestId);
        if (request && !request.settled) {
          request.state = message.state as RequestState;
          request.stateMessage = message.message;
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
      permissions: { ...existing?.permissions, ...message.permissions },
      push: message.push?.token
        ? { token: String(message.push.token), environment: message.push.environment === "production" ? "production" : "sandbox" }
        : existing?.push,
      lastSeenAt: nowIso(),
    };
    if (!existing) log(`registered device "${device.name}" (${id})`);
    this.devices.set(id, device);
    this.scheduleSave();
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
    return fix;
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

  // MARK: Location requests

  pendingFor(deviceId: string) {
    return [...this.pending.values()]
      .filter((r) => r.deviceId === deviceId && !r.settled)
      .map((r) => ({ type: "location_request", requestId: r.id, createdAt: new Date(r.createdAt).toISOString() }));
  }

  private settle(requestId: string, result: Parameters<PendingRequest["resolve"]>[0]) {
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

  private async push(device: DeviceRecord, kind: "background" | "alert", requestId: string): Promise<string | null> {
    if (!this.apns || !device.push) return null;
    const payload =
      kind === "background"
        ? { aps: { "content-available": 1 }, requestId, kind: "location_request" }
        : {
            aps: {
              alert: { title: "Location requested", body: "An agent wants your current location. Tap to share it." },
              sound: "default",
              "content-available": 1,
              "thread-id": "location-requests",
            },
            requestId,
            kind: "location_request",
          };
    const result = await this.apns.send(device.push.token, device.push.environment, payload, {
      pushType: kind,
      priority: kind === "background" ? 5 : 10,
      ttlSeconds: kind === "background" ? 60 : PENDING_RETENTION_MS / 1000,
      collapseId: kind === "alert" ? "location-request" : undefined,
    });
    log(`${kind} push to ${device.name}: ${result.ok ? "delivered to APNs" : `failed (${result.status} ${result.reason ?? ""})`}`);
    if (!result.ok && (result.reason === "BadDeviceToken" || result.reason === "Unregistered")) {
      device.push = undefined;
      this.scheduleSave();
    }
    return result.ok ? `${kind}_push` : null;
  }

  async requestLocation(
    device: DeviceRecord,
    options: { timeoutMs: number; maxAgeMs: number; userResponseMs: number },
  ): Promise<LocationOutcome> {
    const started = Date.now();
    const lastKnown = this.locations.get(device.id);

    if (options.maxAgeMs > 0 && lastKnown && started - Date.parse(lastKnown.timestamp) <= options.maxAgeMs) {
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

    const requestId = crypto.randomUUID();
    const deliveries: string[] = [];
    const settled = new Promise<Parameters<PendingRequest["resolve"]>[0]>((resolve) => {
      this.pending.set(requestId, {
        id: requestId,
        deviceId: device.id,
        createdAt: started,
        state: "sent",
        settled: false,
        resolve,
      });
    });

    const socket = this.sockets.get(device.id);
    if (socket) {
      socket.send(JSON.stringify({ type: "location_request", requestId }));
      deliveries.push("websocket");
    }

    const canPush = Boolean(this.apns && device.push);
    if (!socket && !canPush) {
      this.pending.get(requestId)!.settled = true;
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

    // Escalate: socket first, then a silent push to wake the app, then a visible notification
    // the user can tap if iOS refused to wake the app (e.g. after it was force-quit).
    const timers: ReturnType<typeof setTimeout>[] = [];
    if (canPush) {
      const silentDelay = socket ? 4_000 : 0;
      const isWaiting = () => {
        const request = this.pending.get(requestId);
        return request && !request.settled && request.state === "sent";
      };
      timers.push(
        setTimeout(async () => {
          if (!isWaiting()) return;
          const sent = await this.push(device, "background", requestId);
          if (sent) deliveries.push(sent);
        }, silentDelay),
      );
      timers.push(
        setTimeout(async () => {
          if (!isWaiting()) return;
          const sent = await this.push(device, "alert", requestId);
          if (sent) {
            deliveries.push(sent);
            this.pending.get(requestId)?.onUserPrompt?.();
          }
        }, silentDelay + 7_000),
      );
    }

    // Once the owner is asked to tap a notification, give them at least `userResponseMs` from that
    // moment, even if that runs past the normal timeout (never beyond two minutes in total).
    let deadline = started + options.timeoutMs;
    let wake: (() => void) | null = null;
    const pendingRequest = this.pending.get(requestId);
    if (pendingRequest) {
      pendingRequest.onUserPrompt = () => {
        const extended = Math.min(Date.now() + options.userResponseMs, started + 120_000);
        if (extended > deadline) {
          deadline = extended;
          log(`request ${requestId} waiting for the owner until ${new Date(deadline).toISOString()}`);
          wake?.();
        }
      };
    }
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
    const result = await Promise.race([settled, timeout]);
    timers.forEach(clearTimeout);

    if (result?.location) {
      return {
        status: "ok",
        device,
        location: result.location,
        cached: false,
        latencyMs: Date.now() - started,
        deliveries,
      };
    }
    if (result?.error) {
      return { status: "error", device, ...result.error, deliveries, lastKnown: this.locations.get(device.id) };
    }

    const request = this.pending.get(requestId);
    const waitingOnUser = request?.state === "awaiting_user";
    return {
      status: "timeout",
      device,
      code: waitingOnUser ? "awaiting_user" : "timeout",
      message: waitingOnUser
        ? `The device asked its owner to share their location via a notification (${request?.stateMessage ?? "location access needs approval"}). Once they tap it, the fresh location becomes available via get_last_known_location.`
        : `The device did not answer within ${Math.round((Date.now() - started) / 1000)}s. If the owner opens the app or taps the notification later, the location will be available via get_last_known_location.`,
      deliveries,
      lastKnown: this.locations.get(device.id),
    };
  }
}

export function distanceMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}
