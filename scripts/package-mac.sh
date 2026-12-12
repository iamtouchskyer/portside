#!/bin/sh
set -eu

product=$(node -p "require('./package.json').productName")
output="$PWD/dist/$product-darwin-arm64"
rm -rf -- "$output"
electron-packager . "$product" --platform=darwin --arch=arm64 --out=dist \
  --icon=assets/icon.icns --app-bundle-id=local.portside.desktop \
  --ignore='^/dist' --ignore='^/test' --ignore='^/design' --no-asar --overwrite

app="$PWD/dist/$product-darwin-arm64/$product.app"
cmp assets/icon.icns "$app/Contents/Resources/electron.icns"
test -f "$app/Contents/Resources/app/vendor/portside/scripts/portside_import.py"
test -f "$app/Contents/Resources/app/vendor/portside/scripts/client_install.py"
test -f "$app/Contents/Resources/app/vendor/portside/scripts/setup_client.py"
test -f "$app/Contents/Resources/app/node_modules/zod/package.json"
/usr/libexec/PlistBuddy -c 'Add :NSLocalNetworkUsageDescription string 连接局域网主机以访问项目工作区和共享资料。' "$app/Contents/Info.plist"
if [ -n "${PORTSIDE_SIGN_IDENTITY:-}" ]; then
  node --input-type=module -e '
    import { sign } from "@electron/osx-sign";
    await sign({
      app: process.argv[1], identity: process.env.PORTSIDE_SIGN_IDENTITY, platform: "darwin",
      ignore: [file => file.endsWith(".pak")],
    });
  ' "$app"
else
  codesign --force --deep --sign - "$app"
fi
codesign --verify --deep --strict "$app"
