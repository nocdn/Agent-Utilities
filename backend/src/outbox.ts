import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";

/**
 * Sends trigger events (place and battery triggers) to the configured webhook: signed, retried for hours with the same
 * event id, and handed to the owner as a notification if the agent can't be reached.
 *
 * Logs name events and triggers by id only: places and notes are the owner's.
 */

export interface EventsConfig {
  /** Where fired triggers are POSTed (the Executor app's webhook). Unset: triggers can't be made. */
  webhookUrl?: string;
  /** Key for the HMAC-SHA256 `x-agent-utilities-signature: sha256=<hex>` header over the raw body. */
  webhookSecret?: string;
  /** The event agents subscribe to, e.g. agent-utilities.trigger.fired. */
  eventName: string;
}

/** The latest delivery of a trigger. */
export interface EventDelivery {
  at: number;
  state: "delivered" | "retrying" | "failed";
  test: boolean;
  error?: string;
}

/** What the webhook receives, plus `sent_at` and `attempt`. */
export interface EventPayload {
  id: string;
  trigger: string;
  /** The place of a place trigger; battery triggers have none. */
  place?: string;
  kind: "arrive" | "leave" | "battery";
  occurred_at_ms: number;
  data: Record<string, unknown>;
}

/** A fired trigger is retried this long, then the owner gets a notification instead. */
export const DELIVERY_GIVE_UP_MS = 6 * 3600_000;
const RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000];

type Row = Record<string, any>;

function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[events]", ...parts);
}

export function newEventId(): string {
  return `evt_${randomBytes(9).toString("base64url")}`;
}

export class EventOutbox {
  /** Shows the owner a notification; used when an event can't reach the agent. */
  notify?: (deviceId: string, title: string, body: string, thread: string) => Promise<boolean>;
  private running: Promise<void> | null = null;
  private kickAgain = false;

  constructor(
    private readonly db: Database,
    readonly config: EventsConfig,
    private readonly send: typeof fetch = fetch,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        test INTEGER NOT NULL,
        created INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL,
        delivered INTEGER,
        failed INTEGER,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (delivered, failed, next_attempt);
    `);
  }

  /** Whether events have somewhere to go. */
  get configured(): boolean {
    return Boolean(this.config.webhookUrl && this.config.webhookSecret);
  }

  add(triggerId: string, deviceId: string, payload: EventPayload, test: boolean, now: number) {
    this.db
      .query("INSERT INTO deliveries (id, trigger_id, device_id, payload, test, created, next_attempt) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(payload.id, triggerId, deviceId, JSON.stringify(payload), test ? 1 : 0, now, now);
  }

  /** How the latest event of a trigger got on. */
  last(triggerId: string): EventDelivery | undefined {
    const row = this.db
      .query("SELECT created, delivered, failed, last_error, test FROM deliveries WHERE trigger_id = ? ORDER BY created DESC LIMIT 1")
      .get(triggerId) as Row | null;
    if (!row) return undefined;
    return {
      at: Number(row.delivered ?? row.failed ?? row.created),
      state: row.delivered ? "delivered" : row.failed ? "failed" : "retrying",
      test: row.test === 1,
      ...(row.last_error && !row.delivered ? { error: String(row.last_error) } : {}),
    };
  }

  /** One attempt at an event right now; the result says how it went. */
  async sendNow(eventId: string, now = Date.now()): Promise<{ ok: boolean; status?: number; error?: string }> {
    return this.attempt(this.db.query("SELECT * FROM deliveries WHERE id = ?").get(eventId) as Row, now);
  }

  /**
   * Sends whatever is due. Safe to call often: one run at a time; a call during a run makes it go round again,
   * and resolves when that run is done. Test events aren't included: sendNow gives them their only attempt.
   */
  deliverDue(now?: number): Promise<void> {
    if (this.running) {
      this.kickAgain = true;
      return this.running;
    }
    const run = async () => {
      do {
        this.kickAgain = false;
        const due = this.db
          .query("SELECT * FROM deliveries WHERE delivered IS NULL AND failed IS NULL AND test = 0 AND next_attempt <= ? ORDER BY created LIMIT 20")
          .all(now ?? Date.now()) as Row[];
        for (const row of due) await this.attempt(row, now ?? Date.now());
      } while (this.kickAgain);
    };
    // Cleared in a later microtask, so a run that finishes synchronously can't leave a stale promise behind.
    const running: Promise<void> = run()
      .catch((error) => log(`delivery run failed: ${String(error)}`))
      .finally(() => {
        if (this.running === running) this.running = null;
      });
    this.running = running;
    return running;
  }

  private async attempt(row: Row, now: number): Promise<{ ok: boolean; status?: number; error?: string }> {
    const attempts = Number(row.attempts) + 1;
    const test = row.test === 1;
    if (!this.configured) {
      this.db.query("UPDATE deliveries SET failed = ?, attempts = ?, last_error = ? WHERE id = ?").run(now, attempts, "no webhook configured", row.id);
      log(`event ${row.id} (trigger ${row.trigger_id}) not sent: no webhook configured`);
      if (!test) await this.fallback(row);
      return { ok: false, error: "No webhook is configured on the server (EVENTS_WEBHOOK_URL and EVENTS_WEBHOOK_SECRET)." };
    }
    const body = JSON.stringify({ ...JSON.parse(row.payload), sent_at: new Date(now).toISOString(), attempt: attempts });
    const signature = `sha256=${createHmac("sha256", this.config.webhookSecret!).update(body).digest("hex")}`;
    let status = 0;
    let error: string | undefined;
    const started = performance.now();
    try {
      const response = await this.send(this.config.webhookUrl!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "agent-utilities",
          "x-agent-utilities-event": String(row.id),
          "x-agent-utilities-signature": signature,
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      status = response.status;
      if (response.ok) {
        this.db.query("UPDATE deliveries SET delivered = ?, attempts = ?, last_error = NULL WHERE id = ?").run(Date.now(), attempts, row.id);
        log(`event ${row.id} (trigger ${row.trigger_id}${test ? ", test" : ""}) delivered: HTTP ${status} in ${Math.round(performance.now() - started)} ms, attempt ${attempts}`);
        return { ok: true, status };
      }
      const text = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
      error = `HTTP ${status}${text ? `: ${text}` : ""}`;
    } catch (caught) {
      error = (caught as Error)?.name === "TimeoutError" ? "timed out after 15 s" : String((caught as Error)?.message ?? caught);
    }

    // A 4xx other than a rate limit won't get better by retrying (a wrong secret, a removed webhook).
    const permanent = status >= 400 && status < 500 && ![408, 425, 429].includes(status);
    if (test || permanent || now - Number(row.created) >= DELIVERY_GIVE_UP_MS) {
      this.db.query("UPDATE deliveries SET failed = ?, attempts = ?, last_error = ? WHERE id = ?").run(now, attempts, error ?? null, row.id);
      log(`event ${row.id} (trigger ${row.trigger_id}${test ? ", test" : ""}) failed for good after ${attempts} attempt(s): ${error}`);
      if (!test) await this.fallback(row);
      return { ok: false, status: status || undefined, error };
    }
    const delay = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)]!;
    this.db.query("UPDATE deliveries SET attempts = ?, last_error = ?, next_attempt = ? WHERE id = ?").run(attempts, error ?? null, now + delay, row.id);
    log(`event ${row.id} (trigger ${row.trigger_id}) attempt ${attempts} failed (${error}); retrying in ${Math.round(delay / 1000)} s`);
    return { ok: false, status: status || undefined, error };
  }

  /** The agent couldn't be reached: tell the owner directly, so the reminder isn't lost. */
  private async fallback(row: Row) {
    if (!this.notify) return;
    try {
      const payload = JSON.parse(row.payload) as EventPayload;
      const battery = payload.kind === "battery";
      const title = battery ? `Battery at ${payload.data.battery_percent}%` : payload.kind === "arrive" ? `Arrived at ${payload.place}` : `Left ${payload.place}`;
      const note = payload.data.note ? String(payload.data.note) : `A ${battery ? "battery" : "place"} trigger fired.`;
      const body = `${note}\n(Your assistant couldn't be reached, so this came straight from Agent Utilities.)`;
      const sent = await this.notify(row.device_id, title, body, battery ? "battery-triggers" : "place-triggers");
      log(`event ${row.id}: owner notified directly ${sent ? "" : "(failed)"}`.trim());
    } catch (error) {
      log(`event ${row.id}: couldn't notify the owner: ${String(error)}`);
    }
  }

  prune(now = Date.now()) {
    this.db.query("DELETE FROM deliveries WHERE created < ?").run(now - 30 * 86_400_000);
  }
}
