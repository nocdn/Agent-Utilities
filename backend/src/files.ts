/**
 * Short-lived download links for files a device hands over: a browser recording, a saved screenshot, a PDF, a
 * download. The device uploads with the server token; the link itself is the secret (128 random bits) and expires
 * after a day. Space is bounded: the oldest files go first.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface FileRecord {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
  expiresAt: number;
}

const ID = /^[A-Za-z0-9_-]{22}$/;
/** Shown in the browser; anything else downloads, so a page can't run on this server's origin. */
const INLINE = /^(image\/(png|jpeg|webp|gif)|video\/(mp4|webm)|application\/pdf|text\/plain)$/;

export class FileShelf {
  private readonly dir: string;

  constructor(
    dataDir: string,
    private readonly ttlMs = 24 * 3600_000,
    private readonly maxTotalBytes = 4 * 1024 ** 3,
  ) {
    this.dir = join(dataDir, "files");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.sweep();
  }

  /** Saves an upload and returns the path of its link (relative to the server's address). */
  async put(body: ReadableStream<Uint8Array> | null, rawName: string, rawType: string | null, limit: number) {
    if (!body) throw new Error("The upload is empty.");
    const name = cleanName(rawName);
    const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(rawType ?? "") ? rawType! : "application/octet-stream";
    const id = randomBytes(16).toString("base64url");
    const path = join(this.dir, id);
    // Streamed to disk, stopping as soon as it passes the limit.
    const writer = Bun.file(path).writer();
    let size = 0;
    try {
      for await (const chunk of body) {
        size += chunk.byteLength;
        if (size > limit) throw new Error(`The file is larger than ${limit} bytes.`);
        writer.write(chunk);
      }
      await writer.end();
      if (size === 0) throw new Error("The upload is empty.");
    } catch (error) {
      await Promise.resolve(writer.end()).catch(() => {});
      rmSync(path, { force: true });
      throw error;
    }
    const now = Date.now();
    const record: FileRecord = { id, name, mimeType, size, createdAt: now, expiresAt: now + this.ttlMs };
    writeFileSync(path + ".json", JSON.stringify(record), { mode: 0o600 });
    this.sweep();
    return { path: `/files/${id}/${encodeURIComponent(name)}`, name, size, mimeType, expiresAt: new Date(record.expiresAt).toISOString() };
  }

  /** The file behind a link, or null once it expired or never existed. */
  serve(id: string): Response | null {
    if (!ID.test(id)) return null;
    const record = this.record(id);
    if (!record || record.expiresAt < Date.now()) return null;
    const inline = INLINE.test(record.mimeType);
    return new Response(Bun.file(join(this.dir, id)), {
      headers: {
        "Content-Type": record.mimeType,
        "Content-Length": String(record.size),
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(record.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
        "Cache-Control": "private, max-age=3600",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  /** Drops expired files and, past the space budget, the oldest ones. */
  sweep() {
    const now = Date.now();
    const kept: FileRecord[] = [];
    for (const entry of readdirSync(this.dir)) {
      if (entry.endsWith(".json")) continue;
      const record = this.record(entry);
      if (!record || record.expiresAt < now) this.remove(entry);
      else kept.push(record);
    }
    let total = kept.reduce((sum, r) => sum + r.size, 0);
    for (const record of kept.sort((a, b) => a.createdAt - b.createdAt)) {
      if (total <= this.maxTotalBytes) break;
      this.remove(record.id);
      total -= record.size;
    }
  }

  private record(id: string): FileRecord | null {
    try {
      const record = JSON.parse(readFileSync(join(this.dir, id + ".json"), "utf8")) as FileRecord;
      return statSync(join(this.dir, id)).isFile() ? record : null;
    } catch {
      return null;
    }
  }

  private remove(id: string) {
    rmSync(join(this.dir, id), { force: true });
    rmSync(join(this.dir, id + ".json"), { force: true });
  }
}

/** A plain file name: no folders, no control characters, at most 120 characters. */
export function cleanName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f"]/g, "").replace(/^\.+/, "").trim().slice(-120);
  return clean || "file";
}
