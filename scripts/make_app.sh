#!/usr/bin/env bash
# Build Workbench.app — a real macOS bundle that owns the server.
#
# Not Electron, and not a frozen Python. A `.app` on macOS is a directory with a
# plist and an executable in it, and what this app needs to do is run one
# uvicorn process, put a window in front of it, and sit in the Dock while you
# use it. Electron would ship a second browser to display a page the browser you
# already have displays perfectly; freezing the Python would mean fighting
# pymupdf, numpy and scikit-learn's binary wheels for the rest of the project's
# life. Neither buys anything.
#
# What the bundle does need is an event loop, which is why the executable is a
# hundred lines of AppKit (scripts/app_main.m) rather than the shell script it
# used to be. The long version of that story is in app_main.m; the short version
# is that a process without an event loop cannot answer a Dock click, so it has
# to exit, and a process that has exited has no icon to close a window against.
#
# The consequence worth stating: the bundle is a *launcher*, not a copy. It
# points at this checkout and defers to its `scripts/quickstart.sh`, so `git
# pull` updates the app and deleting the repo breaks it. That is the right trade
# for a tool you are also developing — an app that could drift from the source
# it was built from is an app that will eventually be a mystery.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO="$(pwd -P)"
NAME="Workbench"
DEST="${1:-$REPO/build}"
APP="$DEST/$NAME.app"
PORT="${WORKBENCH_PORT:-8420}"

PY="$REPO/.venv/bin/python"
[ -x "$PY" ] || { echo "No venv. Run 'make setup' first." >&2; exit 1; }

# clang, not swiftc: this has to compile against whatever Command Line Tools the
# machine happens to have, and swiftc refuses any SDK built by a different
# compiler build than the installed one — a state a partial CLT update leaves
# you in routinely. clang against the Cocoa headers just works.
command -v clang >/dev/null 2>&1 || {
  echo "  No clang. The app needs the Command Line Tools:" >&2
  echo "      xcode-select --install" >&2
  exit 1
}

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

# --- the icon ---------------------------------------------------------------
"$PY" scripts/icons.py --icns "$APP/Contents/Resources/$NAME.icns"

# --- what the Finder reads --------------------------------------------------
# WBRepository and WBPort are read by the executable at launch. They live here
# rather than being substituted into the binary, so the compiled executable is
# never patched after the linker signs it, and `defaults read` on the bundle
# tells you which checkout an installed copy is pointed at.
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>Research Workbench</string>
  <key>CFBundleIdentifier</key><string>dev.workbench.research</string>
  <key>CFBundleVersion</key><string>0.1.0</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleExecutable</key><string>$NAME</string>
  <key>CFBundleIconFile</key><string>$NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <!-- The window belongs to the browser, so this process has no window of its
       own. It still wants a Dock icon, and now it keeps one: the icon is how
       you know the server is up, closing the window leaves it there, and
       right-click → Quit is how you stop it. -->
  <key>LSBackgroundOnly</key><false/>
  <key>LSUIElement</key><false/>
  <key>NSHighResolutionCapable</key><true/>
  <!-- Asking Chrome which window is already showing the workbench, so a Dock
       click raises that one instead of opening another. Refusing this costs
       the raise and nothing else. -->
  <key>NSAppleEventsUsageDescription</key><string>Research Workbench asks Google Chrome to bring the workbench window back to the front, instead of opening another copy of it.</string>
  <key>WBRepository</key><string>$REPO</string>
  <key>WBPort</key><string>$PORT</string>
</dict>
</plist>
PLIST

# --- the executable ---------------------------------------------------------
# One translation unit, no build system. On Apple silicon the linker ad-hoc
# signs the result, which is what lets an unnotarised local build run at all.
clang -fobjc-arc -O2 \
  -mmacosx-version-min=12.0 \
  -framework Cocoa \
  -o "$APP/Contents/MacOS/$NAME" \
  "$REPO/scripts/app_main.m"

chmod +x "$APP/Contents/MacOS/$NAME"

# Ask the Finder to notice the new icon rather than showing a stale one.
touch "$APP"

echo
echo "  built  $APP"
echo "  drag it to /Applications, or:  make install-app"
