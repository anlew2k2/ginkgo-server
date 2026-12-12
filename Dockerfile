# ginkgo-server image: Node runs the TypeScript sources directly (type stripping), so there is no build step.
FROM node:24.24.0-alpine3.25
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile && pnpm store prune
COPY src ./src
COPY migrations ./migrations
COPY scripts/migrate.ts ./scripts/migrate.ts
ENV NODE_ENV=production PORT=3000
USER node
EXPOSE 3000
CMD ["node", "src/dev.ts"]
