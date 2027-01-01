# Mikan Hub macOS Menu-Bar Client (「小橘传书」)

Native macOS 13+ menu-bar app for Mikan Hub's cross-device drop. It's built with **Swift 5.9 / SwiftPM** and uses only Apple system frameworks, with **zero third-party dependencies**:

| Target | Frameworks | Purpose |
| --- | --- | --- |
| `MikanHubCore` | Foundation, Security | Headless logic covered by `swift test`: API contract, PKCE auth, Keychain session, target guard, SSE parsing, atomic download, safe folder ZIP, Finder Quick Action generator, and the main-window decisions (`WebShell/`: cookie bridge, navigation / download routing, launch plan, activation policy, failure presentation) |
| `MikanHubApp` | SwiftUI, AppKit, WebKit, UserNotifications, ServiceManagement, Carbon (hotkey only) | `LSUIElement` menu-bar shell: popover, drag-to-menu-bar, clipboard, notifications, launch at login, and the WKWebView main window |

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
│   ├── Integration/                # QuickActionGenerator (.workflow) + LaunchRouter (files / deep links / CLI)
│   └── WebShell/                   # WebCookieBridge, WebNavigationPolicy, WebShellRouting + WebShellLaunch,
│                                   # WebShellDownloadPlanner, WebShellAvailability, MainWindowActivationPolicy
├── Sources/MikanHubApp/            # AppDelegate, AppModel, SwiftUI views, system services,
│                                   # MainWindow/ (MainWindowController: NSWindow + WKWebView, MainMenuBuilder)
└── Tests/MikanHubCoreTests/        # XCTest with an in-memory transport (no network, no server)
```

## Server contract (verified against `family-hub/desktop-auth.js` and `family-hub/drop-relay.js`)

| Step | Request | Notes |
| --- | --- | --- |
| Start sign-in | `POST /api/desktop/auth/start` `{ deviceName, platform: "mac", codeChallenge, codeChallengeMethod: "S256" }` | → `201 { pairId, authorizeUrl, expiresAt (ms), pollIntervalMs }`; `authorizeUrl` must be same-origin http(s) before it is opened |
| Poll | `POST /api/desktop/auth/poll` `{ pairId, codeVerifier }` | → `{ status: pending \| approved \| denied \| expired }`; `approved` carries `Set-Cookie: access_token=…` once plus `user { id, name, email }`. Unknown status or a missing cookie never signs in |
| Session check / logout | `GET /api/family/me`; `POST /api/desktop/auth/logout` (404 → `/api/auth/logout`) | The local Keychain item is deleted first, compare-and-clear: only if it is still that login, and a failure is reported. The server revoke then runs with a pinned snapshot of the old session, so it can never touch a newer login |
| Register | `POST /api/drop/devices/register` `{ deviceId, deviceName, platform: "mac" }` | `deviceId` = 32 hex chars (`^[A-Za-z0-9_-]{16,64}$`). Only after an explicit browser authorization; a cold-start session restore just checks `myDevices` and never re-creates a removed device |
| Directory | `GET /api/drop/devices?device=<this>` | Query key is **`device`** (not `deviceId`) |
| Inbox catch-up | `GET /api/drop/items?device=<this>&direction=incoming&limit=200` | Runs only after the SSE `ready` event, de-duplicated by ID against live events. Hitting 200 items raises an explicit truncation notice. The first run only sets a baseline (no burst of old notifications) |
| Send | `POST /api/drop/items` JSON `{ fromDeviceId, toDeviceId?, toUserId?, text }` or multipart (`fromDeviceId`, target fields, `filename`, then the single `file` part with `filename*=UTF-8''…`) | Device target sends `toDeviceId` + `toUserId`; family member sends only `toUserId` |
| Download / delete | `GET /api/drop/items/:id/file?download=1`, `DELETE /api/drop/items/:id` | IDs validated as `^[a-f0-9]{32}$` before any request |
| Live events | `GET /api/drop/events?deviceId=<this>` (SSE) | `ready`, `drop`, `delete`, `devices`, `device_removed`, `: ping`. Exponential backoff; every reconnect re-subscribes, then catches up after `ready`. Stops on 401 (including a 401 during auto-download), on `device_removed`, or on `404 device_not_registered`; the latter two persist `deviceDisabled` |

The session cookie is attached manually only to the configured origin, so it never follows redirects and never goes to another host. Only the HttpOnly `access_token` from the approved poll is stored, and only if it is unexpired and scoped to the server the authorization started on. It is bound to that server URL, and `config.json` holds no secrets.

**Keychain protection level.** The session is a generic-password item (`kSecClassGenericPassword`) in the classic file-based *login* Keychain. `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` mainly prevents migration or sync to other devices; on the classic Keychain it is not a hard access-control gate. Protection comes from the login Keychain's encryption and the item's ACL. The data-protection Keychain needs a Developer ID signature and entitlements, which an ad-hoc build cannot have. Rebuilding or updating the app changes its code identity, so macOS may ask once whether MikanHub may read the saved session. Errors that mean "no usable Keychain in this environment" (`errSecInteractionNotAllowed`, `errSecMissingEntitlement`, `errSecNotAvailable`, `errSecNoSuchKeychain`, `errSecNoDefaultKeychain`) are reported separately from genuine read/write failures.

## Main window (WKWebView)

The popover has an 「打开 Mikan Hub」 entry while signed in; reopening the app (Finder double-click, Dock icon) also shows the window. It is an `NSWindow` titled "Mikan Hub" with a `WKWebView`, built only from system frameworks (the `MikanHubApp` target links `WebKit`; no package dependencies were added). Light and dark appearance follow the system; nothing forces an appearance.

- **No second sign-in**: the web view uses `WKWebsiteDataStore.nonPersistent()`. Before the first load, `WebShellLaunch.prepare` picks the unexpired session cookies that match the server origin, and each one is `await`ed into `httpCookieStore.setCookie(_:)`. The cookies are then read back, and the load starts only if they match the Keychain session exactly (scope, HttpOnly, Secure, value). If the session belongs to another server, no cookie can be injected, a cookie cannot be built or the read-back differs, the window shows an explicit sheet instead of a login page.
- **Same-origin only**: `WebShellRouting` decides every navigation action and response. The server origin (and its `blob:` URLs) loads in the window. Origins are compared as WebKit does: scheme and host are case-insensitive and default ports are normalized, but a trailing-dot host (`mikanhub.local.`) is a different origin. Cross-origin main-frame links are cancelled and opened with `NSWorkspace.shared.open`. Cross-origin subframes and other schemes are cancelled. `target=_blank` / `window.open` requests go through `createWebViewWith` with the same rules and never create a second web view.
- **Native 小橘传书 instead of `/drop`**: the web drop page would generate and register a second device for this Mac in the temporary web storage (again after every restart) and list this Mac as a target. Same-origin navigations and new-window requests to `<server path>/drop` are therefore cancelled and open the menu-bar popover instead. No Web or server code changes.
- **One session, both sides**: a `WKHTTPCookieStoreObserver` (debounced 0.8 s, reads that were superseded while suspended are dropped) reads `allCookies()` and hands it to `WebCookieBridge.reconcile`. It only accepts a cookie with the exact scope of the stored session cookie (domain, host-only, path) that keeps HttpOnly and Secure and has a value. A widened scope, a downgrade, an empty value or two visible copies is rejected with a notice and never written back, and third-party cookies are ignored. Before a renewal is saved, `GET /api/family/me` with the new cookie must confirm the same user. It is then written with `SessionVault.replaceCookies(ifMatching:)`, so it can never overwrite a newer login, and the native send / download / SSE clients are rebound to the new credentials. A 401 only ends the session if the failing request used the current credentials. A different account in the web view signs the menu bar out and asks to re-authorize. A sign-out inside the web view clears the Keychain session, returns the menu bar to the signed-out state and closes the window. Quitting while the window exists first flushes the pending sync (bounded wait) and asks before quitting if it cannot be confirmed. Signing out from the menu bar (or a 401, or re-authorizing) clears the web data store and closes the window.
- **Downloads and uploads**: `shouldPerformDownload`, `Content-Disposition: attachment` and MIME types the view cannot show become `WKDownload`s. Each one is written into its own private staging directory on the same volume (`WebShellDownloadStaging`). When it finishes, the file is moved into the download folder that was configured when the download started, with an exclusive rename that never overwrites and numbers conflicts. The finished file can be shown in Finder. A failed or cancelled download only removes its own staging directory. File inputs open an `NSOpenPanel` (files always; folders and multiple selection as the page asks).
- **Dock and menu bar**: `MainWindowActivationPolicy` drives the app. Showing the window switches to `.regular` (Dock icon, plus a minimal App / Edit / Window menu so ⌘C, ⌘V, ⌘A and ⌘Z work in the web view). Closing the window hides it (`windowShouldClose` returns `false`) and switches back to `.accessory`. Only Quit ends the process. A download finishing or a page failing after the window was closed never brings it back: the notice waits, the menu-bar panel says so, and it is shown when the user opens the window again. `Info.plist` keeps `LSUIElement = true`; switching to `.regular` at runtime is compatible with `build-app.sh` and `verify-app.sh`.
- **No silent fallback**: `didFail`, `didFailProvisionalNavigation`, `webViewWebContentProcessDidTerminate`, a main-document HTTP 4xx/5xx and `load(_:)` returning `nil` show a Chinese `WebShellAvailability` sheet. The buttons are 重新加载 / 在默认浏览器中打开 / 关闭, and nothing happens until the user picks one. Cancelled and policy-interrupted loads are not errors.

## Safety rails (no silent degradation)

- **Target guard**: same composite identity rules as Windows `TargetSelectionGuard`, driven by the `TargetSelectionState` state machine. A vanished device or member (hand-picked or remembered) clears the selection with a warning and locks auto-preselection. History is never refilled until the user picks again. Dropping onto the menu-bar icon sends directly only when nothing was hand-picked, the last refresh succeeded within 2 minutes, and the remembered target (scoped to the current server + user) still resolves. A failed refresh keeps the old list for display only. Finder Quick Actions and in-panel drops always confirm.
- **Session isolation**: `SessionEpoch` advances on sign-in, account switch, sign-out, 401 and device removal. Every async callback (sync engine, send, download, delete, rename) carries the token it started with and is dropped if stale. The inbox, pending send, directory and selection are cleared, and each account has its own notification ledger file.
- **Sync**: connect SSE first; only after `ready` does the app catch up (`limit=200`, de-duplicated by ID with the live stream). Hitting the 200-item cap shows an explicit notice. `device_removed`, or `404 device_not_registered` from `/api/drop/events`, persists `deviceDisabled`, so the app never silently re-registers after a restart; re-authorizing clears it.
- **Sending**: `SendGate` serializes all entry points. `FileSendJob` preflights the whole batch first: every file is checked for existence, size and readability, and every folder is packed, before the first upload request. If any item fails, nothing is uploaded. `SendBatch` then sends item by item through a client pinned to the session that started the send, and re-checks the session epoch and task cancellation before each item. Switching accounts or signing out cancels the rest. After a partial failure only the failed items stay pending for retry, and nothing already sent is sent again. Drops are checked item by item (`DropIntake`): if any dragged item is not a readable local file, the whole drop is rejected with the reason. Text is checked against the server's 256 KB JSON limit in UTF-8 bytes, and device rename uses `PATCH /api/drop/devices/:id`.
- **Folder ZIP**: a selected folder that is itself a symlink is rejected. Every file is read through `SafeFileReader`: a root directory fd, then `openat(O_NOFOLLOW)` per path component, then `fstat` to check type, device, inode and size against the scan, then a bounded read. A component swapped for a symlink, a replaced file or a file that grew after scanning all stop the pack. Junk (`.DS_Store`, `__MACOSX`, `._*`, `Thumbs.db`) is skipped and counted. Symlinks (escaping or internal), unsafe names (backslash, control characters, `..`), FIFOs/devices, unreadable files or folders, more than 1,000 files, depth over 32, raw size over 50 MB or archive size over 50 MB each stop with a specific message. Temporary archives live under `$TMPDIR/mikanhub-pack-*`, are removed after every send, and stale ones are purged at launch. Deflate output is decompressed and CRC-checked before it is written. If that check fails, the entry falls back to Store.
- **Download**: bytes stream into an exclusively created `.part` inside the target folder (`O_CREAT|O_EXCL|O_NOFOLLOW`). There is a hard cap on bytes actually received: the declared item size, or 50 MB. The transfer aborts as soon as it exceeds the cap, and an oversized `Content-Length` is refused before any byte is written. Then come the dual length check and an exclusive rename (`renamex_np(RENAME_EXCL)`, falling back to `link`+`unlink`). If the filesystem supports neither, the download fails with an explicit message and never overwrites. Names are NFC, single-segment and never hidden; any failure removes the partial file.
- **Deep links**: `mikanhub://open` and `mikanhub://clipboard` only. Files come from Finder, drag & drop or `open -b`, never from URL parameters.
- **Finder Quick Action**: a Run Shell Script service that accepts only absolute paths and runs `open -b '<bundle id>' "$@"` (the bundle ID is validated, so nothing can be injected). Ownership is verified by parsing `document.wflow` (exactly one Run Shell Script action whose script equals ours). Both install and uninstall refuse to overwrite or delete a same-named workflow that Mikan Hub did not create.

## Build, test, package

```bash
# Unit tests (macOS; CI runs them on macos-15 after a strict-concurrency build of MikanHubCore)
swift test --package-path desktop/macos

# MikanHub.app + MikanHub-macOS-<version>.zip (+ .sha256) in desktop/macos/dist/
MIKANHUB_VERSION=0.1.0 bash desktop/macos/scripts/build-app.sh
bash desktop/macos/scripts/verify-app.sh
```

`build-app.sh` builds a universal (arm64 + x86_64) binary by default. If that fails it stops with an error instead of shipping a single-architecture app; use `MIKANHUB_UNIVERSAL=0` to opt out explicitly. Bundle ID defaults to `org.mikanhub.mac` (`MIKANHUB_BUNDLE_ID` to override). The app is **ad-hoc signed only**; see the main README for the one-time Gatekeeper "Open" or `xattr -dr com.apple.quarantine` step.

CI: [`.github/workflows/macos-client.yml`](../../.github/workflows/macos-client.yml) runs on `macos-15` (the `macos-14` image was retired on 2026-11-02) and only when `desktop/macos/**` or the workflow itself changes. It also runs on `workflow_dispatch` and attaches the zip to published Releases. Steps: a strict-concurrency build of `MikanHubCore` with warnings as errors, a strict-concurrency report for the app, `swift test`, `build-app.sh`, and `verify-app.sh` (pinned to the built version: ZIP and SHA-256 required, unpacked copy re-verified).
