import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { EventsConfig } from "./outbox";

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  /** PEM contents of the .p8 key. */
  key: string;
  /** App bundle identifier, used as the apns-topic. */
  topic: string;
  /** Used when a device does not report its own APNs environment. */
  defaultEnvironment: "sandbox" | "production";
}

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  authToken: string;
  authTokenSource: "env" | "file" | "generated";
  apns: ApnsConfig | null;
  /** Default time an MCP tool waits for the phone to answer. */
  defaultTimeoutMs: number;
  /** Minimum time to wait after the owner is asked (via notification) to share their location. */
  userResponseMs: number;
  /** Days of location history to keep; 0 keeps everything. */
  historyRetentionDays: number;
  /** Optional preferred Mac name or id when multiple Macs are online and `device` is omitted or ambiguous. */
  defaultMac?: string;
  /** UDIDs of the owner's iPhone: apps sent to it (install_app) have to be signed for one of them. Empty: not checked. */
  iphoneUdids?: string[];
  /** Where fired place triggers go (the Executor app's webhook), and the event name agents subscribe to. */
  events: EventsConfig;
}

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function resolveAuthToken(dataDir: string): Pick<Config, "authToken" | "authTokenSource"> {
  const fromEnv = env("AUTH_TOKEN");
  if (fromEnv) return { authToken: fromEnv, authTokenSource: "env" };

  const tokenFile = join(dataDir, "auth-token");
  if (existsSync(tokenFile)) {
    const saved = readFileSync(tokenFile, "utf8").trim();
    if (saved) return { authToken: saved, authTokenSource: "file" };
  }

  const generated = randomBytes(24).toString("base64url");
  writeFileSync(tokenFile, generated + "\n", { mode: 0o600 });
  return { authToken: generated, authTokenSource: "generated" };
}

function resolveApns(): ApnsConfig | null {
  const keyId = env("APNS_KEY_ID");
  const teamId = env("APNS_TEAM_ID");
  const topic = env("APNS_TOPIC") ?? "bartoszbak.org.agent-utilities";
  let key = env("APNS_KEY")?.replace(/\\n/g, "\n");
  const keyPath = env("APNS_KEY_PATH");
  if (!key && keyPath && existsSync(keyPath) && statSync(keyPath).isFile()) key = readFileSync(keyPath, "utf8");

  if (!keyId || !teamId || !key) return null;

  const defaultEnvironment = env("APNS_ENV") === "production" ? "production" : "sandbox";
  return { keyId, teamId, key, topic, defaultEnvironment };
}

export function loadConfig(): Config {
  const dataDir = env("DATA_DIR") ?? join(process.cwd(), "data");
  mkdirSync(dataDir, { recursive: true });

  const timeoutSeconds = Number(env("REQUEST_TIMEOUT_SECONDS") ?? 30);

  return {
    port: Number(env("PORT") ?? 8787),
    host: env("HOST") ?? "0.0.0.0",
    dataDir,
    ...resolveAuthToken(dataDir),
    apns: resolveApns(),
    defaultTimeoutMs: Math.min(Math.max(timeoutSeconds, 5), 120) * 1000,
    userResponseMs: Math.min(Math.max(Number(env("USER_RESPONSE_SECONDS") ?? 30), 10), 110) * 1000,
    historyRetentionDays: Math.max(Math.round(Number(env("LOCATION_HISTORY_DAYS") ?? 365)) || 0, 0),
    defaultMac: env("DEFAULT_MAC"),
    iphoneUdids: (env("IPHONE_UDIDS") ?? "").split(/[\s,]+/).filter(Boolean),
    events: {
      webhookUrl: env("EVENTS_WEBHOOK_URL"),
      webhookSecret: env("EVENTS_WEBHOOK_SECRET"),
      eventName: env("EVENTS_NAME") ?? "agent-utilities.trigger.fired",
    },
  };
}
