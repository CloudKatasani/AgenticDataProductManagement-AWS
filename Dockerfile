# ADPM container image, built for AWS (ECR → App Runner, ECS/Fargate, or plain Docker on EC2).
#
# Multi-stage, so the runtime image carries the standalone server and the Prisma engines rather
# than the toolchain. The seed and the monitoring script are deliberately NOT in the runtime
# image: both are administrative jobs run from a one-off task against the same database, and
# nothing that can delete every table belongs one HTTP handler away from a user.
#
# Build on amd64, or pass --platform linux/amd64. An arm64 image built on an Apple Silicon laptop
# pushes to ECR happily and then fails to start, with a message that does not obviously say why.

# ---- deps -------------------------------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
COPY prisma ./prisma
COPY scripts/ensure-env.mjs ./scripts/ensure-env.mjs
COPY .env.example ./.env.example
RUN pnpm install --frozen-lockfile

# ---- build ------------------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The build only needs a syntactically valid URL to generate the Prisma client; it never connects.
# NODE_ENV is intentionally not "production" here so the boot-time config guard does not fire
# during `next build`, which would fail the image build rather than the deployment.
ENV DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build?schema=public"
RUN pnpm db:pg:prepare \
 && pnpm exec prisma generate --schema prisma/schema.postgres.prisma \
 && pnpm exec next build

# ---- runtime ----------------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# Container storage is ephemeral on App Runner and Fargate, and the mirror is a convenience that
# nothing reads back. Override with a mounted EFS path if you want it.
ENV ADPM_WORKSPACE_DIR=off

COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# Prisma needs the schema and the generated client at runtime.
COPY --from=build /app/prisma/schema.postgres.prisma ./prisma/schema.prisma
COPY --from=build /app/node_modules/.prisma/client ./node_modules/.prisma/client

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
