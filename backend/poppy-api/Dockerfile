# Poppy API (Node). Build from the repository root so the web pages can be copied in:
#   docker build -f backend/poppy-api/Dockerfile .
FROM node:22.11.0-slim
ENV NODE_ENV=development HOST=0.0.0.0 PORT=3100 FRONTEND_DIR=/app/frontend DB_PATH=/data/poppy.sqlite
WORKDIR /app
COPY backend/poppy-api/package.json backend/poppy-api/package-lock.json ./
RUN npm ci --omit=dev
COPY backend/poppy-api/src ./src
COPY frontend/poppy-web ./frontend
RUN mkdir -p /data /app/data && chown -R node:node /data /app/data
USER node
EXPOSE 3100
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:3100/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
