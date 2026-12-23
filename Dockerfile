FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /app
# Keep in step with the local pnpm, which wrote the lockfile.
RUN npm install -g pnpm@11.9.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/domain/package.json packages/domain/
COPY packages/orchestrator/package.json packages/orchestrator/
COPY packages/adapters/package.json packages/adapters/
COPY apps/mock-payer-portal/package.json apps/mock-payer-portal/
COPY apps/mock-terminal/package.json apps/mock-terminal/
COPY apps/worker/package.json apps/worker/
COPY apps/console/package.json apps/console/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build:web && mkdir -p /data/screenshots && chown -R pwuser:pwuser /data
USER pwuser
