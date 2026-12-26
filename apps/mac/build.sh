#!/bin/sh
# Builds searchbr.app with the web app and the local index (dist/idx) inside, and installs it in ~/Applications.
#   sh apps/mac/build.sh            build + install
#   sh apps/mac/build.sh --no-install
# Needs: Xcode Command Line Tools (swiftc), Google Chrome (only to draw the icon), an index in dist/idx.
set -eu
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
OUT="$ROOT/apps/mac/build"
APP="$OUT/searchbr.app"
VERSION=$(node -p "require('./package.json').version")

[ -f dist/idx/manifest.json ] || { echo "no index in dist/idx: run pnpm index:build first" >&2; exit 1; }

echo "1/5 web app"
pnpm -s web:build >/dev/null

echo "2/5 bundle"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/site"
cp -R apps/web/dist/. "$APP/Contents/Resources/site/"
rm -rf "$APP/Contents/Resources/site/idx"
mkdir -p "$APP/Contents/Resources/site/idx"
cp dist/idx/*.bin dist/idx/manifest.json "$APP/Contents/Resources/site/idx/"
[ -f dist/idx/crawl.json ] && cp dist/idx/crawl.json "$APP/Contents/Resources/site/idx/"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>searchbr</string>
  <key>CFBundleDisplayName</key><string>searchbr</string>
  <key>CFBundleIdentifier</key><string>dev.rodrigogomes.searchbr</string>
  <key>CFBundleExecutable</key><string>searchbr</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.reference</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>MIT License, Rodrigo Gomes</string>
</dict>
</plist>
PLIST

echo "3/5 icon"
ICONSET="$OUT/AppIcon.iconset"
rm -rf "$ICONSET" && mkdir -p "$ICONSET"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --default-background-color=00000000 --window-size=1024,1024 \
  --screenshot="$OUT/icon-1024.png" "file://$ROOT/apps/mac/icon.svg" >/dev/null 2>&1
for s in 16 32 128 256 512; do
  sips -z $s $s "$OUT/icon-1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  sips -z $d $d "$OUT/icon-1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"

echo "4/5 compile"
swiftc -O -target arm64-apple-macos13 -o "$APP/Contents/MacOS/searchbr" apps/mac/Sources/main.swift \
  -framework AppKit -framework WebKit
codesign --force --deep --sign - "$APP" >/dev/null 2>&1

if [ "${1:-}" = "--no-install" ]; then
  echo "5/5 built: $APP"
  exit 0
fi
echo "5/5 install"
mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/searchbr.app"
cp -R "$APP" "$HOME/Applications/searchbr.app"
du -sh "$HOME/Applications/searchbr.app" | awk '{print "installed: ~/Applications/searchbr.app (" $1 ")"}'
