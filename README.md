# Orange Hub

[![CI](https://github.com/Wang-Ariel/orange-hub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Wang-Ariel/orange-hub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Self-hosted private file sharing, hosted web pages, optional cloud photo album (Immich), and companion Android app.

## Architecture

- **Core Stack (`docker-compose.yml`)**:
  - **Caddy (`caddy:2-alpine`)**: Automatic HTTPS with three-layer extensible routing (`Caddyfile` + `caddy-site-addons/*.caddy` + `caddy-conf.d/*.caddy`).
  - **Pingvin Share (`patches/pingvin/Dockerfile.pingvin`)**: Pinned upstream image with build-time OIDC, avatar, branding, and upload-attempt patches.
  - **Orange Hub Portal (`family-hub/`)**: Node/Express + SQLite web portal with tiered visibility (`private` / `family` / `public`), Web Push + SSE notifications, optional Immich proxy & smart album recommendations, and verified Android in-app APK updater.
- **Optional Immich Stack (`immich/docker-compose.yml`)**: Enable with `ENABLE_IMMICH=true` and `caddy/templates/immich.caddy.template`.
- **Optional Hosted Web Artifacts (`/a/*`)**: Enable with `ENABLE_ARTIFACT_HOST=true` and `caddy/templates/artifact-host.caddy.template` (explicitly returns `404` when disabled so requests never fall through to Pingvin).
- **Android Companion App (`android/`)**: Parameterized Gradle build (`ANDROID_APPLICATION_ID`, `HUB_BASE_HOST`, `PHOTOS_BASE_HOST`, `ENABLE_IMMICH`, `MOBILE_URL_SCHEME`, `NOTIFICATION_URI_SCHEME`) with origin-bound `WebViewCompat` bridge, `WorkManager` Immich photo backup, self-hosted SSE/poll notifications, and verified in-app APK updater.

## Quick Start (Core Stack)

1. Clone this repository (`v0.1.0`) onto a Linux host with Docker Engine & Docker Compose v2 and a domain pointing to the host (`80/443` open):
   ```bash
   git clone --branch v0.1.0 https://github.com/Wang-Ariel/orange-hub.git /opt/orange-hub
   cd /opt/orange-hub
   cp .env.example .env && chmod 600 .env
   ```
2. Edit `.env` and fill the 3 required core values (`APP_DOMAIN`, `APP_URL`, `ACME_EMAIL`). Keep `ENABLE_IMMICH=false` and `ENABLE_ARTIFACT_HOST=false` for the minimal 3-container core setup.
3. Prepare runtime directories and start:
   ```bash
   mkdir -p caddy-conf.d caddy-site-addons data/{caddy/data,caddy/config,pingvin/data,pingvin/images,family-hub}
   docker compose up -d --build
   ```
4. Visit `https://<APP_DOMAIN>/auth/signUp` to register the first user — Pingvin Share automatically grants administrator privileges to the initial account and guides you into admin onboarding. Afterward, configure OIDC providers and instance settings in `https://<APP_DOMAIN>/admin`, then open `https://<APP_DOMAIN>/`.

## Enabling Optional Modules

### Immich Cloud Photos (`ENABLE_IMMICH=true`)
1. Copy `immich/.env.example` to `immich/.env` (`chmod 600`), set a strong `DB_PASSWORD`, `UPLOAD_LOCATION`, and `DB_DATA_LOCATION`.
2. In root `.env`, set `ENABLE_IMMICH=true`, `PHOTOS_DOMAIN=photos.example.com`, and `PHOTOS_PUBLIC_URL=https://photos.example.com`.
3. Copy `caddy/templates/immich.caddy.template` to `caddy-conf.d/immich.caddy`, start Immich, and recreate `family-hub` and `caddy`:
   ```bash
   cp caddy/templates/immich.caddy.template caddy-conf.d/immich.caddy
   docker compose --env-file immich/.env -f immich/docker-compose.yml up -d
   docker compose up -d --force-recreate family-hub caddy
   ```

### Backups
- Generic local backup: `scripts/backup-local.sh` (SQLite online backup, optional Immich `pg_dumpall`, and config/Caddy fragment archive).
- Optional Azure helpers: `contrib/azure/` (`setup-azure-infra.sh`, `backup-to-blob.py`, `invite-entra-member.sh`).

## CI, Testing & Optional Auto-CD (`.github/workflows/ci.yml`)

- **Community CI (Zero Secrets Required)**:
  - **Gate 1–2**: Syntax checks, community privacy guard (`scripts/privacy-guard.mjs`), Pingvin patch transformation & contract checks, Web <-> Android bridge contract, Caddy three-layer contract.
  - **Gate 3**: Real Express + temp SQLite API integration suite (`tests/api-integration.mjs`).
  - **Gate 4**: Headless Chromium Playwright E2E at Mobile `390x844` and Desktop `1280x800` (`tests/e2e-layout.mjs`).
  - **Gate 5**: Android Gradle unit tests & Debug APK compile (`testDebugUnitTest assembleDebug`).
- **Local Verification**: Run `bash scripts/ci-local.sh`.
- **Optional Auto-CD**: Disabled by default (`vars.ENABLE_AUTO_CD == 'true'` required). When enabled on a configured deployment host, `scripts/ci-deploy-to-vm.py` deploys via pinned SSH host keys (`VM_SSH_KEY`, `VM_SSH_KNOWN_HOSTS`) under a host-side exclusive lock with candidate validation, rollback, and **Gate 6** live smoke verification (`scripts/smoke-test.sh`).
- **Android Release Signing & Version Offset**: Keep release signing keystores exclusively on your build/deploy host (e.g. `<deploy-dir>/android-build/<android-release.jks>`) and never commit them or place them in CI Secrets. Public defaults start at `v0.1.0` (`baseVersionCode = 1`); existing private deployments that need monotonic Android `versionCode` continuity across upgrades can set `ANDROID_VERSION_CODE_OFFSET=<N>` (or `ANDROID_VERSION_CODE_OVERRIDE=<N>`) in the build host's `.keystore-v2.env` or build environment.

## Engineering Rules

1. Always validate changes locally with `bash scripts/ci-local.sh` before pushing.
2. Evaluate both Web (`family-hub/`) and Android (`android/`) surfaces for cross-cutting changes.
3. Keep UI copy concise and accessible (`DESIGN_GUIDELINES.md`).

## License & Third-Party Notices

Orange Hub is released under the [MIT License](LICENSE).

This stack integrates upstream open-source projects via their official container images and build-time patches; their respective licenses continue to apply to those upstream components:
- [Pingvin Share](https://github.com/stonith404/pingvin-share) (BSD-2-Clause)
- [Caddy](https://github.com/caddyserver/caddy) (Apache-2.0)
- [Immich](https://github.com/immich-app/immich) (optional module, AGPL-3.0)
