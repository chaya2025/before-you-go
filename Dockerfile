# =============================================================================
# How BeforeYouGo is packaged. GitHub Actions builds this file for AWS Lambda
# (aws-image workflow).
# =============================================================================
#
# One container, one Node server serving both the website and the API. Nothing
# here depends on a particular host: `docker build .` runs the same anywhere.
#
# A Dockerfile is a recipe for a whole computer: which Linux, which Node, which
# files, which command. That is why "works on my machine" stops being a problem.

# ⭐ TWO STAGES (security pass, Dec 2026). The first stage has everything
# needed to BUILD the site (Vite, TypeScript, test tools). The second stage is
# what actually runs, and gets only what RUNNING needs: production packages,
# the API and engine source, and the finished site. Build tools never reach
# Lambda, so a hole in one of them cannot be used against the live server,
# and the image is smaller, which also helps the slow first start (D-188).

# ---------------------------------------------------------------- build stage
FROM node:22-slim AS build
WORKDIR /app

# ⭐ Copy the manifests BEFORE the source code. Docker caches each step and
# re-runs a step only when its inputs changed. Dependencies change rarely and
# source changes constantly, so this ordering means editing a .tsx file does not
# reinstall node_modules. It is the difference between a 10s and a 3m rebuild.
COPY package.json package-lock.json ./
COPY packages/engine/package.json packages/engine/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci

COPY . .
# ⭐ Accounts (M1). Vite writes these into the site WHILE BUILDING, so they must
# exist at build time, not just at run time. The aws-image workflow hands its
# secrets to the build as these ARGs (Render, if resumed, its dashboard). Both
# are public by design (the database's own rules, RLS, are the lock).
# Missing → the site builds without accounts.
# VITE_EMAIL_LOGIN is left unset on purpose: Google-only in public (D-154).
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_PUBLISHABLE_KEY
RUN npm run build --workspace @byg/web

# -------------------------------------------------------------- runtime stage
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production

# Production packages of the API only (and the engine it uses). No Vite, no
# vitest, no TypeScript compiler. tsx stays: it is how the server starts.
COPY package.json package-lock.json ./
COPY packages/engine/package.json packages/engine/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --workspace @byg/api --no-audit --no-fund \
  && npm cache clean --force

COPY tsconfig.base.json ./
COPY packages/engine/tsconfig.json packages/engine/
COPY packages/engine/src packages/engine/src
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
COPY --from=build /app/apps/web/dist apps/web/dist

ENV HOST=0.0.0.0
ENV PORT=3001
EXPOSE 3001

# ⭐ AWS Lambda (M2 part 2, D-182). Lambda does not send normal web requests,
# it sends "events". The Lambda Web Adapter is a small translator that Lambda
# starts next to the server: it turns each event into a normal request on PORT
# and the server's answer back into an event. Off Lambda (Render, a laptop) it
# is never started, so this line changes nothing there.
# It waits for /health to answer before letting traffic in.
COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:0.9.1 /lambda-adapter /opt/extensions/lambda-adapter
ENV AWS_LWA_READINESS_CHECK_PATH=/health
# ⚠️ On Lambda every folder is read-only except /tmp, and npm writes a cache
# and logs when it starts. Pointing them at /tmp keeps the start from failing.
ENV npm_config_cache=/tmp/.npm

# ⭐ Not root. If someone ever found a way to run commands through the server,
# they would be the plain `node` user (built into the Node image) and could not
# change the app's files, which root owns and `node` can only read. Lambda
# picks its own unprivileged user anyway; this covers Render and a laptop.
USER node

CMD ["npm", "run", "start", "--workspace", "@byg/api"]
