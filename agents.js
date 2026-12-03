'use strict';
// AI agents the Hub can drive. Claude Code runs as a process that lives for the whole chat (see server.js);
// other agents run once per message in non-interactive mode, emit line-delimited JSON, and resume sessions by ID.
//
// Each adapter:
//   args(t, text, ctx)  → command-line argument array for one turn
//   parse(obj, h)       → converts one JSON line into events via h: session/delta/text/thinking/tool/toolResult/result
//                         h.result({ ok, text, textKey?, params? }): textKey is a server.* i18n key used when text is empty
//   discover(ctx)       → async live model discovery returning { models: [[id, label], ...], source }
//   resumeCmd(t)        → command to reopen the session in a terminal
//   modes               → supported permission modes (same names as Claude so the UI can share them)
// Add custom agents in hub.config.json → agents.<name> = { bin, args: [..."{prompt}"], resumeArgs: [..."{session}", "{prompt}"], modelsCmd?: [...] }
// (custom agents print plain text to stdout; the Hub shows it verbatim).

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const permArgs = (t, map) => map[t.permissionMode || ''] || [];

// Turn a raw model slug (e.g. "gpt-5.4", "gemini-3.1-pro-preview", "claude-opus-4-6") into a readable label
function formatModelLabel(id) {
  const s = String(id || '').trim();
  if (!s) return '';
  if (s === 'auto') return 'Auto';
  if (s === 'opus[1m]') return 'Opus 1M';
  const alias = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', pro: 'Pro', flash: 'Flash', 'flash-lite': 'Flash Lite' };
  if (alias[s.toLowerCase()]) return alias[s.toLowerCase()];
  // Normalize known prefixes & suffixes cleanly
  let out = s
    .replace(/^gpt-/i, 'GPT-')
    .replace(/^claude-/i, 'Claude ')
    .replace(/^gemini-/i, 'Gemini ')
    .replace(/^gemma-/i, 'Gemma ');
  // Convert hyphenated version pairs in Claude IDs (e.g. "opus-4-6" -> "opus 4.6", drop trailing 8-digit dates in display? Keep short date if needed)
  out = out.replace(/\b(\d+)-(\d+)\b(?!-\d{2}\b)/g, '$1.$2');
  const words = out.split(/[-_\s]+/).filter(Boolean).map(w => {
    const lw = w.toLowerCase();
    if (/^gpt$/i.test(w)) return 'GPT';
    if (/^oss$/i.test(w)) return 'OSS';
    if (/^it$/i.test(w)) return 'IT';
    if (/^\d+b$/i.test(w)) return w.toUpperCase();
    if (/^a\d+b$/i.test(w)) return w.toUpperCase();
    if (/^xhigh$/i.test(w)) return '(XHigh)';
    if (/^(high|medium|low|preview|customtools)$/.test(lw)) {
      if (lw === 'customtools') return '(Custom Tools)';
      return `(${lw[0].toUpperCase()}${lw.slice(1)})`;
    }
    if (/^o\d/.test(lw)) return lw;
    if (/^\d/.test(w)) return w;
    return w[0].toUpperCase() + w.slice(1);
  });
  return words.join(' ').replace(/\bGPT\s+(\d)/g, 'GPT-$1').replace(/\s+/g, ' ').trim();
}

// Merge multiple model lists ([id, label] or string) deduplicating by id, preserving order and preferring richer labels
function mergeModels(...lists) {
  const map = new Map();
  for (const list of lists) {
    for (const item of list || []) {
      const id = String(Array.isArray(item) ? item[0] : (item && (item.id || item.model || item.slug)) || item || '').trim();
      if (!id || id === 'none' || id === '<synthetic>') continue;
      let label = Array.isArray(item) ? String(item[1] || '').trim()
        : (item && typeof item === 'object' ? String(item.label || item.displayName || item.display_name || item.name || '').trim() : '');
      if (!label || label === id) label = formatModelLabel(id);
      const prev = map.get(id);
      if (!prev) map.set(id, label);
      else if (prev === id || (label !== id && prev === formatModelLabel(id) && label.length > prev.length)) map.set(id, label);
    }
  }
  return [...map.entries()];
}

function readJsonSafe(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

// Resolve an executable name on PATH (or an explicit path) to its real file on disk
function resolveBinPath(bin) {
  if (!bin) return null;
  const tryReal = p => { try { return fs.realpathSync(p); } catch { return null; } };
  if (bin.includes(path.sep)) return tryReal(bin);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const hit = tryReal(path.join(dir, bin));
    if (hit) return hit;
  }
  return null;
}

// Parse generic CLI output: JSON array (strings, [id, label], or {id, name}) OR whitespace-separated "<id>  <label>" lines
function parseModelOutput(raw) {
  const clean = String(raw || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const trimmed = clean.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : (parsed.data || parsed.models || []);
      if (Array.isArray(arr) && arr.length) return mergeModels(arr);
    } catch { /* fall through to line parser */ }
  }
  const out = [];
  for (const rawLine of clean.split('\n')) {
    // CLI spinners overwrite the current line via \r — keep only the final segment
    const line = rawLine.split('\r').pop().trim();
    if (!line || /^(fetching|loading|model|id|available|-+=)/i.test(line)) continue;
    const m = line.match(/^([a-z0-9][a-z0-9._:/[\]-]+)(?:\t+|\s{2,})(.+)$/i);
    if (m) out.push([m[1].trim(), m[2].trim()]);
    else if (/^[a-z0-9][a-z0-9._:/[\]-]+$/i.test(line) && line.includes('-')) out.push([line, formatModelLabel(line)]);
  }
  return mergeModels(out);
}

// Query Codex CLI's official `codex app-server` JSON-RPC endpoint for its live model catalog
function discoverCodexRpc(bin, timeoutMs = 10000) {
  return new Promise(resolve => {
    let done = false;
    const finish = val => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
      resolve(val);
    };
    let child;
    try {
      child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    const timer = setTimeout(() => finish(null), timeoutMs);
    let buf = '';
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdout.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1 && m.result) {
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} }) + '\n');
          } catch { finish(null); }
        } else if (m.id === 2) {
          const list = (m.result && m.result.data) || [];
          const visible = list.filter(x => x && !x.hidden);
          visible.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));
          const models = mergeModels(visible.map(x => {
            const id = x.id || x.model;
            const name = x.displayName && x.displayName !== id ? x.displayName : formatModelLabel(id);
            return [id, name];
          }));
          finish(models.length ? { models, source: 'rpc' } : null);
        }
      }
    });
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agents-factory', version: '1.0.0' } } }) + '\n');
    } catch { finish(null); }
  });
}

// Read live Gemini CLI model list from its installed JS bundle (instant, tracks every CLI upgrade without spawning Node)
function discoverGeminiBundle(bin, geminiDir) {
  const models = [];
  const settings = geminiDir ? readJsonSafe(path.join(geminiDir, 'settings.json')) : null;
  const cfgModel = settings && ((settings.model && (settings.model.name || settings.model)) || settings.defaultModel);
  if (typeof cfgModel === 'string' && cfgModel.trim()) models.push([cfgModel.trim(), formatModelLabel(cfgModel.trim())]);

  const realBin = resolveBinPath(bin);
  if (realBin) {
    const dir = path.dirname(realBin);
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.js')); } catch { files = []; }
    for (const f of files) {
      let src;
      try { src = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
      const idx = src.indexOf('VALID_GEMINI_MODELS');
      if (idx < 0) continue;
      const block = src.slice(Math.max(0, idx - 1600), idx + 900);
      const vars = {};
      for (const m of block.matchAll(/(?:var|const|let)\s+([A-Z0-9_]+)\s*=\s*["']([^"']+)["']/g)) vars[m[1]] = m[2];
      const setM = block.match(/VALID_GEMINI_MODELS\s*=\s*(?:\/\*[\s\S]*?\*\/\s*)?new Set\(\[([^\]]+)\]\)/);
      if (setM) {
        const ids = setM[1].split(',').map(x => x.trim()).map(k => vars[k] || k.replace(/^["']|["']$/g, ''))
          .filter(v => v && v !== 'none' && !/embedding/i.test(v));
        if (ids.length) {
          models.unshift(['auto', 'Auto']);
          for (const id of ids) models.push([id, formatModelLabel(id)]);
          return { models: mergeModels(models), source: 'bundle' };
        }
      }
    }
  }
  return models.length ? { models: mergeModels([['auto', 'Auto']], models), source: 'config' } : null;
}

// Read Claude Code's own model catalog from its installed build (native binary or npm cli.js).
// The build embeds: latest_per_family:{opus:"claude-opus-5-5",...} (what each rolling alias resolves to),
// {id:"claude-…",family:"…",display_name:"…"} records (labels) and the model picker state (model_selector_state →
// thinking_by_model ids = the concrete models offered in /model). Streamed in chunks, memoised per file version.
// Those shapes are internal to Claude Code, so a loose scan of every quoted "claude-<family>-<n>[-<n>]" id runs alongside
// and is used when a future build changes them: newest version per family = alias target, a few newest per family listed.
const CLAUDE_FAMILY_ORDER = ['opus', 'sonnet', 'haiku', 'fable'];
// Newest version first: "claude-opus-5-5" > "claude-opus-5" > "claude-opus-4-8"
const claudeVersionOf = id => (String(id).match(/-(\d+(?:-\d+)?)(?:-\d{8})?$/) || [, '0'])[1].split('-').map(Number);
const byClaudeVersionDesc = (a, b) => {
  const va = claudeVersionOf(a), vb = claudeVersionOf(b);
  return (vb[0] - va[0]) || ((vb[1] || 0) - (va[1] || 0));
};
const claudeCatalogMemo = new Map(); // `${realPath}:${size}:${mtimeMs}` -> catalog | null
const LOOSE_PER_FAMILY = 3;
// Catalog from loose ids only. Families whose newest major version lags the overall newest by 2+ are retired lines.
function looseCatalog(loose) {
  const fams = Object.entries(loose).map(([f, ids]) => [f, [...ids].sort(byClaudeVersionDesc)]);
  const newestMajor = Math.max(0, ...fams.map(([, ids]) => claudeVersionOf(ids[0])[0]));
  const latest = {}, picker = [];
  for (const [f, ids] of fams) {
    const major = claudeVersionOf(ids[0])[0];
    if (major < newestMajor - 1) continue;
    // Only families Claude Code is known to accept as --model aliases get one; any other family lists concrete ids only
    if (CLAUDE_FAMILY_ORDER.includes(f)) latest[f] = ids[0];
    picker.push(...ids.filter(id => claudeVersionOf(id)[0] >= major - 1).slice(0, LOOSE_PER_FAMILY));
  }
  return picker.length ? { latest, labels: {}, picker, main: [], loose: true } : null;
}
function scanClaudeBuild(file) {
  return new Promise(resolve => {
    const latest = {}, labels = {}, picker = new Set(), main = new Set(), loose = {};
    const OVERLAP = 64 * 1024;
    let tail = '';
    const scan = text => {
      for (const m of text.matchAll(/latest_per_family:\{([^}]{1,400})\}/g))
        for (const p of m[1].matchAll(/([a-z]+):"(claude-[a-z0-9-]+)"/g)) latest[p[1]] = p[2];
      for (const m of text.matchAll(/\{id:"(claude-[a-z0-9-]+)",family:"([a-z]+)",display_name:"([^"]{1,40})"/g)) labels[m[1]] = m[3];
      for (const m of text.matchAll(/\{id:"(claude-[a-z0-9-]+)",name:"[^"]{1,40}",short_name:"[^"]{1,20}",description:"[^"]{0,120}",section:"main"/g)) main.add(m[1]);
      for (const m of text.matchAll(/model_selector_state:\[\{id:"cc",model:"[^"]+",thinking:\{[^}]*\},thinking_by_model:\[((?:\{id:"[^"]+",thinking:\{[^}]*\}\},?){1,40})/g))
        for (const p of m[1].matchAll(/\{id:"(claude-[a-z0-9-]+)"/g)) picker.add(p[1]);
      for (const m of text.matchAll(/["'`](claude-([a-z]+)-\d{1,2}(?:-\d{1,2})?)["'`]/g)) (loose[m[2]] = loose[m[2]] || new Set()).add(m[1]);
    };
    const stream = fs.createReadStream(file, { highWaterMark: 8 * 1024 * 1024 });
    stream.on('data', chunk => {
      const text = tail + chunk.toString('latin1');
      scan(text);
      tail = text.slice(-OVERLAP);
    });
    stream.on('error', () => resolve(null));
    stream.on('end', () => resolve(Object.keys(latest).length || picker.size
      ? { latest, labels, picker: [...picker], main: [...main] }
      : looseCatalog(loose)));
  });
}
async function readClaudeCatalog(bin) {
  const real = resolveBinPath(bin);
  if (!real) return null;
  let st;
  try { st = fs.statSync(real); } catch { return null; }
  const key = `${real}:${st.size}:${st.mtimeMs}`;
  if (!claudeCatalogMemo.has(key)) {
    claudeCatalogMemo.clear(); // only the current build matters
    claudeCatalogMemo.set(key, await scanClaudeBuild(real));
  }
  return claudeCatalogMemo.get(key);
}
function claudeModelsFromCatalog(cat) {
  const label = id => cat.labels[id] || formatModelLabel(id).replace(/^Claude /, '');
  const fams = [...CLAUDE_FAMILY_ORDER.filter(f => cat.latest[f]), ...Object.keys(cat.latest).filter(f => !CLAUDE_FAMILY_ORDER.includes(f))];
  const aliases = [];
  for (const f of fams) {
    const name = f[0].toUpperCase() + f.slice(1);
    aliases.push([f, `${name} · latest (${label(cat.latest[f])})`]);
    if (f === 'opus') aliases.push(['opus[1m]', `Opus 1M · latest (${label(cat.latest[f])})`]);
  }
  const famRank = id => { const i = CLAUDE_FAMILY_ORDER.findIndex(f => id.includes(`-${f}-`) || id.endsWith(`-${f}`)); return i < 0 ? 99 : i; };
  const concrete = [...new Set([...cat.main, ...cat.picker])]
    .sort((a, b) => (famRank(a) - famRank(b)) || byClaudeVersionDesc(a, b))
    .map(id => [id, label(id)]);
  return mergeModels(aliases, concrete);
}

const ADAPTERS = {
  claude: {
    label: 'Claude Code', icon: '✦', color: '#d97757', bin: 'claude', builtin: true,
    // Rolling aliases always resolve to the newest release; the live list (aliases + concrete IDs offered by /model)
    // is read from the installed Claude Code build, so a CLI upgrade brings new models without touching this file.
    models: [['opus', 'Opus'], ['opus[1m]', 'Opus 1M'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['fable', 'Fable']],
    modes: ['', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
    async discover(ctx = {}) {
      const extra = [];
      const uSettings = ctx.claudeDir ? readJsonSafe(path.join(ctx.claudeDir, 'settings.json')) : null;
      if (uSettings && typeof uSettings.model === 'string' && uSettings.model.trim()) extra.push(uSettings.model.trim());
      const cJson = ctx.home ? readJsonSafe(path.join(ctx.home, '.claude.json')) : null;
      if (cJson && typeof cJson.model === 'string' && cJson.model.trim()) extra.push(cJson.model.trim());
      const obs = (ctx.observed || []).filter(id => /^(claude-|opus|sonnet|haiku|fable)/i.test(id));
      const cat = await readClaudeCatalog(ctx.bin || 'claude').catch(() => null);
      if (cat) {
        const live = claudeModelsFromCatalog(cat);
        const withLabels = ids => ids.map(id => {
          const base = id.replace(/\[1m\]$/i, ''), suffix = base === id ? '' : ' 1M';
          return [id, cat.labels[base] ? cat.labels[base] + suffix : formatModelLabel(id)];
        });
        return { models: mergeModels(live, withLabels(extra), withLabels(obs)), source: cat.loose ? 'scan' : 'bundle' };
      }
      const merged = mergeModels(ADAPTERS.claude.models, extra, obs);
      return { models: merged, source: obs.length || extra.length ? 'observed' : 'aliases' };
    },
    resumeCmd: t => (t.sessionId ? `claude --resume ${t.sessionId}` : 'claude'),
  },

  // Google Antigravity CLI — `agy --output-format stream-json -p=...`
  agy: {
    label: 'Antigravity', icon: '🪐', color: '#4f7cff', bin: 'agy',
    models: [],
    modes: ['', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
    discover(ctx = {}) {
      return new Promise(resolve => {
        execFile(ctx.bin || 'agy', ['models'], { timeout: 15000, maxBuffer: 2e6 }, (err, out) => {
          if (err || !out) return resolve(null);
          const models = parseModelOutput(out);
          resolve(models.length ? { models, source: 'cli' } : null);
        });
      });
    },
    args(t, text, ctx) {
      return ['--output-format', 'stream-json',
        ...(t.sessionId ? ['--conversation', t.sessionId] : []),
        ...(t.model ? ['--model', t.model] : []),
        ...(t.effort ? ['--effort', t.effort] : []),
        ...permArgs(t, { '': ['--mode', 'accept-edits'], plan: ['--mode', 'plan'], acceptEdits: ['--mode', 'accept-edits'], auto: ['--mode', 'auto'], bypassPermissions: ['--dangerously-skip-permissions'] }),
        '--add-dir', ctx.uploads,
        `-p=${text}`];
    },
    parse(m, h) {
      if (m.event === 'init') return h.session(m.conversation_id, m.init && m.init.model, { tools: (m.init && m.init.tools || []).length });
      if (m.event === 'step_update') {
        const s = m.step_update || {};
        if (s.usage || m.usage) {
          const u = s.usage || m.usage;
          h.usage && h.usage({ in: u.input_tokens, out: (u.output_tokens || 0) + (u.thinking_tokens || 0), cr: u.cache_read_tokens || u.cache_read_input_tokens });
        }
        if (s.step_type === 'agent_response') {
          if (s.text_delta) h.delta(s.text_delta);
          if (s.thinking_delta) h.thinkingDelta(s.thinking_delta);
          if (s.state === 'DONE') h.flush();
        } else if (s.step_type === 'tool' || s.step_type === 'ask_question') {
          const info = s.tool_info || {};
          const tname = s.tool_name || info.name || (s.step_type === 'ask_question' ? 'ask_question' : 'tool');
          if (s.state === 'ACTIVE' || s.step_type === 'ask_question') h.tool('s' + s.step_index, tname, info.parameters || s.parameters || s.args || {});
          if (s.state === 'DONE' || s.state === 'ERROR' || s.state === 'CANCELED') h.toolResult('s' + s.step_index, s.state !== 'DONE', info.output || info.result || '');
        }
        if (h.pollTranscript) h.pollTranscript();
        return;
      }
      if (m.event === 'result') {
        const r = m.result || {}, u = r.usage || m.usage || {};
        const denialItems = (r.denied_actions || []).map(d => ({ name: d.display_name || d.action || 'tool', brief: d.command || d.path || d.description || '' }));
        h.result({ ok: r.status === 'SUCCESS', text: r.error || r.response || '', in: u.input_tokens || u.total_input_tokens, out: (u.output_tokens || 0) + (u.thinking_tokens || 0), cr: u.cache_read_tokens || u.cache_read_input_tokens, cw: u.cache_creation_input_tokens,
          duration: (r.duration_seconds || 0) * 1000, turns: r.num_turns, denials: denialItems.map(d => d.name), denialItems });
      }
    },
    resumeCmd: t => (t.sessionId ? `agy --conversation ${t.sessionId}` : 'agy'),
  },

  // OpenAI Codex CLI — `codex exec --json`
  codex: {
    label: 'Codex', icon: '◎', color: '#10a37f', bin: 'codex',
    models: [],
    modes: ['', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
    async discover(ctx = {}) {
      const rpc = await discoverCodexRpc(ctx.bin || 'codex');
      if (rpc && rpc.models.length) return rpc;
      // Fallback: local Codex cache (~/.codex/models_cache.json) and config.toml
      const list = [];
      if (ctx.codexDir) {
        const cache = readJsonSafe(path.join(ctx.codexDir, 'models_cache.json'));
        if (cache && Array.isArray(cache.models)) {
          const vis = cache.models.filter(m => m && m.visibility !== 'hide').sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
          for (const m of vis) list.push([m.slug || m.id, m.display_name || formatModelLabel(m.slug || m.id)]);
        }
        try {
          const toml = fs.readFileSync(path.join(ctx.codexDir, 'config.toml'), 'utf8');
          const mm = toml.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
          if (mm) list.unshift([mm[1], formatModelLabel(mm[1])]);
        } catch { /* no config.toml */ }
      }
      const merged = mergeModels(list);
      return merged.length ? { models: merged, source: 'cache' } : null;
    },
    args(t, text, ctx) {
      const common = ['--json', '--skip-git-repo-check',
        ...(t.model ? ['-m', t.model] : []),
        ...(t.effort ? ['-c', `model_reasoning_effort="${t.effort === 'max' ? 'xhigh' : t.effort}"`] : []),
        ...permArgs(t, { plan: ['-c', 'sandbox_mode="read-only"'], acceptEdits: ['--full-auto'], auto: ['--full-auto'], '': ['--full-auto'], bypassPermissions: ['--dangerously-bypass-approvals-and-sandbox'] })];
      for (const img of (ctx && ctx.images) || []) common.push('-i', img);
      return t.sessionId
        ? ['exec', 'resume', ...common, t.sessionId, text]
        : ['exec', ...(ctx && ctx.uploads ? ['--add-dir', ctx.uploads] : []), ...common, text];
    },
    parse(m, h) {
      const it = m.item || {};
      if (m.type === 'thread.started') return h.session(m.thread_id, m.model);
      if (m.type === 'item.started') {
        if (it.type === 'command_execution') return h.tool(it.id, 'shell', { command: it.command });
        if (it.type === 'web_search') return h.tool(it.id, 'web_search', { query: it.query });
        if (it.type === 'request_user_input') return h.tool(it.id || 'q', 'request_user_input', { questions: it.questions || [] });
        if (it.type === 'todo_list' && Array.isArray(it.items) && h.todos) return h.todos(it.items);
      }
      if (m.type === 'item.updated' && it.type === 'todo_list' && Array.isArray(it.items) && h.todos) return h.todos(it.items);
      if (m.type === 'item.completed') {
        if (it.type === 'agent_message') return h.text(it.text || '');
        if (it.type === 'reasoning') return h.thinking(it.text || (Array.isArray(it.summary) ? it.summary.map(s => s.text || s).join('\n') : ''));
        if (it.type === 'command_execution') return h.toolResult(it.id, it.exit_code !== 0 && it.exit_code !== undefined, it.aggregated_output || '');
        if (it.type === 'file_change') { h.tool(it.id, 'edit', { changes: it.changes }); return h.toolResult(it.id, it.status === 'failed', (it.changes || []).map(c => `${c.kind} ${c.path}`).join('\n')); }
        if (it.type === 'mcp_tool_call') { h.tool(it.id, `${it.server}.${it.tool}`, it.arguments || {}); return h.toolResult(it.id, it.status === 'failed', JSON.stringify(it.result || it.error || '')); }
        if (it.type === 'web_search') return h.toolResult(it.id, false, it.query || '');
        if (it.type === 'todo_list' && Array.isArray(it.items) && h.todos) return h.todos(it.items);
        if (it.type === 'error') return h.stderr(it.message || JSON.stringify(it));
        return;
      }
      if (m.type === 'token_count' || (m.type === 'event_msg' && m.payload && m.payload.type === 'token_count')) {
        const info = (m.payload && m.payload.info) || m.info || {};
        const last = info.last_token_usage || info.total_token_usage || {};
        const ctx = (last.input_tokens || 0) + (last.cached_input_tokens || 0);
        if (ctx && h.usage) h.usage({ context: ctx });
        return;
      }
      if (m.type === 'turn.completed') {
        const u = m.usage || {};
        const inTok = u.input_tokens || 0, crTok = u.cached_input_tokens || 0;
        const outTok = (u.output_tokens || 0) + (u.reasoning_output_tokens || 0);
        return h.result({ ok: true, in: inTok, out: outTok, cr: crTok, context: inTok + crTok });
      }
      if (m.type === 'turn.failed' || m.type === 'error') return h.result({ ok: false, text: (m.error && m.error.message) || m.message, textKey: 'server.agent.failed', params: { agent: 'Codex' } });
    },
    resumeCmd: t => (t.sessionId ? `codex resume ${t.sessionId}` : 'codex'),
  },

  // Google Gemini CLI — `gemini -p ... --output-format stream-json`
  gemini: {
    label: 'Gemini CLI', icon: '✧', color: '#8e75ff', bin: 'gemini',
    models: [['auto', 'Auto']],
    modes: ['', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
    async discover(ctx = {}) {
      return discoverGeminiBundle(ctx.bin || 'gemini', ctx.geminiDir);
    },
    args(t, text, ctx) {
      return ['--output-format', 'stream-json', '--skip-trust',
        ...(ctx && ctx.uploads ? ['--include-directories', ctx.uploads] : []),
        ...(t.sessionId ? ['--resume', t.sessionId] : []),
        ...(t.model ? ['-m', t.model] : []),
        ...permArgs(t, { '': ['--approval-mode', 'auto_edit'], plan: ['--approval-mode', 'plan'], acceptEdits: ['--approval-mode', 'auto_edit'], auto: ['--approval-mode', 'auto_edit'], bypassPermissions: ['--yolo'] }),
        '-p', text];
    },
    parse(m, h) {
      if (m.type === 'init') return h.session(m.session_id, m.model);
      if (m.type === 'message' && m.role === 'assistant') return m.delta ? h.delta(m.content || '') : h.text(m.content || '');
      if (m.type === 'tool_use') return h.tool(m.tool_id, m.tool_name, m.parameters || {});
      if (m.type === 'tool_result') return h.toolResult(m.tool_id, m.status === 'error', typeof m.output === 'string' ? m.output : JSON.stringify(m.output || m.error || ''));
      if (m.type === 'error') return h.stderr(m.message || JSON.stringify(m));
      if (m.type === 'result') {
        const s = m.stats || {};
        const inTok = s.input ?? Math.max(0, (s.input_tokens || 0) - (s.cached || 0));
        const crTok = s.cached || 0;
        const outTok = Math.max(s.output_tokens || 0, (s.total_tokens || 0) - (s.input_tokens || 0));
        return h.result({ ok: m.status !== 'error', text: m.error && m.error.message, in: inTok, out: outTok, cr: crTok, context: s.input_tokens || (inTok + crTok), duration: s.duration_ms });
      }
    },
    resumeCmd: t => (t.sessionId ? `gemini --resume ${t.sessionId}` : 'gemini'),
  },
};

// Custom agent declared in the config: prints text to stdout
function customAdapter(key, c) {
  const fill = (arr, t, text) => arr.map(a => a.replace('{prompt}', text).replace('{session}', t.sessionId || '').replace('{model}', t.model || ''));
  return {
    label: c.label || key, icon: c.icon || '◆', color: c.color || '#888', bin: c.bin || key, custom: true,
    models: c.models || [], modes: [''],
    modelsCmd: Array.isArray(c.modelsCmd) && c.modelsCmd.length ? c.modelsCmd : null,
    modelsStatic: !!c.modelsStatic,
    args: (t, text) => fill(t.sessionId && c.resumeArgs ? c.resumeArgs : (c.args || ['{prompt}']), t, text),
    parse: null, // plain text
    resumeCmd: () => c.bin || key,
  };
}

// Run an agent's live model discovery (supports built-in adapters and custom `modelsCmd` argument arrays)
async function discoverAgentModels(agent, ctx = {}) {
  if (!agent || agent.modelsStatic) return null;
  if (Array.isArray(agent.modelsCmd) && agent.modelsCmd.length) {
    return new Promise(resolve => {
      execFile(agent.modelsCmd[0], agent.modelsCmd.slice(1), { timeout: 15000, maxBuffer: 2e6 }, (err, out) => {
        if (err || !out) return resolve(null);
        const models = parseModelOutput(out);
        resolve(models.length ? { models, source: 'cli' } : null);
      });
    });
  }
  if (typeof agent.discover === 'function') {
    try { return await agent.discover(ctx); } catch { return null; }
  }
  return null;
}

function buildAgents(cfg = {}) {
  const out = {};
  for (const [k, a] of Object.entries(ADAPTERS)) {
    const c = cfg[k] || {};
    if (c.enabled === false) continue;
    out[k] = {
      ...a, key: k, bin: c.bin || a.bin,
      configModels: Array.isArray(c.models) ? mergeModels(c.models) : [],
      models: Array.isArray(c.models) ? mergeModels(c.models, a.models) : [...a.models],
      modelsCmd: Array.isArray(c.modelsCmd) && c.modelsCmd.length ? c.modelsCmd : null,
      modelsStatic: !!c.modelsStatic,
      extraArgs: c.extraArgs || [],
    };
  }
  for (const [k, c] of Object.entries(cfg)) {
    if (!ADAPTERS[k] && c && c.enabled !== false && (c.bin || c.args)) {
      const ca = customAdapter(k, c);
      out[k] = { ...ca, key: k, configModels: mergeModels(ca.models), models: mergeModels(ca.models) };
    }
  }
  return out;
}

module.exports = { buildAgents, discoverAgentModels, mergeModels, formatModelLabel };
