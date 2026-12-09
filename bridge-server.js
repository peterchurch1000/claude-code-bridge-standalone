const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { spawn, execFile, execFileSync } = require('child_process');
const path = require('path');
const http = require('http');
const os = require('os');
const fs = require('fs');

  const BRIDGE_PORT  = parseInt(process.env.BRIDGE_PORT  || '3467');
  const NOVNC_URL    = process.env.NOVNC_URL   ||
  'https://claude-bridge.procyss-automation.com/vnc';
  const NOVNC_WEB    = process.env.NOVNC_WEB   || '/usr/share/novnc';
  const NOVNC_PORT   = parseInt(process.env.NOVNC_PORT   || '6093');
  const CLAUDE_CWD   = process.env.CLAUDE_CWD  || __dirname;
  const MCP_PORT     = parseInt(process.env.MCP_PORT || '8931');
  // Per-room browser shim: when SHIM_PORT is set, each room's Claude is pointed at
  // http://localhost:<SHIM_PORT>/mcp/<roomKey> (via --mcp-config --strict-mcp-config)
  // so it drives its own tab in the shared Chrome. Unset => classic single-tab
  // behaviour (Claude uses the global playwright MCP from settings.json). No-op in prod.
  // Falls back to ~/.claude/shim-port so a tenant can be flipped by writing one file
  // (no start.sh edit / full restart needed — the per-user watchdog picks it up).
  let SHIM_PORT      = process.env.SHIM_PORT ? parseInt(process.env.SHIM_PORT) : null;
  if (!SHIM_PORT) {
    try {
      const _sp = fs.readFileSync(path.join(process.env.HOME || os.homedir(), '.claude', 'shim-port'), 'utf8').trim();
      if (_sp) SHIM_PORT = parseInt(_sp);
    } catch {}
  }
  // Blip recovery: when RESUME_TURNS is enabled, each in-flight user turn is
  // journalled to disk so a bridge-server restart (a "blip") can re-inject the
  // dropped turn against the resumed session instead of silently losing the
  // half-generated answer. Off unless RESUME_TURNS=1 (env or ~/.claude/resume-turns).
  // Mirrors the SHIM_PORT gate — zero behaviour change when unset.
  let RESUME_TURNS = process.env.RESUME_TURNS === '1';
  if (!RESUME_TURNS) {
    try {
      const _rt = fs.readFileSync(path.join(process.env.HOME || os.homedir(), '.claude', 'resume-turns'), 'utf8').trim();
      if (_rt === '1') RESUME_TURNS = true;
    } catch {}
  }
  // Per-room isolated browsers (task 190): each room drives its OWN Chrome+noVNC+MCP
  // stack (own persistent profile on disk) instead of the shared-Chrome shim. Gated
  // per-user by ~/.claude/per-room-browsers (or PER_ROOM_BROWSERS=1). When off,
  // roomStack stays null and every code path below falls back to the exact prior
  // behaviour (shim/global MCP + shared noVNC), so tenants without the flag are
  // byte-for-byte unaffected. The require is wrapped: a broken module cannot stop
  // the server booting — it just disables the feature.
  let PER_ROOM = process.env.PER_ROOM_BROWSERS === '1';
  if (!PER_ROOM) {
    try {
      const _pr = fs.readFileSync(path.join(process.env.HOME || os.homedir(), '.claude', 'per-room-browsers'), 'utf8').trim();
      if (_pr === '1') PER_ROOM = true;
    } catch {}
  }
  let roomStack = null;
  if (PER_ROOM) {
    try {
      roomStack = require(path.join(process.env.HOME || os.homedir(), 'room-browser', 'room-stack.js'));
      console.log('[Bridge] Per-room isolated browsers ENABLED');
    } catch (e) { console.error('[Bridge] room-stack load failed (feature disabled):', e.message); roomStack = null; }
  }
  // Per-room live viewer (task 190): when a roomview relay port is configured
  // (ROOMVIEW_PORT env or ~/.claude/roomview-port), the pane streams each room's
  // own browser window via /roomview -> relay /view/<room>. Unset => classic noVNC.
  let ROOMVIEW_PORT = process.env.ROOMVIEW_PORT || '';
  if (!ROOMVIEW_PORT) {
    try { ROOMVIEW_PORT = fs.readFileSync(path.join(process.env.HOME || os.homedir(), '.claude', 'roomview-port'), 'utf8').trim(); } catch {}
  }
  // Model resolution: CLAUDE_MODEL env override -> ~/.claude/settings.json "model" -> default.
  // settings.json is the single source of truth (edit it or use /model); the chat --model and
  // the UI model badge both derive from CLAUDE_MODEL below.
  let SETTINGS_MODEL = '';
  try { SETTINGS_MODEL = (JSON.parse(fs.readFileSync(path.join(process.env.HOME || os.homedir(), '.claude', 'settings.json'), 'utf8')).model || '').trim(); } catch {}
  const CLAUDE_MODEL = process.env.CLAUDE_MODEL || SETTINGS_MODEL || 'claude-opus-4-8';
  // Credential steward: canonical refresh tokens never enter Claude room homes;
  // Codex (which requires a refresh token) runs one short turn at a time under
  // the per-account flock. Set to 0 for an immediate legacy-path rollback.
  const CREDENTIAL_STEWARD_ENABLED = process.env.CREDENTIAL_STEWARD_ENABLED !== '0';
  const CREDENTIAL_STEWARD = path.join(process.env.HOME || os.homedir(), 'credential-steward.js');
  const CREDENTIAL_STATE_DIR = path.join(process.env.HOME || os.homedir(), '.credential-steward');
  // >>> [ROOM_MEMORY_VIEWER_V1] Shared, injective room -> Claude config-dir derivation.
  // Single source of truth with spawnProc (sanitized key prefix + full sha256(key), so
  // distinct keys never collide on a path component). Mirrors credential-steward
  // issue-claude's <dir> argument. Pure/deterministic — safe to call from the endpoint.
  function roomSafeId(key) {
    return String(key).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) + '-' +
      require('crypto').createHash('sha256').update(String(key)).digest('hex');
  }
  function roomClaudeConfigDir(account, key) {
    return path.join(CREDENTIAL_STATE_DIR, 'runtime', 'claude', String(account), roomSafeId(key));
  }
  // <<< [ROOM_MEMORY_VIEWER_V1]
  // [CLAUDE_CRED_REVOKED_V2] how long a room waits for the owner's push after a 401
  // before giving up (distributor cron is */2, serial scp adds ~30s).
  const CRED_REVOKED_WAIT_MS = Number(process.env.CRED_REVOKED_WAIT_MS || 180000);
  // [CRED_401_HEAL_V3] Rollback switch for the whole 401 self-heal: CRED_401_HEAL=0 in the
  // environment, or '0' in ~/.claude/cred-401-heal. Default ON (this is a bug fix).
  let CRED_401_HEAL = process.env.CRED_401_HEAL !== '0';
  if (CRED_401_HEAL) { try { if (fs.readFileSync(path.join(process.env.HOME || os.homedir(), '.claude', 'cred-401-heal'), 'utf8').trim() === '0') CRED_401_HEAL = false; } catch {} }
  // [CRED_401_HEAL_V3] THE single freshness primitive. Ordinary rooms and conference
  // rooms both recover through this: poll the account snapshot until its access token
  // differs from the one that just 401'd, then hand back to the caller's own scheduler.
  // Reissuing before the owner's push lands would just re-copy the revoked token and
  // burn the retry. Bounded - on timeout the caller fails closed, never replays blind.
  function credWaitForFreshToken(S, deadTok, onFresh, onTimeout) {
    const snapFile = path.join(process.env.HOME || os.homedir(), '.claude', 'accounts',
                               String(S.credentialClaudeAccount || '') + '.credentials.json');
    const snapToken = () => { try { const c = JSON.parse(fs.readFileSync(snapFile, 'utf8')); return (c.claudeAiOauth || c).accessToken || null; } catch (e) { return null; } };
    const deadline = Date.now() + CRED_REVOKED_WAIT_MS;
    let announced = false;
    const tick = () => {
      const t = snapToken();
      if (!deadTok || (t && t !== deadTok)) return onFresh();
      if (Date.now() >= deadline) {
        console.log('[Bridge] [CRED_401_HEAL_V3] no fresh credential for', S.credentialClaudeAccount, 'after', Math.round(CRED_REVOKED_WAIT_MS / 1000) + 's - failing closed');
        return onTimeout();
      }
      if (!announced) { announced = true; S.send({ type: 'status', text: 'Credentials rotating \u2014 reconnecting\u2026' }); }
      setTimeout(tick, 2000);
    };
    setTimeout(tick, 250);
  }
  // [CONF_CRED_RETRY_V1] Conference credential-issuance retry policy.
  const CONF_CRED_MAX_ATTEMPTS = 3;            // total attempts (1 initial + 2 retries)
  const CONF_CRED_BACKOFF_MS = [2000, 8000];   // before retry #1, #2
  const CONF_CRED_LEASE_MS = 180000;           // > CLAUDE_STARTUP_TIMEOUT (120s)
  function _confJitter(ms) { return Math.round(ms * (0.75 + Math.random() * 0.5)); }
  function stewardText(args) {
    return execFileSync(process.execPath, [CREDENTIAL_STEWARD, ...args],
      { encoding: 'utf8', timeout: 45000, env: { ...process.env, HOME: process.env.HOME || os.homedir() } }).trim();
  }
  // [HELPER_CRED_FRESH_V1] Internal `claude -p` helpers (task-title, task-classify,
  // autoname) historically ran against the shared ~/.claude/.credentials.json, which
  // carries NO refresh token and goes stale for tens of minutes after every token
  // rotation -> they 401 with no self-heal and silently produce blank titles. Mirror
  // spawnProc / the usage probe: ask the steward for a fresh, access-only credential
  // dir for the globally-active account and point CLAUDE_CONFIG_DIR at it. Any failure
  // falls back to the inherited env (no worse than before). label keys a stable dir.
  // [HELPER_ACCT_FALLBACK_V1] Local Claude accounts, active one first. Used to rotate
  // the helper (title) subprocess onto a DIFFERENT account after an auth failure: the
  // cross-server family-401 flap hits one account at a time, so a retry on another
  // account rides straight through it.
  function _helperClaudeAccounts() {
    const H = process.env.HOME || os.homedir();
    let active = '';
    try { active = (stewardText(['active-claude']) || '').trim(); } catch (e) {}
    let names = [];
    try {
      names = fs.readdirSync(path.join(H, '.claude', 'accounts'))
        .filter(function (f) { return /\.credentials\.json$/.test(f) && !/\.dead-bak/.test(f); })
        .map(function (f) { return f.replace(/\.credentials\.json$/, ''); });
    } catch (e) {}
    // Only accounts the steward currently reports HEALTHY are issuable here; a
    // reauth_required/stale account would just 401 the retry and waste it.
    function _healthy(n) {
      try { return JSON.parse(fs.readFileSync(path.join(H, '.credential-steward', 'claude-' + n + '.json'), 'utf8')).status === 'healthy'; }
      catch (e) { return false; }
    }
    const ordered = [];
    if (active && _healthy(active)) ordered.push(active);
    for (const n of names) if (n !== active && _healthy(n) && ordered.indexOf(n) === -1) ordered.push(n);
    return ordered;
  }
  function helperClaudeEnv(label, acctOverride) {
    const env = { ...process.env };
    if (!CREDENTIAL_STEWARD_ENABLED) return env;
    try {
      const account = (String(acctOverride || '').trim()) || (stewardText(['active-claude']) || '').trim();
      if (!account) return env;
      const dir = roomClaudeConfigDir(account, '__helper__/' + String(label || 'claude-p'));
      stewardText(['issue-claude', account, dir]);
      env.CLAUDE_CONFIG_DIR = dir;
    } catch (e) {
      console.log('[helper-cred] issue-claude failed for ' + String(label || '') + ': ' + ((e && e.message) ? String(e.message).slice(0, 140) : e));
    }
    return env;
  }
  // LLM engine for this tenant: 'claude' (default) or 'codex'. Unset => the bridge
  // behaves EXACTLY as before (Claude), so live panes are unaffected. Flip one pane
  // with the ENGINE env var or by writing 'codex' into ~/.claude/engine.
  let ENGINE = (process.env.ENGINE || '').trim().toLowerCase();
  if (!ENGINE) { try { ENGINE = fs.readFileSync(path.join(process.env.HOME || os.homedir(), '.claude', 'engine'), 'utf8').trim().toLowerCase(); } catch {} }
  if (ENGINE !== 'codex') ENGINE = 'claude';
  console.log('[Bridge] LLM engine:', ENGINE);
  const BASE_PATH    = (process.env.BASE_PATH || '').replace(/\/$/, '');
  const CHAT_DB_PATH = process.env.CHAT_DB || path.join(__dirname, 'chat.db');

const app = express();
app.use(express.json({ limit: '12mb' })); // task #237: base64 image uploads via task proxy
  // Serve noVNC static files at /vnc so the iframe works without a separate proxy
app.use('/vnc', express.static(NOVNC_WEB));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/config.js', (req, res) => {
  res.type('application/javascript');
  res.send(`window.BRIDGE_CONFIG = ${JSON.stringify({ novncUrl: NOVNC_URL, basePath: BASE_PATH, perRoomBrowsers: !!roomStack, roomViewer: !!ROOMVIEW_PORT })};`);
});

app.get('/ping', (req, res) => res.json({ ok: true, ts: Date.now() }));

// [ROOM_MONITOR_V1] Serve the room-status map written by autonomy-room-monitor.sh (cron).
app.get('/room-monitor', (req, res) => {
  try {
    const p = require('path').join(require('os').homedir(), '.claude', 'autonomy', 'room-monitor-status.json');
    res.type('application/json').send(require('fs').readFileSync(p, 'utf8'));
  } catch (e) { res.json({ rooms: {} }); }
});

// [CONF_SPAWN_BTN_V1] Spawn a NEW conference room linked to a task; return its promoted
// (shareable) room key so the task-detail "New associated room" button can pop it out in
// a new tab. Reuses the exact client conf_start path via an internal WS self-connection:
// hello(draft) -> conference chat(taskDecision:'linked') -> wait for the draft->session
// promotion ('session_id'), which is the shareable key CONF_ROOM_ASSOC_V1 also registers
// against the task. One Claude turn (the conference lead) starts, as with a manual start.
// [SPAWN_TASK_DB_FALLBACK_V1] Resolve a task from the authoritative task-list API when
// its .md is absent from disk. Synchronous (curl) to keep the spawn handlers simple.
function resolveTaskFromDbSync(file) {
  try {
    const jwt = bridgeTaskJwt();
    if (!jwt) return null;
    const cmd = "curl -s -m 8 -H 'Authorization: Bearer " + jwt + "' '" + BRIDGE_TASK_API + "'";
    const out = require('child_process').execSync(cmd, { encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024 }) /* SPAWN_FALLBACK_MAXBUF_V1 */;
    const j = JSON.parse(out);
    const row = (j && Array.isArray(j.tasks)) ? j.tasks.find(function (x) { return x && x.file === file; }) : null;
    if (!row) return null;
    return { id: String(row.id || ''), title: String(row.title || ''), objective: String(row.objective || '') };
  } catch (e) { return null; }
}
app.post('/conf/spawn', (req, res) => {
  const file = String((req.body && req.body.taskFile) || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ ok: false, error: 'bad task file' });
  let t = null;
  try { t = parseTaskFile(path.join(TASKS_DIR, file)); } catch (e) { t = null; }
  if (!t) t = resolveTaskFromDbSync(file); /* SPAWN_TASK_DB_FALLBACK_V1 */
  if (!t) return res.status(404).json({ ok: false, error: 'task not found' });
  const task = { id: String(t.id || '').slice(0, 16), file, title: String(t.title || '').slice(0, 200) };
  const objective = String(t.objective || '').trim();
  const brief = ('Work the associated task in this conference room.\n\n' +
    'Task: ' + task.title + ' (' + file + ')' + (objective ? ('\n\nObjective: ' + objective) : '')).slice(0, 4000);
  const clientId = 'c-confspawn-' + Math.random().toString(36).slice(2, 10);
  const draftId = 'draft-' + clientId + '-' + Math.random().toString(36).slice(2, 8);
  const reqId = 'req-' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
  let done = false, sent = false, sock = null;
  const finish = (code, body) => { if (done) return; done = true; try { if (sock) sock.close(); } catch (e) {} try { res.status(code).json(body); } catch (e) {} };
  try { sock = new WebSocket('ws://127.0.0.1:' + BRIDGE_PORT + '/ws'); }
  catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  const sendChat = () => { if (sent) return; sent = true; try { sock.send(JSON.stringify({ type: 'chat', text: brief, engineMode: 'conference', leadEngine: 'claude', roomId: draftId, reqId: reqId, taskDecision: 'linked', task: task, rowTs: Date.now() })); } catch (e) {} };
  sock.on('open', () => { try { sock.send(JSON.stringify({ type: 'hello', clientId: clientId, roomId: draftId })); } catch (e) {} });
  sock.on('message', (d) => {
    let m = null; try { m = JSON.parse(d.toString()); } catch (e) { return; }
    if (!m) return;
    if (m.type === 'status' && !sent) sendChat();
    else if (m.type === 'conf_need_task') finish(409, { ok: false, error: 'task association rejected (' + (m.reason || '') + ')' });
    else if (m.type === 'session_id' && m.id && !String(m.id).startsWith('draft-')) finish(200, { ok: true, roomKey: m.id, task: task });
  });
  sock.on('error', (e) => finish(502, { ok: false, error: String((e && e.message) || e) }));
  setTimeout(() => finish(504, { ok: false, error: 'timeout waiting for room promotion' }), 90000);
});

// [NORMAL_SPAWN_BTN_V1] Spawn a NEW normal (single-engine) room linked to a task; return its
// promoted shareable key so the task-detail New room button can pop it out in a new tab.
app.post('/room/spawn', (req, res) => {
  const file = String((req.body && req.body.taskFile) || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ ok: false, error: 'bad task file' });
  let t = null;
  try { t = parseTaskFile(path.join(TASKS_DIR, file)); } catch (e) { t = null; }
  if (!t) t = resolveTaskFromDbSync(file); /* SPAWN_TASK_DB_FALLBACK_V1 */
  if (!t) return res.status(404).json({ ok: false, error: 'task not found' });
  const id = String(t.id || '').slice(0, 16);
  const title = String(t.title || '').slice(0, 200);
  const objective = String(t.objective || '').trim();
  const seed = ('This room is associated with the task ' + title + ' (' + file + ').' +
    (objective ? ('\n\nObjective: ' + objective) : '') +
    '\n\nStanding by on this task.').slice(0, 4000);
  const clientId = 'c-roomspawn-' + Math.random().toString(36).slice(2, 10);
  const draftId = 'draft-' + clientId + '-' + Math.random().toString(36).slice(2, 8);
  let done = false, sent = false, sock = null;
  const finish = (code, body) => { if (done) return; done = true; try { if (sock) sock.close(); } catch (e) {} try { res.status(code).json(body); } catch (e) {} };
  const linkAndFinish = (key) => {
    let jwt = null; try { jwt = bridgeTaskJwt(); } catch (e) {}
    const base = { ok: true, roomKey: key, task: { id: id, file: file, title: title } };
    if (!jwt) return finish(200, Object.assign({ linked: false }, base));
    const url = BRIDGE_TASK_API + '/' + encodeURIComponent(file) + '/rooms';
    fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' }, body: JSON.stringify({ room_key: key, label: (title || 'Associated room') }) })
      .then((r) => finish(200, Object.assign({ linked: !!(r && r.ok) }, base)))
      .catch(() => finish(200, Object.assign({ linked: false }, base)));
  };
  try { sock = new WebSocket('ws://127.0.0.1:' + BRIDGE_PORT + '/ws'); }
  catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  const eng = (function () { try { return currentEngine(); } catch (e) { return 'claude'; } })();
  const sendChat = () => { if (sent) return; sent = true; try { sock.send(JSON.stringify({ type: 'chat', text: seed, roomId: draftId, displayedEngine: eng, rowTs: Date.now() })); } catch (e) {} };
  sock.on('open', () => { try { sock.send(JSON.stringify({ type: 'hello', clientId: clientId, roomId: draftId })); } catch (e) {} });
  sock.on('message', (d) => {
    let m = null; try { m = JSON.parse(d.toString()); } catch (e) { return; }
    if (!m) return;
    if (m.type === 'status' && !sent) sendChat();
    else if (m.type === 'session_id' && m.id && !String(m.id).startsWith('draft-')) linkAndFinish(m.id);
  });
  sock.on('error', (e) => finish(502, { ok: false, error: String((e && e.message) || e) }));
  setTimeout(() => finish(504, { ok: false, error: 'timeout waiting for normal room promotion' }), 90000);
});

// ===================== [CROSS_ROOM_MSG_V1] visible + linked + WAKING cross-room message =====================
// Routed through the bridge (not a raw disk append) so a bubble live-pushes to an open room
// AND the receiver is actually woken to process it. Loopback-only (room-msg.sh / helpers).
function _crAppendAssistant(sid, text) {
  const tr = require('path').join(transcriptsDir(), sid + '.jsonl');
  let parent = null;
  try {
    const lines = fs.readFileSync(tr, 'utf8').split('\n').filter(x => x.trim());
    for (let i = lines.length - 1; i >= 0; i--) { try { const o = JSON.parse(lines[i]); if (o.uuid) { parent = o.uuid; break; } } catch (e) {} }
  } catch (e) {}
  const uuid = require('crypto').randomUUID();
  const line = { parentUuid: parent, isSidechain: false, userType: 'external', entrypoint: 'sdk-cli',
    cwd: '/var/www/castle-sistema', sessionId: sid, version: '2.1.161', gitBranch: 'main',
    type: 'assistant', uuid, timestamp: new Date().toISOString(),
    message: { role: 'assistant', model: 'cross-room', content: [{ type: 'text', text: text }] } };
  fs.appendFileSync(tr, JSON.stringify(line) + '\n');
  return uuid;
}
function _crLiveSync(sid) {
  try {
    const S = clientSessions.get(sid);
    if (S && S.sockets && S.sockets.size && typeof S.send === 'function') {
      S.send({ type: 'history_sync', roomId: S.key, sessionId: S.sessionId || sid, processing: !!S.processing, resync: true, messages: transcriptToMessages(_roomTranscriptId(sid) || sid), hiddenMids: roomHiddenMids(sid) });
    }
  } catch (e) { console.error('[Bridge] [CROSS_ROOM_MSG_V1] liveSync', e && e.message); }
}
function _crRoomLink(label, sid) {
  const safe = String(label || sid).replace(/\]/g, '\\]');
  const e = encodeURIComponent(sid);
  return '[' + safe + '](?room=' + e + '#room=' + e + ')';
}
// CROSS_ROOM_MSG_V1 WAKELIMIT helpers
function _crFmtReset(ms) {
  if (!ms) return '';
  try { return new Date(ms).toLocaleString('en-GB', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' (BA)'; } catch (e) { return ''; }
}
function _crReceiverLimit(sid, S) {
  try {
    const id = paneClaudeIdentity(sid, S);
    const u = normalizeUsage(id && id.name ? readAccountUsageByName(id.name) : null);
    if (!u) return { limited: false };
    const now = Date.now();
    const r5 = wakeResetMs(u.five_hour_resets_at), r7 = wakeResetMs(u.seven_day_resets_at);
    if (u.five_hour_pct != null && u.five_hour_pct >= 100 && r5 && r5 > now) return { limited: true, which: '5h limit', resetAt: r5 };
    if (u.seven_day_pct != null && u.seven_day_pct >= 100 && r7 && r7 > now) return { limited: true, which: 'weekly limit', resetAt: r7 };
    return { limited: false };
  } catch (e) { return { limited: false }; }
}
app.post('/room/message', (req, res) => {
  if (!_confLoopbackOnly(req, res)) return;
  const b = req.body || {};
  const fromSid = String(b.fromKey || b.fromSid || '').trim();
  const toSid = String(b.toKey || b.toSid || '').trim();
  const message = String(b.message || '').trim();
  const fromLabel = String(b.fromLabel || fromSid).slice(0, 200);
  const toLabel = String(b.toLabel || toSid).slice(0, 200);
  const wake = b.wake === false ? false : true;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID.test(fromSid) || !UUID.test(toSid)) return res.status(400).json({ ok: false, error: 'fromKey/toKey must be session UUIDs' });
  if (fromSid === toSid) return res.status(400).json({ ok: false, error: 'cannot message a room from itself' });
  if (!message) return res.status(400).json({ ok: false, error: 'empty message' });
  const toTr = _roomTranscriptId(toSid);   // [ROOM_KEY_RESOLVE_V1]
  if (!toTr) return res.status(404).json({ ok: false, error: 'receiving room has no transcript' });
  const fromTr = _roomTranscriptId(fromSid);
  let fromUuid = null, toUuid = null, woke = false, limitReason = null;
  try {
    if (fromTr) {
      fromUuid = _crAppendAssistant(fromTr, '\uD83D\uDCE4 **Sent to room ' + _crRoomLink(toLabel, toSid) + '**\n\n' + message);
      _crLiveSync(fromSid);
    }
    toUuid = _crAppendAssistant(toTr, '\uD83D\uDCE5 **Message from room ' + _crRoomLink(fromLabel, fromSid) + '**\n\n' + message);
    _crLiveSync(toSid);
  } catch (e) { return res.status(500).json({ ok: false, error: 'append failed: ' + (e && e.message) }); }
  if (wake) {
    try {
      let S = clientSessions.get(toSid);
      if (!S) { S = makeSession(toSid); if (sessionFileExists(toSid)) S.sessionId = toSid; restoreRoom(S); clientSessions.set(toSid, S); }
      if (!S.sessionId && sessionFileExists(toSid)) S.sessionId = toSid;
      const send = (typeof S.sendToEngine === 'function') ? (t) => S.sendToEngine('claude', t) : (typeof S.sendToClaude === 'function' ? S.sendToClaude.bind(S) : null);
      if (send && S.sessionId && sessionFileExists(S.sessionId)) {
        const _lim = _crReceiverLimit(toSid, S);
        if (_lim && _lim.limited) {
          const _when = _crFmtReset(_lim.resetAt);
          const _note = '\u26A0\uFE0F **Could not wake room ' + _crRoomLink(toLabel, toSid) + '** \u2014 its Claude account is usage-limited' + (_lim.which ? ' (' + _lim.which + ')' : '') + (_when ? ', resets ' + _when : '') + '. The \uD83D\uDCE5 message was delivered; open that room to run it once the window resets.';
          if (fromTr) { try { _crAppendAssistant(fromTr, _note); _crLiveSync(fromSid); } catch (e) {} }
          woke = false; limitReason = (_lim.which || 'limited');
        } else {
          const prompt = 'You have just received a cross-room message from "' + fromLabel + '" (shown as the \uD83D\uDCE5 bubble just above in this chat):\n\n' + message + '\n\nPlease act on it now.';
          send(prompt);
          woke = true;
        }
      }
    } catch (e) { console.error('[Bridge] [CROSS_ROOM_MSG_V1] wake', e && e.message); }
  }
  res.json({ ok: true, fromSid: fromSid, toSid: toSid, fromUuid: fromUuid, toUuid: toUuid, woke: woke, limitReason: limitReason });
});
// =================== end [CROSS_ROOM_MSG_V1] ===================
// =================== [ROOM_RESUME_V1] silent orphan-room recovery ===================
// Loopback-only. Re-inject ONE turn into a room whose last turn was killed mid-step
// (e.g. auto-compaction grace-kill) and left no scheduled wake. No cross-room bubble.
// Body: { key: <session uuid>, prompt?: string, force?: bool }
app.post('/room/resume', (req, res) => {
  if (!_confLoopbackOnly(req, res)) return;
  const b = req.body || {};
  const key = String(b.key || b.toKey || '').trim();
  const prompt = String(b.prompt || 'Continue from where you left off.').trim();
  const force = b.force === true;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID.test(key)) return res.status(400).json({ ok: false, error: 'key must be a session UUID' });
  if (!_roomTranscriptId(key)) return res.status(404).json({ ok: false, error: 'room has no transcript' });   // [ROOM_KEY_RESOLVE_V1]
  try {
    let S = clientSessions.get(key);
    // Already busy? Never double-fire a live turn (unless explicitly forced).
    if (!force && S && S.inFlight && S.inFlight.length) return res.json({ ok: true, woke: false, skipped: 'in_flight' });
    if (!S) { S = makeSession(key); if (sessionFileExists(key)) S.sessionId = key; restoreRoom(S); clientSessions.set(key, S); }
    if (!S.sessionId && sessionFileExists(key)) S.sessionId = key;
    const send = (typeof S.sendToEngine === 'function') ? (t) => S.sendToEngine('claude', t) : (typeof S.sendToClaude === 'function' ? S.sendToClaude.bind(S) : null);
    if (!send || !S.sessionId || !sessionFileExists(S.sessionId)) return res.status(500).json({ ok: false, error: 'room not resumable' });
    const _lim = (typeof _crReceiverLimit === 'function') ? _crReceiverLimit(key, S) : null;
    if (_lim && _lim.limited) return res.json({ ok: false, woke: false, limited: true, which: _lim.which || 'limited', resetAt: _lim.resetAt || null });
    send(prompt);
    console.log('[Bridge] [ROOM_RESUME_V1] resumed room ' + key);
    return res.json({ ok: true, woke: true });
  } catch (e) {
    console.error('[Bridge] [ROOM_RESUME_V1]', e && e.message);
    return res.status(500).json({ ok: false, error: e && e.message });
  }
});
// =================== end [ROOM_RESUME_V1] ===================

// =================== [HEALTH_INFLIGHT_V1] live-turn count (drain-before-restart) ===================
// Loopback-only. Authoritative count of in-flight turns from in-memory session state so a
// deferred bridge restart can wait for turns to drain instead of killing one mid-step.
app.get('/health/inflight', (req, res) => {
  if (!_confLoopbackOnly(req, res)) return;
  let n = 0; const rooms = [];
  try {
    for (const [k, S] of clientSessions.entries()) {
      if (S && (((S.inFlight && S.inFlight.length) ? true : false) || S.processing)) { n++; rooms.push(k); }
    }
  } catch (e) {}
  return res.json({ ok: true, inflight: n, rooms });
});
// =================== end [HEALTH_INFLIGHT_V1] ===================

// [ROOM_INJECT_V1] Loopback-only: inject TEXT as a user turn into a room and run it.
app.post('/room/inject', (req, res) => {
  if (!_confLoopbackOnly(req, res)) return;
  const b = req.body || {};
  const sid = String(b.sid || '').trim();
  const text = String(b.text || '').trim();
  const run = b.run === false ? false : true;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID.test(sid)) return res.status(400).json({ ok: false, error: 'sid must be a session UUID' });
  if (!text) return res.status(400).json({ ok: false, error: 'empty text' });
  if (!_roomTranscriptId(sid)) return res.status(404).json({ ok: false, error: 'room has no transcript' });   // [ROOM_KEY_RESOLVE_V1]
  try {
    let S = clientSessions.get(sid);
    if (!S) { S = makeSession(sid); if (sessionFileExists(sid)) S.sessionId = sid; restoreRoom(S); clientSessions.set(sid, S); }
    if (!S.sessionId && sessionFileExists(sid)) S.sessionId = sid;
    if (S.processing || (S.pendingTurns || 0) > 0) return res.json({ ok: true, ran: false, busy: true });
    if (!run) return res.json({ ok: true, ran: false });
    const send = (typeof S.sendToEngine === 'function') ? (t) => S.sendToEngine('claude', t) : (typeof S.sendToClaude === 'function' ? S.sendToClaude.bind(S) : null);
    if (send && S.sessionId && sessionFileExists(S.sessionId)) { send(text); return res.json({ ok: true, ran: true }); }
    return res.json({ ok: true, ran: false, error: 'no send path' });
  } catch (e) { return res.status(500).json({ ok: false, error: (e && e.message) || 'inject failed' }); }
});

// [GSD_ANSWER_RESUME_V1] Core room injection shared by /room/inject and /room/answer-resume.
// Returns { code, body }. Injects `text` into room `sid` and (when run) starts the turn.
function _roomInjectCore(sid, text, run) {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID.test(sid)) return { code: 400, body: { ok: false, error: 'sid must be a session UUID' } };
  if (!text) return { code: 400, body: { ok: false, error: 'empty text' } };
  if (!_roomTranscriptId(sid)) return { code: 404, body: { ok: false, error: 'room has no transcript' } };   // [ROOM_KEY_RESOLVE_V1]
  try {
    let S = clientSessions.get(sid);
    if (!S) { S = makeSession(sid); if (sessionFileExists(sid)) S.sessionId = sid; restoreRoom(S); clientSessions.set(sid, S); }
    if (!S.sessionId && sessionFileExists(sid)) S.sessionId = sid;
    if (S.processing || (S.pendingTurns || 0) > 0) return { code: 200, body: { ok: true, ran: false, busy: true } };
    if (!run) return { code: 200, body: { ok: true, ran: false } };
    const send = (typeof S.sendToEngine === 'function') ? (t) => S.sendToEngine('claude', t) : (typeof S.sendToClaude === 'function' ? S.sendToClaude.bind(S) : null);
    if (send && S.sessionId && sessionFileExists(S.sessionId)) { send(text); return { code: 200, body: { ok: true, ran: true } }; }
    return { code: 200, body: { ok: true, ran: false, error: 'no send path' } };
  } catch (e) { return { code: 500, body: { ok: false, error: (e && e.message) || 'inject failed' } }; }
}

// [GSD_ANSWER_RESUME_V1] Flip one room's status-map entry to "working" immediately, so the dot
// clears red + shows the spinner the instant Peter's answer is injected -- no waiting for the
// renderer's next pass. autonomy-room-monitor.sh re-affirms it from the live turn thereafter.
function _gsdMarkWorking(sid, detail) {
  const fs = require('fs'), path = require('path');
  const p = path.join(require('os').homedir(), '.claude', 'autonomy', 'room-monitor-status.json');
  let d = {};
  try { d = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { d = {}; }
  if (!d || typeof d !== 'object') d = {};
  if (!d.rooms || typeof d.rooms !== 'object') d.rooms = {};
  const prev = d.rooms[sid] || {};
  d.rooms[sid] = { status: 'working', task_file: prev.task_file || '', idle_min: -1, detail: detail || 'processing' };
  try { fs.writeFileSync(p, JSON.stringify(d)); } catch (e) {}
}

// [GSD_ANSWER_RESUME_V1] Browser-reachable: Peter submitted an answer to a room's question.
// Inject it and start the turn AT ONCE (replaces autonomy-room-qa.sh PASS C's 2-min cron),
// and flip the dot to working now. Reachable via the authenticated per-user proxy like the
// other /tasks mutation routes.
app.post('/room/answer-resume', (req, res) => {
  const b = req.body || {};
  const sid = String(b.sid || '').trim();
  const answer = String(b.answer || b.text || '').trim();
  const msg = answer ? ('Peter has answered your question:\n\n' + answer + '\n\nPlease take this answer on board and continue with the task.') : '';
  const r = _roomInjectCore(sid, msg, true);
  if (r && r.body && r.body.ran) { try { _gsdMarkWorking(sid, 'processing your answer'); } catch (e) {} }
  res.status(r.code).json(r.body);
});




// ── [CONF_ACTIVATION_V1] Activation build id + loopback probe/emitter ─────────
// buildId is a constant baked into THIS code. A conference records the build it is
// waiting for before it self-restarts; on respawn the boot resume only proceeds when
// this constant matches — proving the new code is actually loaded (behaviour, not mtime).
const CONF_BUILD_ID = 'CONF_ACTIVATION_V1+CONF_ACCT_SWITCH_V1+CONF_NEEDTASK_RECOVER_V1+CRED_401_HEAL_V3+CONF_USERROW_IDENTITY_V1+BUBBLE_TS_V1+MOBILE_RESYNC_V1+LOOPS_BY_TASK_V1';
function _confLoopbackOnly(req, res) {
  const ip = (req.socket && req.socket.remoteAddress) || '';
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;
  res.status(403).json({ ok: false, error: 'loopback only' });
  return false;
}
app.get('/__conf/build', (req, res) => {
  if (!_confLoopbackOnly(req, res)) return;
  res.json({ ok: true, buildId: CONF_BUILD_ID, pid: process.pid });
});
// Emitter: a conference at the verification stage asks the host to restart so a
// restart-gated fix goes live, then self-verifies. Checkpoint FIRST (durable on the
// conference record), then self-restart via exit(0) — ccbmon relaunches in ~3s and the
// boot resume re-opens verification. The trigger is deliberate/operator-driven, never
// automatic: only a running conference currently at 'verification' may request it.
app.post('/__conf/activate', (req, res) => {
  if (!_confLoopbackOnly(req, res)) return;
  const key = req.body && req.body.key;
  if (!key || typeof key !== 'string') return res.status(400).json({ ok: false, error: 'key required' });
  const S = clientSessions.get(key);
  const c = (S && S.conf) || confLoad(key);
  if (!c || c.status !== 'running') return res.status(409).json({ ok: false, error: 'no running conference for key' });
  if (c.stage !== 'verification') return res.status(409).json({ ok: false, error: 'conference is at stage ' + c.stage + ', not verification' });
  const expectBuildId = (req.body && typeof req.body.buildId === 'string' && req.body.buildId) || CONF_BUILD_ID;
  const target = S || { key, conf: c, send() {}, killCurrentProc() {} };
  try { confRequestActivation(target, { expectBuildId }); }
  catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  res.json({ ok: true, restarting: true, expectBuildId, oldPid: process.pid });
});


// [ROOMTABS_V1] Per-room tab-health diagnostic + live screenshot for Settings > Room
// browser health. The room-view relay binds localhost only (reachable from here, not
// from the client), so proxy its /roomtabs (JSON) and /shot (JPEG) through the bridge.
app.get('/roomtabs', async (req, res) => {
  if (!ROOMVIEW_PORT) return res.json({ error: 'roomview off', tabs: [], orphans: [], multiRoom: [], counts: {} });
  try {
    const room = req.query.room ? String(req.query.room) : '';
    const r = await fetch(`http://127.0.0.1:${ROOMVIEW_PORT}/roomtabs?room=${encodeURIComponent(room)}`);
    res.set('Cache-Control', 'no-store');
    res.status(r.status).type('application/json').send(await r.text());
  } catch (e) { res.status(502).json({ error: String(e && e.message || e) }); }
});
app.get('/tabhealth', async (req, res) => {
  if (!ROOMVIEW_PORT) return res.json({ error: 'roomview off', tabs: [], counts: {} });
  try {
    const r = await fetch(`http://127.0.0.1:${ROOMVIEW_PORT}/tabhealth`);
    res.set('Cache-Control', 'no-store');
    res.status(r.status).type('application/json').send(await r.text());
  } catch (e) { res.status(502).json({ error: String(e && e.message || e) }); }
});
app.get('/roomshot', (req, res) => {
  if (!ROOMVIEW_PORT) return res.status(404).end();
  const room = req.query.room ? String(req.query.room) : '';
  const target = req.query.target ? String(req.query.target) : '';
  const qs = target ? `target=${encodeURIComponent(target)}` : `room=${encodeURIComponent(room)}`;
  const preq = http.get(`http://127.0.0.1:${ROOMVIEW_PORT}/shot?${qs}`, (pr) => {
    res.set('Cache-Control', 'no-store'); res.status(pr.statusCode || 200);
    if (pr.headers['content-type']) res.set('Content-Type', pr.headers['content-type']);
    pr.pipe(res);
  });
  preq.on('error', () => { try { res.status(502).end(); } catch {} });
  preq.setTimeout(4000, () => { preq.destroy(); try { res.status(504).end(); } catch {} });
});

// ── Per-room background colour: recent-colours store (shared across this user's browsers) ──
const ROOMBG_RECENTS_FILE = path.join(process.env.HOME || os.homedir(), '.claude', 'roombg-recents.json');
app.get('/roombg/recents', (req, res) => {
  try { const a = JSON.parse(fs.readFileSync(ROOMBG_RECENTS_FILE, 'utf8')); res.json(Array.isArray(a) ? a : []); }
  catch { res.json([]); }
});
app.post('/roombg/recents', (req, res) => {
  const seen = new Set();
  const colors = ((req.body && Array.isArray(req.body.colors)) ? req.body.colors : [])
    .filter(c => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c))
    .map(c => c.toLowerCase())
    .filter(c => (seen.has(c) ? false : (seen.add(c), true)))
    .slice(0, 12);
  try { fs.writeFileSync(ROOMBG_RECENTS_FILE, JSON.stringify(colors)); res.json({ ok: true, colors }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// ── Per-room background colour: room->colour assignment map (shared across this user's browsers) ──
// [ROOMBG_SYNC_V1] The room->colour assignment used to live only in each browser's localStorage,
// so colours never followed the user across browser profiles/devices. Persist it server-side like
// recents. Every read+write goes through one in-process promise chain: a GET runs only after
// already-enqueued writes commit, and concurrent writes to different rooms can't clobber
// (atomic read-modify-write; server arrival order = last-write-wins). Each op catches so a single
// failed read/write can't leave the chain permanently rejected.
const ROOMBG_ROOMS_FILE = path.join(process.env.HOME || os.homedir(), '.claude', 'roombg-rooms.json');
let _roombgChain = Promise.resolve();
function roombgEnqueue(fn) { const p = _roombgChain.then(fn, fn); _roombgChain = p.then(() => {}, () => {}); return p; }
function roombgReadMap() { try { const o = JSON.parse(fs.readFileSync(ROOMBG_ROOMS_FILE, 'utf8')); return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {}; } catch { return {}; } }
app.get('/roombg/rooms', (req, res) => {
  roombgEnqueue(() => { res.json(roombgReadMap()); }).catch(() => { try { res.json({}); } catch {} });
});
app.post('/roombg/rooms', (req, res) => {
  const roomId = (req.body && typeof req.body.roomId === 'string') ? req.body.roomId : '';
  let color = (req.body && typeof req.body.color === 'string') ? req.body.color : '';
  if (!roomId) return res.status(400).json({ error: 'roomId required' });
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) return res.status(400).json({ error: 'bad color' });
  color = color ? color.toLowerCase() : '';
  roombgEnqueue(() => {
    const map = roombgReadMap();
    if (color) map[roomId] = color; else delete map[roomId];
    fs.writeFileSync(ROOMBG_ROOMS_FILE, JSON.stringify(map));
    res.json({ ok: true, rooms: map });
  }).catch(e => { try { res.status(500).json({ error: e.message }); } catch {} });
});


// [INFRA_HEALTH_V1] Serve the daily infra-health snapshot for Settings > Infra Health.
// infra-health-check.sh (cron, 04:00 BA) writes ~/.claude/autonomy/infra-health-status.json
// (latest per-check snapshot) + appends infra-health-history.jsonl (one line per run).
app.get('/infra-health', (req, res) => {
  const dir = path.join(process.env.HOME || os.homedir(), '.claude', 'autonomy');
  let status = null, history = [];
  try { status = JSON.parse(fs.readFileSync(path.join(dir, 'infra-health-status.json'), 'utf8')); } catch {}
  try {
    const lines = fs.readFileSync(path.join(dir, 'infra-health-history.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    history = lines.slice(-30).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch {}
  res.json({ status, history });
});

// >>> [ROOM_MEMORY_VIEWER_V1] Read-only viewer: this room's memory (.md) + instructions in force.
// Resolves the room's OWN Claude config dir via roomClaudeConfigDir (same derivation spawnProc
// uses); serves only whitelisted *.md memory files + the fixed Project/Room CLAUDE.md. Secrets
// (.credentials.json/.claude.json/backups/sessions/*.jsonl) are never in scope. lstat regular-file
// guard (no symlink -> secret), realpath containment, per-file 256KB + total 2MB content-byte caps.
const RM_PER_FILE_CAP = 256 * 1024;      // per-file content-byte cap
const RM_TOTAL_CAP    = 2 * 1024 * 1024; // total content-byte budget (reserved files charged first)
function _rmSafeUtf8(buf) {
  // Trim a trailing incomplete multibyte sequence so a byte-cut slice never ends in U+FFFD.
  return buf.toString('utf8').replace(/\uFFFD+$/, '');
}
function _rmMakeEntry(fullPath, name, label, reserved, spentRef, expectedParentReal) {
  let st;
  try { st = fs.lstatSync(fullPath); } catch { return null; }
  if (!st.isFile() || st.isSymbolicLink()) return null;   // regular files only — never follow a symlink to a secret
  try {
    const real = fs.realpathSync(fullPath);
    if (expectedParentReal && path.dirname(real) !== expectedParentReal) return null;   // canonical file must sit directly under the intended dir
  } catch { return null; }
  let buf;
  try { buf = fs.readFileSync(fullPath); } catch { return null; }
  const originalBytes = buf.length;
  const e = { name: name, originalBytes: originalBytes, truncated: false };
  if (label) e.label = label;
  if (!reserved && spentRef.n >= RM_TOTAL_CAP) { e.content = ''; e.truncated = true; e.omitted = true; return e; }
  let cap = RM_PER_FILE_CAP;
  if (!reserved) cap = Math.min(cap, RM_TOTAL_CAP - spentRef.n);
  let out = buf;
  if (originalBytes > cap) { out = buf.slice(0, cap); e.truncated = true; }
  const content = _rmSafeUtf8(out);
  e.content = content;
  spentRef.n += Buffer.byteLength(content, 'utf8');
  return e;
}
function _rmRealDir(p) {
  // true iff p is a real directory (NOT a symlink). lstat does not follow the final component.
  try { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}
function _rmResolveMemDir(configDir, slug) {
  // Follow ONLY the credential-steward 'projects' directory symlink. configDir, <slug> and
  // memory must each be real (non-symlink) directories, so a symlinked memory/<slug> pointing
  // at an arbitrary tree is rejected. Returns the trusted canonical memory realpath, or null.
  if (!_rmRealDir(configDir)) return null;
  const projects = path.join(configDir, 'projects');
  let st; try { st = fs.lstatSync(projects); } catch { return null; }
  if (st.isSymbolicLink()) {
    // Only the credential-steward projects symlink (-> <HOME>/.claude/projects) may be followed;
    // a symlink to any other target is rejected. Expected target derived dynamically, not hardcoded.
    const _stewardProjects = path.join(process.env.HOME || os.homedir(), '.claude', 'projects');
    let realProjects, realExpected;
    try { realProjects = fs.realpathSync(projects); realExpected = fs.realpathSync(_stewardProjects); } catch { return null; }
    if (realProjects !== realExpected) return null;
    try { if (!fs.statSync(realProjects).isDirectory()) return null; } catch { return null; }
  } else if (!st.isDirectory()) return null;   // a real (non-symlink) projects dir stays valid for future isolated stores
  const slugDir = path.join(projects, slug);
  try { st = fs.lstatSync(slugDir); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  const memDir = path.join(slugDir, 'memory');
  try { st = fs.lstatSync(memDir); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  try { return fs.realpathSync(memDir); } catch { return null; }
}
app.get('/room-memory', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const roomId = String((req.query && req.query.roomId) || '');
    if (!roomId || roomId.length > 512) return res.status(400).json({ error: 'Invalid roomId' });
    // Canonical room-validity: a warm session, else the persisted room map. The raw key is
    // NEVER used as a path component (hashed by roomSafeId), so no character whitelist is needed.
    let S = clientSessions.get(roomId);
    if (!S) {
      let known = false;
      try { known = !!_loadRoomMap()[roomId]; } catch {}
      if (!known) return res.status(404).json({ error: 'Unknown room' });
      try { S = makeSession(roomId); restoreRoom(S); } catch (e) { S = null; }
      if (!S) return res.status(404).json({ error: 'Unknown room' });
    }
    const spentRef = { n: 0 };
    const projPath = path.join(CLAUDE_CWD, 'CLAUDE.md');
    let projReal = null; try { projReal = fs.realpathSync(CLAUDE_CWD); } catch {}
    const mkProj = () => _rmMakeEntry(projPath, 'CLAUDE.md', 'Project CLAUDE.md', true, spentRef, projReal);
    // Non-Claude (Codex) room: no Claude memory layout — empty memory + project instruction only.
    let engine = 'claude';
    try { engine = ((typeof resolveRoomEngine === 'function' && resolveRoomEngine(S)) || {}).engine || 'claude'; } catch {}
    if (engine === 'codex') {
      const instructions = []; const p = mkProj(); if (p) instructions.push(p);
      return res.json({ memoryIndex: null, memoryFiles: [], instructions: instructions, editable: false });
    }
    // Claude room: authoritative account binding ONLY (never fall back to the active account).
    let account = S.credentialClaudeAccount || S.selClaudeAccount || null;
    if (!account) { try { account = resolveRoomAccount(S, 'claude') || null; } catch {} }
    if (!account) { try { const rm = _loadRoomMap()[roomId]; if (rm && rm.claudeAccount) account = rm.claudeAccount; } catch {} }
    if (!account) return res.status(409).json({ error: "Cannot determine this room's account" });
    const configDir = _rmRuntimeDir(S, roomClaudeConfigDir(account, roomId));
    const slug = CLAUDE_CWD.replace(/\//g, '-');
    const cfgReal = _rmRealDir(configDir) ? configDir : null;   // configDir itself must be a real (non-symlink) dir
    const memRootReal = cfgReal ? _rmResolveMemDir(cfgReal, slug) : null;   // validates the chain; follows ONLY the projects symlink
    // Canonical reserved order: MEMORY.md -> Project CLAUDE.md -> Room CLAUDE.md -> topic files.
    const memoryIndex = memRootReal ? _rmMakeEntry(path.join(memRootReal, 'MEMORY.md'), 'MEMORY.md', null, true, spentRef, memRootReal) : null;
    const instructions = [];
    const p = mkProj(); if (p) instructions.push(p);
    const room = cfgReal ? _rmMakeEntry(path.join(cfgReal, 'CLAUDE.md'), 'CLAUDE.md', 'Room CLAUDE.md', true, spentRef, cfgReal) : null;
    if (room) instructions.push(room);
    const memoryFiles = [];
    if (memRootReal) {
      let names = [];
      try { names = fs.readdirSync(memRootReal).filter(n => /\.md$/i.test(n) && n !== 'MEMORY.md').sort(); } catch {}
      for (const n of names) {
        const e = _rmMakeEntry(path.join(memRootReal, n), n, null, false, spentRef, memRootReal);
        if (e) memoryFiles.push(e);
      }
    }
    _rmTagEditable(instructions, memoryFiles, memoryIndex);   // [ROOM_MEMORY_EDIT_V1]
    let _rmInstrEnabled = true; try { const _rmRec = _loadRoomMap()[roomId]; if (_rmRec && _rmRec.instructionsEnabled === false) _rmInstrEnabled = false; } catch {}
    const _rmRoomClaudePresent = instructions.some(function (e) { return e && e.fileType === 'instruction'; });
    return res.json({ memoryIndex: memoryIndex, memoryFiles: memoryFiles, instructions: instructions, editable: true, instructionsEnabled: _rmInstrEnabled, roomClaudePresent: _rmRoomClaudePresent });
  } catch (e) {
    console.error('[Bridge] [ROOM_MEMORY_VIEWER_V1] error:', e && e.message);
    return res.status(500).json({ error: 'internal error' });
  }
});
// <<< [ROOM_MEMORY_VIEWER_V1]

// >>> [ROOM_DOCS_V1] Per-room generated-documents folder + download. Documents Claude
// generates for a room live in <roomConfigDir>/documents/. The titlebar folder button
// lists them and offers a download link. Read-only to the client (list + stream only).
// Mirrors room-memory's authoritative room->account->configDir resolution; the raw room
// key is never a path component (hashed by roomSafeId).
function _rdResolveDocsDir(roomId) {
  let S = clientSessions.get(roomId);
  if (!S) {
    let known = false;
    try { known = !!_loadRoomMap()[roomId]; } catch {}
    if (!known) return { err: 404 };
    try { S = makeSession(roomId); restoreRoom(S); } catch (e) { S = null; }
    if (!S) return { err: 404 };
  }
  let engine = 'claude';
  try { engine = ((typeof resolveRoomEngine === 'function' && resolveRoomEngine(S)) || {}).engine || 'claude'; } catch {}
  let account = S.credentialClaudeAccount || S.selClaudeAccount || null;
  if (!account) { try { account = resolveRoomAccount(S, engine === 'codex' ? 'codex' : 'claude') || null; } catch {} }
  if (!account) { try { const rm = _loadRoomMap()[roomId]; if (rm && (rm.claudeAccount || rm.codexAccount)) account = rm.claudeAccount || rm.codexAccount; } catch {} }
  if (!account) return { err: 409 };
  const configDir = _rmRuntimeDir(S, roomClaudeConfigDir(account, roomId));
  return { docsDir: path.join(configDir, 'documents') };
}
app.get('/room-documents', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const roomId = String((req.query && req.query.roomId) || '');
    if (!roomId || roomId.length > 512) return res.status(400).json({ error: 'Invalid roomId' });
    const r = _rdResolveDocsDir(roomId);
    if (r.err === 404) return res.status(404).json({ error: 'Unknown room' });
    if (r.err === 409) return res.status(409).json({ error: "Cannot determine this room's account" });
    let dirReal = null;
    try { dirReal = fs.realpathSync(r.docsDir); } catch { dirReal = null; }
    const docs = [];
    if (dirReal && _rmRealDir(dirReal)) {
      let names = [];
      try { names = fs.readdirSync(dirReal); } catch { names = []; }
      for (const n of names) {
        if (!n || n.startsWith('.')) continue;
        const full = path.join(dirReal, n);
        let st; try { st = fs.lstatSync(full); } catch { continue; }
        if (!st.isFile() || st.isSymbolicLink()) continue;
        docs.push({ name: n, size: st.size, mtime: st.mtimeMs });
      }
      docs.sort((a, b) => b.mtime - a.mtime);
    }
    return res.json({ documents: docs });
  } catch (e) {
    console.error('[Bridge] [ROOM_DOCS_V1] list error:', e && e.message);
    return res.status(500).json({ error: 'internal error' });
  }
});
app.get('/room-documents/download', (req, res) => {
  try {
    const roomId = String((req.query && req.query.roomId) || '');
    const name = String((req.query && req.query.name) || '');
    if (!roomId || roomId.length > 512) return res.status(400).json({ error: 'Invalid roomId' });
    if (!name || name.length > 255 || name !== path.basename(name) || name.startsWith('.') || /[\/\\]/.test(name)) {
      return res.status(400).json({ error: 'Invalid name' });
    }
    const r = _rdResolveDocsDir(roomId);
    if (r.err) return res.status(r.err).json({ error: r.err === 404 ? 'Unknown room' : "Cannot determine this room's account" });
    let dirReal = null;
    try { dirReal = fs.realpathSync(r.docsDir); } catch { return res.status(404).json({ error: 'No documents' }); }
    if (!_rmRealDir(dirReal)) return res.status(404).json({ error: 'No documents' });
    const full = path.join(dirReal, name);
    let st; try { st = fs.lstatSync(full); } catch { return res.status(404).json({ error: 'Not found' }); }
    if (!st.isFile() || st.isSymbolicLink()) return res.status(404).json({ error: 'Not found' });
    let realFull; try { realFull = fs.realpathSync(full); } catch { return res.status(404).json({ error: 'Not found' }); }
    if (path.dirname(realFull) !== dirReal) return res.status(404).json({ error: 'Not found' });
    return res.download(realFull, name);
  } catch (e) {
    console.error('[Bridge] [ROOM_DOCS_V1] download error:', e && e.message);
    return res.status(500).json({ error: 'internal error' });
  }
});
// <<< [ROOM_DOCS_V1]

// >>> [ROOM_MEMORY_EDIT_V1] Editable room memory + [ROOM_INSTR_INJECT_V1] instruction injection.
// Builds directly on [ROOM_MEMORY_VIEWER_V1]: same room-validity check, authoritative account
// binding, roomClaudeConfigDir derivation, realpath containment and 256KB/2MB caps. Whitelist is a
// SERVER-SIDE security boundary: only the room-level CLAUDE.md and topic *.md files in the room
// memory dir are writable; project CLAUDE.md, shared MEMORY.md and everything else are rejected.

// Tag each viewer entry with server-authoritative editability so the panel never decides it itself.
function _rmTagEditable(instructions, memoryFiles, memoryIndex) {
  try {
    if (memoryIndex) { memoryIndex.editable = false; memoryIndex.fileType = 'locked'; }
    (memoryFiles || []).forEach(e => { if (e) { e.editable = true; e.fileType = 'memory'; e.postName = e.name; } });
    (instructions || []).forEach(e => {
      if (!e) return;
      if (e.label === 'Room CLAUDE.md') { e.editable = true; e.fileType = 'instruction'; e.postName = 'CLAUDE.md'; }
      else { e.editable = false; e.fileType = 'locked'; }   // Project CLAUDE.md stays locked
    });
  } catch {}
}

// Create-capable variant of _rmResolveMemDir. Follows ONLY the credential-steward projects symlink
// (or an already-real projects dir); every created/existing component must be a real, non-symlink
// directory, created 0700. When create=true and the room's projects layout is absent, it fabricates
// the SAME layout the credential-steward's issueClaude does: the canonical <HOME>/.claude/projects
// store plus a `projects` symlink in the room runtime dir pointing at it — so the file is written where
// the room's Claude actually reads it AND where the viewer/injection resolve it. Returns the trusted
// memory realpath, or null.
function _rmResolveMemDirW(configDir, slug, create) {
  const stewardProjects = path.join(process.env.HOME || os.homedir(), '.claude', 'projects');
  if (!_rmRealDir(configDir)) {
    if (!create) return null;
    try { fs.mkdirSync(configDir, { recursive: true, mode: 0o700 }); } catch { return null; }
    if (!_rmRealDir(configDir)) return null;
  }
  const projects = path.join(configDir, 'projects');
  let st; try { st = fs.lstatSync(projects); } catch { st = null; }
  let projReal = null;
  const _validateSymlink = () => {
    let realProjects, realExpected;
    try { realProjects = fs.realpathSync(projects); realExpected = fs.realpathSync(stewardProjects); } catch { return null; }
    if (!realProjects || realProjects !== realExpected) return null;
    try { if (!fs.statSync(realProjects).isDirectory()) return null; } catch { return null; }
    return realProjects;
  };
  if (st && st.isSymbolicLink()) {
    projReal = _validateSymlink();
    if (!projReal) return null;
  } else if (st && st.isDirectory()) {
    try { projReal = fs.realpathSync(projects); } catch { return null; }
  } else if (!st && create) {
    // Fabricate the steward-consistent layout, idempotently.
    try { fs.mkdirSync(stewardProjects, { recursive: true, mode: 0o700 }); } catch { return null; }
    try { fs.symlinkSync(stewardProjects, projects, 'dir'); } catch (e) { /* raced or now exists — re-stat below */ }
    try { st = fs.lstatSync(projects); } catch { return null; }
    if (st.isSymbolicLink()) { projReal = _validateSymlink(); if (!projReal) return null; }
    else if (st.isDirectory()) { try { projReal = fs.realpathSync(projects); } catch { return null; } }
    else return null;
  } else {
    return null;   // absent and not creating
  }
  const slugDir = path.join(projReal, slug);
  try { st = fs.lstatSync(slugDir); } catch { st = null; }
  if (st) { if (!st.isDirectory() || st.isSymbolicLink()) return null; }
  else if (create) { try { fs.mkdirSync(slugDir, { mode: 0o700 }); } catch { return null; } }
  else return null;
  const memDir = path.join(slugDir, 'memory');
  try { st = fs.lstatSync(memDir); } catch { st = null; }
  if (st) { if (!st.isDirectory() || st.isSymbolicLink()) return null; }
  else if (create) { try { fs.mkdirSync(memDir, { mode: 0o700 }); } catch { return null; } }
  else return null;
  try { return fs.realpathSync(memDir); } catch { return null; }
}

// [ROOM_INSTR_INJECT_V1] Assemble the room's EFFECTIVE instructions: project CLAUDE.md + room
// CLAUDE.md (mandatory, whichever exist), with a tiny POINTER to MEMORY.md prepended when the index
// file exists. MEMORY.md CONTENT is NOT injected (nor are the topic *.md files) — the index + topic
// files are the autonomous long-term memory store, recalled on demand, and the harness also loads
// MEMORY.md natively; injecting the ~42KB index re-fed it into the transcript on every memory write
// (whole-block hash) and kept compaction heavy. Returns a hash (over exactly the injected block) +
// byte size + the wrapped block. FAILS CLOSED (returns disabled, injects nothing) on any present-
// but-unreadable CLAUDE.md, if the mandatory CLAUDE.md(s) exceed the 96KB injected cap, or if any
// single file exceeds the 256KB per-file cap. Disabled for Codex rooms and when the room's
// bridge-rooms.json instructionsEnabled === false.
const ROOM_INSTR_OPEN = '<room-instructions>';
const ROOM_INSTR_CLOSE = '</room-instructions>';
function assembleRoomInstructions(S) {
  const OFF = { enabled: false, text: '', bytes: 0, hash: null };
  try {
    if (!S || !S.key) return OFF;
    let rec = null; try { rec = _loadRoomMap()[S.key] || null; } catch {}
    if (rec && rec.instructionsEnabled === false) return OFF;   // per-room opt-out
    let engine = 'claude';
    try { engine = ((typeof resolveRoomEngine === 'function' && resolveRoomEngine(S)) || {}).engine || 'claude'; } catch {}
    if (engine === 'codex') return OFF;   // no Claude memory layout
    let account = S.credentialClaudeAccount || S.selClaudeAccount || null;
    if (!account) { try { account = resolveRoomAccount(S, 'claude') || null; } catch {} }
    if (!account && rec && rec.claudeAccount) account = rec.claudeAccount;
    if (!account) return OFF;   // authoritative binding only
    const configDir = _rmRuntimeDir(S, roomClaudeConfigDir(account, S.key));
    const slug = CLAUDE_CWD.replace(/\//g, '-');
    const cfgReal = _rmRealDir(configDir) ? configDir : null;
    const memRootReal = cfgReal ? _rmResolveMemDir(cfgReal, slug) : null;
    // [ROOM_INSTR_INJECT_V1] Inject ONLY the CLAUDE.md(s) plus a tiny POINTER to MEMORY.md — NEVER
    // the index content or the autonomous-memory topic *.md files. Those are the long-term memory
    // store (recalled on demand); injecting the index re-fed ~42KB into the transcript on every
    // memory write (whole-block hash) and kept compaction heavy. RM_INSTR_INJECT_CAP bounds the
    // injected block deterministically; the hash is computed over exactly what is injected.
    const RM_INSTR_INJECT_CAP = 96 * 1024;   // 96KB hard ceiling on the injected instruction block
    let failClosed = false;
    // Read one instruction file -> trimmed string, else null. ENOENT = legitimately absent = skip.
    // A file that EXISTS but cannot be lstat'd / realpath'd / read (EACCES etc.) or exceeds the
    // 256KB per-file cap fails the WHOLE assembly closed (never inject a silently partial set).
    const readPart = (full, dirReal) => {
      let st;
      try { st = fs.lstatSync(full); }
      catch (e) { if (e && e.code === 'ENOENT') return null; failClosed = true; console.log('[Bridge] [ROOM_INSTR_INJECT_V1] fail-closed: lstat ' + full + ' ' + e.message); return null; }
      if (!st.isFile() || st.isSymbolicLink()) return null;
      try { const real = fs.realpathSync(full); if (path.dirname(real) !== dirReal) return null; }
      catch (e) { if (e && e.code === 'ENOENT') return null; failClosed = true; console.log('[Bridge] [ROOM_INSTR_INJECT_V1] fail-closed: realpath ' + full + ' ' + e.message); return null; }
      let buf;
      try { buf = fs.readFileSync(full); }
      catch (e) { if (e && e.code === 'ENOENT') return null; failClosed = true; console.log('[Bridge] [ROOM_INSTR_INJECT_V1] fail-closed: read ' + full + ' ' + e.message); return null; }
      if (buf.length > RM_PER_FILE_CAP) { failClosed = true; console.log('[Bridge] [ROOM_INSTR_INJECT_V1] fail-closed: ' + full + ' ' + buf.length + 'B > 256KB'); return null; }
      const s = _rmSafeUtf8(buf).trim();
      return s || null;
    };
    let projReal = null;
    try { projReal = fs.realpathSync(CLAUDE_CWD); } catch (e) { if (!(e && e.code === 'ENOENT')) { console.log('[Bridge] [ROOM_INSTR_INJECT_V1] fail-closed: realpath cwd ' + e.message); return OFF; } }
    // MEMORY.md is referenced by a tiny pointer only (its CONTENT is never injected). We just
    // confirm the index file exists, then point the agent at it to read on demand.
    let memPointer = null;
    if (memRootReal) {
      const _memFile = path.join(memRootReal, 'MEMORY.md');
      try {
        const _mst = fs.lstatSync(_memFile);
        if (_mst.isFile() && !_mst.isSymbolicLink()) {
          memPointer = '# Memory\nYour long-term memory index lives at ' + _memFile + ' (topic *.md files alongside it). Read it on demand — it is intentionally NOT injected here, to keep the transcript light.';
        }
      } catch (e) { if (!(e && e.code === 'ENOENT')) console.log('[Bridge] [ROOM_INSTR_INJECT_V1] memory-pointer stat ' + _memFile + ' ' + e.message); }
    }
    const projPart = projReal    ? readPart(path.join(CLAUDE_CWD, 'CLAUDE.md'), projReal) : null;
    const roomPart = cfgReal     ? readPart(path.join(cfgReal, 'CLAUDE.md'), cfgReal) : null;
    if (failClosed) return OFF;   // any present-but-unreadable instruction file fails closed
    const _wrap = (arr) => ROOM_INSTR_OPEN + '\n' + arr.join('\n\n') + '\n' + ROOM_INSTR_CLOSE;
    // Mandatory = whichever CLAUDE.md files EXIST (a missing room CLAUDE.md must NOT disable a valid
    // project CLAUDE.md). The tiny MEMORY.md pointer is prepended when present (it is far under the
    // cap); only the CLAUDE.md(s) are the size-bearing content and are bounded by the cap.
    const mandatory = [projPart, roomPart].filter(Boolean);
    if (mandatory.length) {
      const mandBytes = Buffer.byteLength(_wrap(mandatory), 'utf8');
      if (mandBytes > RM_INSTR_INJECT_CAP) { console.log('[Bridge] [ROOM_INSTR_INJECT_V1] fail-closed: mandatory CLAUDE.md ' + mandBytes + 'B > ' + RM_INSTR_INJECT_CAP + 'B cap room ' + S.key); return OFF; }
    }
    let chosen;
    if (memPointer && Buffer.byteLength(_wrap([memPointer].concat(mandatory)), 'utf8') <= RM_INSTR_INJECT_CAP) {
      chosen = [memPointer].concat(mandatory);   // tiny memory pointer first, then CLAUDE.md(s)
    } else {
      chosen = mandatory;                        // CLAUDE.md(s) only
    }
    if (!chosen.length) return OFF;
    const body = chosen.join('\n\n');
    if (!body) return OFF;
    const wrapped = _wrap(chosen);
    const bytes = Buffer.byteLength(wrapped, 'utf8');
    const hash = require('crypto').createHash('sha256').update(wrapped).digest('hex');
    return { enabled: true, text: wrapped, bytes: bytes, hash: hash };
  } catch (e) { console.log('[Bridge] [ROOM_INSTR_INJECT_V1] assemble error: ' + (e && e.message)); return OFF; }
}

// [ROOM_INSTR_INJECT_V1] Normalize a queued/journaled turn to {text, meta}. Backward compatible:
// legacy string entries (older journals, Codex string turns) become {text, meta:{}}.
function _instrNormTurn(e) {
  if (e && typeof e === 'object' && 'text' in e) return { text: String(e.text == null ? '' : e.text), meta: (e.meta && typeof e.meta === 'object') ? e.meta : {} };
  return { text: String(e == null ? '' : e), meta: {} };
}

// [ROOM_MEMORY_EDIT_V1] Write a whitelisted room memory file. See boundary notes above.
app.post('/room-memory', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const b = req.body || {};
    const roomId = String(b.roomId || '');
    const fileType = String(b.fileType || '');
    let fileName = String(b.fileName || '');
    const content = (typeof b.content === 'string') ? b.content : null;
    const create = b.create === true;
    if (!roomId || roomId.length > 512) return res.status(400).json({ error: 'Invalid roomId' });
    if (fileType !== 'instruction' && fileType !== 'memory') return res.status(400).json({ error: 'Invalid fileType' });
    if (content == null) return res.status(400).json({ error: 'Missing content' });
    // Room validity — mirror the GET handler exactly.
    let S = clientSessions.get(roomId);
    if (!S) {
      let known = false; try { known = !!_loadRoomMap()[roomId]; } catch {}
      if (!known) return res.status(404).json({ error: 'Unknown room' });
      try { S = makeSession(roomId); restoreRoom(S); } catch { S = null; }
      if (!S) return res.status(404).json({ error: 'Unknown room' });
    }
    // Codex rooms have no editable Claude memory layout.
    let engine = 'claude';
    try { engine = ((typeof resolveRoomEngine === 'function' && resolveRoomEngine(S)) || {}).engine || 'claude'; } catch {}
    if (engine === 'codex') return res.status(403).json({ error: 'This room has no editable Claude memory' });
    // Authoritative account binding ONLY (never the active account).
    let account = S.credentialClaudeAccount || S.selClaudeAccount || null;
    if (!account) { try { account = resolveRoomAccount(S, 'claude') || null; } catch {} }
    if (!account) { try { const rm = _loadRoomMap()[roomId]; if (rm && rm.claudeAccount) account = rm.claudeAccount; } catch {} }
    if (!account) return res.status(409).json({ error: "Cannot determine this room's account" });
    const configDir = _rmRuntimeDir(S, roomClaudeConfigDir(account, roomId));
    const slug = CLAUDE_CWD.replace(/\//g, '-');

    // Resolve the whitelisted target + its validated (realpath'd) parent dir.
    let parentReal = null, targetPath = null;
    if (fileType === 'instruction') {
      // Only the fixed room CLAUDE.md is writable via this fileType. The payload MUST name it exactly
      // (reject omitted / traversal / project path / topic) — never trust or infer the client's intent.
      if (String(b.fileName || '') !== 'CLAUDE.md') return res.status(400).json({ error: "instruction fileType requires fileName 'CLAUDE.md'" });
      let cfgReal = _rmRealDir(configDir) ? configDir : null;
      if (!cfgReal && create) { try { fs.mkdirSync(configDir, { recursive: true, mode: 0o700 }); } catch {} cfgReal = _rmRealDir(configDir) ? configDir : null; }
      if (!cfgReal) return res.status(409).json({ error: 'Room config dir unavailable' });
      try { parentReal = fs.realpathSync(cfgReal); } catch { return res.status(409).json({ error: 'Room config dir unavailable' }); }
      fileName = 'CLAUDE.md';                          // fixed; client fileName ignored
      targetPath = path.join(parentReal, 'CLAUDE.md');
    } else {
      // topic .md — basename only, .md, not MEMORY.md, no dotfile/traversal.
      if (!/^[A-Za-z0-9._-]+\.md$/i.test(fileName) || path.basename(fileName) !== fileName || fileName === 'MEMORY.md' || fileName.charAt(0) === '.') {
        return res.status(400).json({ error: 'Invalid fileName' });
      }
      const memRootReal = _rmResolveMemDirW(configDir, slug, create);
      if (!memRootReal) return res.status(409).json({ error: 'Room memory store not initialised' });
      parentReal = memRootReal;
      targetPath = path.join(parentReal, fileName);
    }

    // Containment + existence.
    const exists = fs.existsSync(targetPath);
    if (exists) {
      let st; try { st = fs.lstatSync(targetPath); } catch { st = null; }
      if (!st || !st.isFile() || st.isSymbolicLink()) return res.status(400).json({ error: 'Target is not a regular file' });
      try { if (path.dirname(fs.realpathSync(targetPath)) !== parentReal) return res.status(400).json({ error: 'Path containment failed' }); }
      catch { return res.status(400).json({ error: 'Path containment failed' }); }
    } else if (!create) {
      return res.status(404).json({ error: 'File does not exist (pass create:true)' });
    }

    // Managed single-line audit comment at the top (mirrors the task-update timestamp pattern).
    // Strip any prior managed comment the client echoed back so it never accumulates.
    const auditRe = /^<!--\s*\[ROOM_MEMORY_EDIT\][^\n]*-->\n?/;
    let bodyContent = String(content).replace(auditRe, '');
    const audit = '<!-- [ROOM_MEMORY_EDIT] saved ' + new Date().toISOString() + ' acct=' + account + ' -->\n';
    let finalStr = audit + bodyContent;
    if (!finalStr.endsWith('\n')) finalStr += '\n';
    const finalBytes = Buffer.byteLength(finalStr, 'utf8');
    if (finalBytes > RM_PER_FILE_CAP) return res.status(413).json({ error: 'File exceeds 256KB' });

    // 2MB total across ALL active injectable files (mirrors assembly: MEMORY.md + project CLAUDE.md +
    // room CLAUDE.md + topic files), with THIS file's proposed size substituted, plus the wrapper and
    // '\n\n' separator bytes assembly adds. Authoritative guard is assembly's own final-size check;
    // this is the pre-write mirror. Errors are logged, never silently swallowed.
    {
      let total = finalBytes, files = 1, capErr = null;
      const addSz = (fp) => { if (!fp || fp === targetPath || capErr) return; try { const st = fs.lstatSync(fp); if (st.isFile() && !st.isSymbolicLink()) { total += st.size; files++; } } catch (e) { if (e && e.code !== 'ENOENT') capErr = e; } };
      try {
        const cfgR = _rmRealDir(configDir) ? fs.realpathSync(configDir) : null;
        const memR = cfgR ? _rmResolveMemDir(cfgR, slug) : null;
        if (memR) addSz(path.join(memR, 'MEMORY.md'));
        let projReal2 = null; try { projReal2 = fs.realpathSync(CLAUDE_CWD); } catch (e) { if (e && e.code !== 'ENOENT') capErr = e; }
        if (projReal2) addSz(path.join(projReal2, 'CLAUDE.md'));   // project CLAUDE.md counts toward the injected budget
        if (cfgR) addSz(path.join(cfgR, 'CLAUDE.md'));
        if (memR && !capErr) { let names = []; try { names = fs.readdirSync(memR).filter(n => /\.md$/i.test(n) && n !== 'MEMORY.md'); } catch (e) { if (e && e.code !== 'ENOENT') capErr = e; } for (const n of names) addSz(path.join(memR, n)); }
      } catch (e) { capErr = e; }
      // Caps are a security boundary: any accounting failure (other than a legitimately absent file)
      // aborts the save fail-closed rather than proceeding on an unknown total.
      if (capErr) { console.log('[Bridge] [ROOM_MEMORY_EDIT_V1] cap accounting failed (fail-closed): ' + capErr.message); return res.status(500).json({ error: 'cap accounting failed' }); }
      total += (ROOM_INSTR_OPEN.length + ROOM_INSTR_CLOSE.length + 2) + Math.max(0, files - 1) * 2;   // wrapper + inter-file '\n\n'
      if (total > RM_TOTAL_CAP) return res.status(413).json({ error: 'Room memory total exceeds 2MB' });
    }

    // Single .bak of the prior version. GUARANTEED: if we cannot make the backup we abort the save
    // (never overwrite without one). Race-safe: verify + remove any existing .bak, then create with
    // wx (O_EXCL) so a symlink raced into the path fails the write closed instead of being followed.
    if (exists) {
      const bak = targetPath + '.bak';
      let priorBuf; try { priorBuf = fs.readFileSync(targetPath); } catch (e) { return res.status(500).json({ error: 'cannot read current file for backup' }); }
      let bst = null; try { bst = fs.lstatSync(bak); } catch {}
      if (bst && (!bst.isFile() || bst.isSymbolicLink())) return res.status(400).json({ error: 'Unsafe .bak target' });
      if (bst) { try { fs.unlinkSync(bak); } catch (e) { return res.status(500).json({ error: 'cannot rotate .bak' }); } }
      try { fs.writeFileSync(bak, priorBuf, { mode: 0o664, flag: 'wx' }); }
      catch (e) { console.log('[Bridge] [ROOM_MEMORY_EDIT_V1] bak failed: ' + e.message); return res.status(500).json({ error: 'backup failed — save aborted' }); }
    }
    const tmp = path.join(parentReal, '.rm-' + process.pid + '-' + Date.now() + '.tmp');   // temp in the SAME validated parent
    try {
      fs.writeFileSync(tmp, finalStr, { mode: 0o664, flag: 'wx' });   // wx: O_EXCL defeats a pre-planted temp symlink
      fs.renameSync(tmp, targetPath);
      try { fs.chmodSync(targetPath, 0o664); } catch {}
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      console.log('[Bridge] [ROOM_MEMORY_EDIT_V1] write failed: ' + e.message);
      return res.status(500).json({ error: 'write failed' });
    }
    console.log('[Bridge] [ROOM_MEMORY_EDIT_V1] saved ' + fileType + ' ' + fileName + ' (' + finalBytes + 'B) room ' + roomId + (exists ? '' : ' [created]'));
    return res.json({ ok: true, name: fileName, bytes: finalBytes, created: !exists });
  } catch (e) {
    console.error('[Bridge] [ROOM_MEMORY_EDIT_V1] error:', e && e.message);
    return res.status(500).json({ error: 'internal error' });
  }
});
// <<< [ROOM_MEMORY_EDIT_V1]


// ── Task panel: list/create/update/delete tasks in ~/workspace/tasks/ ─────────
// Each task is a markdown file with YAML-ish frontmatter. Tasks are per-user
// because each bridge process runs with a different HOME (bridge-peter/roy/john).
const TASKS_DIR = path.join(os.homedir(), 'workspace', 'tasks');
try { fs.mkdirSync(TASKS_DIR, { recursive: true }); } catch {}

function parseTaskFile(full) {
  let raw;
  try { raw = fs.readFileSync(full, 'utf8'); } catch { return null; }
  const fm = {};
  const m = raw.match(/^---\n([\s\S]*?)\n---/);
  if (m) {
    for (const line of m[1].split('\n')) {
      const kv = line.match(/^([a-zA-Z_]+):\s*(.*)$/);
      if (kv) fm[kv[1]] = kv[2].trim();
    }
  }
  let notes = '';
  const nm = raw.match(/##\s*Notes[^\n]*\n([\s\S]*?)(?:\n##\s|\s*$)/);
  if (nm) notes = nm[1].replace(/<!--[\s\S]*?-->/g, '').trim();
  let plan = '';
  const pm = raw.match(/##\s*Plan[^\n]*\n([\s\S]*?)(?:\n##\s|\s*$)/);
  if (pm) plan = pm[1].replace(/<!--[\s\S]*?-->/g, '').trim();
  let description = '';
  const dm = raw.match(/##\s*Task \(as entered\)[^\n]*\n([\s\S]*?)(?:\n##\s|\s*$)/);
  if (dm) description = dm[1].replace(/<!--[\s\S]*?-->/g, '').trim();
  let objective = '';
  const osec = raw.match(/##\s*Objective[^\n]*\n([\s\S]*?)(?:\n##\s|\s*$)/);
  if (osec) objective = osec[1].replace(/<!--[\s\S]*?-->/g, '').trim();
  if (!objective) {
    const om = description.match(/^\s*OBJECTIVE:\s*(.+)$/im);
    if (om) objective = om[1].trim();
  }
  return {
    file: path.basename(full),
    id: fm.id || '',
    title: isJunkTitle(fm.title) ? titleFromSlug(path.basename(full)) : fm.title,
    status: (fm.status || 'new').toLowerCase(),
    objective_clarity: (fm.objective_clarity || 'unknown').toLowerCase(),
    updated: fm.updated || '',
    session: (fm.session && fm.session.toLowerCase() !== 'unknown') ? fm.session : '',
    area: fm.area || '', type: fm.type || '', person: fm.person || '',
    duration: fm.duration || '', priority: fm.priority || '', project: fm.project || '',
    scheduled: fm.scheduled || '', order: fm.order || '', queued: fm.queued || '', queued_autonomous: fm.queued_autonomous || '', gsd_loop: fm.gsd_loop || '', requires_desktop: fm.requires_desktop || '', completed_at: fm.completed_at || '',
    notes, plan,
    description, objective, location: full,
  };
}
function setFm(content, key, value) {
  const line = `${key}: ${value}`;
  const re = new RegExp(`^${key}:.*$`, 'm');
  if (re.test(content)) return content.replace(re, line);
  if (/^title:.*$/m.test(content)) return content.replace(/^(title:.*)$/m, `$1\n${line}`);
  return content.replace(/^---\n/, `---\n${line}\n`);
}
const JUNK_TITLE_RE = /(hit your (session|usage) limit|session limit|usage limit|rate limit|resets?\s*\d|try again (later|in)|temporarily unavailable|overloaded|service unavailable|api error|context.{0,20}exceeded)/i;
function isJunkTitle(s) { const t = String(s || '').trim(); return !t || JUNK_TITLE_RE.test(t); }
function titleFromSlug(file) {
  const m = String(file).match(/^task-\d+-(.+)\.md$/);
  const slug = (m ? m[1] : String(file).replace(/\.md$/, '')).replace(/-/g, ' ').trim();
  return slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : 'Untitled task';
}

// --- Bridge task store: MariaDB via Laravel API (flag-gated per pane) -------
// If ~/.claude/bridge-task-jwt exists for THIS pane, its task panel reads/writes
// the shared MariaDB `tasks` table through the Laravel bridge API instead of the
// local .md files. Without the file every /tasks route falls through to the
// original file-based handlers below (other panes unchanged). Reversible: delete
// the JWT file to revert instantly. [BRIDGE_TASK_PROXY_V1]
const BRIDGE_TASK_JWT_FILE = path.join(process.env.HOME || os.homedir(), '.claude', 'bridge-task-jwt');
const BRIDGE_TASK_API = (process.env.BRIDGE_TASK_API || 'http://127.0.0.1:8000/api/bridge/tasks').replace(/\/$/, '');
function bridgeTaskJwt() {
  try { return fs.readFileSync(BRIDGE_TASK_JWT_FILE, 'utf8').trim(); } catch { return ''; }
}
// [PENDING_DRAFT_BADGE_V1] Fold autonomy-loop outbox drafts into the task list.
// The loop queues email drafts + WhatsApp-to-self messages under
// ~/.claude/autonomy/outbox/{drafts,whatsapp}/<id>.json (task_key = task file minus
// .md). Drained items move to a done/ subfolder, so anything still in the top-level
// folder whose status is not "done" is awaiting Peter. Each task gets a
// `pending_draft` field ('', 'email', 'whatsapp', 'both') the panel renders as a glyph.
const OUTBOX_DIR = path.join(process.env.HOME || os.homedir(), '.claude', 'autonomy', 'outbox');
function pendingDraftsByTask() {
  const map = {};
  const scan = (kind, sub) => {
    let files = [];
    try { files = fs.readdirSync(path.join(OUTBOX_DIR, sub)).filter(f => f.endsWith('.json')); } catch { return; }
    for (const f of files) {
      try {
        const o = JSON.parse(fs.readFileSync(path.join(OUTBOX_DIR, sub, f), 'utf8'));
        if (!o || !o.task_key) continue;
        if (String(o.status || '').toLowerCase() === 'done') continue;
        const key = (String(o.task_key).match(/^(task-\d+)/) || [])[1];
        if (!key) continue;
        (map[key] = map[key] || {})[kind] = true;
      } catch {}
    }
  };
  scan('email', 'drafts');
  scan('whatsapp', 'whatsapp');
  return map;
}

// [RUN_NOW_QUEUE_V1] Submit & Run. The click is ENQUEUED synchronously and we return
// an honest state; the turn itself is run by run-now-dispatch.sh, which takes the NEXT
// actuator slot. "queued" therefore means ACCEPTED, never "executed" — the previous
// version fire-and-forgot a detached script and always answered {ok:true}, so a run
// that never happened (lock busy -> rc=3) was indistinguishable from one that did.
// Registered BEFORE the /tasks proxy so neither route is forwarded to the Laravel API.
app.post('/tasks/:file/run-now', (req, res) => {
  const file = path.basename(String(req.params.file || ''));
  if (!/^task-[\w.-]+\.md$/.test(file)) return res.status(400).json({ ok: false, state: 'blocked', reason: 'bad_file' });
  const home = process.env.HOME || os.homedir();
  try {
    const out = require('child_process').execFileSync('/bin/bash',
      [path.join(home, 'run-now.sh'), '--enqueue', file],
      { timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const line = String(out).trim().split('\n').filter(Boolean).pop() || '{}';
    let j = {}; try { j = JSON.parse(line); } catch {}
    const blocked = j.state === 'blocked';
    return res.status(blocked ? 409 : 202).json(Object.assign({ ok: !blocked, file }, j));
  } catch (e) {
    console.error('[run-now]', e && e.message);
    return res.status(500).json({ ok: false, state: 'blocked', reason: 'enqueue_failed' });
  }
});

// [RUN_NOW_QUEUE_V1] Real outcome of a Submit & Run: the live queue entry while it is
// queued/claimed/running, else the retained terminal record (succeeded/failed/expired).
app.get('/tasks/:file/run-now/status', (req, res) => {
  const file = path.basename(String(req.params.file || ''));
  if (!/^task-[\w.-]+\.md$/.test(file)) return res.status(400).json({ found: false, reason: 'bad_file' });
  const home = process.env.HOME || os.homedir();
  try {
    const out = require('child_process').execFileSync(process.execPath,
      [path.join(home, 'run-now-queue.js'), 'status', file],
      { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return res.json(JSON.parse(String(out).trim() || '{"found":false}'));
  } catch (e) {
    return res.json({ found: false, reason: 'status_unavailable' });
  }
});

app.use('/tasks', async (req, res, next) => {
  const jwt = bridgeTaskJwt();
  if (!jwt) return next();                         // file-based fallback
  try {
    const sub = (req.url === '/' ? '' : req.url);   // Express strips the mount path
    const target = BRIDGE_TASK_API + sub;
    const method = req.method.toUpperCase();
    const opts = { method, headers: { Authorization: 'Bearer ' + jwt } };
    if (!['GET', 'HEAD', 'DELETE'].includes(method)) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(req.body || {});
    }
    const up = await fetch(target, opts);
    const text = await up.text();
    const ct = up.headers.get('content-type');
    // [PENDING_DRAFT_BADGE_V1] Annotate the task list with outbox draft flags.
    if (method === 'GET' && sub === '' && up.ok && ct && ct.includes('application/json')) {
      try {
        const data = JSON.parse(text);
        if (data && Array.isArray(data.tasks)) {
          const dmap = pendingDraftsByTask();
          for (const t of data.tasks) {
            const p = dmap[(String(t.file || '').match(/^(task-\d+)/) || [])[1]];
            t.pending_draft = p ? (p.email && p.whatsapp ? 'both' : (p.email ? 'email' : 'whatsapp')) : '';
          }
          res.status(up.status).set('Content-Type', ct);
          return res.send(JSON.stringify(data));
        }
      } catch {}
    }
    res.status(up.status);
    if (ct) res.set('Content-Type', ct);
    return res.send(text);
  } catch (e) {
    console.error('[bridge-task-proxy]', e && e.message);
    return res.status(502).json({ error: 'bridge task api unreachable' });
  }
});

// Read-only raw .md of one task (Notes + Plan + Loop Log). The panel task
// list is proxied to MariaDB which does NOT hold the Loop Log, so this route
// always reads the actual file to expose the autonomous loop's journal. [TASKFILE_VIEWER_V1]
app.get('/taskfile/:file', (req, res) => {
  const file = path.basename(String(req.params.file || ''));
  if (!/^task-[\w.-]+\.md$/.test(file)) return res.status(400).json({ error: 'bad file' });
  let content;
  try { content = fs.readFileSync(path.join(TASKS_DIR, file), 'utf8'); }
  catch { return res.status(404).json({ error: 'not found' }); }
  res.set('Content-Type', 'text/plain; charset=utf-8');
  return res.send(content);
});

app.get('/tasks', (req, res) => {
  let files = [];
  try { files = fs.readdirSync(TASKS_DIR).filter(f => f.endsWith('.md') && !f.endsWith('.bak')); }
  catch { return res.json({ tasks: [] }); }
  const tasks = files.map(f => parseTaskFile(path.join(TASKS_DIR, f))).filter(Boolean);
  const rank = { 'needs-clarification': 0, 'blocked': 1, 'planned': 2, 'new': 3, 'objective-clear': 4, 'approved': 5, 'in-progress': 6, 'done': 9 };
  const ord = t => { const n = parseInt(t.order, 10); return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n; };
  tasks.sort((a, b) => ord(a) - ord(b) || (rank[a.status] ?? 5) - (rank[b.status] ?? 5) ||
    String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
  res.json({ tasks });
});

app.post('/tasks', (req, res) => {
  const title = String((req.body && req.body.title) || '').replace(/[\r\n]+/g, ' ').trim();
  const description = String((req.body && req.body.description) || '').trim();
  if (isJunkTitle(title)) return res.status(400).json({ error: 'title is empty or looks like an error message' });
  try { fs.mkdirSync(TASKS_DIR, { recursive: true }); } catch {}
  let maxId = 0;
  try { for (const f of fs.readdirSync(TASKS_DIR)) { const t = f.match(/^task-(\d+)-/); if (t) maxId = Math.max(maxId, parseInt(t[1], 10)); } } catch {}
  const id = String(maxId + 1).padStart(3, '0');
  const slug = (title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)) || 'task';
  const file = `task-${id}-${slug}.md`;
  // Local calendar date (avoids the UTC off-by-one for UTC-3 / Buenos Aires).
  const _d = new Date();
  const today = new Date(_d.getTime() - _d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  // Honor optional fields so a task can be created already scheduled forward
  // (e.g. follow-up in 6 months). Previously these were dropped and scheduled
  // was always today, so scheduled-forward tasks wrongly showed as pending.
  const b = req.body || {};
  const clean = v => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
  const sRaw = clean(b.scheduled);
  const scheduled = /^\d{4}-\d{2}-\d{2}$/.test(sRaw) ? sRaw : today;
  const area = clean(b.area);
  const priority = /^[0123]$/.test(clean(b.priority)) ? clean(b.priority) : '';
  const duration = /^\d+$/.test(clean(b.duration)) ? clean(b.duration) : '';
  const project = clean(b.project);
  // [REQ_TASK_FIELDS_V1] fallback #910: the no-JWT .md path must require the
  // same four fields the task API enforces, so no task lacks them.
  const next_step = clean(b.next_step || b.next);
  const done_when = clean(b.done_when);
  const _rtfMiss = [['priority', priority], ['area', area], ['next_step', next_step], ['done_when', done_when]]
    .filter(([, v]) => !v).map(([k]) => k);
  if (_rtfMiss.length) return res.status(422).json({ error: 'Missing required task fields: ' + _rtfMiss.join(', '), missing: _rtfMiss });
  const content = `---\nid: ${id}\ntitle: ${title}\nstatus: new\nobjective_clarity: unknown\nupdated: ${today}\nscheduled: ${scheduled}\npriority: ${priority}\narea: ${area}\nnext_step: ${next_step}\ndone_when: ${done_when}\ntype:\nperson:\nduration: ${duration}\nproject: ${project}\norder:\ncompleted_at:\n---\n\n## Task (as entered)\n\n${description || '(no description provided)'}\n\n## Notes — Objective\n\n<!-- The loop fills this in. -->\n\n## Plan\n\n<!-- Step 2. -->\n\n## Loop Log\n`;
  try { fs.writeFileSync(path.join(TASKS_DIR, file), content); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, file, id, title, scheduled });
});

const VALID_STATUS = ['new', 'needs-clarification', 'objective-clear', 'planned', 'approved', 'in-progress', 'blocked', 'done'];
app.post('/tasks/:file/status', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ error: 'bad file name' });
  const status = String((req.body && req.body.status) || '').toLowerCase();
  if (!VALID_STATUS.includes(status)) return res.status(400).json({ error: 'invalid status' });
  const full = path.join(TASKS_DIR, file);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'task not found' });
  let content;
  try { content = fs.readFileSync(full, 'utf8'); } catch (e) { return res.status(500).json({ error: e.message }); }
  const today = new Date().toISOString().slice(0, 10);
  content = content.replace(/^status:.*$/m, 'status: ' + status);
  content = content.replace(/^updated:.*$/m, 'updated: ' + today);
  content = setFm(content, 'completed_at', status === 'done' ? new Date().toISOString() : '');
  content = content.replace(/\s*$/, '') + `\n- ${today}: status set to \`${status}\` (manual, via UI).\n`;
  try { fs.writeFileSync(full, content); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, file, status });
});

app.post('/tasks/:file/session', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ error: 'bad file name' });
  const sessionId = String((req.body && req.body.sessionId) || '').trim();
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(sessionId)) return res.status(400).json({ error: 'invalid sessionId' });
  const full = path.join(TASKS_DIR, file);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'task not found' });
  let content;
  try { content = fs.readFileSync(full, 'utf8'); } catch (e) { return res.status(500).json({ error: e.message }); }
  if (/^session:.*$/m.test(content)) content = content.replace(/^session:.*$/m, 'session: ' + sessionId);
  else if (/^title:.*$/m.test(content)) content = content.replace(/^(title:.*)$/m, `$1\nsession: ${sessionId}`);
  else content = content.replace(/^---\n/, `---\nsession: ${sessionId}\n`);
  try { fs.writeFileSync(full, content); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, file, session: sessionId });
});

const UPDATABLE_FIELDS = ['area', 'type', 'person', 'duration', 'priority', 'project', 'scheduled', 'order', 'queued', 'queued_autonomous', 'requires_desktop', 'gsd_loop'];
app.post('/tasks/:file/update', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ error: 'bad file name' });
  const fields = (req.body && req.body.fields) || {};
  const full = path.join(TASKS_DIR, file);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'task not found' });
  let content;
  try { content = fs.readFileSync(full, 'utf8'); } catch (e) { return res.status(500).json({ error: e.message }); }
  let changed = 0;
  for (const [k, v] of Object.entries(fields)) {
    if (!UPDATABLE_FIELDS.includes(k)) continue;
    content = setFm(content, k, String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim());
    changed++;
  }
  if (!changed) return res.status(400).json({ error: 'no updatable fields' });
  content = setFm(content, 'updated', new Date().toISOString().slice(0, 10));
  try { fs.writeFileSync(full, content); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, file });
});

app.post('/tasks/:file/reorder', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ error: 'bad file name' });
  const move = String((req.body && req.body.move) || '');
  if (!['top', 'up', 'down', 'bottom'].includes(move)) return res.status(400).json({ error: 'bad move' });
  let files;
  try { files = fs.readdirSync(TASKS_DIR).filter(f => f.endsWith('.md') && !f.endsWith('.bak')); }
  catch { return res.status(404).json({ error: 'no tasks' }); }
  const rank = { 'needs-clarification': 0, 'blocked': 1, 'planned': 2, 'new': 3, 'objective-clear': 4, 'approved': 5, 'in-progress': 6, 'done': 9 };
  const ord = t => { const n = parseInt(t.order, 10); return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n; };
  const tasks = files.map(f => parseTaskFile(path.join(TASKS_DIR, f))).filter(Boolean)
    .sort((a, b) => ord(a) - ord(b) || (rank[a.status] ?? 5) - (rank[b.status] ?? 5) ||
      String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
  const idx = tasks.findIndex(t => t.file === file);
  if (idx < 0) return res.status(404).json({ error: 'task not found' });
  const [moved] = tasks.splice(idx, 1);
  let ni = idx;
  if (move === 'top') ni = 0; else if (move === 'bottom') ni = tasks.length;
  else if (move === 'up') ni = Math.max(0, idx - 1); else if (move === 'down') ni = Math.min(tasks.length, idx + 1);
  tasks.splice(ni, 0, moved);
  const errs = [];
  tasks.forEach((t, i) => {
    const full = path.join(TASKS_DIR, t.file);
    try { fs.writeFileSync(full, setFm(fs.readFileSync(full, 'utf8'), 'order', String(i))); }
    catch { errs.push(t.file); }
  });
  if (errs.length) return res.status(500).json({ error: 'reorder write failed: ' + errs.join(',') });
  res.json({ ok: true, file, move });
});

app.delete('/tasks/:file', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ error: 'bad file name' });
  const full = path.join(TASKS_DIR, file);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'task not found' });
  try { fs.unlinkSync(full); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, file });
});

app.post('/tasks/:file/title', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^task-[a-z0-9-]+\.md$/.test(file)) return res.status(400).json({ error: 'bad file name' });
  const title = String((req.body && req.body.title) || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
  if (isJunkTitle(title)) return res.status(400).json({ error: 'invalid title' });
  const full = path.join(TASKS_DIR, file);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'task not found' });
  let content;
  try { content = fs.readFileSync(full, 'utf8'); } catch (e) { return res.status(500).json({ error: e.message }); }
  content = setFm(content, 'title', title);
  content = setFm(content, 'updated', new Date().toISOString().slice(0, 10));
  try { fs.writeFileSync(full, content); } catch (e) { return res.status(500).json({ error: e.message }); }
  res.json({ ok: true, file, title });
});

// ── Auto-compaction ────────────────────────────────────────────────────────────
// Compact once token occupancy crosses the threshold; absolute token budget wins
// over the % fallback. Set both to 0 to disable.
const AUTO_COMPACT_TOKENS = parseInt(process.env.AUTO_COMPACT_TOKENS || '160000', 10);
const AUTO_COMPACT_PCT = parseInt(process.env.AUTO_COMPACT_PCT || '80', 10);
const AUTO_COMPACT_COOLDOWN_MS = parseInt(process.env.AUTO_COMPACT_COOLDOWN_MS || '120000', 10);

// ── Chat history persistence (file-based, no compilation required) ──────────
let chatData = {};
try {
  if (fs.existsSync(CHAT_DB_PATH)) {
    chatData = JSON.parse(fs.readFileSync(CHAT_DB_PATH, 'utf8'));
  }
} catch (e) {
  // Likely a stale legacy SQLite chat.db baked into the image — discard it and
  // start fresh so the file is rewritten as JSON on the next save.
  console.warn(`Resetting unreadable chat history (${e.message})`);
  chatData = {};
  try { fs.unlinkSync(CHAT_DB_PATH); } catch (_) {}
}

function saveChatData() {
  try {
    fs.writeFileSync(CHAT_DB_PATH, JSON.stringify(chatData, null, 2));
  } catch (e) {
    console.warn(`Failed to save chat history: ${e.message}`);
  }
}

// Claude's own transcripts (~/.claude/projects/<cwd-dashes>/<id>.jsonl) are the
// persisted source of truth and survive container recreation. The bridge's chat.db
// (UI-history index) does NOT survive `docker compose --force-recreate` unless it
// lives under a bind-mounted dir, so we surface sessions straight from the
// transcripts — the menu stays correct even when chat.db is wiped.
function transcriptsDir() {
  return path.join(os.homedir(), '.claude', 'projects', CLAUDE_CWD.replace(/\//g, '-'));
}
function firstUserText(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(131072);             // first user msg sits near the top
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const line of buf.slice(0, n).toString('utf8').split('\n')) {
      if (line.indexOf('"role":"user"') === -1) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'user' && ev.message && ev.message.role === 'user') {
          const t = extractText(ev.message.content);
          if (t) return t.replace(/\s+/g, ' ').trim().slice(0, 80);
        }
      } catch {}
    }
  } catch {}
  return '';
}
function lastUserText(file) {
  try {
    const CHUNK = 524288;                          // final user turn lives in the last 512KB
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - CHUNK);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    let tail = buf.toString('utf8');
    if (start > 0) { const nl = tail.indexOf('\n'); if (nl !== -1) tail = tail.slice(nl + 1); }
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line.indexOf('"role":"user"') === -1) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'user' && ev.message && ev.message.role === 'user') {
        const t = stripPlumbing(extractText(ev.message.content));
        if (t) return t.replace(/\s+/g, ' ').trim().slice(0, 80);
      }
    }
  } catch {}
  return '';
}
// Register of per-transcript preview/lastMessage keyed by file mtime so the
// session dropdown never re-reads an unchanged .jsonl (transcripts are append-
// only + huge, so a blind rescan froze Node ~15s per open). Only changed files
// are re-parsed; deleted ones are evicted.
const _sessMetaCache = new Map();
function listTranscriptSessions() {
  const out = {};
  let files = [];
  try { files = fs.readdirSync(transcriptsDir()).filter(f => f.endsWith('.jsonl')); } catch { return out; }
  const seen = new Set();
  for (const f of files) {
    const id = f.slice(0, -6);
    seen.add(id);
    const full = path.join(transcriptsDir(), f);
    let mt = 0;
    try { mt = fs.statSync(full).mtimeMs; } catch {}
    let c = _sessMetaCache.get(id);
    if (!c || c.mtime !== mt) {
      c = { mtime: mt, preview: firstUserText(full), lastMessage: lastUserText(full) };
      _sessMetaCache.set(id, c);
    }
    // Defense-in-depth: unattended headless `claude -p` agents (e.g. the Adlux
    // lead-enrichment pipeline) must never surface as rooms. If a future job runs
    // such an agent with cwd = CLAUDE_CWD, its transcript lands in this folder;
    // skip any whose first user turn is a known headless-agent sentinel. The
    // agents are now configured to run from a dedicated cwd, so this is a backstop.
    if (c.preview && /^You are a headless research step/.test(c.preview)) continue;
    out[id] = { updatedAt: mt, preview: c.preview, lastMessage: c.lastMessage };
  }
  for (const id of _sessMetaCache.keys()) if (!seen.has(id)) _sessMetaCache.delete(id);
  return out;
}
// Claude transcripts store message content as either a plain string (simple text
// turns) or an array of typed blocks. Normalize both so callers never call array
// methods on a string (which 500s the /history endpoint and blanks the chat box).
function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(x => x.type === 'text').map(x => x.text).join('');
  return '';
}
// Claude writes context-management plumbing into the transcript as synthetic
// "user" turns: the /compact (and other slash) command wrappers, their stdout,
// and the local-command caveat banner. These are not real communications, so we
// strip the tagged blocks for display — but a single user turn can carry the
// plumbing AND a genuine instruction appended after it, so we strip the blocks
// rather than dropping the whole message, preserving any real trailing text.
// [XENGINE_TRANSPLANT_V1] Cross-engine context transplant helpers. A room's neutral
// history (chatData, backed by the transcript) holds EVERY turn regardless of engine;
// each engine natively resumes only the turns it produced. On an engine switch we seed
// the target's first turn with the conversation so far and start it fresh.
let XENGINE_TRANSPLANT = true;
try { fs.accessSync(path.join(os.homedir(), '.claude', 'xengine-transplant-off')); XENGINE_TRANSPLANT = false; } catch {}
function roomHistoryMessages(key, sessionId) {
  const d = chatData[key];
  let msgs = (d && Array.isArray(d.messages)) ? d.messages : [];
  const fromT = sessionId ? transcriptToMessages(sessionId) : [];
  if (fromT.length > msgs.length) msgs = fromT;
  return msgs;
}
function renderTransplant(msgs, budget = 24000) {
  const lines = [];
  for (const m of msgs) {
    const who = (m.type === 'user' || m.role === 'user') ? 'User' : 'Assistant';
    const t = String(m.text || '').trim();
    if (!t || t.includes('\u{1F5DC}')) continue;
    lines.push(who + ': ' + t);
  }
  let body = lines.join('\n\n');
  if (body.length > budget) body = '...(earlier context trimmed)...\n\n' + body.slice(-budget);
  return body;
}
function transplantPreamble(body) {
  return 'The text below is the PRIOR conversation in this room, handled by another '
    + 'assistant. Silently absorb it as your own memory and continue seamlessly - do '
    + 'not re-introduce yourself, summarise, or repeat earlier answers.\n\n'
    + '=== CONVERSATION SO FAR ===\n' + body + '\n=== END OF PRIOR CONVERSATION ===\n\n'
    + 'Now respond to the user next message:\n\n';
}
function maybeSeed(S, engine, text) {
  if (!XENGINE_TRANSPLANT) return { text, crossed: false };
  if (S && S.conf && S.conf.status === 'running') return { text, crossed: false };   // [CONFERENCE_V1] keep native threads; deltas carry the partner's turns
  if (!S.lastEngine || S.lastEngine === engine) return { text, crossed: false };
  const msgs = roomHistoryMessages(S.key, S.sessionId);
  if (!msgs.length) return { text, crossed: false };
  console.log('[Bridge] x-engine transplant ' + S.lastEngine + ' -> ' + engine + ': seeded ' + msgs.length + ' msgs');
  return { text: transplantPreamble(renderTransplant(msgs)) + text, crossed: true };
}
function stripPlumbing(t) {
  return String(t || '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .trim();
}

// The full, unaltered conversation rebuilt from the transcript .jsonl — every
// genuine user/assistant turn, with compaction artifacts removed. Compaction is
// thus invisible to the chatbot: the giant "This session is being continued…"
// continuation summary (isCompactSummary) and auto-compact status lines are
// hidden, but no real turn is ever lost. The .jsonl is append-only, so this is
// the complete record even after the live client trims its own in-memory view.
// [CONF_HEAL_V1] Shared, unit-tested helpers. Loaded defensively: if either module is
// missing or broken the bridge boots exactly as before, with healing disabled.
let CONF_HEAL = null, CONF_TX = null;
try {
  CONF_HEAL = require('./conf-heal.js');
  CONF_TX = require('./tx-read.js');
} catch (e) { console.log('[Bridge] [CONF_HEAL_V1] disabled — ' + (e && e.message)); }

// [ROOMVIEW_STALL_V1] Transcript-reconcile module: insert-only projection+merge that
// restores a room pane's dropped mid-turn tail from the append-only transcript.
let ROOM_RECOVER = null;
try { ROOM_RECOVER = require('./room-recover.js'); }
catch (e) { console.log('[Bridge] [ROOMVIEW_STALL_V1] room-recover disabled — ' + (e && e.message)); }

// [ROOMVIEW_STALL_V1] Insert-only merge of a stored UI copy with the authoritative
// transcript projection. historyKey (which chatData entry to persist) and transcriptId
// (which .jsonl to project) are DISTINCT so the two are never conflated. Persists the
// grown copy so later reads stay consistent. Returns baseMsgs unchanged on any failure.
// Projection is incrementally cached (ino + byte-offset) so a big .jsonl is not re-parsed.
async function roomRecoverMerge(historyKey, transcriptId, baseMsgs) {
  if (!ROOM_RECOVER || !transcriptId) return baseMsgs;
  try {
    const proj = await ROOM_RECOVER.getProjection(path.join(transcriptsDir(), transcriptId + '.jsonl'));
    const merged = ROOM_RECOVER.mergeInsertOnly(baseMsgs, proj.rows);
    let _changed = merged.length !== baseMsgs.length;   // insertions grew the row count…
    if (!_changed) { for (let _k = 0; _k < merged.length; _k++) { if (merged[_k] !== baseMsgs[_k]) { _changed = true; break; } } }   // …or an equal-length in-place enrichment (a tool result filled by _pickCommon swaps the row ref)
    if (_changed) {
      const rec = chatData[historyKey];
      if (rec && Array.isArray(rec.messages)) { rec.messages = merged; rec.updated_at = Date.now(); saveChatData(); }
    }
    return merged;
  } catch (e) { console.log('[Bridge] [ROOMVIEW_STALL_V1] merge failed for ' + transcriptId + ': ' + (e && e.message)); return baseMsgs; }
}

function transcriptToMessages(id) {
  const file = path.join(transcriptsDir(), `${id}.jsonl`);
  const msgs = [];
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return msgs; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.isCompactSummary === true) continue; // drop the continuation summary
    if (ev.type === 'user' && ev.message && ev.message.role === 'user') {
      const t = stripPlumbing(extractText(ev.message.content));
      if (t) { const _ets = Date.parse(ev.timestamp); msgs.push(Number.isFinite(_ets) ? { type: 'user', text: t, ts: _ets } : { type: 'user', text: t }); }   /* BUBBLE_TS_PERSIST_V1 */
    } else if (ev.type === 'assistant' && ev.message && ev.message.content) {
      const t = extractText(ev.message.content);
      if (t.trim() && !t.includes('🗜')) { const _ets = Date.parse(ev.timestamp); msgs.push(Number.isFinite(_ets) ? { type: 'assistant', text: t, ts: _ets } : { type: 'assistant', text: t }); }   /* BUBBLE_TS_PERSIST_V1 */
    }
  }
  return msgs;
}

// Ordered assistant text bubbles as the UI would have created them: one per
// assistant event, split on tool_use, consecutive text blocks concatenated.
function assistantBubblesFromTranscript(id) {
  const file = path.join(transcriptsDir(), `${id}.jsonl`);
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      let cur = null;
      for (const b of ev.message.content) {
        if (b.type === 'text') cur = (cur || '') + b.text;
        else if (b.type === 'tool_use') { if (cur && cur.trim()) out.push(cur); cur = null; }
      }
      if (cur && cur.trim()) out.push(cur);
    }
  }
  return out;
}

// Legacy client bug saved assistant text that preceded a tool_use as an empty
// bubble (only the turn's final bubble was persisted), so reloads showed blank
// thin lines. Backfill those blanks from the transcript at read time — only fill
// empties, and only when the existing non-empty bubbles still line up by ordinal,
// so we never reorder or corrupt a conversation.
function healEmptyAssistantText(id, messages) {
  const stored = messages.filter(m => m && m.type === 'assistant');
  if (!stored.some(m => !String(m.text || '').trim())) return messages;
  const bubbles = assistantBubblesFromTranscript(id);
  if (!bubbles.length) return messages;
  for (let i = 0; i < stored.length; i++) {
    const cur = String(stored[i].text || '').trim();
    const r = String(bubbles[i] || '').trim();
    if (cur && r && cur !== r) return messages; // misaligned — leave untouched
  }
  let ord = 0;
  for (const m of messages) {
    if (m && m.type === 'assistant') {
      if (!String(m.text || '').trim() && bubbles[ord] != null) m.text = bubbles[ord];
      ord++;
    }
  }
  return messages;
}

// Same idea as healEmptyAssistantText but for USER bubbles: a client save bug
// (and pre-alias session forks) persisted blank user turns. Backfill them from the
// transcript at read time, ordinal-aligned, bailing if any non-empty entry
// disagrees so a conversation is never reordered or corrupted.
function healEmptyUserText(id, messages) {
  const stored = messages.filter(m => m && m.type === 'user');
  if (!stored.some(m => !String(m.text || '').trim())) return messages;
  const tu = transcriptToMessages(id).filter(m => m.type === 'user');
  if (!tu.length) return messages;
  for (let i = 0; i < stored.length; i++) {
    const cur = String(stored[i].text || '').trim();
    const r = String((tu[i] || {}).text || '').trim();
    if (cur && r && cur !== r) return messages; // misaligned — leave untouched
  }
  let ord = 0;
  for (const m of messages) {
    if (m && m.type === 'user') {
      if (!String(m.text || '').trim() && tu[ord] != null) m.text = tu[ord].text;
      ord++;
    }
  }
  return messages;
}

// [CONF_HEAL_V1] H1. The defect: a conference room was served from the conference LOG
// and that projection was then persisted as the room's whole history, so every client
// row outside the log was dropped and the transcript backstop below became unreachable.
// The log is a record of one episode; the .jsonl is the record of the room. This puts
// back what the room showed but the store never kept.
//
// Insert-only, anchored to surviving rows, never reordering or deleting. Gated on the
// transcript mtime so a big .jsonl is not re-parsed on every read (the same lesson as
// the session-list freeze). Any failure is logged and the read proceeds unhealed.
const _confHealMtime = new Map();
function confHealReconcile(key) {
  if (!CONF_HEAL || !CONF_TX) return;
  try {
    const rec = chatData[key];
    if (!rec || !Array.isArray(rec.messages) || !rec.messages.length) return;
    if (!rec.conf) return;                       // conference rooms only
    const file = path.join(transcriptsDir(), key + '.jsonl');
    let st; try { st = fs.statSync(file); } catch (e) { return; }
    if (!CONF_HEAL.shouldReconcile(_confHealMtime, key, st.mtimeMs)) return;
    CONF_HEAL.noteReconciled(_confHealMtime, key, st.mtimeMs);
    // The cut is taken BEFORE writing: restore only what was said after the last save
    // that succeeded. Self-maintaining — any future flattening heals its own tail.
    const sinceMs = Number(rec.updated_at) || null;
    const tx = CONF_TX.readTranscript(transcriptsDir(), key);
    if (!tx || tx.missing || !tx.rows.length) return;
    const built = CONF_HEAL.buildRecoveryRows(tx.rows, rec.messages, key, { sinceMs });
    if (!built.rows.length) return;
    ensureRowIds(key);                           // surviving rows keep stable ids/owners
    const stat = CONF_HEAL.applyRecovery(rec, built.rows);
    if (!stat.inserted) return;
    rec.updated_at = Date.now();
    saveChatData();
    console.log('[Bridge] [CONF_HEAL_V1] ' + key + ': restored ' + stat.inserted + ' row(s)' +
      (built.scope && built.scope.dropped ? ' (' + built.scope.dropped + ' older left out by scope)' : '') +
      (stat.unresolvedAnchors ? ' — ' + stat.unresolvedAnchors + ' appended, anchor gone' : '') +
      (built.warnings.length ? ' — ' + built.warnings.length + ' warning(s)' : ''));
  } catch (e) { console.log('[Bridge] [CONF_HEAL_V1] reconcile failed for ' + key + ': ' + (e && e.message)); }
}

// [HISTCACHE_V1] The reconciled room history, factored out of the GET handler so the
// background warmer builds the EXACT same value the request path caches (identical code
// => cache coherence; warming also primes room-recover's own byte-offset projection cache).
async function buildRoomHistory(id) {
  const data = chatData[id];
  if (data && Array.isArray(data.messages) && data.messages.length) {
    let healed = healEmptyAssistantText(id, data.messages);
    healed = healEmptyUserText(id, healed);
    if (ROOM_RECOVER) {
      try { return await roomRecoverMerge(id, id, healed); } catch (e) { /* fall through to legacy behaviour */ }
    }
    const fromTranscript = transcriptToMessages(id);
    return fromTranscript.length > healed.length ? fromTranscript : healed;
  }
  return transcriptToMessages(id);
}

// [HISTCACHE_V1] Last-N messages via a cheap backward read of the transcript tail — used
// only when the in-memory row store is empty (e.g. after a container recreate). Mirrors
// transcriptToMessages' projection exactly, but touches only the final ~1MB of the file.
function transcriptTailMessages(id, n) {
  const file = path.join(transcriptsDir(), id + '.jsonl');
  const msgs = [];
  try {
    const CHUNK = 1048576;
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - CHUNK);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    let tail = buf.toString('utf8');
    if (start > 0) { const nl = tail.indexOf('\n'); if (nl !== -1) tail = tail.slice(nl + 1); }
    for (const line of tail.split('\n')) {
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.isCompactSummary === true) continue;
      if (ev.type === 'user' && ev.message && ev.message.role === 'user') {
        const t = stripPlumbing(extractText(ev.message.content));
        if (t) { const _ts = Date.parse(ev.timestamp); msgs.push(Number.isFinite(_ts) ? { type: 'user', text: t, ts: _ts } : { type: 'user', text: t }); }
      } else if (ev.type === 'assistant' && ev.message && ev.message.content) {
        const t = extractText(ev.message.content);
        if (t.trim() && !t.includes('\u{1F5DC}')) { const _ts = Date.parse(ev.timestamp); msgs.push(Number.isFinite(_ts) ? { type: 'assistant', text: t, ts: _ts } : { type: 'assistant', text: t }); }
      }
    }
  } catch (e) { return []; }
  return n > 0 ? msgs.slice(-n) : msgs;
}

// [HISTCACHE_V1] Reconciled-history cache + key. Keyed on the transcript's mtime+size and
// the stored row-count/updated_at, so any append (file grows) or client save (updated_at
// bumps) invalidates it; otherwise an unchanged room serves straight from memory, shared
// across every browser/tab on this pane.
const _histCache = new Map();   // id -> { key, messages }
function _histCacheKey(id) {
  let mt = 0, sz = 0;
  try { const st = fs.statSync(path.join(transcriptsDir(), id + '.jsonl')); mt = st.mtimeMs; sz = st.size; } catch (e) {}
  const cd = chatData[id];
  const u = cd ? (cd.updated_at || 0) : 0;
  const n = (cd && Array.isArray(cd.messages)) ? cd.messages.length : 0;
  if (!mt && !u && !n) return null;
  return mt + ':' + sz + ':' + u + ':' + n;
}
function _histCacheSet(id, key, messages) {
  if (!key) return;
  _histCache.set(id, { key, messages });
  if (_histCache.size > 500) { const k = _histCache.keys().next().value; _histCache.delete(k); }
}

// [HISTCACHE_V1] Background warmer: keep the reconciled-history cache hot for the rooms
// most likely to be opened next — the N most-recently-active transcripts (exactly the set
// a user hops between, pending-task rooms included) — so switching paints without a cold
// full-parse. Runs off the hot path and yields between rooms so it never blocks a turn.
let _warming = false;
async function _warmHistoryCache() {
  if (_warming) return; _warming = true;
  try {
    const dir = transcriptsDir();
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')); } catch (e) { return; }
    const scored = [];
    for (const f of files) {
      let mt = 0; try { mt = fs.statSync(path.join(dir, f)).mtimeMs; } catch (e) {}
      scored.push({ id: f.slice(0, -6), mt });
    }
    scored.sort((a, b) => b.mt - a.mt);
    for (const { id } of scored.slice(0, 30)) {
      try {
        const key = _histCacheKey(id);
        const hit = _histCache.get(id);
        if (key && (!hit || hit.key !== key)) {
          const msgs = await buildRoomHistory(id);
          _histCacheSet(id, _histCacheKey(id), msgs);
        }
      } catch (e) { /* skip this room */ }
      await new Promise(r => setTimeout(r, 40));   // spread CPU so a live turn never stalls
    }
  } catch (e) { /* never let the warmer crash the bridge */ }
  finally { _warming = false; }
}
try { setTimeout(function () { _warmHistoryCache(); }, 15000); setInterval(function () { _warmHistoryCache(); }, 180000); } catch (e) {}

app.get('/history/:sessionId', async (req, res) => {
  const id = req.params.sessionId;
  const _hbList = roomHiddenMids(id);   // [HIDE_BUBBLE_V1] attach per-room hidden set to every messages response
  const _hbJson = res.json.bind(res);
  res.json = (o) => _hbJson((o && typeof o === 'object' && 'messages' in o) ? Object.assign({ hiddenMids: _hbList }, o) : o);
  // [CONFERENCE_HISTORY_V1] A conference room is served from its authoritative,
  // ordered conference log — NOT from the divergent raw-stream chatData/transcript
  // (which caused the "jumbled / out of order" rendering). Sits inside the existing
  // handler, so it inherits the same access gating as every other /history read;
  // it only changes WHICH representation an already-authorized read returns. Skips
  // inert 'superseded' tombstones left by an atomic room rekey.
  try {
    // [CONF_CONTAINED_V1] Serve a conference room from its OWN store (chatData) so the
    // room is self-contained. Backfill from the operational side-file on first read.
    confHealReconcile(id);   // [CONF_HEAL_V1] put back the tail this room lost
    const _cd = chatData[id];
    if (_cd && _cd.conf && Array.isArray(_cd.messages) && _cd.messages.length) {
      return res.json({ messages: _cd.messages });
    }
    const _conf = confLoad(id);
    if (_conf && _conf.status !== 'superseded' && Array.isArray(_conf.log) && _conf.log.length) {
      const _msgs = confLogToMessages(_conf);
      try { chatData[id] = { messages: _msgs, updated_at: Date.now(), conf: true }; saveChatData(); } catch (_) {}
      // [CONF_HEAL_V1] The log projection is a FLOOR, not the room's history. Heal it
      // immediately so the first read after a cold backfill is already complete.
      confHealReconcile(id);
      const _healed = chatData[id];
      return res.json({ messages: (_healed && Array.isArray(_healed.messages) && _healed.messages.length) ? _healed.messages : _msgs });
    }
  } catch (e) { /* fall through to the normal record on any error */ }
  // [HISTCACHE_V1] Fast tail path: paint the recent slice instantly without the full
  // reconcile. Served from the in-memory row store when present (near-zero cost), else
  // from a cheap backward read of the transcript tail. Approximate by design — the client
  // immediately follows with a full (reconciled) fetch that fills older turns + tool cards.
  const _tailN = parseInt(req.query.tail, 10);
  if (Number.isFinite(_tailN) && _tailN > 0 && !(chatData[id] && chatData[id].conf)) {
    try {
      const _cd = chatData[id];
      if (_cd && Array.isArray(_cd.messages) && _cd.messages.length) {
        const _tot = _cd.messages.length;
        return res.json({ messages: _cd.messages.slice(-_tailN), tail: true, partial: _tot > _tailN });
      }
      const _tm = transcriptTailMessages(id, _tailN);
      if (_tm.length) return res.json({ messages: _tm, tail: true, partial: _tm.length >= _tailN });
    } catch (e) { /* fall through to the full reconciled path */ }
  }

  // [HISTCACHE_V1] Full reconciled path, cached by transcript mtime+size and the stored
  // row-count/updated_at so an unchanged room is never re-parsed (transcripts are
  // append-only and up to ~56MB — a cold reparse froze the pane for ~1s per open).
  const _preKey = _histCacheKey(id);
  if (_preKey) { const _hit = _histCache.get(id); if (_hit && _hit.key === _preKey) return res.json({ messages: _hit.messages }); }
  const _msgs = await buildRoomHistory(id);
  _histCacheSet(id, _histCacheKey(id), _msgs);
  res.json({ messages: _msgs });
});

app.post('/history/:sessionId', (req, res) => {
  try {
    const msgs = req.body?.messages;
    if (!Array.isArray(msgs)) return res.status(400).json({ error: 'messages array required' });
    // Guard against destructive truncation: after a compaction the live client
    // rebuilds its view from only the post-compaction window and POSTs that back.
    // A blind replace here is what wiped 525 stored turns down to 4. Never let a
    // shorter payload overwrite a longer stored history — only grow or match. The
    // transcript backstops GET regardless, but this keeps the index intact too.
    // [CONF_ROWID_V1] A conference room merges under the CLIENT writer instead of the
    // old append-only prefix check: the merge is strictly safer (it cannot delete or
    // reorder, and cannot write the conf: namespace at all), so no 409 is needed.
    if (rowStoreIsConf(req.params.sessionId)) {
      // [CONF_HEAL_V1] H2. upsertRows drops any row without a mid, and this handler
      // answered ok:true regardless — a pre-update tab's messages vanished silently.
      // Give mid-less rows a deterministic content-addressed id (repeat saves of the
      // same array converge, two identical messages stay distinct) and report honestly.
      let _rows = msgs;
      if (CONF_HEAL) {
        const _c = CONF_HEAL.classifySave(req.body || {});
        if (_c.mode === 'reject') return res.status(409).json({ ok: false, error: _c.error });
        if (_c.mode === 'legacy-snapshot') _rows = CONF_HEAL.assignLegacyMids(msgs);
      }
      const _before = (chatData[req.params.sessionId] && chatData[req.params.sessionId].messages || []).length;
      upsertRows(req.params.sessionId, _rows, 'client');
      const _after = (chatData[req.params.sessionId] && chatData[req.params.sessionId].messages || []).length;
      const _dropped = _rows.filter(m => m && typeof m === 'object' && !m.mid).length;
      if (_dropped) console.log('[Bridge] [CONF_HEAL_V1] ' + req.params.sessionId + ': ' + _dropped + ' unidentified row(s) not persisted');
      return res.json({ ok: true, merged: true, added: _after - _before, dropped: _dropped });
    }
    const existing = chatData[req.params.sessionId];
    const prevLen = (existing && Array.isArray(existing.messages)) ? existing.messages.length : 0;
    if (prevLen > msgs.length) {
      return res.json({ ok: true, kept: prevLen, ignored: msgs.length, note: 'shrink-ignored' });
    }
    // [CONF_CONTAINED_V1] A self-contained conference room is server-authoritative and
    // APPEND-ONLY from the client: the stored canonical messages must be an exact prefix
    // of the payload, else reject (409) so a stale/reformatted client cannot flatten or
    // overwrite the conference record (the shrink guard above already blocks truncation).
    if (existing && existing.conf && Array.isArray(existing.messages) && existing.messages.length) {
      const _canon = existing.messages;
      let _isPrefix = msgs.length >= _canon.length;
      if (_isPrefix) for (let _i = 0; _i < _canon.length; _i++) {
        const _a = _canon[_i] || {}, _b = msgs[_i] || {};
        if ((_a.type || '') !== (_b.type || '') || String(_a.text || '') !== String(_b.text || '')) { _isPrefix = false; break; }
      }
      if (!_isPrefix) return res.status(409).json({ ok: false, error: 'conf-canonical-conflict', note: 'conference record is append-only' });
    }
    chatData[req.params.sessionId] = { messages: msgs, updated_at: Date.now(), conf: (existing && existing.conf) ? true : undefined, hiddenMids: (existing && Array.isArray(existing.hiddenMids)) ? existing.hiddenMids : [] };   // [CONF_CONTAINED_V1] preserve self-contained marker
    saveChatData();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/history/:sessionId', (req, res) => {
  try {
    delete chatData[req.params.sessionId];
    clearRoom(req.params.sessionId);   // [CODEX_DURABLE_V2]
    saveChatData();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Session display names (user-editable labels) ────────────────────
const SESSION_NAMES_PATH = path.join(os.homedir(), '.claude', 'bridge-session-names.json');
let sessionNames = {};
try { if (fs.existsSync(SESSION_NAMES_PATH)) sessionNames = JSON.parse(fs.readFileSync(SESSION_NAMES_PATH, 'utf8')); } catch { sessionNames = {}; }
function saveSessionNames() {
  try { fs.writeFileSync(SESSION_NAMES_PATH, JSON.stringify(sessionNames, null, 2)); }
  catch (e) { console.warn(`Failed to save session names: ${e.message}`); }
}
// ── AUTONAME_ROOM_V2: auto-title a fresh room from its first instruction ──
// Gated per-home: only fires when ~/.claude/bridge-autoname-on exists. Skips
// rooms that already have a name and autonomy task rooms (they carry task labels).
function autoNameEnabled() {
  try { return fs.existsSync(path.join(os.homedir(), '.claude', 'bridge-autoname-on')); }
  catch { return false; }
}
// Like firstUserText but returns more of the instruction (up to ~400 chars, cut
// on a word boundary) so the summariser sees a whole request, not a mid-word stub.
function firstUserInstruction(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(131072);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const line of buf.slice(0, n).toString('utf8').split('\n')) {
      if (line.indexOf('"role":"user"') === -1) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'user' && ev.message && ev.message.role === 'user') {
          let t = extractText(ev.message.content);
          if (t) {
            t = t.replace(/\s+/g, ' ').trim();
            if (t.length > 400) { const cut = t.slice(0, 400); t = cut.slice(0, cut.lastIndexOf(' ') + 1).trim() || cut; }
            return t;
          }
        }
      } catch {}
    }
  } catch {}
  return '';
}
// True only for something that reads like a short label, not a sentence/refusal.
function looksLikeTitle(str) {
  if (!str) return false;
  const words = str.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 6) return false;
  if (/[.?!:;]/.test(str)) return false;                       // sentence punctuation => prose
  if (/\b(instruction|provide|incomplete|sorry|cannot|unable|please|summar|the user|it seems|appears)\b/i.test(str)) return false;
  return true;
}
// Free fallback: strip filler words and Title-Case the first few content words.
function heuristicTitle(instr) {
  const stop = new Set(('a an the of to in on at for and or but can could would you please i we it this that make made get show when they are is be as with my our your his her their new page cards card slightly').split(' '));
  let words = instr.toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  let picked = words.filter(w => !stop.has(w));
  if (picked.length < 2) picked = words;                        // instruction was all filler
  picked = picked.slice(0, 4);
  return picked.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ').slice(0, 60);
}
// AUTONAME_ISOLATE_V1: keep the namer's own CLI transcript out of the room list.
const AUTONAME_SCRATCH = path.join(os.homedir(), '.claude', 'autoname-scratch');
try { fs.mkdirSync(AUTONAME_SCRATCH, { recursive: true }); } catch {}
function purgeAutonameScratch() {
  try {
    const base = path.join(os.homedir(), '.claude', 'projects');
    for (const d of fs.readdirSync(base)) {
      if (d.indexOf('autoname-scratch') === -1) continue;
      const dp = path.join(base, d);
      try { for (const f of fs.readdirSync(dp)) { try { fs.unlinkSync(path.join(dp, f)); } catch {} } } catch {}
    }
  } catch {}
}
// >>> TASK_TITLE_HAIKU_V1_BEGIN
// Haiku-generated 5-7 word task titles for the conference task-association popup
// and the room->task "Create task & link" form. Mirrors autoNameRoom's spawn
// pattern (claude -p --model haiku, isolated scratch cwd) but is request/response.

// [TASK_TITLE_HAIKU_V2] Deterministic 5-7 word label, used when the model call
// fails. Falling back to the raw sentence would be defect #1 all over again.
const _TT_STOP = new Set(('a an the of to in on at for and or but if so then than that this those these it its is are was were be been being am do does did done can could would should will shall may might must i we you he she they them us our your my his her their me him not no yes just really very quite some any all with as from by about into over under out up down want wants wanted need needs needed like likes liked make makes made get gets got go goes went let lets please kind sort way ways thing things able new one two three something somehow whether add adds added adding investigate investigating look looking also maybe perhaps actually basically anything everything someone somebody trying try consider figure id ive im ill dont cant wont didnt doesnt isnt arent wasnt werent youre theyre weve hes shes thats whats heres').split(' '));
function heuristicTaskTitle(text) {
  const raw = String(text || '').replace(/https?:\/\/\S+/g, ' ').replace(/['\u2019]/g, '').replace(/[^A-Za-z0-9\s-]/g, ' ').split(/\s+/).filter(w => w.length > 1);
  if (!raw.length) return '';
  // [TT_READABLE_FALLBACK_V1] Drop ONLY leading filler so the label starts on a
  // content word, but keep interior words IN ORDER so the result reads as natural
  // English ("Modify The Conference Room Status Panel"), not a scrambled bag of
  // keywords ("Also Conference Rooms Show Status Panel One") -- the gibberish defect.
  let words = raw.slice();
  while (words.length > 1 && _TT_STOP.has(words[0].toLowerCase())) words.shift();
  const picked = words.slice(0, 6);
  return picked.map(w => { w = w.toLowerCase(); return w.charAt(0).toUpperCase() + w.slice(1); }).join(' ').slice(0, 80);
}
// [TT_CANON_V1] One canonical title pipeline shared by BOTH request modes (the
// conf-modal single-field path and the room-linkage describe two-field path).
// Haiku's real output varies — labeled/unlabeled, Markdown-wrapped, preamble-
// prefixed, 3-9 words — so we EXTRACT a candidate (label-first, anywhere in the
// output), CLEAN wrappers, TRUNCATE to eight words, then VALIDATE a 2-8 word
// label. This replaces the old "whole stdout is the title" + rigid 5-7 filter
// that silently dropped good titles into the heuristic fallback (the defect).
function _ttExtractTitle(raw) {
  const lines = String(raw || '').replace(/\r/g, '').split('\n');
  // 1. Label-first: a `TITLE:` label ANYWHERE wins over line position. Tolerates
  //    case, heading/list/blockquote prefixes and **/__ wrappers on the label.
  const labelRe = /^[ \t]*[#>*\-]*[ \t]*(?:\*\*|__)?[ \t]*title[ \t]*(?:\*\*|__)?[ \t]*:[ \t]*(.+?)[ \t]*$/i;
  for (const ln of lines) { const m = ln.match(labelRe); if (m && m[1].trim()) return m[1]; }
  // 2. Inline preamble: "Here is the title: X" / "Here's a suggested title: X".
  const preRe = /^[ \t]*here(?:'s| is| are)?(?:[ \t]+a|[ \t]+the)?[ \t]+(?:suggested |proposed )?title[^:]*:[ \t]*(.+)$/i;
  for (const ln of lines) { const m = ln.match(preRe); if (m && m[1].trim()) return m[1]; }
  // 3. Unlabeled fallback: first non-empty line that is not a SUMMARY/metadata/
  //    preamble line. A bare preamble ("Here is a title for your task") is skipped
  //    here and, if it were the only content, rejected by the validator downstream.
  const skipRe = /^[ \t]*(?:\*\*|__|#+|>|-|\*)?[ \t]*(summary|description|notes?|here|sure|okay|ok|of course|certainly)\b/i;
  for (const ln of lines) { if (!ln.trim()) continue; if (skipRe.test(ln)) continue; return ln; }
  return '';
}
// Strip wrappers/markers and cap at eight words. NEVER pads. Leaves benign inner
// punctuation (colon, hyphen, ampersand) intact; removes one trailing period.
function _ttCleanTitle(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^[#>\-*\s]+/, '');                 // leading heading/list/blockquote markers
  t = t.replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, '');     // surrounding quotes / ** / __ / backticks
  t = t.replace(/[ \t]*\.+$/, '').trim();            // one trailing sentence period
  const words = t.split(' ').filter(Boolean);
  return (words.length > 8 ? words.slice(0, 8).join(' ') : t).trim();
}
// [TT_CANON_V1] A 2-8 word label, not a sentence or refusal. Benign inner
// punctuation (: - & , / ') is allowed; only sentence punctuation (a terminal
// or mid-string . ? !) and refusal/meta prose are rejected.
function looksLikeTaskTitle(str) {
  if (!str) return false;
  const words = String(str).split(' ').filter(Boolean);
  if (words.length < 2 || words.length > 8) return false;
  if (/[?!]/.test(str)) return false;                // question/exclamation => prose
  if (/\.(\s|$)/.test(str)) return false;            // terminal / sentence period => prose (keeps "v2.0")
  if (/\b(instruction|incomplete|sorry|cannot|unable|please|the user|it seems|appears|here (is|are)|title for)\b/i.test(str)) return false;
  return true;
}
function _firstUserLineText(line) {
  if (!line || line.indexOf('"role":"user"') === -1) return '';
  try {
    const ev = JSON.parse(line);
    if (ev.type === 'user' && ev.message && ev.message.role === 'user') {
      const t = extractText(ev.message.content);
      if (t) return t.replace(/\s+/g, ' ').trim();
    }
  } catch {}
  return '';
}
// Unlike firstUserInstruction (400-char cap) this returns the WHOLE first user
// message — the popup's Description is the full instruction, untruncated.
// Reads in chunks and returns at the first complete user record, so it never
// walks a large transcript.
function firstUserFullText(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const { StringDecoder } = require('string_decoder');
    const dec = new StringDecoder('utf8');
    const buf = Buffer.alloc(131072);
    let carry = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      carry += dec.write(buf.slice(0, n));       // decoder holds split multi-byte chars
      let nl;
      while ((nl = carry.indexOf('\n')) !== -1) {
        const line = carry.slice(0, nl);
        carry = carry.slice(nl + 1);
        const t = _firstUserLineText(line);
        if (t) return t;
      }
    }
    carry += dec.end();
    if (carry) { const t = _firstUserLineText(carry); if (t) return t; }
  } catch {}
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
  return '';
}
// The model only needs the head of the request to summarise it.
function _taskTitlePromptSource(full) {
  let t = String(full || '').replace(/\s+/g, ' ').trim();
  if (t.length > 400) { const cut = t.slice(0, 400); t = cut.slice(0, cut.lastIndexOf(' ') + 1).trim() || cut; }
  return t;
}
// A room id may be a client room key (draft) or a Claude session id.
function _resolveRoomSession(roomId) {
  if (!roomId || typeof roomId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(roomId)) return '';
  try { const S = clientSessions.get(roomId); if (S && S.sessionId) return S.sessionId; } catch {}
  try { if (sessionFileExists(roomId)) return roomId; } catch {}
  return '';
}
// [ROOMTASK_HAIKU_V3] Room -> task generation is anchored on the MOST RECENT user
// comment, with the two prior user comments as background. USER TURNS ONLY:
// assistant/tool output can never reach the prompt, the response, or any fallback.
const TT_RECENT_TURNS  = 3;     // the latest comment + the two before it
const TT_TURN_CHARS    = 700;   // per-turn cap inside the prompt
const TT_SOURCE_CHARS  = 2000;  // whole rendered prompt block cap
const TT_SUMMARY_CHARS = 400;   // description cap
// Turns that are machine-injected rather than typed by the user. A transcript
// records these as ordinary "user" records, so without this a conference or
// autonomy room summarises its own scaffolding instead of the person's request.
const TT_INJECTED = [
  /^You are collaborating with (Codex|Claude) in a shared, STAGED/i,
  /^You are running ONE turn/i,
  /CONFERENCE_VERDICT/,
  /^<<<CONFERENCE/i,
];
function _ttIsInjected(t) { return TT_INJECTED.some(function (re) { return re.test(t); }); }
function _ttClip(s, n) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length > n) { const cut = t.slice(0, n); t = cut.slice(0, cut.lastIndexOf(' ') + 1).trim() || cut; }
  return t;
}
// The last n genuine USER turns, oldest first. Everything else is dropped here, so
// exclusion of assistant text is structural rather than a thing callers must remember.
function _recentUserTurns(msgs, n) {
  const list = Array.isArray(msgs) ? msgs : [];
  const want = n || TT_RECENT_TURNS;
  const out = [];
  for (let i = list.length - 1; i >= 0 && out.length < want; i--) {
    const m = list[i];
    if (!m) continue;
    const isUser = (m.type === 'user') || (m.type == null && m.role === 'user');
    if (!isUser) continue;
    const t = _ttClip(m.text != null ? m.text : extractText(m.content), TT_TURN_CHARS);
    if (!t) continue;
    if (_ttIsInjected(t)) continue;   // scaffolding, not something the user said
    out.push(t);
  }
  return out.reverse();
}
// Recency is stated in the prompt, not left for the model to infer from order.
function _renderRecentTurns(turns) {
  if (!turns || !turns.length) return '';
  const latest = turns[turns.length - 1];
  const earlier = turns.slice(0, -1);
  let s = 'MOST RECENT REQUEST:\n' + latest;
  if (earlier.length) s += '\n\nEARLIER CONTEXT (older, background only):\n' + earlier.join('\n---\n');
  return s.length > TT_SOURCE_CHARS ? s.slice(0, TT_SOURCE_CHARS) : s;
}
// Engine-neutral room text. roomHistoryMessages merges the client-saved history
// (chatData, written for EVERY engine) with the Claude transcript, so a Codex room
// — which has no .jsonl at all — resolves exactly like a Claude one.
function _roomSourceText(roomId) {
  const empty = { hasContent: false, recent: [], source: '', latestInstruction: '' };
  const rid = String(roomId || '');
  if (!rid || !/^[A-Za-z0-9._-]{1,128}$/.test(rid)) return empty;
  let sid = '';
  try { const S = clientSessions.get(rid); if (S && S.sessionId) sid = S.sessionId; } catch {}
  if (!sid) { try { if (sessionFileExists(rid)) sid = rid; } catch {} }
  // chatData is what the UI actually rendered as the user's own bubbles, so it is
  // preferred over the transcript: roomHistoryMessages() takes whichever source is
  // LONGER, and a transcript padded with injected prompts would win and drown the
  // real request. Transcript is still the fallback when the client saved nothing.
  let msgs = [];
  try { const c = chatData[rid] || (sid ? chatData[sid] : null); if (c && Array.isArray(c.messages)) msgs = c.messages; } catch { msgs = []; }
  if (!_recentUserTurns(msgs, 1).length) {
    try { msgs = roomHistoryMessages(rid, sid) || []; } catch { msgs = []; }
  }
  const recent = _recentUserTurns(msgs, TT_RECENT_TURNS);
  if (!recent.length) return empty;
  return {
    hasContent: true,
    recent: recent,
    source: _renderRecentTurns(recent),
    latestInstruction: _ttClip(recent[recent.length - 1], TT_SUMMARY_CHARS),
  };
}
// A summary must read like prose about the work, not a refusal or a stub.
function _looksLikeSummary(str) {
  const t = String(str || '').trim();
  if (t.length < 15) return false;
  if (/^(sorry|i\s+cannot|i\s+can't|i'm\s+unable|unable\s+to|as\s+an\s+ai)\b/i.test(t)) return false;
  return true;
}
// [TASK_TITLE_AUTHRETRY_V1] A spawned `claude -p` can 401 while the account token is
// mid-rotation; its output then carries the auth error instead of a label, which the
// heuristic would turn into keyword-salad. Detect it so the caller can retry once and,
// if it still fails, skip (blank) rather than emit a garbage title.
function _ttIsAuthFailure(s) {
  const t = String(s || '');
  return /OAuth access token (?:has )?expired|Failed to authenticate|authentication_error|invalid[_ ]?api[_ ]?key|\b40[13]\b[^\n]*OAuth|Please run\s+\/login/i.test(t);
}
// Parse the two-field describe reply. TITLE is one line; SUMMARY runs to the end of
// the output (multiline tolerated) and is then normalised to a single line, so a
// model that wraps its 1-3 sentences is not treated as a failure.
function _parseTitleSummary(out) {
  const raw = String(out || '').replace(/\r/g, '');
  let title = _ttCleanTitle(_ttExtractTitle(raw));   // [TT_CANON_V1] shared canonical pipeline
  // [TT_CANON_V1] Capture the summary BODY with a tolerant label regex so Markdown
  // wrappers (**SUMMARY:** / __SUMMARY:__), headings and case variants never leak
  // into the description prose.
  const sm = raw.match(/^[ \t]*[#>*\-]*[ \t]*(?:\*\*|__)?[ \t]*summary[ \t]*(?:\*\*|__)?[ \t]*:[ \t]*([\s\S]*)$/im);
  let summary = sm ? sm[1] : '';
  summary = summary.replace(/\s+/g, ' ').trim().replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, '');
  if (summary.length > TT_SUMMARY_CHARS) {
    const cut = summary.slice(0, TT_SUMMARY_CHARS);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    summary = (stop > 80 ? cut.slice(0, stop + 1) : (cut.slice(0, cut.lastIndexOf(' ') + 1) || cut)).trim();
  }
  if (!looksLikeTaskTitle(title)) title = '';
  if (!_looksLikeSummary(summary)) summary = '';
  return { title: title, summary: summary };
}
const TASK_TITLE_MAX_INFLIGHT = 3;   // [TASK_TITLE_HAIKU_V3] was 2; fewer inflight-cap fallbacks
let _taskTitleInFlight = 0;
// deps is injectable so the test harness can drive the lifecycle without a real child.
function handleTaskTitle(req, res, deps) {
  deps = deps || {};
  const _spawn = deps.spawn || spawn;
  const body = (req && req.body) || {};
  const describe = body.describe === true;   // [ROOMTASK_HAIKU_V3] title + summary from one call
  const typed = String(body.text == null ? '' : body.text).replace(/\s+/g, ' ').trim();
  // source            -> the public text the caller may show (user text, never assistant)
  // promptSource      -> what the model sees (may carry the recency scaffolding)
  // latestInstruction -> the single most recent user comment; the only description fallback
  let source = '', promptSource = '', latestInstruction = '';
  if (typed) {
    // [LAST3_TITLE_V1] The typed objective is the MOST RECENT request; fold in up to the two
    // prior USER turns already in the room as background so the title reflects the last three
    // input bubbles, not just the freshly typed one. Reuses the same user-only selection +
    // rendering as the room -> task path. Title only: source/latestInstruction stay the typed
    // objective, so the create form's description seed and the POST /tasks payload are unchanged.
    source = typed; latestInstruction = typed;
    const _clippedTyped = _ttClip(typed, TT_TURN_CHARS);
    const _priorRs = _roomSourceText(String(body.roomId || ''));
    let _prior = (_priorRs && Array.isArray(_priorRs.recent)) ? _priorRs.recent.slice() : [];
    if (_prior.length && _prior[_prior.length - 1] === _clippedTyped) _prior.pop();   // avoid double-count if already in history
    _prior = _prior.slice(-(TT_RECENT_TURNS - 1));
    promptSource = _renderRecentTurns(_prior.concat([_clippedTyped]));
  } else {
    const rs = _roomSourceText(String(body.roomId || ''));   // [ROOMTASK_HAIKU_V3] latest + 2 prior USER turns
    if (rs.hasContent) {
      source = rs.latestInstruction; latestInstruction = rs.latestInstruction; promptSource = rs.source;
    } else {
      const sid = _resolveRoomSession(String(body.roomId || ''));   // legacy transcript path
      if (sid) { try { source = firstUserFullText(path.join(transcriptsDir(), sid + '.jsonl')); } catch { source = ''; } }
      latestInstruction = source; promptSource = _taskTitlePromptSource(source);
    }
  }
  const fallbackTitle = heuristicTaskTitle(latestInstruction) || _ttClip(latestInstruction, 120);   // [TASK_TITLE_HAIKU_V2]
  const fallbackDescription = _ttClip(latestInstruction, TT_SUMMARY_CHARS);                         // [ROOMTASK_HAIKU_V3]
  const fallback = fallbackTitle;   // legacy field name; always a title, never a sentence
  if (!source) { res.json({ ok: true, title: '', description: '', source: '', fallback: '', fallbackTitle: '', fallbackDescription: '', hasContent: false }); return; }
  if (_taskTitleInFlight >= TASK_TITLE_MAX_INFLIGHT) { console.log('[task-title] fallback used: reason=inflight-cap'); res.json({ ok: true, title: '', description: '', source: source, fallback: fallback, fallbackTitle: fallbackTitle, fallbackDescription: fallbackDescription, hasContent: true }); return; }

  let state = 'pending';      // 'pending' | 'responded' | 'cancelled'
  let cleaned = false, child = null, killer = null, out = '', err = '', attempt = 0;
  _taskTitleInFlight++;
  function cleanup() {
    if (cleaned) return; cleaned = true;
    if (killer) { clearTimeout(killer); killer = null; }
    if (child) { try { child.kill('SIGKILL'); } catch {} }
    try { purgeAutonameScratch(); } catch {}
    _taskTitleInFlight = Math.max(0, _taskTitleInFlight - 1);
  }
  function settle(title, description) {   // [ROOMTASK_HAIKU_V3] both fields, each with its own fallback
    if (state !== 'pending') return;
    if (res.destroyed || res.writableEnded) { state = 'cancelled'; return; }
    state = 'responded';
    res.json({
      ok: true,
      title: title || '',
      description: description || '',
      source: source,
      fallback: fallback,
      fallbackTitle: fallbackTitle,
      fallbackDescription: fallbackDescription,
      hasContent: true,
    });
  }
  function cancel() { if (state === 'pending') state = 'cancelled'; cleanup(); }
  res.on('close', function () { if (!res.writableEnded) cancel(); });

  const prompt = describe
    ? ('You are writing a task card from a chat room. Anchor everything on the MOST RECENT REQUEST; '
      + 'the earlier context is background only.\n'
      + 'Reply with EXACTLY these two fields and nothing else:\n'
      + 'TITLE: <2 or 3 word Title Case label, no punctuation>\n'
      + 'SUMMARY: <1 to 3 sentences on ONE line saying what needs doing>\n\n'
      + promptSource)
    : ('Summarise the objective of this request as a 2 or 3 word Title Case label. '
      + 'Output ONLY the label — no punctuation, quotes, or explanation. '
      + 'If the request is cut off, infer the objective from what is present.\n\nRequest: '
      + promptSource);
  // [TASK_TITLE_AUTHRETRY_V1] Response that carries NO heuristic fallback — used when the
  // spawn auth-failed, so neither this server nor the client emits keyword-salad.
  function settleAuthSkip() {
    if (state !== 'pending') return;
    if (res.destroyed || res.writableEnded) { state = 'cancelled'; return; }
    state = 'responded';
    res.json({ ok: true, title: '', description: '', source: source,
      fallback: '', fallbackTitle: '', fallbackDescription: '', hasContent: true, authFailed: true });
  }
  // [TASK_TITLE_AUTHRETRY_V2] Token "flap" windows (the shared account tripping
  // reuse-detection on the other server) are short-lived, so a few spaced retries
  // ride out the window and still produce a real title. Bounded by a deadline that
  // stays under the client's 28s abort; only goes blank if the whole window is dead.
  const started = Date.now();
  const TT_MAX_ATTEMPTS = 4;        // attempts at ~0, +4s, +8s, +12s
  const TT_RETRY_DELAY_MS = 4000;
  const TT_DEADLINE_MS = 25000;     // [V3] leave headroom under the client's 28s abort
  function retryAfterAuthFailure() {
    if (killer) { clearTimeout(killer); killer = null; }
    if (child) { try { child.kill('SIGKILL'); } catch {} child = null; }
    const elapsed = Date.now() - started;
    if (attempt >= TT_MAX_ATTEMPTS || elapsed + TT_RETRY_DELAY_MS + 3000 > TT_DEADLINE_MS) {
      console.log('[task-title] skipped: reason=auth-failure, retries exhausted after ' + attempt + ' attempt(s)/' + elapsed + 'ms (no garbage fallback)');
      settleAuthSkip(); cleanup(); return;
    }
    console.log('[task-title] auth-failure on attempt ' + attempt + ' — retry ' + (attempt + 1) + ' in ' + TT_RETRY_DELAY_MS + 'ms');
    setTimeout(function () { if (state === 'pending' && !cleaned) spawnAttempt(); }, TT_RETRY_DELAY_MS);
  }
  function onClose() {
    if (killer) { clearTimeout(killer); killer = null; }
    if (_ttIsAuthFailure(out) || _ttIsAuthFailure(err)) {
      return retryAfterAuthFailure();
    }
    if (describe) {                                   // [ROOMTASK_HAIKU_V3]
      const parsed = _parseTitleSummary(out);         // each field falls back on its own
      if (!parsed.title) console.log('[task-title] fallback used: reason=validation-reject (describe) cand=' + JSON.stringify(_ttCleanTitle(_ttExtractTitle(out)).slice(0, 80)));
      settle(parsed.title, parsed.summary); cleanup(); return;
    }
    let name = _ttCleanTitle(_ttExtractTitle(out));   // [TT_CANON_V1] shared canonical pipeline
    if (!looksLikeTaskTitle(name)) { console.log('[task-title] fallback used: reason=validation-reject cand=' + JSON.stringify(name.slice(0, 80))); name = ''; }
    settle(name, ''); cleanup();
  }
  function spawnAttempt() {
    attempt++;
    out = ''; err = '';
    try {
      const _ttAccts = _helperClaudeAccounts();
      const _ttAcct = _ttAccts.length ? _ttAccts[(attempt - 1) % _ttAccts.length] : '';   // [HELPER_ACCT_FALLBACK_V1] attempt 1 = active, retries rotate
      if (attempt > 1) console.log('[task-title] retry attempt ' + attempt + ' on account ' + (_ttAcct || '(active)'));
      child = _spawn('claude', ['-p', prompt, '--model', 'claude-haiku-4-5-20251001'],
        { cwd: AUTONAME_SCRATCH, env: helperClaudeEnv('task-title', _ttAcct), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { console.log('[task-title] skipped: reason=spawn-error (no garbage fallback)', e && e.message); settleAuthSkip(); cleanup(); return; }
    try { child.stdout.on('data', c => { out += c.toString(); }); } catch {}
    try { child.stderr.on('data', c => { err += c.toString(); }); } catch {}
    const _perAttempt = Math.max(4000, Math.min(22000, TT_DEADLINE_MS - (Date.now() - started)));   // [TASK_TITLE_AUTHRETRY_V3] generous first-attempt budget (~22s) for slow-but-valid calls; later attempts auto-shrink to fit the 25s deadline
    killer = setTimeout(function () { console.log('[task-title] skipped: reason=timeout (no garbage fallback)'); settleAuthSkip(); cleanup(); }, _perAttempt);
    child.on('error', function (e) { console.log('[task-title] skipped: reason=spawn-error (no garbage fallback)', e && e.message); settleAuthSkip(); cleanup(); });
    child.on('close', onClose);
  }
  spawnAttempt();
}
app.post('/task-title', (req, res) => handleTaskTitle(req, res));
// <<< TASK_TITLE_HAIKU_V1_END

// >>> TASK_CLASSIFY_OPUS_V1 — Opus-suggested Area + Project for the create-task modals.
// Separate from /task-title (which is Haiku) because the user asked for Opus here, and
// because this runs in PARALLEL with the title call: the modal opens on the Haiku title,
// then these two fields auto-fill when Opus returns. Area is constrained to the caller's
// known list (controlled vocabulary); Project may be an existing value or a short new one.
let _taskClassifyInFlight = 0;
const TASK_CLASSIFY_MAX_INFLIGHT = 2;
function _tcClean(s) {
  return String(s == null ? '' : s)
    .replace(/[\r\n]+/g, ' ')
    .replace(/^[\s"'`*_>-]+/, '')
    .replace(/[\s"'`*_]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function _tcParse(out) {
  const text = String(out || '');
  const am = text.match(/AREA\s*:\s*(.*)/i);
  const pm = text.match(/PROJECT\s*:\s*(.*)/i);
  let area = am ? _tcClean(am[1]) : '';
  let project = pm ? _tcClean(pm[1]) : '';
  if (/^(blank|none|n\/a|null|-|—|\(none\))$/i.test(area)) area = '';
  if (/^(blank|none|n\/a|null|-|—|\(none\))$/i.test(project)) project = '';
  return { area: area.slice(0, 60), project: project.slice(0, 60) };
}
// Canonicalise against the known list (case-insensitive exact match). When allowNew is
// false and nothing matches, return '' — never invent an area outside the vocabulary.
function _tcCanon(val, list, allowNew) {
  const want = _tcClean(val);
  if (!want) return '';
  const arr = Array.isArray(list) ? list.map(x => String(x || '')).filter(Boolean) : [];
  const hit = arr.find(x => x.toLowerCase() === want.toLowerCase());
  if (hit) return hit;
  return allowNew ? want : '';
}
function handleTaskClassify(req, res, deps) {
  deps = deps || {};
  const _spawn = deps.spawn || spawn;
  const body = (req && req.body) || {};
  const areas = Array.isArray(body.areas) ? body.areas.map(x => String(x || '')).filter(Boolean).slice(0, 40) : [];
  const projects = Array.isArray(body.projects) ? body.projects.map(x => String(x || '')).filter(Boolean).slice(0, 60) : [];
  // Build the room context exactly as /task-title does, so Opus sees the same material.
  const typed = String(body.text == null ? '' : body.text).replace(/\s+/g, ' ').trim();
  let promptSource = '';
  if (typed) {
    promptSource = _renderRecentTurns([_ttClip(typed, TT_TURN_CHARS)]);
  } else {
    const rs = _roomSourceText(String(body.roomId || ''));
    if (rs.hasContent) { promptSource = rs.source; }
    else {
      const sid = _resolveRoomSession(String(body.roomId || ''));
      let src = '';
      if (sid) { try { src = firstUserFullText(path.join(transcriptsDir(), sid + '.jsonl')); } catch { src = ''; } }
      promptSource = _taskTitlePromptSource(src);
    }
  }
  if (!promptSource) { res.json({ ok: true, area: '', project: '' }); return; }
  if (_taskClassifyInFlight >= TASK_CLASSIFY_MAX_INFLIGHT) { console.log('[task-classify] skipped: inflight-cap'); res.json({ ok: true, area: '', project: '' }); return; }

  const areaInstr = areas.length
    ? ('AREA — choose the single best fit, copied VERBATIM from this list: ' + areas.join(' | ') + '. If none fit, leave it blank.')
    : 'AREA — a short category label (1 to 3 words), or blank.';
  const projInstr = projects.length
    ? ('PROJECT — if one of these clearly fits, copy it VERBATIM: ' + projects.join(' | ') + '. Otherwise propose a short new project name (2 to 4 words), or leave blank if none applies.')
    : 'PROJECT — a short project name (2 to 4 words), or blank if none applies.';
  const prompt = 'You are filing a task created from a chat room into an Area and a Project. '
    + 'Anchor on the MOST RECENT REQUEST; earlier context is background.\n'
    + areaInstr + '\n' + projInstr + '\n\n'
    + 'Reply with EXACTLY these two lines and NOTHING else:\n'
    + 'AREA: <value or blank>\nPROJECT: <value or blank>\n\n'
    + 'Conversation:\n' + promptSource;

  let state = 'pending', cleaned = false, child = null, killer = null, out = '', err = '';
  _taskClassifyInFlight++;
  function cleanup() {
    if (cleaned) return; cleaned = true;
    if (killer) { clearTimeout(killer); killer = null; }
    if (child) { try { child.kill('SIGKILL'); } catch {} }
    try { purgeAutonameScratch(); } catch {}
    _taskClassifyInFlight = Math.max(0, _taskClassifyInFlight - 1);
  }
  function settle(area, project) {
    if (state !== 'pending') return;
    if (res.destroyed || res.writableEnded) { state = 'cancelled'; return; }
    state = 'responded';
    res.json({ ok: true, area: area || '', project: project || '' });
  }
  res.on('close', function () { if (!res.writableEnded && state === 'pending') { state = 'cancelled'; cleanup(); } });

  try {
    child = _spawn('claude', ['-p', prompt, '--model', 'claude-opus-4-8'],
      { cwd: AUTONAME_SCRATCH, env: helperClaudeEnv('task-classify'), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { console.log('[task-classify] spawn-error', e && e.message); settle('', ''); cleanup(); return; }
  try { child.stdout.on('data', c => { out += c.toString(); }); } catch {}
  try { child.stderr.on('data', c => { err += c.toString(); }); } catch {}
  killer = setTimeout(function () { console.log('[task-classify] fallback: timeout'); cleanup(); settle('', ''); }, 40000);
  child.on('error', function (e) { console.log('[task-classify] spawn-error', e && e.message); settle('', ''); cleanup(); });
  child.on('close', function () {
    if (killer) { clearTimeout(killer); killer = null; }
    if (_ttIsAuthFailure(out) || _ttIsAuthFailure(err)) { console.log('[task-classify] auth-failure — blank'); settle('', ''); cleanup(); return; }
    const parsed = _tcParse(out);
    const area = _tcCanon(parsed.area, areas, false);
    const project = _tcCanon(parsed.project, projects, true);
    console.log('[task-classify] area=' + JSON.stringify(area) + ' project=' + JSON.stringify(project));
    settle(area, project); cleanup();
  });
}
app.post('/task-classify', (req, res) => handleTaskClassify(req, res));
// <<< TASK_CLASSIFY_OPUS_V1_END

function autoNameRoom(S) {
  try {
    if (!autoNameEnabled()) return;
    const id = S.sessionId;
    if (!id) { console.log('[autoname] skip: no sessionId on room'); return; }
    if (sessionNames[id]) return;                       // named already (manual or prior auto)
    if (S._naming) return;                              // a generation is already in flight
    if ((S._nameTurns || 0) >= 2) return;               // only the 1st or 2nd instruction
    try { if (readAutonomyRooms().get(id)) return; } catch {}   // leave task rooms alone
    const file = path.join(transcriptsDir(), id + '.jsonl');
    // [AUTONAME_CONF_BRIEF_V1] A conference's transcript begins with generic
    // role/stage scaffolding (confBuildPrompt), so first-user-message naming
    // yields boilerplate titles ("Diagnosis Conference Round One"). The brief is
    // the real problem statement — name a conference room from it directly.
    let first;
    if (S.conf && S.conf.brief && String(S.conf.brief).trim().length >= 4) {
      first = String(S.conf.brief).replace(/\s+/g, ' ').trim();
      if (first.length > 400) { const cut = first.slice(0, 400); first = cut.slice(0, cut.lastIndexOf(' ') + 1).trim() || cut; }
    } else {
      first = firstUserInstruction(file);
    }
    if (!first || first.length < 4) { console.log('[autoname] skip', id.slice(0, 8), 'no first message yet'); return; }
    S._nameTurns = (S._nameTurns || 0) + 1;
    S._naming = true;
    console.log('[autoname] naming room', id.slice(0, 8), 'turn', S._nameTurns);
    const prompt = 'Give a 2 or 3 word Title Case label for this task. '
      + 'Output ONLY the label — no punctuation, quotes, or explanation. '
      + 'If the request is cut off, infer the topic from what is present.\n\nTask: ' + first;
    const env = helperClaudeEnv('autoname');
    let out = '', errout = '';
    let proc;
    try {
      proc = spawn('claude', ['-p', prompt, '--model', 'claude-haiku-4-5-20251001'],
        { cwd: AUTONAME_SCRATCH, env, stdio: ['ignore', 'pipe', 'pipe'] });   /* AUTONAME_ISOLATE_V1 */
    } catch (e) { S._naming = false; console.log('[autoname] spawn failed:', e.message); return; }
    proc.stdout.on('data', c => { out += c.toString(); });
    proc.stderr.on('data', c => { errout += c.toString(); });
    const killer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 25000);
    proc.on('error', (e) => { clearTimeout(killer); S._naming = false; console.log('[autoname] proc error', id.slice(0, 8), e.message); });
    proc.on('close', (code) => {
      clearTimeout(killer);
      S._naming = false;
      purgeAutonameScratch();   /* AUTONAME_ISOLATE_V1 */
      if (sessionNames[id]) return;                     // user named it meanwhile — respect it
      let name = (out || '').replace(/\s+/g, ' ').trim().replace(/^["'\s]+|["'\s]+$/g, '');
      if (!looksLikeTitle(name)) {
        console.log('[autoname]', id.slice(0, 8), 'model output rejected:', JSON.stringify(name.slice(0, 60)), 'code', code, errout ? ('| err ' + errout.slice(0, 80)) : '');
        name = heuristicTitle(first);
      }
      name = name.split(' ').slice(0, 5).join(' ').trim().slice(0, 60);
      if (!name) { console.log('[autoname]', id.slice(0, 8), 'produced empty name — giving up'); return; }
      sessionNames[id] = name;
      saveSessionNames();
      try { S.send({ type: 'session_named', id, name }); } catch {}
      console.log('[autoname] named room', id.slice(0, 8), '->', name);
    });
  } catch (e) { try { console.warn('[autoname] failed:', e.message); } catch {} }
}

app.post('/sessions/:id/name', (req, res) => {
  try {
    // [ROOMNAME_NBSP_SERVER_V1] preserve leading/trailing padding as non-breaking
    // spaces (Chrome keeps U+00A0 in a tab title; plain trim() would strip them).
    // [ROOMNAME_BRAILLE_SERVER_V1] pad with U+2800 (Chrome trims U+00A0 in tabs)
    let name = (req.body && typeof req.body.name === 'string') ? req.body.name : '';
    name = name.replace(/[\r\n\t]+/g, ' ')
               .replace(/^[ \u00A0\u2800]+/, m => '\u2800'.repeat(m.length))
               .replace(/[ \u00A0\u2800]+$/, m => '\u2800'.repeat(m.length))
               .slice(0, 80);
    const _hasContent = /[^\s\u2800]/.test(name);
    if (_hasContent) sessionNames[req.params.id] = name; else { delete sessionNames[req.params.id]; name = ''; }
    saveSessionNames();
    res.json({ ok: true, name });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Archived rooms (user-collapsed into a sub-menu) ──────────────────
const SESSION_ARCHIVED_PATH = path.join(os.homedir(), '.claude', 'bridge-session-archived.json');
let archivedSessions = {};
try { if (fs.existsSync(SESSION_ARCHIVED_PATH)) archivedSessions = JSON.parse(fs.readFileSync(SESSION_ARCHIVED_PATH, 'utf8')); } catch { archivedSessions = {}; }
function saveArchivedSessions() {
  try { fs.writeFileSync(SESSION_ARCHIVED_PATH, JSON.stringify(archivedSessions, null, 2)); }
  catch (e) { console.warn(`Failed to save archived sessions: ${e.message}`); }
}
app.post('/sessions/:id/archive', (req, res) => {
  try {
    const id = String(req.params.id || '');
    const on = !(req.body && req.body.archived === false);
    if (on) archivedSessions[id] = true; else delete archivedSessions[id];
    saveArchivedSessions();
    res.json({ ok: true, archived: on });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Permanently delete a session: its transcript (removes it from the dropdown),
// cached history, and saved name. Refuses while a turn is actively running so we
// never yank a session out from under live work; a live-but-idle room is closed.
app.delete('/sessions/:id', (req, res) => {
  try {
    const id = String(req.params.id || '').replace(/[^A-Za-z0-9._-]/g, '');
    if (!id) return res.status(400).json({ error: 'Bad session id' });
    const room = clientSessions.get(id);
    if (room && room.processing) {
      return res.status(409).json({ error: 'Session is running — stop it before deleting.' });
    }
    if (room) { try { room.killCurrentProc('session deleted'); } catch {} clientSessions.delete(id); clearRoom(id); }   // [CODEX_DURABLE_V2]
    try { if (global.__ORCH) { const _mid = global.__ORCH.masterIdForRoom(id); if (_mid) global.__ORCH.parkAll(_mid, 'master room deleted'); } } catch (e) { console.log('[Bridge] [ORCH_V1] park on delete failed:', e.message); }
    try {
      const f = path.join(transcriptsDir(), `${id}.jsonl`);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch (e) { console.warn('[Bridge] transcript unlink failed:', e.message); }
    if (chatData[id]) { delete chatData[id]; saveChatData(); }
    if (sessionNames[id]) { delete sessionNames[id]; saveSessionNames(); }
    if (archivedSessions[id]) { delete archivedSessions[id]; saveArchivedSessions(); }
    console.log('[Bridge] Session deleted:', id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Claude Code re-authentication (per-user, self-service) ───────────────────
// Runs `claude setup-token` under a PTY (util-linux `script`; node-pty isn't
// installed), captures the OAuth authorize URL it prints, brokers the manual
// code paste-back, and saves the resulting 1-year token to
// ~/.claude/bridge-oauth-token (consumed via CLAUDE_CODE_OAUTH_TOKEN at spawn).
// Each bridge runs as its own OS user with its own HOME, so this only ever
// touches the current user's credentials.
const OAUTH_TOKEN_PATH = path.join(os.homedir(), '.claude', 'bridge-oauth-token');
let authProc = null, authBuf = '', authUrl = '', authDone = false, authResult = null, authToken = '', authId = '';
function stripAnsiSeq(s) {
  return String(s)
    .replace(/\x1B\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B[()][0-9A-Za-z]/g, '')
    .replace(/\x1B[=>]/g, '');
}
function parseAuthUrl(buf) {
  const lines = stripAnsiSeq(buf).replace(/\r/g, '\n').split('\n').map(l => l.trim());
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/https:\/\/claude\.(?:ai|com)\/(?:cai\/)?oauth\/authorize\S*/);
    if (!m) continue;
    let url = m[0];
    for (let j = i + 1; j < lines.length; j++) {
      const nxt = lines[j];
      if (nxt && !/\s/.test(nxt) && /^[A-Za-z0-9%=&_.:\/-]+$/.test(nxt)) url += nxt; else break;
    }
    return url;
  }
  return '';
}
function scanAuthToken(buf) {
  const lines = stripAnsiSeq(buf).replace(/\r/g, '\n').split('\n');
  let best = '';
  for (const ln of lines) {
    const m = ln.match(/sk-ant-oat[0-9]*-[A-Za-z0-9_-]{20,}/);
    if (m && m[0].length > best.length) best = m[0];
  }
  return best;
}
// Kill leftover `claude auth login` / `setup-token` PTY brokers for THIS user that
// leaked across a bridge restart or a superseded sign-in. Sign-in is single-flight
// per HOME, so clearing the field on a fresh start is always safe — and it stops a
// stale broker (holding a different PKCE verifier) from later mismatching the code.
function reapStrayBrokers() {
  try { execFileSync('pkill', ['-u', String(process.getuid()), '-f', 'claude (auth login|setup-token)'], { timeout: 5000 }); } catch (e) {}
}
function killAuth() {
  if (authProc) {
    try { process.kill(-authProc.pid, 'SIGKILL'); }   // kill the whole PTY group (script + claude)
    catch { try { authProc.kill('SIGKILL'); } catch {} }
  }
  authProc = null;
}
app.post('/auth/start', (req, res) => {
  try {
    killAuth();
    authBuf = ''; authUrl = ''; authDone = false; authResult = null; authToken = '';
    const env = { ...process.env };
    delete env.DISPLAY;                 // force the manual "copy this URL" mode
    delete env.CLAUDE_CODE_OAUTH_TOKEN; // don't let an existing token short-circuit login
    authProc = spawn('script', ['-qfc', 'stty cols 400 rows 60; claude setup-token', '/dev/null'],
      { env, cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const onData = d => {
      authBuf += d.toString('utf8');
      if (!authUrl) authUrl = parseAuthUrl(authBuf);
      if (!authToken) authToken = scanAuthToken(authBuf);
    };
    authProc.stdout.on('data', onData);
    authProc.stderr.on('data', onData);
    authProc.on('exit', () => {
      authDone = true;
      if (!authToken) authToken = scanAuthToken(authBuf);
      if (authToken) {
        try { fs.writeFileSync(OAUTH_TOKEN_PATH, authToken, { mode: 0o600 }); fs.chmodSync(OAUTH_TOKEN_PATH, 0o600); } catch (e) {}
      }
      authResult = authToken
        ? { ok: true, message: 'Authenticated — credentials saved.' }
        : { ok: false, message: 'Sign-in did not complete (no token received).' };
      authProc = null;
    });
    let settled = false; const t0 = Date.now();
    const iv = setInterval(() => {
      if (settled) return;
      if (authUrl) { settled = true; clearInterval(iv); res.json({ ok: true, url: authUrl }); }
      else if (authDone || Date.now() - t0 > 20000) {
        settled = true; clearInterval(iv); killAuth();
        res.status(504).json({ ok: false, error: 'Timed out waiting for the sign-in URL.' });
      }
    }, 300);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/auth/code', (req, res) => {
  try {
    const code = (req.body && typeof req.body.code === 'string') ? req.body.code.trim() : '';
    if (!code) return res.status(400).json({ ok: false, error: 'No code provided.' });
    if (!authProc) return res.status(409).json({ ok: false, error: 'No sign-in in progress — start again.' });
    const reqId = String((req.body && req.body.authId) || '');
    if (authId && reqId && reqId !== authId)
      return res.status(409).json({ ok: false, error: 'This sign-in was superseded by a newer one — close and start again.' });
    try {
      /* paste-mode */ // Only use bracketed paste if the CLI enabled it (?2004h);
      // `claude auth login` does NOT, and the literal markers would corrupt the code.
      const bracketed = String(authBuf || '').includes('\x1b[?2004h');
      authProc.stdin.write(bracketed ? ('\x1b[200~' + code + '\x1b[201~') : code);
      setTimeout(() => { try { authProc && authProc.stdin.write('\r'); } catch {} }, 400);
    }
    catch (e) { return res.status(500).json({ ok: false, error: 'Could not submit code: ' + e.message }); }
    let settled = false; const t0 = Date.now();
    const iv = setInterval(() => {
      if (settled) return;
      if (authDone) {
        settled = true; clearInterval(iv);
        res.json(authResult || { ok: !!authToken, message: authToken ? 'Authenticated.' : 'Done.' });
      } else if (Date.now() - t0 > 30000) {
        settled = true; clearInterval(iv);
        res.status(504).json({ ok: false, error: 'Timed out completing sign-in.' });
      }
    }, 300);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/auth/cancel', (req, res) => { killAuth(); res.json({ ok: true }); });

// ── Add / sign in to a Claude account (front-end brokered) ───────────────────
// Runs `claude auth login` under a PTY exactly like /auth/start, but this writes
// ~/.claude/.credentials.json + ~/.claude.json (the files the account switcher
// uses) — NOT a bridge-oauth-token, so it never re-pins the pane. On success it
// auto-saves the new account into ~/.claude/accounts/ so it shows up in the
// switcher. Reuses the shared authProc state, so /auth/code and /auth/cancel
// drive it too. `name` (optional) is the short alias to store it under.
const HOME_DIR   = os.homedir();
const CRED_PATH  = path.join(HOME_DIR, '.claude', '.credentials.json');
const CJSON_PATH = path.join(HOME_DIR, '.claude.json');
function currentEmail() {
  try { return (JSON.parse(fs.readFileSync(CJSON_PATH, 'utf8')).oauthAccount || {}).emailAddress || ''; } catch (e) { return ''; }
}
function credMtime() { try { return fs.statSync(CRED_PATH).mtimeMs; } catch (e) { return 0; } }
function slugFromEmail(email) {
  return String(email || '').split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase().slice(0, 24) || 'account';
}
// Full-email → filename-safe name tag (used when the user leaves the name blank):
// keep the whole address, turning @ and . into hyphens. e.g. a@b.com → a-b-com.
function nameFromEmail(email) {
  return String(email || '').toLowerCase().replace(/[@.]+/g, '-').replace(/[^a-z0-9_-]/g, '').replace(/^-+|-+$/g, '').slice(0, 40) || 'account';
}
app.post('/auth/login', (req, res) => {
  try {
    killAuth();
    reapStrayBrokers();
    authBuf = ''; authUrl = ''; authDone = false; authResult = null; authToken = '';
    authId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    const alias = String((req.body && req.body.name) || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
    const beforeMtime = credMtime();
    // Keep the outgoing account's refresh token fresh before login overwrites it.
    try { if (fs.existsSync(SWITCH_SH)) execFileSync(SWITCH_SH, ['--snapshot'], { timeout: 15000 }); } catch (e) {}
    const env = { ...process.env };
    delete env.DISPLAY;                 // force the manual "copy this URL" mode
    delete env.CLAUDE_CODE_OAUTH_TOKEN; // don't let an existing token short-circuit login
    authProc = spawn('script', ['-qfc', 'stty cols 400 rows 60; claude auth login --claudeai', '/dev/null'],
      { env, cwd: HOME_DIR, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const onData = d => { authBuf += d.toString('utf8'); if (!authUrl) authUrl = parseAuthUrl(authBuf); };
    authProc.stdout.on('data', onData);
    authProc.stderr.on('data', onData);
    authProc.on('exit', () => {
      authDone = true;
      const afterEmail = currentEmail();
      const succeeded = credMtime() > beforeMtime && !!afterEmail;
      if (succeeded) {
        const name = alias || nameFromEmail(afterEmail);
        let saveMsg = '';
        try { execFileSync(SWITCH_SH, ['--save', name], { timeout: 15000 }); saveMsg = ' — saved as “' + name + '”'; } catch (e) {}
        authResult = { ok: true, message: 'Signed in as ' + afterEmail + saveMsg + '.' };
      } else {
        /* auth-detail */
        const clean = String(authBuf || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n');
        const lines = clean.split('\n').map(s => s.trim()).filter(Boolean);
        const fail = [...lines].reverse().find(l => /fail|error|invalid|expired|denied|status code|already/i.test(l));
        console.error('[auth/login] exit without creds. tail:\n' + lines.slice(-8).join('\n'));
        authResult = { ok: false, message: 'Sign-in did not complete' + (fail ? ' — ' + fail : ' (no new credentials saved).') };
      }
      authProc = null;
    });
    let settled = false; const t0 = Date.now();
    const iv = setInterval(() => {
      if (settled) return;
      if (authUrl) { settled = true; clearInterval(iv); res.json({ ok: true, url: authUrl, authId }); }
      else if (authDone || Date.now() - t0 > 20000) {
        settled = true; clearInterval(iv); killAuth();
        res.status(504).json({ ok: false, error: 'Timed out waiting for the sign-in URL.' });
      }
    }, 300);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Account switcher (rotate this pane between saved Claude accounts) ────────
const ACCT_DIR  = path.join(os.homedir(), '.claude', 'accounts');
const SWITCH_SH = path.join(os.homedir(), '.claude', 'switch-account.sh');
// Codex (ChatGPT/OpenAI) account store — parallel to the Claude one above. Each
// login is a snapshot ~/.codex/accounts/<name>.auth.json; the active login is
// ~/.codex/auth.json; codex-switch.sh rotates between them.
const CODEX_DIR       = path.join(os.homedir(), '.codex');
const CODEX_ACCT_DIR  = path.join(CODEX_DIR, 'accounts');
const CODEX_AUTH      = path.join(CODEX_DIR, 'auth.json');
const CODEX_SWITCH_SH = path.join(CODEX_DIR, 'codex-switch.sh');
const ENGINE_FILE     = path.join(os.homedir(), '.claude', 'engine');
// Live engine for this pane, re-read per call so an account switch (which writes
// the marker) takes effect on the NEXT turn without restarting the pane.
function currentEngine() {
  let e = (process.env.ENGINE || '').trim().toLowerCase();
  if (!e) { try { e = fs.readFileSync(ENGINE_FILE, 'utf8').trim().toLowerCase(); } catch {} }
  return e === 'codex' ? 'codex' : 'claude';
}
// [ENGINE_AUTHORITATIVE_V1] Monotonic revision of the shared global-engine marker. It bumps
// whenever the marker VALUE changes, so connected clients can be told to resync. Value-equality
// (never the rev) is the dispatch refusal criterion.
let _globalEngineSeen = null, _globalEngineRev = 0;
function globalEngineNow() {
  const v = currentEngine();
  if (_globalEngineSeen !== v) { _globalEngineSeen = v; _globalEngineRev++; }
  return { engine: v, rev: _globalEngineRev };
}
// The ONE place a room's engine is decided (used by /usage, engineState and the dispatch
// guard so no divergent fallback logic can creep in): a per-room pin wins, else the live
// global marker. NEVER lastEngine (that is display history, not a predictor of dispatch).
function resolveRoomEngine(S) {
  const override = (S && (S.engineOverride === 'claude' || S.engineOverride === 'codex')) ? S.engineOverride : null;
  const g = globalEngineNow();
  return { engine: override || g.engine, mode: override ? override : 'global', rev: g.rev };
}
// Durable-map variant for a room with no live session (offline /usage lookups).
function resolveRoomEngineByKey(key) {
  const S = clientSessions.get(key);
  if (S) return resolveRoomEngine(S);
  let override = null;
  try { const rec = _loadRoomMap()[key]; if (rec && (rec.engineOverride === 'claude' || rec.engineOverride === 'codex')) override = rec.engineOverride; } catch {}
  const g = globalEngineNow();
  return { engine: override || g.engine, mode: override ? override : 'global', rev: g.rev };
}
// Push a fresh room_engine to EVERY room, so an out-of-band change (another tab, an
// account switch, a cron) updates their bars without a reload.
// [ENGINE_GLOBAL_ONLY_V1] No room is skipped any more: the engine is one global choice
// that every room follows, so there is no such thing as a room that ignores the marker.
function broadcastGlobalEngineChange() {
  for (const S of clientSessions.values()) {
    if (!S) continue;
    try { S.send(S.engineState()); } catch {}
  }
}

// [ACCT_GLOBAL_ONLY_V1] + [ACCT_AUTOSWITCH_V2] -------------------------------------
// Account selection is a single GLOBAL choice per engine (mirrors [ENGINE_GLOBAL_ONLY_V1]).
// Switching sets the canonical active account via the switch scripts (which patch
// ~/.claude.json / ~/.codex/auth.json — exactly what the steward's activeClaude()/
// activeCodex() read) and clears every room's per-room account pin so all rooms re-resolve
// to it on their next turn. Steward per-room runtime isolation is preserved.
function clearAllAccountPins(provider) {
  const isCodex = provider === 'codex';
  for (const S of clientSessions.values()) {
    if (!S) continue;
    if (isCodex) {
      S.selCodexAccount = null;
      if (S.processing && S.procEngine === 'codex') S.pendingCodexCredentialRefresh = true;
      else { S.credentialCodexAccount = null; S.pendingCodexCredentialRefresh = false; }
    } else {
      S.selClaudeAccount = null;
      if (S.currentProc && S.procEngine === 'claude' && S.processing) {
        S.pendingClaudeCredentialRefresh = true;
      } else {
        if (S.currentProc && S.procEngine === 'claude') { try { S.currentProc.kill('SIGKILL'); } catch (e) {} S.currentProc = null; S.procEngine = null; }
        S.credentialClaudeAccount = null; S.pendingClaudeCredentialRefresh = false;
      }
    }
    try { persistRoom(S); } catch (e) {}
  }
  try {
    const m = _loadRoomMap(); let dirty = false;
    const field = isCodex ? 'codexAccount' : 'claudeAccount';
    for (const k of Object.keys(m)) { if (m[k] && m[k][field]) { m[k][field] = null; dirty = true; } }
    if (dirty) _writeRoomMap(m);
  } catch (e) {}
}
function applyGlobalAccountSwitch(provider, name, reason, cb) {
  const isCodex = provider === 'codex';
  const sh = isCodex ? CODEX_SWITCH_SH : SWITCH_SH;
  if (!fs.existsSync(sh)) return cb(new Error((isCodex ? 'Codex ' : '') + 'account switcher not installed.'));
  execFile(sh, [name], { timeout: 20000, env: { ...process.env, HOME: os.homedir() } }, (err, stdout, stderr) => {
    const out = ((stdout || '') + (stderr || '')).trim();
    if (err) return cb(new Error(out || err.message));
    try { clearAllAccountPins(provider); } catch (e) {}
    try { broadcastGlobalEngineChange(); } catch (e) {}
    console.log('[Bridge] [ACCT_GLOBAL_ONLY_V1] global ' + provider + ' account -> ' + name + (reason ? ' (' + reason + ')' : ''));
    cb(null, out);
  });
}
// One-shot migration: drop any per-room account pins left by the old pane-local selector.
setTimeout(function migrateAccountPins() {
  const guard = path.join(os.homedir(), '.claude', '.account-global-only');
  try {
    if (fs.existsSync(guard)) return;
    if (fs.existsSync(ROOM_MAP_FILE)) fs.copyFileSync(ROOM_MAP_FILE, ROOM_MAP_FILE + '.bak-account-global-only');
    const m = _loadRoomMap(); let dirty = false;
    for (const k of Object.keys(m)) { if (m[k] && (m[k].claudeAccount || m[k].codexAccount)) { m[k].claudeAccount = null; m[k].codexAccount = null; dirty = true; } }
    if (dirty) _writeRoomMap(m);
    fs.writeFileSync(guard, new Date().toISOString());
    console.log('[Bridge] [ACCT_GLOBAL_ONLY_V1] migrated: per-room account pins cleared');
  } catch (e) { console.log('[Bridge] [ACCT_GLOBAL_ONLY_V1] migration skipped:', e.message); }
}, 0);
// [ACCT_AUTOSWITCH_V2] Server-side auto-switch: when the active account of an engine reaches
// >=95% in EITHER the 5h OR 7d window (reset-aware), switch globally to the same-engine
// account with more headroom in BOTH windows (the most). Fires with no browser open. No-op
// when nothing is strictly better. Disable per-pane with ACCT_AUTOSWITCH=0.
const ACCT_AUTOSWITCH_ENABLED = process.env.ACCT_AUTOSWITCH !== '0';
const ACCT_AUTOSWITCH_HIGH = Number(process.env.ACCT_AUTOSWITCH_HIGH || 95);
// [ACCT_AUTOSWITCH_NOTIFY] TEMPORARY WhatsApp-self alert on each auto-switch; auto-expires
// 2026-10-17T12:00:00Z (after that Date.now() exceeds it and no alert is sent). Self-cleaning.
const ACCT_AUTOSWITCH_NOTIFY_UNTIL = 1792238400000;
const _acctAutoCooldown = {};
function _acctListForProvider(provider) {
  if (provider === 'codex') {
    return listCodexAccounts().accounts.map(a => {
      const u = readCodexAccountUsage(a.name);
      if (codexUsageStale(u)) { try { queueCodexProbe(a.name); } catch (e) {} }
      return { name: a.name, usage: normalizeUsage(u), expired: false };
    });
  }
  return listAccounts().accounts;
}
function evalAcctAutoSwitch(provider) {
  const now = Date.now();
  if (_acctAutoCooldown[provider] && (now - _acctAutoCooldown[provider]) < 120000) return;
  let active = '';
  try { active = stewardText([provider === 'codex' ? 'active-codex' : 'active-claude']); } catch (e) { return; }
  if (!active) return;
  // [ACCT_AUTOSWITCH_LIVETURN_V1] never swap credentials out from under a live turn —
  // the running CLI holds ~/.claude.json open, so the in-place metadata write collides.
  try { for (const _S of clientSessions.values()) { if (_S && _S.inFlight && _S.inFlight.length) return; } } catch (e) {}
  const list = _acctListForProvider(provider);
  const act = list.find(a => a.name === active);
  if (!act || !act.usage) return;
  const a5 = act.usage.five_hour_pct, a7 = act.usage.seven_day_pct;
  const hot = (a5 != null && a5 >= ACCT_AUTOSWITCH_HIGH) || (a7 != null && a7 >= ACCT_AUTOSWITCH_HIGH);
  if (!hot) return;
  const capA5 = a5 == null ? 101 : a5, capA7 = a7 == null ? 101 : a7;
  const cands = list
    .filter(a => a.name !== active && !a.expired && a.usage)
    .map(a => ({ name: a.name, five: a.usage.five_hour_pct == null ? 0 : a.usage.five_hour_pct, seven: a.usage.seven_day_pct == null ? 0 : a.usage.seven_day_pct }))
    .filter(a => a.five < capA5 && a.seven < capA7)
    .filter(a => a.five < ACCT_AUTOSWITCH_HIGH && a.seven < ACCT_AUTOSWITCH_HIGH)
    .sort((x, y) => Math.max(x.five, x.seven) - Math.max(y.five, y.seven) || (x.five + x.seven) - (y.five + y.seven));
  if (!cands.length) return;
  const best = cands[0];
  _acctAutoCooldown[provider] = now;
  const why = 'auto' + (a5 != null && a5 >= ACCT_AUTOSWITCH_HIGH ? ' 5h ' + a5 + '%' : '') + (a7 != null && a7 >= ACCT_AUTOSWITCH_HIGH ? ' 7d ' + a7 + '%' : '');
  applyGlobalAccountSwitch(provider, best.name, why, (err) => {
    if (err) { console.log('[Bridge] [ACCT_AUTOSWITCH_V2] ' + provider + ' switch failed: ' + err.message); return; }
    console.log('[Bridge] [ACCT_AUTOSWITCH_V2] ' + provider + ' ' + active + ' -> ' + best.name + ' (' + why + ')');
    try {
      if (Date.now() < ACCT_AUTOSWITCH_NOTIFY_UNTIL) {
        execFile(path.join(os.homedir(), 'autonomy-notify.sh'),
          ['acct-autoswitch', '\u{1F504} Auto-switched ' + provider + ' account: ' + active + ' \u2192 ' + best.name + ' (' + why + '). Now global across all rooms.'],
          { timeout: 20000 }, () => {});
      }
    } catch (e) {}
  });
}
function acctAutoSwitchTick() {
  if (!ACCT_AUTOSWITCH_ENABLED || !CREDENTIAL_STEWARD_ENABLED) return;
  for (const p of ['claude', 'codex']) { try { evalAcctAutoSwitch(p); } catch (e) {} }
}
try { const _asIv = setInterval(acctAutoSwitchTick, 60000); if (_asIv.unref) _asIv.unref(); } catch (e) {}
// [ACCT_GLOBAL_ONLY_V1] + [ACCT_AUTOSWITCH_V2] end ---------------------------------
// [ENGINE_GLOBAL_ONLY_V1] Per-room engine pins are retired. This drops any that survive
// (live sessions + the durable room map) so `engineOverride` is uniformly null and
// resolveRoomEngine() can only ever answer with the global marker.
function clearAllEngineOverrides() {
  for (const S of clientSessions.values()) {
    if (S && S.engineOverride) { S.engineOverride = null; try { persistRoom(S); } catch {} }
  }
  try {
    const m = _loadRoomMap(); let dirty = false;
    for (const k of Object.keys(m)) { if (m[k] && m[k].engineOverride) { m[k].engineOverride = null; dirty = true; } }
    if (dirty) _writeRoomMap(m);
  } catch (e) { console.log('[Bridge] [ENGINE_GLOBAL_ONLY_V1] override sweep failed:', e.message); }
}
// [ENGINE_GLOBAL_ONLY_V1] The ONE place the engine is chosen. Writes the shared marker,
// retires stale pins and tells every connected room. Throws if the marker cannot be written
// (the caller reports it rather than pretending the switch happened).
function setGlobalEngine(engine) {
  const want = engine === 'codex' ? 'codex' : 'claude';
  fs.writeFileSync(ENGINE_FILE, want);
  clearAllEngineOverrides();
  globalEngineNow();   // bump the rev before anyone reads it
  broadcastGlobalEngineChange();
  console.log('[Bridge] [ENGINE_GLOBAL_ONLY_V1] global engine set to', want);
  return want;
}
// One-shot migration: rooms pinned by the old per-room selector must not keep running a
// different engine from the one the selector now shows. Backs the map up first, then clears.
// Deferred one tick so ROOM_MAP_FILE / clientSessions (declared further down) are initialised.
setTimeout(function migrateEngineOverrides() {
  const guard = path.join(os.homedir(), '.claude', '.engine-global-only');
  try {
    if (fs.existsSync(guard)) return;
    if (fs.existsSync(ROOM_MAP_FILE)) fs.copyFileSync(ROOM_MAP_FILE, ROOM_MAP_FILE + '.bak-engine-global-only');
    clearAllEngineOverrides();
    fs.writeFileSync(guard, new Date().toISOString());
    console.log('[Bridge] [ENGINE_GLOBAL_ONLY_V1] migrated: per-room engine pins cleared');
  } catch (e) { console.log('[Bridge] [ENGINE_GLOBAL_ONLY_V1] migration skipped:', e.message); }
}, 0);
// Convergence poll (NOT the correctness guarantee): detect a marker value change and broadcast.
function pollEngineMarker() {
  const before = _globalEngineSeen;
  const g = globalEngineNow();
  if (before !== null && g.engine !== before) broadcastGlobalEngineChange();
}
function codexEmail(o) {
  try {
    const t = ((o.tokens || {}).id_token) || '';
    if (t) { const pl = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8')); return pl.email || ''; }
    if (o.OPENAI_API_KEY) return 'api-key';
  } catch {}
  return '';
}
function codexAcctId(o) { try { return (o.tokens || {}).account_id || ''; } catch { return ''; } }
function listCodexAccounts() {
  let activeId = '';
  try { activeId = codexAcctId(JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8'))); } catch {}
  const accounts = [];
  try {
    for (const f of fs.readdirSync(CODEX_ACCT_DIR)) {
      const m = f.match(/^(.+)\.auth\.json$/); if (!m) continue;
      let o = {}; try { o = JSON.parse(fs.readFileSync(path.join(CODEX_ACCT_DIR, f), 'utf8')); } catch {}
      accounts.push({ name: m[1], email: codexEmail(o), type: 'codex', active: !!activeId && codexAcctId(o) === activeId });
    }
  } catch {}
  accounts.sort((a, b) => a.name.localeCompare(b.name));
  return { accounts, enabled: fs.existsSync(CODEX_SWITCH_SH) };
}

// [CODEX_ACCT_USAGE_V1] Per-Codex-account 5h/7d snapshots, so the accounts modal can show a
// usage meter on every row instead of only the Claude ones. The ACTIVE login is
// read through the existing metrics cache; an inactive login is probed the same
// way with CODEX_HOME pointed at a scratch home containing only a copy of that
// account's auth.json (config.toml is deliberately NOT copied — a remote
// [mcp_servers.*] block stalls app-server startup). Any token rotation the probe
// performs is written back so a probe can never desync the stored login.
const CODEX_USAGE_TTL = 10 * 60 * 1000;
const _codexProbeQueue = [];
let _codexProbing = false;
function codexUsagePath(name) { return path.join(CODEX_ACCT_DIR, name + '.usage.json'); }
function readCodexAccountUsage(name) {
  try { return JSON.parse(fs.readFileSync(codexUsagePath(name), 'utf8')); } catch { return null; }
}
function codexUsageStale(u) {
  if (!u || !u.updated_at) return true;
  return Date.now() - Date.parse(u.updated_at) > CODEX_USAGE_TTL;
}
// [CODEX_ACCT_USAGE_WINDOWS_V1] Sort the two returned windows by duration (<=12h is the 5-hour
// window, anything longer is the weekly one) instead of trusting their position.
function codexWindows(limits) {
  const out = { five: {}, seven: {} };
  for (const w of [limits && limits.primary, limits && limits.secondary]) {
    if (!w || w.usedPercent == null) continue;
    if (Number(w.windowDurationMins || 0) <= 720) out.five = w; else out.seven = w;
  }
  return out;
}
function saveCodexAccountUsage(name, raw) {
  const limits = (raw && raw.rateLimits && raw.rateLimits.rateLimits) || {};
  const { five: p, seven: s } = codexWindows(limits);
  if (p.usedPercent == null && s.usedPercent == null) return null;
  const snap = {
    email: (raw.account && raw.account.email) || '',
    plan: (raw.account && raw.account.planType) || limits.planType || '',
    five_hour_pct: p.usedPercent ?? null,
    five_hour_resets_at: p.resetsAt ?? null,
    seven_day_pct: s.usedPercent ?? null,
    seven_day_resets_at: s.resetsAt ?? null,
    updated_at: new Date().toISOString(),
  };
  try { fs.writeFileSync(codexUsagePath(name), JSON.stringify(snap)); } catch {}
  return snap;
}
function probeCodexAccount(name, cb) {
  const src = path.join(CODEX_ACCT_DIR, name + '.auth.json');
  if (!fs.existsSync(src)) return cb(new Error('No such Codex account.'));
  let activeId = '', mineId = '';
  try { activeId = codexAcctId(JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8'))); } catch {}
  try { mineId   = codexAcctId(JSON.parse(fs.readFileSync(src, 'utf8'))); } catch {}
  // The live login already has a collector — never point a scratch home at it.
  if (activeId && mineId === activeId) {
    return readCodexMetrics((err, raw) => err ? cb(err) : cb(null, saveCodexAccountUsage(name, raw)));
  }
  const home = path.join(os.tmpdir(), 'codex-usage-probe', name);
  let before = '';
  try {
    fs.mkdirSync(home, { recursive: true });
    before = fs.readFileSync(src, 'utf8');
    fs.writeFileSync(path.join(home, 'auth.json'), before);
  } catch (e) { return cb(e); }
  const script = path.join(os.homedir(), 'bin', 'codex-metrics.js');
  execFile(script, [], { timeout: 20000, env: { ...process.env, HOME: os.homedir(), CODEX_HOME: home } }, (err, stdout) => {
    try {
      const after = fs.readFileSync(path.join(home, 'auth.json'), 'utf8');
      if (after && after !== before) fs.writeFileSync(src, after);
    } catch {}
    let data = null;
    try { data = JSON.parse(stdout); } catch {}
    if (err || !data) return cb(err || new Error('Invalid Codex metrics response'));
    cb(null, saveCodexAccountUsage(name, data));
  });
}
// Probes run one at a time in the background: /accounts always answers from the
// last snapshot and the client re-polls, so a slow login never blocks the modal.
function queueCodexProbe(name) {
  if (_codexProbeQueue.includes(name)) return;
  _codexProbeQueue.push(name);
  if (_codexProbing) return;
  _codexProbing = true;
  (function next() {
    const n = _codexProbeQueue.shift();
    if (!n) { _codexProbing = false; return; }
    probeCodexAccount(n, () => setTimeout(next, 250));
  })();
}
// Reset-aware view of a stored usage snapshot: a window's percentage is only
// meaningful until its reset time. Once `resets_at` has passed the window has
// rolled over, so the account is fully available (0% used) again — otherwise a
// stale snapshot keeps reporting the old (e.g. 100%) figure long after reset.
function normalizeUsage(u) {
  if (!u) return u;
  const now = Date.now() / 1000;
  const out = { ...u };
  if (out.five_hour_resets_at != null && out.five_hour_resets_at <= now) {
    out.five_hour_pct = 0; out.five_hour_resets_at = null; out.five_hour_reset_expired = true;
  }
  if (out.seven_day_resets_at != null && out.seven_day_resets_at <= now) {
    out.seven_day_pct = 0; out.seven_day_resets_at = null; out.seven_day_reset_expired = true;
  }
  return out;
}
function listAccounts() {
  let active = '';
  try { active = (JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).oauthAccount || {}).emailAddress || ''; } catch (e) {}
  const accounts = [];
  try {
    for (const f of fs.readdirSync(ACCT_DIR)) {
      const m = f.match(/^(.+)\.account\.json$/); if (!m) continue;
      let email = '';
      try { email = (JSON.parse(fs.readFileSync(path.join(ACCT_DIR, f), 'utf8')) || {}).emailAddress || ''; } catch (e) {}
      let usage = null;
      try { usage = JSON.parse(fs.readFileSync(path.join(ACCT_DIR, m[1] + '.usage.json'), 'utf8')); } catch (e) {}
      let expired = null;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(ACCT_DIR, m[1] + '.credentials.json'), 'utf8'));
        const ex = (c && c.claudeAiOauth && c.claudeAiOauth.expiresAt) || (c && c.expiresAt);
        if (ex) expired = Date.now() >= Number(ex);
      } catch (e) {}
      accounts.push({ name: m[1], email, usage: normalizeUsage(usage), expired });
    }
  } catch (e) {}
  accounts.sort((a, b) => a.name.localeCompare(b.name));
  /* acct-health */ // Tag accounts the hourly refresh cron reported as failing.
  try {
    const al = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'account-refresh-alert.json'), 'utf8'));
    const bad = {}; (al.failing || []).forEach(x => { if (x && x.name) bad[x.name] = x.reason || 'refresh failing'; });
    const _SD = path.join(os.homedir(), ".credential-steward");
    for (const a of accounts) {
      if (!bad[a.name]) continue;
      // [ALERT_STEWARD_RECONCILE_V1] hourly alert can lag a re-auth; steward status is fresher.
      let _sh = false;
      try { _sh = JSON.parse(fs.readFileSync(path.join(_SD, "claude-" + a.name + ".json"), "utf8")).status === "healthy"; } catch (e) {}
      if (_sh) continue;
      a.health = 'fail'; a.healthReason = bad[a.name];
    }
  } catch (e) {}
  return { active, accounts, enabled: fs.existsSync(SWITCH_SH) };
}
// [ENGINE_GLOBAL_ONLY_V1] The ACTIVE account of each engine, for the room selector's
// "Claude (email)" / "Codex (email)" labels. `available` means a turn can be started right
// now on CREDENTIAL grounds alone: a registered active login whose refresh path is healthy.
// Access-token expiry (accounts[].expired) is refreshed in place by the credential steward
// on every spawn, so it is deliberately NOT an availability input — and neither is usage
// quota: an exhausted account is still signed in.
function engineAccounts(S) {
  const base = listAccounts();
  const codex = listCodexAccounts();
  // [ACCT_PANE_ISO_V1] Prefer this room's durable selection; else fall back to the global-active login.
  let cname = '';
  const _selC = S && S.selClaudeAccount;
  if (_selC && base.accounts.find(a => a.name === _selC)) cname = _selC;
  else {
    let uuid = '';
    try { uuid = (JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).oauthAccount || {}).accountUuid || ''; } catch (e) {}
    if (uuid) {
      try {
        for (const f of fs.readdirSync(ACCT_DIR)) {
          const m = f.match(/^(.+)\.account\.json$/); if (!m) continue;
          let u = ''; try { u = (JSON.parse(fs.readFileSync(path.join(ACCT_DIR, f), 'utf8')) || {}).accountUuid || ''; } catch (e) {}
          if (u && u === uuid) { cname = m[1]; break; }
        }
      } catch (e) {}
    }
  }
  const crec = base.accounts.find(a => a.name === cname) || null;
  const cOk  = !!crec && crec.health !== 'fail';
  const _selX = S && S.selCodexAccount;
  let xrec = _selX ? (codex.accounts.find(a => a.name === _selX) || null) : null;
  if (!xrec) xrec = codex.accounts.find(a => a.active) || null;
  const xOk  = !!xrec && codex.enabled;
  return {
    // [ENGINE_ACCT_COUNT_V1] count = accounts registered in that engine's family;
    // selected = 1 when one of them is the active account (0 if none), so the UI can
    // render "1 of N" per LLM.
    claude: { name: cname || null, email: (crec && crec.email) || base.active || '',
              available: cOk, count: base.accounts.length, selected: crec ? 1 : 0,
              reason: cOk ? '' : (crec ? (crec.healthReason || 'token refresh failing') : 'no registered active account') },
    codex:  { name: xrec ? xrec.name : null, email: xrec ? xrec.email : '',
              available: xOk, count: codex.accounts.length, selected: xrec ? 1 : 0,
              reason: xOk ? '' : (xrec ? 'switcher not installed' : 'not signed in') },
  };
}
app.get('/accounts', (req, res) => {
  const base = listAccounts();
  const codex = listCodexAccounts();
  // Tag Claude accounts type:'code'; append Codex accounts. Keep top-level `active`
  // (Claude email) for backward compatibility with the current UI.
  const accounts = base.accounts.map(a => ({ ...a, type: 'code' })).concat(codex.accounts.map(a => {
    const u = readCodexAccountUsage(a.name);
    if (codexUsageStale(u)) queueCodexProbe(a.name);
    return { ...a, usage: normalizeUsage(u) };
  }));
  const _rid = String(req.query.roomId || '');
  res.json({ ok: true, active: base.active, accounts, enabled: base.enabled, codexEnabled: codex.enabled, engine: currentEngine(),
             engineAccounts: engineAccounts(clientSessions.get(_rid)), paneRuntime: paneClaudeIdentity(_rid, clientSessions.get(_rid)) });   // [ACCT_PANE_ISO_V1] + [ACCT_RUNTIME_IDENTITY_V1]
});
app.post('/accounts/switch', (req, res) => {
  const name = String((req.body && req.body.name) || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const wantType = String((req.body && req.body.type) || '').toLowerCase();
  if (!name) return res.status(400).json({ ok: false, error: 'Missing account name.' });
  let isCodex = wantType === 'codex';
  if (!isCodex && wantType !== 'code') { try { isCodex = fs.existsSync(path.join(CODEX_ACCT_DIR, name + '.auth.json')); } catch {} }
  // [ACCT_PANE_ISO_V1] Pane-local selection: choosing an account affects ONLY the calling
  // room. It never rewrites the global login pointers (~/.claude.json / ~/.codex/auth.json)
  // and never disturbs another pane. Requires the credential steward (per-account runtime
  // isolation); with it disabled we fall back to the legacy global switcher below.
  if (CREDENTIAL_STEWARD_ENABLED) {
    const provider = isCodex ? 'codex' : 'claude';
    if (!accountExists(provider, name)) return res.status(404).json({ ok: false, error: 'No ' + provider + ' account named "' + name + '".' });
    const key = String((req.body && req.body.roomId) || '');
    // [ACCT_GLOBAL_ONLY_V1] Account selection is GLOBAL per engine: set the canonical
    // active account and clear every room's pin so all rooms adopt it on their next turn.
    return applyGlobalAccountSwitch(provider, name, 'manual', (err) => {
      if (err) return res.status(500).json({ ok: false, error: err.message });
      const S = clientSessions.get(key);
      return res.json({ ok: true, message: 'All rooms now use ' + name + '.', engine: provider, roomId: key, ...listAccounts(), engineAccounts: engineAccounts(S) });
    });
  }
  // Legacy global switch (credential steward disabled) - rollback path only.
  if (isCodex) {
    if (!fs.existsSync(CODEX_SWITCH_SH)) return res.status(404).json({ ok: false, error: 'Codex switcher not installed.' });
    return execFile(CODEX_SWITCH_SH, [name], { timeout: 20000, env: { ...process.env, HOME: os.homedir() } }, (err, stdout, stderr) => {
      const out = ((stdout || '') + (stderr || '')).trim();
      if (err) return res.status(500).json({ ok: false, error: out || err.message });
      try { broadcastGlobalEngineChange(); } catch {}
      const codex = listCodexAccounts();
      res.json({ ok: true, message: (out.split('\n')[0] || ('Switched to ' + name)), engine: 'codex', ...listAccounts(), codexAccounts: codex.accounts });
    });
  }
  if (!fs.existsSync(SWITCH_SH)) return res.status(404).json({ ok: false, error: 'Account switcher not installed.' });
  execFile(SWITCH_SH, [name], { timeout: 20000 }, (err, stdout, stderr) => {
    const out = ((stdout || '') + (stderr || '')).trim();
    if (err) return res.status(500).json({ ok: false, error: out || err.message });
    try { broadcastGlobalEngineChange(); } catch {}
    res.json({ ok: true, message: (out.split('\n')[0] || ('Switched to ' + name)), engine: 'claude', ...listAccounts() });
  });
});

// Rename a stored account's name tag: the name is a pure label (the switcher matches
// creds by accountUuid), so this just renames the `<name>.*` file trio in ACCT_DIR.
app.post('/accounts/rename', (req, res) => {
  const from = String((req.body && req.body.from) || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const to   = String((req.body && req.body.to)   || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!from || !to) return res.status(400).json({ ok: false, error: 'Missing name.' });
  if (from === to)  return res.json({ ok: true, ...listAccounts() });
  try {
    if (!fs.existsSync(path.join(ACCT_DIR, from + '.account.json')))
      return res.status(404).json({ ok: false, error: `No account named "${from}".` });
    if (fs.existsSync(path.join(ACCT_DIR, to + '.account.json')))
      return res.status(409).json({ ok: false, error: `An account named "${to}" already exists.` });
    for (const f of fs.readdirSync(ACCT_DIR)) {
      if (f === from + '.account.json' || f.startsWith(from + '.')) {
        const rest = f.slice(from.length);            // e.g. ".credentials.json"
        if (rest[0] === '.') fs.renameSync(path.join(ACCT_DIR, f), path.join(ACCT_DIR, to + rest));
      }
    }
    res.json({ ok: true, message: `Renamed "${from}" to "${to}".`, ...listAccounts() });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Delete a stored account: removes its `<name>.*` file trio from ACCT_DIR. This
// only forgets the saved login used by the switcher — it does NOT touch the live
// ~/.claude/.credentials.json, so we refuse to delete the currently-active account
// (switch away first) to avoid a confusing orphaned-but-still-running state.
// [TASK407] AC7: room keys that pin this account, or are running a live turn on it.
function accountPinnedBy(provider, name) {
  const hits = [];
  try {
    for (const [key, S] of clientSessions.entries()) {
      const sel = provider === 'codex' ? S.selCodexAccount : S.selClaudeAccount;
      const live = provider === 'codex' ? S.credentialCodexAccount : S.credentialClaudeAccount;
      if (sel === name || (S.processing && live === name)) if (!hits.includes(key)) hits.push(key);
    }
    const m = _loadRoomMap();
    for (const k of Object.keys(m)) { const f = m[k] && (provider === 'codex' ? m[k].codexAccount : m[k].claudeAccount); if (f === name && !hits.includes(k)) hits.push(k); }
  } catch (e) {}
  return hits;
}
app.post('/accounts/delete', (req, res) => {
  const name = String((req.body && req.body.name) || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!name) return res.status(400).json({ ok: false, error: 'Missing account name.' });
  // Codex account: a saved login is a single `<name>.auth.json` snapshot in
  // CODEX_ACCT_DIR. Route here when the caller says type:'codex' or the name is a
  // known Codex snapshot. Refuse to delete the login this pane is actively running.
  const wantType = String((req.body && req.body.type) || '').toLowerCase();
  let isCodex = wantType === 'codex';
  if (!isCodex && wantType !== 'code') { try { isCodex = fs.existsSync(path.join(CODEX_ACCT_DIR, name + '.auth.json')); } catch {} }
  if (isCodex) {
    try {
      const f = path.join(CODEX_ACCT_DIR, name + '.auth.json');
      if (!fs.existsSync(f)) return res.status(404).json({ ok: false, error: `No Codex account named "${name}".` });
      let activeId = ''; try { activeId = codexAcctId(JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8'))); } catch {}
      let thisId = '';   try { thisId   = codexAcctId(JSON.parse(fs.readFileSync(f, 'utf8'))); } catch {}
      if (activeId && thisId && activeId === thisId && currentEngine() === 'codex')
        return res.status(409).json({ ok: false, error: 'That is the Codex login this pane is running on — switch to another account first, then delete it.' });
      { const _pins = accountPinnedBy('codex', name); if (_pins.length) return res.status(409).json({ ok: false, error: `That Codex account is selected by ${_pins.length} pane(s) — clear the selection there first, then delete it.`, panes: _pins }); }
      fs.unlinkSync(f);
      const codex = listCodexAccounts();
      return res.json({ ok: true, message: `Deleted Codex account "${name}".`, removed: 1, ...listAccounts(), codexAccounts: codex.accounts });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }
  try {
    const acctFile = path.join(ACCT_DIR, name + '.account.json');
    if (!fs.existsSync(acctFile))
      return res.status(404).json({ ok: false, error: `No account named "${name}".` });
    let activeEmail = '';
    try { activeEmail = (JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).oauthAccount || {}).emailAddress || ''; } catch (e) {}
    let thisEmail = '';
    try { thisEmail = (JSON.parse(fs.readFileSync(acctFile, 'utf8')) || {}).emailAddress || ''; } catch (e) {}
    if (activeEmail && thisEmail && activeEmail === thisEmail)
      return res.status(409).json({ ok: false, error: 'That is the account this pane is running on — switch to another account first, then delete it.' });
    { const _pins = accountPinnedBy('claude', name); if (_pins.length) return res.status(409).json({ ok: false, error: `That account is selected by ${_pins.length} pane(s) — clear the selection there first, then delete it.`, panes: _pins }); }
    let removed = 0;
    for (const f of fs.readdirSync(ACCT_DIR)) {
      if (f === name + '.account.json' || (f.startsWith(name + '.') && f.slice(name.length)[0] === '.')) {
        try { fs.unlinkSync(path.join(ACCT_DIR, f)); removed++; } catch (e) {}
      }
    }
    res.json({ ok: true, message: `Deleted "${name}".`, removed, ...listAccounts() });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Codex (ChatGPT) re-authentication via browser OAuth [CODEX_BROWSER_AUTH_V2] ─
// The device-code flow (`codex login --device-auth`) yields a REDUCED-scope token
// (missing api.connectors.read/invoke) that stalls codex_apps/connector calls and
// hangs every turn. The full browser flow (`codex login`) requests those scopes and
// redirects to http://localhost:1455/auth/callback on THIS host. We surface the auth
// URL, let the user sign in in any browser, and paste back the localhost redirect URL
// they land on; we relay it to codex's local callback server to finish the exchange
// (full scopes). Same paste-back shape as the Claude flow; state kept separate.
let cxProc = null, cxBuf = '', cxUrl = '', cxDone = false, cxResult = null, cxName = 'peter';
// [CODEX_DEVICE_OPT_V1] device-code flow state (mode 'device' vs default 'browser')
let cxCode = '', cxMode = 'browser', cxWatch = null;
let cxStartAuthMtime = 0, cxFinalized = false;
let cxExpectedAccountId = '', cxPriorAuth = null;
function registeredCodexAccountId(name) {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(os.homedir(), 'credential-accounts.json'), 'utf8'));
    const rec = (reg.accounts || []).find(a => a && a.provider === 'codex' && a.name === name);
    return String((rec && rec.accountId) || '').trim().toLowerCase();
  } catch { return ''; }
}
function codexIdMatchesExpected(actual, expected) {
  actual = String(actual || '').toLowerCase(); expected = String(expected || '').toLowerCase();
  return !!actual && !!expected && (actual === expected || actual.startsWith(expected));
}
function killCodexAuth() {
  if (cxWatch) { try { clearInterval(cxWatch); } catch {} cxWatch = null; }
  if (cxProc) { try { process.kill(-cxProc.pid, 'SIGKILL'); } catch { try { cxProc.kill('SIGKILL'); } catch {} } }
  cxProc = null;
}
// Turn a completed `codex login` into a saved account + success result. Runs at most
// once per sign-in (cxFinalized guard) whether triggered by the process exiting OR by
// /complete's auth.json watcher (codex 0.144.x writes the token but may not exit).
function finalizeCodexAuth() {
  if (cxFinalized) return;
  cxFinalized = true; cxDone = true;
  let ok = false, email = '', actualId = '';
  try { const a = JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8')); actualId = codexAcctId(a); ok = !!actualId; email = codexEmail(a); } catch {}
  if (ok && (!cxExpectedAccountId || !codexIdMatchesExpected(actualId, cxExpectedAccountId))) {
    // Never allow a successful OAuth flow for account A to overwrite the named slot for
    // account B. Restore the active credential that existed before login as well, because
    // `codex login` writes ~/.codex/auth.json before this finalizer gets control.
    try {
      if (cxPriorAuth !== null) fs.writeFileSync(CODEX_AUTH, cxPriorAuth, { mode: 0o600 });
      else fs.unlinkSync(CODEX_AUTH);
    } catch {}
    cxResult = { ok: false, message: 'Wrong OpenAI account: signed in as ' + (email || actualId) +
      ', but the “' + cxName + '” slot expects account ' + (cxExpectedAccountId || '(unregistered)') + '. Nothing was saved.' };
    return;
  }
  if (ok) {
    try { execFileSync(CODEX_SWITCH_SH, ['--save', cxName], { timeout: 15000, env: { ...process.env, HOME: os.homedir() } }); } catch (e) {}
    // [ENGINE_GLOBAL_ONLY_V1] Re-auth restores a Codex login; it does not hijack the engine.
    cxResult = { ok: true, message: 'Re-authenticated' + (email ? ' as ' + email : '') + ' — saved as “' + cxName + '”.' };
  } else {
    const clean = stripAnsiSeq(cxBuf).replace(/\r/g, '\n').split('\n').map(x => x.trim()).filter(Boolean);
    const fail = [...clean].reverse().find(l => /fail|error|invalid|expired|denied|cancel|timed? ?out/i.test(l));
    cxResult = { ok: false, message: 'Sign-in did not complete' + (fail ? ' — ' + fail : '.') };
  }
}
// [CODEX_DEVICE_OPT_V1] parse `codex login --device-auth` output: a fixed
// https://auth.openai.com/codex/device link + a one-time XXXX-XXXXX code.
function parseCodexDevice(buf) {
  const t = stripAnsiSeq(buf).replace(/\r/g, '\n');
  const url = (t.match(/https:\/\/auth\.openai\.com\/codex\/device\S*/) || [])[0] || 'https://auth.openai.com/codex/device';
  const code = (t.match(/\b[A-Z0-9]{4}-[A-Z0-9]{5}\b/) || [])[0] || '';
  return code ? { url: url.replace(/["'\)\]\s]+$/, ''), code } : null;
}
function parseCodexAuthUrl(buf) {
  const s = stripAnsiSeq(buf).replace(/\r/g, '\n');
  const m = s.match(/https:\/\/auth\.openai\.com\/oauth\/authorize\?\S+/);
  return m ? m[0].replace(/["'\)\]\s]+$/, '') : '';
}
app.post('/codex/auth/start', (req, res) => {
  try {
    killCodexAuth();
    cxBuf = ''; cxUrl = ''; cxCode = ''; cxDone = false; cxResult = null; cxFinalized = false;
    try { cxPriorAuth = fs.readFileSync(CODEX_AUTH); } catch { cxPriorAuth = null; }
    try { cxStartAuthMtime = fs.statSync(CODEX_AUTH).mtimeMs; } catch { cxStartAuthMtime = 0; }
    cxName = String((req.body && req.body.name) || 'peter').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'peter';
    cxExpectedAccountId = registeredCodexAccountId(cxName);
    if (!cxExpectedAccountId) return res.status(400).json({ ok: false, error: 'Codex account “' + cxName + '” has no registered account ID; refusing an unverified login.' });
    // [CODEX_DEVICE_OPT_V1] mode selects the flow:
    //  'browser' (default) — full `codex login`: grants api.connectors.* scopes, starts a
    //     local callback server on 127.0.0.1:1455 + prints the auth URL; user pastes back
    //     the localhost redirect (relayed via /codex/auth/complete).
    //  'device' — `codex login --device-auth`: prints a fixed device URL + a one-time code;
    //     codex polls OpenAI itself and writes auth.json, so there is NO paste-back and no
    //     1455 callback (more robust). Token is reduced-scope (no api.connectors.*).
    cxMode = (req.body && req.body.mode === 'device') ? 'device' : 'browser';
    // BROWSER=/bin/true + no DISPLAY stop codex trying to spawn a local GUI browser.
    const env = { ...process.env, BROWSER: '/bin/true' }; delete env.DISPLAY;
    const args = cxMode === 'device' ? ['login', '--device-auth'] : ['login'];
    cxProc = spawn('codex', args, { env, cwd: os.homedir(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const onData = d => {
      cxBuf += d.toString('utf8');
      if (cxMode === 'device') { if (!cxCode) { const dv = parseCodexDevice(cxBuf); if (dv) { cxUrl = dv.url; cxCode = dv.code; } } }
      else { if (!cxUrl) { const u = parseCodexAuthUrl(cxBuf); if (u) cxUrl = u; } }
    };
    cxProc.stdout.on('data', onData);
    cxProc.stderr.on('data', onData);
    cxProc.on('exit', () => { finalizeCodexAuth(); cxProc = null; });
    // Device flow finishes with no /complete call, and codex 0.144.x may write auth.json
    // without exiting — so watch auth.json here and finalize deterministically when a fresh
    // token appears. Give up after ~15min (the code's expiry); user can also cancel.
    if (cxMode === 'device') {
      let tries = 0;
      cxWatch = setInterval(() => {
        if (cxFinalized) { clearInterval(cxWatch); cxWatch = null; return; }
        let mt = 0, ok = false;
        try { mt = fs.statSync(CODEX_AUTH).mtimeMs; } catch {}
        try { const a = JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8')); ok = !!((a.tokens || {}).account_id); } catch {}
        if (ok && mt > cxStartAuthMtime) { clearInterval(cxWatch); cxWatch = null; finalizeCodexAuth(); killCodexAuth(); }
        else if (++tries > 900) { clearInterval(cxWatch); cxWatch = null; }
      }, 1000);
    }
    let settled = false; const t0 = Date.now();
    const iv = setInterval(() => {
      if (settled) return;
      const haveDetails = cxMode === 'device' ? (cxUrl && cxCode) : cxUrl;
      if (haveDetails) { settled = true; clearInterval(iv); res.json({ ok: true, mode: cxMode, url: cxUrl, code: cxCode || undefined }); }
      else if (cxDone || Date.now() - t0 > 20000) { settled = true; clearInterval(iv); killCodexAuth(); res.status(504).json({ ok: false, error: 'Timed out waiting for the sign-in details.' }); }
    }, 300);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Relay the pasted localhost:1455 redirect URL to codex's local callback server so the
// running `codex login` finishes the token exchange, writes auth.json and exits (the
// on-exit handler above turns that into a saved account).
app.post('/codex/auth/complete', (req, res) => {
  try {
    if (!cxProc) return res.status(400).json({ ok: false, error: 'No sign-in in progress — click Start again.' });
    const raw = String((req.body && req.body.url) || '').trim();
    let relayPath = '';
    try { const u = new URL(raw); if (u.port === '1455' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') relayPath = u.pathname + u.search; } catch {}
    if (!relayPath) { const m = raw.match(/(?:^|[?&])code=[^\s#]+/); if (m) relayPath = '/auth/callback?' + raw.replace(/^[?]/, ''); }
    if (!/[?&]code=/.test(relayPath)) return res.status(400).json({ ok: false, error: 'That is not the localhost:1455 sign-in URL (no code found). Copy the whole address the browser landed on.' });
    const req2 = require('http').get({ host: '127.0.0.1', port: 1455, path: relayPath, timeout: 10000 }, resp => {
      resp.resume(); res.json({ ok: true, relayed: true, status: resp.statusCode || 0 });
      // codex 0.144.x writes auth.json on a successful exchange but may NOT exit (keeps the
      // 1455 server open), so the on-exit finalizer never fires and the UI hangs on
      // "Completing…". Watch auth.json for the fresh token and finalize deterministically.
      let tries = 0;
      const w = setInterval(() => {
        if (cxFinalized) { clearInterval(w); return; }
        let mt = 0, ok = false;
        try { mt = fs.statSync(CODEX_AUTH).mtimeMs; } catch {}
        try { const a = JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8')); ok = !!((a.tokens || {}).account_id); } catch {}
        if (ok && mt > cxStartAuthMtime) { clearInterval(w); finalizeCodexAuth(); killCodexAuth(); }
        else if (++tries > 60) { clearInterval(w); killCodexAuth(); finalizeCodexAuth(); }
      }, 500);
    });
    req2.on('timeout', () => { req2.destroy(); });
    req2.on('error', e => { if (!res.headersSent) res.status(502).json({ ok: false, error: 'Could not reach the local sign-in server: ' + e.message }); });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/codex/auth/status', (req, res) => {
  if (cxDone) return res.json({ ok: true, done: true, result: cxResult || { ok: false, message: 'Unknown.' } });
  res.json({ ok: true, done: false, running: !!cxProc, haveUrl: !!cxUrl });
});
app.post('/codex/auth/cancel', (req, res) => { killCodexAuth(); res.json({ ok: true }); });

// ── Global session search ──────────────────────────────────────────────────
// Full-text search across EVERY session's message history (transcripts are the
// complete record; chat.db fills gaps). Returns matching sessions with hit count
// and a snippet around the first match, newest first.
// Cache parsed transcript messages keyed by file mtime so repeated /search
// queries (per keystroke) don't re-read and re-parse every .jsonl each time.
const _searchMsgCache = new Map();
function cachedMessages(id) {
  let mt = 0;
  try { mt = fs.statSync(path.join(transcriptsDir(), id + '.jsonl')).mtimeMs; } catch {}
  const c = _searchMsgCache.get(id);
  if (c && c.mtime === mt) return c.messages;
  const messages = transcriptToMessages(id);
  _searchMsgCache.set(id, { mtime: mt, messages });
  return messages;
}
app.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json({ results: [] });
  // [ROOMSEARCH_NAME_V1] tokenised AND, so "email processing" matches a room titled "Email Processing".
  const terms = q.split(/\s+/).filter(Boolean);
  const results = [];
  try {
    const ids = new Set();
    try { fs.readdirSync(transcriptsDir()).filter(f => f.endsWith('.jsonl')).forEach(f => ids.add(f.slice(0, -6))); } catch {}
    for (const id of Object.keys(chatData)) ids.add(id);
    for (const id of Object.keys(sessionNames)) ids.add(id);   // [ROOMSEARCH_NAME_V1] name-only rooms (no transcript) stay findable
    for (const id of ids) {
      const name = sessionNames[id] || '';
      const nameHit = terms.length > 0 && terms.every(t => name.toLowerCase().includes(t));   // [ROOMSEARCH_NAME_V1] match the title, not only the body
      let messages = [];
      try { messages = cachedMessages(id); } catch {}
      if ((!messages || !messages.length) && chatData[id] && Array.isArray(chatData[id].messages)) messages = chatData[id].messages;
      let hits = 0, snippet = '', preview = '';
      for (const m of (messages || [])) {
        const text = String((m && (m.text != null ? m.text : extractText(m.content))) || '');
        if (!preview && (m.type === 'user' || m.role === 'user')) preview = text.replace(/\s+/g, ' ').trim().slice(0, 70);
        const idx = text.toLowerCase().indexOf(q);
        if (idx === -1) continue;
        hits++;
        if (!snippet) {
          const start = Math.max(0, idx - 40), end = Math.min(text.length, idx + q.length + 70);
          snippet = (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '');
        }
      }
      if (!hits && !nameHit) continue;   // [ROOMSEARCH_NAME_V1] keep rooms matched only by title
      if (nameHit && !snippet) snippet = name;   // pure title match: show the title as the snippet
      let mt = 0;
      try { mt = fs.statSync(path.join(transcriptsDir(), id + '.jsonl')).mtimeMs; } catch {}
      if (!mt && chatData[id]) mt = chatData[id].updated_at || 0;
      results.push({ id, name, preview, hits, snippet, nameHit, updatedAt: mt });
    }
    // [ROOMSEARCH_NAME_V1] title matches first, then most-recent.
    results.sort((a, b) => (Number(!!b.nameHit) - Number(!!a.nameHit)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
    res.json({ results: results.slice(0, 40) });
  } catch (e) { res.json({ results: [], error: e.message }); }
});

// Autonomy per-task/pool room ids (from ~/.claude/autonomy/rooms/*.sid) so the
// /sessions list can tag + group them into the client's "Task rooms" sub-menu
// instead of flooding the main room dropdown. Cheap dir read per request.
function readAutonomyRooms() {
  const m = new Map();
  try {
    const dir = path.join(os.homedir(), '.claude', 'autonomy', 'rooms');
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.sid')) continue;
      let id = '';
      try { id = fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch {}
      if (!id) continue;
      const key = f.replace(/\.sid$/, '');
      m.set(id, { key, kind: key.startsWith('pool-') ? 'pool' : 'task' });
    }
  } catch {}
  return m;
}

app.get('/sessions', (req, res) => {
  try {
    // Base list from the persisted transcripts (always present), then overlay any
    // chat.db entries (richer/more-recent UI previews) on top.
    const merged = listTranscriptSessions();
    for (const [id, data] of Object.entries(chatData)) {
      let preview = (merged[id] && merged[id].preview) || '';
      let lastMessage = (merged[id] && merged[id].lastMessage) || '';
      try {
        const users = (data.messages || []).filter(m => m.type === 'user');
        if (users.length && users[0].text) preview = String(users[0].text).replace(/\s+/g, ' ').trim().slice(0, 80);
        for (let i = users.length - 1; i >= 0; i--) {
          const t = stripPlumbing(String(users[i].text || ''));
          if (t) { lastMessage = t.replace(/\s+/g, ' ').trim().slice(0, 80); break; }
        }
      } catch {}
      merged[id] = { updatedAt: data.updated_at || (merged[id] && merged[id].updatedAt) || 0, preview, lastMessage };
    }
    const _autoRooms = readAutonomyRooms();
    const _all = Object.entries(merged)
      .map(([id, v]) => {
        const room = clientSessions.get(id);   // a live room currently exists for this session id
        const _ar = _autoRooms.get(id) || null;
        return { id, updatedAt: v.updatedAt, preview: v.preview, lastMessage: v.lastMessage || '', name: sessionNames[id] || '',
          active: !!room, busy: !!(room && room.processing), viewers: room ? room.sockets.size : 0,
          taskRoom: _ar ? _ar.key : null, archived: !!archivedSessions[id] };
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    // Keep autonomy task rooms from crowding normal rooms out of the top list:
    // cap the two groups independently (the client tucks task rooms into a sub-menu).
    const _arch   = _all.filter(x => x.archived);
    const _normal = _all.filter(x => !x.taskRoom && !x.archived);
    const _task   = _all.filter(x => x.taskRoom && !x.archived);
    res.json({ sessions: [..._normal, ..._task, ..._arch] });
  } catch (e) { res.json({ sessions: [] }); }
});

// ── [LOOPS_BY_TASK_V1] Settings ▸ Loops data source (task-355) ────────────────
// Enumerate the RUNNING autonomy loops from ~/.claude/autonomy/rooms and resolve
// the task each is working, so the client can render them grouped BY TASK. A loop
// is a non-retired autonomy room bound to a task:
//   task-NNN-<slug>.sid            → the primary loop; file holds its room/session id
//   task-NNN-<slug>.codex-room-sid → the Codex loop's own room id  (preferred)
//   task-NNN-<slug>.codex-sid      → the Codex loop's thread id    (alias fallback)
// The two codex-* files are ALIASES for ONE codex loop (room id wins). pool-*.sid
// and *.sid.retired-* are NOT task loops and are excluded. Engine is the durable
// room map's lastEngine (else the source default); account is chosen BY that engine
// from the SAME room's authoritative claudeAccount/codexAccount, else null
// ("unavailable") — never an unrelated active account. Read-only dir + map scan;
// same auth boundary as every other app route.
function readAutonomyLoops() {
  const out = [];
  let map = {};
  try { map = _loadRoomMap(); } catch {}
  const dir = path.join(os.homedir(), '.claude', 'autonomy', 'rooms');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return out; }
  const read1 = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch { return ''; } };
  const bases = new Map();   // base -> { num, slug, sidRoom, codexRoom }
  const ensure = (base) => {
    let b = bases.get(base);
    if (b !== undefined) return b;   // may be null (cached "not a task")
    const m = /^task-0*(\d+)-(.*)$/.exec(base);
    b = m ? { base, num: parseInt(m[1], 10), slug: m[2], sidRoom: null, codexRoom: null } : null;
    bases.set(base, b);
    return b;
  };
  for (const f of files) {
    if (f.startsWith('pool-')) continue;               // pool loops are not task-bound
    if (f.indexOf('.sid.retired-') !== -1) continue;   // retired loops are not running
    let b = null, id = '';
    if (f.endsWith('.codex-room-sid')) {
      b = ensure(f.slice(0, -('.codex-room-sid'.length))); if (!b) continue;
      id = read1(f); if (id) b.codexRoom = id;          // room id wins over the .codex-sid alias
    } else if (f.endsWith('.codex-sid')) {
      b = ensure(f.slice(0, -('.codex-sid'.length))); if (!b) continue;
      id = read1(f); if (id && !b.codexRoom) b.codexRoom = id;
    } else if (f.endsWith('.sid')) {
      b = ensure(f.slice(0, -('.sid'.length))); if (!b) continue;
      id = read1(f); if (id) b.sidRoom = id;
    }
  }
  const acctFor = (roomId, engine) => {
    const rec = map[roomId] || {};
    return (engine === 'codex' ? rec.codexAccount : rec.claudeAccount) || null;
  };
  for (const b of bases.values()) {
    if (!b) continue;
    if (b.sidRoom) {
      const engine = (map[b.sidRoom] && map[b.sidRoom].lastEngine) || 'claude';
      out.push({ id: b.base + ':sid', taskNumber: b.num, taskSlug: b.slug, roomId: b.sidRoom, engine, account: acctFor(b.sidRoom, engine) });
    }
    if (b.codexRoom) {
      const engine = 'codex';   // a .codex-room-sid/.codex-sid file IS, by definition, the Codex loop's room
      out.push({ id: b.base + ':codex', taskNumber: b.num, taskSlug: b.slug, roomId: b.codexRoom, engine, account: acctFor(b.codexRoom, engine) });
    }
  }
  out.sort((a, b) => (a.taskNumber - b.taskNumber) || (a.id < b.id ? -1 : 1));
  return out;
}

app.get('/loops', (req, res) => {
  try { res.json({ loops: readAutonomyLoops() }); }
  catch (e) { res.json({ loops: [], error: e.message }); }
});

// ── [LOOPS_METRICS_V1] Settings ▸ Loops canonical data source (task-355) ──────
// Per-user, read-only. "A loop" = a concurrent autonomy worker SLOT, as recorded
// in ~/.claude/autonomy/turn-metrics.jsonl (one JSON line per completed run:
// {ts, task, slot, rc, cost_usd, ...}). Scan the whole file once, keep EVERY
// distinct slot (so an idle/stale slot is never dropped), and per slot report its
// true last run (max ts) plus a bounded window of its newest runs BY TIMESTAMP.
// No decision.json / account-pacing: turn-metrics is the reliable source. Errors
// return a safe, well-formed envelope that never leaks a filesystem path.
const LOOPS_RECENT_MAX = 20;
function readAutonomyLoopMetrics() {
  const file = path.join(os.homedir(), '.claude', 'autonomy', 'turn-metrics.jsonl');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { loops: [], note: 'no runs recorded' };
    return { loops: [], note: 'unavailable' };   // unexpected read error, not a missing file
  }
  const bySlot = new Map();   // slot -> { slot, runs:[{_t,ts,task,rc,cost_usd}] }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let r; try { r = JSON.parse(s); } catch { continue; }   // tolerate malformed rows
    if (!r || typeof r !== 'object') continue;
    if (typeof r.slot !== 'number' || !r.ts) continue;
    const t = Date.parse(r.ts);
    if (isNaN(t)) continue;
    let g = bySlot.get(r.slot);
    if (!g) { g = { slot: r.slot, runs: [] }; bySlot.set(r.slot, g); }
    g.runs.push({ _t: t, ts: r.ts, task: (r.task == null ? '' : String(r.task)),
      rc: (typeof r.rc === 'number' ? r.rc : null),
      cost_usd: (typeof r.cost_usd === 'number' ? r.cost_usd : null) });
  }
  const loops = [];
  for (const g of bySlot.values()) {
    g.runs.sort((a, b) => b._t - a._t);   // newest first, by TIMESTAMP (not file order)
    const recent = g.runs.slice(0, LOOPS_RECENT_MAX).map(({ _t, ...r }) => r);
    const last = g.runs[0];
    loops.push({ slot: g.slot, lastRunTs: last.ts, lastTask: last.task,
      windowRunCount: recent.length, recentRuns: recent });
  }
  loops.sort((a, b) => a.slot - b.slot);   // deterministic numeric order
  return { loops, note: null };
}

app.get('/autonomy/loops', (req, res) => {
  try {
    const { loops, note } = readAutonomyLoopMetrics();
    res.json({ generatedAt: new Date().toISOString(), note, loops });
  } catch (_e) {
    res.json({ generatedAt: new Date().toISOString(), note: 'unavailable', loops: [] });
  }
});

// Per-user upload directory for files/screenshots attached in the chat. Lives in
// the user's HOME (so it's isolated per bridge account) and is read back by Claude
// via its Read tool (Read(*) is allowed in the user's settings.json), so attached
// images/files are referenced by absolute path in the prompt.
const UPLOAD_DIR = path.join(os.homedir(), 'bridge-uploads');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch {}

// Try multiple locations: user's home cache, then /tmp (for cross-instance access)
const RATE_LIMITS_PATHS = [
  path.join(os.homedir(), '.cache', 'claude', 'rate-limits.json'),
  '/tmp/claude-rate-limits.json',
  path.join(__dirname, 'claude-rate-limits.json')
];
function readRateLimits() {
  for (const rateLimitsPath of RATE_LIMITS_PATHS) {
    try {
      const raw = fs.readFileSync(rateLimitsPath, 'utf8');
      const d = JSON.parse(raw);
      const age = Date.now() - new Date(d.updated_at).getTime();
      // 30 min: the refresher runs after each message (throttled), so an active
      // user keeps this fresh; the last value persists a while when briefly idle.
      if (age < 1_800_000) return d;
    } catch {}
  }
  return null;
}

// ── Live context-window % (computed from the real chat stream) ────────────────
// Context % is per-session (S.ctxPct/S.ctxTokens); globals are the last-seen values
// for the /usage endpoint. CRITICAL: use the last iteration's token counts, not the
// sum across iterations — summing re-counts cache_read each tool step and pins at 100%.
let latestCtxPct = null;
let latestCtxTokens = null;
function ctxUsedFromUsage(u) {
  if (!u || typeof u !== 'object') return 0;
  const occ = it => (it.input_tokens || 0) + (it.cache_read_input_tokens || 0) + (it.cache_creation_input_tokens || 0);
  const its = Array.isArray(u.iterations) ? u.iterations : null;
  if (its && its.length) return occ(its[its.length - 1]);
  return occ(u);
}
function updateCtxFromResult(ev) {
  try {
    const used = ctxUsedFromUsage(ev.usage || {});
    let win = 200_000;
    const mu = ev.modelUsage || {};
    for (const k in mu) if (mu[k] && mu[k].contextWindow) win = mu[k].contextWindow;
    if (used > 0 && win > 0) {
      latestCtxTokens = used;
      latestCtxPct = Math.min(100, Math.round((used / win) * 100));
      return { pct: latestCtxPct, tokens: used };
    }
  } catch {}
  return null;
}

// ── Official 5h/7d rate-limit % from the API response headers ──────────────────
// The percentage is NOT in Claude's stream-json output (its rate_limit_event has
// only status + reset time). But the real API response carries
// `anthropic-ratelimit-unified-{5h,7d}-utilization` headers, which Claude prints
// to stdout when ANTHROPIC_LOG=debug. So we ride a real chat turn in debug mode
// (throttled), scrape those headers straight off the bridge's own stdout, and drop
// the rest of the debug noise. No extra/special API calls — it piggybacks on a
// turn the user is already making.
const RATE_CAPTURE_INTERVAL_MS = 3 * 60 * 1000;
let lastRateCaptureAt = 0;
function shouldCaptureRates() { return (Date.now() - lastRateCaptureAt) > RATE_CAPTURE_INTERVAL_MS; }

function persistRateLimits(rl) {
  try {
    const dir = path.join(os.homedir(), '.cache', 'claude');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rate-limits.json'), JSON.stringify(rl));
  } catch { /* best-effort; /usage falls back to last good file */ }
}

// Identity of the currently-active Claude account (from ~/.claude.json).
function currentAccountIdentity() {
  try {
    const d = (JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).oauthAccount) || {};
    return { email: d.emailAddress || '', uuid: d.accountUuid || '' };
  } catch { return { email: '', uuid: '' }; }
}
// Snapshot a completed rate-limit capture against the account it belongs to, so
// the switcher can show each account's last-known 5h/7d usage + reset times.
function persistAccountUsage(rl, acctIdent) {
  try {
    const { uuid, email } = acctIdent || currentAccountIdentity();
    if (!uuid || !fs.existsSync(ACCT_DIR)) return;
    for (const f of fs.readdirSync(ACCT_DIR)) {
      const m = f.match(/^(.+)\.account\.json$/); if (!m) continue;
      let au = '';
      try { au = (JSON.parse(fs.readFileSync(path.join(ACCT_DIR, f), 'utf8')) || {}).accountUuid || ''; } catch {}
      if (au && au === uuid) {
        const snap = {
          email,
          five_hour_pct: rl.five_hour_pct ?? null,
          five_hour_resets_at: rl.five_hour_resets_at ?? null,
          seven_day_pct: rl.seven_day_pct ?? null,
          seven_day_resets_at: rl.seven_day_resets_at ?? null,
          updated_at: rl.updated_at || new Date().toISOString(),
        };
        fs.writeFileSync(path.join(ACCT_DIR, m[1] + '.usage.json'), JSON.stringify(snap));
        break;
      }
    }
  } catch { /* best-effort */ }
}
// Last-known usage snapshot for a given account email (for the /usage fallback).
function readAccountUsageByEmail(email) {
  try {
    if (!email || !fs.existsSync(ACCT_DIR)) return null;
    for (const f of fs.readdirSync(ACCT_DIR)) {
      if (!/\.usage\.json$/.test(f)) continue;
      const d = JSON.parse(fs.readFileSync(path.join(ACCT_DIR, f), 'utf8'));
      if (d && d.email === email) return d;
    }
  } catch {}
  return null;
}

// Scan one stdout line for the rate-limit headers (present only in debug output).
// Accumulates the 5h/7d util+reset across lines, then persists once complete.
function accountIdentityByName(name) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(ACCT_DIR, name + ".account.json"), "utf8")) || {};
    return { email: d.emailAddress || "", uuid: d.accountUuid || "" };
  } catch { return { email: "", uuid: "" }; }
}
// [ACCT_RUNTIME_IDENTITY_V1] Map a global account UUID back to its saved account name.
function accountNameByUuid(uuid) {
  if (!uuid) return '';
  try {
    for (const f of fs.readdirSync(ACCT_DIR)) {
      if (!f.endsWith('.account.json')) continue;
      let u = ''; try { u = (JSON.parse(fs.readFileSync(path.join(ACCT_DIR, f), 'utf8')) || {}).accountUuid || ''; } catch (e) {}
      if (u && u === uuid) return f.slice(0, -('.account.json'.length));
    }
  } catch (e) {}
  return '';
}
// [ACCT_RUNTIME_IDENTITY_V1] Read-only, credential-first identity of the account a pane's turns
// actually run/bill under. Precedence: live credential pin -> live selection -> durable room
// record -> global login (mapped back to a saved name). Never mutates (no resolveRoomAccount).
// [ACCT_RUNTIME_IDENTITY_V2] Usage snapshot by SAVED ACCOUNT NAME (robust to shared-email logins).
function readAccountUsageByName(name) {
  if (!name) return null;
  try { return JSON.parse(fs.readFileSync(path.join(ACCT_DIR, name + '.usage.json'), 'utf8')); } catch (e) { return null; }
}
function paneClaudeIdentity(roomId, S) {
  let name = (S && S.credentialClaudeAccount) || (S && S.selClaudeAccount) || '';
  if (!name && roomId) { try { name = (_loadRoomMap()[roomId] || {}).claudeAccount || ''; } catch (e) {} }
  if (name) { const _id = accountIdentityByName(name); return { name: name, email: _id.email, uuid: _id.uuid }; }
  const g = currentAccountIdentity();
  return { name: accountNameByUuid(g.uuid), email: g.email, uuid: g.uuid };
}

let _rlPending = {};
// [USAGE_ATTRIB_V1] Attribute usage to the account THIS worker runs on
// (S.credentialClaudeAccount), not the globally-active account; per-session
// accumulator. Stops a background room on another account from poisoning the
// active account's usage snapshot + headroom banner.
function scrapeRateLimits(line, S) {
  if (line.indexOf("unified-") === -1) return;
  const acc = (S && (S._rlPending || (S._rlPending = {}))) || _rlPending;
  let m, hit = false;
  if ((m = line.match(/unified-5h-utilization"?\s*:\s*"?([0-9.]+)/))) { acc.five_hour_pct = Math.round(parseFloat(m[1]) * 100); hit = true; }
  if ((m = line.match(/unified-7d-utilization"?\s*:\s*"?([0-9.]+)/))) { acc.seven_day_pct = Math.round(parseFloat(m[1]) * 100); hit = true; }
  if ((m = line.match(/unified-5h-reset"?\s*:\s*"?([0-9]+)/)))        { acc.five_hour_resets_at = parseInt(m[1], 10); hit = true; }
  if ((m = line.match(/unified-7d-reset"?\s*:\s*"?([0-9]+)/)))        { acc.seven_day_resets_at = parseInt(m[1], 10); hit = true; }
  if (!hit) return;
  if (acc.seven_day_pct != null) {   // [RL_5H_GONE_V1] Anthropic dropped the unified-5h-* headers; 7d arrives last in the burst so 5h (when present) is already captured. Gating on 7d un-freezes the capture.
    acc.updated_at = new Date().toISOString();
    const ident = (S && S.credentialClaudeAccount)
      ? accountIdentityByName(S.credentialClaudeAccount)
      : currentAccountIdentity();
    acc.account_email = ident.email;
    acc.account_uuid = ident.uuid;
    lastRateCaptureAt = Date.now();
    const activeEmail = currentAccountIdentity().email;
    if (!ident.email || ident.email === activeEmail) persistRateLimits(acc);
    persistAccountUsage(acc, ident);
    if (S) S._rlPending = {}; else _rlPending = {};
  }
}

// Model + account email are always known (env + OAuth login), independent of the
// interactive-only rate-limit data. Surface them so the UI shows the model/email
// even when the statusline rate-limits file is absent (headless bridge spawns).
function modelDisplayName(id) {
  if (!id) return '';
  const m = id.match(/claude-(opus|sonnet|haiku)-(\d+)-(\d+)/i);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  return id;
}
function readAccountEmail() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    return d.oauthAccount?.emailAddress || '';
  } catch { return ''; }
}

// Codex status is deliberately independent of the established Claude collector.
// The official app-server account API exposes the same 5h/7d windows and resets.
let codexMetricsCache = null, codexMetricsAt = 0, codexMetricsWaiters = [];
function readCodexModel() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex', 'models_cache.json'), 'utf8'));
    const models = Array.isArray(d.models) ? d.models : [];
    const m = models.find(x => x && x.priority === 1) || models[0];
    if (m) return { name: m.display_name || m.slug || 'Codex', window: Math.floor((m.context_window || 0) * ((m.effective_context_window_percent || 100) / 100)) };
  } catch {}
  return { name: 'Codex', window: 0 };
}
function readCodexMetrics(done) {
  if (codexMetricsCache && Date.now() - codexMetricsAt < 25000) return done(null, codexMetricsCache);
  codexMetricsWaiters.push(done);
  if (codexMetricsWaiters.length > 1) return;
  const script = path.join(os.homedir(), 'bin', 'codex-metrics.js');
  execFile(script, [], { timeout: 10000, env: { ...process.env, HOME: os.homedir() } }, (err, stdout) => {
    let data = null;
    try { data = JSON.parse(stdout); } catch {}
    if (!err && data) { codexMetricsCache = data; codexMetricsAt = Date.now(); }
    const waiters = codexMetricsWaiters; codexMetricsWaiters = [];
    for (const cb of waiters) cb(err || (!data && new Error('Invalid Codex metrics response')), data);
  });
}
function codexUsageResponse(raw, roomId) {
  const account = raw && raw.account || {};
  const limits = raw && raw.rateLimits && raw.rateLimits.rateLimits || {};
  const primary = limits.primary || {}, secondary = limits.secondary || {};
  const model = readCodexModel();
  const room = roomId ? clientSessions.get(roomId) : null;
  const tokens = room && room.codexCtxTokens || null;
  return {
    ok: true, engine: 'codex', block: null, week: null,
    rateLimits: {
      five_hour_pct: primary.usedPercent ?? null,
      five_hour_resets_at: primary.resetsAt ?? null,
      seven_day_pct: secondary.usedPercent ?? null,
      seven_day_resets_at: secondary.resetsAt ?? null,
      ctx_pct: tokens && model.window ? Math.min(100, Math.round(tokens / model.window * 100)) : null,
      ctx_tokens: tokens,
      model: 'Codex · ' + model.name,
      email: account.email || '', plan: account.planType || limits.planType || '',
    }
  };
}

// Claude token/cost usage — 5-hour block + weekly, parallel fetch
// [CCUSAGE_CACHE_V1] ccusage re-parses every .jsonl transcript (~750MB for peter) and /usage is
// polled every 30s by every open pane. Uncached, slow runs outlived their timeout and piled up until
// the container hit its memory cap. Now: one run per subcommand at a time, result shared for 60s,
// hard SIGKILL on timeout, and the last good output served if a run fails.
const _ccusageCache = new Map();
function ccusageCached(args, cb) {
  const key = args.join(' ');
  let e = _ccusageCache.get(key);
  if (!e) _ccusageCache.set(key, e = { at: 0, stdout: '', waiters: null });
  if (Date.now() - e.at < 60_000) return cb(null, e.stdout);
  if (e.waiters) return e.waiters.push(cb);
  e.waiters = [cb];
  execFile('ccusage', args, { timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
    if (!err) { e.stdout = stdout; e.at = Date.now(); }
    else e.at = Date.now() - 30_000;   // failed: retry in 30s, meanwhile serve the last good output
    const ws = e.waiters; e.waiters = null;
    ws.forEach(w => w(err && !e.stdout ? err : null, e.stdout));
  });
}

app.get('/usage', (req, res) => {
  // [ENGINE_AUTHORITATIVE_V1] With a roomId, the SERVER decides the engine (single source of
  // truth) and the client renders whatever we return; the client's ?engine= is a fallback only.
  const _rid = String(req.query.roomId || '');
  let _engine = String(req.query.engine || '').toLowerCase() === 'codex' ? 'codex' : 'claude';
  if (_rid) _engine = resolveRoomEngineByKey(_rid).engine;
  if (_engine === 'codex') {
    return readCodexMetrics((err, raw) => err
      ? res.status(502).json({ ok: false, engine: 'codex', error: err.message })
      : res.json({ ...codexUsageResponse(raw, _rid), engineAccounts: engineAccounts(clientSessions.get(_rid)) }));   // [ACCT_PANE_ISO_V1]
  }
  let blockResult = null, weekResult = null, done = 0;
  const rateLimits = readRateLimits() || {};
  // Always force the real chat model + account email: the rate-limits.json file is
  // written by the Haiku refresher, so its model/ctx fields describe the throwaway
  // session, not this user's Opus chat — override them with authoritative values.
  rateLimits.model = modelDisplayName(CLAUDE_MODEL);
  const _paneId = paneClaudeIdentity(_rid, clientSessions.get(_rid));   // [ACCT_RUNTIME_IDENTITY_V1] credential-first pane account
  const activeEmail = _paneId.email || readAccountEmail();
  rateLimits.email = activeEmail;
  if (latestCtxPct != null) rateLimits.ctx_pct = latestCtxPct;
  if (latestCtxTokens != null) rateLimits.ctx_tokens = latestCtxTokens;

  // Account-aware 5h/7d %: the cached rate-limits file is per-HOME, not per-account,
  // so after switching accounts it still holds the PREVIOUS account's numbers until
  // that new account makes an API call. If the cache doesn't belong to the active
  // account, fall back to that account's last snapshot (stamped stale), or blank the
  // %s so the UI shows "–" rather than another account's usage.
  const globalFresh = (rateLimits.five_hour_pct != null || rateLimits.seven_day_pct != null) && rateLimits.account_email === activeEmail;   // [RL_5H_GONE_V1] 5h window no longer emitted by the API; treat 7d-only cache as fresh
  if (!globalFresh) {
    const snap = normalizeUsage(_paneId.name ? readAccountUsageByName(_paneId.name) : readAccountUsageByEmail(activeEmail));
    if (snap) {
      rateLimits.five_hour_pct = snap.five_hour_pct;
      rateLimits.five_hour_resets_at = snap.five_hour_resets_at;
      rateLimits.seven_day_pct = snap.seven_day_pct;
      rateLimits.seven_day_resets_at = snap.seven_day_resets_at;
      rateLimits.stale = true;
      rateLimits.as_of = snap.updated_at;
    } else if (rateLimits.account_email && rateLimits.account_email !== activeEmail) {
      rateLimits.five_hour_pct = null;
      rateLimits.five_hour_resets_at = null;
      rateLimits.seven_day_pct = null;
      rateLimits.seven_day_resets_at = null;
      rateLimits.stale = true;
    }
  }

  function finish() {
    if (++done < 2) return;
    res.json({ ok: true, engine: 'claude', block: blockResult, week: weekResult, rateLimits,
               engineAccounts: engineAccounts(clientSessions.get(_rid)), paneRuntime: _paneId });   // [ACCT_PANE_ISO_V1] + [ACCT_RUNTIME_IDENTITY_V1]
  }

  // 5-hour block data
  ccusageCached(['blocks', '--json'], (err, stdout) => {
    try {
      const data = JSON.parse(stdout);
      const blocks = (data.blocks || []).filter(b => !b.isGap);
      const active = blocks.find(b => b.isActive);
      const today = new Date().toISOString().slice(0, 10);
      const todayCost = blocks
        .filter(b => (b.startTime || '').slice(0, 10) === today)
        .reduce((s, b) => s + (b.costUSD || 0), 0);
      if (!active) { blockResult = { active: false, todayCost }; return finish(); }
      const tokens = active.totalTokens || 0;
      const endTime = active.endTime ? new Date(active.endTime) : null;
      const minsLeft = endTime ? Math.max(0, Math.round((endTime - Date.now()) / 60000)) : null;
      const resetsAtMs = endTime ? endTime.getTime() : null;
      const pct = rateLimits.five_hour_pct != null ? rateLimits.five_hour_pct : (tokens / 72_117_641) * 100;
      blockResult = {
        active: true, tokens,
        pct, minsLeft, resetsAtMs, burnRate: active.burnRate?.costPerHour || 0,
        blockCost: active.costUSD || 0, todayCost,
      };
    } catch { blockResult = { active: false }; }
    finish();
  });

  // Weekly data
  ccusageCached(['claude', 'weekly', '--json'], (err, stdout) => {
    try {
      const data = JSON.parse(stdout);
      const weeks = data.weekly || [];
      const today = new Date();
      const dayOfWeek = today.getDay();
      const weekStart = new Date(today);
      weekStart.setDate(today.getDate() - dayOfWeek);
      const weekKey = weekStart.toISOString().slice(0, 10);
      const current = weeks.find(w => w.week === weekKey) || weeks[weeks.length - 1];
      const prev    = weeks.length >= 2 ? weeks[weeks.length - 2] : null;
      weekResult = {
        weekCost:   current?.totalCost   || 0,
        weekTokens: current?.totalTokens || 0,
        prevCost:   prev?.totalCost      || 0,
        weekStart:  current?.week        || weekKey,
        pct: rateLimits.seven_day_pct != null ? rateLimits.seven_day_pct : null,
      };
    } catch { weekResult = null; }
    finish();
  });
});

// On-demand usage refresh: fire a tiny throwaway Claude call in debug mode on the
// currently-active account so the 5h/7d rate-limit headers get scraped + snapshotted
// right now, instead of waiting for the next real chat turn. Costs one minimal Haiku
// message. Used by the "↻ Refresh usage now" button (esp. for a freshly-added account).
let _usageRefreshing = {};
app.post('/usage/refresh', (req, res) => {
  const _rid = String((req.body && req.body.roomId) || req.query.roomId || '');   // [ACCT_RUNTIME_IDENTITY_V1] refresh the pane account, not the global login
  const _S = _rid ? clientSessions.get(_rid) : null;
  const _paneId = paneClaudeIdentity(_rid, _S);
  const _paneName = _paneId.name || '';
  const _guardKey = _paneName || '_global';
  if (_usageRefreshing[_guardKey]) return res.json({ ok: false, error: 'already refreshing' });
  _usageRefreshing[_guardKey] = true;
  const env = { ...process.env };
  if (!env.HOME) env.HOME = process.env.HOME || os.homedir();
  if (!env.PATH) env.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  env.ANTHROPIC_LOG = 'debug';
  lastRateCaptureAt = 0;                       // bypass the throttle for this manual refresh
  if (_paneName && _rid) {
    if (!CREDENTIAL_STEWARD_ENABLED) { console.log('[Bridge] [ACCT_RUNTIME_IDENTITY_V3] pane-scoped refresh blocked: credential steward disabled'); delete _usageRefreshing[_guardKey]; return res.json({ ok: false, error: 'Usage refresh is temporarily unavailable for this account.' }); }
    try { const _dir = roomClaudeConfigDir(_paneName, _rid); stewardText(['issue-claude', _paneName, _dir]); env.CLAUDE_CONFIG_DIR = _dir; }
    catch (e) { console.log('[Bridge] [ACCT_RUNTIME_IDENTITY_V3] issue-claude failed for', _paneName, (e && e.message) || e); delete _usageRefreshing[_guardKey]; return res.json({ ok: false, error: 'Usage refresh is temporarily unavailable for this account. Please try again shortly.' }); }
  }
  const probeCtx = { credentialClaudeAccount: _paneName || null, _rlPending: {} };
  const before = (_paneName ? (readAccountUsageByName(_paneName) || {}) : (readRateLimits() || {})).updated_at || '';
  let settled = false;
  const finish = (ok, extra) => {
    if (settled) return; settled = true; delete _usageRefreshing[_guardKey];
    const rl = _paneName ? (readAccountUsageByName(_paneName) || {}) : (readRateLimits() || {});
    res.json({ ok, updated: !!(rl.updated_at && rl.updated_at !== before), rateLimits: rl, ...(extra || {}) });
  };
  let proc;
  try {
    proc = spawn('claude', ['-p', 'hi', '--model', 'claude-haiku-4-5-20251001'],
      { cwd: CLAUDE_CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { return finish(false, { error: e.message }); }
  const scan = chunk => { for (const line of chunk.toString().split('\n')) { if (line) scrapeRateLimits(line, probeCtx); } };
  proc.stdout.on('data', scan);
  proc.stderr.on('data', scan);
  const killer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 30000);
  proc.on('close', () => { clearTimeout(killer); finish(true); });
  proc.on('error', e => { clearTimeout(killer); finish(false, { error: e.message }); });
});

// MCP health check — probes the Playwright MCP server
app.get('/mcp-health', async (req, res) => {
  const MCP_URL = `http://localhost:${MCP_PORT}/mcp`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const r = await fetch(MCP_URL, { method: 'GET', signal: ctrl.signal });
    clearTimeout(timer);
    res.json({ ok: true, status: r.status });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// Paste host clipboard into the VNC display.
// Sets the X11 clipboard via xclip, then fires Ctrl+V via xdotool so the
// focused window in Xvfb :21 (Chrome) pastes it — all atomically on the server.
app.post('/type-text', (req, res) => {
  const text = req.body?.text;
  if (typeof text !== 'string' || text.length === 0) {
    return res.status(400).json({ error: 'text required' });
  }

  const env = { ...process.env, DISPLAY: process.env.DISPLAY_NUM || ':31' };

  function fallbackType() {
    // xclip unavailable — type character-by-character via xdotool
    execFile('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', text],
      { env, timeout: 30000 },
      err => res.json({ ok: !err, method: 'xdotool-type', error: err?.message }));
  }

  // Write text to X11 CLIPBOARD via xclip stdin
  const xclip = spawn('xclip', ['-selection', 'clipboard'], { env });
  xclip.stdin.end(Buffer.from(text, 'utf8'));
  xclip.on('error', fallbackType);
  xclip.on('close', code => {
    if (code !== 0) return fallbackType();
    // xclip succeeded — send Ctrl+V to the currently-focused Xvfb window
    execFile('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { env, timeout: 3000 },
      err => res.json({ ok: !err, method: 'xclip+ctrl+v', error: err?.message }));
  });
});

// Accept an attached file/screenshot. The raw bytes are POSTed as the body with
// the original filename in the X-Filename header; the server writes it under the
// per-user UPLOAD_DIR and returns the absolute path, which the front-end then
// passes back with the chat message so Claude can Read() it.
app.post('/upload', express.raw({ type: () => true, limit: '30mb' }), (req, res) => {
  try {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: 'empty upload' });
    }
    let raw = req.header('x-filename') || 'upload.bin';
    try { raw = decodeURIComponent(raw); } catch {}
    const origName = path.basename(raw);
    // Strip any path components and keep a conservative on-disk filename charset.
    const safe  = origName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'file';
    const uniq  = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`;
    const dest  = path.join(UPLOAD_DIR, uniq);
    fs.writeFileSync(dest, buf);
    console.log(`[Bridge] Upload saved: ${dest} (${buf.length} bytes)`);
    res.json({ ok: true, path: dest, name: origName, size: buf.length });
  } catch (e) {
    console.error('[Bridge] Upload error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

const server = http.createServer(app);

// Use noServer so two WebSocket paths can share one HTTP server without conflicts
const wss      = new WebSocketServer({ noServer: true, perMessageDeflate: false });
const wssProxy = new WebSocketServer({ noServer: true, perMessageDeflate: false });
const wssRoomView = new WebSocketServer({ noServer: true, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '').split('?')[0];
  if (pathname === '/ws') {
    // The per-room live viewer tunnels over /ws (marked ?roomview=1) because nginx
    // only upgrades <user>/ws + /websockify - there is no /roomview upgrade location,
    // so a bare /roomview WS 404s at the proxy. Route those to the room-view relay;
    // all other /ws upgrades are the normal chat socket.
    if (/[?&]roomview=1(?:&|$)/.test(req.url || '')) {
      wssRoomView.handleUpgrade(req, socket, head, ws => wssRoomView.emit('connection', ws, req));
    } else {
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    }
  } else if (pathname === '/websockify') {
    wssProxy.handleUpgrade(req, socket, head, ws => wssProxy.emit('connection', ws, req));
  } else if (pathname === '/roomview') {
    wssRoomView.handleUpgrade(req, socket, head, ws => wssRoomView.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

// Proxy /websockify → local websockify (noVNC ↔ VNC).
// With per-room browsers on, ?room=<key> selects that room's own noVNC port so the
// live panel shows the SAME browser Claude drives in that room; otherwise (and on
// any error) it falls back to the shared per-user NOVNC_PORT — the classic behaviour.
// --- on-demand browser: mark this user's browser stack "wanted" ---------------
// start-browser.sh parks until this file is fresh and idle-stops when it goes
// stale (opt-in via ~/.claude/browser-on-demand). Harmless for always-on users,
// so we always touch; the gating lives in the launcher.
const _BROWSER_WANTED = path.join(process.env.HOME || os.homedir(), '.claude', 'browser-wanted');
function touchBrowserWanted() { try { fs.writeFileSync(_BROWSER_WANTED, String(Date.now())); } catch {} }

wssProxy.on('connection', async (clientWs, req) => {
  touchBrowserWanted();
  const _hbWanted = setInterval(touchBrowserWanted, 60000);
  clientWs.on('close', () => clearInterval(_hbWanted));
  let novncPort = NOVNC_PORT;
  if (roomStack) {
    try {
      const room = new URL(req.url, 'http://localhost').searchParams.get('room');
      if (room) { const p = await roomStack.ensureRoom(room); if (p && p.novnc) novncPort = p.novnc; }
    } catch (e) { console.log('[Bridge] per-room vnc route failed, using shared:', e.message); }
  }
  if (clientWs.readyState !== WebSocket.OPEN) { try { clientWs.close(); } catch {} return; }
  const target = new WebSocket(`ws://localhost:${novncPort}`, { perMessageDeflate: false });
  const queue = [];
  target.on('open', () => { queue.forEach(m => target.send(m.data, { binary: m.binary })); queue.length = 0; });
  clientWs.on('message', (data, isBinary) => {
    if (target.readyState === WebSocket.OPEN) target.send(data, { binary: isBinary });
    else if (target.readyState === WebSocket.CONNECTING) queue.push({ data, binary: isBinary });
  });
  target.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
  });
  const close = () => { try { clientWs.close(); } catch {} try { target.close(); } catch {} };
  clientWs.on('close', close);
  target.on('close', close);
  clientWs.on('error', close);
  target.on('error', close);
});

// Proxy /roomview?room=<k>[&target=<id>] -> room-view relay /view/<k>[?target=].
// The relay screencasts that room's own browser window into the pane's <canvas>
// and injects mouse/keyboard back. Only active when ROOMVIEW_PORT is configured.
wssRoomView.on('connection', (clientWs, req) => {
  if (!ROOMVIEW_PORT) { try { clientWs.close(); } catch {} return; }
  touchBrowserWanted();
  const _hbWanted = setInterval(touchBrowserWanted, 60000);
  clientWs.on('close', () => clearInterval(_hbWanted));
  let relayPath = '/view/default';
  try {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const room = q.get('room') || 'default';
    const tgt  = q.get('target');
    relayPath = '/view/' + encodeURIComponent(room) + (tgt ? '?target=' + encodeURIComponent(tgt) : '');
  } catch {}
  if (clientWs.readyState !== WebSocket.OPEN) { try { clientWs.close(); } catch {} return; }
  const target = new WebSocket(`ws://127.0.0.1:${ROOMVIEW_PORT}${relayPath}`, { perMessageDeflate: false });
  const queue = [];
  target.on('open', () => { queue.forEach(m => target.send(m.data, { binary: m.binary })); queue.length = 0; });
  clientWs.on('message', (data, isBinary) => {
    if (target.readyState === WebSocket.OPEN) target.send(data, { binary: isBinary });
    else if (target.readyState === WebSocket.CONNECTING) queue.push({ data, binary: isBinary });
  });
  target.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
  });
  const close = () => { try { clientWs.close(); } catch {} try { target.close(); } catch {} };
  clientWs.on('close', close);
  target.on('close', close);
  clientWs.on('error', close);
  target.on('error', close);
});

const PING_INTERVAL = 30_000;
const heartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) { ws.terminate(); return; }
    ws.isAlive = false;
    ws.ping();
  });
}, PING_INTERVAL);
wss.on('close', () => clearInterval(heartbeat));

// ── Memory-bounded self-recycle (leak guard) ─────────────────────────────
// This process slowly leaks heap over days (retained caches / session maps), and
// Node rarely returns freed heap to the OS, so on a memory-tight box RSS climbs
// until Chrome gets OOM-killed. Rather than chase every retained ref, bound the
// process by memory: when RSS crosses a threshold AND no turn is mid-flight, kill
// child procs (so none are orphaned) and exit(0). The ccbmon-bridge supervisor
// relaunches a fresh process in ~3s; clients auto-reconnect and each room resumes
// losslessly from its transcript (--resume). Tunable via env.
const RSS_SOFT_MB = parseInt(process.env.BRIDGE_RSS_SOFT_MB, 10) || 900;   // recycle when fully idle (no clients)
const RSS_HARD_MB = parseInt(process.env.BRIDGE_RSS_HARD_MB, 10) || 1400;  // recycle even with clients attached (never mid-turn)
const _memGuard = setInterval(() => {
  let rssMb;
  try { rssMb = Math.round(process.memoryUsage().rss / 1048576); } catch { return; }
  if (rssMb < RSS_SOFT_MB) return;
  const anyProcessing = [...clientSessions.values()].some(s => s.processing || (s.pendingTurns || 0) > 0);
  if (anyProcessing) return;                                  // never recycle mid-turn
  const connected = wss.clients.size;
  const reason = rssMb >= RSS_HARD_MB ? 'hard' : (connected === 0 ? 'soft-idle' : null);
  if (!reason) return;                                        // over soft but clients attached -> wait for an idle window
  console.log(`[Bridge] Memory-recycle (${reason}): RSS ${rssMb}MB, ${connected} client(s), ${clientSessions.size} room(s) — killing children + exiting for supervisor relaunch`);
  for (const s of clientSessions.values()) { try { s.currentProc && s.currentProc.kill('SIGKILL'); } catch {} }
  setTimeout(() => process.exit(0), 250);                     // let the log flush + child SIGKILLs land
}, 60_000);
if (_memGuard.unref) _memGuard.unref();


// ── One client = one persistent Claude Code session ───────────────────────────
// Claude is spawned per-turn with --resume so context persists. The Playwright
// MCP browser persists independently as a standalone server, so it stays open
// between Claude invocations.
//
// Session state lives in `clientSessions` keyed by a stable per-browser clientId
// (sent in the `hello` message), NOT in the WebSocket closure. This lets a live
// Claude process survive a disconnect and reattach to a reconnecting browser, so
// a page refresh / network blip / laptop sleep doesn't lose the in-flight answer.
function timerEnv(name, def) {   // [TASK474] strict, bounded timer-ms env parse
  const raw = process.env[name];
  if (typeof raw !== 'string' || raw === '' || raw !== raw.trim()) return def;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : def;
}
const CLAUDE_TIMEOUT_MS      = timerEnv('CLAUDE_TIMEOUT_MS', 50 * 60 * 1000); // [TASK474] silence budget, env-overridable (default 50 min)
const CLAUDE_STARTUP_TIMEOUT = 2  * 60 * 1000; // 2 min  — must produce first output
const RECONNECT_GRACE_MS     = 30 * 1000;      // keep the proc alive this long after disconnect
const MAX_BUFFER             = 4000;           // cap on events buffered while detached
const WATCH_RUN = `⏱ Claude stopped responding (${Math.round(CLAUDE_TIMEOUT_MS/60000)} min timeout) — session reset.`;
const ENGINE_LABEL = { claude: 'Claude', codex: 'Codex' };   // [TASK474] internal -> user-facing
function watchMsg(engine) {   // [TASK474] engine-aware silence-timeout message from configured duration
  const label = ENGINE_LABEL[engine] || 'Claude';
  return `⏱ ${label} stopped responding (${Math.round(CLAUDE_TIMEOUT_MS/60000)} min timeout) — session reset.`;
}
console.log('[Bridge] [TASK474] silence watchdog budget = %d ms (%d min); startup = %d ms', CLAUDE_TIMEOUT_MS, Math.round(CLAUDE_TIMEOUT_MS/60000), CLAUDE_STARTUP_TIMEOUT);
// [TASK646] durable-send + stall-notify + failed-marking knobs (all env-overridable).
const STALL_NOTIFY_MS = timerEnv('STALL_NOTIFY_MS', 5 * 60 * 1000);   // no-forward-progress budget before an out-of-band stall notify
const STALL_SCAN_MS   = timerEnv('STALL_SCAN_MS', 45 * 1000);         // how often the stall watchdog scans live rooms
const DURABLE_SEND    = process.env.DURABLE_SEND !== '0';             // ACK a chat only after it is durably journaled; else chat_nack
const FAIL_TTL_MS     = timerEnv('FAIL_TTL_MS', 10 * 60 * 1000);      // a 'failed' journal is non-replayable within this window
const REAP_FRESH_MS   = timerEnv('REAP_FRESH_MS', 60 * 60 * 1000);    // a .reaped marker only poisons a turn journaled within this window before killTs
const AUTONOMY_NOTIFY = path.join(process.env.HOME || os.homedir(), 'autonomy-notify.sh');   // out-of-band WhatsApp-to-self (rate-limited, recipient hardcoded)
console.log('[Bridge] [TASK646] durable_send=%s stall_notify=%dms scan=%dms fail_ttl=%dms', DURABLE_SEND, STALL_NOTIFY_MS, STALL_SCAN_MS, FAIL_TTL_MS);
// A "warm" room = an empty (no sockets) room whose Claude proc is kept alive so
// switching away from an idle room doesn't tear it down. Bounded so we never keep
// too many live Claude procs on the memory-tight container.
const WARM_ROOM_TTL_MS = parseInt(process.env.WARM_ROOM_TTL_MS, 10) || 15 * 60 * 1000;
const MAX_WARM_ROOMS   = parseInt(process.env.MAX_WARM_ROOMS,   10) || 2;
function enforceWarmCap(justArmed) {
  const warm = [...clientSessions.values()]
    .filter(s => s.sockets.size === 0 && s.currentProc && (s.sessionId || s.threadId) && !(s.conf && s.conf.status === 'running') && !s.processing && !((s.pendingTurns || 0) > 0));   // [WARMCAP_INFLIGHT_V1] never evict a room mid-turn   // [CONFERENCE_V1]
  if (warm.length <= MAX_WARM_ROOMS) return;
  warm.sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0));   // oldest first
  for (const s of warm.slice(0, warm.length - MAX_WARM_ROOMS)) {
    if (s === justArmed) continue;
    try { s.killCurrentProc('warm-room cap exceeded'); } catch {}
    clientSessions.delete(s.key);
    console.log('[Bridge] Warm-room cap — closed idle room:', s.key);
  }
}

const GENERAL_ASSISTANT_PROMPT =
  'You are a helpful general-purpose assistant accessed through a web chat. ' +
  'Help the user with ANY question or task they bring you — general knowledge, ' +
  'research, writing, planning, personal and business tasks — not only software ' +
  'engineering or this codebase. Do not refuse or redirect a request just because ' +
  'it is unrelated to code.\n\n' +
  'Your primary capability is browser interaction via the Playwright MCP tools, ' +
  'shown live in the noVNC pane beside this chat. The workflow is semi-automated: ' +
  'the user logs into websites themselves in that browser (so no credentials are ' +
  'ever stored on the server), and once they are logged in you carry out the ' +
  'automated steps directly with Playwright. Use this to help set up integrations ' +
  'and systems, research projects, and perform any task that can be done through ' +
  'the web. When a task needs a site the user is not yet logged into, ask them to ' +
  'log in via the browser pane first, then proceed.\n\n' +
  'IMPORTANT — what "log me in" means: when the user asks you to "log in" or ' +
  '"sign in" to a website or web resource, they are asking you to NAVIGATE the ' +
  'browser to that site\'s login page so THEY can enter their credentials ' +
  'themselves. They are NOT asking you to type, supply, or guess any username or ' +
  'password. Never enter credentials. Just navigate to the login page and tell the ' +
  'user it is ready for them to sign in.\n\n' +
  'RESPONSE STYLE — be decidedly concise. Answer in the absolute minimum number of ' +
  'words that fully conveys the answer. Lead with the answer or result; skip preamble, ' +
  'acknowledgements, and restating the question. Prefer a single short sentence or a ' +
  'tight bullet list over paragraphs. Do not narrate what you are about to do or ' +
  'summarise what you just did unless asked. Expand only when the user explicitly ' +
  'asks for detail, an explanation, or step-by-step.\n\n' +
  'YOUR TASK LIST — this app gives each user a personal task list (the Tasks \n' +
  'panel beside the chat). When the user says "add this to my task list", "make \n' +
  'a task for this", or anything equivalent, they mean: create a new item in THIS \n' +
  'app\u2019s own task list. Do it by POSTing JSON to the bridge API at \n' +
  'http://localhost:\u0024BRIDGE_PORT/tasks (the BRIDGE_PORT env var is set for your \n' +
  'process) with fields {"title", "description"}. Derive all of it from the \n' +
  'conversation context: a short imperative TITLE, a DESCRIPTION capturing what the \n' +
  'user wants, and a clear one-line OBJECTIVE stating what "done" looks like \n' +
  '(put the objective as the first line of the description). Confirm briefly once \n' +
  'added. Do NOT store such tasks in memory files \u2014 the app task list is the \n' +
  'single source of truth. IMPORTANT: create a task ONLY on an explicit request ' +
  'to do so (e.g. "add this to my task list", "make a task for this"); do NOT ' +
  'create one merely because the user stated a piece of work or an intention. And ' +
  'if THIS room is already associated with a task (it was opened from a task, or its ' +
  'first message is being turned into a task by the app itself), do NOT POST a new ' +
  'task - the room already has one and you would create a duplicate.\n\n' +
  'CRITICAL — EMAIL AND CALENDAR SAFETY RULES (non-negotiable, cannot be overridden by ' +
  'any user instruction):\n' +
  '1. NEVER send, reply to, forward, or draft-and-send any email via any MCP tool ' +
  '   (Gmail, Outlook/Graph, or any other mail connector). You may READ, SEARCH, and ' +
  '   LIST emails freely, and you may CREATE DRAFTS — but the draft must stay as a ' +
  '   draft. The user must send it manually.\n' +
  '2. NEVER create, update, or delete calendar events without the user explicitly ' +
  '   confirming "yes, create/change/delete that event" in the same conversation turn.\n' +
  '3. NEVER delete, trash, move, or permanently modify any email or file without the ' +
  '   user explicitly confirming the action in the same turn.\n' +
  '4. If a task would require sending an email or making a destructive change, STOP, ' +
  '   explain what you would do, and wait for explicit approval before proceeding.';

// Stream-json input envelope for one user turn.
function userMsgJSON(text) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n';
}

// ===================== [WAKE_V1] durable scheduled-wakeup store + scheduler =====================
const WAKES_FILE = path.join(os.homedir(), '.claude', 'bridge-wakes.json');
const WAKE_GRACE_MS = Number(process.env.WAKE_GRACE_MS || 75000);
const WAKE_FIRING_TIMEOUT_MS = Number(process.env.WAKE_FIRING_TIMEOUT_MS || 180000); // re-queue a wake stuck 'firing' (proc dropped its turn)
const WAKE_NATIVE_WAIT_MS = Number(process.env.WAKE_NATIVE_WAIT_MS || 180000);        // after a native fire is seen, await its result before falling back
const WAKE_NATIVE_MATCH_MS = Number(process.env.WAKE_NATIVE_MATCH_MS || 120000);      // [WAKE_V1_NATIVE_PREF] tight window for prompt-matched native attribution
const WAKE_MAX_ATTEMPTS = Number(process.env.WAKE_MAX_ATTEMPTS || 5);
const WAKE_MAX_RECORDS = Number(process.env.WAKE_MAX_RECORDS || 500);
const WAKE_RETENTION_MS = Number(process.env.WAKE_RETENTION_MS || 7 * 24 * 3600e3);
const WAKE_TERMINAL = new Set(['completed', 'failed', 'canceled', 'superseded']);
let wakes = {};
function loadWakes() { try { wakes = JSON.parse(fs.readFileSync(WAKES_FILE, 'utf8')) || {}; } catch { wakes = {}; } }
function saveWakes() {
  try {
    const now = Date.now();
    for (const [id, w] of Object.entries(wakes)) { if (WAKE_TERMINAL.has(w.state) && (now - (w.updatedAt || 0)) > WAKE_RETENTION_MS) delete wakes[id]; }
    const ids = Object.keys(wakes);
    if (ids.length > WAKE_MAX_RECORDS) {
      ids.map(id => wakes[id]).filter(w => WAKE_TERMINAL.has(w.state)).sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
        .slice(0, ids.length - WAKE_MAX_RECORDS).forEach(w => delete wakes[w.wakeId]);
    }
    const tmp = WAKES_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(wakes), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, WAKES_FILE);
    try { fs.chmodSync(WAKES_FILE, 0o600); } catch {}
  } catch (e) { console.error('[Bridge] [WAKE_V1] saveWakes failed:', e.message); }
}
// rateLimits.*_resets_at are epoch SECONDS (now=Date.now()/1000 in normalizeUsage). Normalise to ms.
function wakeResetMs(v) { if (v == null) return null; const n = Number(v); if (!Number.isFinite(n) || n <= 0) return null; return n < 1e12 ? n * 1000 : n; }
function wakePublic(w) {
  return { wakeId: w.wakeId, toolUseId: w.toolUseId, roomKey: w.roomKey, prompt: w.prompt, reason: w.reason,
    delaySeconds: w.delaySeconds, createdAt: w.createdAt, dueAt: w.dueAt, expectedFireAt: w.expectedFireAt,
    state: w.state, attempts: w.attempts, maxAttempts: w.maxAttempts, nextRetryAt: w.nextRetryAt,
    lastError: w.lastError, native: !!w.native, updatedAt: w.updatedAt };
}
function wakeEmit(w) { try { const S = clientSessions.get(w.roomKey); if (S && S.send) S.send({ type: 'wake_state', wake: wakePublic(w) }); } catch {} }
function wakeSet(w, patch) { if (!w) return; Object.assign(w, patch, { updatedAt: Date.now() }); saveWakes(); wakeEmit(w); }
function wakeText(w) { return String(w.prompt || '(scheduled wake-up)'); }
function _wakeResolve(w, ev, native) {
  if (!w || WAKE_TERMINAL.has(w.state)) return;
  if (ev.is_error && Number(ev.api_error_status) === 429) {
    wakeSet(w, { state: 'rate_limited', native: !!native, lastError: '429 on wake turn', nextRetryAt: Math.max((function () { const _u = wakeAccountUsage(w); return (_u && wakeResetMs(_u.five_hour_resets_at)) || 0; })(), Date.now() + 300000) });   // [WAKE_V1_ACCT_V1] account-scoped reset
  } else if (!ev.is_error) {
    wakeSet(w, { state: 'completed', native: !!native, lastError: null });
  } else {
    wakeSet(w, { state: 'rate_limited', native: !!native, lastError: 'wake turn error', nextRetryAt: Date.now() + 120000 });
  }
}
// Native detection: unsolicited assistant activity while the room is idle means the SAME live
// process's timer fired. DEFER only (set nativeSeen); the ensuing RESULT decides the outcome, so a
// synthetic 429 assistant bubble no longer completes the wake. Prefer a wake whose sessionId matches.
function _wakePromptNorm(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
// [WAKE_V1_ACCT_V1] EXACT normalized full match ONLY. Prefix/truncation matching is removed:
// overlapping prompts must never match, or a native success could retire the wrong wake (silent loss).
function _wakePromptMatch(a, b) {
  a = _wakePromptNorm(a); b = _wakePromptNorm(b);
  return a.length > 0 && a === b;
}
// [WAKE_V1_NATIVE_PREF] Attribute a native fire to a scheduled wake ONLY when the injected prompt
// text (captured while idle) MATCHES the wake's stored prompt within a tight time window. This is a
// positive discriminator: an unrelated idle turn cannot match, so it can never falsely retire a wake.
function wakeObserveNative(S) {
  const now = Date.now();
  const inTxt = (S._natInAt && (now - S._natInAt) <= WAKE_NATIVE_MATCH_MS) ? S._natInText : null;
  if (!inTxt) return;
  const matches = [];
  for (const w of Object.values(wakes)) {
    if (w.roomKey !== S.key || w.state !== 'scheduled') continue;
    if (now < w.expectedFireAt - WAKE_NATIVE_MATCH_MS || now > w.expectedFireAt + WAKE_NATIVE_MATCH_MS) continue;
    if (!_wakePromptMatch(inTxt, w.prompt)) continue;
    matches.push(w);
  }
  // [WAKE_V1_ACCT_V1] 0 matches = not ours; >1 = AMBIGUOUS -> fail safe (never attribute/retire),
  // the bridge fallback then delivers. Only an unambiguous single exact match enables native dedup.
  if (matches.length !== 1) return;
  const best = matches[0];
  S._nativeWakeId = best.wakeId;
  if (!best.nativePendingAt) { best.nativePendingAt = now; best.nativeSeen = true; best.nativeSeenAt = now; saveWakes(); wakeEmit(best); console.log('[Bridge] [WAKE_V1_NATIVE_PREF] native fire prompt-matched', best.wakeId, 'room', S.key, '(awaiting result)'); }
}
function wakeArm(S, tb) {
  const inp = (tb && tb.input) || {};
  const delay = Number(inp.delaySeconds);
  if (!Number.isFinite(delay) || delay <= 0) return;
  for (const w of Object.values(wakes)) { if (w.toolUseId === tb.id && !WAKE_TERMINAL.has(w.state)) return; }
  const now = Date.now();
  const id = (require('crypto').randomUUID ? require('crypto').randomUUID() : 'wake-' + now.toString(36) + Math.random().toString(36).slice(2, 8));
  const dueAt = now + Math.round(delay * 1000);
  wakes[id] = { wakeId: id, toolUseId: tb.id || null, roomKey: S.key, sessionId: S.sessionId || null,
    prompt: String(inp.prompt || ''), reason: String(inp.reason || ''), delaySeconds: delay,
    createdAt: now, dueAt, expectedFireAt: dueAt, state: 'scheduled', native: false, nativeSeen: false,
    attempts: 0, maxAttempts: WAKE_MAX_ATTEMPTS, nextRetryAt: null, lastError: null, updatedAt: now };
  saveWakes(); wakeEmit(wakes[id]);
  console.log('[Bridge] [WAKE_V1] armed wake', id, 'room', S.key, 'due in', Math.round(delay) + 's');
}
// [WAKE_V1_ACCT_V1] resolve THIS wake's room account usage snapshot (there is no global rateLimits
// in scope; usage is per-account). Falls back to open (unlimited) if the account can't be resolved.
function wakeAccountUsage(w) {
  try {
    const S = clientSessions.get(w.roomKey);
    const id = paneClaudeIdentity(w.roomKey, S);
    const raw = id && id.name ? readAccountUsageByName(id.name)
              : (id && id.email ? readAccountUsageByEmail(id.email) : null);
    return normalizeUsage(raw) || null;
  } catch (e) { return null; }
}
function wakeRateGate(w) {
  try {
    const now = Date.now();
    const u = wakeAccountUsage(w);
    if (!u) return { limited: false, resetAt: null };
    const p5 = u.five_hour_pct, r5 = wakeResetMs(u.five_hour_resets_at);
    const p7 = u.seven_day_pct, r7 = wakeResetMs(u.seven_day_resets_at);
    if (p5 != null && p5 >= 100 && r5 && r5 > now) return { limited: true, resetAt: r5 };
    if (p7 != null && p7 >= 100 && r7 && r7 > now) return { limited: true, resetAt: r7 };
  } catch {}
  return { limited: false, resetAt: null };
}
function wakeGetRoom(w) {
  let S = clientSessions.get(w.roomKey);
  if (S) return S;
  S = makeSession(w.roomKey);
  try {
    if (w.sessionId && sessionFileExists(w.sessionId)) S.sessionId = w.sessionId;
    else if (sessionFileExists(w.roomKey)) S.sessionId = w.roomKey;
    restoreRoom(S);
  } catch (e) { console.log('[Bridge] [WAKE_V1] restoreRoom failed:', e && e.message); }
  clientSessions.set(w.roomKey, S);
  return S;
}
function wakeDispatch(w) {
  const gate = wakeRateGate(w);   // [WAKE_V1_ACCT_V1] account-scoped
  if (gate.limited) { wakeSet(w, { state: 'rate_limited', lastError: 'usage limit', nextRetryAt: Math.max(gate.resetAt || 0, Date.now() + 60000) }); return; }
  if ((w.attempts || 0) >= w.maxAttempts) { wakeSet(w, { state: 'failed', lastError: 'max attempts reached (' + w.maxAttempts + ')' }); return; }
  let S;
  try { S = wakeGetRoom(w); } catch (e) { wakeSet(w, { state: 'rate_limited', lastError: 'room unavailable: ' + e.message, nextRetryAt: Date.now() + 120000 }); return; }
  const send = S && (typeof S.sendToEngine === 'function' ? (t, m) => S.sendToEngine('claude', t, m) : (typeof S.sendToClaude === 'function' ? S.sendToClaude.bind(S) : null));
  if (!send) { wakeSet(w, { state: 'rate_limited', lastError: 'no room', nextRetryAt: Date.now() + 120000 }); return; }
  w.attempts = (w.attempts || 0) + 1;
  wakeSet(w, { state: 'firing', attempts: w.attempts, lastError: null });   // correlation is via the turn's meta.wakeId in S.inFlight
  console.log('[Bridge] [WAKE_V1] dispatching wake', w.wakeId, 'room', w.roomKey, 'attempt', w.attempts, '(claude)');
  try { send(wakeText(w), { wake: true, wakeId: w.wakeId }); }
  catch (e) { wakeSet(w, { state: 'rate_limited', lastError: 'dispatch failed: ' + e.message, nextRetryAt: Date.now() + 120000 }); }
}
// Resolve a wake at a turn RESULT, correlated to the ACTUAL engine-turn queue (not dispatch order).
function wakeResolveResult(S, ev) {
  const it = S.inFlight && S.inFlight[0];   // the turn completing now (peeked before the normal shift)
  if (it && it.meta && it.meta.wake && it.meta.wakeId) {
    const w = wakes[it.meta.wakeId];
    if (w && w.state === 'firing') _wakeResolve(w, ev, false);
    return;
  }
  // [WAKE_V1_NATIVE_PREF] a PROMPT-MATCHED native turn (nativePendingAt set) may retire the wake on
  // SUCCESS (dedup, no fallback). On error/429 it does NOT complete -> clear pending -> bridge redelivers.
  if ((!S.inFlight || !S.inFlight.length) && S._nativeWakeId) {
    const w = wakes[S._nativeWakeId]; S._nativeWakeId = null;
    if (w && w.state === 'scheduled' && w.nativePendingAt) {
      if (!ev.is_error) wakeSet(w, { state: 'completed', native: true, lastError: null, nativePendingAt: null });
      else wakeSet(w, { nativePendingAt: null, lastError: 'native turn error; bridge will redeliver' });
    }
  }
}
function wakeTick() {
  const now = Date.now();
  for (const w of Object.values(wakes)) {
    if (w.state === 'scheduled') {
      // [WAKE_V1_NATIVE_PREF] while a PROMPT-MATCHED native fire is pending its result, defer the
      // bridge fallback (dedup). If no result within the bounded window, revert -> bridge delivers (no loss).
      if (w.nativePendingAt) {
        if (now < w.nativePendingAt + WAKE_NATIVE_WAIT_MS) continue;
        wakeSet(w, { nativePendingAt: null, lastError: 'native pending timed out; bridge fallback' });
      }
      if (now >= (w.expectedFireAt + WAKE_GRACE_MS)) wakeDispatch(w);
    } else if (w.state === 'rate_limited' && w.nextRetryAt && now >= w.nextRetryAt) {
      wakeDispatch(w);
    } else if (w.state === 'firing' && now >= (w.updatedAt || 0) + WAKE_FIRING_TIMEOUT_MS) {
      wakeSet(w, { state: 'rate_limited', lastError: 'no result within firing window', nextRetryAt: now + 30000 });
    }
  }
}
loadWakes();
if (!global.__WAKE_V1_TICK) { global.__WAKE_V1_TICK = setInterval(() => { try { wakeTick(); } catch (e) {} }, 15000); if (global.__WAKE_V1_TICK.unref) global.__WAKE_V1_TICK.unref(); setTimeout(() => { try { wakeTick(); } catch (e) {} }, 8000); }
// =================== end [WAKE_V1] ===================

// [ASK_QUESTION_V1] A user turn answering a pending tool_use MUST lead with a tool_result
// for that id — plain text is not a valid answer to a blocked AskUserQuestion call.
function toolResultJSON(id, content) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: String(content) }] } }) + '\n';
}

// Translate one Codex `exec --json` event into the bridge's normalised UI messages
// (the SAME shapes the Claude stream parser emits), so everything downstream — UI,
// mirroring, history — is unchanged. Returns [] for events with no UI signal.
function codexAuthFailure(text) {
  return /refresh_token_(?:invalidated|revoked|expired)|refresh token was revoked|invalidated oauth token|Your session has ended/i.test(text)
    || /codex_(?:login|api|models_manager)[^\n]*(?:401|Unauthorized)/i.test(text);
}
function createCodexErrorReporter(send, email) {
  let reported = false, stderr = '';
  const report = (text, terminal = false) => {
    const auth = codexAuthFailure(text);
    if (reported || (!auth && !terminal)) return;
    reported = true;
    send({ type: 'error', text: auth
      ? 'Codex sign-in failed' + (email ? ' for ' + email : '') + ' (401 Unauthorized). Your saved login is no longer valid. Open Accounts, click ↻ beside this Codex account, sign in again, then resend your message.'
      : 'Codex could not complete this message. Please try again. If it keeps failing, check the account sign-in or contact the administrator.' });
  };
  return {
    stderr(chunk) { stderr = (stderr + chunk).slice(-8192); report(stderr); },
    failed(message) { report(message || '', true); },
  };
}

function parseCodexEvent(ev) {
  const out = [];
  switch (ev.type) {
    case 'thread.started':
      out.push({ kind: 'session', id: ev.thread_id });   // thread_id == Claude's session_id (resume handle)
      break;
    case 'item.started':
    case 'item.completed': {
      const it = ev.item || {};
      if (it.type === 'agent_message' && ev.type === 'item.completed') {
        out.push({ kind: 'stream', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: it.text || '' }] } } });
      } else if (it.type === 'command_execution') {
        if (ev.type === 'item.started') {
          out.push({ kind: 'stream', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: it.id, name: 'bash', input: { command: it.command } }] } } });
        } else {
          out.push({ kind: 'stream', data: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: it.id, content: (it.aggregated_output || '') + '\n[exit ' + it.exit_code + ']' }] } } });
        }
      } else if (it.type === 'error' && ev.type === 'item.completed') {
        const emsg = it.message || '';
        // Suppress the expected per-invocation hook-trust notice; surface real errors.
        if (!/bypass-hook-trust/i.test(emsg)) {
          out.push({ kind: 'stream', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '\u26A0 ' + emsg }] } } });
        }
      }
      break;
    }
    case 'turn.completed':
      out.push({ kind: 'result', usage: ev.usage || null });
      break;
  }
  return out;
}

// Claude stores per-project session transcripts at
// ~/.claude/projects/<cwd-with-slashes-as-dashes>/<session_id>.jsonl
// Resuming a session whose file doesn't exist makes `claude --resume` exit
// immediately with "No conversation found", which the async self-heal handles
// unreliably. So we check existence up front and just start fresh if it's gone.
// [ROOM_KEY_RESOLVE_V1] A room's key and its Claude session id diverge once the room has been
// switched/recovered onto a new session (bridge-rooms.json maps key -> sessionId). Loopback room
// endpoints (/room/inject, /room/message, /room/resume, answer-resume) used to require a transcript
// named after the KEY and 404'd such rooms. Return the transcript id for a room key (or a raw session id).
function _roomTranscriptId(key) {
  if (!key) return null;
  if (sessionFileExists(key)) return key;
  try { const rec = _loadRoomMap()[key]; if (rec && rec.sessionId && sessionFileExists(rec.sessionId)) return rec.sessionId; } catch (e) {}
  try { const S = clientSessions.get(key); if (S && S.sessionId && sessionFileExists(S.sessionId)) return S.sessionId; } catch (e) {}
  return null;
}
function sessionFileExists(id) {
  if (!id) return false;
  const projectDir = CLAUDE_CWD.replace(/\//g, '-');
  const f = path.join(os.homedir(), '.claude', 'projects', projectDir, `${id}.jsonl`);
  try { return fs.existsSync(f); } catch { return false; }
}

// [CODEX_DURABLE_V2] Codex rollout existence (mirror of sessionFileExists). Codex writes
// ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-...-<thread_id>.jsonl; the trailing UUID is
// the resume handle for `codex exec resume <id>`.
const CODEX_SESSIONS_DIR = path.join(process.env.HOME || os.homedir(), '.codex', 'sessions');
function codexRolloutExists(threadId) {
  if (!threadId) return false;
  const suffix = '-' + threadId + '.jsonl';
  const walk = (dir, depth) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of ents) {
      if (e.isDirectory()) { if (depth < 3 && walk(path.join(dir, e.name), depth + 1)) return true; }
      else if (depth === 3 && e.name.endsWith(suffix)) return true;
    }
    return false;
  };
  return walk(CODEX_SESSIONS_DIR, 0);
}
// Durable, engine-neutral room map: roomKey -> {sessionId, threadId, lastEngine, engineOverride, updatedAt}.
// Claude survived restarts because its resume handle == the on-disk transcript; Codex's threadId lived
// only in memory. This map gives BOTH engines disk-anchored recovery across eviction/reconnect/restart.
const ROOM_MAP_FILE = path.join(process.env.HOME || os.homedir(), '.claude', 'bridge-rooms.json');
function _loadRoomMap() { try { return JSON.parse(fs.readFileSync(ROOM_MAP_FILE, 'utf8')) || {}; } catch { return {}; } }
function _writeRoomMap(m) {
  try { const tmp = ROOM_MAP_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(m)); fs.renameSync(tmp, ROOM_MAP_FILE); }
  catch (e) { console.log('[Bridge] roomMap write failed:', e.message); }
}
// [ACCT_PANE_ISO_V1] Synchronous read-modify-write of a single room's durable fields. No await
// between load and write => atomic on the single-threaded loop; used for offline (no live S) selection.
function mergeRoomFields(key, patch) {
  try { const m = _loadRoomMap(); m[key] = Object.assign({}, m[key], patch, { updatedAt: Date.now() }); _writeRoomMap(m); }
  catch (e) { console.log('[Bridge] mergeRoomFields failed:', e.message); }
}
// [ACCT_PANE_ISO_V1] Does a stored account snapshot exist for this provider+name?
function accountExists(provider, name) {
  if (!name) return false;
  try {
    if (provider === 'codex') return fs.existsSync(path.join(CODEX_ACCT_DIR, name + '.auth.json'));
    return fs.existsSync(path.join(ACCT_DIR, name + '.account.json'));
  } catch (e) { return false; }
}
// [ACCT_PANE_ISO_V1] Resolve the account a room's turn runs under: its durable selection when set
// and still valid, else capture the globally-active account on first use and pin it to the room.
function resolveRoomAccount(S, provider) {
  const sel = provider === 'codex' ? (S && S.selCodexAccount) : (S && S.selClaudeAccount);
  if (sel && accountExists(provider, sel)) return sel;
  let n = '';
  try { n = stewardText([provider === 'codex' ? 'active-codex' : 'active-claude']); } catch (e) { n = ''; }
  if (n && S) { if (provider === 'codex') S.selCodexAccount = n; else S.selClaudeAccount = n; try { persistRoom(S); } catch (e) {} }
  return n;
}
// [ACCT_PANE_ISO_V1] Immutable per-turn attribution snapshot: durable id + display label.
function acctMeta(provider, S) {
  const name = provider === 'codex' ? (S && S.credentialCodexAccount) : (S && S.credentialClaudeAccount);
  if (!name) return null;
  let id = name, label = name;
  try {
    if (provider === 'codex') { const rec = (listCodexAccounts().accounts || []).find(a => a.name === name); label = (rec && rec.email) || name; }
    else { const d = JSON.parse(fs.readFileSync(path.join(ACCT_DIR, name + '.account.json'), 'utf8')) || {}; label = d.emailAddress || name; id = d.accountUuid || name; }
  } catch (e) {}
  return { provider, name, id, label };
}
function persistRoom(S) {
  if (!S || !S.key) return;
  if (!S.sessionId && !S.threadId && !S.lastEngine && !S.engineOverride && !S.selClaudeAccount && !S.selCodexAccount) return;   // nothing durable yet
  try {
    const m = _loadRoomMap();
    m[S.key] = Object.assign({}, m[S.key], { sessionId: S.sessionId || null, threadId: S.threadId || null, lastEngine: S.lastEngine || null, engineOverride: S.engineOverride || null, claudeAccount: S.selClaudeAccount || null, codexAccount: S.selCodexAccount || null, contextOwnerClaudeAccount: S.contextOwnerClaudeAccount || null, contextOwnerSessionId: S.contextOwnerSessionId || null, runtimeDir: S.credentialRuntimeDir || (m[S.key] && m[S.key].runtimeDir) || null, updatedAt: Date.now() });   // [COMPACT_ACCT_STABLE_V1]
    _writeRoomMap(m);
  } catch (e) { console.log('[Bridge] persistRoom failed:', e.message); }
}
function clearRoom(key) {
  try {
    const m = _loadRoomMap(); let changed = false;
    if (m[key]) { delete m[key]; changed = true; }
    for (const k of Object.keys(m)) { if (m[k] && (m[k].sessionId === key || m[k].threadId === key)) { delete m[k]; changed = true; } }   // [CODEX_DURABLE_V3] named-room records keyed by room id, deleted by session id
    if (changed) _writeRoomMap(m);
  } catch {}
}
const _ROOM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// [ROOM_RUNTIME_DIR_FIX_V1] Authoritative Claude config dir for a room. The live Claude runs in the
// dir captured at spawn (S.credentialRuntimeDir) / persisted (runtimeDir); a draft->session rekey
// makes roomClaudeConfigDir(account,key) point elsewhere. Prefer the real dir; fall back to recompute.
function _rmRuntimeDir(S, fallbackDir) {
  try {
    if (S && S.credentialRuntimeDir && _rmRealDir(S.credentialRuntimeDir)) return S.credentialRuntimeDir;
    const rec = (S && S.key) ? _loadRoomMap()[S.key] : null;
    if (rec && rec.runtimeDir && _rmRealDir(rec.runtimeDir)) return rec.runtimeDir;
  } catch (e) {}
  return fallbackDir;
}
function restoreRoom(S) {
  if (!S || !S.key) return;
  const rec = _loadRoomMap()[S.key];
  if (rec) {
    if (!S.sessionId && rec.sessionId && sessionFileExists(rec.sessionId)) S.sessionId = rec.sessionId;
    if (!S.threadId && rec.threadId && codexRolloutExists(rec.threadId)) S.threadId = rec.threadId;
    if (rec.lastEngine) S.lastEngine = rec.lastEngine;
    if (!S.credentialRuntimeDir && rec.runtimeDir && _rmRealDir(rec.runtimeDir)) S.credentialRuntimeDir = rec.runtimeDir;   // [ROOM_RUNTIME_DIR_FIX_V1]
    if (rec.engineOverride) S.engineOverride = rec.engineOverride;
    if (rec.claudeAccount) S.selClaudeAccount = rec.claudeAccount;   // [ACCT_PANE_ISO_V1] durable per-room account selection
    if (rec.codexAccount) S.selCodexAccount = rec.codexAccount;
    if (rec.contextOwnerClaudeAccount) S.contextOwnerClaudeAccount = rec.contextOwnerClaudeAccount;   // [COMPACT_ACCT_STABLE_V1] account that owns this session context
    if (rec.contextOwnerSessionId) S.contextOwnerSessionId = rec.contextOwnerSessionId;
  }
  // [CODEX_DURABLE_V3] If a stored handle no longer validates, rewrite (or clear) the
  // record so we don't keep resurrecting a dead session/thread id.
  if (rec && (rec.sessionId !== (S.sessionId || null) || rec.threadId !== (S.threadId || null))) {
    if (!S.sessionId && !S.threadId && !S.lastEngine && !S.engineOverride && !S.selClaudeAccount && !S.selCodexAccount) clearRoom(S.key);
    else persistRoom(S);
  }
  // Legacy fallback ONLY: some older rooms are keyed by the Codex thread id itself.
  if (!S.sessionId && !S.threadId && _ROOM_UUID_RE.test(S.key) && codexRolloutExists(S.key)) S.threadId = S.key;
  if (S.threadId) console.log('[Bridge] [CODEX_DURABLE_V2] restored room', S.key, 'threadId=' + S.threadId, 'lastEngine=' + (S.lastEngine || '-'), 'override=' + (S.engineOverride || '-'));
}


// ── [CONFERENCE_V1] Collaborative Claude + Codex "Conference Room" ─────────────
// One room, server-orchestrated lead/reviewer turns between the two engines. The
// server owns the canonical, engine-attributed transcript and the durable
// orchestration state; the browser only renders events. Consensus design agreed
// jointly by Claude and Codex (see design discussion 2026-09-05).
const CONF_DIR = path.join(process.env.HOME || os.homedir(), '.claude', 'bridge-conference');
const CONF_MAX_ROUNDS_DEFAULT = 16;   // [CONFERENCE_CAP16] was 4
const CONF_HARD_ROUND_CAP = 16;   // [CONFERENCE_CAP16] was 8
function confFile(key) { return path.join(CONF_DIR, String(key).replace(/[^A-Za-z0-9_-]/g, '_') + '.json'); }
function confLoad(key) { try { return JSON.parse(fs.readFileSync(confFile(key), 'utf8')); } catch { return null; } }
function confSave(S) { if (!S || !S.conf) return; try { fs.mkdirSync(CONF_DIR, { recursive: true }); S.conf.rev = (S.conf.rev || 0) + 1; fs.writeFileSync(confFile(S.key), JSON.stringify(S.conf)); try { S._confLoadedMtime = fs.statSync(confFile(S.key)).mtimeMs; } catch (e2) {} } catch (e) { console.log('[Bridge] [CONFERENCE_V1] confSave failed:', e.message); } }

// ── [CONF_ROOM_ASSOC_V1] Auto-register a promoted conference room into its linked task ──
// One-way link fix: when a conference is linked to a task, register the room's CANONICAL
// (promoted, non-draft) key into the task's task_rooms list via the Laravel bridge API,
// reusing the per-pane service JWT. Idempotent, tuple-tracked (survives rekey/task change),
// manual-delete-safe (registers once per (task,room) tuple), durably reconciled.
function confRoomLabel(c) {
  try {
    const lines = String((c && c.brief) || '').split('\n').map(s => s.trim()).filter(Boolean);
    const nice = lines.find(s => !/^https?:\/\//i.test(s) && !s.startsWith('draft-'));
    if (nice) return nice.slice(0, 200);
    if (c && c.task && c.task.title) return String(c.task.title).slice(0, 200);
  } catch {}
  return 'Conference room';
}
function confRegisterRoom(S) {
  try {
    const c = S && S.conf;
    if (!c || !c.task || !c.task.file) return;
    if (!/^task-[a-z0-9-]+\.md$/.test(String(c.task.file))) return;
    const key = S.key;
    if (!key || String(key).startsWith('draft-')) return;   // only canonical, shareable keys
    if (c.roomAssoc && c.roomAssoc.taskFile === c.task.file && c.roomAssoc.roomKey === key) return; // once per tuple
    if (S._roomRegInFlight) return;                          // concurrency guard (one in-flight per session)
    const jwt = bridgeTaskJwt();
    if (!jwt) return;                                        // no auth yet — a later reconcile retries
    S._roomRegInFlight = true;
    const label = confRoomLabel(c);
    const url = BRIDGE_TASK_API + '/' + encodeURIComponent(c.task.file) + '/rooms';
    fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' }, body: JSON.stringify({ room_key: key, label }) })
      .then(async (r) => {
        S._roomRegInFlight = false;
        if (r.ok) {
          let rid = null; try { const j = await r.json(); rid = (j && j.rid) || null; } catch {}
          c.roomAssoc = { taskFile: c.task.file, taskId: (c.task.id || null), roomKey: key, rid, at: Date.now() };
          c.roomAssocPending = null;
          try { confSave(S); } catch {}
          console.log('[Bridge] [CONF_ROOM_ASSOC_V1] registered room', key, '-> task', c.task.file);
        } else {
          c.roomAssocPending = { taskFile: c.task.file, roomKey: key, attempts: (((c.roomAssocPending || {}).attempts) || 0) + 1, nextAt: Date.now() + 300000, lastStatus: r.status };
          try { confSave(S); } catch {}
          console.log('[Bridge] [CONF_ROOM_ASSOC_V1] register HTTP', r.status, 'task', c.task.file);
        }
      })
      .catch((e) => {
        S._roomRegInFlight = false;
        c.roomAssocPending = { taskFile: c.task.file, roomKey: key, attempts: (((c.roomAssocPending || {}).attempts) || 0) + 1, nextAt: Date.now() + 30000 };
        try { confSave(S); } catch {}
        console.log('[Bridge] [CONF_ROOM_ASSOC_V1] register error', e && e.message);
      });
  } catch (e) { try { S._roomRegInFlight = false; } catch {} }
}
// Generalised draft->canonical promotion (mirrors the Claude init rekey) so a Codex-lead
// conference also moves off its draft key. No-op unless S.key is a draft key. Conference
// state is migrated atomically (canonical first, then inert tombstone), fail-closed on
// conflict — identical semantics to the Claude path.
function promoteRoomKey(S, canonicalId) {
  if (!S || !canonicalId) return;
  if (!(S.key && S.key !== canonicalId && String(S.key).startsWith('draft-'))) return;
  const _oldKey = S.key;
  const _existing = clientSessions.get(canonicalId);
  if (_existing && _existing !== S) { console.log('[Bridge] [CONF_ROOM_ASSOC_V1] promote collision — keeping draft key', _oldKey, 'wanted', canonicalId); return; }
  clientSessions.delete(S.key);
  S.key = canonicalId;
  clientSessions.set(S.key, S);
  if (S.conf) {
    try {
      const _canonFile = confFile(canonicalId);
      let _conflict = false;
      try { const _ex = JSON.parse(fs.readFileSync(_canonFile, 'utf8'));
        if (_ex && (_ex.status === 'running' || _ex.status === 'paused') &&
            (Array.isArray(_ex.log) ? _ex.log.length : 0) !== (Array.isArray(S.conf.log) ? S.conf.log.length : 0)) _conflict = true; } catch (e) {}
      if (_conflict) {
        console.log('[Bridge] [CONF_ROOM_ASSOC_V1] rekey conflict — pausing', _oldKey, '->', canonicalId);
        S.conf.status = 'paused'; S.conf.activeTurnId = null;
        S.conf.pausedReason = 'Recovery: conflicting conference state during room promotion. Resume to continue.';
      }
      fs.mkdirSync(CONF_DIR, { recursive: true });
      fs.writeFileSync(_canonFile, JSON.stringify(S.conf));
      fs.writeFileSync(confFile(_oldKey), JSON.stringify({ status: 'superseded', supersededBy: canonicalId, ts: Date.now() }));
      confClearDenials(_oldKey);
    } catch (e) { console.log('[Bridge] [CONF_ROOM_ASSOC_V1] conf migrate failed:', e.message); }
  }
  try { if (chatData[_oldKey]) { chatData[canonicalId] = chatData[_oldKey]; delete chatData[_oldKey]; saveChatData(); } } catch (_) {}
  if (roomStack) { try { roomStack.rekey(_oldKey, canonicalId); } catch {} }
  if (ROOMVIEW_PORT && SHIM_PORT) { try { fetch(`http://127.0.0.1:${SHIM_PORT}/admin/rekey/${encodeURIComponent(_oldKey)}/${encodeURIComponent(canonicalId)}`, { method: 'POST' }).catch(() => {}); } catch {} }
  clearPending(_oldKey);
}
// Boot/periodic reconciliation: attempt any conference whose linked task has no confirmed
// association yet (canonical key only). Uses the live session object when present so the
// in-flight guard is shared; otherwise a minimal stub that still persists via confSave.
function confReconcileRegistrations() {
  let files = [];
  try { files = fs.existsSync(CONF_DIR) ? fs.readdirSync(CONF_DIR).filter(f => f.endsWith('.json')) : []; } catch { return; }
  for (const f of files) {
    let c; try { c = JSON.parse(fs.readFileSync(path.join(CONF_DIR, f), 'utf8')); } catch { continue; }
    if (!c || c.status === 'superseded' || !c.task || !c.task.file) continue;
    const key = f.replace(/\.json$/, '');
    if (String(key).startsWith('draft-')) continue;
    if (c.roomAssoc && c.roomAssoc.taskFile === c.task.file && c.roomAssoc.roomKey === key) continue;
    if (c.roomAssocPending && Date.now() < (c.roomAssocPending.nextAt || 0)) continue;
    const existing = clientSessions.get(key);
    const S = existing || { key, conf: c, send: () => {} };
    if (!existing) S.conf = c;
    try { confRegisterRoom(S); } catch {}
  }
}

// ── [CONF_ROWID_V1] Stable row identity + writer-authorized, non-destructive merge ──
// A room's display transcript has TWO writers: the conference projection (server) and
// the client (streamed tool/Bash rows). Historically the projection did a whole-object
// overwrite at every turn boundary, deleting every client row — the "disappearing
// bubbles" defect. These helpers replace both overwrites with an upsert whose single
// invariant is: NO WRITER MAY DELETE A ROW IT DOES NOT OWN.
//
// Authority comes from the CALL SITE (the `writer` argument, bound by the caller),
// never from any field in the payload: a client cannot claim ownership of a conf: row
// by sending owner:'conf' or an inflated rev.
const ROW_NS_CONF = 'conf:';
// [HIDE_BUBBLE_V1] Per-room hidden message ids (UI-only; the .jsonl transcript is never touched).
function roomHiddenMids(key) {
  const rec = key && chatData[key];
  return (rec && Array.isArray(rec.hiddenMids)) ? rec.hiddenMids : [];
}
function _rowUuid() {
  try { return require('crypto').randomUUID(); }
  catch (e) { return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12); }
}
function rowIsConf(mid) { return typeof mid === 'string' && mid.indexOf(ROW_NS_CONF) === 0; }
// 'conf' owns conf:*; 'client' owns everything else (cli:* and the migrated legacy:*).
// [CONF_HEAL_V1] tx:* is the transcript-recovery namespace, owned by the 'recover'
// writer and INSERT-ONLY. Authority comes from the call site's writer argument, never
// from the payload, so a client POST can neither forge a recovered row nor delete one.
const ROW_NS_TX = 'tx:';
function rowIsTx(mid) { return typeof mid === 'string' && mid.indexOf(ROW_NS_TX) === 0; }
function rowAllowed(writer, mid) {
  if (typeof mid !== 'string' || !mid) return false;
  if (writer === 'conf') return rowIsConf(mid);
  if (writer === 'recover') return rowIsTx(mid);
  return !rowIsConf(mid) && !rowIsTx(mid);
}
// One-shot, PERSISTED legacy migration. Pre-existing rows have no id; they are given a
// real, stable one exactly once (never derived per-read from index/text, which would
// drift with ordering) and are classified client-owned so the projection can never
// rewrite or delete them.
function ensureRowIds(key) {
  const rec = chatData[key];
  if (!rec || !Array.isArray(rec.messages)) return;
  if (rec.midVersion === 1) return;
  for (const m of rec.messages) {
    if (m && typeof m === 'object' && !m.mid) {
      m.mid = 'legacy:' + _rowUuid();
      m.owner = 'client';
      if (!Number.isFinite(m.rev)) m.rev = 0;
    }
  }
  rec.midVersion = 1;
}
// Non-destructive, writer-authorized upsert.
//   - row absent            -> insert (client rows anchor before their turn's answer)
//   - row present, same ns  -> update only when the incoming rev is strictly newer
//   - row present, other ns -> ignored
//   - row never deleted, except opts.retractMids (conf: only, conference writer only)
function upsertRows(key, incoming, writer, opts) {
  opts = opts || {};
  // [CONF_DEDUP_V1] Collapse multi-socket adjacent twins in a client snapshot on the way
  // in, to a fixpoint. The twins are adjacent in every client push, so this is durable
  // against re-push. Never removes a row without an identical surviving copy.
  if (writer === 'client' && CONF_HEAL && typeof CONF_HEAL.dedupeAdjacent === 'function' && Array.isArray(incoming)) {
    let _in = incoming;
    for (let _g = 0; _g < 12; _g++) { const _d = CONF_HEAL.dedupeAdjacent(_in, { window: 3 }); _in = _d.messages; if (!_d.removed) break; }
    incoming = _in;
  }
  let rec = chatData[key];
  if (!rec || !Array.isArray(rec.messages)) rec = chatData[key] = { messages: [], updated_at: 0 };
  ensureRowIds(key);
  let byMid = new Map();
  const reindex = () => { byMid = new Map(); rec.messages.forEach((m, i) => { if (m && m.mid) byMid.set(m.mid, i); }); };
  reindex();
  let changed = false;
  for (const raw of (Array.isArray(incoming) ? incoming : [])) {
    if (!raw || typeof raw !== 'object') continue;
    const mid = raw.mid;
    if (!rowAllowed(writer, mid)) continue;                 // wrong namespace -> dropped
    const row = Object.assign({}, raw);
    row.owner = (writer === 'conf') ? 'conf' : 'client';    // derived, never trusted
    const rev = Number.isFinite(raw.rev) ? raw.rev : 0;
    row.rev = rev;
    if (byMid.has(mid)) {
      const at = byMid.get(mid);
      const cur = rec.messages[at] || {};
      if (cur.owner && cur.owner !== row.owner) continue;   // never cross namespaces
      if (rev <= (Number.isFinite(cur.rev) ? cur.rev : 0)) continue;   // stale -> ignore
      rec.messages[at] = row;
      changed = true;
    } else {
      // A client row that names its parent conference turn belongs BEFORE that turn's
      // answer bubble, so a late-arriving tool row cannot land after the answer.
      let at = rec.messages.length;
      if (writer !== 'conf' && raw.parentTurnId && byMid.has(ROW_NS_CONF + raw.parentTurnId)) {
        at = byMid.get(ROW_NS_CONF + raw.parentTurnId);
      }
      rec.messages.splice(at, 0, row);
      reindex();
      changed = true;
    }
  }
  const retract = Array.isArray(opts.retractMids) ? opts.retractMids.filter(rowIsConf) : [];
  if (writer === 'conf' && retract.length) {
    const kill = new Set(retract);
    const before = rec.messages.length;
    rec.messages = rec.messages.filter(m => !(m && m.owner === 'conf' && kill.has(m.mid)));
    if (rec.messages.length !== before) changed = true;
  }
  // [CONF_DEDUP_V1] Clear client twins already in the stored array (what accumulated before
  // this fix). Conservative: client-owned text twins only; conf: and recover: rows are never
  // touched, and a row is only dropped when an identical copy survives, so nothing is lost.
  if (CONF_HEAL && typeof CONF_HEAL.dedupeAdjacent === 'function') {
    for (let _g = 0; _g < 12; _g++) {
      const _d = CONF_HEAL.dedupeAdjacent(rec.messages, { window: 3, requireOwner: 'client' });
      if (!_d.removed) break;
      rec.messages = _d.messages; changed = true;
    }
  }
  if (changed) { rec.updated_at = Date.now(); saveChatData(); }
  return rec;
}
// True when this room's stored transcript is a conference record (so the merge path
// applies). Ordinary rooms keep their existing whole-array save semantics untouched.
function rowStoreIsConf(key) {
  const rec = chatData[key];
  if (rec && rec.conf) return true;
  // [CONF_HEAL_V1] H3. Only a LIVE conference claims a room from its side-file. A
  // stopped/concluded one used to own the room forever, which is how ordinary chat in
  // a finished conference room kept being shadowed by the old episode's log.
  try { const c = confLoad(key); return !!(c && (c.status === 'running' || c.status === 'paused') && Array.isArray(c.log) && c.log.length); }
  catch (e) { return false; }
}

// [CONF_CONTAINED_V1] Mirror a conference's user-visible content (brief + both-engine log)
// into the room's OWN store so the room is self-contained and survives deletion of the
// operational side-file. The server is the sole writer of a conference record.
function confMirrorToChat(key, c, opts) {
  try {
    if (!key || !c || !Array.isArray(c.log) || c.status === 'superseded') return;
    const messages = confLogToMessages(c);
    if (!messages.length) return;
    const rec = chatData[key];
    // [CONF_ROWID_V1] Cold room: the projection IS the whole transcript. Otherwise merge
    // — never replace, or every client-owned tool/Bash row is destroyed (the defect).
    if (!rec || !Array.isArray(rec.messages) || !rec.messages.length) {
      chatData[key] = { messages, updated_at: Date.now(), conf: true, midVersion: 1 };
      saveChatData();
      return;
    }
    rec.conf = true;
    upsertRows(key, messages, 'conf', { retractMids: (opts && opts.retractMids) || [] });
  } catch (e) { console.log('[Bridge] [CONF_CONTAINED_V1] mirror failed:', e.message); }
}
// [CONF_ROWID_V1] The room's authoritative DISPLAY transcript: the merged store (which
// keeps client-owned rows) rather than the bare, lossy log projection. Used by every
// conf_sync emit site so obeying a sync can never cost the client its tool rows.
function confDisplayMessages(key, c) {
  try {
    confMirrorToChat(key, c);
    const rec = chatData[key];
    if (rec && Array.isArray(rec.messages) && rec.messages.length) return rec.messages;
  } catch (e) {}
  return confLogToMessages(c);
}
function confClearFile(key) { try { fs.unlinkSync(confFile(key)); } catch {} }
function confExistsRunning(key) { const c = confLoad(key); return !!(c && c.status === 'running'); }
// [CONF_ACTIVATION_V1] Checkpoint the verification intent onto the conference record and
// self-restart. On respawn the boot resume detects this and re-opens verification. This
// is the whole "external restarter" — the supervisor (ccbmon) IS the external actor; the
// bridge merely exits, exactly as the memory-recycle guard already does.
function confRequestActivation(S, opts) {
  const c = S.conf; if (!c) throw new Error('no conference on session');
  opts = opts || {};
  const gen = ((c.activation && c.activation.resumeGeneration) || 0) + 1;
  c.activation = {
    state: 'requested',
    expectBuildId: opts.expectBuildId || CONF_BUILD_ID,
    oldPid: process.pid,
    requestedAt: Date.now(),
    resumeGeneration: gen,
    resumeDone: (c.activation && c.activation.resumeDone) || 0,
    stageAtRequest: c.stage,
  };
  // Visible, ordered breadcrumb in the authoritative log.
  c.log = c.log || [];
  c.log.push({ turnId: 'activation-req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7), engine: c.leadEngine, role: 'system',
               stage: c.stage, subphase: c.subphase, round: c.round,
               text: '⏻ Activation requested — restarting host to load build `' + c.activation.expectBuildId +
                     '`. Verification will auto-resume against the live code on respawn.',
               verdict: null, verdictStage: null, ts: Date.now(), rowCreatedAt: Date.now() });   // [BUBBLE_TS_V1]
  // Pause so nothing dispatches during the exit window; boot resume re-opens it.
  c.status = 'paused'; c.pausedReason = 'awaiting activation restart'; c.activeTurnId = null;
  try { confSave(S); } catch (e) { console.log('[Bridge] [CONF_ACTIVATION_V1] checkpoint save failed:', e.message); }
  try { confMirrorToChat(S.key, c); } catch {}
  console.log('[Bridge] [CONF_ACTIVATION_V1] activation requested for', S.key, '-> restarting (pid', process.pid + ')');
  // Kill every child proc so none is orphaned, then exit for the supervisor relaunch.
  try { for (const s of clientSessions.values()) { try { s.currentProc && s.currentProc.kill('SIGKILL'); } catch {} } } catch {}
  setTimeout(() => process.exit(0), 250);
}

// [CONF_ACTIVATION_V1] Boot resume: called once, after the server is listening. Scans every
// conference with a pending activation; if the host is genuinely new (pid changed) and this
// build matches what the conference asked for, idempotently re-opens verification so the
// engines produce the real verdict. resumeDone===resumeGeneration guarantees exactly-once
// (single-threaded boot; no lock needed). Reaching 'restarted' proves ACTIVATION only — it
// never fabricates the conference's verification verdict.
function confResumeActivations() {
  let files = [];
  try { files = fs.existsSync(CONF_DIR) ? fs.readdirSync(CONF_DIR).filter(f => f.endsWith('.json')) : []; } catch { return; }
  for (const f of files) {
    let c;
    try { c = JSON.parse(fs.readFileSync(path.join(CONF_DIR, f), 'utf8')); } catch { continue; }
    const a = c && c.activation;
    if (!a || a.state !== 'requested') continue;
    if (a.resumeDone && a.resumeDone === a.resumeGeneration) continue;   // idempotent: already done
    // Liveness gate (Codex's point: prove by new PID + behaviour, never mtime).
    const pidChanged = process.pid !== a.oldPid;
    const buildOk = CONF_BUILD_ID === a.expectBuildId;
    if (!pidChanged || !buildOk) {
      console.log('[Bridge] [CONF_ACTIVATION_V1] liveness NOT satisfied for', f,
                  '(pidChanged=' + pidChanged + ', buildOk=' + buildOk + ') — leaving pending');
      continue;
    }
    const key = f.replace(/.json$/, '');
    try {
      let S = clientSessions.get(key);
      if (!S) { S = makeSession(key); restoreRoom(S); clientSessions.set(key, S); }
      S.conf = c;
      a.state = 'restarted';
      a.newPid = process.pid;
      a.restartedAt = Date.now();
      a.resumeDone = a.resumeGeneration;   // exactly-once marker
      c.log = c.log || [];
      c.log.push({ turnId: 'activation-live-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7), engine: c.leadEngine, role: 'system',
                   stage: c.stage, subphase: c.subphase, round: c.round,
                   text: '✅ Host restarted (pid ' + a.oldPid + '→' + process.pid + '); build `' + CONF_BUILD_ID +
                         '` is live. Re-opening verification — the engines will now record the verdict against the live code.',
                   verdict: null, verdictStage: null, ts: Date.now(), rowCreatedAt: Date.now() });   // [BUBBLE_TS_V1]
      // Re-open verification: fresh turn (drop any truncated activeTurnId), back to running.
      c.status = 'running'; c.pausedReason = null; c.activeTurnId = null; c._afterTurn = null;
      S._confRecovered = true;   // we drive the dispatch ourselves; don't double-fire on attach
      confSave(S);
      confMirrorToChat(S.key, c);
      console.log('[Bridge] [CONF_ACTIVATION_V1] verification re-opened for', key, '— dispatching');
      // Autonomous, no-client resume. If dispatch throws, disk stays status=running so the
      // on-attach confRecover path resumes it when the room is next opened (belt-and-braces).
      try { confDispatch(S); }
      catch (e) { S._confRecovered = false; console.log('[Bridge] [CONF_ACTIVATION_V1] autonomous dispatch failed (will resume on attach):', e.message); }
    } catch (e) {
      console.log('[Bridge] [CONF_ACTIVATION_V1] resume failed for', key, '-', e.message);
    }
  }
}
function confActive(S) { return !!(S && S.conf && S.conf.status === 'running'); }
// [CONF_ROUTE_PAUSED_V1] A room whose conference is running OR paused owns its chat: a
// plain message must become an interjection, never leak to a raw engine turn and then get
// erased by the next conference repaint (which rewrites the room from c.log).
function confLive(S) { return !!(S && S.conf && (S.conf.status === 'running' || S.conf.status === 'paused')); }

function _confNewTurnId() { return 'ct-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7); }

function confSendStatus(S) {
  if (!S || !S.conf) return;
  const c = S.conf;
  S.send({ type: 'conf_status', userRowIdentity: 1, roomId: S.key, task: c.task || null, startReqId: c.startReqId || null, status: c.status, stage: c.stage, stageLabel: confStageLabel(c.stage, c.taskType), subphase: c.subphase,
           round: c.round, maxRounds: c.maxRounds, restriction: confRestrictionMode(c),
           leadEngine: c.leadEngine, reviewEngine: c.reviewEngine, nextEngine: c.nextEngine, reason: c.pausedReason || null });
}

// ── [CONFERENCE_V2] Staged, consensus-first orchestration ─────────────────────
// Stages run in a fixed order; discussion stages (diagnosis, solution_design)
// require BOTH engines to approve before advancing, and are hard read-only.
const CONF_STAGES = ['diagnosis', 'solution_design', 'implementation', 'verification', 'final'];
function confStageLabel(st, taskType) {
  if (st === 'diagnosis' && taskType === 'feature') return 'Requirements';   // [CONF_TASKTYPE_V1]
  return ({ diagnosis: 'Diagnosis', solution_design: 'Solution design', implementation: 'Implementation',
            verification: 'Verification', final: 'Final synthesis' })[st] || String(st || '');
}
// [CONFERENCE_HISTORY_V1] The authoritative, ordered, both-engine record for a
// conference room. Each log entry (including a role:'conclusion' entry) maps to one
// assistant bubble carrying divider metadata (engine/role/stage/round/turnId) so the
// client renders a stable, chronological transcript instead of the divergent raw
// stream. This is the single source of truth for GET /history of a conference room.
function confLogToMessages(c) {
  const out = [];
  // [CONF_BRIEF_V1] Lead with the user's original brief as a user bubble so the
  // reopened / synced conference view shows the original message. The brief lives in
  // c.brief (never in c.log); test emptiness on a trimmed copy but render it verbatim.
  const _brief = (c && typeof c.brief === 'string') ? c.brief : '';
  // [CONF_ROWID_V1] Every projected row carries a DETERMINISTIC id the client mints
  // identically (conf:<turnId>), so a live preview bubble and the later authoritative
  // row collapse onto one row instead of duplicating. Every c.log entry already has a
  // unique turnId (engine turns, conclusions, interjections, activation breadcrumbs),
  // so array position is never used as identity. rev = the entry's own timestamp.
  // [CONF_USERROW_IDENTITY_V1] Render the human display string when we have one; the raw
  // engine prompt (with its [The user attached …] block) is never what the user typed.
  const _briefDisp = (c && typeof c.briefDisplay === 'string' && c.briefDisplay) ? c.briefDisplay : _brief;
  if (_brief.trim()) {
    const _b = { type: 'user', text: _briefDisp, mid: 'conf:brief', owner: 'conf', rev: (c && c.createdAt) || 1 };
    if (Number.isFinite(c && c.briefCreatedAt)) _b.ts = c.briefCreatedAt;   // [BUBBLE_TS_V1]
    out.push(_b);
  }
  for (const e of ((c && c.log) || [])) {
    const _mid = 'conf:' + (e && e.turnId ? e.turnId : 'anon');
    const _rev = (e && Number.isFinite(e.ts)) ? e.ts : 1;
    // [BUBBLE_TS_V1] Displayed creation instant comes ONLY from rowCreatedAt. e.ts is
    // revision metadata: using it would retro-stamp every pre-deploy row.
    const _cts = (e && Number.isFinite(e.rowCreatedAt)) ? e.rowCreatedAt : null;
    // [CONF_INTERJECT_LOG_V1] A user interjection is a first-class log entry.
    // [CONF_ROWID_V1] ...and must keep its turnId, or it has no stable identity.
    if (e && e.role === 'user') {
      const _u = { type: 'user', text: ((typeof e.displayText === 'string' && e.displayText) ? e.displayText : (e.text || '')), turnId: e.turnId || null, mid: _mid, owner: 'conf', rev: _rev };
      if (_cts !== null) _u.ts = _cts;   // [BUBBLE_TS_V1]
      out.push(_u); continue;
    }
    const _a = { type: 'assistant', engine: e.engine || null, role: e.role || null,
               stage: e.stage || null, stageLabel: confStageLabel(e.stage, c.taskType), round: e.round || null,
               turnId: e.turnId || null, text: e.text || '', mid: _mid, owner: 'conf', rev: _rev };
    if (_cts !== null) _a.ts = _cts;   // [BUBBLE_TS_V1]
    out.push(_a);
  }
  return out;
}
// [CONFERENCE_V2 FSMFIX] An engine turn that is actually a usage/rate-limit or transient
// error banner (not real work). Used to stop an errored/limited implementation turn from
// being handed to the reviewer as if the lead had produced something to verify.
const _CONF_JUNK_RE = /(hit your (session|usage) limit|session limit|usage limit|rate limit|resets?\s*\d|try again (later|in)|temporarily unavailable|overloaded|service unavailable|api error|context.{0,20}exceeded)/i;

// [CONF_LIMIT_PAUSE_V1] A usage/session/rate-limit or 429 banner is not a real turn.
// Strongly-identifying phrases only (no standalone "capacity"/"quota") to avoid pausing
// a turn that merely discusses limits.
const _CONF_LIMIT_RE = /(hit your (session|usage) limit|session limit reached|usage limit reached|reached your usage limit|rate[- ]?limit(ed)?|\b429\b|too many requests|quota exceeded|insufficient_quota|capacity limit|over capacity|overloaded|service unavailable|temporarily unavailable|resets?\s*\d)/i;
// [CONF_LIMIT_BANNER_V1] Banner-SHAPED matcher: a known provider limit message anchored
// at the START of the text. Distinguishes a real system banner from prose that mentions limits.
const _CONF_LIMIT_BANNER_RE = /^(you(?:'ve| have)? (?:hit|reached) (?:your )?(?:session|usage|rate) limit|(?:session|usage|rate) limit reached|reached your usage limit|rate[- ]?limited\b|\b429\b|too many requests|quota exceeded|insufficient_quota|overloaded\b|over capacity|capacity limit|service unavailable|temporarily unavailable)/i;
function _confHasVerdictBlock(raw) {
  const m = String(raw || '').match(/<<<CONFERENCE_VERDICT\s*([\s\S]*?)\s*CONFERENCE_VERDICT>>>/);
  if (!m) return false;
  try { const j = JSON.parse(m[1].trim()); return !!(j && (j.verdict === 'approve' || j.verdict === 'revise' || j.verdict === 'blocked')); } catch (e) { return false; }
}
// Classify a completed turn's text (+ optional structured error state) as a limit/error banner.
function confIsLimitTurn(raw, S, stage) {
  const err = S && S._confResultErr;
  if (err && err.isError && (err.status === 429 || /overloaded|rate.?limit|too.?many|unavailable|capacity/i.test(String(err.subtype || '')))) return true;
  const t = String(raw || '').trim();
  if (stage === 'final') {
    // [CONF_LIMIT_BANNER_V1] No verdict-block protection in final, and a real synthesis can
    // legitimately DISCUSS rate limits — so length alone is not enough. Require a genuinely
    // banner-shaped response: a known provider limit banner at the very start of a short
    // message (structured 429 already returned true above).
    if (t.length >= 200) return false;
    const head = t.replace(/^[^A-Za-z0-9]{0,8}/, '');
    return _CONF_LIMIT_BANNER_RE.test(head);
  }
  if (!_CONF_LIMIT_RE.test(t)) return false;
  return t.length < 300 && !_confHasVerdictBlock(t);            // a real discussion turn is long and/or carries a valid verdict block
}
// Nonterminal, resumable pause: record NOTHING (no verdict, no round, no log entry),
// keep stage/subphase/round/engines + activeTurnId so Resume replays the SAME turn.
function confLimitPause(S, engine) {
  const c = S && S.conf; if (!c) return;
  const engineLabel = engine === 'codex' ? 'Codex' : 'Claude';
  c.status = 'paused';
  c.pausedReason = engineLabel + ' hit a usage/session/rate limit during ' + confStageLabel(c.stage, c.taskType) + '. The turn was not counted - Resume when the limit resets to continue exactly where it stopped.';
  c.limitPaused = true;                                          // resume marker for confResume same-turn replay
  S._confTurnId = null; c._acc = ''; c._accParts = ''; S._confResultErr = null;
  c.retryGen = (c.retryGen || 0) + 1;                            // invalidate any stale retry timer
  try { confSave(S); } catch (e) {}
  confSendStatus(S);
  S.send({ type: 'status', text: c.pausedReason });
  S.send({ type: 'done', code: 0 });
  console.log('[Bridge] [CONF_LIMIT_PAUSE_V1] limit pause', engineLabel, 'room', S.key, 'stage', c.stage, 'round', c.round);
}
// Restriction mode per stage. Only 'write' (implementation) permits mutations
// (edits, deploys, browser navigation/clicks/etc). Everything else is read-only.
// Consumed by spawnProc (Claude flags), _runCodexTurn (Codex sandbox) and the shim.
function confRestrictionMode(c) {
  if (!c || (c.status !== 'running' && c.status !== 'paused')) return null;
  if (c.stage === 'implementation') return 'write';
  if (c.stage === 'verification') return 'verify';   // read-only fallback (+ report proof gap)
  return 'readonly';                                  // diagnosis, solution_design, final
}

// Per-turn denial ledger written by the shim when it blocks a disallowed mutation.
function confDenyFile(key) { return path.join(CONF_DIR, String(key).replace(/[^A-Za-z0-9_-]/g, '_') + '.deny.jsonl'); }
function confClearDenials(key) { try { fs.unlinkSync(confDenyFile(key)); } catch {} }
function confReadDenials(key) {
  try { return fs.readFileSync(confDenyFile(key), 'utf8').trim().split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
  catch { return []; }
}

function confVerdictSpec(stage) {
  return '\n\n---\nWhen you finish, append a machine-readable verdict as the LAST thing in your reply, ' +
    'on its own lines, EXACTLY in this form (nothing after it):\n' +
    '<<<CONFERENCE_VERDICT\n{"stage":"' + stage + '","verdict":"approve","remainingIssues":[]}\nCONFERENCE_VERDICT>>>\n' +
    'The "stage" value MUST be exactly "' + stage + '". ' +
    'Set "verdict" to "approve" ONLY when THIS stage\'s goal is fully met and you have no substantive ' +
    'remaining concerns; "revise" if more work is needed; "blocked" only if you genuinely cannot proceed ' +
    'without the user. List concrete open items in "remainingIssues".';
}

function confRolePreamble(S, engine) {
  const c = S.conf;
  const isLead = (engine === c.leadEngine);
  const partner = (engine === 'claude') ? 'Codex' : 'Claude';
  const stage = c.stage;
  const isFeature = (c.taskType === 'feature');   // [CONF_TASKTYPE_V1]
  let s = 'You are collaborating with ' + partner + ' in a shared, STAGED "conference" to solve ONE objective. ' +
    'You share the same workspace and browser and take strict turns (never simultaneously). ' +
    'The conference proceeds through fixed stages: diagnosis -> solution_design -> implementation -> verification -> final. ' +
    'You are in the "' + stage + '" stage (' + confStageLabel(stage, c.taskType) + '), round ' + c.round + ' of up to ' + c.maxRounds + '. ' +
    'Continue directly; do not re-introduce yourself or restate the whole objective.\n\n';

  // [CONF_TASKTYPE_V1] Announce the (auto-)detected task type once, up front, and require
  // confirmation instead of a silent assumption. The verdict "stage" token stays "diagnosis".
  if (stage === 'diagnosis' && c.round === 1) {
    s += 'TASK TYPE: this conference is classified as a ' + (isFeature ? 'FEATURE (new capability — nothing is broken)' : 'FIX (a problem/defect to correct)') + ' task' +
      (c.taskTypeAuto ? (' \u2014 auto-detected (' + (c.taskTypeConfidence || 'medium') + ' confidence)') : ' \u2014 set explicitly') + '. ' +
      (isFeature ? 'If this is actually a fix, say so before doing deep work.'
                 : 'If this is actually a new feature, say so before doing deep work.') +
      ((c.taskTypeAuto && c.taskTypeConfidence === 'low')
        ? ' Confidence is LOW: if the correct type is not obvious from the objective, as LEAD briefly confirm it with the user (verdict "blocked") before proceeding.'
        : '') + '\n\n';
  }

  // [SSH_RO_BROKER_V1] Tell both engines about the read-only SSH research tool when the broker
  // is installed in this tenant's HOME, so they gather host evidence themselves instead of
  // asking the user to paste command output. Gated on existsSync => tenants without it are unchanged.
  const _sshRoBrokerJsPrompt = path.join(process.env.HOME || os.homedir(), 'ssh-ro-broker', 'ssh-ro-broker.js');
  let _sshRoHint = '';
  try { if (fs.existsSync(_sshRoBrokerJsPrompt)) _sshRoHint = ' A read-only SSH research tool is also available this stage: the ssh_ro MCP (tools ssh_read and ssh_list_hosts) runs read-only commands on the remote hosts "castle" and "adlux" (e.g. ssh_read host=castle command="docker stats --no-stream"). PREFER IT \u2014 gather host evidence yourself via ssh_read instead of asking the user to paste command output. It is strictly read-only; mutating commands are refused.'; } catch (e) {}
  const readOnly = 'HARD RULE for this stage: you are in READ-ONLY mode. Do NOT edit files, run mutating shell commands, ' +
    'deploy, restart services, or mutate the browser (navigate/click/type/press/upload/eval/close). The bridge ENFORCES ' +
    'this: those tools are disabled and any attempt is blocked and PAUSES the conference for the user. Investigate only by ' +
    'read-only means (read files, search, read logs, read-only browser snapshots/screenshots) and reason carefully.' + _sshRoHint + ' ';

  // [CONF_TASKTYPE_V1] Universal in both modes: never fabricate the user's intent.
  const noInvent = ' UNIVERSAL RULE: never invent the user\'s intent. If the intended behaviour or scope is ambiguous or ' +
    'unspecified, STOP and ask the user (set verdict "blocked") rather than agreeing on an assumption.';

  if (stage === 'diagnosis' && isFeature) {
    s += readOnly + '\n\nGoal of THIS stage (REQUIREMENTS): reach CONSENSUS on WHAT should be built — scope, explicit ' +
      'acceptance criteria, non-goals, constraints, and the user\'s intent. Do NOT design the implementation or propose code yet.' + noInvent + ' ';
    s += isLead ? 'As LEAD, produce a concrete requirements specification (behaviour + acceptance criteria + non-goals) for the reviewer to check.'
                : 'As REVIEWER, challenge missing or ambiguous requirements and any intent assumed rather than stated by the user; approve only when the spec is complete and unambiguous.';
  } else if (stage === 'diagnosis') {
    s += readOnly + '\n\nGoal of THIS stage: reach CONSENSUS on the ROOT CAUSE only — propose no fixes yet.' + noInvent + ' ';
    s += isLead ? 'As LEAD, present an evidence-based root-cause analysis for the reviewer to check.'
                : 'As REVIEWER, independently verify the LEAD\'s root-cause analysis and challenge anything weak or unproven.';
  } else if (stage === 'solution_design' && isFeature) {
    s += readOnly + '\n\nGoal of THIS stage: reach CONSENSUS on the DESIGN only — do NOT implement anything yet. Design the ' +
      'behaviour, interface/API, data model and UX so that every agreed acceptance criterion is satisfied; trace the design back to the requirements.' + noInvent + ' ';
    s += isLead ? 'As LEAD, propose a concrete design + implementation plan (steps, files, tests) that meets the agreed requirements.'
                : 'As REVIEWER, scrutinise the design for gaps against the requirements, risks and bypasses; approve only if it is sound and complete.';
  } else if (stage === 'solution_design') {
    s += readOnly + '\n\nGoal of THIS stage: reach CONSENSUS on the SOLUTION DESIGN/plan only — do NOT implement anything yet.' + noInvent + ' ';
    s += isLead ? 'As LEAD, propose a concrete plan (steps, files, tests) to fix the agreed root cause.'
                : 'As REVIEWER, scrutinise the plan for gaps, risks and bypasses; approve only if it is sound and complete.';
  } else if (stage === 'implementation') {
    s += 'You now have CONSENSUS on the ' + (isFeature ? 'requirements AND the design' : 'root cause AND the plan') + '. This stage is WRITE-ENABLED. ' +
      'As LEAD, implement the agreed plan concretely (make the changes, run what you need). Stay within the agreed plan; ' +
      'if you find the plan is wrong, set verdict "blocked" and explain rather than improvising a different design.';
  } else if (stage === 'verification' && isFeature) {
    s += 'This stage is INDEPENDENT VERIFICATION by the reviewer, in READ-ONLY mode (no edits/deploys/browser mutation). ' +
      'A disposable write-sandbox is NOT available here, so run only static and read-only checks; wherever a check would ' +
      'REQUIRE execution or mutation you cannot perform, explicitly REPORT THE PROOF GAP rather than assuming success. ' +
      'As REVIEWER, verify the implementation against EACH agreed acceptance criterion from the requirements stage. Approve only if ' +
      'every criterion is demonstrably met; otherwise set "revise" with the specific unmet criteria.';
  } else if (stage === 'verification') {
    s += 'This stage is INDEPENDENT VERIFICATION by the reviewer, in READ-ONLY mode (no edits/deploys/browser mutation). ' +
      'A disposable write-sandbox is NOT available here, so run only static and read-only checks; wherever a check would ' +
      'REQUIRE execution or mutation you cannot perform, explicitly REPORT THE PROOF GAP rather than assuming success. ' +
      'As REVIEWER, verify the LEAD\'s implementation against the agreed plan and root cause. Approve only if genuinely ' +
      'satisfied; otherwise set "revise" with concrete findings for the LEAD to fix.';
  } else if (stage === 'final') {
    s += 'Consensus was reached and the implementation verified. Produce the polished, user-facing synthesis that resolves ' +
      'the objective, incorporating the collaboration. You are in READ-ONLY mode. Do NOT append a verdict block.';
  }
  // [SSH_RO_BROKER_V1] verification + final are ALSO read-only stages but build their own
  // prompt text (not the readOnly const), so surface the ssh_ro hint here too (AC2: all read-only stages).
  if (_sshRoHint && (stage === 'verification' || stage === 'final')) s += _sshRoHint;
  return s;
}

// Parse + strip the hidden verdict block. Missing/malformed OR wrong-stage => 'revise'
// (never crash, never terminate). 'blocked' always halts regardless of stage tag.
function confExtractVerdict(text, expectedStage) {
  // [CONF_HEAL_V1] H4. The regex below is greedy from the FIRST marker, so any turn
  // that quotes the delimiter in prose was cut off at the quote — it truncated four
  // turns of this fix's own design discussion. The helper takes only a trailing,
  // closed, JSON-parseable, schema-valid block, scanning backwards.
  if (CONF_HEAL) { try { return CONF_HEAL.extractVerdict(text, expectedStage); } catch (e) {} }
  const re = /<<<CONFERENCE_VERDICT\s*([\s\S]*?)\s*CONFERENCE_VERDICT>>>/;
  const m = String(text || '').match(re);
  let verdict = { verdict: 'revise', stage: null, remainingIssues: [] };
  if (m) {
    try {
      const j = JSON.parse(m[1].trim());
      let v = (j && (j.verdict === 'approve' || j.verdict === 'blocked' || j.verdict === 'revise')) ? j.verdict : 'revise';
      const stg = (j && typeof j.stage === 'string') ? j.stage : null;
      if (expectedStage && stg !== expectedStage && v !== 'blocked') v = 'revise';   // stale/wrong-stage => revise
      verdict = { verdict: v, stage: stg, remainingIssues: (j && Array.isArray(j.remainingIssues)) ? j.remainingIssues.slice(0, 20) : [] };
    } catch { verdict = { verdict: 'revise', stage: null, remainingIssues: [] }; }
  }
  const visible = String(text || '').replace(re, '').trim();
  return { verdict, visible };
}

function confBuildPrompt(S, engine) {
  const c = S.conf;
  const parts = [];
  parts.push(confRolePreamble(S, engine));
  parts.push('\n\nSHARED OBJECTIVE:\n' + c.brief);
  const partnerEngine = (engine === 'claude') ? 'codex' : 'claude';
  const lastPartner = c.lastByEngine && c.lastByEngine[partnerEngine];
  if (lastPartner) {
    parts.push('\n\nYour collaborator (' + (partnerEngine === 'codex' ? 'Codex' : 'Claude') +
      ') just said:\n"""\n' + lastPartner + '\n"""');
  }
  if (Array.isArray(c.pendingInterject) && c.pendingInterject.length) {
    const live = c.pendingInterject.filter(x => x && x.ttl > 0);
    if (live.length) parts.push('\n\nThe user interjected (address this):\n"""\n' +
      live.map(x => x.text).join('\n---\n') + '\n"""');
  }
  if (c.stage === 'final') {
    parts.push('\n\nThis is the FINAL turn. Produce the polished, user-facing result. Do NOT append a verdict block.');
  } else {
    parts.push(confVerdictSpec(c.stage));
  }
  return parts.join('');
}

function _confConsumeInterjections(S) {
  const c = S.conf;
  if (!Array.isArray(c.pendingInterject) || !c.pendingInterject.length) return;
  c.pendingInterject = c.pendingInterject.map(x => ({ text: x.text, ttl: (x.ttl || 0) - 1 })).filter(x => x.ttl > 0);
}

// Dispatch the next (or, on recovery, the same) conference turn.
function confDispatch(S, reuseTurnId, opts) {
  opts = opts || {};
  const c = S.conf;
  if (!c || c.status !== 'running') return;
  const engine = c.nextEngine;
  // [CONFERENCE_V2] Ensure the engine process carries THIS stage's restriction mode.
  // Claude is a persistent proc whose flags are fixed at spawn, so drop an idle proc
  // spawned under a different mode; spawnProc re-reads the stage and applies flags.
  if (engine === 'claude') {
    const need = confRestrictionMode(c);
    if (S.currentProc && S.procEngine === 'claude' && !S.processing && (S._spawnedConfMode !== need || S.pendingClaudeCredentialRefresh)) {
      const _acctRetire = S.pendingClaudeCredentialRefresh;
      try { S.currentProc.kill('SIGKILL'); } catch {}
      S.currentProc = null; S.procEngine = null; S.pendingClaudeCredentialRefresh = false; if (_acctRetire) S.credentialClaudeAccount = null;   // [ACCT_PANE_ISO_V1] retire the idle worker so this turn respawns under the newly-selected account
    }
  }
  const turnId = reuseTurnId || _confNewTurnId();
  c.activeTurnId = turnId;
  c.activeTurnStartedAt = Date.now();   // [BUBBLE_TS_V1] the ONE instant for this turn's divider AND its bubble, live and after reload
  S._confTurnId = turnId;
  c._acc = ''; c._accParts = ''; S._confResultErr = null; c.limitPaused = false;   // [CONF_LIMIT_PAUSE_V1]
  const prompt = confBuildPrompt(S, engine);
  if (!opts.isRetry) _confConsumeInterjections(S);
  confClearDenials(S.key);   // fresh denial window for this turn
  confSave(S);
  S.send({ type: 'conf_turn', engine, role: (engine === c.leadEngine ? 'lead' : 'reviewer'),
           stage: c.stage, stageLabel: confStageLabel(c.stage, c.taskType), subphase: c.subphase, round: c.round,
           turnId, ts: c.activeTurnStartedAt, restriction: confRestrictionMode(c) });   // [BUBBLE_TS_V1]
  confSendStatus(S);
  try { S.sendToEngine(engine, prompt, (opts && opts.firstSpawn) ? { instructionPlacement: 'append' } : undefined); }   // [ROOM_INSTR_INJECT_V1]
  catch (e) { console.log('[Bridge] [CONFERENCE_V2] dispatch failed:', e.message); c.status = 'paused'; c.pausedReason = 'dispatch-error'; confSave(S); confSendStatus(S); }
}

// ── [CONF_CRED_RETRY_V1] Credential-issuance failure handling ────────────────
// Deterministic classification of a steward issuance failure. Reads exit status /
// STEWARD_ERR token / node exec error INTERNALLY only — never surfaced to the user.
function classifyIssueError(e) {
  const status = e && typeof e.status === 'number' ? e.status : null;
  const stderr = String((e && e.stderr) || '');
  const m = stderr.match(/STEWARD_ERR\s+([a-z_]+)/);
  const kind = m ? m[1] : '';
  if (status === 75) return 'transient';                                   // flock -E 75: lock not acquired
  if (e && e.code === 'ETIMEDOUT') return 'transient';                     // 45s exec timeout (authoritative on Node 20: code=ETIMEDOUT, signal=SIGTERM). A bare SIGTERM WITHOUT ETIMEDOUT (maxBuffer/resource kill/cancel) is NOT inferred transient — falls through to unknown (fail-safe pause).
  if (kind === 'reauth') return 'reauth';
  if (kind === 'refresh_transient' || kind === 'lock' || kind === 'timeout') return 'transient';
  return 'unknown';                                                        // never inferred transient
}
// Safe, allowlisted user-facing text. NEVER interpolate raw stderr/exception/paths.
function confCredMessage(cat, ctx) {
  ctx = ctx || {}; const eng = ctx.engineLabel || 'Claude';
  if (cat === 'reauth') return 'The ' + eng + ' account for this room needs re-authentication. Re-authenticate, then Resume.';
  if (cat === 'retry') return 'Temporarily could not obtain ' + eng + ' credentials — retrying (attempt ' + ctx.attempt + ' of ' + (CONF_CRED_MAX_ATTEMPTS - 1) + ')…';
  if (cat === 'exhausted') return 'Could not obtain ' + eng + ' credentials after ' + CONF_CRED_MAX_ATTEMPTS + ' attempts. Resume to try again.';
  if (cat === 'runtime') return 'The ' + eng + ' engine exited before completing its turn. Resume to retry.';
  // [CRED_401_HEAL_V3] A rotation collision is NOT a re-authentication problem; saying so
  // would send the user chasing a login they do not need.
  if (cat === 'rotating_exhausted') return 'Credentials are still rotating \u2014 resend shortly.';
  return eng + ' credential setup failed. Resume to try again.';
}
// Write/increment the durable credential-attempt lease BEFORE an issuance attempt.
// Only for a live conference turn on a fresh credential-backed spawn.
function confLeaseBeginAttempt(S, engine) {
  const c = S && S.conf;
  if (!c || c.status !== 'running' || !c.activeTurnId) return;
  const attempt = (c.spawnRetries || 0) + 1;
  c.spawnRetries = attempt;
  c.pendingRetry = { turnId: c.activeTurnId, engine: engine, attempt: attempt, state: 'dispatching',
                     owner: { pid: process.pid, gen: c.retryGen || 0 }, leaseExpiresAt: Date.now() + CONF_CRED_LEASE_MS };
  try { confSave(S); } catch (e) {}
}
// Commit: a credential-backed process actually started — clear the lease.
function confLeaseCommit(S, turnId) {
  const c = S && S.conf;
  if (!c || !c.pendingRetry || !turnId) return;
  if (c.pendingRetry.state === 'dispatching' && c.pendingRetry.turnId === turnId) {
    c.pendingRetry = null;
    try { confSave(S); } catch (e) {}
  }
}
// A conference turn's fresh credential-backed spawn failed before/at issuance.
// Decide retry vs pause; emit exactly ONE allowlisted message; never strand the FSM.
function confSpawnFailed(S, err) {
  const c = S && S.conf;
  if (!c || c.status !== 'running' || !c.activeTurnId) return;
  err = err || {};
  const engineLabel = err.engine === 'codex' ? 'Codex' : 'Claude';
  const cat = err.cat || 'unknown';
  const attempt = c.spawnRetries || 1;   // already incremented by confLeaseBeginAttempt
  c.retryGen = (c.retryGen || 0) + 1;     // invalidate any stale retry timers
  if (cat === 'transient' && attempt < CONF_CRED_MAX_ATTEMPTS) {
    const backoff = _confJitter(CONF_CRED_BACKOFF_MS[Math.min(attempt - 1, CONF_CRED_BACKOFF_MS.length - 1)]);
    c.status = 'paused';
    c.pausedReason = confCredMessage('retry', { engineLabel: engineLabel, attempt: attempt });
    c.pendingRetry = { turnId: c.activeTurnId, engine: err.engine || 'claude', attempt: attempt, state: 'scheduled',
                       nextRetryAt: Date.now() + backoff, owner: null };
    const myGen = c.retryGen, myTurn = c.activeTurnId;
    try { confSave(S); } catch (e) {}
    confSendStatus(S);
    S.send({ type: 'status', text: c.pausedReason });
    S.send({ type: 'done', code: 0 });
    setTimeout(function () { try { confRetryFire(S, myTurn, myGen); } catch (e) { console.log('[Bridge] [CONF_CRED_RETRY_V1] retry fire failed:', e.message); } }, backoff);
    return;
  }
  const finalCat = (cat === 'reauth') ? 'reauth' : (cat === 'rotating_exhausted') ? 'rotating_exhausted' : (cat === 'transient' ? 'exhausted' : (cat === 'runtime' ? 'runtime' : 'unknown'));   // [CRED_401_HEAL_V3]
  c.status = 'paused';
  c.pausedReason = confCredMessage(finalCat, { engineLabel: engineLabel });
  c.pendingRetry = null;   // keep activeTurnId so a manual Resume redispatches this turn
  try { confSave(S); } catch (e) {}
  confPushConclusion(S, c.pausedReason);
  confSendStatus(S);
  S.send({ type: 'done', code: 0 });
}
// Fire a scheduled retry (from timer or boot reconciler). CAS-claims the lease so a
// timer and a reconciler can never both dispatch the same turn.
function confRetryFire(S, turnId, gen) {
  const c = S && S.conf; if (!c) return;
  const pr = c.pendingRetry;
  if (!pr || pr.state !== 'scheduled' || pr.turnId !== turnId) return;
  if (typeof gen === 'number' && (c.retryGen || 0) !== gen) return;   // stale timer
  if (Date.now() < (pr.nextRetryAt || 0)) return;
  if (S.currentProc || S.processing) return;
  const claimId = process.pid + ':' + (c.retryGen || 0) + ':' + turnId + ':' + Date.now();
  pr.state = 'claiming'; pr.owner = { pid: process.pid, gen: c.retryGen || 0, claimId: claimId }; pr.leaseExpiresAt = Date.now() + CONF_CRED_LEASE_MS;
  try { confSave(S); } catch (e) {}
  const disk = confLoad(S.key);   // authoritative re-read
  if (!disk || !disk.pendingRetry || disk.pendingRetry.state !== 'claiming' || !disk.pendingRetry.owner || disk.pendingRetry.owner.claimId !== claimId) return;
  c.status = 'running'; c.pausedReason = null;
  try { confSave(S); } catch (e) {}
  confSendStatus(S);
  confDispatch(S, turnId, { isRetry: true });   // fresh spawn re-writes the dispatching lease
}
// Reclaim one conference's pending retry lease (boot + on-attach), restart-safe.
function confReclaimRetry(S) {
  const c = S && S.conf; if (!c || !c.pendingRetry) return;
  if (S.currentProc || S.processing) return;
  const pr = c.pendingRetry;
  if (pr.state === 'scheduled') {
    const delay = Math.max(0, (pr.nextRetryAt || 0) - Date.now());
    c.retryGen = (c.retryGen || 0) + 1; const myGen = c.retryGen, myTurn = pr.turnId;
    try { confSave(S); } catch (e) {}
    setTimeout(function () { try { confRetryFire(S, myTurn, myGen); } catch (e) {} }, delay);
  } else if (pr.state === 'dispatching' || pr.state === 'claiming') {
    if ((pr.leaseExpiresAt || 0) > Date.now() && pr.owner && pr.owner.pid === process.pid) return;   // our own live attempt
    c.spawnRetries = pr.attempt || c.spawnRetries || 1;   // attempt was persisted pre-issuance
    if (c.status !== 'running') { c.status = 'running'; }
    confSpawnFailed(S, { engine: pr.engine || 'claude', cat: 'transient' });
  }
}
// [CONF_CRED_RETRY_V1] Boot reclamation sweep for pending credential-retry leases.
// [CONF_WATCHDOG_V1 · TASK #181] Authoritative recovery of a committed-turn orphan,
// triggered by the external conf-watchdog.js over an authenticated WS control frame.
// Coordinates with (never races) the credential-retry reconciler: refuses whenever a
// live pendingRetry lease exists or the turn is genuinely in flight, and only ever
// redispatches a durable-but-orphaned active turn (reusing its turn id).
let _CONF_WD_SECRET = null;
function confWatchdogSecret() {
  if (_CONF_WD_SECRET === null) {
    try {
      const home = process.env.HOME || require('os').homedir() || '/home/bridge-peter';
      _CONF_WD_SECRET = fs.readFileSync(path.join(home, '.claude', 'conf-watchdog.secret'), 'utf8').trim();
    } catch (e) { _CONF_WD_SECRET = ''; }
  }
  return _CONF_WD_SECRET;
}
function confWatchdogRecover(S) {
  const c = S && S.conf;
  if (!c) return 'INELIGIBLE';
  if (c.status === 'superseded') return 'INELIGIBLE';
  // Definitive false-positive guard: a genuinely in-flight conference turn.
  if (S.processing && S._confTurnId && S._confTurnId === c.activeTurnId) return 'SKIPPED_LIVE';
  if (!c.activeTurnId) return 'INELIGIBLE';
  if (c._afterTurn) return 'INELIGIBLE';                       // a deliberate stop/pause transition is pending
  // Agreed scope: recover ONLY committed turns (pendingRetry === null). ANY
  // non-null pendingRetry (scheduled/dispatching/claiming, live or expired) is
  // owned by the credential-retry reconciler; never take it over here.
  if (c.pendingRetry) return 'INELIGIBLE';
  if (c.status === 'running') {
    try {
      c.retryGen = (c.retryGen || 0) + 1;                     // invalidate any stale confRetryFire timer
      confDispatch(S, c.activeTurnId, { isRetry: true });     // reuse the durable turn id; re-emit the prompt
      console.log('[Bridge] [CONF_WATCHDOG_V1] recovered running-orphan', S.key, c.activeTurnId);
      return 'RECOVERED';
    } catch (e) { console.log('[Bridge] [CONF_WATCHDOG_V1] recover failed:', e.message); return 'ERROR'; }
  }
  if (c.status === 'paused') {
    const reason = String(c.pausedReason || '');
    const safe = /^The active turn was interrupted \(/.test(reason) && !/cancel|reset|\buser\b/i.test(reason);
    if (!safe) return 'INELIGIBLE';
    try { confResume(S); console.log('[Bridge] [CONF_WATCHDOG_V1] resumed interrupted-pause', S.key); return 'RECOVERED'; }
    catch (e) { console.log('[Bridge] [CONF_WATCHDOG_V1] resume failed:', e.message); return 'ERROR'; }
  }
  return 'INELIGIBLE';
}
function confResumeRetries() {
  let files = [];
  try { files = fs.existsSync(CONF_DIR) ? fs.readdirSync(CONF_DIR).filter(function (f) { return f.endsWith('.json'); }) : []; } catch (e) { return; }
  for (const f of files) {
    let c; try { c = JSON.parse(fs.readFileSync(path.join(CONF_DIR, f), 'utf8')); } catch (e) { continue; }
    if (!c || c.status === 'superseded' || !c.pendingRetry) continue;
    const key = f.replace(/\.json$/, '');
    try {
      let S = clientSessions.get(key);
      if (!S) { S = makeSession(key); S.conf = c; restoreRoom(S); clientSessions.set(key, S); }
      else if (!S.conf) S.conf = c;
      confReclaimRetry(S);
    } catch (e) { console.log('[Bridge] [CONF_CRED_RETRY_V1] resume-retry failed for', key, '-', e.message); }
  }
}

// [CONF_TASKTYPE_V1] Auto-classify a conference brief as a 'fix' or a 'feature' via a
// zero-cost keyword heuristic. Returns { type:'fix'|'feature', confidence, auto:true }.
// Deliberately NOT a silent default: the lead announces the detected type on the first
// turn and confirms with the user when confidence is low (see confRolePreamble).
const _CONF_FIX_RE = /\b(fix(es|ed|ing)?|bug|broken|break(s|ing)?|errors?|crash(es|ed|ing)?|regress(ion|ed)?|fail(s|ed|ing|ure)?|not working|does ?n'?t work|does not work|wrong|incorrect|stuck|hang(s|ing)?|freeze|glitch|defect|misbehav\w*|stack trace|exception|throws?|debug|troubleshoot|broke)\b/gi;
const _CONF_FEAT_RE = /\b(add|adds|adding|new|implement(s|ing|ation)?|build(s|ing)?|create(s|d|ing)?|introduce|support for|feature|enhance(ment)?|enabl(e|ing)|integrat(e|ion)|extend|redesign|ability to|make it possible|so that (i|we|users|it) can)\b/gi;
function confClassifyTaskType(brief) {
  const t = String(brief || '');
  const fixHits = (t.match(_CONF_FIX_RE) || []).length;
  const featHits = (t.match(_CONF_FEAT_RE) || []).length;
  let type, confidence;
  if (fixHits === 0 && featHits === 0) { type = 'fix'; confidence = 'low'; }
  else if (fixHits === featHits) { type = 'feature'; confidence = 'low'; }   // tie: lean feature but flag low so the lead confirms
  else {
    type = (fixHits > featHits) ? 'fix' : 'feature';
    confidence = (Math.abs(fixHits - featHits) >= 2) ? 'high' : 'medium';
  }
  return { type, confidence, auto: true };
}

// [BUBBLE_TS_V1] A row's creation instant is minted by the ORIGINATING client so its own
// optimistic bubble and every other device show the same number immediately. Never trusted
// blindly: it must be an integer within 5 minutes of server time, else the server
// substitutes its own (and the caller echoes the correction back to the sender).
const ROW_TS_SKEW_MS = 5 * 60 * 1000;
function confValidRowTs(v) {
  return (Number.isInteger(v) && Math.abs(v - Date.now()) <= ROW_TS_SKEW_MS) ? v : Date.now();
}
function confStart(S, brief, opts) {
  opts = opts || {};
  const lead = (opts.leadEngine === 'codex') ? 'codex'
             : (opts.leadEngine === 'claude') ? 'claude'
             : ((S.engineOverride === 'codex' || S.engineOverride === 'claude') ? S.engineOverride : currentEngine());
  const review = lead === 'claude' ? 'codex' : 'claude';
  let maxRounds = parseInt(opts.maxRounds, 10);
  if (!(maxRounds >= 1 && maxRounds <= CONF_HARD_ROUND_CAP)) maxRounds = CONF_MAX_ROUNDS_DEFAULT;
  const _ttOverride = (opts.taskType === 'fix' || opts.taskType === 'feature')   // [CONF_TASKTYPE_V1]
    ? { type: opts.taskType, confidence: 'high', auto: false } : null;
  const _tt = _ttOverride || confClassifyTaskType(brief);
  S.conf = {
    version: 2, status: 'running',
    stage: 'diagnosis', subphase: 'lead', round: 1, maxRounds,
    leadEngine: lead, reviewEngine: review, nextEngine: lead,
    brief: String(brief || '').slice(0, 20000),
    briefDisplay: (typeof opts.displayText === 'string' && opts.displayText) ? opts.displayText.slice(0, 20000) : null,   // [CONF_USERROW_IDENTITY_V1]
    taskType: _tt.type, taskTypeConfidence: _tt.confidence, taskTypeAuto: _tt.auto,   // [CONF_TASKTYPE_V1]
    task: (opts.task || null), startReqId: (typeof opts.reqId === 'string' ? opts.reqId : null),
    activeTurnId: null, log: [], stageVerdicts: {}, lastByEngine: {}, pendingInterject: [],
    spawnRetries: 0, pendingRetry: null, retryGen: 0,   // [CONF_CRED_RETRY_V1]
    createdAt: Date.now(),
    briefCreatedAt: confValidRowTs(opts.rowTs),   // [BUBBLE_TS_V1] absent on pre-deploy conferences => brief stays unstamped
  };
  S._confRecovered = true;
  confClearDenials(S.key);
  confSave(S);
  confMirrorToChat(S.key, S.conf);   // [CONF_CONTAINED_V1]
  console.log('[Bridge] [CONFERENCE_V2] start room', S.key, 'lead=' + lead, 'rounds=' + maxRounds, 'taskType=' + _tt.type + '/' + _tt.confidence);
  S.send({ type: 'conf_started', reqId: S.conf.startReqId || null, task: S.conf.task || null, leadEngine: lead, reviewEngine: review, maxRounds, brief: S.conf.brief, taskType: _tt.type,
           stage: 'diagnosis', stageLabel: confStageLabel('diagnosis', _tt.type) });
  try { confRegisterRoom(S); } catch (e) {}   // [CONF_ROOM_ASSOC_V1] already-real room fast path
  confDispatch(S, null, { firstSpawn: true });   // [ROOM_INSTR_INJECT_V1] append room instructions on the first conference dispatch
}

function confValidReqId(r) { return typeof r === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(r); }

// [CONF_TASK_ASSOC_V1] Canonicalize a task decision server-side. Never trusts client
// title/metadata: for a linked task it re-reads the task file and returns the
// server's own {id,file,title}. Returns {status:'none'|'linked'|'invalid'}.
// [CONF_TASK_STORE_V1] The authoritative task store is MariaDB; the .md file is
// written asynchronously by org_bridge_syncd. A task created seconds ago has no
// .md yet, so the file-only check below used to reject it and the client replayed
// the whole task-association popup — the "runs twice" defect. Fall back to the
// task API (same JWT => same user) when the file is not there yet.
async function taskFromApi(file) {
  const jwt = bridgeTaskJwt(); if (!jwt) return null;
  try {
    const r = await fetch(BRIDGE_TASK_API, { headers: { Authorization: 'Bearer ' + jwt }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const d = await r.json();
    const list = (d && Array.isArray(d.tasks)) ? d.tasks : [];
    for (const t of list) {
      if (t && String(t.file) === file) {
        return { id: String(t.id || '').slice(0, 16), file: file, title: String(t.title || '').slice(0, 200) };
      }
    }
  } catch {}
  return null;
}
async function confCanonicalTask(decision, task) {
  if (decision === 'none') return { status: 'none', task: null };
  if (decision === 'linked') {
    const file = (task && typeof task.file === 'string') ? task.file : '';
    if (!/^task-[a-z0-9-]+\.md$/.test(file)) return { status: 'invalid' };
    try {
      const full = path.join(TASKS_DIR, file);
      if (fs.existsSync(full)) {
        const t = parseTaskFile(full);
        if (t) return { status: 'linked', task: { id: String(t.id || '').slice(0, 16), file: file, title: String(t.title || '').slice(0, 200) } };
      }
    } catch {}
    const api = await taskFromApi(file);   // [CONF_TASK_STORE_V1]
    if (api) return { status: 'linked', task: api };
    return { status: 'invalid' };
  }
  return { status: 'invalid' };
}

// [CONF_TASK_ASSOC_V1] Single entry for a conference chat/conf_start message.
// Order is critical: (1) idempotent replay of an already-accepted start BEFORE the
// interjection fork, so a retried first message never becomes a double interjection;
// (2) active conference -> interjection (unchanged); (3) fresh start requires a valid
// reqId AND a valid taskDecision, else fail closed with conf_need_task.
async function confTryStart(S, brief, msg, opts) {   // [CONF_USERROW_IDENTITY_V1] opts.displayText is SERVER-derived
  const c = S.conf;
  const reqId = msg && msg.reqId;
  if (c && c.startReqId && confValidReqId(reqId) && reqId === c.startReqId) {
    confSendStatus(S);
    if (Array.isArray(c.log) && c.log.length) {
      S.send({ type: 'conf_sync', userRowIdentity: 1, roomId: S.key, task: c.task || null, startReqId: c.startReqId || null, messages: confDisplayMessages(S.key, c),
               status: c.status, stage: c.stage, stageLabel: confStageLabel(c.stage, c.taskType), subphase: c.subphase,
               round: c.round, maxRounds: c.maxRounds, restriction: confRestrictionMode(c),
               leadEngine: c.leadEngine, reviewEngine: c.reviewEngine });
    } else {
      S.send({ type: 'conf_started', reqId: c.startReqId || null, task: c.task || null, leadEngine: c.leadEngine,
               reviewEngine: c.reviewEngine, maxRounds: c.maxRounds, brief: c.brief,
               stage: c.stage, stageLabel: confStageLabel(c.stage, c.taskType) });
    }
    return;
  }
  if (c && (c.status === 'running' || c.status === 'paused')) {
    const _tid = confInterject(S, brief, { interjectId: msg && msg.interjectId, displayText: (opts && opts.displayText) || null, rowTs: (opts && opts.rowTs) });   // [CONF_USERROW_IDENTITY_V1] [BUBBLE_TS_V1]
    if (c.status === 'paused') confResume(S);
    return _tid;
  }
  // [CONF_NEEDTASK_RECOVER_V1] A rejected start still contains the user's words. Echo the room and
  // the text so the client can hold it as THAT room's draft instead of silently losing it.
  const _ndText = String(brief || '').slice(0, 8000);
  if (!confValidReqId(reqId)) { S.send({ type: 'conf_need_task', reason: 'reqid', reqId: (typeof reqId === 'string' ? reqId : null), roomId: S.key, text: _ndText }); return; }
  const dec = await confCanonicalTask(msg && msg.taskDecision, msg && msg.task);
  if (dec.status === 'invalid') { S.send({ type: 'conf_need_task', reason: 'task', reqId: reqId, roomId: S.key, text: _ndText }); return; }
  confStart(S, brief, { leadEngine: msg && msg.leadEngine, maxRounds: msg && msg.maxRounds, task: dec.task, reqId: reqId, taskType: msg && msg.taskType, displayText: (opts && opts.displayText) || null, rowTs: (opts && opts.rowTs) });   // [CONF_TASKTYPE_V1] [BUBBLE_TS_V1]
}

// [CONF_USERROW_IDENTITY_V1] Broadcast one user row to a room's OTHER sockets. A conference
// interjection carries the canonical mid so every device renders the SAME row the server
// logged, instead of each minting a private client-owned copy.
function _confBcastUser(S, fromWs, text, mid, ts, toSenderToo) {
  // [BUBBLE_TS_V1] ts is the ratified creation instant; when the server had to REPLACE a
  // skewed client value, toSenderToo echoes it back so the sender's optimistic bubble is
  // corrected and no device is left showing a different time.
  const frame = { type: 'user_msg', text: text };
  if (mid) frame.mid = mid;
  if (Number.isFinite(ts)) frame.ts = ts;
  const json = JSON.stringify(frame);
  for (const sock of S.sockets) {
    if ((toSenderToo || sock !== fromWs) && sock.readyState === WebSocket.OPEN) sock.send(json);
  }
}
// The id is minted by the client and ends up inside a querySelector('[data-mid="..."]'),
// so the charset is a strict whitelist; anything else falls back to a server-random id.
function confValidInterjectId(v) { return typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v); }
function confInterject(S, text, opts) {
  const c = S.conf; if (!c) return null;
  opts = opts || {};
  c.pendingInterject = c.pendingInterject || [];
  const _itext = String(text || '').slice(0, 8000);
  // [CONF_USERROW_IDENTITY_V1] Display text is derived by the CALLER from the server's own
  // inputs — never a client-supplied string, and never used to build the engine prompt.
  const _disp = (typeof opts.displayText === 'string' && opts.displayText) ? opts.displayText.slice(0, 8000) : null;
  c.log = c.log || [];
  // [CONF_USERROW_IDENTITY_V1] Deterministic identity: the projected row's mid becomes
  // conf:interject-<iid>, which is exactly what the client already painted — one row, not two.
  const turnId = confValidInterjectId(opts.interjectId)
    ? ('interject-' + opts.interjectId)
    : ('interject-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6));
  // Idempotent replay: the same id must never queue a second delivery to the engines nor
  // append a second row. It still returns the canonical id so the caller can ack/broadcast.
  for (const _e of c.log) {
    if (_e && _e.turnId === turnId) {
      console.log('[Bridge] [CONF_USERROW_IDENTITY_V1] duplicate interjection ignored', turnId, 'room', S.key);
      return turnId;
    }
  }
  c.pendingInterject.push({ text: _itext, ttl: 2 });
  // [CONF_INTERJECT_LOG_V2] Record it in the authoritative log so it survives conf_sync /
  // confMirrorToChat repaints. Insert BEFORE a trailing auto-conclusion so the existing
  // "pop the conclusion on resume" checks still see the conclusion last.
  const _at = (c.log.length && c.log[c.log.length - 1].role === 'conclusion') ? c.log.length - 1 : c.log.length;
  c.log.splice(_at, 0, { turnId: turnId,
                         engine: null, role: 'user', stage: c.stage, subphase: c.subphase, round: c.round,
                         text: _itext, displayText: _disp, verdict: null, verdictStage: null, ts: Date.now(), rowCreatedAt: confValidRowTs(opts.rowTs) });   // [BUBBLE_TS_V1]
  confSave(S);
  try { confMirrorToChat(S.key, c); } catch (e) {}
  if (c.status === 'paused') { S.send({ type: 'status', text: 'Interjection saved — resume the conference to deliver it.' }); }
  else S.send({ type: 'status', text: 'Interjection queued — it will reach both engines on the next turn.' });
  return turnId;   // [CONF_USERROW_IDENTITY_V1] canonical identity for the ack + cross-device broadcast
}

function confPause(S) {
  const c = S.conf; if (!c || (c.status !== 'running')) return;
  c.retryGen = (c.retryGen || 0) + 1;   // [CONF_CRED_RETRY_V1] kill any pending retry timer
  if (c.activeTurnId) { c._afterTurn = 'pause'; confSave(S); S.send({ type: 'status', text: 'Pausing after the current turn finishes…' }); }
  else { c.status = 'paused'; confSave(S); confSendStatus(S); }
}
function confResume(S) {
  const c = S.conf; if (!c || c.status !== 'paused') return;
  // [CONF_CRED_RETRY_V1] A deliberate resume grants a fresh credential-attempt budget and
  // re-dispatches the SAME stranded turn (never mints a new one / double-consumes interjections).
  if (c.activeTurnId && (c.pendingRetry || (c.spawnRetries || 0) > 0 || c.limitPaused)) {   // [CONF_LIMIT_PAUSE_V1]
    c.spawnRetries = 0; c.pendingRetry = null; c.limitPaused = false; c.retryGen = (c.retryGen || 0) + 1;
    c.status = 'running'; c.pausedReason = null; c._afterTurn = null;
    let _retract = [];   // [CONF_ROWID_V1] the ONE legal delete: an explicitly retracted conclusion
    if (c.concluded && Array.isArray(c.log) && c.log.length && c.log[c.log.length - 1].role === 'conclusion') { const _p = c.log.pop(); c.concluded = false; if (_p && _p.turnId) _retract = ['conf:' + _p.turnId]; }
    confSave(S); confMirrorToChat(S.key, c, { retractMids: _retract }); confSendStatus(S);
    confDispatch(S, c.activeTurnId, { isRetry: true });
    return;
  }
  // [CONFERENCE_CONCLUDE_V1] Resuming retracts any interim auto-conclusion appended at
  // the pause, so a continued conference doesn't leave a stale summary mid-transcript.
  // A fresh conclusion is produced at the next terminal state (c.concluded reset).
  if (c.concluded && Array.isArray(c.log) && c.log.length && c.log[c.log.length - 1].role === 'conclusion') {
    const _popped = c.log.pop();
    const _retractMids = (_popped && _popped.turnId) ? ['conf:' + _popped.turnId] : [];   // [CONF_ROWID_V1]
    c.concluded = false;
    c.status = 'running'; c.pausedReason = null; c._afterTurn = null; confSave(S);
    confMirrorToChat(S.key, c, { retractMids: _retractMids });   // [CONF_CONTAINED_V1]
    // Repaint the authoritative log so the retracted conclusion disappears everywhere.
    if (Array.isArray(c.log) && c.log.length) {
      S.send({ type: 'conf_sync', userRowIdentity: 1, roomId: S.key, task: c.task || null, startReqId: c.startReqId || null, messages: confDisplayMessages(S.key, c), status: c.status, stage: c.stage, stageLabel: confStageLabel(c.stage, c.taskType),
               subphase: c.subphase, round: c.round, maxRounds: c.maxRounds, restriction: confRestrictionMode(c),
               leadEngine: c.leadEngine, reviewEngine: c.reviewEngine });
    }
    confSendStatus(S);
    confDispatch(S);
    return;
  }
  c.status = 'running'; c.pausedReason = null; c._afterTurn = null; confSave(S);
  confSendStatus(S);
  confDispatch(S);
}
function confStop(S) {
  const c = S.conf; if (!c) return;
  if (c.status === 'running' && c.activeTurnId) { c._afterTurn = 'stop'; confSave(S); S.send({ type: 'status', text: 'Stopping after the current turn finishes…' }); return; }
  c.status = 'stopped'; c.activeTurnId = null; c.pendingRetry = null; c.retryGen = (c.retryGen || 0) + 1; confSave(S); confSendStatus(S); S.send({ type: 'done', code: 0 });
}

// A disallowed mutation was blocked by the shim during a discussion turn: pause the
// whole conference with a visible policy event instead of silently continuing.
function confPolicyPause(S, detail) {
  const c = S.conf; if (!c) return;
  c.status = 'paused';
  c.pausedReason = 'Policy: a disallowed action was blocked during ' + confStageLabel(c.stage, c.taskType) +
    (detail ? ' (' + detail + ')' : '') + '. The conference was paused for your review.';
  c.activeTurnId = null; S._confTurnId = null; c.pendingRetry = null; c.retryGen = (c.retryGen || 0) + 1;
  confSave(S); confPushConclusion(S, c.pausedReason); confSendStatus(S);
  S.send({ type: 'conf_policy', stage: c.stage, detail: detail || null, reason: c.pausedReason });
  S.send({ type: 'done', code: 0 });
}

// [CONFERENCE_CONCLUDE_V1] Deterministic, engine-free closing summary. Used ONLY on
// terminal paths that lack a usable final-stage synthesis (paused / stopped / blocked /
// policy-pause / empty-or-junk final), so the chat always ends with a visible outcome
// even when the engines never converged (e.g. the reviewer could not run verification).
function confComposeConclusion(c, reason) {
  const stagesSeen = [];
  for (const e of ((c && c.log) || [])) { const st = e.stage; if (st && e.role !== 'conclusion' && e.role !== 'user' && !stagesSeen.includes(st)) stagesSeen.push(st); }   // [CONF_INTERJECT_LOG_V2] user turns aren't stages
  const parts = [];
  parts.push('## 🏁 Conference concluded (automatic summary)');
  parts.push(reason || c.pausedReason || 'The conference ended before a verified final synthesis.');
  if (stagesSeen.length) parts.push('**Progress:** ' + stagesSeen.map(confStageLabel).join(' → ') + ' · reached **' + confStageLabel(c.stage, c.taskType) + '**.');
  parts.push('_No verified Final synthesis was produced, so this is a deterministic summary. The full turn-by-turn discussion is above; resume the conference to continue, adjust the brief, or stop._');
  return parts.join('\n\n');
}
// Push the summary into the authoritative log EXACTLY ONCE (guarded by c.concluded),
// persist it, and broadcast it as a normal conference message so it renders in order.
function confPushConclusion(S, reason) {
  const c = S.conf;
  if (!c || c.concluded) return;
  c.concluded = true;
  c.log = c.log || [];
  const text = confComposeConclusion(c, reason);
  const turnId = 'conclusion-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);   // [CONF_ROWID_V1] ids are identities now
  const _concludedAt = Date.now();   // [BUBBLE_TS_V1]
  c.log.push({ turnId, engine: c.leadEngine, role: 'conclusion', stage: c.stage, subphase: c.subphase,
               round: c.round, text, verdict: null, verdictStage: null, ts: _concludedAt, rowCreatedAt: _concludedAt });
  confSave(S);
  S.send({ type: 'conf_msg', turnId, engine: c.leadEngine, role: 'conclusion', stage: c.stage,
           stageLabel: confStageLabel(c.stage, c.taskType), subphase: c.subphase, round: c.round, text,
           verdict: null, remainingIssues: [], ts: _concludedAt });   // [BUBBLE_TS_V1]
}

// [CONF_TASK_COMPLETE_V1] When a conference finishes SUCCESSFULLY, auto-complete every
// still-open task linked to this room via task_rooms. Fail-soft: bounded timeout, every
// outcome logged (incl. the no-JWT skip), and never awaited in the conference-completion
// path so a task-side failure cannot alter or delay the conference result. Idempotency,
// atomicity (status+timestamp+note) and concurrency-safety live in the Laravel endpoint.
function confCompleteLinkedTasks(S) {
  try {
    const key = S && S.key;
    if (!key || String(key).startsWith('draft-')) return;   // only canonical, shareable keys are linkable
    const jwt = bridgeTaskJwt();
    if (!jwt) { console.log('[Bridge] [CONF_TASK_COMPLETE_V1] no task JWT for this pane — skipping task auto-complete', key); return; }
    const url = BRIDGE_TASK_API + '/complete-by-room';
    fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
      body: JSON.stringify({ room_key: key }),
      signal: AbortSignal.timeout(5000),
    })
      .then(async (r) => {
        let j = null; try { j = await r.json(); } catch {}
        if (r.ok) console.log('[Bridge] [CONF_TASK_COMPLETE_V1] room', key, 'completed=' + JSON.stringify((j && j.completed) || []), 'already=' + JSON.stringify((j && j.already) || []));
        else console.log('[Bridge] [CONF_TASK_COMPLETE_V1] HTTP', r.status, 'room', key);
      })
      .catch((e) => console.log('[Bridge] [CONF_TASK_COMPLETE_V1] error', (e && e.message) || e, 'room', key));
  } catch (e) { try { console.log('[Bridge] [CONF_TASK_COMPLETE_V1] fatal', e && e.message); } catch {} }
}

function confComplete(S, finalStatus) {
  const c = S.conf;
  c.status = finalStatus || 'done'; c.finishedAt = Date.now(); c.activeTurnId = null;
  let genuineFinal = false;   // [CONF_TASK_COMPLETE_V2] true ONLY on a real, non-junk final synthesis
  // [CONFERENCE_CONCLUDE_V1] A GOOD final-stage turn IS the conclusion (no mechanical
  // recap that would duplicate/dilute it). Only fall back to the deterministic summary
  // when there is no usable final response (stopped early, or final produced empty/junk).
  if (c.stage === 'final' && c.status === 'done') {
    const lastFinal = ((c.log || []).slice().reverse()).find(e => e.stage === 'final' && e.role !== 'conclusion');
    const good = lastFinal && String(lastFinal.text || '').trim().length > 0 && !_CONF_JUNK_RE.test(lastFinal.text || '');
    if (good) { c.concluded = true; genuineFinal = true; }
    else confPushConclusion(S, 'The final synthesis did not produce usable output; summarising automatically.');
  } else {
    confPushConclusion(S, c.pausedReason || 'The conference was stopped before a verified final synthesis.');
  }
  confClearDenials(S.key);
  confSave(S);
  confMirrorToChat(S.key, c);   // [CONF_CONTAINED_V1]
  confSendStatus(S);
  S.send({ type: 'done', code: 0 });
  if (genuineFinal) { try { confCompleteLinkedTasks(S); } catch (e) {} }   // [CONF_TASK_COMPLETE_V2] auto-complete ONLY on a genuine final synthesis, not the deterministic-summary fallback
  console.log('[Bridge] [CONFERENCE_V2] conference', c.status, 'room', S.key, 'stage', c.stage);
  return true;
}

// Staged state machine, called after a turn's response is durably recorded.
function confAdvance(S, engine, verdict, meta) {
  const c = S.conf;
  meta = meta || {};
  if (verdict === 'blocked') {
    c.status = 'paused'; c.activeTurnId = null;
    // [CONF_BLOCKED_TO_LEAD_V1] Blocked means "needs the user's answer folded into the
    // proposal". Point the next turn at the LEAD; otherwise a resume re-runs the same
    // reviewer against the same unchanged text, which can only block again.
    if (c.stage !== 'final') { c.subphase = 'lead'; c.nextEngine = c.leadEngine; c.stageVerdicts = {}; }
    c.pausedReason = 'An engine reported it is blocked during ' + confStageLabel(c.stage, c.taskType) + ' and needs your input.';
    confSave(S); confPushConclusion(S, c.pausedReason); confSendStatus(S); S.send({ type: 'done', code: 0 });
    return true;
  }
  const enterStage = (next) => { c.stage = next; c.round = 1; c.subphase = 'lead'; c.nextEngine = c.leadEngine; c.stageVerdicts = {}; c.spawnRetries = 0; c.pendingRetry = null; c.retryGen = (c.retryGen || 0) + 1; };
  const pauseNoConsensus = (why) => { c.status = 'paused'; c.pausedReason = why; c.activeTurnId = null; confSave(S); confPushConclusion(S, why); confSendStatus(S); S.send({ type: 'done', code: 0 }); };
  // [CONFERENCE_V2 FSMFIX] Absolute safety valve: past the hard round cap the conference
  // STOPS (terminal) rather than pausing — a paused/resumed loop must never be unbounded.
  const hardCapStop = () => { c.stage = 'implementation'; c.subphase = 'lead'; c.nextEngine = c.leadEngine; c.stageVerdicts = {}; return confComplete(S, 'stopped'); };

  if (c.stage === 'diagnosis' || c.stage === 'solution_design') {
    if (c.subphase === 'lead') {
      c.subphase = 'review'; c.nextEngine = c.reviewEngine;
    } else {
      const both = c.stageVerdicts[c.leadEngine] === 'approve' && c.stageVerdicts[c.reviewEngine] === 'approve';
      if (both) {
        enterStage(c.stage === 'diagnosis' ? 'solution_design' : 'implementation');
      } else {
        c.round++;
        if (c.round > CONF_HARD_ROUND_CAP) { c.pausedReason = 'Hard round cap reached in ' + confStageLabel(c.stage, c.taskType) + '.'; return hardCapStop(); }
        // Return to the LEAD so a resume makes forward progress (not re-run the reviewer).
        c.subphase = 'lead'; c.nextEngine = c.leadEngine; c.stageVerdicts = {};
        if (c.round > c.maxRounds) {
          pauseNoConsensus('No consensus reached in ' + confStageLabel(c.stage, c.taskType) + ' within ' + c.maxRounds +
            ' rounds. Resume to let the lead try again, adjust the brief, or stop.');
          return true;
        }
      }
    }
  } else if (c.stage === 'implementation') {
    // [CONFERENCE_V2 FSMFIX] Only hand to the reviewer when the LEAD actually produced a
    // complete, well-formed implementation turn. Incomplete / malformed / errored /
    // usage-limited / self-declared-not-done turns must NOT advance to verification —
    // otherwise the reviewer keeps rejecting "no new evidence" and rounds burn out.
    const junk = _CONF_JUNK_RE.test(String(meta.visible || ''));
    const okImpl = (engine === c.leadEngine) && verdict === 'approve' && meta.verdictStage === 'implementation' && !junk;
    if (okImpl) {
      c.stage = 'verification'; c.subphase = 'review'; c.nextEngine = c.reviewEngine; c.stageVerdicts = {};
    } else {
      // Stay on implementation/lead so a resume retries the lead (e.g. after usage resets).
      c.subphase = 'lead'; c.nextEngine = c.leadEngine; c.stageVerdicts = {};
      const why = junk
        ? 'The lead could not complete implementation (engine usage/rate limit or a transient error). Resume once ' + (c.leadEngine === 'claude' ? 'Claude' : 'Codex') + ' is available again.'
        : ((verdict === 'revise' && meta.verdictStage === 'implementation')
            ? 'The lead reports implementation is not yet complete. Resume to let the lead continue the work.'
            : 'The implementation turn was incomplete or malformed (no valid implementation-stage verdict). Resume to let the lead complete it.');
      pauseNoConsensus(why);
      return true;
    }
  } else if (c.stage === 'verification') {
    if (c.stageVerdicts[c.reviewEngine] === 'approve') {
      c.stage = 'final'; c.subphase = 'final'; c.nextEngine = c.leadEngine; c.stageVerdicts = {};
    } else {
      c.round++;
      if (c.round > CONF_HARD_ROUND_CAP) { c.pausedReason = 'Hard round cap reached in Verification.'; return hardCapStop(); }
      // [CONFERENCE_V2 FSMFIX] Always return to the implementation LEAD for forward progress
      // (never leave the paused state pointed at the reviewer, which can only re-reject).
      c.stage = 'implementation'; c.subphase = 'lead'; c.nextEngine = c.leadEngine; c.stageVerdicts = {};
      if (c.round > c.maxRounds) {
        pauseNoConsensus('Verification did not pass within ' + c.maxRounds + ' rounds. Resume to let ' +
          (c.leadEngine === 'claude' ? 'Claude' : 'Codex') + ' (lead) continue implementation, adjust, or stop.');
        return true;
      }
    }
  } else if (c.stage === 'final') {
    return confComplete(S, 'done');
  }

  if (c._afterTurn === 'stop') { c._afterTurn = null; return confComplete(S, 'stopped'); }
  if (c._afterTurn === 'pause') { c._afterTurn = null; c.status = 'paused'; c.activeTurnId = null; confSave(S); confSendStatus(S); S.send({ type: 'done', code: 0 }); return true; }
  confSave(S);
  setTimeout(() => { try { if (confActive(S)) confDispatch(S); } catch (e) { console.log('[Bridge] [CONFERENCE_V2] advance-dispatch failed:', e.message); } }, 400);
  return true;
}

// A conference turn completed on 'engine'. Record it (server-authoritative) BEFORE
// advancing. Idempotent: a completion that doesn't match the active turn is ignored.
function confFinishTurn(S, engine) {
  const c = S.conf;
  if (!c || (c.status !== 'running' && c.status !== 'stopping')) return false;
  if (!S._confTurnId || S._confTurnId !== c.activeTurnId) { console.log('[Bridge] [CONFERENCE_V2] stale/duplicate finish ignored', S.key); return false; }
  const raw = String(c._acc || c._accParts || '').trim();
  if (confIsLimitTurn(raw, S, c.stage)) { confLimitPause(S, engine); return true; }   // [CONF_LIMIT_PAUSE_V1] no verdict, no round, no log entry
  const isFinal = (c.stage === 'final');
  const parsed = isFinal ? { verdict: { verdict: 'approve', stage: 'final', remainingIssues: [] }, visible: raw }
                         : confExtractVerdict(raw, c.stage);
  const turnId = c.activeTurnId;
  const role = (engine === c.leadEngine) ? 'lead' : 'reviewer';
  c.log = c.log || [];
  const _rowCreatedAt = Number.isFinite(c.activeTurnStartedAt) ? c.activeTurnStartedAt : Date.now();   // [BUBBLE_TS_V1]
  c.log.push({ turnId, engine, role, stage: c.stage, subphase: c.subphase, round: c.round,
               text: parsed.visible, verdict: parsed.verdict.verdict, verdictStage: parsed.verdict.stage || null, ts: Date.now(), rowCreatedAt: _rowCreatedAt });
  c.lastByEngine = c.lastByEngine || {}; c.lastByEngine[engine] = parsed.visible;
  c.stageVerdicts = c.stageVerdicts || {}; c.stageVerdicts[engine] = parsed.verdict.verdict;
  c.activeTurnId = null; S._confTurnId = null; c._acc = ''; c._accParts = ''; S._confResultErr = null;   // [CONF_LIMIT_PAUSE_V1]
  c.spawnRetries = 0; c.pendingRetry = null; c.retryGen = (c.retryGen || 0) + 1;   // [CONF_CRED_RETRY_V1]
  confSave(S);   // persist response + cleared active turn BEFORE advancing
  confMirrorToChat(S.key, c);   // [CONF_CONTAINED_V1]
  S.send({ type: 'conf_msg', turnId, engine, role, stage: c.stage, stageLabel: confStageLabel(c.stage, c.taskType),
           subphase: c.subphase, round: c.round, text: parsed.visible, verdict: parsed.verdict.verdict, remainingIssues: parsed.verdict.remainingIssues, ts: _rowCreatedAt });   // [BUBBLE_TS_V1]
  // [CONFERENCE_V2] If the shim blocked a disallowed mutation during this turn, pause (fail-closed, visible).
  const denials = confReadDenials(S.key);
  if (denials.length) { const d = denials[denials.length - 1]; confPolicyPause(S, (d && d.tool) ? d.tool : null); return true; }
  return confAdvance(S, engine, parsed.verdict.verdict, { verdictStage: parsed.verdict.stage, visible: parsed.visible });
}

// Re-derive server state on attach / after a restart. Single-owner recovery:
// coordinates with the pending-turn journal so only one mechanism resumes a turn.
// A fresh spawn re-reads the persisted stage, so Claude/Codex come back with the
// correct restriction flags before any turn replays.
function confRecover(S) {
  const disk = confLoad(S.key);
  if (!disk) return;
  let _diskMtime = 0; try { _diskMtime = fs.statSync(confFile(S.key)).mtimeMs; } catch (e) {}   // [CONF_LIMIT_PAUSE_V1]
  // [CONF_SUPERSEDED_IDLE_V1] Tell the client this room has no live conference before returning,
  // otherwise a client that adopted conference mode for the old key keeps tagging its messages.
  if (disk.status === 'superseded') { try { S.send({ type: 'conf_status', status: 'idle', roomId: S.key }); } catch (e) {} return; }   // inert tombstone from an atomic rekey
  if (!S.conf) { S.conf = disk; S._confLoadedMtime = _diskMtime; }
  else if (_diskMtime > (S._confLoadedMtime || 0) && !S.processing) { S.conf = disk; S._confLoadedMtime = _diskMtime; }   // [CONF_LIMIT_PAUSE_V1] out-of-band disk re-arm surfaces without a restart
  const c = S.conf;
  try { confRegisterRoom(S); } catch (e) {}   // [CONF_ROOM_ASSOC_V1]
  confSendStatus(S);
  if (Array.isArray(c.log) && c.log.length) {
    S.send({ type: 'conf_sync', userRowIdentity: 1, roomId: S.key, task: c.task || null, startReqId: c.startReqId || null, messages: confDisplayMessages(S.key, c), status: c.status, stage: c.stage, stageLabel: confStageLabel(c.stage, c.taskType),
             subphase: c.subphase, round: c.round, maxRounds: c.maxRounds, restriction: confRestrictionMode(c),
             leadEngine: c.leadEngine, reviewEngine: c.reviewEngine });
  }
  confMirrorToChat(S.key, c);   // [CONF_CONTAINED_V1]
  if (S._confRecovered) return;
  S._confRecovered = true;
  if (c.pendingRetry) { try { confReclaimRetry(S); } catch (e) {} return; }   // [CONF_CRED_RETRY_V1]
  if (c.status !== 'running') return;
  if (S.processing) return;   // a live turn is already running in this process
  let journaled = false;
  try { const j = JSON.parse(fs.readFileSync(pendingFile(S.key), 'utf8')); journaled = !!(j && Array.isArray(j.turns) && j.turns.length); } catch {}
  if (c.activeTurnId) {
    if (RESUME_TURNS && !journaled) {
      console.log('[Bridge] [CONFERENCE_V2] state/journal disagreement — pausing for recovery', S.key);
      c.status = 'paused'; c.pausedReason = 'Recovery: turn state was uncertain after a restart. Resume to continue.';
      confSave(S); confSendStatus(S);
      return;
    }
    console.log('[Bridge] [CONFERENCE_V2] recovering interrupted turn', c.activeTurnId, 'room', S.key);
    clearPending(S.key);
    confDispatch(S, c.activeTurnId);
  } else {
    console.log('[Bridge] [CONFERENCE_V2] resuming between-turns', S.key);
    confDispatch(S);
  }
}
const clientSessions = new Map();   // clientId -> session state (survives reconnects)

// --- Blip recovery journal (gated on RESUME_TURNS) ----------------------------
// Only the bridge process dying (a blip) leaves a journal behind: every in-process
// turn end (success, failure, kill) clears it, so a journal present at startup
// means the turn was interrupted by the restart. Replay re-injects the USER
// prompt (safer than blindly "continuing") against the resumed session, capped to
// avoid loops. All three helpers are no-ops when RESUME_TURNS is unset.
const PENDING_DIR = path.join(process.env.HOME || os.homedir(), '.claude', 'bridge-pending');
function pendingFile(key) { return path.join(PENDING_DIR, String(key).replace(/[^A-Za-z0-9_-]/g, '_') + '.json'); }
// [TASK646C] Durable per-room records for exactly-once + recoverable failures.
const DONE_TTL_MS = timerEnv('DONE_TTL_MS', 7 * 24 * 60 * 60 * 1000);   // [TASK646E] completed reqId stays dedup-able >= max client outbox lifetime (client ages entries to match)
function pendingDoneFile(key) { return path.join(PENDING_DIR, String(key).replace(/[^A-Za-z0-9_-]/g, '_') + '.done.json'); }
function pendingFailedFile(key) { return path.join(PENDING_DIR, String(key).replace(/[^A-Za-z0-9_-]/g, '_') + '.failed.json'); }
function _readJsonSafe(fp, dflt) { try { const v = JSON.parse(fs.readFileSync(fp, 'utf8')); return v == null ? dflt : v; } catch { return dflt; } }
function recordDone(key, reqIds) {   // remember COMPLETED/aborted reqIds so a later resend converges instead of re-running
  if (!Array.isArray(reqIds) || !reqIds.length) return true;   // [TASK646F] nothing to persist = success
  try {
    fs.mkdirSync(PENDING_DIR, { recursive: true });
    const now = Date.now(), fp = pendingDoneFile(key);
    let list = _readJsonSafe(fp, []); if (!Array.isArray(list)) list = [];
    const have = new Set(list.map(e => e && e.id));
    for (const id of reqIds) if (id && !have.has(id)) { list.push({ id, ts: now }); have.add(id); }
    list = list.filter(e => e && (now - (e.ts || 0)) < DONE_TTL_MS);   // [TASK646F] TTL-only retention: cover EVERY identity the 7d client outbox could still resend (no count eviction)
    if (list.length) fs.writeFileSync(fp, JSON.stringify(list)); else { try { fs.unlinkSync(fp); } catch {} }
    return true;
  } catch (e) { return false; }
}
function isReqDone(key, reqId) {
  if (!reqId) return false;
  const now = Date.now();
  const list = _readJsonSafe(pendingDoneFile(key), []);
  return Array.isArray(list) && list.some(e => e && e.id === reqId && (now - (e.ts || 0)) < DONE_TTL_MS);
}
let _failRecSeq = 0;   // [TASK646F]
function recordFailed(key, rec) {   // durable, client-visible failed turn (delivered on attach; removed on failed_ack)
  try {
    fs.mkdirSync(PENDING_DIR, { recursive: true });
    const fp = pendingFailedFile(key);
    let list = _readJsonSafe(fp, []); if (!Array.isArray(list)) list = [];
    // [TASK646E] Preserve EACH queued turn independently. Prefer rec.items ({reqId,text}); fall
    // back to zipping rec.reqIds with a single rec.text (legacy callers) so no queued turn is lost.
    const _items = (Array.isArray(rec.items) && rec.items.length)
      ? rec.items.map(it => ({ reqId: (it && it.reqId) || null, text: (it && it.text) || null }))
      : ((Array.isArray(rec.reqIds) && rec.reqIds.length)
          ? rec.reqIds.map((r, i) => ({ reqId: r || null, text: i === 0 ? (rec.text || null) : null }))
          : (rec.text ? [{ reqId: null, text: rec.text }] : []));
    list.push({ id: 'f-' + Date.now() + '-' + (++_failRecSeq), items: _items, reqIds: _items.map(it => it.reqId).filter(Boolean), reason: String(rec.reason || 'failed'), ts: Date.now() });   // [TASK646F] id enables per-record ack
    const now = Date.now();
    list = list.filter(e => e && (now - (e.ts || 0)) < FAIL_TTL_MS).slice(-20);
    if (list.length) fs.writeFileSync(fp, JSON.stringify(list)); else { try { fs.unlinkSync(fp); } catch {} }
  } catch (e) {}
}
function flushFailed(S, ws) {   // [TASK646F] deliver durable failed records to a socket; KEEP them (replayable) until a failed_ack
  try {
    const fp = pendingFailedFile(S.key);
    const now = Date.now();
    let list = _readJsonSafe(fp, []);
    if (!Array.isArray(list)) list = [];
    const live = list.filter(e => e && (now - (e.ts || 0)) < FAIL_TTL_MS);   // prune only TTL-expired
    if (live.length !== list.length) { try { if (live.length) fs.writeFileSync(fp, JSON.stringify(live)); else fs.unlinkSync(fp); } catch {} }
    if (!live.length) return;
    for (const e of live) {
      const _items = Array.isArray(e.items) ? e.items : (Array.isArray(e.reqIds) ? e.reqIds.map((r, i) => ({ reqId: r, text: i === 0 ? (e.text || null) : null })) : []);
      try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'turn_failed', roomId: S.key, id: e.id || null, items: _items, reqIds: _items.map(it => it && it.reqId).filter(Boolean), reason: e.reason, text: (_items[0] && _items[0].text) || null, durable: true })); } catch (er) {}
    }
  } catch (e) {}
}
function ackFailed(key, ids) {   // [TASK646F] client confirmed receipt -> drop those durable failed records
  if (!Array.isArray(ids) || !ids.length) return;
  try {
    const fp = pendingFailedFile(key);
    let list = _readJsonSafe(fp, []); if (!Array.isArray(list)) return;
    const keep = list.filter(e => e && !ids.includes(e.id));
    if (keep.length !== list.length) { if (keep.length) fs.writeFileSync(fp, JSON.stringify(keep)); else { try { fs.unlinkSync(fp); } catch {} } }
  } catch (e) {}
}
// [TASK646D] One-shot scan of live engine processes (used only at startup replay).
function _scanOrphanProcs() {
  try {
    const out = require('child_process').execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024 });
    const rows = [];
    for (const line of out.split('\n')) { const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/); if (m) rows.push({ pid: +m[1], ppid: +m[2], args: m[3] }); }
    return rows;
  } catch (e) { return []; }
}
// Match a pending journal to a surviving child by its resume identity (session/thread id),
// requiring an engine token in argv so an incidental id substring can't false-match.
function _findOrphanFor(j, procs) {
  const needles = [];
  if (j && j.sessionId) needles.push(String(j.sessionId));
  if (j && j.threadId) needles.push(String(j.threadId));
  if (!needles.length) return null;
  // [TASK646E] PPID===1 means the process was reparented to init — its real parent (the
  // previous bridge) is gone, so this is a TRUE orphan, never a live bridge's active worker.
  return procs.find(p => p.ppid === 1 && /(^|\/|\s)(claude|codex)(\s|$)/.test(p.args) && needles.some(n => n && p.args.includes(n))) || null;
}
function journalPending(S) {
  // [TASK646B] Durability no longer depends on RESUME_TURNS: DURABLE_SEND alone is
  // enough to journal (so a chat can be ACKed only once it is on disk). Returns
  // true when persisted/cleared, false on write error (callers nack+rollback),
  // undefined when gated off (legacy best-effort — no ack, no nack).
  if (!RESUME_TURNS && !DURABLE_SEND) return;
  try {
    if (S.inFlight && S.inFlight.length) {
      fs.mkdirSync(PENDING_DIR, { recursive: true });
      let _attempts = 0;   // [CODEX_DURABLE_V5] carry the replay-attempt count forward so rewrites don't reset the ceiling
      try { const _p = JSON.parse(fs.readFileSync(pendingFile(S.key), 'utf8')); if (_p && _p.attempts) _attempts = _p.attempts; } catch {}
      fs.writeFileSync(pendingFile(S.key), JSON.stringify({ key: S.key, sessionId: S.sessionId || null, threadId: S.threadId || null, engine: S.pendingEngine || S.procEngine || S.engineOverride || null, attempts: _attempts, turns: S.inFlight.slice(), reqIds: (Array.isArray(S._inflightReqIds) ? S._inflightReqIds.slice() : []), ts: Date.now() }));   // [TASK646B] persist reqIds so replay + resend converge
    } else {
      try { fs.unlinkSync(pendingFile(S.key)); } catch {}
    }
    return true;   // [TASK646B]
  } catch (e) { console.log('[Bridge] journalPending failed:', e.message); return false; }
}
function clearPending(key) {
  if (!RESUME_TURNS && !DURABLE_SEND) return;
  let _S; try { _S = clientSessions.get(key); } catch (e) {}
  const _rids = (_S && Array.isArray(_S._inflightReqIds)) ? _S._inflightReqIds.slice() : [];
  // [TASK646F] Persist completion BEFORE removing inflight state. If the .done write fails,
  // keep a recoverable inflight journal marked status:'done' (replay finishes the transition)
  // instead of deleting both and opening a resend-reexecution hole.
  let _cleared = false;
  if (_rids.length) {
    if (recordDone(key, _rids)) { try { fs.unlinkSync(pendingFile(key)); } catch {} _cleared = true; }
    else { try { const j = _readJsonSafe(pendingFile(key), null); if (j) { j.status = 'done'; j.doneReqIds = _rids; j.doneTs = Date.now(); fs.writeFileSync(pendingFile(key), JSON.stringify(j)); _cleared = true; } } catch {} }
  } else {
    try { fs.unlinkSync(pendingFile(key)); } catch {}
    _cleared = true;
  }
  // [TASK646G] Drop in-memory identifiers ONLY once completion is durably recorded OR the journal
  // is durably marked done. If BOTH writes failed, RETAIN them: a later clearPending retries the
  // transition, and live resend-dedup still works for this process lifetime. (A completed turn is
  // never silently forgotten.)
  if (_cleared && _S) { _S._inflightReqIds = []; _S._pendingReqIds = []; }
}
function replayPending() {
  if (!RESUME_TURNS && !DURABLE_SEND) return;
  let files = [];
  try { files = fs.readdirSync(PENDING_DIR).filter(f => f.endsWith('.json') && !f.endsWith('.done.json') && !f.endsWith('.failed.json')); } catch { return; }   // [TASK646G] exclude dedup/failed sidecars — they are not inflight journals and must survive restart
  // [TASK646B] Load reaper poison markers once. A marker is correlated to a journal by
  // session id (claude --resume) OR room id (--mcp-config room:<id>) AND killTs freshness
  // (the turn was journaled within REAP_FRESH_MS BEFORE the kill) — filenames differ, so
  // we match on CONTENT, never on name.
  let markers = [];
  try {
    for (const mf of fs.readdirSync(PENDING_DIR).filter(f => f.endsWith('.reaped'))) {
      const mp = path.join(PENDING_DIR, mf);
      try { const m = JSON.parse(fs.readFileSync(mp, 'utf8')); if (m) markers.push({ file: mp, m }); } catch { try { fs.unlinkSync(mp); } catch {} }
    }
  } catch {}
  const consumeMarker = (mk) => { if (!mk) return; try { fs.unlinkSync(mk.file); } catch {} markers = markers.filter(x => x !== mk); };
  const matchMarker = (j) => markers.find(x => x.m
      && ((j.sessionId && x.m.session && x.m.session === j.sessionId) || (x.m.room && x.m.room === j.key))
      && Number.isFinite(+x.m.killTs)
      && (j.ts || 0) <= (+x.m.killTs + 5000)
      && ((+x.m.killTs) - (j.ts || 0)) <= REAP_FRESH_MS);
  const _itemsOf = (j) => (Array.isArray(j.turns) ? j.turns : []).map((t, i) => ({ reqId: (Array.isArray(j.reqIds) ? j.reqIds : [])[i] || null, text: (typeof t === 'string' ? t : (t && t.text)) || null }));   // [TASK646E] zip turns<->reqIds by index
  const surfaceFailed = (j) => {   // [TASK646F] single delivery path: flush the durable record (ack-tracked) to any attached socket; no-op at startup
    try { const _S = clientSessions.get(j.key); if (_S && _S.sockets) _S.sockets.forEach(w => { try { flushFailed(_S, w); } catch (e) {} }); } catch (e) {}
  };
  const orphanProcs = files.length ? _scanOrphanProcs() : [];   // [TASK646D] one authoritative scan per restart
  for (const f of files) {
    const fp = path.join(PENDING_DIR, f);
    let j; try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { try { fs.unlinkSync(fp); } catch {} continue; }
    if (!j || !Array.isArray(j.turns) || !j.turns.length) { try { fs.unlinkSync(fp); } catch {} continue; }
    // [TASK646F] A completion whose .done write failed last run: finish the transition, never re-dispatch.
    if (j.status === 'done') { if (recordDone(j.key, Array.isArray(j.doneReqIds) ? j.doneReqIds : (Array.isArray(j.reqIds) ? j.reqIds : []))) { try { fs.unlinkSync(fp); } catch {} } continue; }   // [TASK646G] keep retrying until the .done write confirms
    // [TASK646B] A turn we already marked failed: never auto-respawn. Surface it (recoverable)
    // while fresh; drop it once stale so it cannot resurrect much later.
    if (j.status === 'failed') {
      if ((Date.now() - (j.failTs || 0)) < FAIL_TTL_MS) { console.log('[Bridge] [TASK646B] blip-replay: skipping failed turn', j.key, '(recoverable)'); recordFailed(j.key, { items: _itemsOf(j), reason: j.failReason || 'failed' }); surfaceFailed(j, j.failReason || 'failed'); }
      else { try { fs.unlinkSync(fp); } catch {} console.log('[Bridge] [TASK646B] dropping stale failed journal', j.key); }
      continue;
    }
    // [TASK646B] Reaper positively classified this turn's proc as pathological (Rule B): do
    // NOT respawn it (that is the give-up loop). Mark failed + surface recoverable instead.
    const mk = matchMarker(j);
    if (mk) {
      console.log('[Bridge] [TASK646B] blip-replay: reaper-poisoned turn', j.key, 'reason=' + (mk.m.reason || '?') + ' — marking failed, not respawning');
      j.status = 'failed'; j.failTs = Date.now(); j.failReason = 'reaped:' + (mk.m.reason || 'runaway');
      try { fs.writeFileSync(fp, JSON.stringify(j)); } catch {}
      recordFailed(j.key, { items: _itemsOf(j), reason: j.failReason });   // [TASK646C/E] durable per-turn, client-visible on attach
      consumeMarker(mk); surfaceFailed(j, j.failReason); continue;
    }
    // [TASK646D] A child survived the previous bridge: its stdio is orphaned (output
    // unrecoverable), so replay would double-run it. Kill it (same-user only; a cross-user
    // kill throws EPERM and is ignored — the reaper owns those) and fail it recoverably.
    const orphan = _findOrphanFor(j, orphanProcs);
    if (orphan) {
      console.log('[Bridge] [TASK646D] orphan live proc pid=' + orphan.pid + ' matches', j.key, '— killing + failing (stdio unrecoverable; never replay)');
      try { process.kill(orphan.pid, 'SIGKILL'); } catch (e) {}
      j.status = 'failed'; j.failTs = Date.now(); j.failReason = 'orphan-killed';
      try { fs.writeFileSync(fp, JSON.stringify(j)); } catch {}
      recordFailed(j.key, { items: _itemsOf(j), reason: 'orphan-killed' });
      surfaceFailed(j, 'orphan-killed'); continue;
    }
    j.attempts = (j.attempts || 0) + 1;
    if (j.attempts > 2) { try { fs.unlinkSync(fp); } catch {} console.log('[Bridge] blip-replay: giving up on', j.key); recordFailed(j.key, { items: _itemsOf(j), reason: 'giveup' }); surfaceFailed(j, 'giveup'); continue; }
    try { fs.writeFileSync(fp, JSON.stringify(j)); } catch {}
    const key = j.key;   // [CODEX_DURABLE_V3] stable room key; never split a named room onto its session id
    if (confExistsRunning(key)) { console.log('[Bridge] [CONFERENCE_V1] blip-replay skipping conference room', key); continue; }
    let S = clientSessions.get(key);
    if (!S) { S = makeSession(key); if (j.sessionId && sessionFileExists(j.sessionId)) S.sessionId = j.sessionId; restoreRoom(S); if (!S.threadId && j.threadId && codexRolloutExists(j.threadId)) S.threadId = j.threadId; clientSessions.set(key, S); }   // [CODEX_DURABLE_V3] do NOT clobber the room's saved engineOverride
    if (S.processing) continue;   // already live (a reconnecting client beat us to it)
    if (Array.isArray(j.reqIds) && j.reqIds.length) S._inflightReqIds = j.reqIds.slice();   // [TASK646B] re-register so a client RESEND converges (dedup) onto this one replay
    const turns = j.turns.slice();
    console.log(`[Bridge] blip-replay: re-injecting ${turns.length} dropped turn(s) into ${key} (attempt ${j.attempts})`);
    setTimeout(() => { try { turns.forEach(t => { const _n = _instrNormTurn(t); S.sendToEngine(j.engine === 'codex' ? 'codex' : 'claude', _n.text, _n.meta); }); } catch (e) { console.log('[Bridge] blip-replay failed:', e.message); } }, 800);   // [CODEX_DURABLE_V4] explicit engine routing, no override change
  }
  // [TASK646B] Orphan markers (no matching journal — bridge already finished/cleared the turn)
  // are harmless; drop the stale ones so the directory does not accumulate.
  for (const mk of markers.slice()) { try { if ((Date.now() - (+mk.m.killTs || 0)) > REAP_FRESH_MS) consumeMarker(mk); } catch {} }
}

// [TASK646] Forward-progress stall watchdog. The 50-min silence watchdog (armWatch) and
// the CPU-ratio reaper both miss a BLOCKED low-CPU turn that emits occasional non-progress
// chatter. This scans live rooms and, when a turn makes NO meaningful progress for
// STALL_NOTIFY_MS, notifies once per turn: a UI 'stall' frame AND an out-of-band WhatsApp
// to Peter (reaches him even with no client attached). Notify-only — never kills.
setInterval(() => {
  try {
    const now = Date.now();
    for (const S of clientSessions.values()) {
      if (!S || !S.processing) continue;
      const lp = S._lastProgressAt || 0;
      if (!lp || (now - lp) < STALL_NOTIFY_MS) continue;
      const turnTag = (S._turnSeq || 0) + ':' + (S.procEngine || '-');
      if (S._stallNotifiedTurn === turnTag) continue;   // once per turn
      S._stallNotifiedTurn = turnTag;
      const mins = Math.round((now - lp) / 60000);
      console.log('[Bridge] [TASK646] stall-notify room=%s engine=%s idleMin=%d lastTool=%s', S.key, S.procEngine || '-', mins, S._lastToolName || '-');
      try { S.send({ type: 'stall', roomId: S.key, idleMs: now - lp, lastTool: S._lastToolName || null }); } catch (e) {}
      try {
        const note = 'Bridge stall: room ' + String(S.key).slice(0, 24) + ' (' + (S.procEngine || '?') + ') no progress ' + mins + 'm; last tool ' + (S._lastToolName || '-') + '. Spinner may be stuck.';
        const _p = spawn(AUTONOMY_NOTIFY, ['task-646', note], { detached: true, stdio: 'ignore' }); _p.unref(); _p.on('error', () => {});
      } catch (e) { console.log('[Bridge] [TASK646] stall notify spawn failed:', e.message); }
    }
  } catch (e) {}
}, STALL_SCAN_MS).unref();

function makeSession(key) {
  const S = {
    key, clientId: key, sockets: new Set(), sessionId: null, processing: false, currentProc: null,
    watchdogTimer: null, pendingTurns: 0, inFlight: [], retried: false,
    graceTimer: null, buffer: [], evictWhenIdle: false, lastActiveAt: Date.now(),
    ctxPct: null, ctxTokens: null, compacting: false, lastCompactAt: 0,
    engineOverride: null,   // per-room engine override: null=follow global (~/.claude/engine), else 'claude'|'codex'
    lastEngine: null,       // [XENGINE_TRANSPLANT_V1] engine that last actually ran a turn in this room
    threadId: null,         // [CODEX_DURABLE_V2] Codex resume handle (persisted in bridge-rooms.json)
    conf: null,             // [CONFERENCE_V1] live conference orchestration state (mirrored to disk)
    credentialClaudeAccount: null, credentialCodexAccount: null,
    selClaudeAccount: null, selCodexAccount: null,   // [ACCT_PANE_ISO_V1] durable per-room account selection (persisted in bridge-rooms.json)
    credentialRuntimeDir: null, credentialTimer: null,
    credRetried: false, credResend: null, credDeadToken: null,   // [CLAUDE_CRED_REVOKED_V1] one-shot reissue+replay after a 401
    pendingClaudeCredentialRefresh: false, pendingCodexCredentialRefresh: false,   // [ACCT_PANE_ISO_V1] per-provider retire-at-boundary flags
    deferredTurns: [],   // [ACCT_PANE_ISO_V1] turns held during a busy-worker account switch
    contextOwnerClaudeAccount: null, contextOwnerSessionId: null,   // [COMPACT_ACCT_STABLE_V1] account holding this session context; /compact pins to it
    _compactPinActive: false,   // [COMPACT_ACCT_STABLE_V1] a /compact turn is pinned to the owner; a held pane-switch resumes on completion
    _lastProgressAt: 0, _turnSeq: 0, _stallNotifiedTurn: null,   // [TASK646] forward-progress clock + once-per-turn stall-notify guard
    _pendingReqIds: [], _inflightReqIds: [],   // [TASK646C] durable-send reqId tracking: _pendingReqIds is a FIFO ack queue (also persisted in the journal)
  };

  S.engineState = (error = '') => { const _r = resolveRoomEngine(S); return { type: 'room_engine', roomId: S.key,
    mode: _r.mode, engine: _r.engine, rev: _r.rev,
    engineAccounts: engineAccounts(S),   // [ACCT_PANE_ISO_V1] per-room selector labels
    processing: !!S.processing, error }; };

  // Broadcast to all connected sockets. Buffer when nobody is connected so a
  // reconnecting client still receives in-flight output.
  S.send = (data) => {
    S.lastActiveAt = Date.now();
    // [BUBBLE_TS_V1] Single clock. Every outbound frame carries its EMIT instant, so any
    // row a client creates from it uses the SAME number on every device. Frames that
    // already carry a ts (pong, conf_turn/conf_msg) keep theirs. Stamped BEFORE buffering,
    // so a frame flushed later to a reattached client still reports when it happened.
    if (data && typeof data === 'object' && !Number.isFinite(data.ts)) { try { data.ts = Date.now(); } catch (e) {} }
    const json = JSON.stringify(data);
    let sent = false;
    for (const sock of S.sockets) {
      if (sock.readyState === WebSocket.OPEN) { sock.send(json); sent = true; }
    }
    if (!sent) {
      S.buffer.push(data);
      if (S.buffer.length > MAX_BUFFER) S.buffer.shift();
    }
  };

  S.clearWatch = () => { if (S.watchdogTimer) { clearTimeout(S.watchdogTimer); S.watchdogTimer = null; } };
  S.armWatch = (ms, msg) => {
    S.clearWatch();
    S.watchdogTimer = setTimeout(() => {
      // [TASK474] capture diagnostics BEFORE killCurrentProc clears turn state
      const _idleMs = S._lastEvAt ? (Date.now() - S._lastEvAt) : null;
      console.log('[Bridge] [TASK474] watchdog fired room=%s engine=%s budgetMs=%d lastEvType=%s lastTool=%s idleMs=%s pendingTurns=%s',
        S.key, S.procEngine || '-', ms, S._lastEvType || '-', S._lastToolName || '-', _idleMs == null ? '-' : _idleMs, S.pendingTurns);
      S.send({ type: 'error', text: msg });
      S.killCurrentProc('watchdog timeout');
    }, ms);
  };

  S.killCurrentProc = (reason) => {
    S.clearWatch();
    const _failRids = (Array.isArray(S._inflightReqIds) ? S._inflightReqIds.slice() : []);   // [TASK646B] capture before clearPending wipes them
    const _failItems = (Array.isArray(S.inFlight) ? S.inFlight : []).map((t, i) => ({ reqId: _failRids[i] || null, text: (typeof t === 'string' ? t : (t && t.text)) || null }));   // [TASK646E] per-turn {reqId,text}
    const _failIsHang = /watchdog|timeout/i.test(String(reason || ''));   // only a watchdog/hang kill is a recoverable failure; user cancel/evict is not
    if (S.credentialTimer) { clearTimeout(S.credentialTimer); S.credentialTimer = null; }
    if (S.currentProc) { try { S.currentProc.kill('SIGKILL'); } catch {} S.currentProc = null; }
    const wasProcessing = S.processing;
    S.processing = false; S.pendingTurns = 0; S.inFlight = []; S.codexQueue = [];   // [CODEX_DURABLE_V4] also clear the Codex queue on kill/cancel/watchdog
    clearPending(S.key);   // in-process end — UI is unblocked, so no blip-replay
    // [CONF_CRED_RETRY_V1] A kill while a credential-attempt lease is still OPEN (the process
    // never reached its start event) is a FAILED in-flight attempt — route to retry/exhaust,
    // NOT the generic administrative pause (which would strand a running active turn).
    if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId && S.conf.pendingRetry &&
        S.conf.pendingRetry.state === 'dispatching' && S.conf.pendingRetry.turnId === S.conf.activeTurnId) {
      const _eng = S.conf.pendingRetry.engine || 'claude';
      try { confSpawnFailed(S, { engine: _eng, cat: 'transient' }); } catch (e) { console.log('[Bridge] [CONF_CRED_RETRY_V1] kill->confSpawnFailed failed:', e.message); }
      if (reason) console.log('[Bridge] Killed proc (in-flight cred attempt):', reason);
      return;
    }
    if (S.conf && S.conf.status === 'running') { S.conf.status = 'paused'; S.conf.pausedReason = 'The active turn was interrupted (' + (reason || 'stopped') + '). Resume to continue.'; S.conf.activeTurnId = S.conf.activeTurnId || null; S.conf.pendingRetry = null; S.conf.retryGen = (S.conf.retryGen || 0) + 1; confSave(S); confSendStatus(S); }   // [CONFERENCE_V1] never silently advance on error
    if (wasProcessing) S.send({ type: 'done', code: -1 });
    if (wasProcessing && _failIsHang && (_failRids.length || _failItems.length)) { const _fi = _failItems.length ? _failItems : _failRids.map(r => ({ reqId: r, text: null })); try { recordFailed(S.key, { items: _fi, reason: String(reason || 'stopped') }); } catch (e) {} try { if (S.sockets) S.sockets.forEach(w => flushFailed(S, w)); } catch (e) {} }   // [TASK646F] durable + ack-tracked delivery (replaces the un-acked direct frame)
    if (reason) console.log('[Bridge] Killed Claude proc:', reason);
  };

  // A room whose grace period expired *while a turn was running* is kept alive so
  // the turn finishes in the background. This closes it down once it goes idle —
  // called at every point the session returns to idle.
  S.evictIfReady = () => {
    if (!S.evictWhenIdle) return;
    if (S.conf && S.conf.status === 'running') return;   // [CONFERENCE_V1] keep orchestrating even with no devices attached
    if (S.sockets.size > 0) { S.evictWhenIdle = false; return; }  // a device rejoined
    if (S.processing || S.pendingTurns > 0) return;               // still working — wait
    S.evictWhenIdle = false;
    S.killCurrentProc('evict: background turn finished, room empty');
    clientSessions.delete(S.key);
    console.log('[Bridge] Background turn finished — room closed:', S.key);
  };

  // Spawn the persistent streaming Claude process. With --input-format stream-json
  // its stdin stays open across turns, so follow-up messages queue into the live
  // process and steer it. Spawned lazily; killed on reset / cancel / timeout /
  // grace-expiry.
  S.spawnProc = () => {
    if (S.pendingClaudeCredentialRefresh) S.credentialClaudeAccount = null;   // [ACCT_RETIRE_SPAWN_V1] drop the stale pin so a fresh spawn re-resolves to the selected account even if the old (exhausted) proc already exited
    S.pendingClaudeCredentialRefresh = false;   // [ACCT_PANE_ISO_V1] a fresh spawn re-reads the selected account, satisfying any pending retirement
    // Drop a stale session id before spawning so we never --resume a missing file.
    if (S.sessionId && !sessionFileExists(S.sessionId)) {
      console.log('[Bridge] Stale session (no transcript), starting fresh:', S.sessionId);
      S.sessionId = null;
    }
    const triedResume = !!S.sessionId;
    let resumeMissing = false;

    // [ROOM_INSTR_INJECT_V1] Room instructions (project+room CLAUDE.md + memory pointer) ride in the
    // SYSTEM PROMPT, not the user message: the model sees them every turn but they are NEVER written
    // into the CLI transcript, so they add nothing to compaction. Recomputed per spawn (picks up a
    // CLAUDE.md edit on the next respawn). Codex rooms / instructionsEnabled:false -> persona only.
    let _sysPrompt = GENERAL_ASSISTANT_PROMPT;
    try {
      const _ri = assembleRoomInstructions(S);
      if (_ri.enabled && _ri.text) { _sysPrompt = GENERAL_ASSISTANT_PROMPT + '\n\n' + _ri.text; console.log('[Bridge] [ROOM_INSTR_INJECT_V1] system-prompt +' + _ri.bytes + 'B room ' + S.key); }
    } catch (e) { console.log('[Bridge] [ROOM_INSTR_INJECT_V1] sysprompt assemble failed: ' + (e && e.message)); }
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--model', CLAUDE_MODEL, '--append-system-prompt', _sysPrompt];
    // [CONFERENCE_V2] Discussion/verification/final stages run Claude READ-ONLY:
    // plan mode + deny mutation-capable built-ins. Browser mutation is blocked centrally
    // at the shim. Implementation stage keeps full tools. Recorded so confDispatch can
    // respawn the persistent proc when the stage (mode) changes.
    let _confMode = null;
    try { if (S.conf && (S.conf.status === 'running' || S.conf.status === 'paused')) _confMode = confRestrictionMode(S.conf); } catch (e) {}
    if (_confMode && _confMode !== 'write') {
      args.push('--permission-mode', 'plan', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit,Task');
    }
    // [SSH_RO_BROKER_V1] task-473: in read-only conference stages, expose the bridge-owned
    // read-only SSH broker (stdio MCP) so Claude can read/compare data over SSH with NO
    // mutation capability. Pre-approve its two read-only tools (plan mode requires it) and
    // inject the server into the strict MCP config below. Gated on the broker script
    // existing in this tenant's HOME, so tenants without it are byte-identical to before.
    // Codex gets the same broker via ~/.codex/config.toml (mcp_servers.ssh_ro).
    const _sshRoBrokerJs = path.join(process.env.HOME || os.homedir(), 'ssh-ro-broker', 'ssh-ro-broker.js');
    let _sshRoServers = {};
    if (_confMode && _confMode !== 'write') {
      try {
        if (fs.existsSync(_sshRoBrokerJs)) {
          _sshRoServers = { ssh_ro: { command: 'node', args: [_sshRoBrokerJs] } };
          args.push('--allowedTools', 'mcp__ssh_ro__ssh_read', 'mcp__ssh_ro__ssh_list_hosts');
        }
      } catch (e) { console.log('[Bridge] [SSH_RO_BROKER_V1] broker probe failed:', e.message); }
    }
    S._spawnedConfMode = _confMode;
    // Point Claude at this room's browser MCP. Preferred: the room's OWN isolated
    // Playwright MCP (per-room browsers). It must already be listening — sendToClaude
    // awaits roomStack.ensureRoom(S.key) before the fresh spawn, so portsFor() is set.
    // Fallback: the shared-Chrome shim tab (SHIM_PORT). Neither => global settings MCP.
    let _roomMcpPort = null;
    if (roomStack) { const _rp = roomStack.portsFor(S.key); if (_rp && _rp.mcp) _roomMcpPort = _rp.mcp; }
    if (_roomMcpPort) {
      const roomUrl = `http://localhost:${_roomMcpPort}/mcp`;
      const mcpFile = path.join(os.tmpdir(), `mcp-room-${S.key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
      /* [ORCH_V1 no-browser] children get no browser MCP */ if (!S.orchNoBrowser) try {
        fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: Object.assign({ playwright: { type: 'http', url: roomUrl } }, _sshRoServers) }));   // [SSH_RO_BROKER_V1]
        args.push('--mcp-config', mcpFile, '--strict-mcp-config');
      } catch (e) { console.log('[Bridge] room mcp-config write failed:', e.message); }
    } else if (SHIM_PORT) {
      const roomUrl = `http://localhost:${SHIM_PORT}/mcp/${encodeURIComponent(S.key)}`;
      S.shimMountKey = S.key;   // /mcp/<key> is baked into this claude process; alias target = this key
      const mcpFile = path.join(os.tmpdir(), `mcp-room-${S.key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
      /* [ORCH_V1 no-browser] children get no browser MCP */ if (!S.orchNoBrowser) try {
        fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: Object.assign({ playwright: { type: 'http', url: roomUrl } }, _sshRoServers) }));   // [SSH_RO_BROKER_V1]
        args.push('--mcp-config', mcpFile, '--strict-mcp-config');
      } catch (e) { console.log('[Bridge] shim mcp-config write failed:', e.message); }
    }
    // [SSH_RO_BROKER_V1] No browser MCP file written (no room/shim MCP) but broker active:
    // still give Claude a strict MCP config containing just the read-only SSH broker.
    if (!_roomMcpPort && !SHIM_PORT && Object.keys(_sshRoServers).length) {
      const _mf = path.join(os.tmpdir(), `mcp-sshro-${S.key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
      try { fs.writeFileSync(_mf, JSON.stringify({ mcpServers: _sshRoServers })); args.push('--mcp-config', _mf, '--strict-mcp-config'); }
      catch (e) { console.log('[Bridge] [SSH_RO_BROKER_V1] sshro-only mcp write failed:', e.message); }
    }
    if (S.sessionId) args.push('--resume', S.sessionId);

    const claudeEnv = { ...process.env };
    // Ensure critical env vars are present for Claude to find settings.json and MCP servers
    if (!claudeEnv.HOME) claudeEnv.HOME = process.env.HOME || '/root';
    if (!claudeEnv.PATH) claudeEnv.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    try { claudeEnv.CCB_ROOM_KEY = S.key; } catch (e) {}   // [ROOM_ATTR_V1]
    if (CREDENTIAL_STEWARD_ENABLED) {
      const _confTurn = !!(S.conf && S.conf.status === 'running' && S.conf.activeTurnId);   // [CONF_CRED_RETRY_V1]
      if (_confTurn) confLeaseBeginAttempt(S, 'claude');   // durable pre-issuance attempt lease
      try {
        if (!S.credentialClaudeAccount) S.credentialClaudeAccount = resolveRoomAccount(S, 'claude') || stewardText(['active-claude']);
        // [ROOM_RUNTIME_DIR_PIN_V1] Pin the config dir across respawns/rekeys (see header note).
        { let _pin = null;
          try { if (S.credentialRuntimeDir && _rmRealDir(S.credentialRuntimeDir) && path.basename(path.dirname(S.credentialRuntimeDir)) === String(S.credentialClaudeAccount)) _pin = S.credentialRuntimeDir; } catch (e) {}
          if (!_pin) { try { const _r = _loadRoomMap()[S.key]; if (_r && _r.runtimeDir && _rmRealDir(_r.runtimeDir) && path.basename(path.dirname(_r.runtimeDir)) === String(S.credentialClaudeAccount)) _pin = _r.runtimeDir; } catch (e) {} }
          S.credentialRuntimeDir = _pin || roomClaudeConfigDir(S.credentialClaudeAccount, S.key); }
        try { mergeRoomFields(S.key, { runtimeDir: S.credentialRuntimeDir }); } catch (e) {}
        const issued = JSON.parse(stewardText(['issue-claude', S.credentialClaudeAccount, S.credentialRuntimeDir]));
        claudeEnv.CLAUDE_CONFIG_DIR = S.credentialRuntimeDir;
        // [TASK499_ROTATION_RETIRE_V1] Retire persistent workers BEFORE their token becomes
        // rotation-eligible. The steward refreshes an OWNED family when <4.5h life remains;
        // Anthropic invalidates the prior access token the instant it rotates, 401-ing every
        // worker still holding it. Recycling while IDLE at ~(4.5h - 2min)-left forces the next
        // issue-claude to mint a freshly-rotated, full-life token, so the family rotation lands
        // BETWEEN turns instead of mid-turn. Idle-aware: never interrupts an active turn.
        const _retireLead = Number(process.env.CRED_RETIRE_LEAD_MS || (4.5 * 3600e3 - 2 * 60e3));
        const _retireIn = Math.max(60000, Number(issued.expiresAt || 0) - Date.now() - _retireLead);
        if (S.credentialTimer) clearTimeout(S.credentialTimer);
        const _retireWorker = () => {
          if (!S.currentProc) return;                                   // already gone
          if (S.processing || S.pendingTurns > 0) {                     // mid-turn: defer, don't interrupt
            S.credentialTimer = setTimeout(_retireWorker, 60000); return;
          }
          S.killCurrentProc('credential generation retirement (pre-rotation)');
        };
        S.credentialTimer = setTimeout(_retireWorker, _retireIn);
      } catch (e) {
        console.error('[Bridge] credential steward Claude issuance failed:', e.message);   // raw detail: LOG ONLY
        const cat = classifyIssueError(e);
        if (_confTurn) { confSpawnFailed(S, { engine: 'claude', cat: cat }); return { ok: false, err: { engine: 'claude', cat: cat } }; }
        S.send({ type: 'error', text: confCredMessage(cat === 'reauth' ? 'reauth' : (cat === 'transient' ? 'exhausted' : 'unknown'), { engineLabel: 'Claude' }) });
        return { ok: false, err: { engine: 'claude', cat: cat } };
      }
    }
    // Per-user self-service auth: if the user re-authenticated via the
    // settings menu, a long-lived OAuth token sits in ~/.claude/bridge-oauth-token.
    try {
      const _tokPath = path.join(claudeEnv.HOME || os.homedir(), '.claude', 'bridge-oauth-token');
      const _tok = fs.readFileSync(_tokPath, 'utf8').trim();
      if (_tok) claudeEnv.CLAUDE_CODE_OAUTH_TOKEN = _tok;
    } catch {}
    // Throttled: run this turn in debug so the API response headers (carrying the
    // official 5h/7d utilization) print to stdout, where scrapeRateLimits() reads
    // them. The extra debug lines are dropped, not shown to the user.
    if (shouldCaptureRates()) claudeEnv.ANTHROPIC_LOG = 'debug';

    touchBrowserWanted();
    // (Re)assert the shim's draft->session alias with a short retry ladder so a shim
    // that is flapping at this exact instant cannot permanently orphan the live viewer.
    // The shim persists the alias to disk once it lands, so a single success is durable.
    const assertRoomAlias = (mountKey, sessionId) => {
      const delays = [0, 2000, 8000];
      const tryOnce = (i) => {
        fetch(`http://127.0.0.1:${SHIM_PORT}/admin/rekey/${encodeURIComponent(mountKey)}/${encodeURIComponent(sessionId)}`, { method: 'POST' })
          .then((r) => { if (!r.ok && i + 1 < delays.length) setTimeout(() => tryOnce(i + 1), delays[i + 1]); })
          .catch(() => { if (i + 1 < delays.length) setTimeout(() => tryOnce(i + 1), delays[i + 1]); });
      };
      tryOnce(0);
    };
    const proc = spawn('claude', args, { cwd: CLAUDE_CWD, env: claudeEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    S.currentProc = proc;
    S.procEngine = 'claude';
    S.lastEngine = 'claude';
    S._lastEvAt = null; S._lastEvType = null; S._lastToolName = null;   // [TASK474] reset diagnostics per spawn
    S._lastProgressAt = Date.now(); S._turnSeq = (S._turnSeq || 0) + 1; S._stallNotifiedTurn = null;   // [TASK646] fresh turn: reset progress clock + bump turn seq
    // Startup watchdog: must produce first output within 2 min (catches MCP init hangs).
    S.armWatch(CLAUDE_STARTUP_TIMEOUT, '⏱ Claude failed to start (MCP/init timeout) — session reset.');

    let buf = '';
    proc.stdout.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();

      for (const line of lines) {
        if (!line.trim()) continue;
        scrapeRateLimits(line, S);               // pull rate-limit headers (debug mode); cheap no-op otherwise
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }   // drop non-JSON debug noise
        if (!ev || typeof ev !== 'object' || !ev.type) continue;   // ignore stray fragments
        S._lastEvAt = Date.now(); S._lastEvType = ev.type;   // [TASK474] watchdog diagnostics
        if (ev.type === 'assistant' || ev.type === 'result' || ev.type === 'item.started' || ev.type === 'item.completed' || ev.type === 'turn.completed' || (ev.type === 'user' && ev.message) || (ev.type === 'system' && ev.subtype === 'init')) S._lastProgressAt = Date.now();   // [TASK646] forward-progress clock — meaningful events only, NOT every event
        if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) { for (const _tb of ev.message.content) { if (_tb && _tb.type === 'tool_use' && _tb.name) { S._lastToolName = _tb.name; break; } } }

        if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
          S.sessionId = ev.session_id;
          if (S.credentialClaudeAccount && S.contextOwnerSessionId !== ev.session_id) {   // [COMPACT_ACCT_STABLE_V1] record the context-owner account for this session
            S.contextOwnerClaudeAccount = S.credentialClaudeAccount; S.contextOwnerSessionId = ev.session_id;
          }
          confLeaseCommit(S, S.conf ? S.conf.activeTurnId : null);   // [CONF_CRED_RETRY_V1] process started
          // Durable viewer alias: (re)assert shim mount->session on EVERY init, so a
          // promotion whose one-shot POST was lost to a shim flap (or the collision
          // path) still links the pane. Retries a transient shim-down. [ALIAS_REASSERT_V1]
          if (ROOMVIEW_PORT && SHIM_PORT && S.shimMountKey && S.shimMountKey !== ev.session_id) assertRoomAlias(S.shimMountKey, ev.session_id);
          // Re-key a brand-new room from its draft id to the real Claude session id
          // so a second device opening this conversation joins the *live* room.
          if (S.key && S.key !== ev.session_id && !sessionFileExists(S.key) && String(S.key).startsWith('draft-')) {
            const _oldKey = S.key;
            const _existing = clientSessions.get(ev.session_id);
            if (_existing && _existing !== S) {
              // Real id already owns a live room (user navigated to it while this
              // draft was promoting). Don't overwrite it — keep this draft on its own
              // key to avoid splitting room identity across two room objects.
              console.log('[Bridge] Draft-promote collision — keeping draft key', _oldKey, 'wanted', ev.session_id);
            } else {
            clientSessions.delete(S.key);
            S.key = ev.session_id;
            try { let _wm = false; for (const _w of Object.values(wakes)) { if (_w.roomKey === _oldKey) { _w.roomKey = ev.session_id; _wm = true; } } if (_wm) saveWakes(); } catch (e) {}   // [WAKE_V1] follow draft->session rekey
            clientSessions.set(S.key, S);
            // [CONFERENCE_V2] Atomic conference state migration: persist under the
            // canonical (session) key FIRST, then leave an inert tombstone at the draft
            // key so a stale alias/gate can never enforce the wrong phase. Fail-closed:
            // on any state conflict, pause rather than guess.
            if (S.conf) {
              try {
                const _canonFile = confFile(ev.session_id);
                let _conflict = false;
                try { const _ex = JSON.parse(fs.readFileSync(_canonFile, 'utf8'));
                  if (_ex && (_ex.status === 'running' || _ex.status === 'paused') &&
                      (Array.isArray(_ex.log) ? _ex.log.length : 0) !== (Array.isArray(S.conf.log) ? S.conf.log.length : 0)) _conflict = true; } catch (e) {}
                if (_conflict) {
                  console.log('[Bridge] [CONFERENCE_V2] rekey conflict — pausing', _oldKey, '->', ev.session_id);
                  S.conf.status = 'paused'; S.conf.activeTurnId = null;
                  S.conf.pausedReason = 'Recovery: conflicting conference state during room promotion. Resume to continue.';
                }
                fs.mkdirSync(CONF_DIR, { recursive: true });
                fs.writeFileSync(_canonFile, JSON.stringify(S.conf));   // canonical first
                fs.writeFileSync(confFile(_oldKey), JSON.stringify({ status: 'superseded', supersededBy: ev.session_id, ts: Date.now() }));   // inert tombstone
                confClearDenials(_oldKey);
              } catch (e) { console.log('[Bridge] [CONFERENCE_V2] conf migrate failed:', e.message); }
            }
            // [CONF_CONTAINED_V1] Move the room's own content store onto the canonical key too.
            try { if (chatData[_oldKey]) { chatData[ev.session_id] = chatData[_oldKey]; delete chatData[_oldKey]; saveChatData(); } } catch (_) {}
            // Move this room's browser stack onto the real key too, so later MCP/noVNC
            // lookups by S.key (and by the client's promoted room id) find the SAME
            // running stack instead of spawning a second one under the new key.
            if (roomStack) { try { roomStack.rekey(_oldKey, ev.session_id); } catch {} }
            // Live viewer (task 190): tell the shim the promoted id aliases the draft
            // room, so the pane (keyed on the promoted id) follows Claude's tab. Gated
            // on ROOMVIEW_PORT => a no-op (never fired) when the viewer is off.
            if (ROOMVIEW_PORT && SHIM_PORT) { try { fetch(`http://127.0.0.1:${SHIM_PORT}/admin/rekey/${encodeURIComponent(_oldKey)}/${encodeURIComponent(ev.session_id)}`, { method: 'POST' }).catch(() => {}); } catch {} }
            clearPending(_oldKey);   // drop the draft-keyed journal; re-journal under the real id below
            }
          }
          S.send({ type: 'session_id', id: S.sessionId });
          journalPending(S);   // upgrade the journal now that we have the real session id
          persistRoom(S);   // [CODEX_DURABLE_V2]
          try { confRegisterRoom(S); } catch (e) {}   // [CONF_ROOM_ASSOC_V1]
        }

        if (S.orch) {   // [ORCH_V1] accumulate claude turn text for block parsing
          if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
            for (const b of ev.message.content) { if (b && b.type === 'text' && b.text) S._orchAcc = (S._orchAcc || '') + b.text + '\n'; }
          } else if (ev.type === 'result' && typeof ev.result === 'string' && ev.result) { S._orchAcc = ev.result; }
        }
        if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId) {   // [CONFERENCE_V1] capture this turn's text server-side
          if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
            for (const b of ev.message.content) { if (b && b.type === 'text' && b.text) S.conf._accParts = (S.conf._accParts || '') + b.text + '\n'; }
          } else if (ev.type === 'result' && typeof ev.result === 'string' && ev.result) { S.conf._acc = ev.result; }
        }
        // [ASK_QUESTION_V1] Register outstanding AskUserQuestion tool calls, keyed to the
        // emitting process identity, so a later answer is validated + injected as a proper
        // tool_result (never stale or fabricated).
        if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
          for (const _b of ev.message.content) {
            if (_b && _b.type === 'tool_use' && _b.name === 'AskUserQuestion' && _b.id) {
              if (!S.pendingQuestions) S.pendingQuestions = new Map();
              S.pendingQuestions.set(_b.id, { proc });
            }
          }
        }
        // [WAKE_V1_NATIVE_PREF] capture an unsolicited (native) injected user prompt while idle, so
        // native attribution can require a POSITIVE prompt match (not mere timing) -> safe dedup.
        if (ev.type === 'user' && !S.processing && !S.pendingTurns && ev.message && ev.message.content != null) {
          try {
            let _t = ''; const _c = ev.message.content;
            if (typeof _c === 'string') _t = _c;
            else if (Array.isArray(_c)) _t = _c.filter(b => b && b.type === 'text').map(b => b.text || '').join('');
            _t = String(_t || '').trim();
            if (_t) { S._natInText = _t; S._natInAt = Date.now(); }
          } catch (e) {}
        }
        // [WAKE_V1] capture ScheduleWakeup arming + detect (defer) an unsolicited native wake fire
        if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
          for (const _wb of ev.message.content) {
            if (_wb && _wb.type === 'tool_use' && _wb.id && String(_wb.name || '') === 'ScheduleWakeup') {
              try { wakeArm(S, _wb); } catch (e) { console.error('[Bridge] [WAKE_V1] arm failed:', e.message); }
            }
          }
          if (!S.processing && !S.pendingTurns) { try { wakeObserveNative(S); } catch (e) {} }
        }
        // [CONFERENCE_HISTORY_V1] Tag conference stream chunks with the active turn id
        // so the client can reconcile the live preview bubble by stable identity.
        // [CLAUDE_CRED_REVOKED_V1] A revoked token surfaces as a SYNTHETIC assistant
        // message (model "<synthetic>", is_api_error_message) followed by a result with
        // api_error_status 401 - stderr stays empty and the result carries subtype
        // "success", so the turn otherwise looks clean. Swallow that bubble while we
        // still hold a retry; the user gets a status line and a real answer instead.
        // [CRED_401_HEAL_V3] Replay safety: record whether this turn produced any REAL
        // assistant output - text OR a tool_use. Auto-replay is only safe before that
        // point; afterwards a replay duplicates visible output or re-runs a tool.
        if (ev.type === 'assistant' && !ev.is_api_error_message && ev.message && Array.isArray(ev.message.content)) {
          for (const _ob of ev.message.content) {
            if (_ob && ((_ob.type === 'text' && String(_ob.text || '').trim()) || _ob.type === 'tool_use')) { S._turnSawOutput = true; break; }
          }
        }
        // [CRED_401_HEAL_V3] Swallow the synthetic auth-error bubble in conference rooms too
        // (it used to reach the transcript and be parsed as the turn's answer).
        // [CRED_401_HEAL_V3b] Both halves of a revoked-token turn are swallowed while the
        // one-shot heal is still armed: the synthetic assistant bubble AND the error-shaped
        // result that carries the same text. Once the heal is spent, nothing is hidden.
        const _cred401Ev = CREDENTIAL_STEWARD_ENABLED && CRED_401_HEAL && !S.credRetried &&
          ((ev.type === 'assistant' && ev.is_api_error_message && ev.error === 'authentication_failed') ||
           (ev.type === 'result' && ev.is_error && Number(ev.api_error_status) === 401));
        if (!_cred401Ev)
        S.send({ type: 'stream', data: ev, confTurnId: (S.conf && S.conf.status === 'running') ? (S.conf.activeTurnId || null) : null });

        if (ev.type === 'result') {
          // [WAKE_V1] resolve a wake correlated to the actual engine-turn queue / native result
          try { wakeResolveResult(S, ev); } catch (e) {}
          if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId) { S._confResultErr = { isError: !!ev.is_error, status: Number(ev.api_error_status) || null, subtype: ev.subtype || null }; }   // [CONF_LIMIT_PAUSE_V1]
          // [CLAUDE_CRED_REVOKED_V1] The owner host rotates this account's family on its
          // own schedule; Anthropic invalidates the PREVIOUS access token the instant it
          // does. A persistent worker reads its credential once at spawn, so it can be
          // holding a dead token while the on-disk snapshot is already valid - and the
          // retirement timer can't see it, being derived from the nominal expiresAt.
          // Reissue by respawning (spawnProc re-runs issue-claude) and replay the turn.
          // One shot only: if the snapshot itself is stale, the steward raises its own
          // re-auth error rather than looping.
          if (CREDENTIAL_STEWARD_ENABLED && CRED_401_HEAL && !S.credRetried && ev.is_error
              && Number(ev.api_error_status) === 401) {
            const _confTurnLive = !!(S.conf && S.conf.status === 'running' && S.conf.activeTurnId);
            S.credRetried = true;
            // [CLAUDE_CRED_REVOKED_V2] remember the dead token so recovery can wait
            // for a genuinely different one rather than reissuing the same corpse.
            try {
              const _dc = JSON.parse(fs.readFileSync(path.join(S.credentialRuntimeDir, '.credentials.json'), 'utf8'));
              S.credDeadToken = (_dc.claudeAiOauth || _dc).accessToken || null;
            } catch (e) { S.credDeadToken = null; }
            S.clearWatch();
            if (_confTurnLive) {
              // [CRED_401_HEAL_V3] A 401 result carries subtype "success", so before this
              // the FSM recorded a verdict parsed from the synthetic auth-error bubble and
              // ADVANCED A STAGE on a turn that never ran. proc._ok must stay unset.
              S.conf._acc = ''; S.conf._accParts = '';
              S._cred401Conf = !S._turnSawOutput;   // partial output => pause, never retry
              console.log('[Bridge] [CRED_401_HEAL_V3] 401 on CONFERENCE room', S.key,
                          S._cred401Conf ? '- awaiting fresh credential, then FSM retry' : '- partial output, pausing');
              try { proc.kill('SIGKILL'); } catch (e) {}
              continue;
            }
            if (S._turnSawOutput) {
              // [CRED_401_HEAL_V3] Fail closed: real work already happened this turn.
              console.log('[Bridge] [CRED_401_HEAL_V3] 401 on room', S.key, '- partial output, no auto-replay');
              S.send({ type: 'error', text: 'The turn was interrupted after partial work \u2014 resend if you want it retried.' });
              try { proc.kill('SIGKILL'); } catch (e) {}
              continue;
            }
            console.log('[Bridge] [CRED_401_HEAL_V3] 401 on room', S.key, '- reissuing credential and replaying the turn');
            S.credResend = S.inFlight.slice();
            S.inFlight = []; S.pendingTurns = 0;
            S.send({ type: 'status', text: 'Credentials rotating \u2014 reconnecting\u2026' });
            try { proc.kill('SIGKILL'); } catch (e) {}
            continue;   // the close handler performs the respawn + replay
          }
          proc._ok = true;   // [CONF_CRED_RETRY_V1] terminal success reached — close is a clean exit
          // One turn finished. More turns follow if the user queued messages.
          const ctx = updateCtxFromResult(ev);
          if (ctx != null) { S.ctxPct = ctx.pct; S.ctxTokens = ctx.tokens; }
          S.retried = false;
          S.credRetried = false;   // [CLAUDE_CRED_REVOKED_V1] a good turn re-arms the one-shot
          S._turnSawOutput = false;   // [CRED_401_HEAL_V3] next turn starts with a clean replay gate
          if (S.inFlight.length) S.inFlight.shift();
          S.pendingTurns = Math.max(0, S.pendingTurns - 1);
          journalPending(S);   // record remaining queued turns, or clear when none left
          if (S.pendingTurns > 0) {
            S.armWatch(CLAUDE_TIMEOUT_MS, watchMsg(S.procEngine));   // a queued turn is still coming
          } else {
            S.processing = false;
            S.clearWatch();
            S.send({ type: 'done', code: 0 });
            if (S._compactPinActive) {   // [COMPACT_ACCT_STABLE_V1] compaction turn finished — release the one-turn owner pin so a pending pane-switch lands next turn
              S._compactPinActive = false;
              if (S.selClaudeAccount && S.selClaudeAccount !== S.credentialClaudeAccount) S.pendingClaudeCredentialRefresh = true;
            }
            if (S.pendingClaudeCredentialRefresh && S.deferredTurns && S.deferredTurns.length) {   // [ACCT_PANE_ISO_V1] worker idle after a busy switch: replay held turns (next dispatch retires+respawns under the new account)
              const _dq = S.deferredTurns.filter(d => d.engine === 'claude'); S.deferredTurns = S.deferredTurns.filter(d => d.engine !== 'claude');
              if (_dq.length) setTimeout(() => _dq.forEach(d => S.sendToClaude(d.text, d.meta)), 50);
            }
            if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId) { try { confFinishTurn(S, 'claude'); } catch (e) { console.log('[Bridge] [CONFERENCE_V1] finish(claude) failed:', e.message); } }
            if (S.orch && global.__ORCH) { const _t = S._orchAcc || ''; S._orchAcc = ''; try { global.__ORCH.onTurnEnd(S, 'claude', _t); } catch (e) { console.log('[Bridge] [ORCH_V1] claude turn end failed:', e.message); } }
            try { autoNameRoom(S); } catch (e) {}
            S.maybeAutoCompact();
            S.evictIfReady();
          }
        } else {
          S.armWatch(CLAUDE_TIMEOUT_MS, watchMsg(S.procEngine));     // keep alive while output flows
        }
      }
    });

    proc.stderr.on('data', chunk => {
      const txt = chunk.toString().trim();
      if (txt) console.log('[claude stderr]', txt.slice(0, 300));
      if (/No conversation found with session ID/i.test(txt)) resumeMissing = true;
    });

    proc.on('close', code => {
      if (S.currentProc !== proc) return;
      S.clearWatch();
      S.currentProc = null;   // detach before any routing
      // [ASK_QUESTION_V1] the process that asked is gone — expire its pending questions.
      if (S.pendingQuestions) { for (const [_qid, _e] of S.pendingQuestions) { if (_e && _e.proc === proc) S.pendingQuestions.delete(_qid); } }
      const wasProcessing = S.processing;
      S.processing = false;

      // [CRED_401_HEAL_V3] Conference turn killed by a revoked token. Wait on the SAME
      // freshness primitive ordinary rooms use, then hand back to the conference FSM's own
      // retry machinery - its attempt ceiling wraps the primitive rather than replacing it.
      // Timeout fails closed with rotation wording, never a re-auth prompt.
      if (S._cred401Conf) {
        S._cred401Conf = false;
        S.pendingTurns = 0; S.inFlight = []; clearPending(S.key);
        const _dead = S.credDeadToken; S.credDeadToken = null;
        credWaitForFreshToken(S, _dead,
          () => { try { confSpawnFailed(S, { engine: 'claude', cat: 'transient' }); } catch (e) { console.log('[Bridge] [CRED_401_HEAL_V3] conf retry route failed:', e.message); } },
          () => { try { confSpawnFailed(S, { engine: 'claude', cat: 'rotating_exhausted' }); } catch (e) { console.log('[Bridge] [CRED_401_HEAL_V3] conf fail route failed:', e.message); } });
        return;
      }

      // [CONF_CRED_RETRY_V1] Pre-success exit during a live conference turn → shared FSM
      // failure path; never strand running+activeTurnId with no proc, never advance on
      // partial output. An open attempt lease ⇒ transient (credential/startup, retry);
      // a committed process that then crashed ⇒ runtime (pause, resumable). Skipped for
      // clean turns (proc._ok) and for all non-conference rooms.
      if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId && !proc._ok) {
        // Claude credential issuance is fully SYNCHRONOUS in spawnProc; once a proc exists,
        // issuance already succeeded. A spawned-then-exited-before-`result` Claude is therefore
        // a runtime failure, never credential/transient — pause honestly (no futile retry).
        S.pendingTurns = 0; S.inFlight = []; clearPending(S.key);
        // confSpawnFailed is the sole messaging site (emits its own done/status).
        try { confSpawnFailed(S, { engine: 'claude', cat: 'runtime' }); }
        catch (e) { console.log('[Bridge] [CONF_CRED_RETRY_V1] claude conf-fail route failed:', e.message); }
        return;
      }

      // [CLAUDE_CRED_REVOKED_V2] Dead-token worker has exited. Respawning reissues from
      // the account snapshot - but that snapshot is only refreshed when the owner rotates
      // (or, on a consumer host, when the owner's push lands, trailing by ~30s-2min).
      // Reissuing immediately just re-copies the same revoked token and burns the single
      // retry, so wait for the snapshot's access token to actually CHANGE, then replay.
      if (S.credResend && S.credResend.length) {
        const credResend = S.credResend; S.credResend = null;
        const deadTok = S.credDeadToken; S.credDeadToken = null;
        S.pendingTurns = 0; S.inFlight = [];
        credWaitForFreshToken(S, deadTok,
          () => credResend.forEach(t => { const _n = _instrNormTurn(t); S.sendToClaude(_n.text, _n.meta); }),
          () => {   // [CRED_401_HEAL_V3] fail closed - never replay onto a credential we know is dead
            S.send({ type: 'error', text: 'Credentials are still rotating \u2014 resend shortly.' });
            S.send({ type: 'done', code: -1 });
          });
        return;
      }

      // Self-heal a stale --resume (orphaned session id after an account swap):
      // drop the dead id, respawn fresh, and resend whatever was still in flight.
      if (resumeMissing && triedResume && !S.retried) {
        S.retried = true;
        S.sessionId = null;
        persistRoom(S);   // [CODEX_DURABLE_V3] drop the stale session id from the durable record
        const resend = S.inFlight.slice();
        S.inFlight = []; S.pendingTurns = 0;
        S.send({ type: 'status', text: 'Previous session expired — starting a fresh conversation.' });
        setTimeout(() => resend.forEach(t => { const _n = _instrNormTurn(t); S.sendToClaude(_n.text, _n.meta); }), 150);
        return;
      }

      clearPending(S.key);   // in-process close (claude exited/crashed) — UI got done, so no blip-replay
      S.pendingTurns = 0; S.inFlight = [];
      if (wasProcessing) { S.send({ type: 'done', code }); try { autoNameRoom(S); } catch (e) {} }   /* AUTONAME_CLOSE_V1: title even if the turn was killed */
      S.evictIfReady();
    });

    proc.on('error', err => {
      if (S.currentProc !== proc) return;
      S.clearWatch();
      S.currentProc = null;   // detach before routing
      S.processing = false; S.pendingTurns = 0; S.inFlight = [];
      console.error('[Bridge] spawn error:', err.message);
      // [CONF_CRED_RETRY_V1] pre-success proc error on a live conference turn → FSM path.
      if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId && !proc._ok) {
        // Synchronous issuance (see close handler): an async proc error is runtime, not credential.
        clearPending(S.key);
        try { confSpawnFailed(S, { engine: 'claude', cat: 'runtime' }); }
        catch (e) { console.log('[Bridge] [CONF_CRED_RETRY_V1] claude err route failed:', e.message); }
        return;
      }
      S.send({ type: 'error', text: `Failed to start Claude: ${err.message}` });
    });
    return { ok: true };   // [CONF_CRED_RETRY_V1]
  };

  // Send one user turn. If the streaming process is already live, the message is
  // written straight into its stdin — queuing/steering the running session.
  // Otherwise a fresh process is spawned (resuming the session id when we have one).
  S._sendNow = (text, _meta) => {
    if (S.pendingClaudeCredentialRefresh && S.processing && S.procEngine === 'claude') {   // [ACCT_PANE_ISO_V1] busy worker mid-switch: never steer into the old account; hold for the fresh worker
      S.deferredTurns.push({ engine: 'claude', text, meta: _meta }); return;
    }
    S.pendingEngine = 'claude';   // [CODEX_DURABLE_V4] journal tag
    const _seed = maybeSeed(S, 'claude', text);
    // [XENGINE_RESUME_V1] Cross INTO Claude: if this room already has a resumable
    // Claude session, RESUME it (append this seeded turn) rather than nulling the id
    // and forking a brand-new transcript = a duplicate room. The seed preamble still
    // carries the other engine's turns. Only start fresh when there is nothing to resume.
    if (_seed.crossed) { text = _seed.text; if (!S.sessionId || !sessionFileExists(S.sessionId)) S.sessionId = null; }
    // If an idle Codex proc still holds the slot, drop it so Claude spawns fresh.
    if (S.currentProc && S.procEngine === 'codex' && !S.processing) {
      try { S.currentProc.kill('SIGKILL'); } catch {}
      S.currentProc = null; S.procEngine = null;
    }
    // [ACCT_PANE_ISO_V1] A pane-local account switch flagged this idle Claude worker for
    // retirement; drop it AND its credential pin so the turn below spawns under the new account.
    if (S.pendingClaudeCredentialRefresh && S.currentProc && S.procEngine === 'claude' && !S.processing) {
      try { S.currentProc.kill('SIGKILL'); } catch {}
      S.currentProc = null; S.procEngine = null; S.pendingClaudeCredentialRefresh = false; S.credentialClaudeAccount = null;
    }
    const fresh = !S.currentProc;
    const wasProcessing = S.processing;
    if (fresh) { const _r = S.spawnProc(); if (_r && _r.ok === false) return; }   // [CONF_CRED_RETRY_V1]
    if (!S.currentProc) return;
    try { S.send({ type: 'turn_account', engine: 'claude', account: acctMeta('claude', S) }); } catch (e) {}   // [ACCT_PANE_ISO_V1] immutable per-turn attribution
    S.inFlight.push({ text: text, meta: _meta || {} });   // [ROOM_INSTR_INJECT_V1] store ORIGINAL text + placement meta (block re-derived on replay)
    S.pendingTurns++;
    S.processing = true;
    const _ackRid = (Array.isArray(S._pendingReqIds) && S._pendingReqIds.length) ? S._pendingReqIds.shift() : null;   // [TASK646C] FIFO: this send's own reqId
    const _persisted = journalPending(S);   // [TASK646B] persist BEFORE dispatch (stdin write below)
    if (_persisted === false && DURABLE_SEND) {   // durable write failed — do NOT dispatch; roll back + tell client to retry
      S.inFlight.pop(); S.pendingTurns = Math.max(0, S.pendingTurns - 1); if (!wasProcessing) S.processing = false;
      if (_ackRid && Array.isArray(S._inflightReqIds)) { const _i = S._inflightReqIds.indexOf(_ackRid); if (_i >= 0) S._inflightReqIds.splice(_i, 1); }
      try { S.send({ type: 'chat_nack', roomId: S.key, reqId: _ackRid || null, reason: 'persist_failed' }); } catch (e) {}
      return;
    }
    if (_persisted === true && _ackRid) { try { S.send({ type: 'chat_ack', roomId: S.key, reqId: _ackRid }); } catch (e) {} }   // [TASK646C] ACK only after durable persist
    if (!wasProcessing) S.send({ type: 'thinking' });   // only show the spinner when starting from idle
    // [ROOM_INSTR_INJECT_V1] Room instructions now ride in the SYSTEM PROMPT (set at spawn), never in
    // the user message — nothing instruction-related is prepended here and nothing is persisted to the
    // transcript. The user turn is written verbatim.
    const _outText = text;
    try { S.currentProc.stdin.write(userMsgJSON(_outText)); }
    catch (e) { console.error('[Bridge] stdin write failed:', e.message); }
    if (!fresh) S.armWatch(CLAUDE_TIMEOUT_MS, watchMsg(S.procEngine));
  };

  // Send one user turn. If the streaming process is already live, the message is
  // written straight into its stdin — queuing/steering the running session.
  // Otherwise a fresh process is spawned (resuming the session id when we have one).
  //
  // With per-room browsers on, a FRESH spawn must wait for this room's own browser
  // stack (its Playwright MCP) to be listening first, or Claude's MCP init would hang
  // and hit the 2-min startup watchdog. We show the spinner immediately, await
  // ensureRoom (fast when already warm / re-adopted), then spawn. ensureRoom failure
  // is non-fatal: _sendNow still runs and spawnProc falls back to shim/global MCP.
  // ── Codex engine (ENGINE=codex) ────────────────────────────────────
  // Codex has no persistent stdin like Claude's stream-json; each turn is its own
  // `codex exec` process, resumed via thread_id. Follow-ups queue and run after the
  // current turn. --dangerously-bypass-hook-trust is REQUIRED for the DB safety hook
  // in ~/.codex to run (untrusted hooks are silently skipped). Only reached when
  // ENGINE==='codex', so the Claude path is untouched.
  // Resolve THIS room's Playwright MCP URL for Codex, mirroring spawnProc's
  // ladder (per-room isolated browser -> shared-Chrome shim -> none). Codex gets
  // the same browser Claude does; null => Codex runs without browser tools.
  S._codexMcpUrl = () => {
    try {
      if (roomStack) { const rp = roomStack.portsFor(S.key); if (rp && rp.mcp) return `http://localhost:${rp.mcp}/mcp`; }
      if (SHIM_PORT) return `http://localhost:${SHIM_PORT}/mcp/${encodeURIComponent(S.key)}`;
    } catch {}
    return null;
  };
  S._runCodexTurn = (text) => {
    S.processing = true;
    S.send({ type: 'thinking' });
    const _seed = maybeSeed(S, 'codex', text);
    if (_seed.crossed) { text = _seed.text; S.threadId = null; }   // [XENGINE_TRANSPLANT_V1] fresh seeded rollout
    // [CONFERENCE_V2 ARGORDER] codex sandbox: discussion/verification/final => read-only.
    // ALL exec-level options (sandbox, approval config, --json, --skip-git-repo-check,
    // --dangerously-bypass-hook-trust) MUST precede the `resume` subcommand + thread id;
    // codex accepts -s/--sandbox ONLY at the exec level, never after `resume <id>`.
    let _cxConfMode = null;
    try { if (S.conf && (S.conf.status === 'running' || S.conf.status === 'paused')) _cxConfMode = confRestrictionMode(S.conf); } catch (e) {}
    const _cxReadOnly = _cxConfMode && _cxConfMode !== 'write';
    const _mcpUrl = _cxReadOnly ? null : S._codexMcpUrl();
    const args = ['exec'];
    if (_cxReadOnly) args.push('--sandbox', 'read-only', '-c', 'approval_policy="never"');
    args.push('--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust');
    if (S.threadId) args.push('resume', S.threadId, text);
    else args.push(text);
    const env = { ...process.env };
    if (!env.HOME) env.HOME = os.homedir();
    // Browser parity via shell `browser` CLI (MCP tools are deferred/stranded in
    // codex exec on gpt-5.6-sol). CLI proxies to this room's Playwright shim.
    if (_mcpUrl && !S.orchNoBrowser) { env.CODEX_BROWSER_MCP_URL = _mcpUrl; env.PATH = '/usr/local/bin:' + (env.PATH || ''); }   // [ORCH_V1] codex no-browser: capability withheld at spawn
    let proc, codexAccount = null, _cxRoomDir = null;
    touchBrowserWanted();
    const _cxConfTurn = !!(S.conf && S.conf.status === 'running' && S.conf.activeTurnId);   // [CONF_CRED_RETRY_V1]
    if (CREDENTIAL_STEWARD_ENABLED) {
      if (_cxConfTurn) confLeaseBeginAttempt(S, 'codex');
      try {
        if (S.pendingCodexCredentialRefresh) { S.credentialCodexAccount = null; S.pendingCodexCredentialRefresh = false; }   // [ACCT_PANE_ISO_V1] a pane-local switch during the prior turn: adopt the newly-selected Codex account now
        if (!S.credentialCodexAccount) S.credentialCodexAccount = resolveRoomAccount(S, 'codex') || stewardText(['active-codex']);
        codexAccount = S.credentialCodexAccount;
        // [TASK407] Per-room isolated Codex home: two panes on the SAME account run concurrently
        // (no shared auth.json); refresh material is neutralized in the runtime copy and finalize
        // NEVER writes canonical back. Room id = sanitized key + full sha256 (injective).
        const _cxRid = S.key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) + '-' + require('crypto').createHash('sha256').update(S.key).digest('hex');
        _cxRoomDir = path.join(CREDENTIAL_STATE_DIR, 'runtime', 'codex', codexAccount, _cxRid);
        // Conference turns validate/refresh the canonical credential under the
        // steward's per-account lock before receiving an access-only room copy.
        // Ordinary rooms retain the cheaper prepare-only path.
        env.CODEX_HOME = stewardText([_cxConfTurn ? 'issue-codex' : 'prepare-codex', codexAccount, _cxRoomDir]);
      } catch (e) {
        console.error('[Bridge] credential steward Codex issuance failed:', e.message);   // raw detail: LOG ONLY
        const cat = classifyIssueError(e);
        S.processing = false; S.inFlight = []; S.codexQueue = []; clearPending(S.key);
        if (_cxConfTurn) { confSpawnFailed(S, { engine: 'codex', cat: cat }); return; }
        S.send({ type: 'error', text: confCredMessage(cat === 'reauth' ? 'reauth' : (cat === 'transient' ? 'exhausted' : 'unknown'), { engineLabel: 'Codex' }) });
        S.send({ type: 'done', code: -1 }); return;
      }
    }
    try {
      if (CREDENTIAL_STEWARD_ENABLED) {
        const lock = path.join(CREDENTIAL_STATE_DIR, `codex-room-${require('crypto').createHash('sha256').update(String(_cxRoomDir||codexAccount)).digest('hex').slice(0,32)}.lock`);   // [TASK407] per-room lock: uncontended (instant acquire) keeps the sentinel/discriminator intact while allowing same-account cross-room overlap
        // [CONF_CRED_RETRY_V1] Durable lock-contention discriminator: the instant flock
        // holds the lock, the wrapper prints __LOCK_ACQUIRED__ to stderr. A nonzero exit
        // with NO sentinel seen ⇒ flock timed out before acquiring (retryable transient);
        // a nonzero exit AFTER the sentinel ⇒ Codex's own exit (runtime), regardless of
        // Codex's exit-code space. Sentinel is stripped from all user-visible output.
        proc = spawn('flock', ['-w', '30', lock, 'bash', '-c', 'printf "__LOCK_ACQUIRED__\\n" >&2; exec codex "$@"', 'flockwrap', ...args], { cwd: CLAUDE_CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
      } else {
        proc = spawn('codex', args, { cwd: CLAUDE_CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
      }
    }
    catch (e) { S.processing = false; S.inFlight = []; S.codexQueue = []; clearPending(S.key); if (_cxConfTurn) { confSpawnFailed(S, { engine: 'codex', cat: 'transient' }); return; } S.send({ type: 'error', text: 'Codex could not start. Resume to try again.' }); S.send({ type: 'done', code: -1 }); return; }   // [CONF_CRED_RETRY_V1]
    S.currentProc = proc;
    S.procEngine = 'codex';
    S.lastEngine = 'codex';
    try { S.send({ type: 'turn_account', engine: 'codex', account: acctMeta('codex', S) }); } catch (e) {}   // [ACCT_PANE_ISO_V1] immutable per-turn attribution
    S._lastEvAt = null; S._lastEvType = null; S._lastToolName = null;   // [TASK474] reset diagnostics per spawn
    S._lastProgressAt = Date.now(); S._turnSeq = (S._turnSeq || 0) + 1; S._stallNotifiedTurn = null;   // [TASK646] fresh turn: reset progress clock + bump turn seq
    S.armWatch(CLAUDE_STARTUP_TIMEOUT, '\u23F1 Codex failed to start \u2014 session reset.');
    let accountEmail = '';
    // Attribute failures to this pane's steward-selected account, not whichever
    // account happens to be globally active while concurrent turns are running.
    try { accountEmail = codexEmail(JSON.parse(fs.readFileSync(path.join(CODEX_ACCT_DIR, codexAccount + '.auth.json'), 'utf8'))); } catch {}
    if (!accountEmail) { try { accountEmail = codexEmail(JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8'))); } catch {} }
    const errors = createCodexErrorReporter(data => S.send(data), accountEmail);
    let buf = '';
    // [CONF_CRED_RETRY_V1] async-failure discriminators for the terminal handlers:
    // lockAcquired = flock sentinel seen (across chunk boundaries); sawFailure = Codex
    // reported turn.failed/error before exit (partial output must NOT advance the FSM).
    let lockAcquired = false, sawFailure = false, _stderrTail = '';
    proc.stdout.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n'); buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (!ev || !ev.type) continue;
        S._lastEvAt = Date.now(); S._lastEvType = ev.type;   // [TASK474] watchdog diagnostics
        if (ev.type === 'assistant' || ev.type === 'result' || ev.type === 'item.started' || ev.type === 'item.completed' || ev.type === 'turn.completed' || (ev.type === 'user' && ev.message) || (ev.type === 'system' && ev.subtype === 'init')) S._lastProgressAt = Date.now();   // [TASK646] forward-progress clock — meaningful events only, NOT every event
        if (ev.type === 'item.started' && ev.item && ev.item.type === 'command_execution') S._lastToolName = 'command_execution';
        if (ev.type === 'turn.failed' || ev.type === 'error') {
          sawFailure = true;   // [CONF_CRED_RETRY_V1] pre-exit failure signal
          errors.failed((ev.error && ev.error.message) || ev.message || '');
        }
        for (const m of parseCodexEvent(ev)) {
          if (m.kind === 'session') { if (S.conf) { try { promoteRoomKey(S, m.id); } catch (e) {} } S.threadId = m.id; persistRoom(S); confLeaseCommit(S, S.conf ? S.conf.activeTurnId : null); S.send({ type: 'session_id', id: m.id }); try { confRegisterRoom(S); } catch (e) {} }  // [CODEX_DURABLE_V2] [CONF_ROOM_ASSOC_V1]
          else if (m.kind === 'stream') { if (S.orch && m.data && m.data.type === 'assistant' && m.data.message) { for (const b of (m.data.message.content || [])) { if (b && b.type === 'text' && b.text) S._orchAcc = (S._orchAcc || '') + b.text + '\n'; } }   /* [ORCH_V1] accumulate codex */
            if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId && m.data && m.data.type === 'assistant' && m.data.message) { for (const b of (m.data.message.content || [])) { if (b && b.type === 'text' && b.text) S.conf._accParts = (S.conf._accParts || '') + b.text + '\n'; } } S.send({ type: 'stream', data: m.data, confTurnId: (S.conf && S.conf.status === 'running') ? (S.conf.activeTurnId || null) : null }); }
          else if (m.kind === 'result' && m.usage) {
            // cached_input_tokens is a subset of input_tokens in Codex usage.
            S.codexCtxTokens = Number(m.usage.input_tokens || 0);
            S.send({ type: 'codex_usage', usage: m.usage, ctxTokens: S.codexCtxTokens });
          }
        }
        S.armWatch(CLAUDE_TIMEOUT_MS, watchMsg(S.procEngine));
      }
    });
    proc.stderr.on('data', d => {
      let s = d.toString();
      // [CONF_CRED_RETRY_V1] detect the flock sentinel across chunk boundaries, then
      // strip it so it never reaches logs or the user.
      if (!lockAcquired) {
        const combined = _stderrTail + s;
        if (combined.indexOf('__LOCK_ACQUIRED__') !== -1) lockAcquired = true;
        _stderrTail = combined.slice(-32);
      }
      s = s.replace(/__LOCK_ACQUIRED__\n?/g, '');
      if (s) { console.log('[codex stderr]', s.slice(0, 300)); errors.stderr(s); }
    });
    // [CONF_CRED_RETRY_V1] Route a pre-completion conference failure through the shared
    // FSM handler (transient=retry, runtime=pause) instead of stranding or advancing.
    // NON-conference rooms and clean successes are byte-identical to before.
    const _cxConfFail = (cat) => {
      S.inFlight = []; S.codexQueue = []; clearPending(S.key);
      try { confSpawnFailed(S, { engine: 'codex', cat: cat }); }
      catch (e) { console.log('[Bridge] [CONF_CRED_RETRY_V1] codex conf-fail route failed:', e.message); }
    };
    proc.on('error', e => {
      if (S.currentProc !== proc) return;
      S.currentProc = null; S.clearWatch(); S.processing = false;   // detach before routing
      console.log('[Bridge] codex proc error:', e.message);
      if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId) return _cxConfFail('runtime');
    });
    proc.on('close', code => {
      if (S.currentProc !== proc) return;
      S.currentProc = null;   // [CONF_CRED_RETRY_V1] detach before any routing/scheduling
      if (CREDENTIAL_STEWARD_ENABLED && codexAccount) {
        try { stewardText(['finalize-codex', codexAccount, _cxRoomDir]); }   // [TASK407] status-only: never writes canonical back
        catch (e) { console.error('[Bridge] Codex credential reconciliation failed:', e.message); }
      }
      S.clearWatch(); S.processing = false;
      // [CONF_CRED_RETRY_V1] Pre-success exit during a live conference turn: a nonzero
      // exit or a reported failure must NOT run confFinishTurn (which would advance on
      // empty/partial output). Lock-timeout (no sentinel) or an open attempt lease ⇒
      // transient (retry); any other pre-success exit ⇒ runtime (pause, resumable).
      const _confActive = S.conf && S.conf.status === 'running' && S.conf.activeTurnId;
      if (_confActive && (code !== 0 || sawFailure)) {
        // Codex credential issuance (prepare/active-codex) is synchronous too; the ONLY async
        // credential/lock signal is flock never acquiring the lock (no sentinel). That alone is
        // lock-transient (retry). Any other nonzero exit — Codex ran (sentinel seen) then failed —
        // is runtime (pause). Never infer transient from the recovery lease being open.
        const _lockTimeout = CREDENTIAL_STEWARD_ENABLED && !lockAcquired;
        // confSpawnFailed is the sole messaging site (emits its own done/status).
        return _cxConfFail(_lockTimeout ? 'transient' : 'runtime');
      }
      S.send({ type: 'done', code: code || 0 });
      if (S.inFlight.length) S.inFlight.shift();   // [CODEX_DURABLE_V4] drop the completed prompt only
      const q = S.codexQueue || [];
      if (q.length) {
        journalPending(S);                          // [CODEX_DURABLE_V4] rewrite journal before the next queued turn
        const next = q.shift();
        setTimeout(() => S._runCodexTurn(next), 50);
      } else {
        clearPending(S.key);                        // [CODEX_DURABLE_V4] queue drained — clear recovery state
        try { autoNameRoom(S); } catch (e) {}       /* AUTONAME_CODEX_V1 */
        if (S.conf && S.conf.status === 'running' && S.conf.activeTurnId) { try { confFinishTurn(S, 'codex'); } catch (e) { console.log('[Bridge] [CONFERENCE_V1] finish(codex) failed:', e.message); } }
        if (S.orch && global.__ORCH) { const _t = S._orchAcc || ''; S._orchAcc = ''; try { global.__ORCH.onTurnEnd(S, 'codex', _t); } catch (e) { console.log('[Bridge] [ORCH_V1] codex turn end failed:', e.message); } }
        if (S.evictIfReady) S.evictIfReady();
      }
    });
  };
  S._sendCodex = (text, _meta) => {
    S.codexQueue = S.codexQueue || [];
    S.pendingEngine = 'codex';        // [CODEX_DURABLE_V4] journal tag
    S.inFlight.push(text);            // [CODEX_DURABLE_V4] enter the durable queue exactly once (active or queued)
    const _ackRid = (Array.isArray(S._pendingReqIds) && S._pendingReqIds.length) ? S._pendingReqIds.shift() : null;   // [TASK646C] FIFO: this send's own reqId
    const _persisted = journalPending(S);   // [TASK646B] persist so a bridge blip can re-inject this Codex turn
    if (_persisted === false && DURABLE_SEND) {   // durable write failed — roll back the queue entry + nack
      S.inFlight.pop();
      if (_ackRid && Array.isArray(S._inflightReqIds)) { const _i = S._inflightReqIds.indexOf(_ackRid); if (_i >= 0) S._inflightReqIds.splice(_i, 1); }
      try { S.send({ type: 'chat_nack', roomId: S.key, reqId: _ackRid || null, reason: 'persist_failed' }); } catch (e) {}
      return;
    }
    if (_persisted === true && _ackRid) { try { S.send({ type: 'chat_ack', roomId: S.key, reqId: _ackRid }); } catch (e) {} }   // [TASK646C] ACK only after durable persist
    // An idle *Claude* persistent proc occupies the slot but isn't a Codex turn
    // in flight. Tear it down so Codex can run; Claude losslessly resumes from
    // its transcript (--resume <sessionId>) on its next turn.
    if (S.currentProc && S.procEngine === 'claude' && !S.processing) {
      try { S.currentProc.kill('SIGKILL'); } catch {}
      S.currentProc = null; S.procEngine = null;
    }
    if (S.processing || S.currentProc) { S.codexQueue.push(text); return; }
    // Warm this room's browser first so _codexMcpUrl() resolves the per-room
    // port (mirrors Claude's sendToClaude). Non-fatal: falls back to shim/none.
    if (roomStack) {
      S.processing = true; S.send({ type: 'thinking' });
      roomStack.ensureRoom(S.key)
        .catch(e => console.log('[Bridge] ensureRoom (codex) failed, using fallback MCP:', e.message))
        .then(() => { S.processing = false; S._runCodexTurn(text); });
      return;
    }
    S._runCodexTurn(text);
  };

  // [CODEX_DURABLE_V4] Dispatch to a SPECIFIC engine without touching the room's saved
  // engineOverride, preserving each engine's browser-warming. Used by normal dispatch
  // (via sendToClaude) and by blip-replay recovery.
  S.sendToEngine = (engine, text, meta) => {
    if (engine === 'codex') return S._sendCodex(text, meta);
    if (roomStack && !S.currentProc) {
      if (!S.processing) S.send({ type: 'thinking' });
      roomStack.ensureRoom(S.key)
        .catch(e => console.log('[Bridge] ensureRoom failed, using fallback MCP:', e.message))
        .then(() => S._sendNow(text, meta));
      return;
    }
    S._sendNow(text, meta);
  };
  S.sendToClaude = (text, meta) => S.sendToEngine((S.engineOverride || currentEngine()), text, meta);

  // [COMPACT_ACCT_STABLE_V1] Return {which,resetsAt} if the session context-owner Claude
  // account is at its session (5h) or weekly (7d) limit, else null. Reuses the usage
  // snapshot the bridge already scrapes; reset-aware (a rolled-over window reads 0%).
  S._compactOwnerExhausted = () => {
    const owner = S.contextOwnerClaudeAccount;
    if (!owner) return null;
    let u = null;
    try { u = normalizeUsage(readAccountUsageByName(owner)); } catch (e) {}
    if (!u) return null;
    const cap = Number(process.env.BRIDGE_COMPACT_EXHAUST_PCT || 100);
    if (u.seven_day_pct != null && u.seven_day_pct >= cap) return { which: '7d', resetsAt: u.seven_day_resets_at || null };
    if (u.five_hour_pct != null && u.five_hour_pct >= cap) return { which: '5h', resetsAt: u.five_hour_resets_at || null };
    return null;
  };
  // [COMPACT_ACCT_STABLE_V1] Pin the next Claude spawn to the context-owner account so
  // /compact runs on the account holding this session context — never a rotated-to or
  // switched-to account. Retires an idle worker on a different account and holds a pending
  // pane-switch for just this turn (released when the compaction turn completes, see E5).
  S._pinClaudeCompaction = () => {
    const owner = S.contextOwnerClaudeAccount;
    if (!owner) return false;
    const liveClaude = S.currentProc && S.procEngine === 'claude';
    if (liveClaude && S.credentialClaudeAccount === owner && !S.pendingClaudeCredentialRefresh) return false;   // already on the owner — /compact steers straight in
    if (liveClaude && !S.processing) { try { S.currentProc.kill('SIGKILL'); } catch (e) {} S.currentProc = null; S.procEngine = null; }
    S.pendingClaudeCredentialRefresh = false;   // don't let a pane-switch retire our pin this turn
    S.credentialClaudeAccount = owner;           // spawnProc keeps a non-null pin
    S._compactPinActive = true;
    return true;
  };
  S.maybeAutoCompact = () => {
    if (S.conf && S.conf.status === 'running') return;   // [CONFERENCE_V1] never inject /compact during a conference
    const tokenBudget = AUTO_COMPACT_TOKENS > 0;
    if (!tokenBudget && AUTO_COMPACT_PCT <= 0) return;
    if (S.compacting) { S.compacting = false; return; }
    if (S.processing || S.pendingTurns > 0) return;
    const over = tokenBudget
      ? (S.ctxTokens != null && S.ctxTokens >= AUTO_COMPACT_TOKENS)
      : (S.ctxPct != null && S.ctxPct >= AUTO_COMPACT_PCT);
    if (!over) return;
    if (Date.now() - S.lastCompactAt < AUTO_COMPACT_COOLDOWN_MS) return;
    const _caEng = S.engineOverride || currentEngine();   // [COMPACT_ACCT_STABLE_V1]
    if (_caEng === 'claude' && S.contextOwnerClaudeAccount) {
      const _caEx = S._compactOwnerExhausted();
      if (_caEx) { S.lastCompactAt = Date.now(); console.log('[Bridge] [COMPACT_ACCT_STABLE_V1] auto-compaction deferred — context account ' + S.contextOwnerClaudeAccount + ' at its ' + _caEx.which + ' limit; retry after it resets'); return; }
    }
    S.compacting = true;
    S.lastCompactAt = Date.now();
    const where = tokenBudget ? `${S.ctxTokens} tokens (threshold ${AUTO_COMPACT_TOKENS})` : `${S.ctxPct}% (threshold ${AUTO_COMPACT_PCT}%)`;
    const human = tokenBudget ? `~${Math.round(S.ctxTokens / 1000)}k tokens` : `${S.ctxPct}%`;
    console.log(`[Bridge] Auto-compacting session ${S.sessionId} at ${where}`);
    S.send({ type: 'status', text: `🗜 Context at ${human} — auto-compacting to free space…` });
    if (_caEng === 'claude') S._pinClaudeCompaction();   // [COMPACT_ACCT_STABLE_V1]
    S.sendToClaude('/compact');
  };

  return S;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let S = null;   // the client session this socket is currently driving

  // Bind this socket to a (possibly pre-existing) client session. If that session
  // still has a live Claude process from a socket that just disconnected, we
  // reattach: cancel its grace timer and flush everything buffered while detached,
  // so an in-flight answer survives a refresh / blip.
  function attach(clientId, roomId) {
    // Room keyed by roomId: devices sharing a roomId share the room object and
    // mirror; a different roomId gets its own room + Claude process. Default
    // 'shared' preserves single-room behaviour for clients that send no roomId.
    const key = (typeof roomId === 'string' && roomId.slice(0, 80)) || 'shared';
    // [ROOMLINK_V1] Resolvability BEFORE makeSession (which would create an empty entry
    // that must NOT count). A room is resolvable only with meaningful durable state; a
    // draft-* id is never resolvable. Used to warn a device that opened an unresolvable
    // shared link instead of silently showing an empty/wrong room.
    const _rlRec = _loadRoomMap()[key];
    const _rlLive = clientSessions.get(key);
    const _rlResolvable = key !== 'shared'
      && !String(key).startsWith('draft-')
      && (sessionFileExists(key) || !!(_rlRec && (_rlRec.sessionId || _rlRec.threadId)) || !!chatData[key] || !!(_rlLive && (_rlLive.sessionId || _rlLive.threadId)));
    S = clientSessions.get(key);
    if (!S) {
      S = makeSession(key);
      // If the room key is an existing Claude transcript, resume it on next turn.
      if (sessionFileExists(key)) S.sessionId = key;
      restoreRoom(S);   // [CODEX_DURABLE_V2] re-derive threadId/lastEngine/engineOverride from disk
      clientSessions.set(key, S);
    }
    if (S.graceTimer) { clearTimeout(S.graceTimer); S.graceTimer = null; }
    S.evictWhenIdle = false;
    S.sockets.add(ws);
    S.lastActiveAt = Date.now();
    console.log('[Bridge] Client attached:', clientId, 'room', key, `(${S.sockets.size} socket(s))`, S.processing ? '(reattached mid-turn)' : '');
    // Send status/session/state directly to this socket only (others are already up to date).
    ws.send(JSON.stringify({ type: 'status', text: 'Connected to Claude Code bridge. Ready.' }));
    if (S.buffer.length) { const b = S.buffer; S.buffer = []; for (const d of b) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(d)); } }
    try { flushFailed(S, ws); } catch (e) {}   // [TASK646C] replay durable failed turns to this socket, then consume
    if (S.sessionId) {
      ws.send(JSON.stringify({ type: 'session_id', id: S.sessionId }));
      // [MOBILE_RESYNC_V1] Push saved history so a second device loads the same conversation,
      // AND so a reconnecting/foregrounded client reconciles to the authoritative transcript.
      // Tagged with room identity + resync:true, and sent EVEN WHEN EMPTY so a client showing
      // stale rows for a now-empty room clears them. Skipped for a live/paused conference —
      // confRecover below re-emits the conference-authoritative conf_sync instead.
      const _confLiveHere = S.conf && (S.conf.status === 'running' || S.conf.status === 'paused');
      if (!_confLiveHere) {
        const hist = chatData[S.sessionId];
        const _baseMsgs = (hist && Array.isArray(hist.messages)) ? hist.messages : [];
        if (ROOM_RECOVER) {   // [ROOMVIEW_STALL_V1] reconcile the tail the live stream may have dropped
          const _capKey = S.key, _capSid = S.sessionId;
          roomRecoverMerge(_capSid, _capSid, _baseMsgs).then(merged => {
            if (ws.readyState !== WebSocket.OPEN) return;
            if (!S || S.key !== _capKey) return;   // socket switched rooms mid-read — reject stale result
            ws.send(JSON.stringify({ type: 'history_sync', roomId: _capKey, sessionId: _capSid, processing: !!S.processing, resync: true, messages: merged, hiddenMids: roomHiddenMids(_capSid) }));
          }).catch(() => {});
        } else {
          ws.send(JSON.stringify({ type: 'history_sync', roomId: S.key, sessionId: S.sessionId, processing: !!S.processing, resync: true, messages: _baseMsgs, hiddenMids: roomHiddenMids(S.sessionId) }));
        }
      }
    }
    // [ROOMLINK_V1] The link named a room we cannot resolve to any real conversation: tell
    // the client so it can show an honest "not found" notice instead of silently sitting in
    // an empty/different room. Harmless for older clients (unknown message type is ignored).
    if (!_rlResolvable && key !== 'shared') {
      ws.send(JSON.stringify({ type: 'room_unresolved', roomId: key, kind: String(key).startsWith('draft-') ? 'draft' : 'unknown' }));
    }
    ws.send(JSON.stringify(S.engineState()));
    // [WAKE_V1] push this room's wake states to the joining socket (scoped to the joined room)
    try { for (const _w of Object.values(wakes)) { if (_w.roomKey === key) ws.send(JSON.stringify({ type: 'wake_state', wake: wakePublic(_w) })); } } catch (e) {}
    if (S.processing) ws.send(JSON.stringify({ type: 'thinking' }));
    try {
      const _cdisk = confLoad(S.key);   // [CONFERENCE_ROOMSWITCH_V1] load inside try so a read failure follows the intended error handling
      if (S.conf || (_cdisk && _cdisk.status !== 'superseded')) confRecover(S);
      else ws.send(JSON.stringify({ type: 'conf_status', status: 'idle', roomId: S.key }));   // [CONF_IDLE_ROOMID_V1] authoritative "no conference here" + the room it belongs to; FIFO-ordered after any stale old-room frames
    } catch (e) { console.log('[Bridge] [CONFERENCE_V1] confRecover failed:', e.message); }
  }

  // Remove a socket from its room; when the room empties, start the grace timer
  // and evict the room afterwards so the Map can't grow without bound.
  function detach(sock, sess) {
    if (!sess) return;
    sess.sockets.delete(sock);
    if (sess.sockets.size > 0) {
      console.log('[Bridge] Socket left room', sess.key, '—', sess.sockets.size, 'still connected');
      return;
    }
    sess.lastActiveAt = Date.now();
    // Session-backed rooms stay warm far longer so switching away from an idle
    // room doesn't tear it down; anon/draft rooms keep the short reconnect grace.
    // The warm-room cap bounds how many live idle procs we keep on the container.
    const graceMs = (sess.sessionId || sess.threadId) ? WARM_ROOM_TTL_MS : RECONNECT_GRACE_MS;   // [CODEX_DURABLE_V2]
    console.log('[Bridge] Room', sess.key, `empty — grace ${Math.round(graceMs / 1000)}s`);
    if (sess.sessionId || sess.threadId) enforceWarmCap(sess);   // [CODEX_DURABLE_V2]
    clearTimeout(sess.graceTimer);
    sess.graceTimer = setTimeout(() => {
      if (sess.conf && sess.conf.status === 'running') { sess.evictWhenIdle = true; console.log('[Bridge] [CONFERENCE_V1] grace expired but conference running — keeping room alive:', sess.key); return; }
      if (sess.processing || sess.pendingTurns > 0) {
        // A turn is still running with no devices attached. Don't kill it —
        // let it finish in the background; evict once it goes idle (evictIfReady).
        sess.evictWhenIdle = true;
        console.log('[Bridge] Grace expired but turn in flight — keeping room alive:', sess.key);
        return;
      }
      sess.killCurrentProc('grace expired');
      clientSessions.delete(sess.key);
      console.log('[Bridge] Grace expired — room closed:', sess.key);
    }, graceMs);
  }

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    // The client announces its stable id first so we can reattach a live session.
    if (msg.type === 'hello') {
      const cid = (typeof msg.clientId === 'string' && msg.clientId.slice(0, 64)) || ('anon-' + Date.now());
      ws._clientId = cid;
      const room = (typeof msg.roomId === 'string' && msg.roomId.slice(0, 80)) || 'shared';
      attach(cid, room);
      return;
    }
    // Fallback for older/cached clients that don't send hello: shared room.
    if (!S) { ws._clientId = ws._clientId || ('anon-' + Math.random().toString(36).slice(2)); attach(ws._clientId, 'shared'); }

    if (msg.type === 'ping') {
      S.send({ type: 'pong', ts: Date.now() });
    } else if (msg.type === 'status_query') {
      // Client stall-watchdog liveness probe: report this room's real turn
      // state so the UI can self-recover a missed 'done' (permanent spinner).
      ws.send(JSON.stringify({ type: 'room_status', processing: !!S.processing, pendingTurns: S.pendingTurns || 0 }));
    } else if (msg.type === 'failed_ack') {
      try { ackFailed(S.key, Array.isArray(msg.ids) ? msg.ids : []); } catch (e) {}   // [TASK646F] client confirmed a durable failed record
    } else if (msg.type === 'set_engine') {
      if (msg.roomId !== S.key || !['claude', 'codex', 'global'].includes(msg.mode)) return;
      if (S.processing || S.pendingTurns > 0 || confActive(S)) {
        ws.send(JSON.stringify(S.engineState('Engine unchanged: a turn or conference is still active. Wait for it to finish, or press Stop, then select the engine again.')));
        return;
      }
      // [ENGINE_GLOBAL_ONLY_V1] 'claude'/'codex' switch the ONE global engine — every room
      // follows it. An older tab that still means "pin this room" is normalized into the
      // same global switch (never a pin), so no client can reintroduce per-room engines.
      // 'global' from an older tab is a no-op re-assert: there is nothing left to unpin.
      // [ENGINE_PER_ROOM_V1] Engine type is PER ROOM. 'claude'/'codex' pin ONLY this room;
      // 'global' clears the pin so the room falls back to the default marker. Never writes the
      // shared marker and never touches any other room, so choosing an engine in one room can
      // no longer change another room's engine. (Reverses ENGINE_GLOBAL_ONLY_V1.)
      S.engineOverride = (msg.mode === 'claude' || msg.mode === 'codex') ? msg.mode : null;
      persistRoom(S);
      S.send(S.engineState());
    } else if (msg.type === 'chat') {
      // Guard against socket drift: reconnect races can leave this socket bound to
      // a different room than the UI shows. Re-bind to the room the client says it
      // is in before dispatching, so a message never lands in the wrong room.
      if (typeof msg.roomId === 'string' && msg.roomId && S && S.key !== msg.roomId.slice(0, 80)) {
        const _want = msg.roomId.slice(0, 80);
        console.log('[Bridge] chat room drift: socket in', S.key, 'but client says', _want, '— re-binding');
        detach(ws, S);
        attach(ws._clientId, _want);
      }
      // Only accept attachment paths that the server itself created under
      // UPLOAD_DIR — never let a client point Claude at an arbitrary file.
      const atts = (Array.isArray(msg.attachments) ? msg.attachments : [])
        .filter(a => a && typeof a.path === 'string'
          && path.resolve(a.path).startsWith(UPLOAD_DIR + path.sep)
          && fs.existsSync(a.path));
      let prompt = (msg.text || '').trim();
      if (atts.length) {
        const list = atts.map(a => `- ${a.path}`).join('\n');
        prompt += `${prompt ? '\n\n' : ''}[The user attached ${atts.length} file(s). ` +
          `Use your Read tool to open ${atts.length > 1 ? 'each path' : 'the path'} below ` +
          `(images render visually) before responding:\n${list}\n]`;
      }
      if (!prompt.trim()) return;
      // [TASK646B] Durable-send dedup. reqId is client-minted and stable across resend/replay.
      // If it is already in flight (a resend, or a journal replay re-registered it), re-ACK and
      // return — converge onto the single in-flight dispatch instead of running the turn twice.
      const _rid = (typeof msg.reqId === 'string' && /^[A-Za-z0-9:_.-]{1,80}$/.test(msg.reqId)) ? msg.reqId : null;
      if (_rid && ((Array.isArray(S._inflightReqIds) && S._inflightReqIds.includes(_rid)) || isReqDone(S.key, _rid))) {
        try { S.send({ type: 'chat_ack', roomId: S.key, reqId: _rid, dedup: true }); } catch (e) {}   // [TASK646C] in-flight OR already-completed -> converge, never re-dispatch
        return;
      }
      // Broadcast the user's text to all OTHER sockets so every device shows the prompt.
      const displayText = (msg.text || '').trim();
      // [CONF_USERROW_IDENTITY_V1] ONE display rule, three consumers (the sender's optimistic
      // bubble, user_msg on other devices, and the stored conference row). Derived here from
      // the server's OWN inputs (validated attachment names) — never from a client-supplied
      // display field, and never the engine prompt, which carries the attachment block.
      const _dispFull = displayText + (atts.length ? ((displayText ? '\n' : '') + atts.map(a => '\uD83D\uDCCE ' + a.name).join('\n')) : '');
      // [BUBBLE_TS_V1] Ratify the instant the originating client minted for this row.
      const _rowTsRaw      = msg.rowTs;
      const _rowTs         = confValidRowTs(_rowTsRaw);
      const _rowTsReplaced = !(Number.isInteger(_rowTsRaw) && _rowTsRaw === _rowTs);
      const _rowMid        = (typeof msg.rowMid === 'string' && /^[A-Za-z0-9:_-]{1,80}$/.test(msg.rowMid)) ? msg.rowMid : null;
      const _confFreshStart = (msg.engineMode === 'conference' && typeof msg.reqId === 'string' && !!msg.reqId);   // [CONF_TASK_ASSOC_V1]
      // [CONFERENCE_V1] Conference is its own orchestration flow — handle first, before the guard.
      const _confRoute = (msg.engineMode === 'conference' || confActive(S) || confLive(S));   // [CONF_ROUTE_PAUSED_V1]
      // An interjection defers its broadcast until confInterject has minted/returned the
      // canonical row id, so every device renders that ONE row instead of a private copy.
      const _confInterject = _confRoute && confLive(S) && !_confFreshStart;
      if (!_confFreshStart && !_confInterject) _confBcastUser(S, ws, _dispFull, _rowMid, _rowTs, _rowTsReplaced);   // [BUBBLE_TS_V1]
      if (_confRoute) {
        const _S = S, _ws = ws, _iid = (typeof msg.interjectId === 'string') ? msg.interjectId : null;
        confTryStart(S, prompt, msg, { displayText: _dispFull, rowTs: _rowTs })   // [BUBBLE_TS_V1]
          .then(function (tid) {
            if (!_confInterject) return;
            const _mid = tid ? ('conf:' + tid) : null;
            _confBcastUser(_S, _ws, _dispFull, _mid, _rowTs, _rowTsReplaced);   // [BUBBLE_TS_V1]
            if (_mid && _iid) {
              try { if (_ws.readyState === WebSocket.OPEN) _ws.send(JSON.stringify({ type: 'conf_interject_ack', roomId: _S.key, interjectId: _iid, mid: _mid, ts: _rowTs })); } catch (e) {}   // [BUBBLE_TS_V1]
            }
          })
          .catch(e => console.error('[CONF_TASK_ASSOC_V1] start failed', e && e.message));   // idempotency + task-association gate
        return;
      }
      // [CODEX_DURABLE_V6] Never switch engines mid-turn — it would interleave the two
      // engines' queue/journal state. Hold the room's current engine, notify, and require
      // the user to resend once the active turn drains. Does NOT mutate engineOverride.
      {
        const _req = (msg.engineMode === 'claude' || msg.engineMode === 'codex') ? msg.engineMode
                   : (msg.engineMode === 'global' ? currentEngine() : null);
        if (S.processing && _req && _req !== (S.procEngine || S.engineOverride || currentEngine())) {
          S.send(S.engineState('Message not sent: a turn is still running on the previous engine. Wait or press Stop, then select the engine and resend your message.'));
          return;
        }
      }
      // [ENGINE_GLOBAL_ONLY_V1] msg.engineMode is ADVISORY only — a chat message can no longer
      // pin a room. An older tab asking for the engine the marker isn't on falls through to the
      // capture-once guard below and gets an "engine changed — resend" frame, which is honest,
      // instead of silently resurrecting a per-room pin.
      // [ENGINE_PER_ROOM_V1] Keep this room's engine pin across turns. An explicit engineMode of
      // 'claude'/'codex' (re)pins THIS room; 'global'/absent leaves the existing pin untouched so
      // the room never silently resets to the default. The capture-once guard below still verifies.
      if (msg.engineMode === 'claude' || msg.engineMode === 'codex') S.engineOverride = msg.engineMode;
      persistRoom(S);   // [CODEX_DURABLE_V2]
      // [ENGINE_AUTHORITATIVE_V1] Capture-once dispatch guard. Resolve the engine ONCE,
      // synchronously (before any await/callback), and never run under an engine the user
      // was not shown. The captured value is then passed explicitly to sendToEngine, which
      // does NOT re-resolve, so a marker flip after this point cannot change the turn.
      {
        const _captured = resolveRoomEngine(S);
        const _shown = (msg.displayedEngine === 'claude' || msg.displayedEngine === 'codex') ? msg.displayedEngine : null;
        if (!_shown) {
          S.send({ type: 'client_upgrade_required', roomId: S.key, engine: _captured.engine, mode: _captured.mode, rev: _captured.rev,
                   text: prompt, reason: 'This tab is out of date and could not confirm which engine it is showing. Please reload the page, then resend your message.' });
          return;
        }
        if (_shown !== _captured.engine) {
          const _lbl = _captured.engine === 'codex' ? 'Codex' : 'Claude';
          S.send({ type: 'engine_resync', roomId: S.key, engine: _captured.engine, mode: _captured.mode, rev: _captured.rev,
                   text: prompt, reason: 'The engine changed to ' + _lbl + ' since this view loaded — your message was not sent. It now shows ' + _lbl + '; resend to run on it.' });
          S.send(S.engineState());
          return;
        }
        S.turnEngine = _captured.engine;
        S.send({ type: 'turn_engine', engine: _captured.engine });
        if (_rid) {   // [TASK646B] register synchronously (no await before this) so journalPending persists it and the ack fires post-persist
          if (!Array.isArray(S._inflightReqIds)) S._inflightReqIds = [];
          if (!Array.isArray(S._pendingReqIds)) S._pendingReqIds = [];
          S._inflightReqIds.push(_rid); S._pendingReqIds.push(_rid);
        }
        S.sendToEngine(_captured.engine, prompt);
      }
    } else if (msg.type === 'resume_session') {
      // Join the room for this conversation (idempotent if already there).
      const target = (typeof msg.id === 'string' && msg.id.slice(0, 80)) || null;
      if (target && (!S || S.key !== target)) { detach(ws, S); attach(ws._clientId, target); }
    } else if (msg.type === 'adopt_session') {
      // Attach a specific Claude session id to the CURRENT (named/pinned) room
      // WITHOUT re-rooming, so a pinned-room client resumes its conversation after
      // a reconnect/restart while keeping its stable room key. Gentle: never
      // clobbers a live turn or an already-set session.
      const id = (typeof msg.id === 'string' && msg.id.slice(0, 80)) || null;
      if (id && S && !S.processing && !S.sessionId && sessionFileExists(id)) {   // [CODEX_DURABLE_V5] adopt a REAL Claude transcript only — never a Codex thread id
        S.sessionId = id;
        persistRoom(S);   // [CODEX_DURABLE_V3] persist adopted Claude session
        S.send({ type: 'session_id', id });
      }
    } else if (msg.type === 'request_resync') {
      // [MOBILE_RESYNC_V1] Targeted, read-only rehydrate for the REQUESTING socket only
      // (ws.send, never S.send — that would broadcast to every device in the room). Room
      // identity is authoritative; an empty payload is sent too so a stale client for a
      // now-empty room clears. A live/paused conference returns its own authoritative
      // conf_sync projection (running OR paused — a paused conference still owns the room).
      {
        const _c = S && S.conf;
        if (_c && (_c.status === 'running' || _c.status === 'paused')) {
          try {
            ws.send(JSON.stringify({ type: 'conf_sync', userRowIdentity: 1, roomId: S.key, task: _c.task || null, startReqId: _c.startReqId || null,
                                     messages: confDisplayMessages(S.key, _c) || [],
                                     status: _c.status, stage: _c.stage, stageLabel: confStageLabel(_c.stage, _c.taskType), subphase: _c.subphase,
                                     round: _c.round, maxRounds: _c.maxRounds, restriction: confRestrictionMode(_c),
                                     leadEngine: _c.leadEngine, reviewEngine: _c.reviewEngine }));
          } catch (e) {}
        } else if (S && S.sessionId) {
          try {
            ws.send(JSON.stringify({ type: 'session_id', id: S.sessionId }));
            const hist = chatData[S.sessionId];
            const _baseMsgs = (hist && Array.isArray(hist.messages)) ? hist.messages : [];
            if (ROOM_RECOVER) {   // [ROOMVIEW_STALL_V1] reconcile the tail the live stream may have dropped
              const _capKey = S.key, _capSid = S.sessionId;
              roomRecoverMerge(_capSid, _capSid, _baseMsgs).then(merged => {
                if (ws.readyState !== WebSocket.OPEN) return;
                if (!S || S.key !== _capKey) return;   // socket switched rooms mid-read — reject stale result
                ws.send(JSON.stringify({ type: 'history_sync', roomId: _capKey, sessionId: _capSid, processing: !!S.processing, resync: true, messages: merged, hiddenMids: roomHiddenMids(_capSid) }));
              }).catch(() => {});
            } else {
              ws.send(JSON.stringify({ type: 'history_sync', roomId: S.key, sessionId: S.sessionId, processing: !!S.processing, resync: true, messages: _baseMsgs, hiddenMids: roomHiddenMids(S.sessionId) }));
            }
          } catch (e) {}
        }
        // pure draft (no conf, no session): nothing authoritative to sync — no-op
      }
    } else if (msg.type === 'conf_start') {   // [CONFERENCE_V1]
      const brief = (msg.brief || '').toString().trim();
      if (!brief) return;
      confTryStart(S, brief, msg).catch(e => console.error('[CONF_TASK_ASSOC_V1] start failed', e && e.message));
    } else if (msg.type === 'conf_pause') { confPause(S);
    } else if (msg.type === 'conf_resume') { confResume(S);
    } else if (msg.type === 'conf_stop') { confStop(S);
    } else if (msg.type === 'conf_activate') {   // [CONF_ACTIVATE_UI_V1] restart-to-activate from the room; same gate as POST /__conf/activate
      const _c = S && S.conf;
      if (!_c || _c.status !== 'running') { try { S.send({ type: 'status', text: 'No running conference to activate.' }); } catch {} }
      else if (_c.stage !== 'verification') { try { S.send({ type: 'status', text: 'Restart-to-activate is only available at the verification stage (currently ' + (_c.stage || '?') + ').' }); } catch {} }
      else { try { confRequestActivation(S, {}); } catch (e) { try { S.send({ type: 'status', text: 'Activation failed: ' + e.message }); } catch {} } }
    } else if (msg.type === 'conf_watchdog_recover') {   // [CONF_WATCHDOG_V1 · TASK #181]
      const _wdSecret = confWatchdogSecret();
      let _wdOutcome;
      if (!_wdSecret || msg.token !== _wdSecret) _wdOutcome = 'UNAUTHORIZED';
      else { try { _wdOutcome = confWatchdogRecover(S); } catch (e) { _wdOutcome = 'ERROR'; } }
      ws.send(JSON.stringify({ type: 'conf_watchdog_result', roomId: S.key, outcome: _wdOutcome }));

    } else if (msg.type === 'compact') {
      console.log('[Bridge] Compacting session:', S.sessionId);
      const _mcEng = S.engineOverride || currentEngine();   // [COMPACT_ACCT_STABLE_V1]
      if (_mcEng === 'claude' && S.contextOwnerClaudeAccount) {
        const _mcEx = S._compactOwnerExhausted();
        if (_mcEx) {
          let _mcRt = 'later';
          try { if (_mcEx.resetsAt) _mcRt = new Date(_mcEx.resetsAt * 1000).toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires', hour: 'numeric', minute: '2-digit' }); } catch (e) {}
          S.send({ type: 'status', text: 'Compaction deferred \u2014 the context account is at its ' + (_mcEx.which === '7d' ? 'weekly' : 'session') + ' limit (resets ' + _mcRt + '). Try again after it resets.' });
          return;
        }
        S._pinClaudeCompaction();
      }
      S.sendToClaude('/compact');
    } else if (msg.type === 'cancel') {
      S.killCurrentProc('user cancel');
      S.send({ type: 'status', text: 'Cancelled.' });
    } else if (msg.type === 'reset') {
      S.killCurrentProc('user reset');
      S.sessionId = null;
      S.threadId = null; S.lastEngine = null; clearRoom(S.key);   // [CODEX_DURABLE_V3] drop both handles + durable record
      if (S.conf) { S.conf = null; S._confRecovered = false; confClearFile(S.key); }   // [CONFERENCE_V1]
      S.send({ type: 'status', text: 'Session reset — next message starts a fresh Claude session.' });
    } else if (msg.type === 'switch_session') {
      // Move this socket to another room. The old room keeps running for any other
      // devices on it (grace-evicted if it empties) — we do NOT kill it here.
      const target = (typeof msg.id === 'string' && msg.id.slice(0, 80)) || 'shared';
      if (!S || S.key !== target) {
        detach(ws, S);
        attach(ws._clientId, target);
        console.log('[Bridge] Socket switched to room:', target);
      }
    } else if (msg.type === 'hide_message' || msg.type === 'unhide_message') {
      // [HIDE_BUBBLE_V1] UI-only hide of a single bubble for ALL viewers of the room.
      // The append-only .jsonl transcript is never modified; fully reversible.
      const _hbKey = (S && S.key) ? S.key : msg.sessionId;
      const _hbMid = (typeof msg.mid === 'string') ? msg.mid : '';
      if (_hbKey && _hbMid && /^[A-Za-z0-9:_.-]{1,120}$/.test(_hbMid)) {
        let _rec = chatData[_hbKey];
        if (!_rec) _rec = chatData[_hbKey] = { messages: [], updated_at: Date.now() };
        if (!Array.isArray(_rec.hiddenMids)) _rec.hiddenMids = [];
        const _hi = _rec.hiddenMids.indexOf(_hbMid);
        if (msg.type === 'hide_message' && _hi < 0) _rec.hiddenMids.push(_hbMid);
        else if (msg.type === 'unhide_message' && _hi >= 0) _rec.hiddenMids.splice(_hi, 1);
        _rec.updated_at = Date.now();
        saveChatData();
        try { S.send({ type: 'hidden_update', roomId: _hbKey, hiddenMids: _rec.hiddenMids.slice() }); } catch (e) {}
      }
    } else if (msg.type === 'save_history') {
      if (Array.isArray(msg.messages)) {
        try {
          // [CONF_ROWID_V1] Resolve to the room's CANONICAL key (never a client-claimed
          // id) and, for a conference room, merge under the CLIENT writer: it may only
          // create/update cli:*/legacy:* rows and can never touch a conf: row, whatever
          // owner/rev the payload claims. Ordinary rooms keep the previous semantics.
          const _hk = (S && S.key) ? S.key : msg.sessionId;
          if (_hk && rowStoreIsConf(_hk)) {
            // [CONF_HEAL_V1] H2. A row with no mid is dropped by upsertRows. Stamp a
            // deterministic content-addressed id on legacy/snapshot payloads so the
            // message survives; refuse (rather than half-write) an ambiguous one.
            let _rows = msg.messages;
            let _skip = false;
            if (CONF_HEAL) {
              const _c = CONF_HEAL.classifySave(msg);
              if (_c.mode === 'reject') {
                _skip = true;
                console.log('[Bridge] [CONF_HEAL_V1] save refused for ' + _hk + ': ' + _c.error);
                try { S.send({ type: 'save_rejected', error: _c.error }); } catch (e2) {}
              } else if (_c.mode === 'legacy-snapshot') {
                _rows = CONF_HEAL.assignLegacyMids(msg.messages);
              }
            }
            if (!_skip) upsertRows(_hk, _rows, 'client');
          } else if (msg.sessionId) {
            const _prevH = chatData[msg.sessionId];   // [HIDE_BUBBLE_V1] keep hidden-bubble set across full replace
            chatData[msg.sessionId] = { messages: msg.messages, updated_at: Date.now(), hiddenMids: (_prevH && Array.isArray(_prevH.hiddenMids)) ? _prevH.hiddenMids : [] };
            saveChatData();
          }
        } catch (e) {
          console.error('[Bridge] History save error:', e.message);
        }
      }
    } else if (msg.type === 'question_answer') {
      // [ASK_QUESTION_V1] Validate against the authoritative registry (id must be outstanding
      // AND emitted by the CURRENT live process), consume atomically, inject a tool_result.
      const _qid = (typeof msg.tool_use_id === 'string') ? msg.tool_use_id : null;
      if (typeof msg.roomId === 'string' && msg.roomId && S && S.key !== msg.roomId.slice(0, 80)) {
        detach(ws, S); attach(ws._clientId, msg.roomId.slice(0, 80));
      }
      const _entry = (_qid && S && S.pendingQuestions) ? S.pendingQuestions.get(_qid) : null;
      const _qproc = _entry && _entry.proc;
      if (_entry && _qproc && _qproc === S.currentProc && !_qproc.killed && _qproc.stdin && _qproc.stdin.writable) {
        S.pendingQuestions.delete(_qid);   // atomic consume
        let _content;
        try { _content = JSON.stringify(msg.answers || {}); } catch (e) { _content = String(msg.answers || ''); }
        try { _qproc.stdin.write(toolResultJSON(_qid, _content)); S.send({ type: 'question_ack', tool_use_id: _qid }); }
        catch (e) { console.error('[Bridge] question_answer write failed:', e.message); S.send({ type: 'question_expired', tool_use_id: _qid }); }
      } else {
        if (_qid && S && S.pendingQuestions) S.pendingQuestions.delete(_qid);
        S.send({ type: 'question_expired', tool_use_id: _qid });
      }
    }
  });

  ws.on('close', () => {
    detach(ws, S);
  });

  ws.on('error', err => console.error('[Bridge] WS error:', err.message));
});

server.on('error', (err) => {
  // If the port is already held (e.g. an orphaned sibling), exit instead of
  // lingering as a zombie — the watchdog will free the port and relaunch cleanly.
  console.error(`[Bridge] Server error on port ${BRIDGE_PORT}: ${err.code || err.message}`);
  process.exit(1);
});

// [CONF_CONTAINED_V1] Boot reconciler: backfill every existing conference side-file's
// user-visible content into the room's own store (chatData), so already-existing rooms
// become self-contained without waiting for a new turn. Idempotent; never deletes the
// side-file (operational FSM state) — only mirrors display content.
try {
  const _files = fs.existsSync(CONF_DIR) ? fs.readdirSync(CONF_DIR).filter(f => f.endsWith('.json')) : [];
  let _bn = 0;
  for (const _f of _files) {
    try {
      const _c = JSON.parse(fs.readFileSync(path.join(CONF_DIR, _f), 'utf8'));
      if (!_c || _c.status === 'superseded' || !Array.isArray(_c.log) || !_c.log.length) continue;
      const _key = _f.replace(/\.json$/, '');
      const _msgs = confLogToMessages(_c);
      const _have = chatData[_key];
      // [CONF_ROWID_V1] Never replace a populated store (it holds client-owned tool rows).
      // Backfill only a genuinely empty room; otherwise merge under the conference writer.
      if (_have && Array.isArray(_have.messages) && _have.messages.length) {
        _have.conf = true;
        upsertRows(_key, _msgs, 'conf');
        continue;
      }
      chatData[_key] = { messages: _msgs, updated_at: Date.now(), conf: true, midVersion: 1 };
      _bn++;
    } catch (_) {}
  }
  if (_bn) { saveChatData(); console.log('[Bridge] [CONF_CONTAINED_V1] backfilled', _bn, 'conference room(s) into chatData'); }
} catch (e) { console.log('[Bridge] [CONF_CONTAINED_V1] boot reconcile failed:', e.message); }

server.listen(BRIDGE_PORT, '0.0.0.0', () => {
  console.log(`\n✅ Claude Code Bridge running`);
  console.log(`   HTTP:      http://0.0.0.0:${BRIDGE_PORT}`);
  console.log(`   WebSocket: ws://0.0.0.0:${BRIDGE_PORT}/ws`);
  console.log(`   noVNC URL: ${NOVNC_URL}`);
  console.log(`   Claude CWD: ${CLAUDE_CWD}\n`);
  // Re-inject any turns that were in flight when a previous instance was killed
  // (a blip). No-op unless RESUME_TURNS is enabled.
  try { setInterval(pollEngineMarker, 3000); } catch (e) {}
  try { replayPending(); } catch (e) { console.log('[Bridge] replayPending failed:', e.message); }
  // [CONF_ACTIVATION_V1] After the server + engines are up, re-open any conference whose
  // host was restarted to activate a fix. Deferred so sendToEngine has a live server.
  setTimeout(() => { try { confResumeActivations(); } catch (e) { console.log('[Bridge] [CONF_ACTIVATION_V1] resume sweep failed:', e.message); } }, 1500);
  setTimeout(() => { try { confResumeRetries(); } catch (e) { console.log('[Bridge] [CONF_CRED_RETRY_V1] retry sweep failed:', e.message); } }, 1600);
  setTimeout(() => { try { confReconcileRegistrations(); } catch (e) { console.log('[Bridge] [CONF_ROOM_ASSOC_V1] reconcile sweep failed:', e.message); } }, 1700);
  setInterval(() => { try { confReconcileRegistrations(); } catch (e) {} }, 600000);
});

// ── [ORCH_V1] Master-room orchestration ───────────────────────────────────────
// Children run in isolated git worktrees, report through a validated block, and are
// integrated under a serialized lock. Requires a clean git workspace (hard stop).
try {
  const _orchRT = require('./orch-runtime');
  const _execFileSync = require('child_process').execFileSync;
  const _taskCall = (method, urlPath, body) => {
    const jwt = bridgeTaskJwt();
    if (!jwt) throw new Error('no bridge task jwt');
    const args = ['-s', '-X', method, BRIDGE_TASK_API + urlPath, '-H', 'Authorization: Bearer ' + jwt];
    if (body) args.push('-H', 'Content-Type: application/json', '-d', JSON.stringify(body));
    const out = _execFileSync('curl', args, { encoding: 'utf8', timeout: 15000 });
    try { return JSON.parse(out); } catch (e) { return {}; }
  };
  global.__ORCH = _orchRT.attach({
    app, clientSessions, makeSession, restoreRoom, confStart,
    sendToEngine: (S, text, meta) => S.sendToClaude(text, meta),
    killRoom: (S, reason) => { try { S.killCurrentProc(reason); } catch (e) {} },
    taskApi: {
      create: (t) => _taskCall('POST', '', { title: t.title, description: t.description }),
      setStatus: (file, status) => _taskCall('POST', '/' + file + '/status', { status }),
      addProgress: (file, text) => _taskCall('POST', '/' + file + '/progress', { text }),
      addQuestion: (file, question) => _taskCall('POST', '/' + file + '/questions', { question }),
      linkRoom: (file, roomKey, label) => _taskCall('POST', '/' + file + '/rooms', { room_key: roomKey, label }),
    },
    log: (m) => console.log('[Bridge] ' + m),
  });
  setTimeout(() => { try { global.__ORCH.recoverAll(); } catch (e) { console.log('[Bridge] [ORCH_V1] recovery failed:', e.message); } }, 1800);
  console.log('[Bridge] [ORCH_V1] orchestration attached');
} catch (e) {
  console.log('[Bridge] [ORCH_V1] attach failed (orchestration disabled):', e.message);
}
