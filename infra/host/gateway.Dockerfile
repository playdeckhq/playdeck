# The gateway: the one door other agents use to reach a persona.
# Build from the repository root:  docker build -f infra/host/gateway.Dockerfile .
FROM node:22-slim

# pnpm at the version the repository is locked with.
RUN corepack enable && corepack prepare pnpm@10.15.1 --activate

WORKDIR /repo

# Only what the gateway needs: the workspace files, the packages it is built on, and itself. The other
# workspace members named in pnpm-workspace.yaml are absent on purpose, and pnpm skips what is not there.
# packages/agent is here for the owner-proof check, which the gateway runs from its source (src/ownerproof.ts).
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/core packages/core
COPY packages/gate packages/gate
COPY packages/agent packages/agent
COPY services/gateway services/gateway

RUN pnpm install --frozen-lockfile --filter "@playdeck/gateway..."

# The record of decisions and its anchors are kept here. Mount a volume, or they are lost with the container.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

USER node
WORKDIR /repo/services/gateway
ENV GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=8010 \
    GATEWAY_RECEIPTS=/data/gate-receipts.jsonl
EXPOSE 8010

# tsx runs the TypeScript as it is. There is no build step to forget.
CMD ["node_modules/.bin/tsx", "src/main.ts"]
