import { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { formatInZone, isValidTimeZone } from "./geo";
import type { EventsConfig } from "./places";

/**
 * Interactive notification prompts and responses.
 *
 * When an agent sends a notification with `options`, the server stores the prompt here, delivers it to the
 * iPhone with category `agent_prompt`, and waits for the owner's choice (synchronously for up to `wait_seconds`,
 * and asynchronously via `get_notification_response` or the signed webhook event `notification.responded`).
 *
 * Security:
 * - Prompt IDs are 96-bit unguessable random tokens (`prm_...`).
 * - Responses are bound to the target device and validated against the server-stored option list; the server
 *   always returns its own stored option label, never client-supplied text.
 * - Prompts settle atomically once (first valid response wins; retries are idempotent) and reject expired taps.
 * - Logs record IDs, device names, counts and statuses only — never notification bodies or option text.
 */

export const MIN_PROMPT_OPTIONS = 2;
/** Apple's UNNotificationCategory expanded notification limit (up to 10 actions on iOS). */
export const MAX_PROMPT_OPTIONS = 10;
export const MAX_OPTION_LABEL = 60;
export const DEFAULT_PROMPT_EXPIRES_MINUTES = 24 * 60;
export const MIN_PROMPT_EXPIRES_MINUTES = 1;
export const MAX_PROMPT_EXPIRES_MINUTES = 7 * 24 * 60;
/** Kept safely below Executor's 30-second MCP tool timeout so slow replies return `pending` with `prompt_id` cleanly. */
export const DEFAULT_WAIT_SECONDS = 15;
export const MAX_WAIT_SECONDS = 20;
export const PROMPT_DELIVERY_GIVE_UP_MS = 6 * 3600_000;
const PROMPT_RETENTION_MS = 30 * 86_400_000;
const RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000];
const OPTION_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const MAX_NOTE = 1000;
const RESERVED_OPTION_IDS = new Set([
  "com.apple.UNNotificationDefaultActionIdentifier",
  "com.apple.UNNotificationDismissActionIdentifier",
]);

export interface PromptOption {
  id: string;
  label: string;
  destructive: boolean;
  requireUnlock: boolean;
}

export type PromptStatus = "pending" | "answered" | "dismissed" | "expired";

export interface NotificationPrompt {
  id: string;
  deviceId: string;
  title: string;
  subtitle?: string;
  body: string;
  url?: string;
  note?: string;
  options: PromptOption[];
  requireUnlock: boolean;
  createdAt: number;
  expiresAt: number;
  status: PromptStatus;
  selectedOptionId?: string;
  selectedLabel?: string;
  respondedAt?: number;
  lastDelivery?: { at: number; state: "delivered" | "retrying" | "failed"; error?: string };
}

export interface PromptHost {
  device(deviceId: string): { name: string; timeZone?: string } | undefined;
}

export interface RecordResponseResult {
  ok: boolean;
  result?: string;
  status?: PromptStatus;
  promptId?: string;
  optionId?: string;
  label?: string;
  error?: string;
}

type Row = Record<string, any>;

export function notificationEventName(events: EventsConfig): string {
  const custom = process.env.NOTIFICATION_EVENTS_NAME?.trim();
  if (custom) return custom;
  if (events.eventName.endsWith(".trigger.fired")) {
    return `${events.eventName.slice(0, -".trigger.fired".length)}.notification.responded`;
  }
  return "agent-utilities.notification.responded";
}

function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[prompts]", ...parts);
}

/** Cleans and validates agent-supplied notification options (2 to MAX_PROMPT_OPTIONS). */
export function parsePromptOptions(
  raw: unknown,
  defaultRequireUnlock = true,
): { options: PromptOption[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "options must be an array." };
  if (raw.length < MIN_PROMPT_OPTIONS) {
    return { error: `options must include at least ${MIN_PROMPT_OPTIONS} choices.` };
  }
  if (raw.length > MAX_PROMPT_OPTIONS) {
    return { error: `options can include at most ${MAX_PROMPT_OPTIONS} choices (iOS notification menu limit).` };
  }

  const parsed: { id?: string; label: string; destructive: boolean; requireUnlock: boolean }[] = [];
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const obj = typeof item === "string" ? { label: item } : item;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return { error: `options[${i}] must be an object with a label.` };
    }
    const rawLabel = typeof (obj as any).label === "string" ? (obj as any).label : "";
    const label = rawLabel.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!label) return { error: `options[${i}].label must be a non-empty string.` };
    if (label.length > MAX_OPTION_LABEL) {
      return { error: `options[${i}].label is too long (${label.length} characters; max ${MAX_OPTION_LABEL}).` };
    }
    const labelKey = label.toLowerCase();
    if (seenLabels.has(labelKey)) {
      return { error: `options[${i}].label duplicates another option ("${label}").` };
    }
    seenLabels.add(labelKey);

    let id: string | undefined;
    if ((obj as any).id !== undefined && (obj as any).id !== null && String((obj as any).id).trim() !== "") {
      id = String((obj as any).id).trim();
      if (!OPTION_ID_RE.test(id) || RESERVED_OPTION_IDS.has(id)) {
        return { error: `options[${i}].id must be 1–32 letters, numbers, '-' or '_'.` };
      }
      if (seenIds.has(id)) return { error: `Duplicate option id "${id}".` };
      seenIds.add(id);
    }

    const destructive = (obj as any).destructive === true;
    // Destructive actions always require Face ID / Touch ID / passcode on a locked device.
    const requireUnlock = destructive
      ? true
      : typeof (obj as any).require_unlock === "boolean"
        ? (obj as any).require_unlock
        : defaultRequireUnlock;

    parsed.push({ id, label, destructive, requireUnlock });
  }

  let nextAuto = 1;
  const options: PromptOption[] = parsed.map((entry) => {
    let id = entry.id;
    if (!id) {
      do {
        id = `opt_${nextAuto++}`;
      } while (seenIds.has(id));
      seenIds.add(id);
    }
    return { id, label: entry.label, destructive: entry.destructive, requireUnlock: entry.requireUnlock };
  });

  return { options };
}

export class NotificationPrompts {
  private db: Database;
  private host: PromptHost | null = null;
  private waiters = new Map<string, Set<(prompt: NotificationPrompt) => void>>();
  private running: Promise<void> | null = null;
  private kickAgain = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    path: string,
    readonly events: EventsConfig,
    private send: typeof fetch = fetch,
  ) {
    this.db = new Database(path);
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA synchronous = NORMAL");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS prompts (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        title TEXT NOT NULL,
        subtitle TEXT,
        body TEXT NOT NULL,
        url TEXT,
        note TEXT,
        options_json TEXT NOT NULL,
        require_unlock INTEGER NOT NULL DEFAULT 1,
        created INTEGER NOT NULL,
        expires INTEGER NOT NULL,
        status TEXT NOT NULL,
        selected_option_id TEXT,
        selected_label TEXT,
        responded_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS prompts_device_created ON prompts (device_id, created DESC);
      CREATE INDEX IF NOT EXISTS prompts_pending_expires ON prompts (status, expires);

      CREATE TABLE IF NOT EXISTS prompt_deliveries (
        id TEXT PRIMARY KEY,
        prompt_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL,
        delivered INTEGER,
        failed INTEGER,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS prompt_deliveries_due ON prompt_deliveries (next_attempt) WHERE delivered IS NULL AND failed IS NULL;
    `);
  }

  static open(dataDir: string, events: EventsConfig): NotificationPrompts {
    return new NotificationPrompts(join(dataDir, "prompts.sqlite"), events);
  }

  get webhookConfigured(): boolean {
    return Boolean(this.events.webhookUrl && this.events.webhookSecret);
  }

  get eventName(): string {
    return notificationEventName(this.events);
  }

  attach(host: PromptHost) {
    this.host = host;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.expireDue();
      void this.deliverDue();
    }, 15_000);
    this.timer.unref?.();
    void this.deliverDue();
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  close() {
    this.stop();
    this.db.close();
  }

  // MARK: Lifecycle

  create(
    deviceId: string,
    spec: {
      title: string;
      subtitle?: string;
      body: string;
      url?: string;
      note?: string;
      options: PromptOption[];
      requireUnlock: boolean;
      expiresInMinutes?: number;
    },
    now = Date.now(),
  ): NotificationPrompt {
    const minutes =
      spec.expiresInMinutes !== undefined && Number.isFinite(spec.expiresInMinutes)
        ? Math.min(Math.max(Math.round(spec.expiresInMinutes), MIN_PROMPT_EXPIRES_MINUTES), MAX_PROMPT_EXPIRES_MINUTES)
        : DEFAULT_PROMPT_EXPIRES_MINUTES;
    const id = `prm_${randomBytes(12).toString("base64url")}`;
    const expires = now + minutes * 60_000;
    const note = spec.note?.trim().slice(0, MAX_NOTE) || undefined;
    this.db
      .query(
        "INSERT INTO prompts (id, device_id, title, subtitle, body, url, note, options_json, require_unlock, created, expires, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
      )
      .run(
        id,
        deviceId,
        spec.title,
        spec.subtitle ?? null,
        spec.body,
        spec.url ?? null,
        note ?? null,
        JSON.stringify(spec.options),
        spec.requireUnlock ? 1 : 0,
        now,
        expires,
      );
    log(`${this.deviceName(deviceId)}: created ${id} (${spec.options.length} options, expires in ${minutes}m)`);
    return this.get(id, now)!;
  }

  remove(id: string) {
    this.db.query("DELETE FROM prompts WHERE id = ?").run(id);
  }

  get(id: string, now = Date.now()): NotificationPrompt | undefined {
    const row = this.db.query("SELECT * FROM prompts WHERE id = ?").get(id) as Row | null;
    if (!row) return undefined;
    if (row.status === "pending" && Number(row.expires) <= now) {
      this.db.query("UPDATE prompts SET status = 'expired' WHERE id = ? AND status = 'pending'").run(id);
      row.status = "expired";
    }
    return this.attachDelivery(toPrompt(row));
  }

  private attachDelivery(prompt: NotificationPrompt): NotificationPrompt {
    const row = this.db
      .query("SELECT created, delivered, failed, last_error FROM prompt_deliveries WHERE prompt_id = ? ORDER BY created DESC LIMIT 1")
      .get(prompt.id) as Row | null;
    if (row) {
      prompt.lastDelivery = {
        at: Number(row.delivered ?? row.failed ?? row.created),
        state: row.delivered ? "delivered" : row.failed ? "failed" : "retrying",
        ...(row.last_error && !row.delivered ? { error: String(row.last_error) } : {}),
      };
    }
    return prompt;
  }

  expireDue(now = Date.now()): NotificationPrompt[] {
    const rows = this.db
      .query("SELECT id FROM prompts WHERE status = 'pending' AND expires <= ?")
      .all(now) as Row[];
    if (!rows.length) return [];
    this.db.query("UPDATE prompts SET status = 'expired' WHERE status = 'pending' AND expires <= ?").run(now);
    const expired: NotificationPrompt[] = [];
    for (const row of rows) {
      const prompt = this.get(String(row.id), now);
      if (prompt) {
        expired.push(prompt);
        this.notifyWaiters(prompt);
      }
    }
    return expired;
  }

  // MARK: Device response

  recordResponse(deviceId: string, raw: any, now = Date.now()): RecordResponseResult {
    const promptId = typeof raw?.promptId === "string" ? raw.promptId.trim() : "";
    if (!promptId) return { ok: false, error: "promptId is required" };

    const prompt = this.get(promptId, now);
    // Do not distinguish unknown prompt vs wrong device to avoid cross-device probing.
    if (!prompt || prompt.deviceId !== deviceId) {
      return { ok: false, error: "Unknown prompt" };
    }

    if (prompt.status === "expired") {
      log(`${this.deviceName(deviceId)}: response for ${promptId} rejected (expired)`);
      return { ok: false, error: "Prompt expired", status: "expired", promptId };
    }

    if (prompt.status !== "pending") {
      log(`${this.deviceName(deviceId)}: duplicate response for ${promptId} (already ${prompt.status})`);
      return {
        ok: true,
        result: "duplicate",
        status: prompt.status,
        promptId,
        optionId: prompt.selectedOptionId,
        label: prompt.selectedLabel,
      };
    }

    const action = raw?.action === "dismiss" ? "dismiss" : raw?.action === "option" ? "option" : null;
    if (!action) return { ok: false, error: "action must be 'option' or 'dismiss'" };

    const rawRespondedAt = typeof raw?.respondedAt === "string" ? Date.parse(raw.respondedAt) : NaN;
    // Clamp client timestamp to [createdAt, now + 60s] so clock skew cannot forge absurd times.
    const respondedAt =
      Number.isFinite(rawRespondedAt) && rawRespondedAt >= prompt.createdAt - 60_000 && rawRespondedAt <= now + 60_000
        ? Math.max(prompt.createdAt, Math.min(rawRespondedAt, now))
        : now;

    if (action === "option") {
      const optionId = typeof raw?.optionId === "string" ? raw.optionId.trim() : "";
      const chosen = prompt.options.find((opt) => opt.id === optionId);
      if (!chosen) return { ok: false, error: "Unknown option" };
      const update = this.db
        .query(
          "UPDATE prompts SET status = 'answered', selected_option_id = ?, selected_label = ?, responded_at = ? WHERE id = ? AND status = 'pending'",
        )
        .run(chosen.id, chosen.label, respondedAt, promptId);
      if (update.changes === 0) {
        const current = this.get(promptId, now)!;
        return {
          ok: true,
          result: "duplicate",
          status: current.status,
          promptId,
          optionId: current.selectedOptionId,
          label: current.selectedLabel,
        };
      }
      const updated = this.get(promptId, now)!;
      log(`${this.deviceName(deviceId)}: prompt ${promptId} answered (${chosen.id})`);
      this.notifyWaiters(updated);
      if (this.webhookConfigured) {
        this.enqueue(updated, now);
        void this.deliverDue();
      }
      return { ok: true, status: "answered", promptId, optionId: chosen.id, label: chosen.label };
    }

    const update = this.db
      .query("UPDATE prompts SET status = 'dismissed', responded_at = ? WHERE id = ? AND status = 'pending'")
      .run(respondedAt, promptId);
    if (update.changes === 0) {
      const current = this.get(promptId, now)!;
      return { ok: true, result: "duplicate", status: current.status, promptId };
    }
    const updated = this.get(promptId, now)!;
    log(`${this.deviceName(deviceId)}: prompt ${promptId} dismissed`);
    this.notifyWaiters(updated);
    if (this.webhookConfigured) {
      this.enqueue(updated, now);
      void this.deliverDue();
    }
    return { ok: true, status: "dismissed", promptId };
  }

  // MARK: Waiting

  async waitForResponse(promptId: string, waitMs: number): Promise<NotificationPrompt | undefined> {
    const current = this.get(promptId);
    if (!current || current.status !== "pending" || waitMs <= 0) return current;

    const boundedMs = Math.max(0, Math.min(waitMs, current.expiresAt - Date.now()));
    if (boundedMs <= 0) return this.get(promptId);

    return new Promise<NotificationPrompt | undefined>((resolve) => {
      let done = false;
      const finish = (prompt: NotificationPrompt | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const set = this.waiters.get(promptId);
        if (set) {
          set.delete(onUpdate);
          if (set.size === 0) this.waiters.delete(promptId);
        }
        resolve(prompt);
      };
      const onUpdate = (prompt: NotificationPrompt) => finish(prompt);
      let set = this.waiters.get(promptId);
      if (!set) {
        set = new Set();
        this.waiters.set(promptId, set);
      }
      set.add(onUpdate);
      const timer = setTimeout(() => finish(this.get(promptId)), boundedMs);
      // Re-check in case it settled right before registering the listener.
      const latest = this.get(promptId);
      if (!latest || latest.status !== "pending") finish(latest);
    });
  }

  private notifyWaiters(prompt: NotificationPrompt) {
    const set = this.waiters.get(prompt.id);
    if (!set) return;
    for (const notify of [...set]) notify(prompt);
  }

  // MARK: Webhook delivery

  private enqueue(prompt: NotificationPrompt, now: number): string {
    const device = this.host?.device(prompt.deviceId);
    const timeZone = isValidTimeZone(device?.timeZone) ? device!.timeZone! : "UTC";
    const id = `evt_${randomBytes(9).toString("base64url")}`;
    const respondedAtMs = prompt.respondedAt ?? now;
    const respondedAt = formatInZone(respondedAtMs, timeZone);
    const summary =
      prompt.status === "answered"
        ? `The user chose "${prompt.selectedLabel}" on "${prompt.title}".${prompt.note ? ` Note: ${prompt.note}` : ""}`
        : `The user dismissed the notification "${prompt.title}" without choosing an option.${prompt.note ? ` Note: ${prompt.note}` : ""}`;
    const data = strip({
      prompt_id: prompt.id,
      status: prompt.status,
      option_id: prompt.selectedOptionId,
      option_label: prompt.selectedLabel,
      title: prompt.title,
      note: prompt.note,
      responded_at: respondedAt,
      time_zone: timeZone,
      device: device?.name,
      summary,
    });
    const payload = {
      id,
      event: "notification.responded",
      prompt: prompt.id,
      option: prompt.selectedOptionId ?? "",
      status: prompt.status,
      occurred_at_ms: respondedAtMs,
      data,
    };
    this.db
      .query("INSERT INTO prompt_deliveries (id, prompt_id, device_id, payload, created, next_attempt) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, prompt.id, prompt.deviceId, JSON.stringify(payload), now, now);
    return id;
  }

  deliverDue(now?: number): Promise<void> {
    if (this.running) {
      this.kickAgain = true;
      return this.running;
    }
    const run = async () => {
      do {
        this.kickAgain = false;
        const due = this.db
          .query("SELECT * FROM prompt_deliveries WHERE delivered IS NULL AND failed IS NULL AND next_attempt <= ? ORDER BY created LIMIT 20")
          .all(now ?? Date.now()) as Row[];
        for (const row of due) await this.attempt(row, now ?? Date.now());
      } while (this.kickAgain);
    };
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
    if (!this.webhookConfigured) {
      this.db
        .query("UPDATE prompt_deliveries SET failed = ?, attempts = ?, last_error = ? WHERE id = ?")
        .run(now, attempts, "no webhook configured", row.id);
      return { ok: false, error: "No webhook configured." };
    }
    const body = JSON.stringify({ ...JSON.parse(row.payload), sent_at: new Date(now).toISOString(), attempt: attempts });
    const signature = `sha256=${createHmac("sha256", this.events.webhookSecret!).update(body).digest("hex")}`;
    let status = 0;
    let error: string | undefined;
    const started = performance.now();
    try {
      const response = await this.send(this.events.webhookUrl!, {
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
        this.db
          .query("UPDATE prompt_deliveries SET delivered = ?, attempts = ?, last_error = NULL WHERE id = ?")
          .run(Date.now(), attempts, row.id);
        log(`event ${row.id} (prompt ${row.prompt_id}) delivered: HTTP ${status} in ${Math.round(performance.now() - started)} ms, attempt ${attempts}`);
        return { ok: true, status };
      }
      const text = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
      error = `HTTP ${status}${text ? `: ${text}` : ""}`;
    } catch (caught) {
      error = (caught as Error)?.name === "TimeoutError" ? "timed out after 15 s" : String((caught as Error)?.message ?? caught);
    }

    const permanent = status >= 400 && status < 500 && ![408, 425, 429].includes(status);
    if (permanent || now - Number(row.created) >= PROMPT_DELIVERY_GIVE_UP_MS) {
      this.db
        .query("UPDATE prompt_deliveries SET failed = ?, attempts = ?, last_error = ? WHERE id = ?")
        .run(now, attempts, error ?? null, row.id);
      log(`event ${row.id} (prompt ${row.prompt_id}) failed for good after ${attempts} attempt(s): ${error}`);
      return { ok: false, status: status || undefined, error };
    }
    const delay = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)]!;
    this.db
      .query("UPDATE prompt_deliveries SET attempts = ?, last_error = ?, next_attempt = ? WHERE id = ?")
      .run(attempts, error ?? null, now + delay, row.id);
    log(`event ${row.id} (prompt ${row.prompt_id}) attempt ${attempts} failed (${error}); retrying in ${Math.round(delay / 1000)} s`);
    return { ok: false, status: status || undefined, error };
  }

  // MARK: Upkeep

  prune(now = Date.now()) {
    this.expireDue(now);
    const cutoff = now - PROMPT_RETENTION_MS;
    this.db.query("DELETE FROM prompts WHERE created < ?").run(cutoff);
    this.db.query("DELETE FROM prompt_deliveries WHERE created < ?").run(cutoff);
  }

  private deviceName(deviceId: string): string {
    return this.host?.device(deviceId)?.name ?? deviceId.slice(0, 8);
  }
}

function toPrompt(row: Row): NotificationPrompt {
  let options: PromptOption[] = [];
  try {
    options = JSON.parse(String(row.options_json ?? "[]"));
  } catch {
    options = [];
  }
  return {
    id: String(row.id),
    deviceId: String(row.device_id),
    title: String(row.title),
    subtitle: row.subtitle ?? undefined,
    body: String(row.body),
    url: row.url ?? undefined,
    note: row.note ?? undefined,
    options,
    requireUnlock: row.require_unlock !== 0,
    createdAt: Number(row.created),
    expiresAt: Number(row.expires),
    status: row.status as PromptStatus,
    selectedOptionId: row.selected_option_id ?? undefined,
    selectedLabel: row.selected_label ?? undefined,
    respondedAt: row.responded_at === null || row.responded_at === undefined ? undefined : Number(row.responded_at),
  };
}

function strip<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as T;
}
