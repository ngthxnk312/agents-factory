#!/usr/bin/env bash
# Open Agents Factory: start the server if not running (preferring the login service: systemd on Linux, launchd on macOS), then open the browser
src="$0"; while [ -L "$src" ]; do d="$(cd -P "$(dirname "$src")" && pwd)"; src="$(readlink "$src")"; case "$src" in /*) ;; *) src="$d/$src" ;; esac; done
cd "$(cd -P "$(dirname "$src")" && pwd)" || exit 1

LABEL="local.agents-factory"
PORT="${PORT:-$(node -p "try{require('./hub.config.json').port||7420}catch{7420}" 2>/dev/null || echo 7420)}"
if ! curl -s "http://127.0.0.1:$PORT/api/overview" >/dev/null; then
  if [ "$(uname)" = "Darwin" ] && launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
    launchctl kickstart "gui/$(id -u)/$LABEL"
  elif command -v systemctl >/dev/null && systemctl --user cat agents-factory.service >/dev/null 2>&1; then
    systemctl --user start agents-factory.service
  else
    nohup ./hub-service.sh >> hub.log 2>&1 &
  fi
  for i in $(seq 1 20); do curl -s "http://127.0.0.1:$PORT/api/overview" >/dev/null && break; sleep 0.3; done
fi
if [ "$1" != "--no-open" ]; then
  if [ "$(uname)" = "Darwin" ]; then open "http://127.0.0.1:$PORT"; else xdg-open "http://127.0.0.1:$PORT" >/dev/null 2>&1 & fi
fi
echo "Agents Factory: http://127.0.0.1:$PORT  (log: $(pwd)/hub.log)"
