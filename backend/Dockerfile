# syntax=docker/dockerfile:1
#
# ─────────────────────────────────────────────────────────────────────────────
# Acadynex backend — production image
#
# WHAT CHANGED AND WHY
#   The old builder stage installed python3 / make / g++ / linux-headers to
#   compile the mediasoup native worker. That engine was removed — plugNmeet is
#   the only meeting provider — and every remaining dependency is pure
#   JavaScript (bcryptjs, pg, exceljs, qrcode, razorpay, socket.io, multer).
#   The native toolchain was therefore pure build cost: ~3 minutes per image
#   and a compiler in the build graph.
#
#   `npm install` became `npm ci`. `npm ci` installs exactly the committed
#   lockfile and FAILS if package.json and package-lock.json disagree, instead
#   of silently resolving a different dependency tree — which is how a shipped
#   image drifts away from the tree the tests ran against.
#
#   The image now also has a `test` target, so the suite can be executed
#   against the same dependency tree the application ships with:
#       docker build --target test -t acadynex-backend-test ./backend
#       docker run --rm -e PLUGNMEET_API_KEY=... acadynex-backend-test
# ─────────────────────────────────────────────────────────────────────────────

# ── Stage 1: production dependency tree ──────────────────────────────────────
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# ── Stage 2: full dependency tree (adds the dev-only test tooling) ───────────
FROM node:22-alpine AS deps-all
WORKDIR /app
COPY package.json package-lock.json ./
# @electric-sql/pglite is a devDependency: the tenancy harness and the
# migration validator both run against an in-process Postgres, so the test
# image needs it.
RUN npm ci --no-audit --no-fund \
 && npm cache clean --force

# ── Stage 3: the runtime ─────────────────────────────────────────────────────
FROM node:22-alpine AS production

ENV NODE_ENV=production \
    PORT=5001 \
    TZ=UTC \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

WORKDIR /app

# tzdata: the IST labels are rendered with Intl (ICU ships its own timezone
# database, so the app is correct either way), but the OS zone file is what
# cron tooling and `date` read. The container is pinned to UTC — the app
# converts to IST arithmetically, never via the host clock.
RUN apk add --no-cache tzdata

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# These directories are written at runtime by the file, chat, recording and
# H5P routes. They are created here (rather than only by Compose
# volumes) so the image is usable on its own, and chowned to the unprivileged
# `node` user that runs the server.
RUN mkdir -p uploads class-recordings chat_data h5p-data \
 && chown -R node:node uploads class-recordings chat_data h5p-data

USER node
EXPOSE 5001

# The health endpoint is DB-backed and stays 503 until the boot-time
# migrations have finished, so this check only passes on a genuinely ready
# server — not merely a listening socket. The start period covers the first
# migration run on an empty volume.
HEALTHCHECK --interval=30s --timeout=10s --start-period=120s --retries=5 \
  CMD node -e "const p=process.env.PORT||5001;require('http').get('http://127.0.0.1:'+p+'/api/health',r=>{process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1))"

CMD ["node", "--max-old-space-size=768", "src/server.js"]

# ── Stage 4: the test runner ────────────────────────────────────────────────
FROM node:22-alpine AS test
ENV NODE_ENV=test \
    TZ=UTC \
    NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
COPY --from=deps-all /app/node_modules ./node_modules
COPY . .
CMD ["npm", "test"]
