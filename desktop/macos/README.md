# Mikan Hub macOS Menu-Bar Client (「小橘传书」)

Native macOS 13+ menu-bar app for Mikan Hub's cross-device drop. It's built with **Swift 5.9 / SwiftPM** and uses only Apple system frameworks, with **zero third-party dependencies**:

| Target | Frameworks | Purpose |
| --- | --- | --- |
| `MikanHubCore` | Foundation, Security | Headless logic covered by `swift test`: API contract, PKCE auth, Keychain session, target guard, SSE parsing, atomic download, safe folder ZIP, Finder Quick Action generator |
| `MikanHubApp` | SwiftUI, AppKit, UserNotifications, ServiceManagement, Carbon (hotkey only) | `LSUIElement` menu-bar shell: popover, drag-to-menu-bar, clipboard, notifications, launch at login |

The UI uses the same warm off-white palette as the Web app and desktop sign-in page (`#FAF8F4` light / `#16130F` dark, accent `#EA580C`). It adapts automatically to light and dark appearance. The Web and Android family screens are not touched.

## Layout

```
desktop/macos/
├── Package.swift
├── Resources/Info.plist            # LSUIElement, mikanhub:// URL scheme, document types for Finder / open -b
├── scripts/
│   ├── build-app.sh                # swift build (universal) → MikanHub.app → ad-hoc codesign → zip + sha256
│   ├── verify-app.sh               # plist keys, archs, icon, codesign, zip integrity, 3 s smoke launch
│   └── make-icon.swift             # renders AppIcon.iconset with AppKit (no image assets)
├── Sources/MikanHubCore/
│   ├── Config/                     # AppConfig (non-secret JSON, 0600) + ConfigStore (file / in-memory)
│   ├── Security/                   # SecureRandom, pure-Swift SHA-256, PKCE S256, KeychainStore, SessionVault
│   ├── Http/                       # HTTPTransport (URLSession: no cookie storage, no redirects), CookieJar, APIClient, errors
│   ├── Auth/                       # DesktopAuthClient (/api/desktop/auth/start|poll, /api/family/me, logout)
│   ├── Drop/                       # DropClient, parser, TargetSelectionGuard + grouping + SendPlanner,
│   │                               # NotifiedLedger, IncomingFilter, SSEParser, AtomicDownloader, DropSyncEngine
│   ├── Packaging/                  # ZipWriter (UTF-8 names, Deflate/Store, CRC-32) + FolderArchiver
│   └── Integration/                # QuickActionGenerator (.workflow) + LaunchRouter (files / deep links / CLI)
├── Sources/MikanHubApp/            # AppDelegate, AppModel, SwiftUI views, system services
└── Tests/MikanHubCoreTests/        # XCTest with an in-memory transport (no network, no server)
```

## Server contract (verified against `family-hub/desktop-auth.js` and `family-hub/drop-relay.js`)

| Step | Request | Notes |
| --- | --- | --- |
| Start sign-in | `POST /api/desktop/auth/start` `{ deviceName, platform: "mac", codeChallenge, codeChallengeMethod: "S256" }` | → `201 { pairId, authorizeUrl, expiresAt (ms), pollIntervalMs }`; `authorizeUrl` must be same-origin http(s) before it is opened |
| Poll | `POST /api/desktop/auth/poll` `{ pairId, codeVerifier }` | → `{ status: pending \| approved \| denied \| expired }`; `approved` carries `Set-Cookie: access_token=…` once plus `user { id, name, email }`. Unknown status or a missing cookie never signs in |
| Session check / logout | `GET /api/family/me`; `POST /api/desktop/auth/logout` (404 → `/api/auth/logout`) | Local Keychain item is always deleted; a deletion failure is reported, never hidden |
| Register | `POST /api/drop/devices/register` `{ deviceId, deviceName, platform: "mac" }` | `deviceId` = 32 hex chars (`^[A-Za-z0-9_-]{16,64}$`) |
| Directory | `GET /api/drop/devices?device=<this>` | Query key is **`device`** (not `deviceId`) |
| Inbox catch-up | `GET /api/drop/items?device=<this>&direction=incoming&limit=50` | First run only sets a baseline (no burst of old notifications) |
| Send | `POST /api/drop/items` JSON `{ fromDeviceId, toDeviceId?, toUserId?, text }` or multipart (`fromDeviceId`, target fields, `filename`, then the single `file` part with `filename*=UTF-8''…`) | Device target sends `toDeviceId` + `toUserId`; family member sends only `toUserId` |
| Download / delete | `GET /api/drop/items/:id/file?download=1`, `DELETE /api/drop/items/:id` | IDs validated as `^[a-f0-9]{32}$` before any request |
| Live events | `GET /api/drop/events?deviceId=<this>` (SSE) | `ready`, `drop`, `delete`, `devices`, `device_removed`, `: ping`; exponential backoff with a catch-up before each reconnect; stops on 401 or `device_removed` |

The session cookie is attached manually only to the configured origin, so it never follows redirects and never goes to another host. It lives in the Keychain (`kSecClassGenericPassword`, `AfterFirstUnlockThisDeviceOnly`) and is bound to the server URL. `config.json` holds no secrets.

## Safety rails (no silent degradation)

- **Target guard**: same composite identity rules as Windows `TargetSelectionGuard`. A vanished device or member shows a warning and requires an explicit choice. Dropping onto the menu-bar icon sends directly only if the remembered target is still valid in a directory refreshed within the last 2 minutes.
- **Folder ZIP**: junk (`.DS_Store`, `__MACOSX`, `._*`, `Thumbs.db`) is skipped and counted. Symlinks (escaping or internal), unsafe names (backslash, control characters, `..`), FIFOs/devices, unreadable files or folders, more than 1,000 files, depth over 32, raw size over 50 MB or archive size over 50 MB each stop with a specific message. Temporary archives live under `$TMPDIR/mikanhub-pack-*`, are removed after every send, and stale ones are purged at launch. Deflate output is decompressed and CRC-checked before it is written. If that check fails, the entry falls back to Store.
- **Download**: `.part` inside the target folder, then a dual length check (Content-Length and item size), then an exclusive rename (`renamex_np(RENAME_EXCL)`), so nothing is ever overwritten and `name (1).ext` is used on collisions. Names are NFC, single-segment and never hidden; any failure removes the partial file.
- **Deep links**: `mikanhub://open` and `mikanhub://clipboard` only. Files come from Finder, drag & drop or `open -b`, never from URL parameters.
- **Finder Quick Action**: a Run Shell Script service that accepts only absolute paths and runs `open -b '<bundle id>' "$@"` (the bundle ID is validated, so nothing can be injected). Uninstall refuses to delete a same-named workflow it did not create.

## Build, test, package

```bash
# Unit tests (macOS; CI runs them on macos-14)
swift test --package-path desktop/macos

# MikanHub.app + MikanHub-macOS-<version>.zip (+ .sha256) in desktop/macos/dist/
MIKANHUB_VERSION=0.1.0 bash desktop/macos/scripts/build-app.sh
bash desktop/macos/scripts/verify-app.sh
```

`build-app.sh` builds a universal (arm64 + x86_64) binary by default. If that fails it stops with an error instead of shipping a single-architecture app; use `MIKANHUB_UNIVERSAL=0` to opt out explicitly. Bundle ID defaults to `org.mikanhub.mac` (`MIKANHUB_BUNDLE_ID` to override). The app is **ad-hoc signed only**; see the main README for the one-time Gatekeeper "Open" or `xattr -dr com.apple.quarantine` step.

CI: [`.github/workflows/macos-client.yml`](../../.github/workflows/macos-client.yml) runs only when `desktop/macos/**` or the workflow itself changes. It also runs on `workflow_dispatch` and attaches the zip to published Releases.
