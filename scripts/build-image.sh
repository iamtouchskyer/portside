#!/bin/sh
set -eu

version=$(node -p "require('./package.json').version")
product=$(node -p "require('./package.json').productName")
base="$PWD/dist"
app="$base/$product-darwin-arm64/$product.app"
image="$base/$product-$version-macos-arm64.dmg"
temp=$(mktemp -d "${TMPDIR:-/tmp}/portside-image.XXXXXX")
trap 'rm -rf -- "$temp"' EXIT

mkdir "$temp/volume"
ditto "$app" "$temp/volume/$product.app"
ln -s /Applications "$temp/volume/Applications"
candidate="$temp/$product.dmg"
hdiutil create -quiet -fs HFS+ -format UDZO -volname "$product" -srcfolder "$temp/volume" "$candidate"

if [ -n "${PORTSIDE_SIGN_IDENTITY:-}" ]; then
  codesign --force --timestamp --sign "$PORTSIDE_SIGN_IDENTITY" "$candidate"
fi
if [ -n "${PORTSIDE_NOTARY_PROFILE:-}" ]; then
  xcrun notarytool submit "$candidate" --keychain-profile "$PORTSIDE_NOTARY_PROFILE" --wait
  xcrun stapler staple "$candidate"
  xcrun stapler validate "$candidate"
fi
hdiutil verify -quiet "$candidate"
mv -f "$candidate" "$image"
printf '%s\n' "$image"
