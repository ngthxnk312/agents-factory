#!/usr/bin/env bash
# Install Agents Factory on this machine: create hub.config.json (if missing), a service that starts on login, and an app launcher.
# Linux: systemd --user unit + .desktop entry. macOS: launchd agent + ~/Applications/Agents Factory.app.
# Usage: ./install.sh            install + start now
#        ./install.sh --uninstall remove the service and launcher (keeps data)
set -e
src="$0"; while [ -L "$src" ]; do d="$(cd -P "$(dirname "$src")" && pwd)"; src="$(readlink "$src")"; case "$src" in /*) ;; *) src="$d/$src" ;; esac; done
DIR="$(cd -P "$(dirname "$src")" && pwd)"
IS_MAC=0; [ "$(uname)" = "Darwin" ] && IS_MAC=1

# Linux
UNIT="$HOME/.config/systemd/user/agents-factory.service"
DESKTOP="$HOME/.local/share/applications/agents-factory.desktop"
ICON="$HOME/.local/share/icons/agents-factory.svg"
# macOS
LABEL="local.agents-factory"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
MACAPP="$HOME/Applications/Agents Factory.app"
GUI="gui/$(id -u)"

if [ "$1" = "--uninstall" ]; then
  if [ $IS_MAC = 1 ]; then
    launchctl bootout "$GUI/$LABEL" 2>/dev/null || true
    rm -rf "$PLIST" "$MACAPP"
  else
    systemctl --user disable --now agents-factory.service 2>/dev/null || true
    rm -f "$UNIT" "$DESKTOP" "$ICON"; systemctl --user daemon-reload
  fi
  echo "Removed the service and launcher. Data in $DIR/data has been kept."; exit 0
fi

command -v node >/dev/null || { echo "Node.js 20+ is required (node --version)"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || { echo "Node is too old, 20+ is required"; exit 1; }
if [ ! -f "$DIR/hub.config.json" ]; then
  cp "$DIR/hub.config.example.json" "$DIR/hub.config.json"
  # the example's terminal is gnome-terminal; on macOS use Terminal.app (or set "iTerm")
  [ $IS_MAC = 1 ] && node -e '
    const f = process.argv[1], c = JSON.parse(require("fs").readFileSync(f, "utf8"));
    c.terminal = "Terminal"; require("fs").writeFileSync(f, JSON.stringify(c, null, 2) + "\n");' "$DIR/hub.config.json"
  echo "Created hub.config.json — adjust the name, port, agents… for this machine."
fi
chmod +x "$DIR/hub-service.sh" "$DIR/start.sh"
[ -d "$DIR/.git" ] && git -C "$DIR" config core.hooksPath .githooks
PORT=$(node -p "try{require('$DIR/hub.config.json').port||7420}catch{7420}")

# show where each agent CLI resolves, with the same PATH the service will use
SVC_PATH="$("$DIR/hub-service.sh" --print-path 2>/dev/null || echo "$PATH")"
for b in claude agy codex gemini; do
  printf '  %-7s %s\n' "$b" "$(PATH="$SVC_PATH" command -v $b || echo '— not installed')"
done

if [ $IS_MAC = 1 ]; then
  mkdir -p "$(dirname "$PLIST")" "$MACAPP/Contents/MacOS"
  cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DIR/hub-service.sh</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>3</integer>
  <key>StandardOutPath</key><string>$DIR/hub.log</string>
  <key>StandardErrorPath</key><string>$DIR/hub.log</string>
</dict>
</plist>
PLISTEOF
  # minimal app bundle so the Hub can be opened from Launchpad / Spotlight / Dock
  cat > "$MACAPP/Contents/Info.plist" <<INFOEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Agents Factory</string>
  <key>CFBundleIdentifier</key><string>$LABEL.launcher</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
INFOEOF
  printf '#!/bin/bash\nexec "%s/start.sh"\n' "$DIR" > "$MACAPP/Contents/MacOS/launcher"
  chmod +x "$MACAPP/Contents/MacOS/launcher"

  if curl -s "http://127.0.0.1:$PORT/api/overview" >/dev/null && ! launchctl print "$GUI/$LABEL" >/dev/null 2>&1; then
    echo "The Hub is already running on port $PORT outside launchd — stop it, then run ./install.sh again (or log out and in)."
  else
    launchctl bootout "$GUI/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$GUI" "$PLIST"
    echo "Agents Factory started (launchd $LABEL): http://127.0.0.1:$PORT"
  fi
  exit 0
fi

mkdir -p "$(dirname "$UNIT")" "$(dirname "$DESKTOP")" "$(dirname "$ICON")"
cat > "$UNIT" <<UNITEOF
[Unit]
Description=Agents Factory — assign work to AI agents (http://127.0.0.1:$PORT)
After=graphical-session.target network-online.target
StartLimitIntervalSec=120
StartLimitBurst=10

[Service]
Type=simple
ExecStart=$DIR/hub-service.sh
WorkingDirectory=$DIR
Restart=always
RestartSec=3
StandardOutput=append:$DIR/hub.log
StandardError=append:$DIR/hub.log

[Install]
WantedBy=graphical-session.target
UNITEOF

cp "$DIR/public/img/logo.svg" "$ICON"
cat > "$DESKTOP" <<APPEOF
[Desktop Entry]
Type=Application
Name=Agents Factory
Comment=Assign work to Claude / Antigravity / Codex / Gemini across all projects
Exec=$DIR/start.sh
Icon=$ICON
Terminal=false
Categories=Development;
APPEOF
update-desktop-database "$(dirname "$DESKTOP")" >/dev/null 2>&1 || true

systemctl --user daemon-reload
systemctl --user enable agents-factory.service >/dev/null
if curl -s "http://127.0.0.1:$PORT/api/overview" >/dev/null; then
  echo "The Hub is already running on port $PORT — the service will take over from the next login (or: systemctl --user restart agents-factory)."
else
  systemctl --user start agents-factory.service && echo "Agents Factory started: http://127.0.0.1:$PORT"
fi
