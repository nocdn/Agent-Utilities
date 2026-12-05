import type { DeviceHub, DeviceRecord, LocationFix, LocationOutcome } from "./devices";
import type { Config } from "./config";

/**
 * A small, dependency-free MCP server speaking the Streamable HTTP transport in stateless mode:
 * every JSON-RPC message is POSTed to /mcp and answered with a single JSON response.
 */

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "agent-utilities", title: "Agent Utilities", version: "1.0.0" };

const INSTRUCTIONS = `Agent Utilities connects you to the user's own devices (currently their iPhone) through the Agent Utilities app.
Use get_current_location when you need to know where the user is right now — it asks the phone for a fresh GPS fix, which usually takes a few seconds.
Use get_last_known_location for a quick answer when a recent position is good enough. Use list_devices to see which devices are registered and whether location sharing is allowed.`;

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
  annotations?: Record<string, unknown>;
  run: (args: any) => Promise<ToolResult>;
}

interface ToolResult {
  content: { type: "text"; text: string }[];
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
    app_version: device.appVersion,
    connected: hub.isConnected(device.id),
    push_wake_available: Boolean(device.push),
    last_seen: device.lastSeenAt,
    battery_percent: device.battery?.level !== undefined && device.battery.level >= 0 ? Math.round(device.battery.level * 100) : undefined,
    battery_state: device.battery?.state,
    location_sharing_enabled: device.permissions.sharingEnabled,
    location_authorization: device.permissions.authorization,
    location_accuracy: device.permissions.accuracy,
    background_updates_enabled: device.permissions.backgroundEnabled,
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

function noDevice(query?: string): ToolResult {
  return jsonResult(
    {
      status: "error",
      code: "no_device",
      message: query
        ? `No device matches "${query}". Use list_devices to see registered devices.`
        : "No devices have connected yet. Open the Agent Utilities app on the iPhone and set this server's URL and token in Settings.",
    },
    true,
  );
}

export function createMcpHandler(hub: DeviceHub, config: Config) {
  const deviceProperty = {
    type: "string",
    description: "Device name or id. Defaults to the most recently active device.",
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
        const device = hub.find(args?.device);
        if (!device) return noDevice(args?.device);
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
        const device = hub.find(args?.device);
        if (!device) return noDevice(args?.device);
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
  ];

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
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: tools.map(({ run, ...definition }) => definition),
        });
      case "tools/call": {
        const tool = tools.find((t) => t.name === message.params?.name);
        if (!tool) return fail(-32602, `Unknown tool: ${message.params?.name}`);
        try {
          console.log(new Date().toISOString(), "[mcp]", `tools/call ${tool.name}`, JSON.stringify(message.params?.arguments ?? {}));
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
