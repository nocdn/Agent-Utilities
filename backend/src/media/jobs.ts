import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanName } from "../files";
import { validateMediaArgs, type MediaOptions } from "./options";

export const MAX_MEDIA_BYTES = 2 * 1024 ** 3;
export const RETENTION_MS = 24 * 3600_000;
const MAX_STORED_BYTES = 8 * 1024 ** 3;
const MAX_QUEUED_MS = 2 * 3600_000;
const ID = /^[a-zA-Z0-9_-]{22}$/;

type State = "queued" | "downloading" | "processing" | "done" | "failed";
export interface Asset { name: string; mime: string; size: number }
export interface MediaJob {
  id: string;
  url: string;
  options: string;
  state: State;
  created: number;
  finished: number | null;
  progress: number | null;
  asset: string | null;
  error: string | null;
  route: string | null;
}

export class MediaJobs {
  private db: Database;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new Database(join(dir, "jobs.sqlite"));
    this.db.run("PRAGMA busy_timeout=5000");
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS media_jobs(
        id TEXT PRIMARY KEY, url TEXT NOT NULL, options TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued', created INTEGER NOT NULL,
        finished INTEGER, progress REAL, asset TEXT, error TEXT, route TEXT
      );
      CREATE INDEX IF NOT EXISTS media_queue ON media_jobs(state,created);
      CREATE TABLE IF NOT EXISTS media_fallback(
        id TEXT PRIMARY KEY, checked INTEGER NOT NULL, prompted INTEGER, retry INTEGER
      );
    `);
  }

  submit(input: unknown): MediaJob {
    const { url, options } = validateMediaArgs(input);
    const serialized = JSON.stringify(options);
    return this.db.transaction(() => {
      const existing = this.db.query<MediaJob, [string, string, number]>(`
        SELECT * FROM media_jobs WHERE url=? AND options=? AND
        (finished IS NULL OR (state='done' AND finished>?)) ORDER BY created DESC LIMIT 1
      `).get(url, serialized, Date.now() - RETENTION_MS);
      if (existing) return existing;
      const used = this.db.query<{ count: number }, []>("SELECT count(*) AS count FROM media_jobs WHERE finished IS NULL").get()!;
      if (used.count >= 12) throw new Error("The media queue is full. Check the jobs already queued and try again later.");
      return this.db.query<MediaJob, [string, string, string, number]>(
        "INSERT INTO media_jobs(id,url,options,created) VALUES(?,?,?,?) RETURNING *",
      ).get(randomBytes(16).toString("base64url"), url, serialized, Date.now())!;
    }).immediate();
  }

  get(id: string): MediaJob | null {
    if (!ID.test(id)) return null;
    const job = this.db.query<MediaJob, [string]>("SELECT * FROM media_jobs WHERE id=?").get(id);
    return job && (job.finished === null || Date.now() - job.finished < RETENTION_MS) ? job : null;
  }

  next(): MediaJob | null {
    return this.db.query<MediaJob, []>("SELECT * FROM media_jobs WHERE state='queued' ORDER BY created LIMIT 1").get();
  }

  waitingForPhone(id: string) {
    this.db.run(`
      INSERT INTO media_fallback(id,checked) VALUES(?,?)
      ON CONFLICT(id) DO UPDATE SET checked=excluded.checked
    `, [id, Date.now()]);
  }

  pendingPhonePrompt(): string | undefined {
    const now = Date.now();
    return this.db.query<{ id: string }, [number, number, number]>(`
      SELECT f.id FROM media_fallback f JOIN media_jobs j ON f.id=j.id
      WHERE j.state='queued' AND f.checked>? AND coalesce(f.retry,0)<=? AND f.prompted IS NULL
        AND NOT EXISTS (SELECT 1 FROM media_fallback WHERE prompted>?)
      ORDER BY j.created LIMIT 1
    `).get(now - 12_000, now, now - 45_000)?.id;
  }

  phonePromptResult(id: string, delivered: boolean) {
    this.db.run(delivered ? "UPDATE media_fallback SET prompted=? WHERE id=?" : "UPDATE media_fallback SET retry=? WHERE id=?",
      [Date.now() + (delivered ? 0 : 60_000), id]);
  }

  requeueForPhone(id: string) {
    this.db.run("UPDATE media_jobs SET state='queued', progress=NULL, route=NULL WHERE id=? AND finished IS NULL", [id]);
    this.waitingForPhone(id);
    this.db.run("UPDATE media_fallback SET prompted=NULL,retry=? WHERE id=?", [Date.now() + 45_000, id]);
  }

  begin(id: string, route: string) {
    this.db.run("UPDATE media_jobs SET state='downloading', route=?, progress=NULL WHERE id=? AND finished IS NULL", [route, id]);
  }

  requeueInterrupted() {
    this.db.run("UPDATE media_jobs SET state='queued', progress=NULL, route=NULL WHERE finished IS NULL");
  }

  progress(id: string, percent: number | null, state: "downloading" | "processing") {
    this.db.run("UPDATE media_jobs SET state=?, progress=? WHERE id=?", [state, percent, id]);
  }

  complete(id: string, asset: Asset) {
    this.db.run("UPDATE media_jobs SET state='done', finished=?, progress=100, asset=? WHERE id=?", [Date.now(), JSON.stringify(asset), id]);
  }

  fail(id: string, message: string) {
    this.db.run("UPDATE media_jobs SET state='failed', finished=?, progress=NULL, error=? WHERE id=?", [Date.now(), message, id]);
  }

  sweep() {
    const now = Date.now();
    this.db.run(
      "UPDATE media_jobs SET state='failed', finished=?, error=? WHERE state='queued' AND created<?",
      [now, "No residential proxy picked up the job within two hours. Try again with the Air online or the iPhone proxy open.", now - MAX_QUEUED_MS],
    );
    this.db.run("DELETE FROM media_fallback WHERE id NOT IN (SELECT id FROM media_jobs WHERE finished IS NULL) AND coalesce(prompted,checked)<?",
      [now - 60_000]);
    this.db.run("DELETE FROM media_jobs WHERE state='failed' AND finished<=?", [now - RETENTION_MS]);
    const files = this.db.query<MediaJob, []>("SELECT * FROM media_jobs WHERE state='done' ORDER BY finished DESC").all();
    let kept = 0;
    for (const job of files) {
      const size = this.asset(job)?.size ?? 0;
      if (now - job.finished! < RETENTION_MS && size && kept + size <= MAX_STORED_BYTES) {
        kept += size;
      } else {
        this.db.run("DELETE FROM media_jobs WHERE id=?", [job.id]);
        rmSync(this.workDir(job.id), { recursive: true, force: true });
      }
    }
  }

  workDir(id: string) {
    return join(this.dir, id);
  }

  file(id: string) {
    return join(this.workDir(id), "media");
  }

  asset(job: MediaJob): Asset | null {
    if (!job.asset) return null;
    try {
      const asset = JSON.parse(job.asset) as Asset;
      return statSync(this.file(job.id)).size === asset.size ? asset : null;
    } catch { return null; }
  }

  describe(job: MediaJob, origin: string) {
    const asset = this.asset(job);
    const options = JSON.parse(job.options) as MediaOptions;
    return {
      job_id: job.id, status: job.state, stage_progress_percent: job.progress, proxy: job.route,
      mode: options.mode, container: options.container,
      ...(job.state === "queued" && {
        message: (this.db.query<{ checked: number }, [string]>("SELECT checked FROM media_fallback WHERE id=?").get(job.id)?.checked ?? 0) > Date.now() - 12_000
          ? "The Air is unavailable. Agent Utilities can prompt the owner to open the iPhone and resume this download."
          : "Waiting for the worker and an available residential proxy.",
      }),
      ...(job.error && { code: "download_failed", message: job.error }),
      ...(asset && {
        filename: asset.name, bytes: asset.size, mime_type: asset.mime,
        download_url: origin + "/media/" + job.id + "/" + encodeURIComponent(asset.name),
        expires_at: new Date(job.finished! + RETENTION_MS).toISOString(),
      }),
    };
  }

  serve(id: string, request: Request): Response | null {
    const job = this.get(id);
    const asset = job?.state === "done" ? this.asset(job) : null;
    if (!asset) return null;
    const file = Bun.file(this.file(id));
    const headers: Record<string, string> = {
      "Content-Type": asset.mime,
      "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(cleanName(asset.name)).replace(/[()*']/g, c => "%" + c.charCodeAt(0).toString(16)),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Accept-Ranges": "bytes",
    };
    const range = request.headers.get("range");
    if (!range) {
      headers["Content-Length"] = String(asset.size);
      return new Response(request.method === "HEAD" ? null : file, { headers });
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = match?.[1] ? Number(match[1]) : Math.max(0, asset.size - Number(match?.[2]));
    const end = match?.[1] && match[2] ? Math.min(Number(match[2]), asset.size - 1) : asset.size - 1;
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start > end || start >= asset.size) {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + asset.size } });
    }
    headers["Content-Range"] = "bytes " + start + "-" + end + "/" + asset.size;
    headers["Content-Length"] = String(end - start + 1);
    return new Response(request.method === "HEAD" ? null : file.slice(start, end + 1), { status: 206, headers });
  }
}
