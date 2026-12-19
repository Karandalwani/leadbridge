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

EXPOSE 4000

CMD ["node", "dist/index.js"]
