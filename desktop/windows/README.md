# Mikan Hub Windows Desktop Client (Phase 1: Foundation + 「小橘传书」)

Lightweight native Windows client for Mikan Hub built with **.NET 8 (`net8.0-windows`) WinForms + double-buffered GDI+**, featuring **「小橘传书」** (cross-device instant drop) and an extensible `MainShellHost` foundation for the full desktop app (~345 KB framework-dependent single-file `.exe`).

## Toolchain & Runtime Requirements

- **Build / CI (`windows-latest`)**: .NET 8 SDK (`8.0.x`)
- **End-user Runtime (Framework-Dependent build)**:
  - Microsoft Windows Desktop Runtime 8.0 (x64)
  - System built-in Microsoft Edge WebView2 Runtime (preinstalled on Windows 11, reserved for Phase 2 Main Window)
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
more). With `-r win-x64` the WebView2 reference adds about 0.95 MB to the publish output.

## CLI & System Integration Flags

| Flag | Purpose |
| --- | --- |
| *(no args)* | Start resident tray client (prompts first-run PKCE login if unauthenticated) |
| `--send <path1> [path2 ...]` | Forward files and/or folders to running tray instance (or launch) and open 「小橘传书」 picker; folders are packed into `<folder>.zip` (junk files skipped, links never followed, ≤ 50 MB after packing) when sent |
| `--register-sendto` | Register user-level `shell:sendto` shortcut (`小橘传书.lnk`, no admin required; works for files and folders) |
| `--unregister-sendto` | Remove `shell:sendto` shortcut |
| `--demo-login` | Preview native first-run login window without connecting to a server |
| `--demo-picker` | Preview native 「小橘传书」 device picker with sample devices |
| `--demo-picker --demo-target-lost` | Preview disappeared-target safety guard banner |
| `--demo-picker --demo-folder <dir>` | Preview the folder payload (name, file count, size → `<folder>.zip`) for a local folder |
| `--demo-toast` | Preview native corner incoming notification toast |

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for layering and Phase 2+ WebView2 / background auto-backup extension points.
