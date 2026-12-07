import { MediaJobs } from "./jobs";

const text = (description: string) => ({ type: "string", description });
const choices = (description: string, values: string[]) => ({ ...text(description), enum: values });
const int = (description: string, minimum: number, maximum: number) => ({ type: "integer", description, minimum, maximum });
const seconds = (description: string) => ({ type: "number", description, minimum: 0, maximum: 86400 });
const jobId = text("The job_id from download_media.");
const wait = int("Seconds to wait for completion before returning current status. Default 5.", 0, 20);

export function mediaTools(jobs: MediaJobs) {
  async function status(id: string, origin: string, value: unknown) {
    if (typeof id !== "string" || (value !== undefined && (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 20))) {
      throw new Error("Provide a valid job_id and wait_seconds (0–20).");
    }
    const deadline = Date.now() + Number(value ?? 5) * 1000;
    while (true) {
      const job = jobs.get(id);
      if (!job) return { status: "error", code: "not_found", message: "The download job expired or does not exist." };
      if (job.finished !== null || Date.now() >= deadline) return jobs.describe(job, origin);
      await Bun.sleep(Math.min(500, deadline - Date.now()));
    }
  }
  return [
    {
      name: "download_media", title: "Download media with yt-dlp",
      description: "Download one public media item from a URL that yt-dlp supports. The VPS fetches it through the MacBook Air or the available iPhone proxy, converts the tracks, and keeps the result on the VPS for up to 24 hours. Returns a direct HTTPS download_url if ready, otherwise use get_media_download with the job_id. Defaults to video plus audio as MP4, or MP3 in audio mode. Use format_selector for advanced yt-dlp stream selection.",
      inputSchema: {
        type: "object", required: ["url"], additionalProperties: false,
        properties: {
          url: text("Public source URL (HTTP or HTTPS)."),
          mode: choices("Tracks to include. Default video_audio.", ["video_audio", "video", "audio"]),
          container: choices("Output format. source keeps the source container where possible. Choose containers compatible with the selected tracks.", [
            "source", "mp4", "mov", "mkv", "webm", "avi", "ts", "mpg", "mp3", "m4a", "aac", "flac", "wav", "opus", "ogg", "aiff", "mka", "alac",
          ]),
          max_height: int("Maximum source video height in pixels. Omit for best available. With format_selector, put the height filter inside the selector.", 1, 4320),
          format_selector: text("Advanced yt-dlp -f expression for one result, e.g. bv[height<=720]+ba/b[height<=720]."),
          video_codec: choices("Optional explicit video encoder, or copy for stream copy.", ["h264", "hevc", "vp9", "av1", "copy"]),
          audio_codec: choices("Optional explicit audio encoder, or copy for stream copy.", ["aac", "mp3", "opus", "vorbis", "flac", "alac", "pcm", "ac3", "copy"]),
          audio_bitrate_kbps: int("Optional target bitrate for a lossy audio encoder.", 16, 512),
          start_seconds: seconds("Start of an optional clip."),
          end_seconds: seconds("End of an optional clip, relative to the original."),
          playlist_item: int("Select one playlist item by its 1-based position. A standalone playlist defaults to its first item.", 1, 10000),
          wait_seconds: wait,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      run: (args: Record<string, unknown>, origin: string) => {
        const value = args?.wait_seconds;
        if (value !== undefined && (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 20)) throw new Error("Invalid wait_seconds.");
        return status(jobs.submit(args).id, origin, value);
      },
    },
    {
      name: "get_media_download", title: "Check a media download",
      description: "Check a yt-dlp job. Poll with its job_id until status is done or failed. A completed job gives a download_url for the actual file on the Agent Utilities VPS, with filename, MIME type, byte size and expiry.",
      inputSchema: { type: "object", required: ["job_id"], additionalProperties: false, properties: { job_id: jobId, wait_seconds: wait } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: (args: Record<string, unknown>, origin: string) => status(args?.job_id as string, origin, args?.wait_seconds),
    },
  ];
}
