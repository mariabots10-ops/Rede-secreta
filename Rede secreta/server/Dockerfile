FROM node:20-bookworm-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

COPY server/package*.json ./
RUN npm ci --include=dev

COPY server/ ./
COPY web/ /web/

RUN npm run build:web

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "src/server.js"]
