# Smart Thermostat agent: the LangGraph agent and its MCP server (started by the agent over stdio).

FROM node:26-slim AS build
# better-sqlite3 (the LangGraph checkpointer) falls back to compiling if no prebuilt binary fits.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json .npmrc tsconfig.base.json ./
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/agent/package.json packages/agent/
RUN npm ci
COPY packages/mcp-server/tsconfig.json packages/mcp-server/
COPY packages/mcp-server/src packages/mcp-server/src
COPY packages/agent/tsconfig.json packages/agent/
COPY packages/agent/src packages/agent/src
RUN npm run build && npm prune --omit=dev

FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules node_modules
COPY --from=build --chown=node:node /app/packages/mcp-server/package.json packages/mcp-server/
COPY --from=build --chown=node:node /app/packages/mcp-server/dist packages/mcp-server/dist
COPY --from=build --chown=node:node /app/packages/agent/package.json packages/agent/
COPY --from=build --chown=node:node /app/packages/agent/dist packages/agent/dist
# data/ holds the checkpoint database, the location cache and the decision log (a volume).
# config/config.json is mounted at run time: it holds the home's postal code.
RUN mkdir -p data config && chown node:node data config
USER node
CMD ["node", "packages/agent/dist/index.js"]
