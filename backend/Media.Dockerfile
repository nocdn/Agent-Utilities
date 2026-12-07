FROM denoland/deno:bin-2.9.8 AS deno
FROM oven/bun:1.3.14-slim
ARG YTDLP_VERSION=2026.12.06
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv socat tini \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YTDLP_VERSION}"
COPY --from=deno /deno /usr/local/bin/deno
ENV PATH="/opt/yt-dlp/bin:${PATH}" MEDIA_DIR=/media
WORKDIR /app
COPY --chown=bun:bun src ./src
RUN mkdir -p /media && chown bun:bun /media
USER bun
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["bun", "src/media/worker.ts"]
