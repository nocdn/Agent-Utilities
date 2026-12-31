/**
 * Apps agents build for the owner's iPhone, installed over the air (itms-services) when the phone isn't with the Mac.
 *
 * An agent asks for an upload (`install_app`), sends the build with the script behind it, and the phone gets a
 * notification that opens iOS's install prompt. The server keeps the newest few builds of each app, so one can be
 * installed later or put back. A build's id is 128 random bits and is the only credential for its files: iOS's installer
 * can't send a token.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IpaError, readIpa } from "./ipa";

export interface AppBuild {
  id: string;
  deviceId: string;
  createdAt: number;
  /** What changed, in a line or two. */
  notes?: string;
  /** Set once a build arrived and passed the checks. */
  uploadedAt?: number;
  bundleId?: string;
  name?: string;
  version?: string;
  build?: string;
  size?: number;
  expiresAt?: number;
  hasIcon?: boolean;
  /** Whether Apple took the notification, and why not. */
  notified?: boolean;
  notifyError?: string;
  /** The phone fetched the manifest: iOS is showing its install prompt. */
  openedAt?: number;
  /** The phone began downloading the app: the owner tapped Install. */
  startedAt?: number;
  /** The last download stopped before the end. */
  interruptedAt?: number;
}

export type BuildState = "awaiting_upload" | "waiting_for_user" | "opened" | "installing" | "interrupted";

const ID = /^[A-Za-z0-9_-]{22}$/;
/** How long the send command works. */
export const UPLOAD_WINDOW_MS = 4 * 3600_000;
export const MAX_NOTES = 500;

function log(...parts: unknown[]) {
  console.log(new Date().toISOString(), "[builds]", ...parts);
}

export class BuildError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export class AppBuilds {
  private readonly dir: string;
  private readonly builds = new Map<string, AppBuild>();
  private readonly uploading = new Set<string>();

  constructor(
    dataDir: string,
    /** The iPhone's UDIDs: a build signed for none of them is refused. Empty: not checked. */
    readonly udids: string[] = [],
    private readonly keepPerApp = 5,
    private readonly maxTotalBytes = 10 * 1024 ** 3,
  ) {
    this.dir = join(dataDir, "builds");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const id of readdirSync(this.dir)) {
      try {
        const build = JSON.parse(readFileSync(join(this.dir, id, "build.json"), "utf8")) as AppBuild;
        if (build.id !== id || (build.uploadedAt && !existsSync(this.file(id, "app.ipa")))) throw new Error("incomplete");
        this.builds.set(id, build);
      } catch {
        rmSync(join(this.dir, id), { recursive: true, force: true });
      }
    }
    this.sweep();
  }

  /** Reserves a build and its upload address. */
  create(deviceId: string, notes?: string): AppBuild {
    this.sweep();
    const build: AppBuild = { id: randomBytes(16).toString("base64url"), deviceId, createdAt: Date.now(), notes: notes?.trim().slice(0, MAX_NOTES) || undefined };
    mkdirSync(join(this.dir, build.id), { mode: 0o700 });
    this.save(build);
    return build;
  }

  get(id: unknown): AppBuild | undefined {
    return typeof id === "string" ? this.builds.get(id) : undefined;
  }

  /** The builds a phone can install, newest first. */
  list(deviceId: string): AppBuild[] {
    return [...this.builds.values()].filter((b) => b.deviceId === deviceId && b.uploadedAt && !expired(b)).sort((a, b) => b.uploadedAt! - a.uploadedAt!);
  }

  state(build: AppBuild): BuildState {
    if (!build.uploadedAt) return "awaiting_upload";
    if (build.startedAt) return build.interruptedAt && build.interruptedAt > build.startedAt ? "interrupted" : "installing";
    return build.openedAt ? "opened" : "waiting_for_user";
  }

  /**
   * Saves and checks an upload. A build that fails the checks leaves the address open, so the agent can fix it and send
   * it again.
   */
  async receive(id: string, body: ReadableStream<Uint8Array> | null, limit: number, systemVersion?: string): Promise<AppBuild> {
    const build = this.get(id);
    if (!build || (!build.uploadedAt && build.createdAt + UPLOAD_WINDOW_MS < Date.now())) {
      throw new BuildError(404, "not_found", "This upload address expired or never existed. Call install_app for a new one.");
    }
    if (build.uploadedAt) throw new BuildError(409, "already_sent", "A build was already sent here. Call install_app again for the next one.");
    if (this.uploading.has(id)) throw new BuildError(409, "busy", "Another upload to this address is still running.");
    if (!body) throw new BuildError(400, "invalid", "The upload is empty.");

    this.uploading.add(id);
    const part = this.file(id, "upload.part");
    try {
      const writer = Bun.file(part).writer({ highWaterMark: 1024 * 1024 });
      let size = 0;
      try {
        for await (const chunk of body) {
          size += chunk.byteLength;
          if (size > limit) throw new BuildError(413, "too_large", `The build is larger than ${Math.round(limit / 1024 ** 2)} MB.`);
          writer.write(chunk);
          // Waits for the disk, so a fast upload doesn't pile up in memory.
          await writer.flush();
        }
      } finally {
        await writer.end();
      }
      const app = await readIpa(Bun.file(part), { udids: this.udids, systemVersion });
      if (!this.builds.has(id)) throw new BuildError(404, "not_found", "This build was deleted while it was uploading.");
      if (app.icon) writeFileSync(this.file(id, "icon.png"), app.icon, { mode: 0o600 });
      renameSync(part, this.file(id, "app.ipa"));
      Object.assign(build, {
        uploadedAt: Date.now(),
        bundleId: app.bundleId,
        name: app.name,
        version: app.version,
        build: app.build,
        size,
        expiresAt: app.expiresAt,
        hasIcon: Boolean(app.icon),
      });
      this.save(build);
      log(`${id.slice(0, 6)} ${app.name} ${app.version} (${app.build}), ${(size / 1e6).toFixed(1)} MB`);
      this.sweep();
      return build;
    } catch (error) {
      rmSync(part, { force: true });
      const message = (error as Error).message;
      log(`${id.slice(0, 6)} refused: ${message}`);
      if (error instanceof IpaError) throw new BuildError(422, "unusable_build", message);
      throw error;
    } finally {
      this.uploading.delete(id);
    }
  }

  noteNotified(build: AppBuild, result: { ok: boolean; reason?: string }) {
    build.notified = result.ok;
    build.notifyError = result.ok ? undefined : result.reason;
    this.save(build);
  }

  remove(id: string): boolean {
    const known = this.builds.delete(id);
    if (known) rmSync(join(this.dir, id), { recursive: true, force: true });
    return known;
  }

  /** The files behind a build's id: the install page, and the manifest, app and icon iOS's installer asks for. */
  serve(id: string, name: string, req: Request, origin: string): Response {
    const build = ID.test(id) ? this.get(id) : undefined;
    if (!build?.uploadedAt || expired(build)) {
      return new Response("This build isn't here any more. Ask your agent to send it again.\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    const respond = (body: string, type: string, extra: Record<string, string> = {}) =>
      new Response(req.method === "HEAD" ? null : body, {
        headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra },
      });
    // Someone checking a link by hand isn't the phone installing.
    const phone = req.method === "GET" && !/^(curl|wget|python|bun|node)/i.test(req.headers.get("user-agent") ?? "");
    switch (name) {
      case "":
        return respond(page(build, origin), "text/html; charset=utf-8", {
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'",
          "X-Robots-Tag": "noindex",
        });
      case "manifest.plist":
        if (phone) this.note(build, "openedAt", req);
        return respond(manifest(build, origin), "text/xml; charset=utf-8");
      case "icon.png":
        if (!build.hasIcon) break;
        return new Response(Bun.file(this.file(id, "icon.png")), { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=86400" } });
      case "app.ipa":
        return this.serveApp(build, req, phone);
    }
    return new Response("Not found\n", { status: 404 });
  }

  /** The app, whole or from where an interrupted download stopped. */
  private serveApp(build: AppBuild, req: Request, phone: boolean): Response {
    const size = build.size!;
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Accept-Ranges": "bytes",
      ETag: `"${build.id}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };
    const range = req.headers.get("range");
    let [start, end, status] = [0, size - 1, 200];
    // A range for another version of the file (If-Range) means: send it whole.
    if (range && (req.headers.get("if-range") ?? headers.ETag) === headers.ETag) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (match && (match[1] || match[2])) {
        start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
        end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
        if (start > end || start >= size) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
        headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
        status = 206;
      }
    }
    headers["Content-Length"] = String(end - start + 1);
    if (phone) {
      this.note(build, "startedAt", req);
      req.signal.addEventListener("abort", () => this.note(build, "interruptedAt", req), { once: true });
    }
    const file = Bun.file(this.file(build.id, "app.ipa"));
    return new Response(req.method === "HEAD" ? null : status === 206 ? file.slice(start, end + 1) : file, { status, headers });
  }

  private note(build: AppBuild, event: "openedAt" | "startedAt" | "interruptedAt", req: Request) {
    const previous = Math.max(build.openedAt ?? 0, build.startedAt ?? 0, build.interruptedAt ?? 0);
    build[event] = Math.max(Date.now(), previous + 1);
    // Opened again (a second try, or going back to it later): what an earlier try got to no longer counts.
    if (event === "openedAt") build.startedAt = build.interruptedAt = undefined;
    log(`${build.id.slice(0, 6)} ${build.name}: ${event.replace("At", "")} (${(req.headers.get("user-agent") ?? "-").slice(0, 80)}${req.headers.get("range") ? `, ${req.headers.get("range")}` : ""})`);
    if (this.builds.has(build.id)) this.save(build);
  }

  /** Drops unused upload addresses, expired builds, and all but the newest few of each app. */
  sweep() {
    const kept = new Map<string, number>();
    let total = 0;
    for (const build of [...this.builds.values()].sort((a, b) => (b.uploadedAt ?? b.createdAt) - (a.uploadedAt ?? a.createdAt))) {
      if (this.uploading.has(build.id)) continue;
      if (!build.uploadedAt) {
        if (build.createdAt + UPLOAD_WINDOW_MS < Date.now()) this.remove(build.id);
        continue;
      }
      const app = `${build.deviceId} ${build.bundleId}`;
      const count = (kept.get(app) ?? 0) + 1;
      total += build.size ?? 0;
      // The newest build of an app always stays, however large.
      if (expired(build) || count > this.keepPerApp || (total > this.maxTotalBytes && count > 1)) {
        total -= build.size ?? 0;
        this.remove(build.id);
      } else kept.set(app, count);
    }
  }

  private file(id: string, name: string): string {
    return join(this.dir, id, name);
  }

  private save(build: AppBuild) {
    this.builds.set(build.id, build);
    const path = this.file(build.id, "build.json");
    writeFileSync(`${path}.tmp`, JSON.stringify(build), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
}

/** iOS refuses an app whose provisioning profile ran out. */
function expired(build: AppBuild): boolean {
  return build.expiresAt !== undefined && build.expiresAt <= Date.now();
}

const escapeXml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

export function describeVersion(build: AppBuild): string {
  return build.version === build.build ? build.version! : `${build.version} (${build.build})`;
}

/** What iOS's installer reads: where the app is, and what to call it in the prompt. */
function manifest(build: AppBuild, origin: string): string {
  const base = `${origin}/builds/${build.id}`;
  const asset = (kind: string, file: string) =>
    `<dict><key>kind</key><string>${kind}</string>${kind === "display-image" ? "<key>needs-shine</key><false/>" : ""}<key>url</key><string>${escapeXml(`${base}/${file}`)}</string></dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array>${asset("software-package", "app.ipa")}${build.hasIcon ? asset("display-image", "icon.png") : ""}</array>
<key>metadata</key><dict>
<key>bundle-identifier</key><string>${escapeXml(build.bundleId!)}</string>
<key>bundle-version</key><string>${escapeXml(build.build!)}</string>
<key>kind</key><string>software</string>
<key>title</key><string>${escapeXml(build.name!)}</string>
</dict></dict></array></dict></plist>
`;
}

export function installLink(id: string, origin: string): string {
  return `itms-services://?action=download-manifest&url=${encodeURIComponent(`${origin}/builds/${id}/manifest.plist`)}`;
}

/** For a phone whose Agent Utilities can't open the prompt itself yet, or when the notification was missed. */
function page(build: AppBuild, origin: string): string {
  const name = escapeXml(build.name!);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark"><title>${name}</title>
<style>
:root{--bg:#fff;--fg:#111;--dim:#6e6e73;--button:#111;--on:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--fg:#f2f2f2;--dim:#9a9aa0;--button:#f2f2f2;--on:#111}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:560px;padding:max(28px,env(safe-area-inset-top)) 22px 40px;background:var(--bg);color:var(--fg);font:17px/1.4 -apple-system,system-ui,sans-serif}
img{width:72px;height:72px;border-radius:16px;display:block;margin-bottom:14px}
h1{font-size:34px;letter-spacing:-.03em;margin:0 0 4px}
p{margin:0 0 24px;overflow-wrap:anywhere}
.dim{color:var(--dim)}
a{display:block;text-align:center;background:var(--button);color:var(--on);text-decoration:none;font-weight:600;font-size:18px;padding:16px;border-radius:16px}
a:active{opacity:.7}
</style></head><body>
${build.hasIcon ? `<img src="/builds/${build.id}/icon.png" alt="">` : ""}<h1>${name}</h1>
<p class="dim">Version ${escapeXml(describeVersion(build))} · ${Math.max(1, Math.round(build.size! / 1e6))} MB</p>
${build.notes ? `<p>${escapeXml(build.notes).replace(/\n/g, "<br>")}</p>` : ""}<a href="${escapeXml(installLink(build.id, origin))}">Install</a>
</body></html>
`;
}

/** Packages a signed app and sends it. Fetched and run by the command install_app returns. */
export function sendScript(url: string): string {
  return `#!/bin/sh
# Sends an iPhone app to its owner's Agent Utilities server, which notifies the phone to install it.
# Usage: sh send-app.sh <path to a signed .app, .ipa or .xcarchive>
set -eu
app=\${1:-}
[ -e "$app" ] || { echo "Usage: sh $0 <path to a signed .app, .ipa or .xcarchive>" >&2; exit 2; }
app=\${app%/}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
case "$app" in
  *.xcarchive)
    set -- "$app"/Products/Applications/*.app
    [ -d "$1" ] || { echo "There's no app in $app." >&2; exit 1; }
    app=$1 ;;
esac
case "$app" in
  *.app)
    if command -v codesign >/dev/null; then
      codesign --verify --deep --strict "$app" || { echo "The app's signature isn't valid. Build it again." >&2; exit 1; }
    fi
    mkdir "$work/Payload"
    cp -R "$app" "$work/Payload/"
    (cd "$work" && zip -qry -X app.ipa Payload)
    package="$work/app.ipa" ;;
  *.ipa) package=$app ;;
  *) echo "Send a .app, .ipa or .xcarchive, not $app." >&2; exit 2 ;;
esac
status=$(curl -sS -o "$work/answer" -w '%{http_code}' -H 'Content-Type: application/octet-stream' -T "$package" '${url}')
cat "$work/answer"; echo
[ "$status" = 200 ]
`;
}
