# Build context: repository root (uses the root npm workspace lockfile).
FROM node:24-alpine AS build
WORKDIR /app
# mongodb-memory-server is a test-only dependency; do not download a Mongo binary into the image.
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci -w api
COPY api api
RUN npm run build -w api

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production MONGOMS_DISABLE_POSTINSTALL=1
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci -w api --omit=dev && npm cache clean --force
COPY --from=build /app/api/dist api/dist
RUN mkdir -p /data/storage && chown -R node:node /data/storage
USER node
WORKDIR /app/api
EXPOSE 4000
CMD ["node", "dist/server.js"]
