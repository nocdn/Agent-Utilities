FROM denoland/deno:bin-2.9.8 AS deno
FROM oven/bun:1.3.14-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv socat tini \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/yt-dlp

# BuildKit checks this upstream release metadata each build. A new tag rebuilds the yt-dlp layer.
ADD https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest /tmp/yt-dlp-release.json
RUN release="$(python3 -c 'import json; print(json.load(open("/tmp/yt-dlp-release.json"))["tag_name"])')" \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==$release" \
    && /opt/yt-dlp/bin/yt-dlp --version
COPY --from=deno /deno /usr/local/bin/deno
ENV PATH="/opt/yt-dlp/bin:${PATH}" MEDIA_DIR=/media
WORKDIR /app
COPY --chown=bun:bun src ./src
RUN mkdir -p /media && chown bun:bun /media
USER bun
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["bun", "src/media/worker.ts"]
