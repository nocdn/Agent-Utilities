import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";


const modes = ["audio", "video", "video_audio"] as const;
const video = { mp4: "libx264", mov: "libx264", mkv: "libx264", webm: "libvpx-vp9", avi: "mpeg4", ts: "libx264", mpg: "mpeg2video" };
const audio = { mp3: "libmp3lame", m4a: "aac", aac: "aac", flac: "flac", wav: "pcm_s16le", opus: "libopus", ogg: "libvorbis", aiff: "pcm_s16be", mka: "libopus", alac: "alac" };
const videoCodecs = { h264: "libx264", hevc: "libx265", vp9: "libvpx-vp9", av1: "libsvtav1", copy: "copy" };
const audioCodecs = { aac: "aac", mp3: "libmp3lame", opus: "libopus", vorbis: "libvorbis", flac: "flac", alac: "alac", pcm: "pcm_s16le", ac3: "ac3", copy: "copy" };
const extensions = { alac: "m4a" };
export interface MediaOptions {
  mode: typeof modes[number];
  container: string;
  max_height?: number;
  audio_bitrate_kbps?: number;
  video_codec?: keyof typeof videoCodecs;
  audio_codec?: keyof typeof audioCodecs;
  format_selector?: string;
  playlist_item?: number;
  start_seconds?: number;
  end_seconds?: number;
}

export function parseMedia(input: Record<string, unknown>): { url: string; options: MediaOptions } {
  if (typeof input.url !== "string" || input.url.length > 4096) throw new Error("Provide one HTTP or HTTPS source URL.");
  const url = URL.parse(input.url);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Provide a public HTTP or HTTPS URL without embedded credentials.");
  }
  const mode = input.mode ?? "video_audio";
  if (!modes.includes(mode as MediaOptions["mode"])) throw new Error("Choose audio, video, or video_audio.");
  const container = input.container ?? (mode === "audio" ? "mp3" : "mp4");
  if (typeof container !== "string" || (container !== "source" && !Object.hasOwn(mode === "audio" ? audio : video, container))) {
    throw new Error("Choose an output container supported for this mode.");
  }
  const options = { mode, container } as MediaOptions;
  for (const [key, min, max, integer] of [
    ["max_height", 1, 4320, true], ["audio_bitrate_kbps", 16, 512, true], ["playlist_item", 1, 10000, true],
    ["start_seconds", 0, 86400, false], ["end_seconds", 0, 86400, false],
  ] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw new Error("Invalid " + key + ".");
    }
    options[key] = value;
  }
  for (const [key, codecs] of [["video_codec", videoCodecs], ["audio_codec", audioCodecs]] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !Object.hasOwn(codecs, value)) throw new Error("Invalid " + key + ".");
    Object.assign(options, { [key]: value });
  }
  if (options.end_seconds !== undefined && options.end_seconds <= (options.start_seconds ?? 0)) throw new Error("end_seconds must be after start_seconds.");
  if (options.audio_codec === "copy" && options.audio_bitrate_kbps) throw new Error("A bitrate requires audio encoding.");
  if ((mode === "audio" && (options.video_codec || options.max_height)) ||
      (mode === "video" && (options.audio_codec || options.audio_bitrate_kbps))) {
    throw new Error("Choose options for the tracks in the requested mode.");
  }
  if (input.format_selector !== undefined) {
    const selector = input.format_selector;
    if (typeof selector !== "string" || !/^[\w\s.+*/()[\]<>=!?~^$|:-]{1,240}$/.test(selector) || !selector.trim() || selector.trim().startsWith("-")) {
      throw new Error("Supply a single yt-dlp format selector, such as bv[height<=720]+ba/b. Multiple outputs are unsupported.");
    }
    options.format_selector = selector.trim();
  }
  if (options.format_selector && options.max_height) throw new Error("Apply the height filter inside format_selector when using a custom selector.");
  return { url: url.href, options };
}

export function sourceArgs(o: MediaOptions): string[] {
  const height = o.max_height ? "[height<=" + o.max_height + "]" : "";
  const selector = o.format_selector ?? (o.mode === "audio" ? "ba/b" : o.mode === "video" ?
    "bv" + height + "/b" + height : "bv" + height + "+ba/b" + height);
  return ["-f", selector, "--merge-output-format", "mkv"];
}

function extOf(path: string): string {
  return /\.([a-z\d]{1,8})$/i.exec(path)?.[1]?.toLowerCase() ?? "";
}

const sourceAudio = new Map([["m4a", "m4a"], ["mp3", "mp3"], ["opus", "opus"], ["ogg", "ogg"], ["flac", "flac"], ["wav", "wav"], ["aac", "aac"]]);

export function outputFormat(o: MediaOptions, source: string): string {
  if (o.container !== "source") return o.container;
  if (o.mode === "audio") return sourceAudio.get(extOf(source)) ?? "mka";
  return ["mp4", "mov", "mkv", "webm", "avi", "ts", "mpg"].includes(extOf(source)) ? extOf(source) : "mkv";
}

export function conversionArgs(o: MediaOptions, source: string, destination: string, encode: boolean, maxBytes: number): string[] {
  const container = outputFormat(o, source);
  const vcodec = o.video_codec ? videoCodecs[o.video_codec] : encode ? (video[container as keyof typeof video] ?? "libx264") : "copy";
  const acodec = o.audio_codec ? audioCodecs[o.audio_codec] : encode ?
    audio[container as keyof typeof audio] ?? ({ webm: "libopus", avi: "libmp3lame", mpg: "mp2" }[container] ?? "aac") : "copy";
  const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", source];
  if (o.start_seconds) args.push("-ss", String(o.start_seconds));
  if (o.end_seconds !== undefined) args.push("-t", String(o.end_seconds - (o.start_seconds ?? 0)));
  if (o.mode !== "audio") args.push("-map", "0:V:0", "-c:v", vcodec);
  if (o.mode !== "audio" && (vcodec === "libx264" || vcodec === "libx265")) args.push("-preset", "fast", "-pix_fmt", "yuv420p", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2");
  if (o.mode !== "video") args.push("-map", "0:a:0", "-c:a", acodec);
  if (o.audio_bitrate_kbps) args.push("-b:a", o.audio_bitrate_kbps + "k");
  if (container === "aac") args.push("-f", "adts");
  if (container === "ts") args.push("-f", "mpegts");
  if (container === "mpg") args.push("-f", "mpeg");
  if (container === "mp4" || container === "mov" || container === "m4a" || container === "alac") args.push("-movflags", "+faststart");
  return [...args, "-fs", String(maxBytes + 1), destination];
}

export function validateMediaArgs(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected media options.");
  return parseMedia(input as Record<string, unknown>);
}

export async function convertMedia(o: MediaOptions, source: string, dir: string, maxBytes: number, signal: AbortSignal): Promise<string> {
  const container = outputFormat(o, source);
  const extension = extensions[container as keyof typeof extensions] ?? container;
  const destination = join(dir, "result." + extension);
  const encode = (o.mode === "audio" && o.container !== "source") || Boolean(o.audio_bitrate_kbps || o.start_seconds || o.end_seconds);
  try {
    await runFFmpeg(conversionArgs(o, source, destination, encode, maxBytes), signal);
  } catch (err) {
    if (encode || signal.aborted || o.video_codec === "copy" || o.audio_codec === "copy") throw err;
    await runFFmpeg(conversionArgs(o, source, destination, true, maxBytes), signal);
  }
  const size = (await stat(destination)).size;
  // FFmpeg can stop cleanly at -fs with a truncated file. Refuse that output.
  if (!size || size >= maxBytes) throw new Error("The converted file exceeded the download size limit or contained no media.");
  return destination;
}

function runFFmpeg(args: string[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { signal, killSignal: "SIGKILL", stdio: ["ignore", "ignore", "pipe"],
      env: { PATH: process.env.PATH, LANG: "C.UTF-8" } });
    let error = "";
    // Wait for the aborted child to close its files before the caller removes the directory.
    child.on("error", (err) => { error = err.message; });
    child.stderr.on("data", (data: Buffer) => { error = (error + data.toString()).slice(-1500); });
    child.on("close", (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error("FFmpeg could not produce that output. Check that the source has the requested tracks and the codecs match the container. " + error.trim().slice(-450)));
    });
  });
}
