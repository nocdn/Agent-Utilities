# syntax=docker/dockerfile:1
# The server has no runtime dependencies, so the image is just Bun on Alpine + the source.
FROM oven/bun:1.3.14-alpine

ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/data

WORKDIR /app
COPY --chown=bun:bun src ./src
RUN mkdir -p /data /media && chown bun:bun /data /media

USER bun
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

CMD ["bun", "src/server.ts"]
