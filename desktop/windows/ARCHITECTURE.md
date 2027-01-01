# Mikan Hub Windows Native Desktop Architecture

## 1. Design Goals

- **Native & Ultra-Light**: Built on **C# / .NET 8 (`net8.0-windows`) WinForms (`NotifyIcon` + double-buffered GDI+ modern controls)**, avoiding Electron and even WPF runtime bloat (framework-dependent build; the main window uses the system WebView2 Runtime, whose SDK adds about 0.95 MB to a `-r win-x64` publish; zero paid dependencies, works identically on active desktops, RDP, and headless Windows CI).
- **Zero-Admin User Experience**: Runs strictly as `asInvoker`. All configuration, DPAPI-encrypted session storage, `shell:sendto` shortcuts (`小橘传书.lnk`), and optional `HKCU` context menus operate per-user without UAC elevation.
- **Single Source of Truth for Auth & Transport**: All future full-desktop capabilities reuse `OrangeHub.Core` (one `AppConfig`, one `DpapiSessionStore`, one `OrangeHubHttpClient` + `CookieContainer`).
- **Clear Separation Between Core Logic and UI Shell**: `OrangeHub.Core` has zero UI dependencies and runs automated end-to-end tests (`OrangeHub.Core.Tests`) via `dotnet test` on both developer machines and GitHub Actions `windows-latest`.

## 2. Layered Structure

```
desktop/windows/
├── OrangeHub.Core/               # Pure headless logic library (zero UI dependencies)
│   ├── Config/                   # AppConfig + atomic JsonConfigStore (%LOCALAPPDATA%\OrangeHub\config.json)
│   ├── Security/                 # RFC 7636 PKCE S256 + Windows DPAPI (ProtectedData.Protect, CurrentUser)
│   ├── Http/                     # Unified OrangeHubHttpClient + shared CookieContainer + ApiException
│   ├── Auth/                     # Browser one-click PKCE flow (/api/desktop/auth/start & /poll & logout)
│   ├── Drop/                     # 「小橘传书」: DropClient, SSE DropEventStreamClient, EchoDeduplicator,
│   │                             # AtomicFileDownloader (.part + length check), TargetSelectionGuard, DropCoordinator
│   └── Shell/                    # Main-window contracts and pure policies: IMainShellHost, IWebShellSurface,
│                                 # WebShellCookieBridge, WebShellNavigationPolicy, WebShellRoute,
│                                 # WebShellAvailability/FailurePrompt, WebShellDownloadPathPolicy/Report,
│                                 # MainWindowPolicies (close, theme), WebShellSessionSync, WebShellResourcePolicy, WebShellTestSwitches
│
├── OrangeHub.App/                # Native Windows tray + desktop shell host (WinForms + GDI+ modern controls)
│   ├── Native/                   # GlobalHotkeyManager (Ctrl+Alt+V), ClipboardInspector, SendToIntegrator,
│   │                             # SingleInstanceBridge (Mutex + NamedPipe), TrayIconFactory
│   ├── Notifications/            # NativeNotificationToast (one-click copy / open file / reveal folder)
│   ├── Shell/                    # MainShellHost (module registry), WebView2MainForm, DesktopLog
│   └── UI/                       # ModernControls, LoginForm, SendPickerForm (「小橘传书」), TrayApplicationController
│
└── OrangeHub.Core.Tests/         # xUnit automated E2E tests against local TCP HTTP/1.1 + SSE mock server
```

## 3. Phase 1 Implemented Capabilities (Foundation + 「小橘传书」)

### 3.1 Browser One-Click PKCE Auth (No Manual Tokens)
1. First launch prompts only for **Server URL** (empty by default, zero hardcoded domains) and editable **Device Name**.
2. Client generates RFC 7636 PKCE `codeVerifier` + `S256` `codeChallenge`, sends `POST /api/desktop/auth/start`.
3. Validates `authorizeUrl` is strictly same-origin `http(s)` before opening the user's system default browser.
4. Polls `POST /api/desktop/auth/poll` with `{ pairId, codeVerifier }`; on approval, receives standard HttpOnly `Set-Cookie` into `CookieContainer`, encrypts cookies using Windows **DPAPI (`ProtectedData.Protect`, `DataProtectionScope.CurrentUser`)**, and atomically saves to `%LOCALAPPDATA%\OrangeHub\session.dpapi`.
5. Logout revokes server-side (`/api/desktop/auth/logout` with fallback `/api/auth/logout`) and wipes both in-memory cookies and `session.dpapi`.

### 3.2 「小橘传书」 Native Send & Receive
- **System Send Entry Points**:
  - File Explorer right-click **发送到 → 小橘传书** (`%APPDATA%\Microsoft\Windows\SendTo\小橘传书.lnk`) and optional user-level `HKCU` file context menu; multi-file launches forward seamlessly to the running tray instance over a user-scoped Named Pipe (`SingleInstanceBridge`).
  - Global hotkey **`Ctrl+Alt+V`** and tray menu trigger `ClipboardInspector` (detects file drop list → screenshot PNG → text).
- **Safe Target Selection (`TargetSelectionGuard`)**:
  - Grouped display: **我的设备** (`myDevices`), **家人设备** (`familyDevices`), and **发给家人（不限设备）** (`familyMembers` → `toUserId`).
  - The device list is fetched with `GET /api/drop/devices?device=<this device id>`. The server identifies the caller only by the `device` query parameter (a `deviceId` parameter is ignored there and on `/api/drop/items`), and uses it to return `currentDeviceId` and `isThis`. `TargetSelectionGuard.SelectableOwnDevices` drops the `isThis` entry, so this machine is never offered as a send target. `DropDeviceQueryParamTests` pins this with a mock that ignores `deviceId` like the server does.
  - Remembers the last used target, but if that device or member disappears from `GET /api/drop/devices`, displays an explicit warning banner and **never silently redirects** to another device.
- **Reliable Real-Time Receive**:
  - Persistent SSE (`GET /api/drop/events?deviceId=...`; this endpoint is the only one that accepts both `deviceId` and `device`) handling `drop`, `delete`, `device_removed`, `devices`, `ready`, and `: ping` heartbeats with exponential backoff reconnect; immediately halts reconnect on `device_removed` or `401 Unauthorized`.
  - `EchoDeduplicator` (30-minute TTL, 500-entry bounded FIFO) suppresses echo notifications for own sent items and duplicate pushes.
  - `AtomicFileDownloader` (`GET /api/drop/items/:id/file`) writes strictly to `.part` temp files inside `%USERPROFILE%\Downloads\MikanHub`, verifies `Content-Length` / expected byte size, deletes `.part` on any failure/truncation/404 (zero leftover artifacts), sanitizes path traversal & reserved Windows device names, and atomically moves into collision-safe names (`file (1).ext`, `file (2).ext`).

## 4. Main Window (`WebView2MainForm : IWebShellSurface`)

The Hub web app runs in the system Microsoft Edge WebView2 Runtime (`Microsoft.Web.WebView2.WinForms`; the runtime is not bundled; a `-r win-x64` single-file publish is `MikanHub.exe` plus one `WebView2Loader.dll` — `WebView2NeverCopyLoaderDllToOutputDirectory` drops the package's second copy — about 1.0 MB more than Phase 1). All decisions live in pure `OrangeHub.Core.Shell` classes with xUnit tests; `WebView2MainForm` only wires them to WebView2 events.

### 4.1 Lifecycle and entry points
- `Program` creates the form once on the UI thread (handle created, window hidden) and registers it with `shellHost.RegisterMainSurface(...)`. The tray item **打开 Mikan Hub**, a tray double-click, the single-instance `activate` IPC (second launch) and `open` IPC (`--open <route>`) all go through `MainShellHost`; calls from other threads are marshalled with `BeginInvoke`/`Invoke`. Signed-out users get the login window.
- Routes are site-relative only (`WebShellRoute`); an absolute or protocol-relative route is rejected, so a route can never leave the server origin.
- `CoreWebView2Environment.CreateAsync(null, <data dir>\WebView2)` with an **InPrivate** controller (`IsInPrivateModeEnabled`): cookies, cache and storage of the browsing session stay in memory, isolated from Edge, and are gone when the process exits. Release builds disable DevTools; default context menus, password autosave, general autofill and the status bar are off; a failure while applying the settings is reported like an init failure.
- **Close = hide** (`MainWindowClosePolicy`): a user close (`CloseReason.UserClosing`) hides the window and keeps the process in the tray. Only the tray's **退出 Mikan Hub** (`IWebShellSurfaceLifecycle.ShutdownAsync`, awaited while the message loop still runs: a final read-back with a 5-second limit that also retries pending clears; if a sign-out in the page may not have reached DPAPI the user chooses 重试, 仍然退出 or 取消退出, and closing the prompt cancels the exit), Windows shutdown or Task Manager really close it and release WebView2. Reopening shows the page as it was left; a second launch calls `AllowSetForegroundWindow` so the running instance can take the foreground.
- **Theme** (`WebShellThemePolicy`): `AppsUseLightTheme` drives the title bar (`DwmSetWindowAttribute` attribute 20); pages follow Windows through Chromium, and a forced theme (test switch) is set with `Profile.PreferredColorScheme` and, because the InPrivate profile ignores that for pages, the DevTools `Emulation.setEmulatedMedia` prefers-color-scheme feature. `SystemEvents.UserPreferenceChanged` re-applies it and is unsubscribed on dispose.

### 4.2 Session bridge (`WebShellCookieBridge`, `WebShellSessionSync`)

**Why the page can only sign out.** family-hub sets the session cookie `access_token` only when a sign-in completes — the desktop pairing (`family-hub/server.js` 14588–14612, `issueDesktopSession`: a 30-day JWT, no `refresh_token`) and the mobile code exchange (`server.js` 2345–2350) — and otherwise only clears it (`clearPingvinSessionCookies`, `server.js` 2236–2240). No other response sets it, so there is no sliding renewal. The Hub page's own renewal path is `POST /api/auth/token` (`family-hub/public/app.js` 4466, `public/drop.js` 178), which needs a `refresh_token` that desktop sessions never receive. The page therefore cannot renew the tray's session; whatever it does ends in either still holding the injected cookie or not holding it any more (signed out, or signed in on its own, e.g. through Pingvin). The tray (DPAPI) is the only source of truth.

- Only family-hub's session cookies (`access_token`, `refresh_token`) of the tray cross the bridge, one way, and only as host-only cookies of the server host with a path in scope, unexpired and never `Secure` on http. Nothing the page holds is ever written to the tray.
- **Tray session versions (`OrangeHubHttpClient`).** Every change of the tray session happens under one lock together with a version bump and the publication of an immutable `SessionStateSnapshot` (epoch, revision, server, cookies): sign-in, the start of a sign-out (`BeginSignOut`, before the remote revoke: the session is unusable locally from then on), the end of a sign-out (`EndSignOut`, which leaves a newer sign-in alone), 401 expiry, server switch and restore bump the **epoch**; every change of the session cookies, including a rotation by the server, bumps the **revision**. Cookies are handled by the client, not by the HTTP handler (`UseCookies = false`): a response's Set-Cookie is applied to the container in the same critical section that bumps the revision, and only if the session it was sent for is still current. Readers (the UI, `HasSessionCookies`) take the published snapshot without the lock, so a slow DPAPI write never blocks them.
- **`WebShellSessionSync`** (Core) owns the page session through `IWebShellCookieJar` (the WebView2 `CookieManager`) and `IWebShellTraySession` (the published snapshot and the conditional clear):
  1. **One queue.** Open (`BeginAsync`), read-back (`SyncAsync`), reset (`ResetAsync`) and the exit read-back (`FinalSyncAsync`) run one at a time on a serial queue on the UI thread. A caller joins only an operation that is queued but not started, so every answer comes from a read that started after the request (an exit retry after a timeout gets a new read; at most one runs and one waits).
  2. **Opens carry their version.** The main window reads the snapshot before any await and passes it with the origin; the open is abandoned (`Stale`, window reset to blank) unless that version and server are still current when it starts, right before the cookies are injected and right after. It never adopts a newer sign-in or another server (also another port of the same host). A page session is valid only while the tray is at its epoch and revision (`IsActive`).
  3. **The page can only leave.** Every operation reads the page afresh, then the tray. If the page no longer holds exactly the injected cookies (same name, path, value; extra cookies do not matter), it left the session: the tray session of that sign-in is cleared with `TryClearSession(epoch)` — conditional on the epoch, so a newer sign-in is never cleared, while a rotation of the same sign-in is cleared too — and the page session ends. This check comes before the version check, so a sign-out is never lost to a concurrent rotation. A page session of the current sign-in is never dropped without such a fresh read. Tray values are never pushed into an existing page: after a rotation the page session ends and the next open injects the new value into an empty store.
  4. **Pending clears.** A failed DPAPI clear (the file is deleted first; on failure the session stays untouched) and a failed clear of the page cookies stay pending and are executed again by the next operation — the 60-second read-back, an open, a reset or the exit read-back — until they succeed or another sign-in is committed.
  5. **Events.** A successful clear raises `SignedOutInWeb` from inside the queue, once, whoever triggered it (also after the exit wait gave up), with the epoch after the clear; the tray stops 小橘传书 and goes signed-out only if it is still at that epoch. A dropped page session raises `PageSessionEnded`, and the window empties and hides itself.
- **Acceptance 3 (session consistency) holds in both directions.** Tray side → page: every tray sign-out, expiry, server switch or new sign-in is a new epoch, which ends the page session at the commit (`IsActive` false, the tray cannot re-show it, the next operation resets it), and during a tray sign-out every entry point is refused. Page side → tray: a page that left the session is found by the next read-back (after navigations, every 60 seconds, on hide, on reopen and before exit) and the tray session of that sign-in is cleared, with the clear retried until it succeeds.
- Tests: controllable-timing unit tests for every ordering of reviews R2 and R3, and a stress test of 1000 seeded random interleavings on one pumped thread that checks, after every step: no two accounts in the page, no cookie injected unless it is the tray's current session, no signed-out session back, the tray only cleared for a sign-in the page left, and that sign-in not left standing.

### 4.3 Navigation (`WebShellNavigationPolicy`)
- Origins compare scheme, host as the browser serializes it (punycode, lower case, a trailing dot kept: `host.` is another origin) and effective port.
- `NavigationStarting`: same-origin http(s) stays; other http(s) URLs are cancelled and opened with `Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })`; every other scheme is blocked and logged (scheme and host only). A failed browser launch is shown to the user.
- `NewWindowRequested` is always handled: same-origin targets load in the main window, nothing opens a second WebView2 window.
- `FrameNavigationStarting`: `about:blank`/`about:srcdoc` and same-origin frames load; cross-origin frames never load, and only a user click in them opens the default browser.
- The server's `/drop` and `/drop/` (case-insensitive) map to `OpenNativeDrop`: a navigation, new window or `--open /drop` opens the tray's native 小橘传书 window and a `/drop` frame is blocked, so the page — which would register the PC as another device and list this PC as a target — never runs in the window.
- `WebResourceRequested` (`WebShellResourcePolicy`) is registered with the 3-parameter filter for every request source (documents and iframes, dedicated, shared and service workers) on a host pattern that writes IPv6 hosts in URL form (`*://[::1]*`). The decision depends only on the URL: a same-origin `/drop` page request gets a 204 from the shell whoever issued it, and requests for the server's host on another port or scheme get a 403 (cookies are not isolated by port, so they would carry the session); `/api/drop` and everything else pass. The log records the request source kind and resource context.
- Each top-level navigation the shell allows is tracked; when it fails (`WebShellNavigationFailurePolicy`: network, TLS and HTTP 5xx; not cancels, downloads or 4xx pages the server renders) the window offers **重试 / 用系统浏览器打开 / 取消** (cancel by default) and the failed page is not re-shown as is on the next open.

### 4.4 Downloads, uploads and 小橘传书
- `DownloadStarting` saves to the configured receive folder (`WebShellDownloadReport.ChooseFolder`) under a sanitized, non-colliding name (`WebShellDownloadPathPolicy`), hides the WebView2 flyout and asks whether to open the folder when done. Every interruption except a user cancel is shown with its reason; no safe target path cancels the download with an error dialog.
- `PermissionRequested` goes through `WebShellPermissionPolicy`: anything from another origin is denied; `MultipleAutomaticDownloads` is allowed for the server origin (the Hub starts Blob downloads from script, and the second one would otherwise wait behind a prompt); every other kind keeps WebView2's prompt. Decisions are logged.
- `<input type=file>` (including `webkitdirectory`) is not intercepted and uses WebView2's native file and folder pickers.

### 4.5 Failure handling (no silent fallback)
- Startup probes `GetAvailableBrowserVersionString` (`WebShellAvailability.FromRuntimeProbe`), creates the user data folder, then initializes CoreWebView2; an exception is mapped by `WebShellFailureClassifier`. Each failure is logged and shown in a Chinese task dialog (`WebShellFailurePrompt`) with the reason, technical detail and the buttons **用系统浏览器打开** and **取消** (a page load failure adds **重试**); cancel is the default and closing the dialog also cancels. The system browser is used only after an explicit click. A failed control is replaced so the next open retries.

### 4.6 Test switches (`WebShellTestSwitches`)
Off by default and honoured only with an isolated data directory; otherwise ignored with a logged warning. `MIKANHUB_TEST_EXTERNAL_BROWSER=log` logs cross-origin URLs instead of opening the browser, `MIKANHUB_TEST_THEME=dark|light` forces the theme, `MIKANHUB_TEST_WEBVIEW2_UNAVAILABLE=1` points WebView2 at a missing runtime folder, and `MIKANHUB_TEST_E2E_HOOKS=1` lets a second instance forward `--e2e <action>` (`WebShellE2eCommand`, handled by `E2eTestHooks`): tray actions call the same menu and double-click handlers a user triggers, limited to 打开 Mikan Hub, 发送剪贴板, 退出登录 and 退出; `click` sends a trusted page click (DevTools `Input.dispatchMouseEvent`); the state hook also lists the targets of an open 小橘传书 window; state, page-script results and `capture-web` page PNGs (`CapturePreviewAsync`; `PrintWindow` returns a stale first frame of WebView2 in a disconnected RDP session) are written only under `<data dir>/e2e/` with a validated file name.

### 4.7 Isolated runs and Windows user integration
With an isolated data directory the tray neither migrates (`SendToIntegrator.RefreshStaleRegistrations`) nor registers or toggles the Send To shortcut, the HKCU context menu or the global hotkey; the integration submenu is shown disabled and the app logs that the integration is left untouched. The command-line `--register-sendto` / `--unregister-sendto` (`SystemIntegrationCommandLine`) run only after the data directory is resolved, only as the sole argument (anywhere else they are refused), and never for an isolated data directory; a refusal or failure is shown and sets a non-zero exit code.

## 5. Extension Slots (`MainShellHost`)

1. **Background Desktop Workers (`IBackgroundSyncWorker`)**:
   - Future local folder auto-backup (e.g., DSLR / NAS / Desktop photo folder watcher) implements `IBackgroundSyncWorker` and registers via `shellHost.RegisterBackgroundWorker(...)`.
   - Workers start/stop cleanly with the tray lifecycle and share the exact authenticated `OrangeHubHttpClient` and DPAPI session without duplicating login flows.

## 6. Isolated Data Directory (`MIKANHUB_DESKTOP_DATA_DIR`)

For tests and portable runs only; off by default. When the environment variable `MIKANHUB_DESKTOP_DATA_DIR` is set to an absolute path, `DesktopDataLocation.FromEnvironment()` makes the app keep everything under it: config (`JsonConfigStore`), the DPAPI session (`DpapiSessionStore`), the WebView2 profile (`WebViewUserDataFolder`, `<dir>/WebView2`) and the logs (`LogsDirectory`, `<dir>/logs`). It also appends a suffix derived from the path to the single-instance mutex and named-pipe names, so an isolated instance never forwards commands to, or receives them from, the user's normal instance. An invalid value shows an explicit error dialog and the app exits; it does not fall back to the default directory. A value that is, or lies inside, the default data directory is invalid too, whatever its spelling: both paths are compared after resolving the deepest existing folder's final path (junctions, symbolic links, 8.3 names, case, trailing separators), because an isolated run enables test switches and hooks that must never touch the real config and DPAPI session. Isolation is only granted when it is proven: while walking up, only folders that do not exist may be skipped; a folder that cannot be inspected or opened (access denied, a junction whose target is gone), a file on the path or a path without any existing folder refuses isolated mode with an explicit error. The instance names are derived from the resolved path.
