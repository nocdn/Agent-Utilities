import { timingSafeEqual } from "node:crypto";
import { Apns } from "./apns";
import { loadConfig } from "./config";
import { DeviceHub, type DeviceSocketData } from "./devices";
import { createMcpHandler } from "./mcp";

const config = loadConfig();
const apns = config.apns ? new Apns(config.apns) : null;
const hub = new DeviceHub(config.dataDir, apns);
const handleMcp = createMcpHandler(hub, config);

function tokenMatches(provided: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(config.authToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAuthorized(req: Request, url: URL): boolean {
  const header = req.headers.get("authorization") ?? "";
  const provided = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : url.searchParams.get("token") ?? "";
  return tokenMatches(provided);
}

const unauthorized = () =>
  Response.json(
    { error: "unauthorized", message: "Send the server's AUTH_TOKEN as 'Authorization: Bearer <token>' or '?token=<token>'." },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="agent-utilities"' } },
  );

const server = Bun.serve<DeviceSocketData>({
  port: config.port,
  hostname: config.host,
  // Tool calls can wait up to two minutes for the phone.
  idleTimeout: 180,

  async fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true });
    }

    if (url.pathname === "/") {
      return Response.json({
        name: "Agent Utilities",
        mcp: `${url.origin}/mcp`,
        push: apns ? "configured" : "not configured",
      });
    }

    // For MCP clients that only accept a bare URL (no headers or query string): /mcp/<token>.
    if (url.pathname.startsWith("/mcp/")) {
      return tokenMatches(decodeURIComponent(url.pathname.slice(5))) ? handleMcp(req) : unauthorized();
    }

    if (!isAuthorized(req, url)) return unauthorized();

    switch (url.pathname) {
      case "/mcp":
        return handleMcp(req);

      case "/device/ws": {
        if (server.upgrade(req, { data: {} })) return undefined;
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      }

      // HTTP twin of the WebSocket protocol, used when the app is woken in the background.
      case "/api/device/messages": {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const body = await req.json().catch(() => null);
        const messages = Array.isArray(body) ? body : [body];
        const results = messages.map((message) => hub.handleMessage(message));
        return Response.json(Array.isArray(body) ? results : results[0]);
      }

      case "/api/device/pending": {
        const deviceId = url.searchParams.get("deviceId");
        if (!deviceId) return Response.json({ error: "deviceId is required" }, { status: 400 });
        return Response.json({ pending: hub.pendingFor(deviceId) });
      }

      default:
        return Response.json({ error: "not_found" }, { status: 404 });
    }
  },

  websocket: {
    idleTimeout: 90,
    sendPings: true,
    message(ws, raw) {
      let message: unknown;
      try {
        message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
      } catch {
        ws.send(JSON.stringify({ type: "error", error: "Invalid JSON" }));
        return;
      }
      const result = hub.handleMessage(message, ws) as Record<string, unknown> | undefined;
      if (result && (result.type === "welcome" || result.ok === false)) ws.send(JSON.stringify(result));
    },
    close(ws) {
      hub.detachSocket(ws);
    },
  },
});

const tokenNote =
  config.authTokenSource === "env"
    ? "from AUTH_TOKEN"
    : config.authTokenSource === "generated"
      ? `generated and saved to ${config.dataDir}/auth-token`
      : `loaded from ${config.dataDir}/auth-token`;
console.log(`Agent Utilities listening on http://${server.hostname}:${server.port}`);
console.log(`  MCP endpoint:   http://<host>:${server.port}/mcp`);
console.log(`  Auth token:     ${config.authToken} (${tokenNote})`);
console.log(`  Push wake-ups:  ${apns ? `APNs enabled (topic ${apns.topic})` : "disabled (set APNS_KEY_ID, APNS_TEAM_ID and APNS_KEY or APNS_KEY_PATH)"}`);
