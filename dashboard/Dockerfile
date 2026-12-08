# docker build -t ci-cache-dashboard dashboard
# docker run --rm -p 4280:4280 -e CI_CACHE_URL -e CI_CACHE_STATS_KEY -v ci-cache-dashboard:/app/data ci-cache-dashboard
# docker run --rm -p 4280:4280 -e DEMO_MODE=1 ci-cache-dashboard

FROM node:24-slim AS build
WORKDIR /app
# The pnpm that package.json pins (packageManager) and pnpm-lock.yaml records.
RUN npm install -g pnpm@12.15.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:24-slim
WORKDIR /app
# The container is the boundary: listen on every interface inside it.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4280
RUN npm install -g pnpm@12.15.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile --prod && mkdir -p data && chown node:node data
COPY server ./server
COPY --from=build /app/dist ./dist
USER node
VOLUME /app/data
EXPOSE 4280
CMD ["node", "server/index.ts"]
