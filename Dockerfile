FROM oven/bun:1.4.4-alpine AS base

WORKDIR /app

# Refresh the Alpine snapshot carried by the Bun image, then keep both platform healthcheck clients
# (curl for the platform probe, wget for the HEALTHCHECK below) and the privilege-drop helper.
# Everything here changes only when the base image or these packages change, so it comes before any
# layer that depends on the source.
RUN apk upgrade --no-cache \
  && apk add --no-cache curl su-exec

# The release workflow stamps the tag into package.json's "version", which would change the input of
# `bun install` on every release. The install stages read this copy instead, with the version pinned,
# so they only rerun when a dependency changes. It also drops the `prepare` script (husky).
FROM oven/bun:1.4.4-alpine AS manifest
WORKDIR /app
COPY package.json bun.lock ./
RUN bun -e 'const f = Bun.file("package.json"); const p = await f.json(); p.version = "0.0.0"; delete p.scripts?.prepare; await Bun.write("package.json", `${JSON.stringify(p, null, 2)}\n`);'

# All dependencies, for prisma generate and the frontend build.
FROM base AS deps
COPY --from=manifest /app/package.json /app/bun.lock ./
RUN HUSKY=0 bun install --frozen-lockfile

# Only what the runtime imports. Peer auto-installation pulls the legacy `langchain` compatibility
# package even though the integration imports `@langchain/core` directly; omitting peers keeps that
# unused vulnerable tree, TypeScript, esbuild and other build-only packages out of the final image.
FROM base AS runtime-dependencies
COPY --from=manifest /app/package.json /app/bun.lock ./
RUN bun install --frozen-lockfile --production --omit peer --ignore-scripts

FROM deps AS build

COPY . .

ARG BUN_PUBLIC_CDN_URL=""
ENV BUN_PUBLIC_CDN_URL=$BUN_PUBLIC_CDN_URL

# @edition-arg — default "full" for self-hosted; only the open-source distribution sets "free".
ARG BUN_PUBLIC_EDITION="full"
ENV BUN_PUBLIC_EDITION=$BUN_PUBLIC_EDITION

# Generate the Prisma client without persisting a dummy connection string, then build the frontend.
RUN DATABASE_URL="postgres://postgres:***@localhost:5432/dummy" bun prisma generate
RUN bun run build

# NOTE: We intentionally do NOT use `bun build --compile` here (Bun heap-corruption segfault with
# `@elysiajs/static`); the interpreted source (`bun src/index.ts`) is immune. See
# docs/bun-compile-segfault.md.
FROM base AS runtime

ENV NODE_ENV=production \
  HOME=/home/bun

ARG SOURCE_COMMIT
LABEL org.opencontainers.image.revision=$SOURCE_COMMIT

ARG BUN_PUBLIC_CDN_URL=""
ENV BUN_PUBLIC_CDN_URL=$BUN_PUBLIC_CDN_URL

# @edition-arg — default "full" for self-hosted; only the open-source distribution sets "free".
ARG BUN_PUBLIC_EDITION="full"
ENV BUN_PUBLIC_EDITION=$BUN_PUBLIC_EDITION

COPY --from=runtime-dependencies --chown=bun:bun /app/node_modules ./node_modules
COPY --from=build --chown=bun:bun /app/package.json ./package.json
COPY --from=build --chown=bun:bun /app/tsconfig.json ./tsconfig.json
COPY --from=build --chown=bun:bun /app/prisma.config.ts ./prisma.config.ts
COPY --from=build --chown=bun:bun /app/prisma ./prisma
COPY --from=build --chown=bun:bun /app/generated ./generated
COPY --from=build --chown=bun:bun /app/dist ./dist
COPY --from=build --chown=bun:bun /app/src ./src
COPY --from=build --chown=bun:bun /app/scripts/db-bootstrap.ts ./scripts/db-bootstrap.ts
COPY --from=build --chown=bun:bun /app/scripts/db-boot.ts ./scripts/db-boot.ts
COPY --from=build --chown=bun:bun /app/scripts/runtime-dependency-check.ts ./scripts/runtime-dependency-check.ts
COPY --from=build /app/scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN test "$(printf '%s' "$SOURCE_COMMIT" | wc -c)" -eq 40 \
  && printf '%s' "$SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$' \
  && printf '%s' "$SOURCE_COMMIT" > /app/.git_sha \
  && chown bun:bun /app/.git_sha

# Import and exercise the real production app with only the pruned runtime dependency tree. This
# catches required peers omitted by `--omit peer` while also pinning the build-only exclusions.
RUN su-exec bun:bun bun run check:runtime-deps

# stdio MCP launchers (gated by MCP_STDIO_ENABLED). `bunx` is native to the Bun base image; `uvx`
# runs Python MCP servers. Install CPython under the runtime user's HOME because the MCP transport
# forwards HOME/PATH but intentionally does not forward arbitrary UV_* variables. NOTE: musl Python
# builds are x86_64-only today. Pin uv by digest.
COPY --from=ghcr.io/astral-sh/uv:0.11.26@sha256:3d868e555f8f1dbc324afa005066cd11e1053fc4743b9808ca8025283e65efa5 /uv /uvx /usr/local/bin/
RUN HOME=/home/bun uv python install 3.12 \
  && mkdir -p /app/logs /app/storage /app/data \
  && chown -R bun:bun /home/bun /app/logs /app/storage /app/data \
  && chmod 0755 /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000

# Container healthcheck on /api/health using wget (always present in the bun:alpine image).
HEALTHCHECK --interval=15s --timeout=5s --start-period=45s --retries=5 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/api/health || exit 1

# The entrypoint repairs ownership on existing named volumes, then drops to bun before migrations or
# application code run. This preserves upgrades from older images that wrote the volume as root.
ENTRYPOINT ["docker-entrypoint.sh"]

# Default boot: scripts/db-boot.ts runs db-bootstrap and `prisma migrate deploy`, waiting up to
# DB_BOOT_WAIT_MS for a database that is not reachable yet. Requires MIGRATION_DATABASE_URL
# (superuser) + DATABASE_URL (runtime role). Orchestrators may override this command.
CMD ["sh", "-c", "bun scripts/db-boot.ts && exec bun src/index.ts"]
