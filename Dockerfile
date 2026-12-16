# syntax=docker/dockerfile:1

# Shared base: Node 26 (LTS) and pnpm. Node 26 no longer ships Corepack, so pnpm comes from npm.
FROM node:26.15.0-alpine3.25 AS base
RUN npm install --global pnpm@12.29.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Compile TypeScript with the full dependency set.
FROM base AS build
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# Runtime dependencies only.
FROM base AS deps
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile --prod

# The image that runs: no pnpm, no compiler, no dev dependencies, not root.
FROM node:26.15.0-alpine3.25
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY public ./public
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
