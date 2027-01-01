# Mikan Hub Windows Desktop Client

Lightweight native Windows client for Mikan Hub built with **.NET 8 (`net8.0-windows`) WinForms + double-buffered GDI+**: a tray app with **「小橘传书」** (cross-device instant drop) and a **main window** that shows the full Hub in the system Edge WebView2 Runtime, already signed in with the tray session.

## Toolchain & Runtime Requirements

- **Build / CI (`windows-latest`)**: .NET 8 SDK (`8.0.x`)
- **End-user Runtime (Framework-Dependent build)**:
  - Microsoft Windows Desktop Runtime 8.0 (x64)
  - Microsoft Edge WebView2 Runtime for the main window (preinstalled on Windows 11; not bundled). Without it the main window shows an explicit dialog offering 用系统浏览器打开 or 取消, and the tray features keep working.
- **Privileges**: Standard user (`asInvoker`), zero administrator privileges required.

## Build & Test

```powershell
# Run full automated end-to-end tests (local TCP HTTP/1.1 + SSE mock server + real Windows DPAPI)
dotnet test desktop/windows/OrangeHub.Core.Tests/OrangeHub.Core.Tests.csproj -c Release

# Build native Windows app
dotnet build desktop/windows/OrangeHub.App/OrangeHub.App.csproj -c Release

# Publish framework-dependent single-file executable (tiny footprint)
dotnet publish desktop/windows/OrangeHub.App/OrangeHub.App.csproj `
  -c Release -r win-x64 --self-contained false `
  -p:PublishSingleFile=true -p:DebugType=None -p:DebugSymbols=false
```

Official release publishes must pass `-r win-x64`. Without a runtime identifier the
WebView2 package copies `WebView2Loader.dll` for all three architectures (about 0.53 MB
more). With `-r win-x64` the publish output is `MikanHub.exe` plus one `WebView2Loader.dll`; the main
window adds about 1.1 MB to it (1,111,480 bytes against the Phase 1 baseline, SDK 9.0.321).

## CLI & System Integration Flags

| Flag | Purpose |
| --- | --- |
| *(no args)* | Start resident tray client (prompts first-run PKCE login if unauthenticated) |
| `--open <route>` | Open the main window at a site-relative route (`/`, `/drop`, `/?tab=photos`); forwarded to the running instance. Absolute or protocol-relative URLs are rejected |
| `--send <path1> [path2 ...]` | Forward files and/or folders to running tray instance (or launch) and open 「小橘传书」 picker; folders are packed into `<folder>.zip` (junk files skipped, links never followed, ≤ 50 MB after packing) when sent |
| `--register-sendto` | Register user-level `shell:sendto` shortcut (`小橘传书.lnk`, no admin required; works for files and folders). Must be the only argument; refused with `MIKANHUB_DESKTOP_DATA_DIR` |
| `--unregister-sendto` | Remove `shell:sendto` shortcut. Must be the only argument; refused with `MIKANHUB_DESKTOP_DATA_DIR` |
| `--demo-login` | Preview native first-run login window without connecting to a server |
| `--demo-picker` | Preview native 「小橘传书」 device picker with sample devices |
| `--demo-picker --demo-target-lost` | Preview disappeared-target safety guard banner |
| `--demo-picker --demo-folder <dir>` | Preview the folder payload (name, file count, size → `<folder>.zip`) for a local folder |
| `--demo-toast` | Preview native corner incoming notification toast |

## Main Window (WebView2)

- **Open it** from the tray menu **打开 Mikan Hub**, by double-clicking the tray icon, by starting `MikanHub.exe` again, or with `--open <route>`. Signed-out users get the login window instead. Reopening shows the window as it was left.
- **Already signed in**: the tray's session cookie (host-only for the server host) is injected into WebView2 before navigation, so the Hub never shows its login page. The tray's saved sign-in is the source of truth. If the page renews the session, the new cookie is saved only after the server the window signed in to confirms it is the same user (an expiry extension is saved directly); another account signing in inside the page is never adopted and counts as signing out, and while that cannot be confirmed the window stays blank and is not shown. Signing out in the page signs the tray out (if clearing the saved sign-in fails, it is retried and you are told); signing out, signing in again or switching servers in the tray ends the window's session at once, the saved sign-in is deleted as soon as you click sign out (if that fails, quitting retries it and otherwise asks before a restart could bring it back), and while the tray is signing out nothing can be opened. Before quitting, the app stops the page and checks it once more; if a sign-out or renewal in the page may not have been saved, or a renewal could not be confirmed, it asks whether to retry, quit anyway or cancel quitting. Failed checks are shown, not only logged.
- **Private and hardened**: the browsing session is InPrivate (cookies, cache and storage stay in memory and are gone when the app exits) in its own user data folder (`<data dir>\WebView2`, isolated from Edge); no DevTools in Release, no default context menu, password saving / autofill and the status bar off. Logs go to `<data dir>\logs`.
- **Links**: pages of the Mikan Hub server stay in the window (including `target=_blank`); other http(s) links open in the default browser; `javascript:`, `file:`, `data:` and other schemes are blocked and logged; requests to the server's host on another port or scheme are refused. A page that fails to load (network, certificate or server error) shows **重试 / 用系统浏览器打开 / 取消**.
- **Files**: downloads are saved to the receive folder (same as 「小橘传书」, `Downloads\MikanHub` by default) with a prompt to open the folder, including several downloads in a row started by the Hub; upload buttons, including folder upload, use the normal Windows file and folder pickers.
- **Permissions**: requests from other sites are denied; camera, microphone, notifications and similar keep the normal WebView2 prompt.
- **Close = hide**: the close button hides the window and the app stays in the tray; only **退出 Mikan Hub** in the tray really quits.
- **Theme**: the title bar and page follow the Windows light/dark app theme and update when it changes.
- **小橘传书 opens natively**: links, new windows and `--open /drop` to the Hub's `/drop` page open the tray's native send window instead (its list never contains this PC); the web page never runs in the main window, so it cannot register the PC a second time.

## Test Switches (E2E only)

All are off by default and are honoured only together with `MIKANHUB_DESKTOP_DATA_DIR` (an isolated data directory that also isolates config, session, WebView2 data, logs and the single-instance names; it may not be, or lie inside, the normal data directory, and a folder whose real location cannot be confirmed is refused). Without it they are ignored and a warning is logged. An isolated run never migrates, registers or toggles the Send To shortcut, the HKCU context menu or the global hotkey, also not through `--register-sendto` / `--unregister-sendto`.

| Variable | Effect |
| --- | --- |
| `MIKANHUB_DESKTOP_DATA_DIR=<absolute dir>` | Keep all data under this directory (required for the switches below) |
| `MIKANHUB_TEST_EXTERNAL_BROWSER=log` | Write cross-origin URLs and the login authorization page to the log instead of opening the default browser |
| `MIKANHUB_TEST_THEME=dark` / `light` | Force the main window theme |
| `MIKANHUB_TEST_WEBVIEW2_UNAVAILABLE=1` | Start WebView2 from a missing runtime folder to show the unavailable-runtime dialog |
| `MIKANHUB_TEST_E2E_HOOKS=1` | Accept `MikanHub.exe --e2e <action> ...` from a second instance: `tray-click <menu text>` (打开 Mikan Hub, 发送剪贴板, 退出登录 and 退出 only) and `tray-doubleclick` run the real tray handlers, `click <x> <y>` is a trusted page click, `login-click` clicks 浏览器一键授权登录 in an open login window, `picker-click <title>` clicks a target card of an open 小橘传书 window, `tray-menu-show`/`tray-menu-hide` show the tray menu for screenshots, `state <name>` (window, tray incl. a sign-out in progress, session) and `eval <name> <script>` write JSON and `capture-web <name>.png` writes the page pixels to `<data dir>\e2e\<name>` |

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for layering, the session bridge and the navigation and failure policies.
