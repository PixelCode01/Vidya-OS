#!/bin/sh
# Builds the GitHub Pages demo: the extension popup, unchanged, with
# demo/chrome-shim.js loaded first in place of the extension APIs and backend.
#   sh demo/build.sh _site
set -e
out=${1:-_site}
rm -rf "$out"
mkdir -p "$out/popup"
cp demo/index.html docs/walkthrough.mp4 docs/walkthrough.jpg "$out/"
cp -r extension/popup.html extension/popup.js extension/styles.css extension/icons demo/chrome-shim.js backend/mock_syllabus.json "$out/popup/"
sed -i 's#<script src="popup.js"></script>#<script src="chrome-shim.js"></script>\n  <script src="popup.js"></script>#' "$out/popup/popup.html"
grep -q chrome-shim.js "$out/popup/popup.html"
echo "built $out"
