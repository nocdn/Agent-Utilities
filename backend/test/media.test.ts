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
