#!/usr/bin/env bash
# 在 macOS 上把 SwiftPM 产物组装成标准 MikanHub.app（LSUIElement 菜单栏应用 + mikanhub:// URL scheme + 橘子图标），
# 再打成免安装 zip。全程只用 Xcode 自带工具（swift / iconutil / plutil / codesign / ditto），零第三方依赖。
#
#   bash desktop/macos/scripts/build-app.sh
#
# 可选环境变量：
#   MIKANHUB_VERSION     版本号（默认 0.1.0）
#   MIKANHUB_BUILD       构建号（默认 1）
#   MIKANHUB_BUNDLE_ID   Bundle ID（默认 org.mikanhub.mac）
#   MIKANHUB_UNIVERSAL   1 = arm64 + x86_64 通用二进制（默认 1，失败时明确报错而不是静默降级）
#   MIKANHUB_SKIP_CODESIGN=1 跳过 ad-hoc 签名
set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
  echo "build-app.sh 只能在 macOS 上运行" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${MIKANHUB_VERSION:-0.1.0}"
BUILD="${MIKANHUB_BUILD:-1}"
BUNDLE_ID="${MIKANHUB_BUNDLE_ID:-org.mikanhub.mac}"
UNIVERSAL="${MIKANHUB_UNIVERSAL:-1}"
DIST="$ROOT/dist"
APP="$DIST/MikanHub.app"
ZIP="$DIST/MikanHub-macOS-${VERSION}.zip"

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "MIKANHUB_VERSION 必须形如 1.2.3" >&2; exit 64; }
[[ "$BUILD" =~ ^[0-9]+$ ]] || { echo "MIKANHUB_BUILD 必须是正整数" >&2; exit 64; }
[[ "$BUNDLE_ID" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]] || { echo "MIKANHUB_BUNDLE_ID 格式无效" >&2; exit 64; }

echo "==> swift build (release, version $VERSION build $BUILD)"
BUILD_ARGS=(--package-path "$ROOT" -c release --product MikanHubApp)
if [ "$UNIVERSAL" = "1" ]; then
  BUILD_ARGS+=(--arch arm64 --arch x86_64)
fi
swift build "${BUILD_ARGS[@]}"
BIN_DIR="$(swift build "${BUILD_ARGS[@]}" --show-bin-path)"
EXE="$BIN_DIR/MikanHubApp"
[ -x "$EXE" ] || { echo "找不到构建产物：$EXE" >&2; exit 1; }

echo "==> assemble $APP"
rm -rf "$APP" "$ZIP" "$ZIP.sha256"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$EXE" "$APP/Contents/MacOS/MikanHub"
chmod 755 "$APP/Contents/MacOS/MikanHub"
sed -e "s/__BUNDLE_ID__/${BUNDLE_ID}/g" -e "s/__VERSION__/${VERSION}/g" -e "s/__BUILD__/${BUILD}/g" \
  "$ROOT/Resources/Info.plist" > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"
plutil -lint "$APP/Contents/Info.plist"

echo "==> render AppIcon.icns"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/mikanhub-icon.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
swift "$ROOT/scripts/make-icon.swift" "$WORK/AppIcon.iconset"
iconutil -c icns "$WORK/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

if [ "${MIKANHUB_SKIP_CODESIGN:-0}" != "1" ]; then
  echo "==> ad-hoc codesign（无 Apple 开发者证书；首次打开需右键「打开」或移除隔离属性，见 README）"
  codesign --force --deep --sign - --timestamp=none "$APP"
fi

echo "==> package $ZIP"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"
(cd "$DIST" && shasum -a 256 "$(basename "$ZIP")" > "$(basename "$ZIP").sha256")
echo "==> done"
echo "    app: $APP"
echo "    zip: $ZIP"
cat "$ZIP.sha256"
