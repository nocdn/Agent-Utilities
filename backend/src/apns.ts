import http2 from "node:http2";
import type { ApnsConfig } from "./config";

export type ApnsEnvironment = "sandbox" | "production";

export interface PushOptions {
  pushType: "alert" | "background";
  priority: 5 | 10;
  /** Seconds the push stays deliverable. 0: try once, never store it (a stored push can displace another one). */
  ttlSeconds?: number;
  collapseId?: string;
}

export interface PushResult {
  ok: boolean;
  status: number;
  reason?: string;
}

const HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

function base64url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString("base64url");
}

function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");
  return der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength);
}

/** Minimal APNs provider using token-based (.p8) authentication over HTTP/2. */
export class Apns {
  private signingKey: Promise<CryptoKey>;
  private cachedToken: { value: string; issuedAt: number } | null = null;
  private sessions = new Map<ApnsEnvironment, http2.ClientHttp2Session>();

  constructor(private config: ApnsConfig) {
    this.signingKey = crypto.subtle.importKey(
      "pkcs8",
      pemToDer(config.key),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  }

  get topic(): string {
    return this.config.topic;
  }

  get defaultEnvironment(): ApnsEnvironment {
    return this.config.defaultEnvironment;
  }

  /** APNs accepts a provider token for up to an hour; refresh every 50 minutes. */
  private async providerToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.cachedToken && now - this.cachedToken.issuedAt < 50 * 60) return this.cachedToken.value;

    const header = base64url(JSON.stringify({ alg: "ES256", kid: this.config.keyId }));
    const claims = base64url(JSON.stringify({ iss: this.config.teamId, iat: now }));
    const signingInput = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      await this.signingKey,
      new TextEncoder().encode(signingInput),
    );
    const value = `${signingInput}.${base64url(signature)}`;
    this.cachedToken = { value, issuedAt: now };
    return value;
  }

  private session(environment: ApnsEnvironment): http2.ClientHttp2Session {
    const existing = this.sessions.get(environment);
    if (existing && !existing.closed && !existing.destroyed) return existing;

    const session = http2.connect(HOSTS[environment]);
    const forget = () => {
      if (this.sessions.get(environment) === session) this.sessions.delete(environment);
    };
    session.on("error", forget);
    session.on("close", forget);
    session.on("goaway", forget);
    this.sessions.set(environment, session);
    return session;
  }

  async send(
    deviceToken: string,
    environment: ApnsEnvironment,
    payload: Record<string, unknown>,
    options: PushOptions,
  ): Promise<PushResult> {
    const token = await this.providerToken();
    const body = JSON.stringify(payload);
    const headers: http2.OutgoingHttpHeaders = {
      ":method": "POST",
      ":path": `/3/device/${deviceToken}`,
      authorization: `bearer ${token}`,
      "apns-topic": this.config.topic,
      "apns-push-type": options.pushType,
      "apns-priority": String(options.priority),
      "apns-expiration": options.ttlSeconds === 0 ? "0" : String(Math.floor(Date.now() / 1000) + (options.ttlSeconds ?? 300)),
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    };
    if (options.collapseId) headers["apns-collapse-id"] = options.collapseId;

    return new Promise<PushResult>((resolve) => {
      let settled = false;
      const finish = (result: PushResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ ok: false, status: 0, reason: "Timeout" }), 10_000);

      let session: http2.ClientHttp2Session;
      try {
        session = this.session(environment);
      } catch (error) {
        finish({ ok: false, status: 0, reason: String(error) });
        return;
      }

      const request = session.request(headers);
      let status = 0;
      let responseBody = "";
      request.setEncoding("utf8");
      request.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"] ?? 0);
      });
      request.on("data", (chunk: string) => {
        responseBody += chunk;
      });
      request.on("end", () => {
        let reason: string | undefined;
        try {
          reason = responseBody ? (JSON.parse(responseBody).reason as string) : undefined;
        } catch {
          reason = responseBody || undefined;
        }
        finish({ ok: status === 200, status, reason });
      });
      request.on("error", (error) => finish({ ok: false, status, reason: String(error) }));
      request.end(body);
    });
  }
}
