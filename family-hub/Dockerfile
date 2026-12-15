FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js album-review.js ./
COPY desktop-uploader ./desktop-uploader
COPY public ./public
EXPOSE 3100
CMD ["node", "server.js"]
