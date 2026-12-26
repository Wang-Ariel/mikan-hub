# Optional CPU build; build from the repository root with the adjacent ignore file.
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv libgomp1 && python3 -m venv /opt/pet-env
COPY contrib/pet-review/requirements.txt /opt/pet-review/
RUN /opt/pet-env/bin/pip install --no-cache-dir --only-binary=:all: -r /opt/pet-review/requirements.txt
COPY family-hub/package.json family-hub/package-lock.json ./
RUN npm ci --omit=dev
COPY family-hub/server.js family-hub/album-review.js family-hub/family-share.js family-hub/duplicate-review.js family-hub/duplicate-worker.js family-hub/vision-picker.js family-hub/vision-client.js family-hub/album-meta.js family-hub/delete-tombstones.js ./
COPY family-hub/desktop-uploader ./desktop-uploader
COPY family-hub/public ./public
COPY family-hub/drop-relay.js family-hub/drop-push.js family-hub/drop-shortcut.js family-hub/desktop-auth.js ./
COPY family-hub/share-paths.js ./
COPY contrib/pet-review/worker.py contrib/pet-review/recognition.py contrib/pet-review/features.py /opt/pet-review/
ENV PET_PYTHON=/opt/pet-env/bin/python PET_REVIEW_DIR=/opt/pet-review PET_MODEL_DIR=/models
EXPOSE 3100
CMD ["node", "server.js"]
