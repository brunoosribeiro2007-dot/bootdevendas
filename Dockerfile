# syntax=docker/dockerfile:1

# ==============================================================================
# STAGE 1: BUILDER (instala dependências de produção e compila módulos nativos)
# ==============================================================================
FROM node:20-bookworm-slim AS builder

WORKDIR /build

# Ferramentas de compilação ficam restritas apenas ao stage de build
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Prepara diretórios graváveis isolados para o usuário nonroot (UID 65532)
RUN mkdir -p /runtime-dirs/.baileys_auth /runtime-dirs/logs /runtime-dirs/data && \
    chmod 700 /runtime-dirs/.baileys_auth /runtime-dirs/logs /runtime-dirs/data

# ==============================================================================
# STAGE 2: RUNTIME DISTROLESS (sem shell, sem apt, sem npm, sem compiladores)
# Nota: em CI/produção com acesso ao registry, fixe o digest SHA256 da imagem base:
#   FROM gcr.io/distroless/nodejs20-debian12@sha256:<digest>
# ==============================================================================
FROM gcr.io/distroless/nodejs20-debian12

LABEL org.opencontainers.image.title="ml-affiliate-automation" \
      org.opencontainers.image.description="Automated Multi-Niche WhatsApp Affiliate Bot"

WORKDIR /usr/src/app

ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/usr/src/app/data/database.sqlite

# Código e dependências pertencem ao root (somente leitura para nonroot em runtime)
COPY --from=builder --chown=root:root /build/package.json ./package.json
COPY --from=builder --chown=root:root /build/node_modules ./node_modules
COPY --chown=root:root src ./src
COPY --chown=root:root scripts ./scripts
COPY --chown=root:root assets ./assets

# Diretórios de estado graváveis pertencem exclusivamente ao usuário nonroot (65532)
COPY --from=builder --chown=65532:65532 /runtime-dirs/ ./

USER 65532:65532

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Entrypoint da imagem distroless nodejs20 já é /nodejs/bin/node
CMD ["--max-old-space-size=450", "--expose-gc", "src/server.js"]
