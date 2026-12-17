FROM node:20-bookworm-slim

# Install Chromium and minimal runtime dependencies for whatsapp-web.js / Puppeteer
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ca-certificates \
    fonts-liberation \
    dumb-init \
    && rm -rf /var/lib/apt/lists/*

# Tell Puppeteer to use the system Chromium and skip downloading bundled Chrome
ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=256" \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

WORKDIR /app

# Install production dependencies first for better Docker layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application files and apply whatsapp-web.js /login/ route patch
COPY . .
RUN node scripts/patch-wwebjs.js

# Render injects the PORT environment variable at runtime (defaults to 10000)
EXPOSE 10000

# Use dumb-init to properly handle SIGTERM and reap Chromium zombie processes
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "server.js"]
