# MCP Bridge container image (stdio MCP server).
# Build:  docker build -t mcp-bridge .
# Run:    docker run -i --rm mcp-bridge
# Mount your own data read-only, e.g.:
#   docker run -i --rm -v "$HOME/Documents/MyBusiness:/data:ro" -e MCP_FILES_ROOT=/data mcp-bridge

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Skip the "prepare" build here; sources are copied and built below.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production \
    MCP_STATE_DIR=/data/state
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY demo-data ./demo-data
COPY LICENSE README.md ./
# Writable state (drafts, local calendar events) outside the app folder; runs as the unprivileged "node" user.
RUN mkdir -p /data/state && chown -R node:node /data
USER node
ENTRYPOINT ["node", "dist/index.js"]
