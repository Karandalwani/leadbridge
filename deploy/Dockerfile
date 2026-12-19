FROM node:24-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY services/backend-relay/package.json ./services/backend-relay/package.json
COPY apps/desktop/package.json ./apps/desktop/package.json

RUN npm ci --workspace=services/backend-relay --include-workspace-root

COPY services/backend-relay ./services/backend-relay
RUN npm run build --workspace=services/backend-relay

FROM node:24-slim AS runtime
WORKDIR /app/services/backend-relay
ENV NODE_ENV=production

COPY --from=build /app/package.json /app/package.json
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/services/backend-relay/package.json ./package.json
COPY --from=build /app/services/backend-relay/dist ./dist
COPY --from=build /app/services/backend-relay/public ./public

VOLUME ["/data"]
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
