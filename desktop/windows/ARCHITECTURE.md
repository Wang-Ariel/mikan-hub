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
│                                 # MainWindowPolicies (close, theme), WebShellDeviceIdentity, WebShellTestSwitches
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

The Hub web app runs in the system Microsoft Edge WebView2 Runtime (`Microsoft.Web.WebView2.WinForms`; the runtime is not bundled, the package adds about 0.95 MB to a `-r win-x64` publish). All decisions live in pure `OrangeHub.Core.Shell` classes with xUnit tests; `WebView2MainForm` only wires them to WebView2 events.

### 4.1 Lifecycle and entry points
- `Program` creates the form once on the UI thread (handle created, window hidden) and registers it with `shellHost.RegisterMainSurface(...)`. The tray item **打开 Mikan Hub**, a tray double-click, the single-instance `activate` IPC (second launch) and `open` IPC (`--open <route>`) all go through `MainShellHost`; calls from other threads are marshalled with `BeginInvoke`/`Invoke`. Signed-out users get the login window.
- Routes are site-relative only (`WebShellRoute`); an absolute or protocol-relative route is rejected, so a route can never leave the server origin.
- `CoreWebView2Environment.CreateAsync(null, <data dir>\WebView2)`: a private profile isolated from Edge. Release builds disable DevTools; default context menus, password autosave, general autofill and the status bar are off.
- **Close = hide** (`MainWindowClosePolicy`): a user close (`CloseReason.UserClosing`) hides the window and keeps the process in the tray. Only the tray's **退出 Mikan Hub** (`IWebShellSurfaceLifecycle.Shutdown`), Windows shutdown or Task Manager really close it and release WebView2. Reopening shows the page as it was left; a second launch calls `AllowSetForegroundWindow` so the running instance can take the foreground.
- **Theme** (`WebShellThemePolicy`): `AppsUseLightTheme` drives the title bar (`DwmSetWindowAttribute` attribute 20) and `Profile.PreferredColorScheme`; `SystemEvents.UserPreferenceChanged` re-applies it and is unsubscribed on dispose.

### 4.2 Session bridge (`WebShellCookieBridge`)
- Before each navigation the tray's DPAPI session (`OrangeHubHttpClient.GetCurrentCookiesSnapshot()`) is filtered to cookies that apply to the server origin (scheme, host/domain, path, not expired, no `Secure` cookie on http) and added through `CoreWebView2.CookieManager` (HttpOnly/Secure/expiry kept, SameSite=Lax). No usable cookie is an explicit error.
- Cookies are read back after every navigation, every 60 seconds and when the window is hidden. `CompareWithSession` only looks at cookies the tray session holds: a changed value or expiry is **Renewed** and written back with `ReplaceAndPersistSessionCookies` (DPAPI first); a missing session cookie is **SignedOutInWeb**, which clears DPAPI, stops 小橘传书 and returns the tray to signed-out. Other cookies the page sets are never persisted; `SelectCookiesOutsideOrigin` deletes third-party and other-host cookies from the profile. WebView2 may report an injected host-only cookie as `.host` and keep sub-second expiry; both compare equal.
- A tray sign-out, an expired session (401), a new tray sign-in or a server switch clears the WebView2 cookies and resets the window.

### 4.3 Navigation (`WebShellNavigationPolicy`)
- `NavigationStarting`: same-origin (scheme, host, effective port) http(s) stays; other http(s) URLs are cancelled and opened with `Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })`; every other scheme is blocked and logged (scheme and host only). A failed browser launch is shown to the user.
- `NewWindowRequested` is always handled: same-origin targets load in the main window, nothing opens a second WebView2 window.
- `FrameNavigationStarting`: `about:blank`/`about:srcdoc` and same-origin frames load; cross-origin frames never load, and only a user click in them opens the default browser.

### 4.4 Downloads, uploads and 小橘传书
- `DownloadStarting` saves to the configured receive folder (`WebShellDownloadReport.ChooseFolder`) under a sanitized, non-colliding name (`WebShellDownloadPathPolicy`), hides the WebView2 flyout and asks whether to open the folder when done. Every interruption except a user cancel is shown with its reason; no safe target path cancels the download with an error dialog.
- `PermissionRequested` goes through `WebShellPermissionPolicy`: anything from another origin is denied; `MultipleAutomaticDownloads` is allowed for the server origin (the Hub starts Blob downloads from script, and the second one would otherwise wait behind a prompt); every other kind keeps WebView2's prompt. Decisions are logged.
- `<input type=file>` (including `webkitdirectory`) is not intercepted and uses WebView2's native file and folder pickers.
- The Hub `/drop` page keeps a random device id in `localStorage`. A document-created script (`WebShellDeviceIdentity`, server origin only) seeds it with the tray client's device id, so the PC is registered once, shown as 本机 and never offered as its own target.

### 4.5 Failure handling (no silent fallback)
- Startup probes `GetAvailableBrowserVersionString` (`WebShellAvailability.FromRuntimeProbe`), creates the user data folder, then initializes CoreWebView2; an exception is mapped by `WebShellFailureClassifier`. Each failure is logged and shown in a Chinese task dialog (`WebShellFailurePrompt`) with the reason, technical detail and the buttons **用系统浏览器打开** and **取消**; cancel is the default and closing the dialog also cancels. The system browser is used only after an explicit click. A failed control is replaced so the next open retries.

### 4.6 Test switches (`WebShellTestSwitches`)
Off by default and honoured only with an isolated data directory; otherwise ignored with a logged warning. `MIKANHUB_TEST_EXTERNAL_BROWSER=log` logs cross-origin URLs instead of opening the browser, `MIKANHUB_TEST_THEME=dark|light` forces the theme, `MIKANHUB_TEST_WEBVIEW2_UNAVAILABLE=1` points WebView2 at a missing runtime folder, and `MIKANHUB_TEST_E2E_HOOKS=1` lets a second instance forward `--e2e <action>` (`WebShellE2eCommand`, handled by `E2eTestHooks`): tray actions call the same menu and double-click handlers a user triggers; state, page-script results and `capture-web` page PNGs (`CapturePreviewAsync`; `PrintWindow` returns a stale first frame of WebView2 in a disconnected RDP session) are written only under `<data dir>/e2e/` with a validated file name.

## 5. Extension Slots (`MainShellHost`)

1. **Background Desktop Workers (`IBackgroundSyncWorker`)**:
   - Future local folder auto-backup (e.g., DSLR / NAS / Desktop photo folder watcher) implements `IBackgroundSyncWorker` and registers via `shellHost.RegisterBackgroundWorker(...)`.
   - Workers start/stop cleanly with the tray lifecycle and share the exact authenticated `OrangeHubHttpClient` and DPAPI session without duplicating login flows.

## 6. Isolated Data Directory (`MIKANHUB_DESKTOP_DATA_DIR`)

For tests and portable runs only; off by default. When the environment variable `MIKANHUB_DESKTOP_DATA_DIR` is set to an absolute path, `DesktopDataLocation.FromEnvironment()` makes the app keep everything under it: config (`JsonConfigStore`), the DPAPI session (`DpapiSessionStore`), the WebView2 profile (`WebViewUserDataFolder`, `<dir>/WebView2`) and the logs (`LogsDirectory`, `<dir>/logs`). It also appends a suffix derived from the path to the single-instance mutex and named-pipe names, so an isolated instance never forwards commands to, or receives them from, the user's normal instance. An invalid value shows an explicit error dialog and the app exits; it does not fall back to the default directory. A value that is, or lies inside, the default data directory is invalid too, whatever its spelling: both paths are compared after resolving the deepest existing folder's final path (junctions, symbolic links, 8.3 names, case, trailing separators), because an isolated run enables test switches and hooks that must never touch the real config and DPAPI session.
