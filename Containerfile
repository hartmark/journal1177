FROM docker.io/library/node:26-trixie-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright NODE_ENV=production JOURNAL_DIR=/data HOST=0.0.0.0
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npx playwright install --with-deps --only-shell chromium \
 && rm -rf /root/.npm /var/lib/apt/lists/*
COPY src ./src
COPY public ./public
USER node
EXPOSE 8080
CMD ["node", "src/main.mjs"]
