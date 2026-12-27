FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js album-review.js family-share.js duplicate-review.js duplicate-worker.js vision-picker.js vision-client.js album-meta.js delete-tombstones.js ./
COPY desktop-uploader ./desktop-uploader
COPY public ./public
COPY drop-relay.js drop-push.js drop-shortcut.js desktop-auth.js ./
COPY share-paths.js ./
EXPOSE 3100
CMD ["node", "server.js"]
