# syntax=docker/dockerfile:1
#
# ─────────────────────────────────────────────────────────────────────────────
# Acadynex frontend — multi-stage build
#
# WHAT CHANGED AND WHY
#   The old Dockerfile was `FROM nginx:alpine` + `COPY dist /usr/share/nginx/html`.
#   That copied whatever happened to be in the local `dist/` folder, so the
#   image silently shipped a STALE bundle whenever the build step was skipped,
#   and the container build could not produce a working image from a clean
#   checkout at all. It is now a real multi-stage build: the Vite build runs
#   inside the image, and the nginx stage receives only the artefact it serves.
#
#   The build-time configuration is written into `.env.production.local`
#   (Vite's highest-precedence file) from build ARGs, so the image does not
#   depend on whatever `frontend/.env*` happens to be on the developer's
#   machine, and no live Razorpay key is baked into a local build.
# ─────────────────────────────────────────────────────────────────────────────

# ── Stage 1: build the SPA ───────────────────────────────────────────────────
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund \
 && npm cache clean --force

COPY . .

# Relative API base: Acadynex is served from the same origin as its API
# (nginx proxies /api and /socket.io to the Node process), so one build works
# on any hostname without being re-pointed per deployment.
ARG VITE_API_URL=/api
# The Razorpay publishable key is public by design (the browser sends it), but
# a LOCAL build must not carry the live-mode identifier: a test checkout on a
# dev box would otherwise charge a real card. Left empty, the checkout UI is
# simply disabled.
ARG VITE_RAZORPAY_KEY_ID=
RUN printf 'VITE_API_URL=%s\nVITE_RAZORPAY_KEY_ID=%s\n' \
      "$VITE_API_URL" "$VITE_RAZORPAY_KEY_ID" > .env.production.local \
 && npm run build

# ── Stage 2: serve it ───────────────────────────────────────────────────────
FROM nginx:1.27-alpine AS production

# `nginx.conf` carries the /api, /socket.io, /uploads and /class-recordings
# proxy blocks, plus the classroom blocks (/meet, /ws, /livekit) that are
# inert unless the plugNmeet profile is running.
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1/ || exit 1

CMD ["nginx", "-g", "daemon off;"]
