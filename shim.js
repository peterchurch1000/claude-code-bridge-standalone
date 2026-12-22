// Per-room tab shim for the bridge's Playwright MCP.
//
// One public MCP endpoint multiplexed by URL path /mcp/<roomId>. All rooms share
// ONE upstream Playwright MCP (one Chrome, one CDP, one port). Each room is pinned
// to its own browser tab; a room's tool calls always run against that tab, so rooms
// browse independently while sharing the one logged-in browser context (cookies).
//
// Tab identity is tracked by CDP targetId (stable across navigation and robust to
// the human opening/closing tabs in the visible noVNC view) — NOT by list index,
// which shifts. A raw CDP WebSocket mirrors Chrome's page-target attach order, which
// is the same order the MCP's browser_tabs uses, so we translate targetId -> index
// only at select time.
//
// Env: SHIM_PORT (listen), UPSTREAM (MCP url), CDP_URL (http://host:port).
const http = require('http');
const WebSocket = require('ws');

const UPSTREAM  = process.env.UPSTREAM  || 'http://localhost:8951/mcp';
const CDP_URL   = process.env.CDP_URL   || 'http://127.0.0.1:9241';
const PORT      = parseInt(process.env.SHIM_PORT || '8961');

let upstreamSid = null, toolsCache = null;
const rooms = new Map();               // roomId -> { targetId }
const roomAlias = new Map();
// [CONFERENCE_V2] ---- central browser mutation gate for conference rooms ----
const _CONF_DIR = require('path').join(process.env.HOME || require('os').homedir(), '.claude', 'bridge-conference');
const _CONF_MUT = new Set(['browser_navigate','browser_navigate_back','browser_click','browser_type','browser_press_key','browser_fill_form','browser_select_option','browser_file_upload','browser_upload','browser_drag','browser_drop','browser_hover','browser_handle_dialog','browser_evaluate','browser_run_code_unsafe','browser_close']);
function _confSanKey(k){ return String(k).replace(/[^A-Za-z0-9_-]/g,'_'); }
function _confState(key){ try { return JSON.parse(require('fs').readFileSync(require('path').join(_CONF_DIR, _confSanKey(key)+'.json'),'utf8')); } catch { return null; } }
function _confMode(c){ if(!c||(c.status!=='running'&&c.status!=='paused'))return null; if(c.stage==='implementation')return 'write'; if(c.stage==='verification')return 'verify'; return 'readonly'; }
// Resolve every candidate key (raw + alias both directions + tombstone hop) and
// decide. Fail-closed: mutation allowed ONLY when a running write-stage state exists
// and nothing (paused / non-write / another conf) blocks it.
function confGate(room){
  const base = new Set([room]);
  const canon = roomAlias.get(room); if (canon) base.add(canon);
  for (const [a,c] of roomAlias) { if (c===room) base.add(a); }
  const all = new Set(base);
  for (const k of base) { const st=_confState(k); if (st && st.status==='superseded' && st.supersededBy) all.add(st.supersededBy); }
  let anyConf=false, sawWrite=false, block=false, blockStage=null;
  for (const k of all) { const st=_confState(k); if(!st)continue; if(st.status==='running'||st.status==='paused'){ anyConf=true; const m=_confMode(st); if(st.status==='running'&&m==='write')sawWrite=true; else { block=true; blockStage=st.stage||'discussion'; } } }
  return { conf:anyConf, allow: anyConf ? (sawWrite && !block) : true, stage:blockStage, keys:[...all] };
}
function confRecordDenial(keys, tool){ for(const k of keys){ try{ require('fs').mkdirSync(_CONF_DIR,{recursive:true}); require('fs').appendFileSync(require('path').join(_CONF_DIR,_confSanKey(k)+'.deny.jsonl'), JSON.stringify({ts:Date.now(),tool})+'\n'); }catch{} } }
// -------------------------------------------------------------------------------           // viewer key (promoted session id) -> canonical (draft) roomId
const evictedTabs = new Set();         // targetIds detached by LRU eviction; reaper CDP-closes any whose Playwright close failed
// Persist roomAlias across shim restarts/flaps. The bridge POSTs the draft->session
// alias only once (at promotion), so an in-memory-only map is silently lost on every
// respawn — breaking the live viewer until manually re-aliased. Reload it on boot and
// rewrite the file on every change so a flap self-heals. [SHIM_ALIAS_PERSIST_V1]
const ALIAS_FILE = process.env.SHIM_ALIAS_FILE || require('path').join(process.env.HOME || '/home/bridge-peter', '.claude', 'shim-room-aliases.json');
function saveAliases() {
  try { require('fs').writeFileSync(ALIAS_FILE, JSON.stringify([...roomAlias]), 'utf8'); } catch (e) {}
}
try {
  for (const [a, c] of JSON.parse(require('fs').readFileSync(ALIAS_FILE, 'utf8'))) if (a && c) roomAlias.set(a, c);
} catch (e) {}
let chain = Promise.resolve();
// The room whose tool call currently holds the floor (set on each tools/call).
// A page-spawned tab (no opener) is almost always a side-effect of THIS room's
// action, so we attribute otherwise-ownerless new tabs to it. expectingNewTab
// suppresses that attribution while an EXPLICIT browser_tabs 'new' is in flight
// (that path adds the tab itself — attributing too would double-add).
let activeRoom = null;
let expectingNewTab = false;
// [SHIM_ATTRIB_RECENCY_V1] Max age of activeRoom's last MCP call for it to still
// "own" an openerless new tab. Beyond this the room is idle and the tab is almost
// certainly foreign (e.g. an autonomy CDP drainer's ctx.newPage()), so leave it ORPHAN.
const ATTRIB_WINDOW_MS = Number(process.env.SHIM_ATTRIB_WINDOW_MS) || 15000;
// ── [SHIM_RECONCILE_V1] self-healing tab<->room reconciler ────────────────
// Enforces the three invariants Peter requires:
//  (1) lossless reap  — a tab idle > STALE_TAB_MS is closed for efficiency, but its URL
//      is first saved into the room's memory ref (rt.reaped, persisted) so it can be
//      reopened intact.
//  (2) chip membership — every live tab the MCP can drive in a room lives in that room's
//      owned set (== the live-viewer tab strip). Orphan tabs a room SPAWNED (opener is
//      one of its tabs) are adopted right after the call that created them, and the
//      room's `current` is kept on a live, non-bridge tab so the pane paints something real.
//  (3) one tab -> one room — a targetId never sits in two rooms' sets (dedupe keeps the
//      most-recently-used room). Alias twins (draft<->session) are the SAME logical room,
//      resolved via roomAlias, and are NOT counted as a violation.
// Flag: SHIM_RECONCILE env or ~/.claude/shim-reconciler (default ON; write '0' to disable).
function reconcileEnabled() {
  let v = process.env.SHIM_RECONCILE;
  if (v == null || v === '') { try { v = require('fs').readFileSync(require('path').join(process.env.HOME || '', '.claude', 'shim-reconciler'), 'utf8').trim(); } catch { v = ''; } }
  return v !== '0';
}
let RECONCILE = reconcileEnabled();
{ const _rt = setInterval(() => { RECONCILE = reconcileEnabled(); }, 30000); if (_rt.unref) _rt.unref(); }
const STALE_TAB_MS = parseInt(process.env.SHIM_STALE_TAB_MS || String(4 * 3600 * 1000), 10);
const tabTouch = new Map();                 // targetId -> last time a room selected/drove it
const persistedReapedByRoom = new Map();    // roomId -> [{url,at}] restored from ownership file
// Global mutex: every tab create / select / forwarded call is serialised so the
// upstream MCP's single "active tab" pointer can't be raced between rooms.
const lock = (fn) => { const r = chain.then(fn, fn); chain = r.then(() => {}, () => {}); return r; };
const log = (...a) => console.log('[shim]', ...a);
// [SHIM_CRASHGUARD_V1]
const _CRASHLOG = require('path').join(process.env.HOME || '/home/bridge-peter', '.claude', 'shim-crash.log');
function _crash(kind, e) { try { require('fs').appendFileSync(_CRASHLOG, '[' + new Date().toISOString() + '] ' + kind + ': ' + ((e && e.stack) || e) + '\n'); } catch {} }
process.on('unhandledRejection', (e) => { _crash('unhandledRejection', e); log('unhandledRejection (non-fatal):', String((e && e.message) || e)); });
process.on('uncaughtException', (e) => { _crash('uncaughtException', e); log('FATAL uncaughtException:', String((e && e.stack) || e)); setTimeout(() => process.exit(1), 100); });

/* ---------- CDP target tracking (page-target order == MCP tab index order) ---------- */
let pageTargets = [];                   // ordered targetIds of type 'page'
const targetUrl = new Map();            // targetId -> last known url (for order resync)
// Set true whenever the page-target set changes (tab open/close, relay own-window,
// session reinit). selectCurrent lazily re-syncs pageTargets -> MCP index order ONCE
// per change (amortised), so index translation self-corrects after the churn that
// causes drift WITHOUT paying an upstream round-trip on every forwarded call.
let orderDirty = true;
// [SHIM_MISMATCH_RECONCILE_V1] Dedicated reconciliation trigger. Set ONLY by repairOrder when
// a sentinel-proven index differs from the local hint (a real drift). selectTargetProven
// consumes it with ONE successful resyncOrder(). Routine add/removeTarget churn and reinit do
// NOT set it — no per-call order re-derivation (the reverted regression).
let orderMismatch = false;
let cdpWs = null, cdpReady = null, cdpId = 0;
const cdpPending = new Map();

function cdpSend(method, params) {
  const id = ++cdpId;
  cdpWs.send(JSON.stringify({ id, method, params: params || {} }));
  return new Promise((res, rej) => cdpPending.set(id, { res, rej }));
}
async function connectCDP() {
  const r = await fetch(`${CDP_URL}/json/version`);
  const wsUrl = (await r.json()).webSocketDebuggerUrl;
  await new Promise((resolve, reject) => {
    cdpWs = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    cdpWs.on('open', resolve);
    cdpWs.on('error', reject);
    cdpWs.on('message', (data) => {
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m.id && cdpPending.has(m.id)) { const p = cdpPending.get(m.id); cdpPending.delete(m.id); return m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
      if (m.method === 'Target.targetCreated')     addTarget(m.params.targetInfo);
      else if (m.method === 'Target.targetInfoChanged') addTarget(m.params.targetInfo);
      else if (m.method === 'Target.targetDestroyed')   removeTarget(m.params.targetId);
      else if (m.method === 'Target.targetCrashed')      onTargetCrashed(m.params.targetId);
    });
    cdpWs.on('close', () => { log('CDP socket closed — reconnecting'); cdpReady = null; pageTargets = []; setTimeout(ensureCDP, 1000); });
  });
  // setDiscoverTargets replays targetCreated for all existing targets (seeds order).
  await cdpSend('Target.setDiscoverTargets', { discover: true });
  // [SHIM_SELECT_VERIFY_V9] Kick the batch URL-fallback settle once discovery has replayed, so
  // the one-to-one rebind is computed over the complete authoritative target set (race-free).
  if (persistedOwnerByUrl.size) scheduleBootUrlSettle();
  log('CDP connected;', pageTargets.length, 'page target(s)');
}
function addTarget(ti) {
  if (ti.type !== 'page') { removeTarget(ti.targetId); return; }
  const isNew = !pageTargets.includes(ti.targetId);
  if (isNew) { pageTargets.push(ti.targetId); orderDirty = true; }
  if (ti.url != null) targetUrl.set(ti.targetId, ti.url);
  // Page-initiated popup (window.open / target=_blank / OAuth-SSO login window):
  // attribute it to the room that owns its opener so it appears in that room's tab
  // strip AND the live view follows it. Only on first sight, only when it has an
  // opener we recognise as a room tab, and only if not already owned. An explicit
  // browser_tabs 'new' tab has no openerId, so this never double-adds with handleTabs.
  if (isNew) attributeNewTab(ti);
}
// Resolve ownership of a freshly-seen page target, best signal first:
//  (a) opener match  -> the room owning ti.openerId adopts it (true popup/window.open);
//  (b) active room    -> the room currently holding the mutex spawned it (covers
//      rel=noopener links, Gmail compose-in-window, OAuth redirects — NO openerId);
//  (c) neither        -> genuine ORPHAN (logged, left for the monitor/reaper).
// Skipped while an explicit browser_tabs 'new' is in flight (that path owns the tab).
/* ---------- [SHIM_OWNERSHIP_PERSIST_V1] room->tab-URL ownership persistence ----------
   The in-memory `rooms` map (tab ownership) is lost on every shim respawn, so after a
   restart every pre-existing tab is seen as new and falls to ORPHAN — then the first
   active room claims it, STEALING a concurrent room's tab and blanking its live view.
   Persist each room's tab URLs; on boot re-bind orphan tabs to their original room by
   URL (during a short adoption window) so no tab is lost or hijacked. */
const OWNERSHIP_FILE = process.env.SHIM_OWNERSHIP_FILE || require('path').join(process.env.HOME || '/home/bridge-peter', '.claude', 'shim-room-ownership.json');
const REBIND_WINDOW_MS = parseInt(process.env.SHIM_REBIND_WINDOW_MS || '60000', 10);
const _ownBootTs = Date.now();
const persistedOwnerByUrl = new Map();   // url -> roomId (only URLs with a single prior owner)
const persistedCurByRoom  = new Map();   // roomId -> its current tab's url
// [SHIM_OWNERSHIP_PERSIST_V2] Persist the targetId of each owned tab too. When only the
// shim restarts (Chrome survives), targetIds are STABLE, so we can rebind every tab to
// its exact prior room by targetId — authoritative even for same-URL twins, which the
// URL-only rebind had to drop (they orphaned on every restart — Codex finding #7).
const persistedOwnerByTargetId = new Map();  // targetId -> roomId
const persistedCurIdByRoom     = new Map();  // roomId -> its current tab's targetId
// [SHIM_TESTHOOK_V1] Adversarial-ordering barriers for the conference verification suite.
// Armed one-shot via POST /test/arm; fires ONLY for rooms whose id starts with 'conf-it-'
// (the integration-test namespace), so it is completely inert for every real room even if
// left armed. Lets the harness force the exact races Codex asked to see: (a) topology
// divergence BETWEEN sentinel correlation and MCP selection, (b) closing the proven target
// DURING the transaction (after proof, before the action).
const _armed = new Map();   // `${room}:${phase}` -> { action }
const _isTestRoom = (r) => typeof r === 'string' && r.startsWith('conf-it-');
// Test hooks are DISABLED in production. They only exist when an explicit, out-of-band opt-in
// is present: env SHIM_TEST_HOOKS=1 or the flag file ~/.claude/shim-test-hooks. A room-name
// prefix is NOT an authorization boundary, so it is never sufficient on its own. The endpoint
// only listens on loopback (the shim binds 127.0.0.1). Absent the opt-in, the /test route 404s
// and every barrier is inert even for conf-it-* rooms.
const _HOOKS_FLAG = require('path').join(process.env.HOME || '/home/bridge-peter', '.claude', 'shim-test-hooks');
function _testHooksOn() { return process.env.SHIM_TEST_HOOKS === '1' || (() => { try { return require('fs').existsSync(_HOOKS_FLAG); } catch { return false; } })(); }
async function _testHook(phase, room, ctx) {
  if (!_testHooksOn() || !_isTestRoom(room)) return null;
  const key = room + ':' + phase;
  const a = _armed.get(key); if (!a) return null;
  _armed.delete(key);   // one-shot
  try {
    if (a.action === 'closeTarget' && ctx && ctx.tid) {
      await cdpCloseTarget(ctx.tid);
      log('[TESTHOOK]', phase, 'closed proven target', String(ctx.tid).slice(0, 12), 'for', room);
    }
    return a;
  } catch (e) { log('[TESTHOOK] error', e && e.message); return a; }
}
try {
  const raw = JSON.parse(require('fs').readFileSync(OWNERSHIP_FILE, 'utf8'));
  const owners = new Map();               // url -> Set(roomId)
  for (const [rid, o] of raw) {
    if (o && o.cur) persistedCurByRoom.set(rid, o.cur);
    if (o && o.curId) persistedCurIdByRoom.set(rid, o.curId);
    if (o && Array.isArray(o.reaped) && o.reaped.length) persistedReapedByRoom.set(rid, o.reaped);
    for (const t of (o && o.tabIds) || []) { if (t) persistedOwnerByTargetId.set(t, rid); }
    for (const u of (o && o.urls) || []) { if (!u || u === 'about:blank') continue; if (!owners.has(u)) owners.set(u, new Set()); owners.get(u).add(rid); }
  }
  for (const [u, set] of owners) if (set.size === 1) persistedOwnerByUrl.set(u, [...set][0]);
  if (persistedOwnerByTargetId.size || persistedOwnerByUrl.size) log('loaded', persistedOwnerByTargetId.size, 'targetId +', persistedOwnerByUrl.size, 'URL tab-ownership record(s) for post-restart re-bind');
} catch (e) {}
function saveOwnership() {
  try {
    const out = [];
    for (const [rid, rt] of rooms) {
      if (!rt.tabs || !rt.tabs.length) continue;
      const urls = rt.tabs.map(t => targetUrl.get(t)).filter(u => u && u !== 'about:blank');
      const reaped = (rt.reaped && rt.reaped.length) ? rt.reaped : null;
      if (!urls.length && !reaped) continue;
      out.push([rid, { urls, tabIds: rt.tabs.slice(), cur: (rt.current && targetUrl.get(rt.current)) || null, curId: rt.current || null, reaped: reaped || [] }]);
    }
    require('fs').writeFileSync(OWNERSHIP_FILE, JSON.stringify(out), 'utf8');
  } catch (e) {}
}
const _ownTimer = setInterval(saveOwnership, 5000); if (_ownTimer.unref) _ownTimer.unref();
function ownedByAny(tid) { for (const [, rt] of rooms) if (rt.tabs && rt.tabs.includes(tid)) return true; return false; }
// [SHIM_SELECT_VERIFY_V9] Batch URL-fallback rebind, run once after boot discovery settles.
// Recomputes one-to-one URL ownership over a FRESH authoritative /json snapshot, so a persisted
// single-owner URL is rebound only when EXACTLY ONE live unclaimed target holds it — and a URL
// shared by >1 live target is refused for all of them. Race-free vs. sequential targetCreated
// replay (a twin that arrives mid-burst is still counted). Debounced; re-armed by each candidate.
let _bootSettleTimer = null;
function scheduleBootUrlSettle() {
  if (_bootSettleTimer) clearTimeout(_bootSettleTimer);
  _bootSettleTimer = setTimeout(() => { _bootSettleTimer = null; runBootUrlSettle().catch(() => {}); }, 400);
  if (_bootSettleTimer.unref) _bootSettleTimer.unref();
}
async function runBootUrlSettle() {
  if ((Date.now() - _ownBootTs) >= REBIND_WINDOW_MS || !persistedOwnerByUrl.size) return;
  let live;
  try { live = (await (await fetch(`${CDP_URL}/json`)).json()).filter(t => t.type === 'page'); } catch { return; }
  // Authoritative current unclaimed-target set, grouped by URL.
  const byUrl = new Map();   // url -> [targetId,...] (live AND not already owned)
  for (const t of live) {
    if (!t.url || t.url === 'about:blank') continue;
    if (ownedByAny(t.id)) continue;
    if (!byUrl.has(t.url)) byUrl.set(t.url, []);
    byUrl.get(t.url).push(t.id);
  }
  for (const [url, rid] of [...persistedOwnerByUrl]) {
    const cands = byUrl.get(url) || [];
    if (cands.length !== 1) {
      if (cands.length > 1) log('boot settle: URL', (url || '').slice(0, 60), 'has', cands.length, 'live unclaimed targets — AMBIGUOUS, not rebinding any (fail-closed)');
      continue;   // 0 = nothing to bind; >1 = ambiguous, leave all orphan
    }
    const tid = cands[0];
    let rt = rooms.get(rid);
    if (!rt) { rt = { tabs: [], current: null, lastUrl: null, lastUsed: 0 }; rooms.set(rid, rt); }
    if (!rt.tabs.includes(tid)) rt.tabs.push(tid);
    if (persistedCurByRoom.get(rid) === url || !rt.current) rt.current = tid;
    rt.lastUrl = url;
    persistedOwnerByUrl.delete(url);
    log('boot settle: re-bound orphan tab', String(tid).slice(0, 12), 'url', (url || '').slice(0, 60), '-> room', rid, '(one-to-one, fresh snapshot)');
  }
}
// [SHIM_STICKY_DOMAINS_V1] Authenticated / session-bearing tabs (webmail, OAuth, WhatsApp)
// must never be silently LRU-evicted or re-attributed to another room — losing one drops a
// live login and forces a re-auth. Configurable via SHIM_STICKY_DOMAINS (comma list).
const STICKY_DOMAINS = (process.env.SHIM_STICKY_DOMAINS ||
  'mail.google.com,accounts.google.com,outlook.cloud.microsoft,outlook.office.com,outlook.office365.com,login.microsoftonline.com,web.whatsapp.com,pipedrive.com')
  .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
function stickyDomainOf(u) { if (!u) return null; u = String(u).toLowerCase(); return STICKY_DOMAINS.find(d => u.includes(d)) || null; }
function isStickyUrl(u) { return !!stickyDomainOf(u); }
function hostOf(u) { try { return new URL(u).hostname.toLowerCase(); } catch { return null; } }
function sameStickyDomain(a, b) { const x = stickyDomainOf(a); return !!x && x === stickyDomainOf(b); }
function tabIsSticky(rt, tid) { return isStickyUrl(targetUrl.get(tid) || (rt && rt.current === tid ? rt.lastUrl : null)); }
function roomIsSticky(rt) {
  if (!rt || !rt.tabs) return false;
  if (isStickyUrl(rt.lastUrl)) return true;
  for (const t of rt.tabs) if (isStickyUrl(targetUrl.get(t))) return true;
  return false;
}
// [SHIM_WA_SINGLETON_V1] WhatsApp Web allows only ONE live session per browser profile.
// With the per-room tab model, every room that opened web.whatsapp.com got its OWN sticky
// WhatsApp tab (never evicted) -- so ~N tabs fought over the one session, each showing
// "WhatsApp is open in another window / Use here" and the Store never loaded. No room could
// read chats or download voice notes. Fix: collapse ALL WhatsApp activity onto ONE shared
// tab owned by a hidden pseudo-room. Any room that navigates to web.whatsapp.com -- and its
// follow-up snapshot/click/read calls -- is transparently driven against that single tab.
// The global lock already serialises every tools/call, so the shared reads never race.
// A boot + interval enforcer closes any stray extra WhatsApp tabs (keeps exactly one).
// Disable with SHIM_WA_SINGLETON=0.
const WA_SINGLETON_ROOM = '__wa_singleton__';
const WA_SINGLETON_ON = process.env.SHIM_WA_SINGLETON !== '0';
function isWaUrl(u) { return !!u && String(u).toLowerCase().includes('web.whatsapp.com'); }
// Rooms currently "in WhatsApp mode": their last WA navigate routed to the singleton, so
// their subsequent same-tab calls (snapshot/click/evaluate/wait_for/...) route there too,
// until they navigate away (or do an explicit tab op), which unbinds them. browser_tabs and
// browser_close stay room-scoped so a room can never close or re-list the shared WA tab.
const waBoundRooms = new Set();
function attributeNewTab(ti) {
  if (ownedByAny(ti.targetId)) return;
  // (a) opener match
  if (ti.openerId) {
    for (const [room, rt] of rooms) {
      if (rt.tabs && rt.tabs.includes(ti.openerId)) {
        rt.tabs.push(ti.targetId); rt.current = ti.targetId;
        log('room', room, 'adopted popup', ti.targetId, 'from opener', ti.openerId, '(now', rt.tabs.length, 'tabs)');
        return;
      }
    }
  }
  // [SHIM_OWNERSHIP_PERSIST_V2] Exact targetId rebind first. When only the shim restarted,
  // Chrome (and thus every targetId) survived, so this re-attaches each tab to its exact
  // prior room — authoritative even for same-URL twins that the URL rebind below must drop.
  if (!expectingNewTab && (Date.now() - _ownBootTs) < REBIND_WINDOW_MS && persistedOwnerByTargetId.has(ti.targetId)) {
    const rid = persistedOwnerByTargetId.get(ti.targetId);
    let rt = rooms.get(rid);
    if (!rt) { rt = { tabs: [], current: null, lastUrl: null, lastUsed: 0 }; rooms.set(rid, rt); }
    if (!rt.tabs.includes(ti.targetId)) rt.tabs.push(ti.targetId);
    if (persistedCurIdByRoom.get(rid) === ti.targetId || !rt.current) rt.current = ti.targetId;
    if (ti.url != null) { rt.lastUrl = ti.url; }
    persistedOwnerByTargetId.delete(ti.targetId);
    if (persistedOwnerByUrl.get(ti.url) === rid) persistedOwnerByUrl.delete(ti.url);   // don't double-rebind
    log('re-bound tab', String(ti.targetId).slice(0, 12), 'by targetId -> room', rid, '(post-restart, exact)');
    return;
  }
  // [SHIM_SELECT_VERIFY_V9] Re-bind by URL to the room that owned this tab before a restart.
  // Do NOT rebind inline: sequential targetCreated replay means a same-URL twin may not have
  // arrived yet, so any point-in-time uniqueness check (partial pageTargets OR a boot snapshot)
  // can be fooled into binding the first of two. Instead DEFER to a single batch pass that runs
  // after discovery settles and recomputes one-to-one URL fallback over a fresh authoritative
  // /json snapshot — so an ambiguous URL is refused for ALL its twins, race-free.
  if (!expectingNewTab && (Date.now() - _ownBootTs) < REBIND_WINDOW_MS && ti.url && persistedOwnerByUrl.has(ti.url) && !ownedByAny(ti.targetId)) {
    scheduleBootUrlSettle();
    return;   // leave unowned for now; the settle pass binds it iff its URL is unambiguous
  }
  // (b) active-room attribution (skip while an explicit 'new' is being added by its handler)
  if (!expectingNewTab && activeRoom) {
    const rt = rooms.get(activeRoom);
    // [SHIM_STICKY_DOMAINS_V1] A tab that arrives already on a session/auth domain must not
    // be glued onto whatever room held the floor. Hand it to the room already on that same
    // domain; if none (and the floor-holder isn't on it either) leave it ORPHAN, never mis-own.
    if (isStickyUrl(ti.url)) {
      for (const [room2, r2] of rooms) {
        if (r2 !== rt && sameStickyDomain(r2.lastUrl, ti.url)) {
          r2.tabs.push(ti.targetId); r2.current = ti.targetId; r2.lastUrl = ti.url;
          log('room', room2, 'claimed sticky tab', ti.targetId, 'url', ti.url, '(domain match)');
          return;
        }
      }
      if (!(rt && sameStickyDomain(rt.lastUrl, ti.url))) {
        log('ORPHAN sticky tab', ti.targetId, 'url', ti.url, '- floor-holder', activeRoom, 'not on this domain; not gluing');
        return;
      }
    }
    // [SHIM_ATTRIB_RECENCY_V1] Only adopt an openerless tab if this room is genuinely
    // MID-ACTION. The deterministic CDP drainers (autonomy-*-drain.js) open tabs via
    // ctx.newPage() straight over CDP, bypassing the shim mount, so they never refresh
    // any room's lastUsed. Without this gate their tabs get glued onto whichever room
    // last held the floor, hijacking its `current` and cross-contaminating its live pane.
    if (rt && rt.current && rt.lastUsed && (Date.now() - rt.lastUsed) < ATTRIB_WINDOW_MS) {
      // [SHIM_ATTRIB_DOMAIN_GUARD_V1] Only adopt an openerless tab that shares the active
      // room's CURRENT hostname. A cross-host openerless tab is almost always an unrelated
      // context (a background CDP drainer, another room's page) rather than something this
      // room spawned; gluing it hijacks the room's `current` and cross-contaminates its
      // live pane, then SHIM_OWNERSHIP_PERSIST re-binds the bad owner on every restart,
      // making it permanent (root cause of the adlux.pipedrive tab stuck on a Castle room).
      // A genuine same-context spawn is same-host; a real cross-host popup carries an
      // openerId (path a) or is sticky (handled above). Revert: SHIM_ATTRIB_DOMAIN_GUARD=0.
      const _curUrl = targetUrl.get(rt.current) || rt.lastUrl;
      const _ch = hostOf(_curUrl), _nh = hostOf(ti.url);
      if (process.env.SHIM_ATTRIB_DOMAIN_GUARD !== '0' && _ch && _nh && _ch !== _nh) {
        log('ORPHAN new tab', ti.targetId, 'url', ti.url || '(none)', '- cross-host vs active room', activeRoom, '(' + _ch + ' != ' + _nh + '); not gluing');
        return;
      }
      rt.tabs.push(ti.targetId); rt.current = ti.targetId;
      log('room', activeRoom, 'attributed new tab', ti.targetId, '(no opener) url', ti.url || '(none)', '- now', rt.tabs.length, 'tabs');
      return;
    }
  }
  // (c) orphan
  log('ORPHAN new tab', ti.targetId, 'opener', ti.openerId || '(none)', 'url', ti.url || '(none)', '- no room owns it');
}
function removeTarget(id) {
  const i = pageTargets.indexOf(id); if (i >= 0) { pageTargets.splice(i, 1); orderDirty = true; }
  targetUrl.delete(id);
  _dropWs(id);   // [SHIM_SELECT_VERIFY_V5] close any cached page socket for the gone target
  for (const [room, rt] of rooms) {
    if (rt.tabs && rt.tabs.includes(id)) {
      rt.tabs = rt.tabs.filter(t => t !== id);
      if (rt.current === id) rt.current = rt.tabs[rt.tabs.length - 1] || null;
      // Keep the room entry (do NOT delete) so its lastUrl survives: a session
      // 404 -> reinit can make Playwright close the room's page out from under
      // us; on next use ensureRoomTab re-creates the tab and restores lastUrl.
      // Only admin/close removes a room for good.
      if (rt.tabs.length === 0) log('room', room, 'lost its tab externally — will re-create' + (rt.lastUrl ? ' + restore ' + rt.lastUrl : ''));
      else log('room', room, 'a tab closed externally');
    }
  }
}
function ensureCDP() { if (!cdpReady) cdpReady = connectCDP().catch(e => { cdpReady = null; log('CDP connect failed:', e.message); }); return cdpReady; }

// CDP-close a page target directly over the DevTools HTTP endpoint. This works even
// while Playwright's browser_tabs is wedged on a poisoned tab, so it's the lever for
// evicting a bad tab WITHOUT restarting the whole browser stack.
async function cdpCloseTarget(id) {
  try { await fetch(`${CDP_URL}/json/close/${id}`); return true; } catch { return false; }
}
// [SHIM_POISON_REAP_V2] Verified CDP close for PROOF-CRITICAL sites only (crash handler,
// watchdog reap, new stuck-tab reaper): success ONLY on a 2xx /json/close AND confirmed
// disappearance of that exact id from /json (or Target.targetDestroyed having pruned it),
// all under ONE absolute deadline. Fire-and-forget logical-eviction sites (LRU evict, admin/
// room close, stale/bridge reap) keep the fast cdpCloseTarget above ON PURPOSE — they do
// intentional logical removal and rely on the evictedTabs reaper as backstop, so they must
// not block on verification. [Codex#6]
async function cdpCloseVerified(id, until) {
  if (Date.now() >= until) return false;
  try {
    const r = await fetchDL(CDP_URL + '/json/close/' + id, until);
    if (!r.ok) { log('cdpCloseVerified: /json/close non-2xx', r.status, String(id).slice(0, 12)); return false; }
  } catch (e) { log('cdpCloseVerified: close request failed', String(e && e.message || e)); return false; }
  // [Codex#r4] Authoritative proof ONLY: the exact id must be absent from a fresh deadline-
  // bounded /json. Do NOT treat local pageTargets absence as proof — that can be false after a
  // CDP ws reconnect (clears pageTargets), a missed targetCreated, or a /json-discovered leak
  // that was never added to pageTargets. Chrome /json is the only authoritative liveness source.
  while (Date.now() < until) {
    let gone = false;
    try { const list = await fetchJsonDL(CDP_URL + '/json', until); gone = !list.some(t => t.id === id); } catch { gone = false; }
    if (gone) return true;
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    await new Promise(res => setTimeout(res, Math.min(100, remaining)));
  }
  log('cdpCloseVerified: target still present within deadline', String(id).slice(0, 12));
  return false;
}
// [SHIM_CRASH_AUTOCLOSE_V1] A crashed renderer is NOT destroyed — Chrome keeps the
// page target alive as a zombie, so Playwright's browser_tabs re-attaches to it and
// blocks for its full 30s timeout on EVERY call (the poisoned-tab wedge). CDP
// /json/close still reaps it, so close it the instant we see the crash — before it can
// wedge browser_tabs — then drop our tracking. Never close the last remaining page
// (that would kill the window); the watchdog's renderer sweep is the backstop for that
// rare case. See [[wedge-poisoned-duplicate-tab]].
function onTargetCrashed(id) {
  if (pageTargets.length > 1) {
    log('target crashed', id, '- CDP-closing zombie tab before it wedges browser_tabs');
    // [Codex#1] Do NOT removeTarget() optimistically — a local removal would forge
    // cdpCloseVerified's disappearance proof (a 2xx close on a still-alive target would read
    // as verified). Let real Target.targetDestroyed / confirmed /json absence drive removal.
    (async () => { if (await cdpCloseVerified(id, Date.now() + 4000)) removeTarget(id); })().catch(() => {});
  } else {
    log('target crashed', id, '- last page, leaving for watchdog sweep');
    // [Codex#1] Do NOT removeTarget() the sole crashed page: leaving it locally absent would
    // later forge cdpCloseVerified's disappearance proof. Keep it tracked; the watchdog restart
    // is the documented recovery for the sole-page case. Real destroy / /json absence prunes it.
  }
}

// Add-only reconcile of pageTargets against Chrome's authoritative /json list.
// The CDP websocket can drop a Target.targetCreated during churn, leaving a real
// page untracked; this HTTP snapshot re-seeds it. Never removes (pruning stays
// with removeTarget), so it can't disturb another room mid-op.
async function refreshTargetsHTTP() {
  try {
    const r = await fetch(`${CDP_URL}/json`);
    for (const t of await r.json()) {
      if (t.type !== 'page') continue;
      const isNew = !pageTargets.includes(t.id);
      if (isNew) { pageTargets.push(t.id); orderDirty = true; log('HTTP re-fetch recovered untracked target', t.id); }
      if (t.url != null) targetUrl.set(t.id, t.url);
      if (isNew) attributeNewTab({ targetId: t.id, openerId: t.openerId || null, url: t.url });
    }
  } catch (e) { log('refreshTargetsHTTP failed:', String(e && e.message || e)); }
}

/* ---------- upstream MCP (Streamable HTTP / SSE) ---------- */
function parseSSE(t) { let o = null; for (const l of t.split('\n')) { const m = l.match(/^data: (.*)$/); if (m) { try { o = JSON.parse(m[1]); } catch {} } } return o; }
async function up(body, { signal } = {}) {
  const h = { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' };
  if (upstreamSid) h['Mcp-Session-Id'] = upstreamSid;
  const r = await fetch(UPSTREAM, { method: 'POST', headers: h, body: JSON.stringify(body), signal });
  if (r.status !== 200 && process.env.SHIM_DEBUG) log('up() status', r.status, 'for', body.method || (body.params && body.params.name));
  if (r.status === 404 && upstreamSid) { closeUpStream(); upstreamSid = null; throw new Error('upstream session expired'); }
  const sid = r.headers.get('mcp-session-id'); if (sid) upstreamSid = sid;
  return parseSSE(await r.text());
}
function closeUpStream() {}
async function ensureUpstream() {
  if (upstreamSid) return;
  await up({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'shim', version: '1' } } });
  await up({ jsonrpc: '2.0', method: 'notifications/initialized' });
  log('upstream MCP session initialised');
}
const tool = (name, args, opts) => up({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method: 'tools/call', params: { name, arguments: args || {} } }, opts);
// [SHIM_TABS_BOUNDED_V1] Bounded upstream browser_tabs helpers + deadline-enforced reaper.
const TABS_TIMEOUT_MS = parseInt(process.env.SHIM_TABS_TIMEOUT_MS || '6000');
const REAP_DEADLINE_MS = parseInt(process.env.SHIM_REAP_DEADLINE_MS || '4000');
// One absolute deadline (a timestamp) threaded through every fetch. Zero/negative budget
// fails immediately (never grants a fresh budget). [Codex#2]
async function fetchDL(url, until) {
  const remaining = until - Date.now();
  if (remaining <= 0) throw new Error('deadline exceeded');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), remaining);
  try { return await fetch(url, { signal: ctrl.signal }); } finally { clearTimeout(t); }
}
// Deadline-aware JSON fetch: keeps the abort timer active THROUGH body consumption so a hung
// response body cannot exceed the deadline. [Codex boundedness note]
async function fetchJsonDL(url, until) {
  const remaining = until - Date.now();
  if (remaining <= 0) throw new Error('deadline exceeded');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), remaining);
  try { const r = await fetch(url, { signal: ctrl.signal }); return await r.json(); } finally { clearTimeout(t); }
}
// Three-state renderer probe [Codex#2/#5]: correlate the Runtime.evaluate(id:1) reply.
//  healthy = a matching SUCCESS response; stuck = matching protocol ERROR, OR ws opened then
//  silent-till-timeout, OR error/close AFTER open before a valid reply (failed renderer);
//  unknown = failure BEFORE the ws opened (no evidence). Only 'stuck' is closed.
function probeRendererState(wsUrl, timeoutMs) {
  return new Promise((resolve) => {
    let done = false, ws, opened = false;
    const finish = (s) => { if (done) return; done = true; clearTimeout(t); try { ws && ws.close(); } catch {} resolve(s); };
    const t = setTimeout(() => finish(opened ? 'stuck' : 'unknown'), Math.max(1, timeoutMs));
    try {
      ws = new WebSocket(wsUrl, { perMessageDeflate: false });
      ws.on('open', () => { opened = true; try { ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '0', returnByValue: true } })); } catch { finish('stuck'); } });
      ws.on('message', (d) => { let m; try { m = JSON.parse(d); } catch { return; } if (m.id !== 1) return; finish(m.error ? 'stuck' : 'healthy'); });
      ws.on('error', () => finish(opened ? 'stuck' : 'unknown'));
      ws.on('close', () => finish(opened ? 'stuck' : 'unknown'));
    } catch { finish('unknown'); }
  });
}
async function reapStuckTargets(deadlineMs) {
  // Concurrent, deadline-bounded reap of positively-stuck renderers. Works while Playwright
  // browser_tabs is wedged. Probes EVERY page (incl. last — poison may be last) concurrently
  // under ONE absolute deadline; verified-closes only stuck ones; preserves >=1 page (keep a
  // deterministic survivor if closing all stuck would empty the window). Returns targetIds
  // proven gone. Never restarts the stack. [SHIM_POISON_REAP_V2]
  const until = Date.now() + Math.max(0, deadlineMs || 0);
  let pages;
  try { pages = (await fetchJsonDL(CDP_URL + '/json', until)).filter(t => t.type === 'page'); } catch { return []; }
  if (pages.length <= 1) return [];                       // sole page: never close (outside guarantee)
  const results = await Promise.all(pages.map(async p => {
    if (!p.webSocketDebuggerUrl) return { p, state: 'unknown' };
    const remaining = until - Date.now();
    if (remaining <= 0) return { p, state: 'unknown' };
    // Reserve ~half the remaining budget for the verified-close phase so a positively-stuck
    // tab is still closable within the SAME absolute deadline (a silent probe must not eat it all).
    return { p, state: await probeRendererState(p.webSocketDebuggerUrl, Math.min(POISON_PROBE_MS, Math.max(1, Math.floor(remaining / 2)))) };
  }));
  let toClose = results.filter(r => r.state === 'stuck').map(r => r.p);
  if (!toClose.length) return [];
  if (pages.length - toClose.length < 1) {               // never close the last page
    const survivor = toClose.map(p => p.id).sort()[0];
    toClose = toClose.filter(p => p.id !== survivor);
  }
  const closed = await Promise.all(toClose.map(async p => {
    const ok = await cdpCloseVerified(p.id, until);
    if (ok) { removeTarget(p.id); log('reapStuckTargets closed stuck-renderer tab', p.id, (p.url || '').slice(0, 60)); }
    return ok ? p.id : null;
  }));
  return closed.filter(Boolean);
}
async function tabsListBounded(allowRecovery) {
  // Bounded browser_tabs LIST. On AbortError (wedge signature) reap poisoned targets and retry
  // the idempotent list ONCE, only if >=1 target was verified-closed; else fail closed. The
  // abort does not cancel Playwright server-side — the CDP close releases it.
  if (allowRecovery === undefined) allowRecovery = true;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TABS_TIMEOUT_MS);
  try { return await tool('browser_tabs', { action: 'list' }, { signal: ctrl.signal }); }
  catch (e) {
    if (!(e && e.name === 'AbortError') || !allowRecovery) throw e;
    log('tabsListBounded: list hung — reaping stuck renderer(s)');
    const closed = await reapStuckTargets(REAP_DEADLINE_MS);
    if (!closed.length) throw new Error('browser_tabs list wedged; no stuck target verified-closed (fail-closed; watchdog backstop)');
    const ctrl2 = new AbortController();
    const t2 = setTimeout(() => ctrl2.abort(), TABS_TIMEOUT_MS);
    try { return await tool('browser_tabs', { action: 'list' }, { signal: ctrl2.signal }); }
    finally { clearTimeout(t2); }
  } finally { clearTimeout(t); }
}
async function tabsSelectBounded(index) {
  // Bounded browser_tabs SELECT. On AbortError reap; if a target was verified-closed the caller
  // must RELOCATE by sentinel (indices shifted) — signalled by a tagged error. NEVER retries
  // the stale numeric index.
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TABS_TIMEOUT_MS);
  try { return await tool('browser_tabs', { action: 'select', index: index }, { signal: ctrl.signal }); }
  catch (e) {
    if (!(e && e.name === 'AbortError')) throw e;
    log('tabsSelectBounded: select hung — reaping stuck renderer(s)');
    const closed = await reapStuckTargets(REAP_DEADLINE_MS);
    const err = new Error(closed.length ? 'SELECT_RELOCATE' : 'browser_tabs select wedged; no stuck target verified-closed (fail-closed)');
    err.relocate = closed.length > 0;
    throw err;
  } finally { clearTimeout(t); }
}

// A poisoned upstream session (404) or a Playwright "page closed" error is
// recoverable: drop the session, re-initialise, and re-run the operation once.
// Handles the human closing (in the visible noVNC view) the very tab the MCP is
// bound to. Catches both thrown errors and JSON-RPC error results.
const isTransient = (s) => /session expired|has been closed|Target page|Session closed|browser has disconnected|not found|Invalid session/i.test(s || '');
// After a reinit the fresh session's browser_tabs index order is authoritative but
// may not equal our creation-ordered pageTargets (external tab-close + session
// churn can diverge them). Rebuild pageTargets to match the MCP list by URL, so
// index translation in selectCurrent stays correct. Order-independent, self-healing.
async function resyncOrder() {
  try {
    const r = await tabsListBounded();   // [SHIM_TABS_BOUNDED_V1] self-heals a wedge during resync
    const text = ((r && r.result && r.result.content) || []).map(x => x.text).join('\n');
    const urls = [];
    for (const l of text.split('\n')) { const m = l.match(/^\s*-\s*\d+:.*\(([^)]*)\)\s*$/); if (m) urls.push(m[1]); }
    if (!urls.length) { log('resyncOrder: empty MCP list — keeping current order'); return false; }
    // Recover any page target the CDP websocket missed, so the match below can
    // account for every url the MCP lists (LOCAL /json, not an upstream call).
    await refreshTargetsHTTP();
    // Rebuild pageTargets to Playwright's browser_tabs order by matching url in
    // list order. Same-url tabs (e.g. multiple about:blank) resolve to the first
    // remaining pool entry — creation order, which Playwright's context.pages()
    // also preserves, so duplicates stay aligned.
    const pool = pageTargets.slice(), ordered = [];
    for (const u of urls) {
      const idx = pool.findIndex(t => (targetUrl.get(t) || '') === u);
      // A listed url we can't map would shift every later index vs Playwright's,
      // making it WORSE than not reordering. Bail (keep order, stay dirty, retry
      // later) — strictly non-regressive relative to the old count-mismatch skip.
      if (idx < 0) { log('resyncOrder: unmatched listed url — keeping current order'); return false; }
      ordered.push(pool.splice(idx, 1)[0]);
    }
    // Leftover targets are ones Playwright did NOT list (e.g. relay own-windows it
    // never adopted); they hold no MCP index, so append them (preserving relative
    // order) past the last addressable index. This handles the count mismatch the
    // old code bailed on, without disturbing the matched indices.
    for (const t of pool) ordered.push(t);
    pageTargets = ordered;
    orderDirty = false;
    log('resynced tab order to MCP list', `(${urls.length} listed, ${pageTargets.length} tracked)`);
    return true;
  } catch (e) { log('resyncOrder failed:', String(e && e.message || e)); return false; }
}
// ── REINIT STORM self-heal ───────────────────────────────────────────────
// A Chrome OOM-restart flaps the upstream MCP; up() then 404s -> 'session expired'
// -> reinit(), which can become a fast doom loop that keeps wiping per-room tab
// tracking (relay shows a blank pane). The watchdog only catches HANGS, not this
// fast-error storm, so it used to spin for hours until a manual shim restart.
// Detect the storm and exit(0); the supervisor respawns a clean shim in ~5s that
// gets a fresh MCP session and reloads persisted aliases — ending the loop itself.
const REINIT_STORM_MAX    = parseInt(process.env.SHIM_REINIT_STORM_MAX || '8', 10);
const REINIT_STORM_WINDOW = parseInt(process.env.SHIM_REINIT_STORM_WINDOW_MS || '120000', 10);
const _shimBootTs = Date.now();
let _reinitTs = [];
function _noteReinit() {
  const now = Date.now();
  if (now - _shimBootTs < 30000) return;                 // ignore startup churn
  _reinitTs = _reinitTs.filter(t => now - t <= REINIT_STORM_WINDOW);
  _reinitTs.push(now);
  if (_reinitTs.length >= REINIT_STORM_MAX) {
    log(`REINIT STORM: ${_reinitTs.length} upstream re-inits within ${Math.round(REINIT_STORM_WINDOW/1000)}s — session-expired doom loop; exiting for a clean supervisor respawn`);
    setTimeout(() => process.exit(0), 200);              // let the log flush
  }
}
async function reinit() { _noteReinit(); closeUpStream(); upstreamSid = null; toolsCache = null; orderDirty = true; await ensureUpstream(); /* [Codex#3] no eager resync: sentinel selection detects real drift, then arms orderMismatch for ONE deferred resyncOrder */ }
async function withRetry(fn) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try { r = await fn(); }
    catch (e) { if (attempt === 0 && isTransient(String(e && e.message || e))) { log('recovering upstream (thrown):', String(e.message || e)); await reinit(); continue; } throw e; }
    if (r && r.error && attempt === 0 && isTransient(JSON.stringify(r.error))) { log('recovering upstream (result-error)'); await reinit(); continue; }
    return r;
  }
}
// Idempotent liveness check: ensure the upstream session is alive, exercising it
// with a harmless browser_tabs list. A stale session makes up() throw 'session
// expired' (404), which withRetry catches -> reinit. Safe to run any number of
// times (no side effects), so it absorbs the common "session went stale between
// turns" 404 BEFORE any non-idempotent tab mutation runs.
async function ensureSession() {
  await ensureUpstream();
  const r = await tabsListBounded();
  if (r && r.error && isTransient(JSON.stringify(r.error))) throw new Error('session probe: ' + JSON.stringify(r.error));
  return r;
}

/* ---------- room <-> tabs ----------
   A room owns a list of tabs (targetIds); `current` is its active tab. Every
   browser_tabs op is intercepted and re-scoped to the room-local tab set, so a
   room can neither see nor select another room's tabs (no cross-room leak). */
function pruneRoom(rt) {
  rt.tabs = rt.tabs.filter(t => pageTargets.includes(t));
  if (!rt.tabs.includes(rt.current)) rt.current = rt.tabs[rt.tabs.length - 1] || null;
}
async function newTab() {
  const before = new Set(pageTargets);
  expectingNewTab = true;
  try {
  await tool('browser_tabs', { action: 'new' });
  // Wait for the freshly-created page target to register in CDP. NEVER fall back
  // to an existing tab — that would alias another room onto this room's tab
  // (two rooms sharing one targetId => cross-room clobber + spurious "freed").
  for (let i = 0; i < 200; i++) {                // up to ~10s
    const added = pageTargets.filter(t => !before.has(t));
    if (added.length) {
      // [SHIM_SELECT_VERIFY_V6] Strictly fail-closed: bind ONLY when the before/after
      // target-ID difference for THIS creation transaction is exactly one target. No
      // "unique blank" fallback — that could bind a concurrently-created foreign tab or
      // a pre-existing blank surfaced late by CDP discovery. Anything else throws; the
      // whole tools/call runs inside lock(), so a legitimate `new` yields exactly one.
      if (added.length === 1) return added[0];
      throw new Error('ambiguous new-tab attribution (' + added.length + ' new targets in creation window) — fail-closed');
    }
    // Every ~1s, reconcile against Chrome's /json in case the websocket dropped
    // the Target.targetCreated event for this new page.
    if (i > 0 && i % 20 === 0) await refreshTargetsHTTP();
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('new tab did not register in CDP');
  } finally { expectingNewTab = false; }
}
// Bounded tab pool: cap total live tabs across ALL rooms so hundreds of task rooms
// can't each hold a Chrome tab. When a room needs a tab and we're at the cap, evict
// the least-recently-used IDLE room's tab (never the requester, never the room
// holding the floor). ensureRoomTab restores the evicted room's lastUrl on its next
// use, so eviction is transparent. Tunable via SHIM_MAX_TABS or ~/.claude/shim-max-tabs;
// 0 disables the cap.
function readMaxTabs() {
  let v = process.env.SHIM_MAX_TABS;
  if (v == null || v === '') { try { v = require('fs').readFileSync(require('path').join(process.env.HOME || '', '.claude', 'shim-max-tabs'), 'utf8').trim(); } catch { v = ''; } }
  const n = parseInt(v || '8'); return Number.isFinite(n) ? n : 8;
}
const MAX_ROOM_TABS = readMaxTabs();
// [SHIM_STICKY_DOMAINS_V1] Sticky (logged-in) tabs are exempt from the cap: a handful of
// webmail/WhatsApp sessions must not push transient task tabs into forced eviction.
function liveTabCount() { let n = 0; for (const rt of rooms.values()) if (rt.tabs) for (const t of rt.tabs) if (!tabIsSticky(rt, t)) n++; return n; }
async function evictIfNeeded(keepRoom) {
  if (MAX_ROOM_TABS <= 0) return;
  let guard = 0;
  while (liveTabCount() >= MAX_ROOM_TABS && guard++ < 64) {
    let vkey = null, victim = null, oldest = Infinity;
    for (const [rk, rt] of rooms) {
      if (rk === keepRoom || rk === activeRoom) continue;        // never evict requester / floor-holder
      if (roomIsSticky(rt)) continue;                            // [SHIM_STICKY_DOMAINS_V1] never evict a live login/webmail tab
      if (!rt.tabs || !rt.tabs.length) continue;
      const lu = rt.lastUsed || 0;
      if (lu < oldest) { oldest = lu; victim = rt; vkey = rk; }
    }
    if (!victim) break;   // nothing idle to evict -> allow briefly over cap rather than deadlock
    for (const tid of victim.tabs.slice()) {
      // Evict by targetId over CDP (authoritative — never an inferred index that could
      // close a foreign tab). [SHIM_SELECT_VERIFY_V2]
      if (pageTargets.includes(tid)) { try { await cdpCloseTarget(tid); } catch {} }
      evictedTabs.add(tid);   // reaper CDP-closes later if the close above silently failed
    }
    victim.tabs = []; victim.current = null; orderDirty = true;
    log('evicted idle room', vkey, '(LRU) to stay within', MAX_ROOM_TABS, 'tabs; restores', victim.lastUrl || 'about:blank', 'on next use');
  }
}
async function ensureRoomTab(room) {
  await ensureUpstream();
  await ensureCDP();
  let rt = rooms.get(room);
  if (rt) { pruneRoom(rt); rt.lastUsed = Date.now(); if (rt.current) return rt; }
  else { rt = { tabs: [], current: null, lastUrl: null, lastUsed: Date.now(), reaped: persistedReapedByRoom.get(room) || [] }; rooms.set(room, rt); }
  await evictIfNeeded(room);           // stay within the tab budget before opening a new tab
  const tid = await newTab();
  rt.tabs.push(tid); rt.current = tid;
  await selectCurrent(rt);
  // Restore the room's last page if its tab was lost to a reinit; else blank.
  // [SHIM_WA_SINGLETON_V1] Never restore a room's OWN tab onto WhatsApp: WA lives only on
  // the shared singleton tab, so restoring here would spawn a stray that splits the one
  // session (the enforcer reaps it, but avoid the churn + transient conflict at source).
  const restore = (WA_SINGLETON_ON && isWaUrl(rt.lastUrl)) ? 'about:blank' : (rt.lastUrl || 'about:blank');
  await tool('browser_navigate', { url: restore });
  log('room', room, '-> tab', tid, '(index', pageTargets.indexOf(tid) + ')', rt.lastUrl ? 'restored ' + restore : '');
  return rt;
}
// ── [SHIM_SELECT_VERIFY_V2] authoritative, fail-closed tab selection ──────────
// The upstream Playwright MCP selects a tab only by POSITIONAL INDEX, but the shim
// owns tabs by stable CDP targetId. Translating targetId->index by URL matching
// (resyncOrder) is an INFERENCE that drifts on stale/duplicate URLs or a reinit; a
// wrong index silently drives/closes a FOREIGN tab invisible to the room's strip —
// the reported bug. V2 makes selection PROVABLE and FAIL-CLOSED:
//   1. cheap path: select the inferred index, then read the select response's full
//      tab list. If the (current) URL equals the target's expected URL AND that URL
//      is UNIQUE across all listed tabs, the selection is proven — no extra cost.
//   2. authoritative path (only when the cheap proof fails — dup URL, blank, stale,
//      or parse miss): stamp a random sentinel into the target's document.title over
//      its OWN CDP page socket, read the MCP list, and take the index whose title ==
//      sentinel. This identifies the tab by targetId regardless of URL collisions.
//   3. fail closed: if neither path can PROVE the index, THROW — never forward,
//      navigate, or close on an unproven tab.
// Parse a browser_tabs list result into [{index,title,url,current}]. Robust to URLs
// containing parentheses: the URL is the markdown-link tail `](...)` at EOL, and the
// title is the last `[...]` group, so a literal "(current)" is never mis-taken.
const { parseTabsFull } = require('./shim-tabparse');  // [SHIM_SELECT_VERIFY_V4] production parser (unit-tested)
// Cheap proof: the response's (current) tab is our target AND its URL is globally
// unique in the list (so a URL match is unambiguous). Uses the LIVE URLs from the
// select response itself, so a stale local targetUrl cache can't create a false
// positive — at worst it fails the proof and we fall to the sentinel path.
function provenByUniqueUrl(sel, tid) {
  const expected = targetUrl.get(tid);
  if (!expected || expected === 'about:blank') return false;
  const rows = parseTabsFull(sel);
  const cur = rows.find(r => r.current);
  if (!cur || cur.url !== expected) return false;
  return rows.filter(r => r.url === expected).length === 1;
}
async function pageWsFor(tid) {
  try {
    const list = await (await fetch(`${CDP_URL}/json`)).json();
    const p = list.find(x => x.id === tid && x.type === 'page');
    return (p && p.webSocketDebuggerUrl) || null;
  } catch { return null; }
}
function pageRpc(ws, method, params, timeoutMs) {
  return new Promise((res, rej) => {
    const id = Math.floor(Math.random() * 1e6);
    const to = setTimeout(() => { ws.off('message', onMsg); rej(new Error('cdp page rpc timeout')); }, timeoutMs || 4000);
    const onMsg = (d) => { let m; try { m = JSON.parse(d); } catch { return; } if (m.id !== id) return; clearTimeout(to); ws.off('message', onMsg); m.error ? rej(new Error(m.error.message)) : res(m.result); };
    ws.on('message', onMsg);
    try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (e) { clearTimeout(to); ws.off('message', onMsg); rej(e); }
  });
}
// Authoritatively resolve the MCP list index for a targetId via a title sentinel.
// Returns the index, or -1 if it cannot be proven (page socket dead, sentinel not
// echoed by the MCP list). Restores the original title afterwards. Best-effort but
// SAFE: a -1 makes the caller fail closed rather than act on a guess.
// ── [SHIM_SELECT_VERIFY_V3] mandatory per-action sentinel identity proof ───────
// Consensus (conference round 3): a URL can be stale, duplicated, or change under us,
// so URL matching NEVER authorizes an action. Identity is proven on EVERY tab-scoped
// operation by an unforgeable per-transaction title SENTINEL stamped over the target's
// OWN CDP page socket. The sentinel stays installed THROUGH select+verify; we confirm
// the SELECTED (current) tab carries it (not merely that some index does), closing the
// list->select reorder gap. Cleanup is COMPARE-AND-RESTORE: the original title is only
// put back if the tab still exists and still shows our sentinel, so a navigation or an
// intentional title change during selection is never clobbered. Fail-closed throughout:
// if identity can't be proven we THROW and the caller must not forward/navigate/close.
async function pageTitle(ws) {
  const r = await pageRpc(ws, 'Runtime.evaluate', { expression: 'document.title', returnByValue: true });
  return (r && r.result && typeof r.result.value === 'string') ? r.result.value : null;
}
async function setPageTitle(ws, t) {
  await pageRpc(ws, 'Runtime.evaluate', { expression: `document.title=${JSON.stringify(t)};`, returnByValue: true });
}
function repairOrder(tid, idx) {
  const at = pageTargets.indexOf(tid);
  // A candidate/observed index divergence IS the observed mismatch: fix this tid now AND arm
  // exactly one full resyncOrder() on the next select. [SHIM_MISMATCH_RECONCILE_V1]
  if (at !== idx) { if (at >= 0) pageTargets.splice(at, 1); pageTargets.splice(Math.min(idx, pageTargets.length), 0, tid); orderMismatch = true; }
}
// [SHIM_SELECT_VERIFY_V4] The sentinel's lifecycle is owned by the OUTER locked dispatch
// transaction (see tools/call). `_txnCleanups` is the per-transaction list of installed
// sentinels; proveSelect REGISTERS a cleanup and leaves the sentinel in place THROUGH the
// upstream action; the dispatch finally runs restoreSentinel() (compare-and-restore) AFTER
// the action. Defensive fallback: if there is no active txn, restore inline.
let _txnCleanups = null;
// [SHIM_SELECT_VERIFY_V5] Reused per-target DevTools page sockets (no per-action churn).
const _pageWsCache = new Map();   // targetId -> OPEN ws
function _dropWs(tid) { const w = _pageWsCache.get(tid); if (w) { _pageWsCache.delete(tid); try { w.close(); } catch {} } }
async function getPageWs(tid) {
  const ex = _pageWsCache.get(tid);
  if (ex && ex.readyState === WebSocket.OPEN) { ex._lastUsed = Date.now(); return ex; }
  if (ex) { _pageWsCache.delete(tid); try { ex.close(); } catch {} }
  const wsUrl = await pageWsFor(tid);
  if (!wsUrl) return null;
  const ws = await new Promise((res, rej) => { const so = new WebSocket(wsUrl, { perMessageDeflate: false }); const to = setTimeout(() => rej(new Error('ws open timeout')), 4000); so.on('open', () => { clearTimeout(to); res(so); }); so.on('error', (e) => { clearTimeout(to); rej(e); }); });
  ws._lastUsed = Date.now();
  ws.on('error', () => _dropWs(tid));
  ws.on('close', () => { if (_pageWsCache.get(tid) === ws) _pageWsCache.delete(tid); });
  _pageWsCache.set(tid, ws);
  return ws;
}
{ const _wt = setInterval(() => { const now = Date.now(); for (const [tid, ws] of _pageWsCache) if (now - (ws._lastUsed || 0) > 60000) _dropWs(tid); }, 30000); if (_wt.unref) _wt.unref(); }
async function restoreSentinel(c) {
  try {
    if (c && c.ws) {
      const now = await pageTitle(c.ws).catch(() => null);
      if (now === c.sentinel && c.orig != null) await setPageTitle(c.ws, c.orig).catch(() => {});
    }
  } catch {}
  // NB [V5]: do NOT close the ws here — it is cached and reused; _dropWs / idle-evictor own it.
}
// Prove that Playwright's CURRENT tab is the one owned as `tid`. `candidateIdx` is only a
// HINT; proof is the sentinel on the SELECTED (current) row. Registers a compare-and-restore
// cleanup owned by the outer txn (sentinel persists through the action). Throws (fail-closed)
// if identity can't be proven — caller must NOT forward/navigate/close.
async function proveSelect(tid, candidateIdx) {
  const sentinel = '__SHIMSEL_' + Math.random().toString(36).slice(2, 10) + '__';
  let ws = null, orig = null, handedOff = false;
  try {
    ws = await getPageWs(tid);   // [V5] reused cached page socket (no per-action churn)
    if (!ws) throw new Error('cannot open CDP page socket for tab ' + String(tid).slice(0, 12) + ' — refusing to drive/close an unproven tab');
    // Retry-safe: if this txn already stamped this tid (withRetry re-ran select), reclaim the
    // TRUE original from the prior cleanup and restore/close it, so we never stamp sentinel
    // over sentinel or restore a sentinel as if it were the original title.
    if (_txnCleanups) {
      for (let k = _txnCleanups.length - 1; k >= 0; k--) if (_txnCleanups[k].tid === tid) {
        const p = _txnCleanups.splice(k, 1)[0];
        if (orig == null) orig = p.orig;
        await restoreSentinel(p);
      }
    }
    const raw = await pageTitle(ws);
    if (orig == null) orig = (typeof raw === 'string' && /^__SHIMSEL_[a-z0-9]{8}__$/.test(raw)) ? null : raw;
    await setPageTitle(ws, sentinel);
    // [SHIM_TESTHOOK_V1] Barrier: force topology divergence BETWEEN correlation and selection.
    // When armed, Attempt-1 deliberately selects a DIFFERENT tab than the candidate, so the
    // sentinel-proof below must fail and Attempt-2 (relocate by sentinel) must recover.
    let _forceWrong = false;
    if (_testHooksOn() && _isTestRoom(activeRoom) && _armed.get(activeRoom + ':forceWrongCandidate')) {
      _armed.delete(activeRoom + ':forceWrongCandidate'); _forceWrong = true;
      log('[TESTHOOK] forcing Attempt-1 onto a WRONG tab for', activeRoom, '(must trigger Attempt-2 relocation)');
    }
    // Attempt 1 — cheap candidate index (hint). BOUNDED: a wedged select reaps the poisoned
    // tab and signals relocation (indices shifted); it never retries the stale index.
    let sel = null;
    try {
      if (_forceWrong) {
        const rows0 = parseTabsFull(await tabsListBounded());
        const wrong = rows0.find(r => r.title !== sentinel) || rows0[0];
        sel = await tabsSelectBounded(wrong ? wrong.index : 0);
      } else if (candidateIdx != null && candidateIdx >= 0) {
        sel = await tabsSelectBounded(candidateIdx);
      }
    } catch (e) {
      if (!e || (e.message !== 'SELECT_RELOCATE' && e.name !== 'AbortError')) throw e;
      // [Codex#3] Do NOT arm orderMismatch here: a reaped target already updated pageTargets via
      // removeTarget, so this is not an OBSERVED index mismatch. Relocate by sentinel; repairOrder
      // arms reconciliation ONLY if the local index differs from the proven Playwright index.
      sel = null;
    }
    let cur = sel ? parseTabsFull(sel).find(r => r.current) : null;
    if (!(cur && cur.title === sentinel)) {
      // Attempt 2 — locate the sentinel's true index in the CURRENT topology and select THAT.
      let rows = sel ? parseTabsFull(sel) : [];
      let hit = rows.find(r => r.title === sentinel);
      if (!hit) { rows = parseTabsFull(await tabsListBounded()); hit = rows.find(r => r.title === sentinel); }
      if (!hit) throw new Error('sentinel not visible in MCP tab list for ' + String(tid).slice(0, 12) + ' — cannot prove identity (fail-closed)');
      sel = await tabsSelectBounded(hit.index);
      cur = parseTabsFull(sel).find(r => r.current);
      if (!cur || cur.title !== sentinel) throw new Error('select did not land on the sentinel-proven tab ' + String(tid).slice(0, 12) + ' (fail-closed)');
    }
    repairOrder(tid, cur.index);
    // Hand the live sentinel to the outer txn: it stays installed THROUGH the upstream action.
    const cleanup = { tid, ws, sentinel, orig };
    if (_txnCleanups) { _txnCleanups.push(cleanup); } else { await restoreSentinel(cleanup); }
    handedOff = true;
    return sel;
  } finally {
    // Threw before hand-off (identity unproven): restore + close our own ws now (fail-closed).
    if (!handedOff) await restoreSentinel({ ws, sentinel, orig });
  }
}
// Select the tab owned as `tid` and PROVE (by sentinel) Playwright made it current.
// Returns the proven select-list result. Throws (fail-closed) if unprovable.
async function selectTargetProven(tid) {
  if (!tid) throw new Error('selectTargetProven: no target');
  // [SHIM_MISMATCH_RECONCILE_V1] Reconcile the FULL order ONLY when a prior sentinel/index
  // mismatch was observed (repairOrder armed orderMismatch), and clear it ONLY once resyncOrder
  // actually succeeds [Codex#4] — the sentinel proof in proveSelect is the fail-closed guard
  // while reconciliation is still pending. Routine churn does NOT force a resync.
  if (orderMismatch && await resyncOrder()) orderMismatch = false;
  let idx = pageTargets.indexOf(tid);
  // Missing locally = a membership gap (a targetCreated the CDP ws dropped), NOT an ordering
  // problem: restore membership from /json (add-only), do not re-derive Playwright ordering.
  if (idx < 0) { await refreshTargetsHTTP(); idx = pageTargets.indexOf(tid); }
  const sel = await proveSelect(tid, idx);   // sentinel-proven identity, bounded, self-heals a wedge
  tabTouch.set(tid, Date.now());
  return sel;
}
async function selectCurrent(rt) {
  if (!rt || !rt.current) throw new Error('room has no current tab');
  await selectTargetProven(rt.current);
}

// Intercept browser_tabs and present a room-local view (indices 0..n within the
// room only). list/select/new/close all operate on the room's own tabs.
function parseTabList(text) {
  const map = new Map();   // global index -> label ("Title - URL")
  for (const l of (text || '').split('\n')) {
    const m = l.match(/^\s*-\s*(\d+):\s*(?:\(current\)\s*)?(.*)$/);
    if (m) map.set(parseInt(m[1]), m[2].trim());
  }
  return map;
}
async function roomTabList(rt) {
  // Read the upstream tab list through withRetry: a first-call-after-idle stale
  // session makes this raw read 404 ('session expired') and return empty, which
  // would silently render a live room as having NO tabs. Retry heals it (a list
  // read is idempotent, so re-running after reinit is safe).
  const listRes = await withRetry(() => tabsListBounded());
  const full = ((listRes && listRes.result) || {}).content || [];
  const map = parseTabList(full.map(x => x.text).join('\n'));
  const lines = rt.tabs.map((tid, i) => `- ${i}:${tid === rt.current ? ' (current)' : ''} ${map.get(pageTargets.indexOf(tid)) || '(tab)'}`);
  return { content: [{ type: 'text', text: lines.join('\n') || '- (no tabs)' }] };
}
async function handleTabs(room, rt, args) {
  const action = args && args.action;
  if (action === 'select') {
    const i = args.index;
    if (i == null || i < 0 || i >= rt.tabs.length) return { content: [{ type: 'text', text: `Error: this room has no tab ${i}` }], isError: true };
    rt.current = rt.tabs[i]; await selectCurrent(rt);
    return roomTabList(rt);
  }
  if (action === 'new') {
    await evictIfNeeded(room);
    const tid = await newTab(); rt.tabs.push(tid); rt.current = tid;
    await selectCurrent(rt); await tool('browser_navigate', { url: 'about:blank' });
    log('room', room, 'opened tab', tid, '(now', rt.tabs.length, 'tabs)');
    return roomTabList(rt);
  }
  if (action === 'close') {
    const i = (args.index == null) ? rt.tabs.indexOf(rt.current) : args.index;
    const tid = rt.tabs[i];
    if (tid == null) return { content: [{ type: 'text', text: `Error: this room has no tab ${i}` }], isError: true };
    // Close by targetId over CDP — authoritative, so a stale index can never close a
    // FOREIGN tab (the inferred-index close was the destructive-path hole). [SHIM_SELECT_VERIFY_V2]
    if (pageTargets.includes(tid)) { try { await cdpCloseTarget(tid); } catch {} evictedTabs.add(tid); }
    rt.tabs = rt.tabs.filter(t => t !== tid);
    if (rt.current === tid) rt.current = rt.tabs[rt.tabs.length - 1] || null;
    if (rt.tabs.length === 0) { const n = await newTab(); rt.tabs.push(n); rt.current = n; }
    await selectCurrent(rt);
    return roomTabList(rt);
  }
  // list / anything else: return the room-local list.
  return roomTabList(rt);
}

/* ---------- [SHIM_RECONCILE_V1] reconciler ---------- */
function isBridgeUrl(u) { u = u || ''; return u.includes('claude-bridge') && u.includes('room='); }
// True self-mirror: a bridge page pointed at THIS room (room=<room>...). A bridge page
// showing a DIFFERENT room is ordinary content, not a recursion — don't touch it.
function isSelfBridgeUrl(u, room) {
  if (!isBridgeUrl(u) || !room) return false;
  const m = /[?&]room=([^&]+)/.exec(u);
  if (!m) return false;
  const tabRoom = decodeURIComponent(m[1]);
  return tabRoom === room || tabRoom.startsWith(room) || room.startsWith(tabRoom);
}
// Exclusive claim: ensure a targetId lives in exactly ONE room's set (invariant 3).
function claimTab(room, tid) {
  for (const [rk, rt] of rooms) {
    if (rk === room || !rt.tabs) continue;
    if (rt.tabs.includes(tid)) {
      rt.tabs = rt.tabs.filter(t => t !== tid);
      if (rt.current === tid) rt.current = rt.tabs[rt.tabs.length - 1] || null;
      log('reconcile: moved tab', tid, 'from room', rk, '->', room, '(exclusive ownership)');
    }
  }
}
// Fix any tab double-owned across two REAL rooms; keep the most-recently-used room.
function dedupeMultiRoom() {
  if (!RECONCILE) return;
  const seen = new Map();
  for (const [rk, rt] of rooms) for (const tid of (rt.tabs || [])) { if (!seen.has(tid)) seen.set(tid, []); seen.get(tid).push(rk); }
  for (const [tid, rks] of seen) {
    if (rks.length < 2) continue;
    rks.sort((a, b) => (rooms.get(b).lastUsed || 0) - (rooms.get(a).lastUsed || 0));
    for (const rk of rks.slice(1)) { const rt = rooms.get(rk); rt.tabs = rt.tabs.filter(t => t !== tid); if (rt.current === tid) rt.current = rt.tabs[rt.tabs.length - 1] || null; }
    log('reconcile: de-duped tab', tid, 'kept in', rks[0], 'removed from', rks.slice(1).join(','));
  }
}
// After a room's call: adopt orphan tabs THIS room just spawned (opener is one of its
// tabs) so they appear as chips (invariant 2), and keep `current` on a live, non-bridge
// tab so the pane paints something real. Throttled so it costs ~1 CDP round-trip/1.2s.
let _lastReconcileAt = 0;
async function reconcileAfterCall(room, rt) {
  if (!RECONCILE || !rt) return;
  const now = Date.now();
  if (now - _lastReconcileAt < 1200) return;
  _lastReconcileAt = now;
  let tg; try { tg = await cdpSend('Target.getTargets'); } catch { return; }
  for (const ti of (tg && tg.targetInfos) || []) {
    if (ti.type !== 'page' || ownedByAny(ti.targetId)) continue;
    if (ti.openerId && rt.tabs.includes(ti.openerId)) {
      claimTab(room, ti.targetId);
      rt.tabs.push(ti.targetId); if (ti.url != null) targetUrl.set(ti.targetId, ti.url);
      log('reconcile: adopted spawned orphan', ti.targetId, 'opener', ti.openerId, '-> room', room);
    }
  }
  if (rt.current && !pageTargets.includes(rt.current)) rt.current = rt.tabs[rt.tabs.length - 1] || null;
  if (rt.current && isSelfBridgeUrl(targetUrl.get(rt.current), room)) {
    const alt = rt.tabs.find(t => t !== rt.current && !isSelfBridgeUrl(targetUrl.get(t), room) && pageTargets.includes(t));
    if (alt) {
      rt.current = alt; log('reconcile: current was a self-mirror bridge UI in room', room, '-> switched to', alt);
    } else {
      // Only tab is THIS room's own bridge view (self-mirror recursion). Release it so
      // the pane shows an honest "waiting" instead of the bridge looking at itself; the
      // next MCP call's selectCurrent will open a real content tab.
      const bad = rt.current;
      rt.tabs = (rt.tabs || []).filter(t => t !== bad);
      rt.current = null;
      log('reconcile: released self-mirror bridge-UI only-tab', bad, 'in room', room, '-> waiting');
    }
  }
}
// Invariant 1: reap tabs idle > STALE_TAB_MS, saving each URL into the room's memory ref
// FIRST (lossless) so it can be reopened. Never reaps the current tab, a sticky login
// tab, or a room's only tab.
async function reapStaleTabs() {
  if (!RECONCILE) return;
  const now = Date.now();
  for (const [room, rt] of rooms) {
    if (!rt.tabs || rt.tabs.length < 2) continue;
    for (const tid of rt.tabs.slice()) {
      if (tid === rt.current) continue;
      const url = targetUrl.get(tid);
      if (isStickyUrl(url)) continue;
      const touched = tabTouch.get(tid) || rt.lastUsed || 0;
      if (now - touched < STALE_TAB_MS) continue;
      rt.reaped = rt.reaped || [];
      if (url && url !== 'about:blank' && !rt.reaped.some(x => x.url === url)) rt.reaped.push({ url, at: now });
      try { await cdpCloseTarget(tid); } catch {}
      rt.tabs = rt.tabs.filter(t => t !== tid); tabTouch.delete(tid);
      log('reconcile: lossless-reaped stale tab', tid, (url || '').slice(0, 50), '(saved to room memory)');
    }
  }
  saveOwnership();
}
// [SHIM_REAP_BRIDGE_TABS_V1] A browser tab whose URL is the bridge chat UI is always a
// recursion artifact: the shared Playwright Chrome only holds ROOM content tabs, while
// the real chat runs in the user's own browser. Navigating a room's browser to any
// claude-bridge/?room= URL (a self-mirror OR another room) loads a live bridge CLIENT
// that registers phantom draft rooms and piles up duplicate tabs, which then confuse the
// live-view follow-loop. So close every bridge-chat tab on sight and clear any lastUrl
// that would let blank-recovery re-open one. Empty draft rooms then age out via DEAD_ROOM.
async function reapBridgeTabs() {
  if (!RECONCILE) return;
  let tg; try { tg = await cdpSend('Target.getTargets'); } catch { return; }
  const bridgeTabs = [];
  for (const ti of (tg && tg.targetInfos) || []) if (ti.type === 'page' && isBridgeUrl(ti.url)) bridgeTabs.push(ti.targetId);
  if (!bridgeTabs.length) return;
  for (const tid of bridgeTabs) {
    for (const [, rt] of rooms) {
      if (rt.tabs && rt.tabs.includes(tid)) { rt.tabs = rt.tabs.filter(t => t !== tid); if (rt.current === tid) rt.current = rt.tabs[rt.tabs.length - 1] || null; }
      if (isBridgeUrl(rt.lastUrl)) rt.lastUrl = '';
    }
    try { await cdpCloseTarget(tid); } catch {}
    targetUrl.delete(tid); tabTouch.delete(tid);
    log('reconcile: reaped bridge-chat recursion tab', tid);
  }
  saveOwnership();
}
{
  const _t1 = setInterval(() => { if (RECONCILE) lock(async () => dedupeMultiRoom()).catch(() => {}); }, 60000);
  const _t2 = setInterval(() => { if (RECONCILE) lock(() => reapStaleTabs()).catch(() => {}); }, 300000);
  const _t3 = setInterval(() => { if (RECONCILE) lock(() => reapBridgeTabs()).catch(() => {}); }, 60000);
  if (_t1.unref) _t1.unref(); if (_t2.unref) _t2.unref(); if (_t3.unref) _t3.unref();
}

/* ---------- HTTP / MCP surface ---------- */
function sse(res, sid, obj) {
  const h = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' };
  if (sid) h['Mcp-Session-Id'] = sid;
  res.writeHead(200, h);
  if (obj !== undefined) res.write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
  res.end();
}
const server = http.createServer((req, res) => {
  const url = req.url || '';
  if (process.env.SHIM_DEBUG) log('REQ', req.method, url);
  // Read-only room->target map for the live viewer (task 190): GET /rooms returns
  // every room's current CDP targetId + tab list; GET /rooms/<room> returns one.
  // The relay (follow mode) uses `current` to pin the screencast to the exact page
  // Claude's automation is driving, so the pane shows what Claude sees. Promotion
  // aliases (draft id -> real session id) are resolved so a viewer keyed on the
  // promoted id still finds the room the MCP created under the draft key.
  if (req.method === 'GET') {
    if (url === '/rooms' || url.startsWith('/rooms?')) {
      const out = {};
      for (const [r, rt] of rooms) out[r] = { current: rt.current || null, tabs: rt.tabs || [], lastUrl: rt.lastUrl || null, reaped: rt.reaped || [] };
      for (const [alias, canon] of roomAlias) { const rt = rooms.get(canon); if (rt && !out[alias]) out[alias] = { current: rt.current || null, tabs: rt.tabs || [], lastUrl: rt.lastUrl || null, reaped: rt.reaped || [], aliasOf: canon }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out));
    }
    const rm = url.match(/^\/rooms\/([^/?]+)$/);
    if (rm) {
      const rk = decodeURIComponent(rm[1]);
      const canon = rooms.has(rk) ? null : roomAlias.get(rk);
      const rt = rooms.get(rk) || rooms.get(canon);
      res.writeHead(rt ? 200 : 404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(rt ? { current: rt.current || null, tabs: rt.tabs || [], lastUrl: rt.lastUrl || null, reaped: rt.reaped || [], aliasOf: canon || undefined } : { error: 'no such room' }));
    }
  }
  // Promotion alias (draft id -> real session id): POST /admin/rekey/<old>/<new>.
  // The MCP keeps hitting /mcp/<old>; the viewer switches to <new>; this makes
  // /rooms/<new> resolve to the room still stored under <old>. Read-only for the
  // MCP path (rooms map is untouched), so tab isolation is unaffected.
  const rkm = url.match(/^\/admin\/rekey\/([^/?]+)\/([^/?]+)$/);
  if (rkm && req.method === 'POST') {
    roomAlias.set(decodeURIComponent(rkm[2]), decodeURIComponent(rkm[1]));
    saveAliases();
    log('alias', decodeURIComponent(rkm[2]), '->', decodeURIComponent(rkm[1]));
    res.writeHead(200); return res.end('ok');
  }
  // Admin detach: POST /admin/detach/<room>. Release a mis-attributed tab from a room
  // WITHOUT closing it (the tab may be a legit login owned by another context). Clears
  // the room's tabs/current/lastUrl and drops its accumulated draft->session aliases so
  // the pane shows an honest "waiting" and blank-recovery won't re-open the wrong URL.
  const detm = url.match(/^\/admin\/detach\/([^/?]+)$/);
  if (detm && req.method === 'POST') {
    const room = decodeURIComponent(detm[1]);
    lock(async () => {
      const canon = rooms.has(room) ? room : (roomAlias.get(room) || room);
      const rt = rooms.get(canon);
      if (rt) { rt.tabs = []; rt.current = null; rt.lastUrl = ''; rt.reaped = []; }
      let _ac = false; for (const [a, c] of roomAlias) if (c === canon || a === canon) { roomAlias.delete(a); _ac = true; }
      if (_ac) saveAliases();
      saveOwnership();
      log('room', canon, 'detached (tab released, not closed)');
    });
    res.writeHead(200); return res.end('detached');
  }
  // [SHIM_TESTHOOK_V1] Arm/disarm a one-shot adversarial barrier for a conf-it-* test room.
  // POST /test/arm/<room>/<phase>/<action>  (phase: forceWrongCandidate | afterProof).
  const tst = url.match(/^\/test\/(arm|disarm)\/([^/]+)\/([^/]+)(?:\/([^/?]+))?$/);
  if (tst) {
    if (!_testHooksOn()) { res.writeHead(404); return res.end('test hooks disabled (set SHIM_TEST_HOOKS=1 or ~/.claude/shim-test-hooks to enable)'); }
    const room = decodeURIComponent(tst[2]);
    if (!_isTestRoom(room)) { res.writeHead(403); return res.end('test hooks only for conf-it-* rooms'); }
    const key = room + ':' + decodeURIComponent(tst[3]);
    if (tst[1] === 'arm') { _armed.set(key, { action: decodeURIComponent(tst[4] || 'noop') }); res.writeHead(200); return res.end('armed ' + key); }
    _armed.delete(key); res.writeHead(200); return res.end('disarmed ' + key);
  }
  // Admin room-close (bridge calls this on room teardown): POST /admin/close/<room>.
  // Frees the room mapping and closes its tab.
  const adm = url.match(/^\/admin\/close\/([^/?]+)$/);
  if (adm) {
    const room = decodeURIComponent(adm[1]);
    lock(async () => {
      const rt = rooms.get(room); rooms.delete(room);
      { let _ac = false; for (const [a, c] of roomAlias) if (c === room || a === room) { roomAlias.delete(a); _ac = true; } if (_ac) saveAliases(); }
      // Close each tab by targetId over CDP (authoritative — never an inferred index
      // that could close another room's tab). [SHIM_SELECT_VERIFY_V2]
      if (rt && rt.tabs) for (const tid of rt.tabs) {
        if (pageTargets.includes(tid)) { try { await cdpCloseTarget(tid); } catch {} evictedTabs.add(tid); }
      }
      log('room', room, 'closed (admin)');
    });
    res.writeHead(200); return res.end('closed');
  }
  const mm = url.match(/^\/mcp\/([^/?]+)/);
  if (!mm) { res.writeHead(404); return res.end('no room'); }
  const room = decodeURIComponent(mm[1]);
  // MCP session terminate (client shutdown): keep the room's tab — the browser
  // persists between Claude invocations, so the next turn reuses the same tab.
  if (req.method === 'DELETE') { res.writeHead(200); return res.end('ok'); }
  // GET opens the server->client SSE channel. The MCP http client marks the
  // server "connected" once this stream is established, so we hold it open with
  // periodic keepalives (we never push server-initiated messages, but the channel
  // must exist). Matches the real Playwright MCP's behaviour.
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    res.write(': ok\n\n');
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
    req.on('close', () => clearInterval(ping));
    return;
  }
  let body = ''; req.on('data', c => body += c); req.on('end', async () => {
    let msg = {}; try { msg = JSON.parse(body || '{}'); } catch {}
    const id = msg.id, method = msg.method;
    try {
      if (method === 'initialize') {
        // LAZY TAB: do NOT open a browser tab at the MCP handshake. Most task rooms
        // never browse; provisioning a tab here is what piled up hundreds of idle
        // about:blank tabs (one per per-task room). A tab is created on demand by
        // the first real browser tools/call (-> ensureRoomTab). Register only the
        // room shell so /rooms + the live viewer know it exists.
        if (!rooms.has(room)) rooms.set(room, { tabs: [], current: null, lastUrl: null, lastUsed: Date.now(), reaped: persistedReapedByRoom.get(room) || [] });
        const pv = (msg.params && msg.params.protocolVersion) || '2025-06-18';   // echo client's version
        return sse(res, `shim-${room}`, { jsonrpc: '2.0', id, result: { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: { name: 'shim-per-room', version: '1' } } });
      }
      // Notifications / responses expect no reply: 202 Accepted (per MCP spec).
      if (method && method.startsWith('notifications/')) { res.writeHead(202); return res.end(); }
      if (method === 'tools/list') {
        if (!toolsCache) { await ensureUpstream(); toolsCache = await up({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }); }
        return sse(res, `shim-${room}`, { jsonrpc: '2.0', id, result: toolsCache.result });
      }
      if (method === 'tools/call') {
        const nm = msg.params.name, a = msg.params.arguments || {};
        // [CONFERENCE_V2] fail-closed browser mutation gate for conference rooms.
        {
          const _isMut = _CONF_MUT.has(nm) || (nm === 'browser_tabs' && a && (a.action === 'new' || a.action === 'close'));
          if (_isMut) {
            const _g = confGate(room);
            if (_g.conf && !_g.allow) {
              confRecordDenial(_g.keys, nm);
              log('CONFERENCE_V2 blocked mutating', nm, 'room', room, 'stage', _g.stage);
              return sse(res, `shim-${room}`, { jsonrpc: '2.0', id, error: { code: -32011, message: 'CONFERENCE_POLICY_DENIED: ' + nm + ' is not permitted during the ' + (_g.stage || 'discussion') + ' stage (read-only). Blocked; the conference will pause for the user.' } });
            }
          }
        }
        const out = await lock(async () => {
          // [SHIM_SELECT_VERIFY_V4] One non-reentrant boundary owns the sentinel lifecycle:
          // proveSelect registers cleanups in _txnCleanups; the sentinel persists THROUGH the
          // upstream action; the finally does compare-and-restore AFTER it. `return await` so
          // the finally runs only once the action has fully completed (not at return time).
          _txnCleanups = [];
          try {
            activeRoom = room;   // this room now holds the floor (for tab attribution)
            // [SHIM_WA_SINGLETON_V1] Resolve the EFFECTIVE room: WhatsApp calls drive the one
            // shared WA tab, never the caller's own. Keep browser_tabs/browser_close room-scoped
            // (and treat them as leaving WA mode) so a room can never close the shared WA tab.
            let effRoom = room;
            if (WA_SINGLETON_ON) {
              if (nm === 'browser_tabs' || nm === 'browser_close') {
                waBoundRooms.delete(room);
              } else if (nm === 'browser_navigate' && a) {
                if (isWaUrl(a.url)) { waBoundRooms.add(room); effRoom = WA_SINGLETON_ROOM; }
                else waBoundRooms.delete(room);           // navigated away -> leave WA mode
              } else if (waBoundRooms.has(room)) {
                effRoom = WA_SINGLETON_ROOM;              // follow-up read/click on the shared WA tab
              }
            }
            // Recovery is REACTIVE only; ensureRoomTab (idempotent) is retried; browser_tabs
            // new/close are NOT idempotent so run exactly ONCE (never wrapped in withRetry).
            const rt = await withRetry(() => ensureRoomTab(effRoom));
            rt.lastUsed = Date.now();   // mark recency for LRU eviction
            if (nm === 'browser_tabs') return await handleTabs(effRoom, rt, a);   // room-scoped, runs once
            if (nm === 'browser_navigate' && a && a.url) rt.lastUrl = a.url;   // remember target page
            // Plain forwarded calls are safe to re-run: retry select+forward on a mid-call death.
            const _res = await withRetry(async () => {
              await selectCurrent(rt);
              // [SHIM_TESTHOOK_V1] Barrier: close the PROVEN target between proof and action.
              await _testHook('afterProof', effRoom, { tid: rt.current });
              return tool(nm, a);
            });
            await reconcileAfterCall(effRoom, rt).catch(() => {});   // [SHIM_RECONCILE_V1] chip membership + paintable current
            return _res;
          } finally {
            const _cl = _txnCleanups || []; _txnCleanups = null;
            for (const c of _cl) await restoreSentinel(c);   // compare-and-restore AFTER the action
          }
        });
        // Pass upstream result OR error straight through (don't swallow tool errors).
        if (out && out.error) return sse(res, `shim-${room}`, { jsonrpc: '2.0', id, error: out.error });
        // tool() returns a full JSON-RPC envelope (.result); handleTabs returns a bare result.
        return sse(res, `shim-${room}`, { jsonrpc: '2.0', id, result: (out && out.result) || out || {} });
      }
      return sse(res, `shim-${room}`, { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not handled: ' + method } });
    } catch (e) { return sse(res, `shim-${room}`, { jsonrpc: '2.0', id, error: { code: -32000, message: String(e && e.message || e) } }); }
  });
});
ensureCDP();
// [SHIM_WA_SINGLETON_V1] Enforcer: keep EXACTLY ONE web.whatsapp.com tab alive, owned by
// WA_SINGLETON_ROOM, and close every stray extra (strays split the single WA session and
// leave all tabs stuck on the "open in another window" interstitial). Runs ~8s after boot
// (once discovery/persist-rebind has settled) and on an interval. It ONLY ever closes tabs
// whose URL is web.whatsapp.com, so it can never touch a non-WA tab. The kept tab reloads
// and grabs the live session on the next WA navigate (routed here), so no forced reload.
async function enforceWaSingleton() {
  if (!WA_SINGLETON_ON) return;
  let live;
  try { live = (await (await fetch(`${CDP_URL}/json`)).json()).filter(t => t.type === 'page'); } catch { return; }
  const waTabs = live.filter(t => isWaUrl(t.url));
  if (!waTabs.length) return;
  let waRt = rooms.get(WA_SINGLETON_ROOM);
  // Keep the tab the singleton already owns; else the first-listed (earliest opened, most
  // likely to still hold the live session).
  let keepId = (waRt && waRt.current && waTabs.find(t => t.id === waRt.current)) ? waRt.current : waTabs[0].id;
  if (!waRt) { waRt = { tabs: [], current: null, lastUrl: null, lastUsed: Date.now(), reaped: [] }; rooms.set(WA_SINGLETON_ROOM, waRt); }
  // Pull the kept tab out of any OTHER room that claims it, hand it to the singleton.
  for (const [rk, rt] of rooms) {
    if (rk === WA_SINGLETON_ROOM || !rt.tabs) continue;
    if (rt.tabs.includes(keepId)) { rt.tabs = rt.tabs.filter(t => t !== keepId); if (rt.current === keepId) rt.current = rt.tabs[rt.tabs.length - 1] || null; }
  }
  if (!waRt.tabs.includes(keepId)) waRt.tabs.push(keepId);
  waRt.current = keepId; waRt.lastUrl = 'https://web.whatsapp.com/';
  targetUrl.set(keepId, targetUrl.get(keepId) || 'https://web.whatsapp.com/');
  // Close every OTHER WhatsApp tab and drop it from any room's set.
  let reaped = 0;
  for (const t of waTabs) {
    if (t.id === keepId) continue;
    try { await cdpCloseTarget(t.id); } catch {}
    evictedTabs.add(t.id);
    for (const [, rt] of rooms) { if (rt.tabs && rt.tabs.includes(t.id)) { rt.tabs = rt.tabs.filter(x => x !== t.id); if (rt.current === t.id) rt.current = rt.tabs[rt.tabs.length - 1] || null; } }
    reaped++;
    log('WA_SINGLETON reaped stray WhatsApp tab', String(t.id).slice(0, 12), '(keeping', String(keepId).slice(0, 12) + ')');
  }
  if (reaped) saveOwnership();
}
{ const _waT = setInterval(() => { enforceWaSingleton().catch(() => {}); }, parseInt(process.env.SHIM_WA_ENFORCE_MS || '30000')); if (_waT.unref) _waT.unref(); }
setTimeout(() => { enforceWaSingleton().catch(() => {}); }, 8000);
// NOTE: no proactive keepalive. Idle sessions survive fine (measured: 5s+), so a
// periodic probe only adds its own 404 risk -> reinit -> tab-index drift. Recovery
// is purely reactive via withRetry on real calls. Opt back in with SHIM_KEEPALIVE_MS.
const KEEPALIVE_MS = parseInt(process.env.SHIM_KEEPALIVE_MS || '0');
if (KEEPALIVE_MS > 0) setInterval(() => {
  if (rooms.size === 0 || !upstreamSid) return;
  lock(() => withRetry(ensureSession).catch(e => log('keepalive:', String(e && e.message || e))));
}, KEEPALIVE_MS);
/* ---------- upstream MCP watchdog ----------
   A wedged Playwright op HANGS rather than errors, freezing the mutex + every
   room. Probe the upstream with a bounded-timeout browser_tabs list OUTSIDE the
   mutex; on consecutive hangs kill the MCP by its pid file — start-browser.sh's
   monitor (MCP is CRITICAL) then restarts the whole stack automatically. */
const WATCHDOG_MS      = parseInt(process.env.SHIM_WATCHDOG_MS || '30000');
const WATCHDOG_TIMEOUT = parseInt(process.env.SHIM_WATCHDOG_TIMEOUT_MS || '20000');
const WATCHDOG_FAILS   = parseInt(process.env.SHIM_WATCHDOG_FAILS || '2');
const WATCHDOG_WINDOW  = parseInt(process.env.SHIM_WATCHDOG_WINDOW_MS || '180000'); // hangs count within this window, need NOT be consecutive
const POISON_PROBE_MS  = parseInt(process.env.SHIM_POISON_PROBE_MS || '4000');      // per-tab renderer-health probe timeout (crashed renderers never answer)
const MCP_PIDFILE      = process.env.MCP_PIDFILE || `${process.env.HOME}/.claude/bridge-mcp.pid`;
let wdHangs = [], wdBusy = false;
// The wedge signature is a browser op that HANGS (times out), not a fast HTTP error.
// A fast 404/session error means the MCP process is alive but proves NOTHING about the
// browser — treating it as "healthy" (old bug) reset the fail counter and masked wedges.
// Returns 'ok' (a real result came back), 'hang' (timed out = wedge), 'other' (neutral).
async function probeUpstream() {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), WATCHDOG_TIMEOUT);
  try {
    const h = { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' };
    if (upstreamSid) h['Mcp-Session-Id'] = upstreamSid;
    const r = await fetch(UPSTREAM, { method: 'POST', signal: ctrl.signal, headers: h,
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'browser_tabs', arguments: { action: 'list' } } }) });
    const body = await r.text();
    return /"result"\s*:/.test(body) ? 'ok' : 'other';
  } catch (e) {
    return (e && e.name === 'AbortError') ? 'hang' : 'other';
  } finally { clearTimeout(t); }
}
// A wedge is often ONE poisoned orphan tab (LRU-evicted or dead-room leftover) whose
// crashed renderer blocks browser_tabs for the full Playwright timeout. CDP /json/close
// works even while Playwright hangs, so clear orphans first — cheaper + more targeted
// than nuking the MCP, which just re-attaches to the same bad tabs.
async function reapAllOrphans() {
  try { const r = await fetch(`${CDP_URL}/json`); const pages = (await r.json()).filter(t => t.type === 'page');
    let remaining = pages.length;
    for (const t of pages) { if (remaining <= 1) break; if (ownedByAny(t.id)) continue;
      try { await fetch(`${CDP_URL}/json/close/${t.id}`); remaining--; log('WATCHDOG reaped orphan tab', t.id, (t.url||'').slice(0,60)); } catch {} }
  } catch {}
}
// [SHIM_POISON_SWEEP_V1] Probe ONE page target's renderer over its OWN CDP websocket
// with a short timeout. A live renderer answers Runtime.evaluate near-instantly; a
// crashed/stuck one never does. Returns true = healthy, false = poisoned (timed out or
// errored). Uses the page's dedicated debugger ws so it does NOT touch the wedged
// Playwright<->browser session.
function probeRenderer(wsUrl, timeoutMs) {
  return new Promise((resolve) => {
    let done = false, ws;
    const finish = (ok) => { if (done) return; done = true; clearTimeout(t); try { ws && ws.close(); } catch {} resolve(ok); };
    const t = setTimeout(() => finish(false), timeoutMs);
    try {
      ws = new WebSocket(wsUrl, { perMessageDeflate: false });
      ws.on('open', () => { try { ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '0', returnByValue: true } })); } catch { finish(false); } });
      ws.on('message', () => finish(true));
      ws.on('error', () => finish(false));
    } catch { finish(false); }
  });
}
// On a watchdog hang the cause is usually ONE poisoned tab whose crashed renderer
// blocks browser_tabs for the full Playwright timeout. Find it by probing every page
// target's renderer directly over CDP (works while the Playwright layer is wedged) and
// CDP-close the unresponsive ones — recovering WITHOUT a full-stack restart. Never
// closes the last remaining page. Returns how many tabs were closed.
async function reapPoisonedTabs() {
  let pages; try { pages = (await (await fetch(`${CDP_URL}/json`)).json()).filter(t => t.type === 'page'); } catch { return 0; }
  let remaining = pages.length, closed = 0;
  for (const p of pages) {
    if (remaining <= 1) break;                       // never close the last page
    if (!p.webSocketDebuggerUrl) continue;
    if (await probeRenderer(p.webSocketDebuggerUrl, POISON_PROBE_MS)) continue;   // healthy, keep
    if (await cdpCloseVerified(p.id, Date.now() + POISON_PROBE_MS)) {
      remaining--; closed++;
      removeTarget(p.id);                            // drop tracking + detach from its room (re-creates on next use)
      log('WATCHDOG closed poisoned tab', p.id, (p.url||'').slice(0,60));
    }
  }
  return closed;
}
function restartUpstream() {
  reapAllOrphans().catch(() => {});
  try { const pid = parseInt(require('fs').readFileSync(MCP_PIDFILE, 'utf8').trim());
    if (pid > 0) { process.kill(pid, 'SIGKILL'); log('WATCHDOG killed wedged MCP pid', pid, '— monitor restarts stack'); }
  } catch (e) { log('WATCHDOG cannot kill MCP:', String(e && e.message || e)); }
}
if (WATCHDOG_MS > 0) setInterval(async () => {
  if (wdBusy || rooms.size === 0 || !upstreamSid) return;
  wdBusy = true;
  try {
    const s = await probeUpstream();
    if (s === 'ok') { wdHangs = []; }
    else if (s === 'hang') {
      const now = Date.now();
      wdHangs = wdHangs.filter(ts => now - ts <= WATCHDOG_WINDOW); wdHangs.push(now);
      log(`WATCHDOG browser op hung (${wdHangs.length}/${WATCHDOG_FAILS} within ${Math.round(WATCHDOG_WINDOW/1000)}s)`);
      // Targeted recovery FIRST: a hang is almost always one poisoned tab. Close it
      // directly via CDP (no stack restart, goal of task-327). If that clears a bad
      // tab, reset the counter and re-probe next tick before considering an MCP kill.
      const closed = await reapPoisonedTabs();
      if (closed) { log('WATCHDOG poisoned-tab sweep closed', closed, 'tab(s) — no MCP restart, re-probing next tick'); wdHangs = []; }
      else if (wdHangs.length >= WATCHDOG_FAILS) { restartUpstream(); wdHangs = []; }
    }
    // 'other' = fast session/HTTP error: neutral, neither health nor a hang.
  } finally { wdBusy = false; }
}, WATCHDOG_MS);

/* ---------- orphan blank-tab reaper ----------
   noopener redirects / the live viewer can leave about:blank page targets owned by
   NO room (attributeNewTab case (c)). Room teardown never closes them, so they
   slowly accumulate. Periodically close blank tabs that no room owns. Owned tabs
   and any non-blank page are always left alone, and the last remaining page is
   never closed (that would kill the window). Runs inside the mutex so it can't race
   tab creation; skipped while a 'new' tab is being born. */
const REAPER_MS = parseInt(process.env.SHIM_REAPER_MS || '90000');
// Two orphan sources, handled differently so we NEVER close a pre-existing / user tab:
//  (a) about:blank ownerless tabs (noopener redirects, live viewer) — safe to close on sight.
//  (b) tabs THIS shim evicted (evictedTabs) whose Playwright close silently failed because the
//      browser was slow/wedged — CDP-close them directly (works even while Playwright hangs).
// Tabs the shim never owned (pre-existing on restart, the calendar draft, etc.) are left alone.
async function reapOrphans() {
  let list; try { const r = await fetch(`${CDP_URL}/json`); list = await r.json(); } catch { return; }
  const pages = list.filter(t => t.type === 'page');
  const present = new Set(pages.map(t => t.id));
  for (const id of [...evictedTabs]) if (!present.has(id) || ownedByAny(id)) evictedTabs.delete(id);
  let remaining = pages.length;
  for (const t of pages) {
    if (remaining <= 1) break;                 // never close the last page
    if (ownedByAny(t.id)) continue;            // owned by a room -> keep
    const blank = t.url === 'about:blank' || !t.url;
    if (blank || evictedTabs.has(t.id)) {
      try { await fetch(`${CDP_URL}/json/close/${t.id}`); remaining--; evictedTabs.delete(t.id);
        log('reaped orphan', blank ? 'blank' : 'evicted', 'tab', t.id, (t.url||'').slice(0,60)); } catch {}
    }
  }
}
if (REAPER_MS > 0) setInterval(() => {
  if (expectingNewTab) return;
  lock(() => reapOrphans().catch(e => log('reaper:', String(e && e.message || e))));
}, REAPER_MS);
/* ---------- dead room-entry reaper ----------
   A room entry is deliberately KEPT after it loses its tabs so its lastUrl
   survives a session reinit (ensureRoomTab restores it on next use). But rooms
   that were opened, lost every tab, AND have no lastUrl to restore are genuinely
   dead: they just accumulate in the map and give the live viewer more empty rooms
   to mishandle. Drop them once idle a while. A fresh lastUsed protects a room
   mid-creation; a real lastUrl marks a restorable/dormant room we must keep. */
const DEAD_ROOM_MS = parseInt(process.env.SHIM_DEAD_ROOM_MS || '900000'); // 15 min
if (DEAD_ROOM_MS > 0) setInterval(() => {
  const now = Date.now();
  for (const [key, rt] of rooms) {
    const noTabs = !rt.tabs || rt.tabs.length === 0;
    if (noTabs && !rt.current && !rt.lastUrl && now - (rt.lastUsed || 0) > DEAD_ROOM_MS) {
      rooms.delete(key);
      log('reaped dead room entry', key, '(no tabs / no lastUrl, idle', Math.round((now - (rt.lastUsed || 0)) / 1000) + 's)');
    }
  }
}, Math.min(DEAD_ROOM_MS, 300000)); // check at least every 5 min

server.listen(PORT, '127.0.0.1', () => log(`listening ${PORT}, upstream ${UPSTREAM}, cdp ${CDP_URL}, maxTabs ${MAX_ROOM_TABS}, reaper ${REAPER_MS}ms`));
