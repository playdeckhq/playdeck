FROM node:24.20.0-trixie-slim

# curl is not in the brief's package list; scripts/measure.mjs uses it for every network-mode check.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# DirectoryBackup runs this helper inside the container. The tag must match the installed
# @cloudflare/sandbox version (sandbox/files/back-up-a-directory-to-r2).
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

COPY entrypoint.sh /usr/local/bin/s0-entrypoint
RUN chmod 0755 /usr/local/bin/s0-entrypoint && mkdir /workspace

WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/s0-entrypoint"]
