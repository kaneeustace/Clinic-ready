# ChartReady TRT container image (build from this folder: docker build -t chartready-trt trt/).
# Data lives in /var/data: attach a PERSISTENT disk/volume there. Without one, every restart starts empty.
#   docker build -t chartready-trt .
#   docker run -p 3000:3000 -v chartready-trt-data:/var/data \
#     -e EHR_ADMIN_EMAIL=you@clinic.com -e EHR_ADMIN_PASSWORD='a-strong-passphrase' chartready-trt
# Demo copy with fictional data (no volume needed):  docker run -p 3000:3000 -e EHR_DEMO=1 chartready-trt
FROM node:22-slim
ENV NODE_ENV=production EHR_DB_PATH=/var/data/ehr.sqlite EHR_BACKUP_DIR=/var/data/backups PORT=3000
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# Only the app itself: no tests, local databases or node_modules from the build machine.
COPY server.js ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p /var/data && chown -R node:node /var/data
# Runs as the unprivileged "node" user that ships with the image. A mounted volume must be writable by it (uid 1000).
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--no-warnings", "server.js"]
