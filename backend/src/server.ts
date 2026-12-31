import { rmSync } from "node:fs";
import { join } from "node:path";
import { PhoneProxy } from "./media/phoneProxy";
import { MediaJobs } from "./media/jobs";
import { timingSafeEqual } from "node:crypto";
import { Apns } from "./apns";
import { batteryPercent, BatteryTriggers } from "./batteryTriggers";
import { AppBuilds, BuildError, sendScript } from "./builds";
import { describeBuild, notifyBuild } from "./buildTools";
import { loadConfig } from "./config";
import { DeviceHub, type DeviceSocketData } from "./devices";
import { FileShelf } from "./files";
import { LocationHistory } from "./history";
import { createMcpHandler } from "./mcp";
import { PlaceTriggers } from "./places";
import { NotificationPrompts } from "./prompts";
import type { Server } from "bun";
import { SshSessions, type SshSocketData } from "./ssh";

const config = loadConfig();
const apns = config.apns ? new Apns(config.apns) : null;
const history = LocationHistory.open(config.dataDir, config.historyRetentionDays);
const triggers = PlaceTriggers.open(config.dataDir, config.events);
const batteryTriggers = new BatteryTriggers(triggers.db, triggers.outbox);
const prompts = NotificationPrompts.open(config.dataDir, config.events);
const prune = () => {
  history.prune();
  triggers.prune();
  batteryTriggers.prune();
  prompts.prune();
};
prune();
setInterval(prune, 6 * 3600_000);
const hub = new DeviceHub(config.dataDir, apns, history, triggers, prompts, batteryTriggers, config.defaultMac);
prompts.attach({
  device: (id) => {
    const device = hub.device(id);
    return device && { name: device.name, timeZone: device.timeZone };
  },
});
prompts.start();
triggers.attach({
  device: (id) => {
    const device = hub.device(id);
    return device && { name: device.name, timeZone: device.timeZone, places: device.places ?? [] };
  },
  notify: async (id, title, body, thread) => {
    const device = hub.device(id);
    if (!device) return false;
    const result = await hub.sendNotification(device, { title, body, interruptionLevel: "time_sensitive", thread, sender: "Agent Utilities" });
    return result.ok;
  },
  watchChanged: (id, added) => void hub.sendWatch(id, added),
});
triggers.start();
batteryTriggers.attach({
  device: (id) => hub.device(id),
  check: async (id) => {
    const outcome = await hub.readBattery(id, { background: true });
    return outcome.status === "ok" && batteryPercent(hub.device(id)?.battery) !== undefined;
  },
});
batteryTriggers.start();
const media = process.env.MEDIA_DIR ? new MediaJobs(process.env.MEDIA_DIR) : undefined;
const phoneSocket = media && join(media.dir, "phone-proxy.sock");
if (phoneSocket) rmSync(phoneSocket, { force: true });
const phoneProxy = phoneSocket ? new PhoneProxy(phoneSocket) : undefined;
const ssh = new SshSessions({
  device: (id) => hub.device(id),
  isConnected: (id) => hub.isConnected(id),
  run: (device, command, params) => hub.runCommand(device, command, params, { timeoutMs: 30_000, userResponseMs: 0 }),
  send: (id, message) => hub.sendMessage(id, message),
});
hub.onHello = (device, message) => ssh.sync(device.id, message.ssh);
const builds = new AppBuilds(config.dataDir, config.iphoneUdids);
const handleMcp = createMcpHandler(hub, config, media, ssh, builds);
const shelf = new FileShelf(config.dataDir);
setInterval(() => {
  shelf.sweep();
  builds.sweep();
}, 3600_000);
/** Largest file a device can hand over as a download link (a long browser recording). */
const MAX_FILE_BYTES = 1024 ** 3;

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

/** The address agents reach this server at, behind a TLS proxy too. */
function publicOrigin(req: Request, url: URL): string {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? url.protocol.replace(":", "");
  return `${proto}://${host}`;
}

/** /builds/<id>: an agent sends a build here; the phone fetches the install page, manifest, app and icon. */
async function handleBuild(req: Request, url: URL, server: Server<unknown>): Promise<Response> {
  const [, , id = "", name = ""] = url.pathname.split("/");
  const origin = publicOrigin(req, url);
  if (req.method === "GET" || req.method === "HEAD") {
    if (name === "send") return new Response(sendScript(`${origin}/builds/${builds.get(id)?.id ?? "expired"}`), { headers: { "Content-Type": "text/x-shellscript" } });
    // Downloads can take a while on mobile data.
    server.timeout(req, 0);
    return builds.serve(id, name, req, origin);
  }
  if ((req.method !== "PUT" && req.method !== "POST") || name) return new Response("Method Not Allowed", { status: 405 });
  server.timeout(req, 0);
  try {
    const reserved = builds.get(id);
    const build = await builds.receive(id, req.body, MAX_FILE_BYTES, reserved && hub.device(reserved.deviceId)?.systemVersion);
    const device = hub.device(build.deviceId);
    if (device) await notifyBuild(hub, builds, device, build, origin);
    return Response.json(describeBuild(hub, builds, build, origin));
  } catch (error) {
    if (error instanceof BuildError) return Response.json({ status: "error", code: error.code, message: error.message }, { status: error.status });
    return Response.json({ status: "error", code: "upload_failed", message: (error as Error).message }, { status: 400 });
  }
}

const unauthorized = () =>
  Response.json(
    { error: "unauthorized", message: "Send the server's AUTH_TOKEN as 'Authorization: Bearer <token>' or '?token=<token>'." },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="agent-utilities"' } },
  );

const server = Bun.serve<DeviceSocketData & SshSocketData & { proxyDevice?: string; proxyJob?: string }>({
  port: config.port,
  hostname: config.host,
  // Tool calls can wait up to two minutes for the phone.
  idleTimeout: 180,
  // Devices upload files for download links (see /device/files).
  maxRequestBodySize: MAX_FILE_BYTES + 1024 * 1024,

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

    // Download links handed to agents: the unguessable id is the credential, and it expires.
    if (url.pathname.startsWith("/files/") && (req.method === "GET" || req.method === "HEAD")) {
      const file = shelf.serve(url.pathname.split("/")[2] ?? "");
      return file ?? Response.json({ error: "not_found", message: "This link expired or never existed." }, { status: 404 });
    }

    if (media && url.pathname.startsWith("/media/") && (req.method === "GET" || req.method === "HEAD")) {
      server.timeout(req, 0);
      return media.serve(url.pathname.split("/")[2] ?? "", req) ?? new Response("Download not found or expired.", { status: 404 });
    }

    // Apps for the iPhone: the unguessable id is the credential, as iOS's installer can't send a token (see builds.ts).
    if (url.pathname.startsWith("/builds/")) return handleBuild(req, url, server);

    // The agent's side of an SSH session: the unguessable session id is the credential (see ssh.ts).
    if (url.pathname.startsWith("/ssh/")) return ssh.fetch(req, url, server as Server<SshSocketData>, publicOrigin(req, url));

    // Browser tools can wait for the user (a handoff) for up to 15 minutes; the tools' own deadlines bound them.
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) server.timeout(req, 0);

    // For MCP clients that only accept a bare URL (no headers or query string): /mcp/<token>.
    if (url.pathname.startsWith("/mcp/")) {
      return tokenMatches(decodeURIComponent(url.pathname.slice(5))) ? handleMcp(req, publicOrigin(req, url)) : unauthorized();
    }

    if (!isAuthorized(req, url)) return unauthorized();

    switch (url.pathname) {
      case "/mcp":
        return handleMcp(req, publicOrigin(req, url));

      case "/device/media-proxy": {
        const id = url.searchParams.get("device");
        if (!phoneProxy || !id || hub.device(id)?.platform !== "iOS") return new Response("iPhone proxy unavailable", { status: 403 });
        const jobId = url.searchParams.get("job");
        const job = jobId && media?.get(jobId);
        if (jobId && (!job || job.finished !== null)) return new Response("Download no longer needs a proxy", { status: 410 });
        if (server.upgrade(req, { data: { proxyDevice: id, proxyJob: jobId ?? undefined } })) return undefined;
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      }

      case "/device/ws": {
        if (server.upgrade(req, { data: {} })) return undefined;
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      }

      // The Mac dials in for one SSH connection.
      case "/device/ssh":
        return ssh.macFetch(req, url, server as Server<SshSocketData>);

      // A device hands over a file (a browser recording or screenshot) and gets a download link for agents.
      case "/device/files": {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        server.timeout(req, 0);
        try {
          const saved = await shelf.put(req.body, url.searchParams.get("name") ?? "file", req.headers.get("content-type"), MAX_FILE_BYTES);
          return Response.json({ ...saved, url: `${publicOrigin(req, url)}${saved.path}` });
        } catch (error) {
          return Response.json({ error: "upload_failed", message: (error as Error).message }, { status: 400 });
        }
      }

      // HTTP twin of the WebSocket protocol, used when the app is woken in the background.
      case "/api/device/messages": {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const body = await req.json().catch(() => null);
        const messages = Array.isArray(body) ? body : [body];
        const results = messages.map((message) => hub.handleMessage(message));
        if (messages.length > 1) {
          const failed = results.filter((r) => (r as { ok?: boolean } | undefined)?.ok === false).length;
          console.log(new Date().toISOString(), "[devices]", `batch of ${messages.length} message(s)${failed ? `, ${failed} rejected` : ""}`);
        }
        return Response.json(Array.isArray(body) ? results : results[0]);
      }

      // The owner pressed Delete Location History in the app.
      case "/api/device/history/delete": {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const body = (await req.json().catch(() => null)) as { deviceId?: unknown } | null;
        const deviceId = typeof body?.deviceId === "string" ? body.deviceId : "";
        if (!deviceId) return Response.json({ error: "deviceId is required" }, { status: 400 });
        return Response.json({ ok: true, deleted: history.deleteDevice(deviceId) });
      }

      // The builds listed in the app (Settings → App Builds), and deleting one there.
      case "/api/device/builds": {
        const deviceId = url.searchParams.get("deviceId") ?? "";
        const id = url.searchParams.get("id");
        if (req.method === "DELETE") {
          const build = builds.get(id);
          return Response.json({ ok: Boolean(build?.deviceId === deviceId && builds.remove(build.id)) });
        }
        const listed = builds.list(deviceId).map((build) => ({
          id: build.id,
          name: build.name,
          bundleId: build.bundleId,
          version: build.version,
          build: build.build,
          size: build.size,
          notes: build.notes,
          sentAt: new Date(build.uploadedAt!).toISOString(),
          hasIcon: build.hasIcon,
          state: builds.state(build),
        }));
        return Response.json({ builds: listed });
      }

      case "/api/device/pending": {
        const deviceId = url.searchParams.get("deviceId");
        if (!deviceId) return Response.json({ error: "deviceId is required" }, { status: 400 });
        return Response.json({ pending: hub.pendingFor(deviceId), ...hub.watchFor(deviceId) });
      }

      default:
        return Response.json({ error: "not_found" }, { status: 404 });
    }
  },

  websocket: {
    // Screenshots and uploaded files travel inside messages.
    maxPayloadLength: 64 * 1024 * 1024,
    idleTimeout: 90,
    sendPings: true,
    open(ws) {
      if (ws.data.ssh) { ssh.socket.open(ws); return; }
      if (ws.data.proxyDevice) phoneProxy?.connect(ws);
    },
    message(ws, raw) {
      if (ws.data.ssh) { ssh.socket.message(ws, raw); return; }
      if (ws.data.proxyDevice) { phoneProxy?.message(ws, raw); return; }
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
      if (ws.data.ssh) { ssh.socket.close(ws); return; }
      if (ws.data.proxyDevice) { phoneProxy?.disconnect(ws); return; }
      hub.detachSocket(ws);
    },
  },
});

if (media && phoneProxy) {
  let notifying = false;
  setInterval(async () => {
    phoneProxy.finishCompletedJob(id => {
      const job = media.get(id);
      return !job || job.finished !== null;
    });
    if (notifying) return;
    const id = media.pendingPhonePrompt();
    const phone = id && hub.find(undefined, "send_notification");
    if (!id || !phone) return;
    notifying = true;
    try {
      const result = await hub.sendNotification(phone, {
        title: "Proxy download waiting",
        subtitle: "Tap to start using this iPhone’s connection",
        body: "",
        thread: "media-proxy",
        mediaJobId: id,
      });
      media.phonePromptResult(id, result.ok);
    } catch (error) {
      media.phonePromptResult(id, false);
      console.error("[media] Couldn't notify the iPhone:", (error as Error).message);
    } finally {
      notifying = false;
    }
  }, 3000);
}

const tokenNote =
  config.authTokenSource === "env"
    ? "from AUTH_TOKEN"
    : config.authTokenSource === "generated"
      ? `generated and saved to ${config.dataDir}/auth-token`
      : `loaded from ${config.dataDir}/auth-token`;
console.log(`Agent Utilities listening on http://${server.hostname}:${server.port}`);
console.log(`  MCP endpoint:   http://<host>:${server.port}/mcp`);
console.log(`  Auth token:     ${config.authToken} (${tokenNote})`);
console.log(`  History:        ${config.dataDir}/history.sqlite (${config.historyRetentionDays > 0 ? `${config.historyRetentionDays} days` : "kept forever"})`);
console.log(
  `  Triggers:       ${
    triggers.configured
      ? `events go to ${new URL(config.events.webhookUrl!).origin} as ${config.events.eventName}`
      : "off (set EVENTS_WEBHOOK_URL and EVENTS_WEBHOOK_SECRET)"
  }`,
);
console.log(`  Push wake-ups:  ${apns ? `APNs enabled (topic ${apns.topic})` : "disabled (set APNS_KEY_ID, APNS_TEAM_ID and APNS_KEY or APNS_KEY_PATH)"}`);
