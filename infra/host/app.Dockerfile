# The app's own pages: what a person opens in a browser to reach their persona.
# Build from the repository root:
#
#   docker build -f infra/host/app.Dockerfile \
#     --build-arg NEXT_PUBLIC_SUPABASE_URL=https://<project>.supabase.co \
#     --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=<the project's anon key> \
#     --build-arg NEXT_PUBLIC_API_URL=https://api.example.com \
#     --build-arg NEXT_PUBLIC_PAGE_BASE_URL=https://app.example.com .
#
# These values end up inside the JavaScript every browser downloads, so they are fixed when the image is built,
# not when it starts, and none of them may be a secret. The anon key is public by design: what guards the data
# is row level security and the API. The service-role key never goes here.
FROM node:22-slim AS build

# pnpm at the version the repository is locked with.
RUN corepack enable && corepack prepare pnpm@10.15.1 --activate

WORKDIR /repo

# Only what the app needs: the workspace files and the app itself. The other workspace members named in
# pnpm-workspace.yaml are absent on purpose, and pnpm skips what is not there.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY apps/app apps/app

RUN pnpm install --frozen-lockfile --filter "@playdeck/app..."

ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_PAGE_BASE_URL
# Optional. Empty: the app offers nothing that needs them.
ARG NEXT_PUBLIC_MEMORY_API_URL=
ARG NEXT_PUBLIC_MCP_URL=
ARG NEXT_PUBLIC_TELEGRAM_BOT=
ARG NEXT_PUBLIC_FEATURE_LINKEDIN_SIGNIN=false
ARG NEXT_PUBLIC_FEATURE_S12_INTROS=false
# "Continue with Google" on the sign-in page (src/lib/google-signin.ts). Empty hides the button.
ARG NEXT_PUBLIC_GOOGLE_CLIENT_ID=
# Chain screens (src/lib/chainUi.ts). Anything but "true" hides them.
ARG NEXT_PUBLIC_FEATURE_CHAIN_UI=
# Error reports (src/instrumentation*.ts). Empty sends none.
ARG NEXT_PUBLIC_SENTRY_DSN=

# A build with one of the four addresses missing would work on the builder's machine and nowhere else, because
# the app falls back to localhost. It is stopped here instead.
RUN test -n "$NEXT_PUBLIC_SUPABASE_URL" && test -n "$NEXT_PUBLIC_SUPABASE_ANON_KEY" \
    && test -n "$NEXT_PUBLIC_API_URL" && test -n "$NEXT_PUBLIC_PAGE_BASE_URL" \
    || (echo "Set NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, NEXT_PUBLIC_API_URL and NEXT_PUBLIC_PAGE_BASE_URL with --build-arg." >&2; exit 1)

ENV NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL \
    NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY \
    NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL \
    NEXT_PUBLIC_PAGE_BASE_URL=$NEXT_PUBLIC_PAGE_BASE_URL \
    NEXT_PUBLIC_MEMORY_API_URL=$NEXT_PUBLIC_MEMORY_API_URL \
    NEXT_PUBLIC_MCP_URL=$NEXT_PUBLIC_MCP_URL \
    NEXT_PUBLIC_TELEGRAM_BOT=$NEXT_PUBLIC_TELEGRAM_BOT \
    NEXT_PUBLIC_FEATURE_LINKEDIN_SIGNIN=$NEXT_PUBLIC_FEATURE_LINKEDIN_SIGNIN \
    NEXT_PUBLIC_FEATURE_S12_INTROS=$NEXT_PUBLIC_FEATURE_S12_INTROS \
    NEXT_PUBLIC_GOOGLE_CLIENT_ID=$NEXT_PUBLIC_GOOGLE_CLIENT_ID \
    NEXT_PUBLIC_FEATURE_CHAIN_UI=$NEXT_PUBLIC_FEATURE_CHAIN_UI \
    NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN

# The build's id (see deploymentId in apps/app/next.config.ts): the time of the build is new for every build that
# changes anything, and a build Docker takes from its cache keeps the id of the code it was made from.
RUN NEXT_DEPLOYMENT_ID="$(date -u +%Y%m%d%H%M%S)" pnpm --filter @playdeck/app build


FROM node:22-slim

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

WORKDIR /app

# The standalone folder has the server and the packages it uses. The browser's files and the public folder are
# not in it, so they are put beside the server, where it looks for them.
COPY --from=build /repo/apps/app/.next/standalone ./
COPY --from=build /repo/apps/app/.next/static ./apps/app/.next/static
COPY --from=build /repo/apps/app/public ./apps/app/public

# Not root: the server only reads its own folder.
USER node
EXPOSE 3000
CMD ["node", "apps/app/server.js"]
