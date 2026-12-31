#!/usr/bin/env bash
# Run Agents Factory under a login service: systemd --user on Linux, launchd on macOS.
# Neither reads ~/.bashrc / ~/.zshrc, so rebuild PATH / tooling here so Claude and MCP behave like in a terminal.
src="$0"; while [ -L "$src" ]; do d="$(cd -P "$(dirname "$src")" && pwd)"; src="$(readlink "$src")"; case "$src" in /*) ;; *) src="$d/$src" ;; esac; done
cd "$(cd -P "$(dirname "$src")" && pwd)" || exit 1

[ -f "$HOME/.profile" ] && . "$HOME/.profile" >/dev/null 2>&1
# Homebrew (Apple Silicon: /opt/homebrew, Intel: /usr/local) and Linuxbrew
for b in /opt/homebrew/bin/brew /usr/local/bin/brew /home/linuxbrew/.linuxbrew/bin/brew; do
  [ -x "$b" ] && { eval "$("$b" shellenv)"; break; }
done
export SDKMAN_DIR="$HOME/.sdkman" NVM_DIR="$HOME/.nvm" PYENV_ROOT="$HOME/.pyenv"
for d in "$SDKMAN_DIR"/candidates/*/current/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done
for d in "$NVM_DIR"/versions/node/*/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done
[ -d "$SDKMAN_DIR/candidates/java/current" ] && export JAVA_HOME="$SDKMAN_DIR/candidates/java/current"
PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$PYENV_ROOT/shims:$PYENV_ROOT/bin:$PATH:/usr/local/bin:/snap/bin"
export PATH
# install.sh uses this to show where each agent CLI resolves under the service PATH
[ "$1" = "--print-path" ] && { echo "$PATH"; exit 0; }
exec /usr/bin/env node server.js
