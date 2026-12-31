#!/usr/bin/env bash
# MikanHub.app 自检：Info.plist 关键字段、可执行文件架构、ad-hoc 签名、zip 与 SHA-256、解包复验。任何一项不符都非零退出。
# 锁定本次构建版本（MIKANHUB_VERSION，默认 0.1.0）：只认 MikanHub-macOS-<该版本>.zip，不会误拿旧产物通过。
#   MIKANHUB_VERSION=0.1.0 bash desktop/macos/scripts/verify-app.sh [path/to/MikanHub.app]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="${1:-$ROOT/dist/MikanHub.app}"
EXPECTED_VERSION="${MIKANHUB_VERSION:-0.1.0}"
PLIST="$APP/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok   $*"; }

[ -d "$APP" ] || fail "找不到 $APP（先运行 build-app.sh）"
plutil -lint "$PLIST" >/dev/null || fail "Info.plist 不合法"
pass "Info.plist lint"

[ "$($PB -c 'Print :CFBundleExecutable' "$PLIST")" = "MikanHub" ] || fail "CFBundleExecutable 应为 MikanHub"
[ "$($PB -c 'Print :LSUIElement' "$PLIST")" = "true" ] || fail "LSUIElement 必须为 true（菜单栏应用不占 Dock）"
[ "$($PB -c 'Print :CFBundleURLTypes:0:CFBundleURLSchemes:0' "$PLIST")" = "mikanhub" ] || fail "缺少 mikanhub:// URL scheme"
[ "$($PB -c 'Print :LSMinimumSystemVersion' "$PLIST")" = "13.0" ] || fail "LSMinimumSystemVersion 应为 13.0"
[ "$($PB -c 'Print :CFBundleIconFile' "$PLIST")" = "AppIcon" ] || fail "CFBundleIconFile 应为 AppIcon"
BUNDLE_ID="$($PB -c 'Print :CFBundleIdentifier' "$PLIST")"
case "$BUNDLE_ID" in __*|"") fail "CFBundleIdentifier 未替换";; esac
VERSION="$($PB -c 'Print :CFBundleShortVersionString' "$PLIST")"
case "$VERSION" in __*|"") fail "版本号未替换";; esac
[ "$VERSION" = "$EXPECTED_VERSION" ] || fail "App 版本 $VERSION 与本次构建版本 $EXPECTED_VERSION 不一致"
if [ -n "${MIKANHUB_BUILD:-}" ]; then
  BUILD_NO="$($PB -c 'Print :CFBundleVersion' "$PLIST")"
  [ "$BUILD_NO" = "$MIKANHUB_BUILD" ] || fail "构建号 $BUILD_NO 与本次构建 $MIKANHUB_BUILD 不一致"
fi
pass "plist keys (bundle id $BUNDLE_ID, version $VERSION, LSUIElement, mikanhub://)"

EXE="$APP/Contents/MacOS/MikanHub"
[ -x "$EXE" ] || fail "可执行文件缺失或不可执行"
ARCHS="$(lipo -archs "$EXE")"
echo "     archs: $ARCHS"
case "$ARCHS" in *arm64*) ;; *) fail "缺少 arm64 架构";; esac
if [ "${MIKANHUB_UNIVERSAL:-1}" = "1" ]; then
  case "$ARCHS" in *x86_64*) ;; *) fail "缺少 x86_64 架构（MIKANHUB_UNIVERSAL=1）";; esac
fi
pass "executable architectures"

[ -s "$APP/Contents/Resources/AppIcon.icns" ] || fail "缺少 AppIcon.icns"
pass "AppIcon.icns"

if [ "${MIKANHUB_SKIP_CODESIGN:-0}" != "1" ]; then
  codesign --verify --deep --strict "$APP" || fail "codesign 校验失败"
  pass "ad-hoc codesign"
fi

if grep -Eaq "__BUNDLE_ID__|__VERSION__|__BUILD__" "$PLIST"; then fail "Info.plist 仍含占位符"; fi

ZIP="$(dirname "$APP")/MikanHub-macOS-${EXPECTED_VERSION}.zip"
[ -f "$ZIP" ] || fail "缺少本次构建的安装包 $(basename "$ZIP")"
[ -f "$ZIP.sha256" ] || fail "缺少校验和文件 $(basename "$ZIP").sha256"
(cd "$(dirname "$ZIP")" && shasum -a 256 -c "$(basename "$ZIP").sha256" >/dev/null) || fail "zip sha256 不匹配"
unzip -tq "$ZIP" >/dev/null || fail "zip 校验失败：$ZIP"
unzip -l "$ZIP" | grep -q "MikanHub.app/Contents/MacOS/MikanHub" || fail "zip 内缺少可执行文件"

# 解包复验：用户拿到的就是 zip，里面的 .app 必须与刚构建的完全一致并能通过签名校验
UNPACK="$(mktemp -d "${TMPDIR:-/tmp}/mikanhub-verify.XXXXXX")"
trap 'rm -rf "$UNPACK"' EXIT
ditto -x -k "$ZIP" "$UNPACK"
UAPP="$UNPACK/MikanHub.app"
[ -d "$UAPP" ] || fail "zip 解包后没有 MikanHub.app"
[ "$($PB -c 'Print :CFBundleShortVersionString' "$UAPP/Contents/Info.plist")" = "$EXPECTED_VERSION" ] || fail "zip 内 App 版本与本次构建不一致"
cmp -s "$UAPP/Contents/MacOS/MikanHub" "$EXE" || fail "zip 内可执行文件与刚构建的不一致"
cmp -s "$UAPP/Contents/Info.plist" "$PLIST" || fail "zip 内 Info.plist 与刚构建的不一致"
if [ "${MIKANHUB_SKIP_CODESIGN:-0}" != "1" ]; then
  codesign --verify --deep --strict "$UAPP" || fail "zip 内 App 的签名校验失败"
fi
pass "zip $(basename "$ZIP") + sha256 + unpacked app re-verified"

# 冒烟：启动 3 秒确认进程不会立刻崩溃（CI 无图形会话也能跑菜单栏应用的初始化）
if [ "${MIKANHUB_SMOKE_LAUNCH:-1}" = "1" ]; then
  "$EXE" >/dev/null 2>&1 &
  PID=$!
  sleep 3
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
    pass "smoke launch (alive after 3s)"
  else
    wait "$PID" 2>/dev/null && CODE=0 || CODE=$?
    fail "应用启动后立即退出（exit $CODE）"
  fi
fi

echo "verify-app: all checks passed"
