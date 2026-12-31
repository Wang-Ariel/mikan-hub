# Mikan Hub Windows Native Desktop Architecture

## 1. Design Goals

- **Native & Ultra-Light**: Built on **C# / .NET 8 (`net8.0-windows`) WinForms (`NotifyIcon` + double-buffered GDI+ modern controls)**, avoiding Electron and even WPF runtime bloat (~345 KB framework-dependent single-file executable, zero paid dependencies, works identically on active desktops, RDP, and headless Windows CI).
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
│   └── Shell/                    # Phase 2+ contracts: IMainShellHost, IWebShellSurface, IBackgroundSyncWorker
│
├── OrangeHub.App/                # Native Windows tray + desktop shell host (WinForms + GDI+ modern controls)
│   ├── Native/                   # GlobalHotkeyManager (Ctrl+Alt+V), ClipboardInspector, SendToIntegrator,
│   │                             # SingleInstanceBridge (Mutex + NamedPipe), TrayIconFactory
│   ├── Notifications/            # NativeNotificationToast (one-click copy / open file / reveal folder)
│   ├── Shell/                    # MainShellHost (Phase 2+ module registry)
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

## 4. Phase 2+ Extension Roadmap (`MainShellHost`)

`OrangeHub.Core.Shell.MainShellContracts` and `OrangeHub.App.Shell.MainShellHost` reserve clean extension slots without cluttering Phase 1 with unfinished buttons:

1. **System Built-in WebView2 Main Window (`IWebShellSurface`)**:
   - Windows 10/11 ships with Microsoft Edge WebView2 Runtime preinstalled (no Chromium bundling required).
   - Phase 2 creates a `WebView2MainForm : IWebShellSurface` module (`Microsoft.Web.WebView2.WinForms`) that reads `MainShellContext.ConfigStore` (`ServerUrl`) and mirrors `MainShellContext.HttpClient.GetCurrentCookiesSnapshot()` into `CoreWebView2.CookieManager` so Cloud Photos, Family Square, and Albums open already signed in.
   - Once registered via `shellHost.RegisterMainSurface(...)`, `TrayApplicationController` automatically exposes the **"打开 Mikan Hub 主界面"** menu entry.
2. **Background Desktop Workers (`IBackgroundSyncWorker`)**:
   - Future local folder auto-backup (e.g., DSLR / NAS / Desktop photo folder watcher) implements `IBackgroundSyncWorker` and registers via `shellHost.RegisterBackgroundWorker(...)`.
   - Workers start/stop cleanly with the tray lifecycle and share the exact authenticated `OrangeHubHttpClient` and DPAPI session without duplicating login flows.

## 5. Isolated Data Directory (`MIKANHUB_DESKTOP_DATA_DIR`)

For tests and portable runs only; off by default. When the environment variable `MIKANHUB_DESKTOP_DATA_DIR` is set to an absolute path, `DesktopDataLocation.FromEnvironment()` makes the app keep everything under it: config (`JsonConfigStore`), the DPAPI session (`DpapiSessionStore`), and exposes `WebViewUserDataFolder` (`<dir>/WebView2`) and `LogsDirectory` (`<dir>/logs`), which the WebView2 main window and log writer must use. It also appends a suffix derived from the path to the single-instance mutex and named-pipe names, so an isolated instance never forwards commands to, or receives them from, the user's normal instance. An invalid value shows an explicit error dialog and the app exits; it does not fall back to the default directory.
