# Imagem dos três serviços do Lume: api, broker e egress. O Compose escolhe qual iniciar.
FROM node:26-trixie-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/admin/package.json apps/admin/
COPY apps/agent/package.json apps/agent/
COPY apps/api/package.json apps/api/
COPY apps/broker/package.json apps/broker/
COPY apps/desktop/package.json apps/desktop/
COPY apps/egress/package.json apps/egress/
COPY apps/ui/package.json apps/ui/
COPY packages/contracts/package.json packages/contracts/

FROM base AS admin
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY packages/contracts packages/contracts
COPY apps/ui apps/ui
COPY apps/admin apps/admin
RUN npm run build:admin

FROM base
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
RUN npm ci --ignore-scripts --omit=dev -w apps/api && npm cache clean --force
COPY packages/contracts packages/contracts
COPY apps/api apps/api
COPY apps/broker apps/broker
COPY apps/egress apps/egress
COPY --from=admin /app/apps/admin/dist apps/admin/dist
# Um volume novo herda este dono, então a api e o egress conseguem gravar os sockets.
RUN install -d -o node -g node /run/lume-sockets
USER node
EXPOSE 8080
CMD ["node", "apps/api/main.ts"]
