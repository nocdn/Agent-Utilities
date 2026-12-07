import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { cleanName } from "../files";
import { MAX_MEDIA_BYTES, MediaJobs, type MediaJob } from "./jobs";
import { convertMedia, sourceArgs, type MediaOptions } from "./options";

const dir = process.env.MEDIA_DIR ?? "/media";
const airSocket = process.env.MEDIA_AIR_SOCKET ?? "/air-proxy/proxy.sock";
const phoneSocket = process.env.MEDIA_PHONE_SOCKET ?? join(dir, "phone-proxy.sock");
const jobs = new MediaJobs(dir);
const routes = [{ name: "macbook_air", socket: airSocket, port: 14871 }, { name: "iphone", socket: phoneSocket, port: 14872 }];
const relays = routes.map(({ socket, port }) => Bun.spawn([
  "socat", "TCP4-LISTEN:" + port + ",bind=127.0.0.1,reuseaddr,fork,max-children=32", "UNIX-CONNECT:" + socket,
], { stdout: "ignore", stderr: "ignore" }));
for (const relay of relays) void relay.exited.then(() => process.exit(1));

const MIME: Record<string, string> = {
  mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm",
  avi: "video/x-msvideo", ts: "video/mp2t", mpg: "video/mpeg", mp3: "audio/mpeg",
  m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", wav: "audio/wav", opus: "audio/ogg",
  ogg: "audio/ogg", aiff: "audio/aiff", mka: "audio/x-matroska",
};

async function reachable(socket: string, job?: string) {
  // A proxy probe exercises DNS, the tunnel, and HTTPS without accessing a media site.
  return new Promise<boolean>((resolve) => {
    const link = createConnection(socket);
    link.setTimeout(3500);
    let data = "";
    function finish(ok: boolean) { link.destroy(); resolve(ok); }
    link.once("connect", () => link.write("CONNECT www.cloudflare.com:443 HTTP/1.1\r\nHost: www.cloudflare.com:443\r\n" + (job ? "Proxy-Authorization: Basic " + Buffer.from(job + ":proxy").toString("base64") + "\r\n" : "") + "\r\n"));
    link.on("data", (bytes) => {
      data += bytes.toString("ascii");
      if (data.includes("\r\n") || data.length > 256) finish(/^HTTP\/1\.[01] 200 /.test(data));
    });
    link.once("timeout", () => finish(false));
    link.once("error", () => finish(false));
    link.once("close", () => resolve(false));
  });
}

async function download(job: MediaJob, port: number, work: string, signal: AbortSignal) {
  const options = JSON.parse(job.options) as MediaOptions;
  const proxy = "http://" + (port === phone.port ? job.id + ":proxy@" : "") + "127.0.0.1:" + port;
  const args = [
    "--ignore-config", "--no-plugin-dirs", "--no-cache-dir", "--proxy", proxy,
    "--js-runtimes", "deno", "--socket-timeout", "20", "--retries", "3",
    "--fragment-retries", "5", "--concurrent-fragments", "4",
    "--max-filesize", String(MAX_MEDIA_BYTES), "--no-mtime",
    "--newline", "--color", "never", "--no-simulate", "--progress",
    "--progress-template", "download:AU_PROGRESS %(progress._percent_str)s",
    "--print", "before_dl:AU_TITLE %(title)j", "--print", "after_move:AU_FILE %(filepath)j",
    "-P", work, "-o", "source.%(ext)s",
    ...(options.playlist_item ? ["--yes-playlist", "--playlist-items", String(options.playlist_item)] :
      ["--no-playlist", "--playlist-items", "1"]),
    "--max-downloads", "1", ...sourceArgs(options), "--", job.url,
  ];
  let title = "download";
  let path = "";
  let error = "";
  let last = 0;
  await new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn("yt-dlp", args, {
      cwd: work, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: work, LANG: "C.UTF-8", http_proxy: proxy, https_proxy: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy },
    });
    const cancel = () => { if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {} };
    signal.addEventListener("abort", cancel, { once: true });
    let partial = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      const lines = (partial + text).split("\n");
      partial = (lines.pop() ?? "").slice(-4096);
      for (const line of lines) {
        try {
          if (line.startsWith("AU_TITLE ")) title = JSON.parse(line.slice(9));
          if (line.startsWith("AU_FILE ")) path = JSON.parse(line.slice(8));
          if (line.startsWith("AU_PROGRESS ") && Date.now() - last >= 1000) {
            const percent = Number.parseFloat(line.slice(12));
            if (Number.isFinite(percent)) jobs.progress(job.id, percent, "downloading");
            last = Date.now();
          }
        } catch { /* Ignore malformed downloader progress. */ }
      }
    });
    child.stderr.on("data", (data: Buffer) => { error = (error + data.toString()).slice(-4000); });
    child.once("error", reject);
    child.once("close", code => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) reject(signal.reason);
      else if ((code === 0 || code === 101) && path) resolve();
      else {
        const reason = error.split("\n").reverse().find(line => line.startsWith("ERROR:")) ?? "yt-dlp returned no media. Check the source, formats, and the 2 GiB size limit.";
        reject(new Error(reason.replace(/https?:\/\/\S+/g, "[source URL]").slice(0, 500)));
      }
    });
  });
  const source = await realpath(path);
  if (dirname(source) !== await realpath(work) || !basename(source).startsWith("source.")) throw new Error("Invalid download output.");
  if ((await stat(source)).size > MAX_MEDIA_BYTES) throw new Error("The source exceeds the 2 GiB limit.");
  jobs.progress(job.id, null, "processing");
  const output = await convertMedia(options, source, work, MAX_MEDIA_BYTES, signal);
  const ext = output.split(".").pop()!;
  const size = (await stat(output)).size;
  const name = cleanName(String(title || "download").slice(0, 105) + "." + ext).toWellFormed();
  await rename(output, jobs.file(job.id));
  jobs.complete(job.id, { name, mime: MIME[ext] ?? "application/octet-stream", size });
}

async function run(job: MediaJob, route: typeof routes[number]) {
  const folder = jobs.workDir(job.id);
  const work = join(folder, "work");
  await rm(folder, { force: true, recursive: true });
  await mkdir(work, { recursive: true, mode: 0o700 });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new Error("The download exceeded the 45 minute time limit.")), 45 * 60_000);
  const disk = setInterval(async () => {
    try {
      const files = await readdir(work);
      const sizes = await Promise.all(files.map(name => stat(join(work, name)).then(info => info.size, () => 0)));
      if (sizes.reduce((a, b) => a + b, 0) > MAX_MEDIA_BYTES * 3) stop.abort(new Error("The job exceeded its temporary disk limit."));
    } catch { /* The job already cleaned up. */ }
  }, 1000);
  try {
    await download(job, route.port, work, stop.signal);
  } finally {
    clearTimeout(timer);
    clearInterval(disk);
    await rm(work, { force: true, recursive: true });
  }
}

jobs.requeueInterrupted();
const [air, phone] = routes as [typeof routes[number], typeof routes[number]];
let sweep = 0;
while (true) {
  if (Date.now() > sweep) {
    jobs.sweep();
    sweep = Date.now() + 60_000;
  }
  const job = jobs.next();
  if (!job) { await Bun.sleep(1000); continue; }
  const route = await reachable(airSocket) ? air : await reachable(phoneSocket, job.id) ? phone : undefined;
  if (!route) {
    jobs.waitingForPhone(job.id);
    await Bun.sleep(3000);
    continue;
  }
  async function attempt(selected: typeof routes[number]) {
    jobs.begin(job!.id, selected.name);
    await run(job!, selected);
  }
  try {
    await attempt(route);
  } catch (error) {
    try {
      if (route === air && !await reachable(airSocket)) {
        if (await reachable(phoneSocket, job.id)) await attempt(phone);
        else jobs.requeueForPhone(job.id);
      } else if (route === phone && !await reachable(phoneSocket, job.id)) {
        // The owner may have switched away from the app. Keep the same job available.
        jobs.requeueForPhone(job.id);
      } else throw error;
    } catch (failure) {
      jobs.fail(job.id, failure instanceof Error ? failure.message : "The download failed.");
      await rm(jobs.workDir(job.id), { force: true, recursive: true });
    }
  }
}
