FROM node:24.20.0-trixie-slim

# python3 and git for the agent's own work; curl for the commands agents run most and for checking the network modes
# (services/agents-s0/scripts/measure.mjs used it for every one). tzdata because the agent writes times in its owner's
# zone and Python's zoneinfo has no other source here; python3-venv because Debian refuses system-wide pip installs,
# so packages go in a venv under /workspace, which is what survives a sleep.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python-is-python3 python3-venv tzdata git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# DirectoryBackup runs this helper inside the container. The tag must match the installed @cloudflare/sandbox version
# in package.json (sandbox/files/back-up-a-directory-to-r2).
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

COPY entrypoint.sh /usr/local/bin/computer-entrypoint
RUN chmod 0755 /usr/local/bin/computer-entrypoint && mkdir /workspace

WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/computer-entrypoint"]
