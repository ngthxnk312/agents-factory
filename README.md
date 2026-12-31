<div align="center">

<img src="public/img/logo.svg" width="128" height="128" alt="Agents Factory" />

# Agents Factory

**A local control room for AI coding agents.**

Send work to Claude Code, Antigravity, Codex, Gemini CLI or any CLI agent across every project on your machine, then watch them run, review the results and keep going — from one browser tab.

[Vietnamese (Tiếng Việt)](README_vi.md) · [MIT License](LICENSE) · [PayPal Donate](https://paypal.me/ngthxnk312)

</div>

- **Zero dependencies.** Node.js ≥ 20 and the CLI of each agent you want to use (`claude`, `agy`, `codex`, `gemini`, …). No `npm install`, no build step.
- **Local only.** The server listens on `127.0.0.1` and rejects foreign origins, because it can run agents with access to your files.
- **SDLC-aware.** Ships with a set of fallback SDLC skills (ideate → plan → design → build → verify → ship → operate) that defer to your own project and machine skills.

```bash
./install.sh          # first run on a machine: config + autostart service + app launcher
./start.sh            # start (if needed) and open http://127.0.0.1:7420
node server.js        # or run in the foreground
```

## Features

**Projects and workspaces**
- Projects are discovered across installed AI agents (`~/.claude.json`, `~/.gemini/antigravity-cli`, `~/.codex`, `~/.gemini`). Open any other folder with **＋** (folder browser), reorder with drag & drop, star, hide/restore.
- Group projects into workspaces and switch between them; every view is filtered by the active workspace.

**Chat with agents**
- Each Claude chat is one long-lived `claude` process (stream-json) started in the project folder, so it loads that project's MCP servers, plugins, `AGENTS.md` / `CLAUDE.md`, skills and settings exactly like a terminal session. Text streams in live; you can send follow-ups while the agent works.
- Other agents (Antigravity, Codex, Gemini, custom) run one process per message and resume the conversation by session ID.
- **Switch agent** (⇄ in the chat header): continue a chat with another agent — e.g. Claude → Antigravity. It happens in the same chat — no new chat is created. CLI sessions are not portable, so the target agent starts a fresh session and, if you keep the context, gets a brief (original request, task list, files changed, recent conversation). "Clear context" starts it clean; picking the current agent with "Clear context" is a /clear that keeps the chat.
- Permission modes (`default`, `⏵ accept edits`, `⏸ plan`, `⏵ auto`, `bypass`) — **Shift+Tab** cycles them in the chat box. Changing the model or permission mode in the status bar saves immediately.
- **Interactive question & approval cards:** when an agent asks a question (`AskUserQuestion`, `ask_question`, or options in its reply), requests tool/command permissions, or finishes a plan (`ExitPlanMode` / `⏸ plan`), an interactive card lets you pick options, approve & switch permission mode in one click, or type custom feedback.
- `/` in the chat box lists CLI commands, skills, plugins and Hub commands (`/stop /rename /model /terminal /files /new /help`).
- Attach files by drag & drop, paste or 📎. Links and file paths in answers are clickable (file paths open in the File panel at the right line).
- A progress bar shows the current step, elapsed time, step count and the agent's todo list; subagent steps are grouped under their parent.

**Sessions**
- Sessions across Claude Code, Antigravity, Codex and Gemini CLI on the machine (terminal or Hub) can be reopened, forked, renamed, grouped by project or deleted (moved to the system trash).
- Sessions held by a background agent (`claude --bg`) can be forked, moved into the Hub (`claude stop` + resume) or attached in a terminal.
- **Background agents** panel: list `claude --bg` agents, watch any of them live (read-only), attach, or remove them.

**Files**
- File panel (Ctrl+B): project tree, drag & drop to move files/folders, upload external files or insert file paths into the chat box, view and edit files (Ctrl+S, conflict detection when the agent edits the same file), image/markdown preview, new file. Access is confined to known project folders.

**Usage**
- Token usage per day, model, project and session for the whole machine across all agents; long-term history; per-account view (usage is attributed to the account logged in at that time); 5-hour / weekly limits with reset times.
- Costs are calculated from CLI-reported session costs or estimated from token usage at public API list prices (`PRICE_PER_M`).

**Home dashboard**
- What is running right now (current step, elapsed time, todo progress), what needs attention, today's output, machine-wide cost, usage limits, a 14-day token chart, most active projects and recent chats.

**UI**
- Language dropdown with pixel-art flag icons (top bar). Light / dark / system theme, resizable and collapsible columns, links for every view (`#tab=…`, `#chat=…`, `#session=…`) so anything opens in a new tab, rich right-click menus.

## SDLC skills

The `skills/` folder holds the factory's SDLC skills (`sdlc-ideate`, `sdlc-breakdown`, `sdlc-design`, `sdlc-implement`, `sdlc-review`, `sdlc-test`, `sdlc-release`, …) in the standard `SKILL.md` format. Pick one when assigning work, or type `/sdlc-review <request>` in a chat.

Skills are grouped by role — **lead, PM, BA, SA, Dev, BE, FE, Mobile, QA, DevOps** — and cover the whole lifecycle from intake and discovery to incident handling.

They are **fallbacks only**. For each skill the Hub uses, in order:
1. the project's own skill — `<project>/.agents/skills/`, `.agent/skills/`, `.claude/skills/`, `.codex/skills/`, `.gemini/skills/`
2. your machine's skill — `~/.agents/skills/`, `~/.gemini/antigravity-cli/builtin/skills/`, `~/.claude/skills/`, `~/.codex/skills/`, `~/.gemini/config/skills/`
3. an equivalent native or plugin skill listed in the skill's `prefer:` field (e.g. `code-review`)
4. the factory's own `SKILL.md`

See [skills/README.md](skills/README.md) for the full list and how to add one.

## Agents

| Agent | How it runs | Status |
|---|---|---|
| Claude Code (`claude`) | long-lived stream-json process, `--resume` | full support |
| Antigravity (`agy`) | `agy --output-format stream-json -p=…`, `--conversation` | tested |
| Codex (`codex`) | `codex exec --json`, `codex exec resume` | per CLI docs, untested |
| Gemini CLI (`gemini`) | `gemini --output-format stream-json`, `--resume` | per CLI docs, untested |
| Custom | any CLI declared in `hub.config.json` (`{prompt}`, `{session}` placeholders) | plain-text output |

Models are **auto-discovered** from each installed CLI (`agy models`, `codex app-server` `model/list`, `@google/gemini-cli` bundle, Claude Code model catalog read from the installed build — rolling aliases with the model each resolves to, plus every concrete model offered by `/model`, with a loose-scan fallback if a future build changes its internal format — and models observed from sessions/config, and optional `modelsCmd` for custom agents), cached in `data/models-cache.json`, refreshed automatically every 6 hours or via **↻** / `/model refresh`. You can also type any brand-new model ID via **Enter custom model…** or `/model <id>`.

## Configuration

Per-machine settings live in `hub.config.json` (created from `hub.config.example.json` by `install.sh`): display name and avatar, port, data folder, Claude config folder, terminal command (an argv array with `{cwd}`/`{cmd}`, or `"Terminal"`/`"iTerm"` on macOS), extra PATH folders (`extraPath`), extra skill folders, agent binaries and models. Environment variables override it:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 7420 | web port |
| `HUB_DATA` | `./data` | runtime data folder |
| `MAX_PARALLEL` | 4 | chats running at once; the rest are queued |
| `IDLE_MINUTES` | 15 | close an idle Claude process after this long |
| `CLAUDE_BIN` | `claude` | Claude Code CLI |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code config folder |

## Autostart (Linux, systemd user service)

`install.sh` installs `~/.config/systemd/user/agents-factory.service` (runs `hub-service.sh`, which restores your shell PATH so agents and MCP servers behave as in a terminal) and an **Agents Factory** app launcher.

```bash
systemctl --user restart agents-factory   # after changing server.js
systemctl --user stop agents-factory      # stop / disable to remove autostart
tail -f hub.log                           # logs
./install.sh --uninstall                  # remove service and launcher (keeps data)
```

## Autostart (macOS, launchd)

`install.sh` detects macOS and installs instead:
- a launchd agent `~/Library/LaunchAgents/local.agents-factory.plist` (runs `hub-service.sh`, which adds Homebrew, nvm and `~/.local/bin` to PATH);
- a launcher app `~/Applications/Agents Factory.app` (Spotlight / Launchpad / Dock).

It also writes `"terminal": "Terminal"` into a new `hub.config.json`. Use `"iTerm"` for iTerm2. The first time the Hub opens a terminal, macOS asks you to allow Automation for Terminal/iTerm. If you refuse, the Hub falls back to opening a `.command` file.

```bash
launchctl kickstart -k gui/$(id -u)/local.agents-factory   # restart after changing server.js
launchctl bootout gui/$(id -u)/local.agents-factory        # stop until the next login
tail -f hub.log                                            # logs
./install.sh --uninstall                                   # remove agent and launcher (keeps data)
```

The server itself also appends the usual install folders (`~/.local/bin`, nvm, `/opt/homebrew/bin`, `/usr/local/bin`, plus `extraPath` from the config) to PATH, so agent CLIs are found however it was started.

## Development

Read [AGENTS.md](AGENTS.md) ([Vietnamese](AGENTS_vi.md)) before changing code: architecture, safe testing, security rules and lessons learned.

See [CONTRIBUTING.md](CONTRIBUTING.md) for branches, commits and pull requests, and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## Author

**ngthxnk312**

[![Donate with PayPal](https://img.shields.io/badge/PayPal-Donate-00457C?style=for-the-badge&logo=paypal&logoColor=white)](https://paypal.me/ngthxnk312)

## License

MIT — see [LICENSE](LICENSE).

## Clone traffic

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ngthxnk312/agents-factory/traffic/clones-dark.svg">
  <img src="https://raw.githubusercontent.com/ngthxnk312/agents-factory/traffic/clones.svg" alt="Clone traffic of agents-factory" width="820">
</picture>

Updated daily at 00:00 UTC by the [`traffic-chart`](.github/workflows/traffic-chart.yml) workflow. GitHub only keeps 14 days of traffic, so the history is kept on the `traffic` branch.
