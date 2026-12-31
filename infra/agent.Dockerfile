# Container de cada funcionário: o runner do Lume e os CLIs originais.
FROM node:26-trixie-slim
RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    ca-certificates curl git jq less make patch procps python3 python3-venv ripgrep unzip zip \
  && rm -rf /var/lib/apt/lists/*
RUN npm install --global --no-fund --no-audit @openai/codex@0.180.0 && npm cache clean --force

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
RUN npm ci --ignore-scripts --omit=dev -w apps/agent && npm cache clean --force
COPY packages/contracts packages/contracts
COPY apps/agent apps/agent
COPY infra/claude-settings.json /etc/claude-code/managed-settings.json

# O volume do funcionário é montado em /home/agent e herda este dono.
RUN useradd --uid 10001 --create-home --shell /bin/bash agent
ENV NODE_ENV=production HOME=/home/agent LANG=C.UTF-8 \
  LUME_PROXY_PORT=3128 HTTPS_PROXY=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128 \
  NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1
USER agent
WORKDIR /home/agent
CMD ["node", "/app/apps/agent/runner.ts"]
