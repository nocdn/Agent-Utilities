import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaJobs } from "../src/media/jobs";
import { parseMedia, sourceArgs, conversionArgs } from "../src/media/options";

const source = "https://example.org/video.mp4";
test("tracks, format selection and conversion options are applied", () => {
  const { options } = parseMedia({ url: source, mode: "video", max_height: 720, container: "webm", end_seconds: 2 });
  expect(sourceArgs(options)).toContain("bv[height<=720]/b[height<=720]");
  const argv = conversionArgs(options, "input.mp4", "output.webm", true, 1000);
  expect(argv).toContain("0:V:0");
  expect(argv).not.toContain("0:a:0");
  expect(argv).toContain("libvpx-vp9");
  expect(argv).toContain("-t");
  expect(sourceArgs(parseMedia({ url: source, mode: "audio" }).options)).toContain("ba/b");
});

test("rejects invalid or unsafe source and selector options", () => {
  for (const input of [
    { url: "file:///tmp/file" }, { url: "https://user:pass@example.org/a" },
    { url: source, format_selector: "--exec program" }, { url: source, format_selector: "bv,ba" },
    { url: source, mode: "audio", container: "mp4" }, { url: source, start_seconds: 10, end_seconds: 5 },
    { url: source, mode: "video", audio_codec: "opus" },
  ]) expect(() => parseMedia(input)).toThrow();
});

test("jobs deduplicate, resume after worker restart, and serve range requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "au-media-"));
  const first = new MediaJobs(dir);
  const job = first.submit({ url: source });
  expect(first.submit({ url: source }).id).toBe(job.id);
  first.begin(job.id, "macbook_air");
  const second = new MediaJobs(dir);
  second.requeueInterrupted();
  expect(second.next()?.id).toBe(job.id);
  mkdirSync(second.workDir(job.id));
  writeFileSync(second.file(job.id), "abcdefgh");
  second.complete(job.id, { name: "Test video.mp4", size: 8, mime: "video/mp4" });
  expect(second.describe(second.get(job.id)!, "https://utilities.example").download_url).toContain("Test%20video.mp4");
  const response = second.serve(job.id, new Request(source, { headers: { range: "bytes=2-4" } }))!;
  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe("bytes 2-4/8");
  expect(await response.text()).toBe("cde");
  expect(second.serve(job.id, new Request(source, { headers: { range: "bytes=8-10" } }))?.status).toBe(416);
});

test("an iPhone prompt is offered once per waiting job and never for a running job", () => {
  const jobs = new MediaJobs(mkdtempSync(join(tmpdir(), "au-media-prompt-")));
  const job = jobs.submit({ url: source });
  expect(jobs.pendingPhonePrompt()).toBeUndefined();
  jobs.waitingForPhone(job.id);
  expect(jobs.pendingPhonePrompt()).toBe(job.id);
  jobs.begin(job.id, "iphone");
  expect(jobs.pendingPhonePrompt()).toBeUndefined();
  jobs.requeueForPhone(job.id);
  expect(jobs.pendingPhonePrompt()).toBeUndefined(); // The next invite waits for the cooldown.
});

test("an iPhone approval only opens connections for the tapped job", async () => {
  const { createConnection } = await import("node:net");
  const { PhoneProxy } = await import("../src/media/phoneProxy");
  const path = join(mkdtempSync(join(tmpdir(), "au-proxy-")), "phone.sock");
  const phone = new PhoneProxy(path);
  const app = Bun.serve<{ proxyJob: string }>({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) { return server.upgrade(req, { data: { proxyJob: "approved-job" } }) ? undefined : new Response(null, { status: 400 }); },
    websocket: {
      open(ws) { phone.connect(ws); },
      message(ws, raw) { phone.message(ws, raw); },
      close(ws) { phone.disconnect(ws); },
    },
  });
  const peer = new WebSocket("ws://127.0.0.1:" + app.port);
  let opened = 0;
  peer.addEventListener("message", event => {
    if (typeof event.data !== "string") return;
    const message = JSON.parse(event.data) as { type: string; id: number };
    if (message.type !== "open") return;
    opened++;
    peer.send(JSON.stringify({ type: "ready", id: message.id }));
  });
  const probe = (id: string) => new Promise<string>((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(2000, () => socket.destroy(new Error("Timed out waiting for phone proxy")));
    socket.on("error", reject);
    socket.once("connect", () => socket.write(
      "CONNECT example.org:443 HTTP/1.1\r\nProxy-Authorization: Basic " + Buffer.from(id + ":proxy").toString("base64") + "\r\n\r\n",
    ));
    socket.once("data", data => {
      resolve(data.toString().split("\r\n")[0]!);
      socket.destroy();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      peer.addEventListener("open", () => resolve(), { once: true });
      peer.addEventListener("error", reject, { once: true });
    });
    expect(await probe("unapproved-job")).toContain("502");
    expect(await probe("approved-job")).toContain("200");
    expect(opened).toBe(1);
  } finally {
    peer.close();
    await app.stop(true);
  }
});
