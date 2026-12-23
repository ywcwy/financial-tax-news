FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm ci --omit=dev \
  && npx playwright install --with-deps chromium \
  && mkdir /data /app/output \
  && chown -R node:node /data /app/output /ms-playwright
COPY src/ ./src/
COPY search-sources.json ./
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/data
USER node
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts"]
