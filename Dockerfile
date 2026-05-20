FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    sniproxy \
    nodejs \
    procps \
    iproute2 \
    && rm -rf /var/lib/apt/lists/*

COPY sync-daemon.js /app/sync-daemon.js
COPY entrypoint.sh /app/entrypoint.sh

RUN chmod +x /app/entrypoint.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ss -tlnp | grep -q ":${LISTEN_PORT:-443}" || exit 1

ENTRYPOINT ["/app/entrypoint.sh"]
