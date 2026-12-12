#!/usr/bin/env bash
# Build and sign the Tizen widget, then write the sssp_config.xml the panel's
# "Custom" content source reads before it downloads the .wgt.
#
#   tools/package.sh [security-profile]     # default profile name: PartridgeWorks
#
# Needs Tizen Studio CLI (~/tizen-studio/tools/ide/bin/tizen) and a security
# profile created in Certificate Manager with a Samsung distributor certificate
# that includes this panel's DUID. See README.md, "Setup".
set -euo pipefail
cd "$(dirname "$0")/.."
PROFILE="${1:-PartridgeWorks}"
TIZEN="${TIZEN_CLI:-$HOME/tizen-studio/tools/ide/bin/tizen}"
[ -x "$TIZEN" ] || { echo "Tizen CLI not found at $TIZEN (set TIZEN_CLI)"; exit 1; }
VERSION=$(sed -n 's/.*<widget[^>]*version="\([^"]*\)".*/\1/p' app/config.xml | head -1)
[ -n "$VERSION" ] || VERSION=$(grep -o 'version="[0-9.]*"' app/config.xml | head -2 | tail -1 | cut -d'"' -f2)
PKG=$(grep -o 'package="[^"]*"' app/config.xml | cut -d'"' -f2)
[ ${#PKG} -eq 10 ] || { echo "package id must be 10 characters, got '$PKG'"; exit 1; }

rm -rf build dist && mkdir -p build dist
# Only ship what the app needs (no tests, tools, docs).
cp -R app/. build/
"$TIZEN" package -t wgt -s "$PROFILE" -- build
WGT=$(ls build/*.wgt | head -1)
mv "$WGT" "dist/$PKG.wgt"
SIZE=$(stat -f%z "dist/$PKG.wgt" 2>/dev/null || stat -c%s "dist/$PKG.wgt")
cat > dist/sssp_config.xml <<XML
<?xml version="1.0" encoding="UTF-8"?>
<widget>
  <ver>$VERSION</ver>
  <size>$SIZE</size>
  <widgetname>$PKG</widgetname>
  <webtype>tizen</webtype>
</widget>
XML
echo "Built dist/$PKG.wgt ($SIZE bytes, v$VERSION) and dist/sssp_config.xml"
echo "Serve with: node tools/dev-server.js   then Custom app URL = http://<mac-ip>:8790/install"
