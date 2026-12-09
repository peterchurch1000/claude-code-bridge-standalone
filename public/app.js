/* Claude Code Bridge — Chat UI */
(function () {
  'use strict';

  const $ = id => document.getElementById(id);

  const messagesEl      = $('messages');

  // ── Chat search: highlight + step through matches in this session, plus a
  //    global search panel listing matches in every other session ────────────
  (function initChatSearch(){
    const btnSearch = $('btn-search');
    const bar       = $('msg-search-bar');
    const input     = $('msg-search-input');
    const countEl   = $('msg-search-count');
    const closeBtn  = $('msg-search-close');
    const prevBtn   = $('msg-search-prev');
    const nextBtn   = $('msg-search-next');
    const resultsEl = $('msg-search-results');
    if (!btnSearch || !bar || !input) return;

    let marks = [];   // <mark> nodes for the current query, in document order
    let curIdx = -1;

    function clearMarks(){
      messagesEl.querySelectorAll('mark.search-mark').forEach(m => {
        const t = document.createTextNode(m.textContent);
        m.parentNode.replaceChild(t, m);
      });
      messagesEl.querySelectorAll('.msg, .msg-tool').forEach(el => el.normalize());
      marks = []; curIdx = -1;
    }
    function wrapNode(node, lc){
      const text = node.nodeValue, low = text.toLowerCase();
      let idx = low.indexOf(lc), last = 0;
      if (idx === -1) return;
      const frag = document.createDocumentFragment();
      while (idx !== -1){
        if (idx > last) frag.appendChild(document.createTextNode(text.slice(last, idx)));
        const m = document.createElement('mark');
        m.className = 'search-mark';
        m.textContent = text.slice(idx, idx + lc.length);
        frag.appendChild(m); marks.push(m);
        last = idx + lc.length; idx = low.indexOf(lc, last);
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
    function updateCount(){
      if (!countEl) return;
      countEl.textContent = marks.length ? (curIdx + 1) + ' / ' + marks.length : 'No matches here';
    }
    function setActive(i){
      if (!marks.length){ updateCount(); return; }
      marks.forEach(m => m.classList.remove('search-mark-active'));
      curIdx = (i + marks.length) % marks.length;
      const m = marks[curIdx];
      m.classList.add('search-mark-active');
      m.scrollIntoView({ block: 'center', behavior: 'smooth' });
      updateCount();
    }
    function _msgHasTerm(m, lc){
      if (!m) return false;
      if (m.type === 'tool') return String(m.toolName||'').toLowerCase().includes(lc)
        || String(m.result==null?'':m.result).toLowerCase().includes(lc)
        || (m.args ? JSON.stringify(m.args).toLowerCase().includes(lc) : false);
      return String(m.text||'').toLowerCase().includes(lc);
    }
    // Reveal older (not-yet-rendered) messages containing the term so their matches
    // highlight too — fixes global-result clicks showing "No matches here" when the
    // hits live in messages beyond the initial render window.
    function revealOlderContaining(lc){
      try {
        let guard = 0;
        while (typeof _pendingOlder !== 'undefined' && _pendingOlder.length
               && typeof loadOlder === 'function'
               && guard++ < 1000 && _pendingOlder.some(m => _msgHasTerm(m, lc))) {
          loadOlder();
        }
      } catch (_) {}
    }
    function runSearch(q){
      clearMarks();
      q = (q || '').trim();
      if (!q){ if (countEl) countEl.textContent = ''; return; }
      const lc = q.toLowerCase();
      const doWrap = () => {
        const walker = document.createTreeWalker(messagesEl, NodeFilter.SHOW_TEXT, {
          acceptNode(n){ return (n.nodeValue && n.nodeValue.toLowerCase().includes(lc)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT; }
        });
        const nodes = []; let n; while ((n = walker.nextNode())) nodes.push(n);
        for (const node of nodes) wrapNode(node, lc);
      };
      doWrap();
      if (!marks.length && typeof _pendingOlder !== 'undefined' && _pendingOlder.some(m => _msgHasTerm(m, lc))) {
        revealOlderContaining(lc);
        clearMarks();
        doWrap();
      }
      if (marks.length) setActive(0); else updateCount();
    }

    // Global search across every stored session (server scans transcripts).
    let globalTimer = null;
    let _globalAbort = null;
    function clearGlobal(){ if (resultsEl){ resultsEl.innerHTML=''; resultsEl.classList.add('hidden'); } }
    function fmtTime(ms){ try { return ms ? new Date(ms).toLocaleDateString(undefined,{month:'short',day:'numeric'}) : ''; } catch { return ''; } }
    async function runGlobal(q){
      if (!resultsEl) return;
      q = (q || '').trim();
      if (q.length < 2) { clearGlobal(); return; }
      if (_globalAbort) { try { _globalAbort.abort(); } catch (_) {} }
      _globalAbort = new AbortController();
      const _sig = _globalAbort.signal;
      let data;
      try {
        const r = await fetch(API_BASE + '/search?q=' + encodeURIComponent(q), { cache:'no-store', signal:_sig });
        data = await r.json();
      } catch (e) { if (e && e.name === 'AbortError') return; clearGlobal(); return; }
      if (_sig.aborted) return;
      const results = (data.results || []).filter(s => s.id !== currentSessionId);
      resultsEl.innerHTML = '';
      if (!results.length) { clearGlobal(); return; }
      const head = document.createElement('div');
      head.className = 'gsearch-head';
      head.textContent = 'Other sessions (' + results.length + ')';
      resultsEl.appendChild(head);
      for (const s of results) {
        const row = document.createElement('button');
        row.className = 'gsearch-row';
        const title = document.createElement('div');
        title.className = 'gsearch-title';
        title.appendChild(document.createTextNode(s.name || s.preview || '(session)'));
        const meta = document.createElement('span');
        meta.className = 'gsearch-meta';
        meta.textContent = s.hits + (s.hits === 1 ? ' hit · ' : ' hits · ') + fmtTime(s.updatedAt);
        title.appendChild(meta);
        const snip = document.createElement('div');
        snip.className = 'gsearch-snippet';
        snip.textContent = s.snippet || '';
        row.appendChild(title); row.appendChild(snip);
        row.onclick = async () => {
          await switchToSession(s.id);
          bar.classList.remove('hidden');
          btnSearch.classList.add('active');
          input.value = q;
          clearGlobal();
          setTimeout(async () => {
            for (let i=0;i<40 && (typeof _restoring !== 'undefined' && _restoring); i++) await new Promise(r=>setTimeout(r,50));
            runSearch(q);
          }, 80);
          input.focus();
        };
        resultsEl.appendChild(row);
      }
      resultsEl.classList.remove('hidden');
    }

    function closeSearch(){ bar.classList.add('hidden'); btnSearch.classList.remove('active'); clearMarks(); if (countEl) countEl.textContent=''; clearGlobal(); input.value=''; }
    btnSearch.addEventListener('click', (e) => {
      e.stopPropagation();
      const hidden = bar.classList.toggle('hidden');
      btnSearch.classList.toggle('active', !hidden);
      if (!hidden) { input.focus(); } else { clearMarks(); if (countEl) countEl.textContent=''; clearGlobal(); }
    });
    input.addEventListener('input', () => {
      runSearch(input.value);
      if (globalTimer) clearTimeout(globalTimer);
      globalTimer = setTimeout(() => runGlobal(input.value), 250);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeSearch(); return; }
      if (e.key === 'Enter') { e.preventDefault(); setActive(curIdx + (e.shiftKey ? -1 : 1)); }
    });
    if (prevBtn) prevBtn.addEventListener('click', (e) => { e.preventDefault(); setActive(curIdx - 1); });
    if (nextBtn) nextBtn.addEventListener('click', (e) => { e.preventDefault(); setActive(curIdx + 1); });
    if (closeBtn) closeBtn.addEventListener('click', closeSearch);
  })();

  const inputEl         = $('chat-input');
  const btnSend         = $('btn-send');
  const btnAttach       = $('btn-attach');
  const fileInput       = $('file-input');
  const attachBar       = $('attach-bar');

  const btnMenu         = $('btn-menu');
  const btnLogout       = $('btn-logout');
  const sessionDropdown = $('session-dropdown');
  const sessionList     = $('session-list');
  const statusBar       = $('status-bar');
  const statusText      = $('status-text');
  const busySpin        = $('busy-spin');
  let   activityEl      = null;  // turn-scoped activity/intent row
  const vncFrame        = $('vnc-frame');
  const cdotWs     = $('cdot-ws');
  const cdotVnc    = $('cdot-vnc');
  const cdotMcp    = $('cdot-mcp');
  const cbtnWs     = $('cbtn-ws');
  const cbtnVnc    = $('cbtn-vnc');
  const cbtnMcp    = $('cbtn-mcp');
  const connTime   = $('conn-time');

  // ── Status dot helpers ─────────────────────────────────────────────────────
  function _setDot(el, state) { if (el) el.className = `cdot cdot-${state}`; }
  // Each refresh button (Chat / Browser / MCP) is shown ONLY when that element is
  // disconnected or errored; hidden while connecting/connected. The dot also drives
  // the automatic reconnect scheduling on error/disconnect.
  const isDown = (s) => s === 'disconnected' || s === 'error';
  function setWsDot(s) {
    _setDot(cdotWs, s);
    if (cbtnWs) cbtnWs.classList.toggle('hidden', !isDown(s));
  }
  // The manual refresh button shows whenever the browser display isn't healthy —
  // disconnected, error, OR mid auto-reconnect ('reconnecting') — so the user always
  // has an escape hatch when the automatic reconnect can't recover on its own
  // (common after a mobile tab is backgrounded and the socket quietly dies).
  // Previously it only showed for disconnected/error, but scheduleVncReconnect()
  // flips straight to 'reconnecting' in the same tick, so the button never stayed up.
  const vncNeedsBtn = (s) => s === 'disconnected' || s === 'error' || s === 'reconnecting';
  function setVncDot(s) {
    _setDot(cdotVnc, s);
    if (cdotVnc) cdotVnc.title = s === 'waiting' ? 'Browser idle — not requested' : 'Browser / noVNC';
    if (cbtnVnc) cbtnVnc.classList.toggle('hidden', !vncNeedsBtn(s));
    if (isDown(s)) {
      scheduleVncReconnect();
    } else if (s !== 'reconnecting') {
      // 'reconnecting' must keep its pending timer + attempt count (backoff);
      // only a healthy state (connected/connecting) clears them.
      clearTimeout(vncReconnectTimer);
      vncReconnectAttempt = 0;
    }
  }
  function setMcpDot(s) {
    _setDot(cdotMcp, s);
    if (cbtnMcp) cbtnMcp.classList.toggle('hidden', !isDown(s));
    if (isDown(s)) {
      scheduleMcpReconnect();
    } else {
      clearTimeout(mcpReconnectTimer);
      mcpReconnectAttempt = 0;
    }
  }

  // Uptime clock in conn-bar
  let connectedAt = null;
  function startConnTime() { connectedAt = Date.now(); }
  function tickConnTime() {
    if (!connectedAt || !connTime) return;
    const s = Math.floor((Date.now() - connectedAt) / 1000);
    connTime.textContent = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m`;
  }
  setInterval(tickConnTime, 5000);

  // ── Set noVNC iframe src from server config ────────────────────────────────
  const novncBase = (window.BRIDGE_CONFIG?.novncUrl || '').replace(/\/$/, '');
  const API_BASE = (window.BRIDGE_CONFIG?.basePath || '').replace(/\/$/, '');
  // Per-room browsers: each room shows its OWN browser in the panel. The iframe src
  // carries ?room=<key>; on room switch we reload it so the panel follows the room.
  // When the server flag is off, _PRB is false and behaviour is identical to before.
  const _PRB = !!(window.BRIDGE_CONFIG && window.BRIDGE_CONFIG.perRoomBrowsers);
  // Per-room live viewer (task 190): when the server flag is on, the pane loads the
  // CDP-screencast canvas client instead of noVNC — one live window per room.
  const _RV = !!(window.BRIDGE_CONFIG && window.BRIDGE_CONFIG.roomViewer);
  function vncSrcFor(room) {
    if (_RV) return `${API_BASE}/room-view-client.html?v=12&room=` + encodeURIComponent(room || 'default');
    return `${API_BASE}/vnc_clean.html?v=4` + (_PRB && room ? '&room=' + encodeURIComponent(room) : '');
  }
  function setVncRoom(room) {
    const s = vncSrcFor(room);
    if (vncFrame.src.replace(location.origin, '') !== s.replace(location.origin, '')) vncFrame.src = s;
  }
  vncFrame.src = vncSrcFor(null);   // room-aware src re-applied once currentRoomId is known

  // ── Live-browser zoom (slider) + pan (one-finger) — mobile ──────────────────
  // Interaction model on touch devices:
  //   • SLIDER            → zoom 100–500%.
  //   • ONE finger, tap   → forwarded to noVNC as a mouse click.
  //   • ONE finger, drag  → pan the zoomed view.
  const browserPanel = $('browser-panel');
  const zoomSlider   = $('zoom-slider');
  const zoomPct      = $('zoom-pct');
  let gZoom = 1, gTx = 0, gTy = 0;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function applyView() {
    vncFrame.style.transformOrigin = '0 0';
    vncFrame.style.width  = (gZoom * 100) + '%';
    vncFrame.style.height = (gZoom * 100) + '%';
    vncFrame.style.transform = `translate(${gTx}px, ${gTy}px)`;
  }
  function clampPan() {
    const Wp = browserPanel.clientWidth, Hp = browserPanel.clientHeight;
    gTx = clamp(gTx, Wp - gZoom * Wp, 0);
    gTy = clamp(gTy, Hp - gZoom * Hp, 0);
  }

  // ── Slider zoom, anchored on the pane centre ──
  function zoomTo(z) {
    const Wp = browserPanel.clientWidth, Hp = browserPanel.clientHeight;
    const fx = (Wp / 2 - gTx) / (gZoom * Wp);
    const fy = (Hp / 2 - gTy) / (gZoom * Hp);
    gZoom = z;
    gTx = Wp / 2 - fx * (z * Wp);
    gTy = Hp / 2 - fy * (z * Hp);
    clampPan();
    applyView();
  }
  // Single entry point so the slider and the −/+ steppers stay in sync.
  const ZMIN = 100, ZMAX = 500, ZSTEP = 20;
  function setZoomPct(pct) {
    pct = clamp(Math.round(pct), ZMIN, ZMAX);
    if (zoomSlider) zoomSlider.value = pct;
    if (zoomPct) zoomPct.textContent = pct + '%';
    zoomTo(pct / 100);
  }
  if (zoomSlider) {
    zoomSlider.addEventListener('input', (e) => {
      setZoomPct(parseInt(e.target.value, 10) || 100);
    });
  }
  // −/+ steppers: reach 500% without having to drag the thumb the full width.
  const zoomOutBtn = $('zoom-out'), zoomInBtn = $('zoom-in');
  if (zoomOutBtn) zoomOutBtn.addEventListener('click', (e) => {
    e.preventDefault();
    setZoomPct((parseInt(zoomSlider && zoomSlider.value, 10) || 100) - ZSTEP);
  });
  if (zoomInBtn) zoomInBtn.addEventListener('click', (e) => {
    e.preventDefault();
    setZoomPct((parseInt(zoomSlider && zoomSlider.value, 10) || 100) + ZSTEP);
  });

  // ── Two-finger pan ──  (ROLLED BACK to the original working behaviour)
  //   • ONE finger  → falls through untouched to noVNC = the remote mouse
  //                   (tap / click-drag inside the remote browser).
  //   • TWO fingers → captured here BEFORE noVNC sees them = pan the zoomed view.
  let gest = null;                        // active pan gesture, or null
  let panMode = false;                    // ✥ toggle: one-finger drag pans instead of moving the cursor

  // ✥ Pan-mode toggle (mobile): when ON, a single finger pans the whole zoomed
  // page (same gesture as two fingers); when OFF, one finger falls through to the
  // iframe and drives the virtual cursor. Off by default.
  const panBtn = $('pan-btn');
  const isTouchDev = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
  if (panBtn && isTouchDev) {
    panBtn.addEventListener('click', (e) => {
      e.preventDefault();
      panMode = !panMode;
      panBtn.classList.toggle('pan-on', panMode);
    });
  } else if (panBtn) {
    panBtn.style.display = 'none';        // desktop uses a real mouse
  }

  // ── Live-browser pane toggle (BROWSER_TOGGLE_V1) ────────────────────────────
  // Collapse the live-browser pane off/on in both layouts; chat fills the space.
  // State lives on <html data-browser-hidden> (seeded pre-paint by the head script).
  // The iframe stays connected (CSS display:none), so toggling is instant and lossless.
  // [ROOM_LAYOUT_V1] Persistence is per-room now and owned by the layout module below;
  // this function only moves the DOM. Its init call and click wiring live there too,
  // because both need currentRoomId, which is not declared until further down.
  const btnBrowserToggle = $('btn-browser-toggle');
  function setBrowserHidden(hidden) {
    document.documentElement.setAttribute('data-browser-hidden', hidden ? '1' : '0');
    if (btnBrowserToggle) {
      btnBrowserToggle.setAttribute('aria-expanded', hidden ? 'false' : 'true');   // false = pane hidden
      btnBrowserToggle.title = hidden ? 'Show live browser' : 'Hide live browser';
    }
    if (!hidden) {
      // Re-shown: the iframe relayouts from display:none and noVNC re-fits on its own
      // resize; nudge the same-origin frame's own window defensively (guarded).
      try { vncFrame.contentWindow.dispatchEvent(new Event('resize')); } catch (_) {}
    }
  }
  // [ROOM_LAYOUT_V1] init + click wiring live in the layout module (they need currentRoomId).

  // Centroid in stable top-window coords (the iframe's own clientX is relative
  // to a viewport that moves as we pan, so add the iframe's rect to cancel it).
  // Handles one OR two fingers so the same pan math serves both gestures.
  function centroid(e) {
    const r = vncFrame.getBoundingClientRect();
    if (e.touches.length >= 2) {
      const a = e.touches[0], b = e.touches[1];
      return { cx: r.left + (a.clientX + b.clientX) / 2,
               cy: r.top  + (a.clientY + b.clientY) / 2 };
    }
    const a = e.touches[0];
    return { cx: r.left + a.clientX, cy: r.top + a.clientY };
  }
  function startGesture(e) {
    const c = centroid(e);
    gest = { cx0: c.cx, cy0: c.cy, tx0: gTx, ty0: gTy };
    // Release any half-started one-finger mouse press inside noVNC so the first
    // finger of the gesture doesn't leave a stuck button / stray click.
    try {
      const cv = vncFrame.contentDocument && vncFrame.contentDocument.querySelector('canvas');
      if (cv) cv.dispatchEvent(new TouchEvent('touchcancel', { bubbles: true, cancelable: true }));
    } catch (_) {}
  }
  function updateGesture(e) {
    const c = centroid(e);
    gTx = gest.tx0 + (c.cx - gest.cx0);
    gTy = gest.ty0 + (c.cy - gest.cy0);
    clampPan();
    applyView();
  }

  function onTouchStart(e) {
    if (!e.isTrusted) return;                 // ignore our own synthetic cancel
    if (e.touches.length >= 2 || (panMode && e.touches.length === 1)) {
      if (!gest) startGesture(e);
      e.preventDefault(); e.stopImmediatePropagation();
    } else if (gest) {                        // stray finger mid-gesture — swallow
      e.preventDefault(); e.stopImmediatePropagation();
    }
    // one finger & pan OFF → do nothing: the iframe drives the virtual cursor.
  }
  function onTouchMove(e) {
    if (!e.isTrusted || !gest) return;        // no gesture → iframe cursor / mouse
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.touches.length >= 1) updateGesture(e);
  }
  function onTouchEnd(e) {
    if (!e.isTrusted || !gest) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.touches.length === 0) gest = null;  // all fingers up → finish pan
  }

  // Listeners live INSIDE the same-origin iframe doc (capture phase) so they
  // run before noVNC's canvas handlers; re-attach whenever the frame reloads.
  function attachGestures() {
    const doc = vncFrame.contentDocument;
    if (!doc) return;
    const opts = { capture: true, passive: false };
    doc.addEventListener('touchstart',  onTouchStart, opts);
    doc.addEventListener('touchmove',   onTouchMove,  opts);
    doc.addEventListener('touchend',    onTouchEnd,   opts);
    doc.addEventListener('touchcancel', onTouchEnd,   opts);
  }
  if (browserPanel) vncFrame.addEventListener('load', attachGestures);

  // ── Mobile soft-keyboard (touch only) ───────────────────────────────────────
  // Tapping a field in the remote can't raise the phone keyboard (the remote is
  // a <canvas>). The ⌨ button focuses a hidden editable field — which DOES raise
  // the OS keyboard — and we forward what's typed into the remote via the
  // iframe's __rfbSendKey bridge. Flow: tap the remote field (one-finger = mouse)
  // to focus it, tap ⌨, then type.
  const kbdBtn = $('kbd-btn');
  const kbdCap = $('kbd-capture');
  const isTouch = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
  if (kbdBtn && kbdCap && isTouch) {
    const XK = { Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b, Delete: 0xffff,
                 Home: 0xff50, ArrowLeft: 0xff51, ArrowUp: 0xff52,
                 ArrowRight: 0xff53, ArrowDown: 0xff54, PageUp: 0xff55,
                 PageDown: 0xff56, End: 0xff57 };
    const sendKey = (ks, down) => {
      try { vncFrame.contentWindow.__rfbSendKey(ks, down); } catch (_) {}
    };
    const sendChar = (ch) => {
      let ks;
      if (ch === '\n' || ch === '\r') ks = 0xff0d;            // Return
      else if (ch === '\t') ks = 0xff09;                       // Tab
      else { const cp = ch.codePointAt(0); ks = cp < 0x100 ? cp : 0x01000000 + cp; }
      sendKey(ks);                                             // press+release
    };

    // Diff the field against its previous value: typed chars are sent forward,
    // deletions become Backspaces. This also handles autocorrect (it rewrites
    // the tail, which diffs cleanly to backspaces + retype).
    let prev = '';
    kbdCap.addEventListener('input', () => {
      const cur = kbdCap.value;
      let i = 0;
      const m = Math.min(prev.length, cur.length);
      while (i < m && prev[i] === cur[i]) i++;
      for (let k = prev.length - 1; k >= i; k--) sendKey(0xff08);   // Backspace
      for (let k = i; k < cur.length; k++) sendChar(cur[k]);
      prev = cur;
      if (cur.length > 2000) { kbdCap.value = ''; prev = ''; }      // cap growth
    });
    // Non-text keys that don't fire 'input' (Enter handled here to avoid a stray
    // newline; Backspace is left to the input-diff above to avoid double-send).
    kbdCap.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace') return;
      const ks = XK[e.key];
      if (ks) { e.preventDefault(); sendKey(ks); }
    });

    let kbdLocked = false;
    kbdBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (kbdLocked) {
        kbdLocked = false;
        kbdCap.blur();
      } else {
        kbdLocked = true;
        prev = ''; kbdCap.value = '';
        // Blur anything else first so iOS doesn't get confused about which input is active.
        if (document.activeElement && document.activeElement !== kbdCap) {
          document.activeElement.blur();
        }
        kbdCap.focus({ preventScroll: true });
      }
    });
    kbdCap.addEventListener('focus', () => kbdBtn.classList.add('kbd-on'));
    kbdCap.addEventListener('blur', () => {
      kbdBtn.classList.remove('kbd-on');
      // If lock is still on, something stole focus (layout shift, tap elsewhere) — grab it back.
      if (kbdLocked) {
        setTimeout(() => {
          if (kbdLocked) kbdCap.focus({ preventScroll: true });
        }, 50);
      }
    });
  } else if (kbdBtn) {
    kbdBtn.style.display = 'none';   // desktop: physical keyboard goes via canvas
  }

  // ── State ──────────────────────────────────────────────────────────────────
  let ws = null;
  let wsReconnectAttempt = 0;
  let wsReconnectTimer   = null;
  let vncReconnectAttempt = 0;
  let vncReconnectTimer  = null;
  let mcpReconnectAttempt = 0;
  let mcpReconnectTimer  = null;
  let keepaliveInterval  = null;
  let busy = false;
  // Client stall-watchdog: 'lastStreamAt' is the last time a live turn produced
  // output; if we're busy but silent past STALL_MS with the socket up, we probe
  // the server for the room's real state and self-recover a missed 'done'.
  let lastStreamAt = 0;
  let stallTimer   = null;
  const STALL_MS   = 45_000;
  let currentAssistantEl   = null;
  let currentAssistantText = '';
  let lastToolEl = null;
  let hasConnectedBefore = false;
  let contextBanner = null;

  // ── Chat persistence (server-side SQLite) ─────────────────────────────────
  // A pinned room (?room=NAME in the URL) binds THIS tab to a stable room that
  // is independent of the Claude session: resets don't unhook it, and different
  // tabs (even in the same profile) never cross over. Two tabs sharing ?room=
  // mirror each other.
  const _sanitizeRoom = (v) => (v && v.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60)) || null;
  // [ROOMLINK_V1] Accept the room id from the query OR the fragment. The fragment is a
  // redundant copy written by setRoomUrl(): it survives a query-stripping redirect
  // because it never leaves the browser.
  const _rawRoomQuery = new URLSearchParams(location.search).get('room');
  let _rawRoomHash = null;
  try { _rawRoomHash = new URLSearchParams((location.hash || '').replace(/^#/, '')).get('room'); } catch (e) {}
  const _rawRoom = _rawRoomQuery || _rawRoomHash;
  let PINNED_ROOM = _sanitizeRoom(_rawRoom);
  // [ROOMLINK_V1] Per-room inbound-link intent: the sanitized room id THIS page load was
  // asked to open. Scopes the "room not found" banner to exactly that id; cleared once it
  // resolves or on any user-driven room switch. roomServerConfirmed gates Copy-link and is
  // reset on every room transition, set true only when the server confirms THIS room.
  // [ROOMLINK_SELFDRAFT_V1] A draft-<clientId>-… id embedding THIS browser's own clientId is a
  // blank room this profile opened for itself (e.g. the "New room in a new tab" pop-out), NOT a
  // shared inbound link, so it must not raise the "never started" banner. A draft id only ever
  // appears in the URL while unstarted (the first reply promotes the room to a real session id),
  // so a self-owned draft is always legitimately blank; foreign drafts (a different embedded
  // clientId) keep the honest warning.
  const _selfDraftClientId = (() => { try { return localStorage.getItem('bridge_client_id') || ''; } catch (e) { return ''; } })();
  const _isSelfDraft = (id) => !!id && !!_selfDraftClientId && String(id).startsWith('draft-' + _selfDraftClientId + '-');
  let pendingLinkRoomId = _isSelfDraft(PINNED_ROOM) ? null : PINNED_ROOM;
  let roomServerConfirmed = false;
  let _copyLinkBtn = null;
  let _linkTaskBtn = null, _roomTaskChip = null;   // [ROOMTASK_BTN_V1] room-side task-link button + chip
  let _roomUnresolvedBanner = null;
  // Session id namespaced per pinned room so rooms in one profile stay independent.
  let SESSION_KEY  = 'bridge_session_id' + (PINNED_ROOM ? '::' + PINNED_ROOM : '');
  // Stable per-browser id so the bridge can reattach a live Claude turn after a
  // disconnect (refresh / network blip) instead of killing it. Distinct from the
  // Claude session id; survives session resets.
  const CLIENT_KEY = 'bridge_client_id';
  let clientId = localStorage.getItem(CLIENT_KEY);
  if (!clientId) {
    clientId = 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(CLIENT_KEY, clientId);
  }
  let currentSessionId     = localStorage.getItem(SESSION_KEY) || null;
  // Room id = which conversation THIS device drives. Equals the Claude session id
  // once known; a per-device 'draft-…' id before the first reply. Two devices with
  // the same room id mirror; different room ids run independently.
  const ROOM_KEY = 'bridge_room_id';
  const newDraftRoomId = () => 'draft-' + clientId + '-' + Math.random().toString(36).slice(2, 8);
  let currentRoomId = PINNED_ROOM || currentSessionId || localStorage.getItem(ROOM_KEY) || newDraftRoomId();
  let roomEpoch = 0;   // bumps on every room change; guards async history repaints
  if (!PINNED_ROOM) localStorage.setItem(ROOM_KEY, currentRoomId);
  // [ROOMLINK_V1] Eager URL reflection (display-only; PINNED_ROOM unchanged): make the
  // address bar always name the current room — including a fresh draft — so copying it
  // can never yield a BARE url that silently opens a different room on another device.
  try { setRoomUrl(currentRoomId); } catch (e) {}
  try { setTimeout(() => applyRoomBg(currentRoomId), 0); } catch {}
  // [ENGINE_GLOBAL_ONLY_V1] Engine model: ONE global engine (the server's ~/.claude/engine
  // marker) that EVERY room runs on. The titlebar selector sets it; there are no per-room
  // pins any more, so the old `bridge_engine_override::<room>` keys are swept on load —
  // leaving them would let a stale key contradict what the selector shows.
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.indexOf('bridge_engine_override::') === 0) localStorage.removeItem(k);
    }
  } catch (e) {}

  // ── Per-room background colour ─────────────────────────────────────────────
  const ROOMBG_KEY = rid => 'ccb-roombg::' + (rid || currentRoomId);
  // [ROOMBG_SYNC_V1] Server (/roombg/rooms) is the source of truth so a room's colour follows the
  // user across browser profiles/devices. localStorage is only a fast first-paint cache used UNTIL
  // hydration completes; once roomBgCache is an object it is authoritative and a missing key means
  // "no colour" even if a stale local key survives. Outgoing writes are serialized per-browser via
  // _roombgWriteChain so this browser's own selections reach the server in click order; each op
  // catches so one failure can't wedge the chain. _roombgPending gates hydration so an in-flight
  // GET can't overwrite optimistic local state.
  let roomBgCache = null;
  let _roombgPending = 0;
  let _roombgWriteChain = Promise.resolve();
  function getRoomBg(rid) {
    const id = rid || currentRoomId;
    if (roomBgCache) return roomBgCache[id] || '';
    try { return localStorage.getItem(ROOMBG_KEY(id)) || ''; } catch { return ''; }
  }
  function setRoomBg(color, rid) {
    const id = rid || currentRoomId;
    try { const k = ROOMBG_KEY(id); if (color) localStorage.setItem(k, color); else localStorage.removeItem(k); } catch {}
    if (roomBgCache) { if (color) roomBgCache[id] = color; else delete roomBgCache[id]; }
    _roombgPending++;
    _roombgWriteChain = _roombgWriteChain
      .then(() => fetch(`${API_BASE}/roombg/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomId: id, color: color || '' }) }).catch(() => {}))
      .then(() => { _roombgPending = Math.max(0, _roombgPending - 1); }, () => { _roombgPending = Math.max(0, _roombgPending - 1); });
  }
  function loadRoomBgs() {
    if (_roombgPending > 0) return Promise.resolve();
    return fetch(`${API_BASE}/roombg/rooms`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(map => {
        if (!map || typeof map !== 'object' || Array.isArray(map)) return;
        if (_roombgPending > 0) return;
        roomBgCache = map;
        try {
          for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k && k.indexOf('ccb-roombg::') === 0) localStorage.removeItem(k); }
          Object.keys(map).forEach(id => { try { if (map[id]) localStorage.setItem(ROOMBG_KEY(id), map[id]); } catch {} });
        } catch {}
        try { applyRoomBg(currentRoomId); } catch {}
        try { if (typeof loadSessions === 'function') loadSessions(); } catch {}
      })
      .catch(() => {});
  }
  function applyRoomBg(rid) {
    const c = getRoomBg(rid || currentRoomId);
    if (c) document.documentElement.style.setProperty('--room-bg', c);
    else document.documentElement.style.removeProperty('--room-bg');
    try { const f = document.getElementById('vnc-frame'); f && f.contentWindow && f.contentWindow.postMessage({ type: 'ccb-room-bg', color: c || '' }, '*'); } catch {}
  }
  window.addEventListener('message', e => { if (e && e.data && e.data.type === 'ccb-room-bg-req') applyRoomBg(currentRoomId); });
  // ── [ROOM_LAYOUT_V1] Per-room pane layout (stored per browser) ──────────────
  // One blob per room: { b: browser pane hidden 1/0, t: tasks pane open 1/0,
  // cw/tw: unclamped chat/tasks width preference in px, ts: last write }.
  // A room with no entry gets the defaults: browser open, tasks closed, CSS widths.
  // applyLayout() is the SINGLE restore path and always writes EVERY slot — setting or
  // explicitly CLEARING — so one room's state can never leak into the next. It never writes
  // back to storage, so entering a room cannot overwrite that room's saved state.
  // The pre-paint seed in index.html writes these same class/inline-style slots, so there is
  // exactly one representation of the layout and nothing to keep in sync.
  const LAYOUT_KEY = rid => 'ccb-layout::' + rid;
  const LAYOUT_MOBILE_BP = 820;   // matches the stacked-layout media query in style.css
  const MAX_LAYOUTS = 300;        // rooms accumulate; keep the newest N by write stamp
  const clampChatW  = px => Math.max(200, Math.min(px, Math.round(window.innerWidth * 0.90)));
  const clampTasksW = px => Math.max(300, Math.min(px, Math.round(window.innerWidth * 0.7)));
  function readLayout(rid) {
    let o = null;
    try { o = JSON.parse(localStorage.getItem(LAYOUT_KEY(rid || currentRoomId)) || '{}'); } catch {}
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  }
  function writeLayout(patch, rid) {
    const id = rid || currentRoomId;
    if (!id) return;
    try { localStorage.setItem(LAYOUT_KEY(id), JSON.stringify(Object.assign(readLayout(id), patch, { ts: Date.now() }))); } catch {}
    pruneLayouts();
  }
  function pruneLayouts() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf('ccb-layout::') === 0) keys.push(k);
      }
      if (keys.length <= MAX_LAYOUTS) return;
      keys.map(k => { let ts = 0; try { ts = (JSON.parse(localStorage.getItem(k) || '{}') || {}).ts || 0; } catch {} return { k, ts }; })
          .sort((a, b) => a.ts - b.ts)
          .slice(0, keys.length - MAX_LAYOUTS)
          .forEach(e => { try { localStorage.removeItem(e.k); } catch {} });
    } catch {}
  }
  // Carry a draft room's layout across the draft -> session-id promotion, exactly as the
  // engine override / room colour / conference flag are carried (see the session_id handler).
  function migrateLayout(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    try {
      const raw = localStorage.getItem(LAYOUT_KEY(oldId));
      if (raw == null) return;
      localStorage.setItem(LAYOUT_KEY(newId), raw);
      localStorage.removeItem(LAYOUT_KEY(oldId));
    } catch {}
  }
  // [ROOM_LAYOUT_INHERIT_V1] A newly spawned room copies the CURRENT room's colour + pane
  // layout so it opens looking identical to the room it was spawned from; thereafter each room
  // is fully independent (all writes are per-room). A source room with no saved record is at
  // defaults, and the new (also recordless) room renders those same defaults, so there is
  // nothing to copy in that case. Writing re-stamps ts so the fresh room isn't pruned early.
  function seedAppearanceFrom(srcId, newId) {
    if (!srcId || !newId || srcId === newId) return;
    try { const L = readLayout(srcId); if (L && Object.keys(L).length) writeLayout(L, newId); } catch (e) {}
    try { const bg = getRoomBg(srcId); if (bg) setRoomBg(bg, newId); } catch (e) {}
  }
  // One-time adoption of the pre-V1 GLOBAL tasks width as this room's preference, so the
  // width already in use isn't silently lost on upgrade.
  function migrateLegacyTasksWidth() {
    try {
      const n = parseInt(localStorage.getItem('ccb-tasks-w'), 10);
      if (!Number.isFinite(n) || n <= 0) return;
      if (readLayout(currentRoomId).tw == null) writeLayout({ tw: n });
      localStorage.removeItem('ccb-tasks-w');
    } catch {}
  }
  // Widths only: set when the room has a saved preference AND we're on desktop; cleared to ''
  // otherwise so the CSS defaults (and the <=820px stacked layout) reassert themselves.
  function applyPaneWidths(rid) {
    const L = readLayout(rid || currentRoomId);
    const mobile = window.innerWidth <= LAYOUT_MOBILE_BP;
    const setW = (el, px, clamp) => {
      if (!el) return;
      const n = parseInt(px, 10);
      if (mobile || !Number.isFinite(n) || n <= 0) { el.style.width = ''; el.style.maxWidth = ''; return; }
      el.style.maxWidth = 'none';               // lift the CSS max-width cap, as the drag does
      el.style.width = clamp(n) + 'px';
    };
    setW(document.getElementById('chat-panel'),  L.cw, clampChatW);
    setW(document.getElementById('tasks-panel'), L.tw, clampTasksW);
  }
  // Which room's task list is currently rendered. The fetch gate keys on ROOM IDENTITY, not
  // on a closed -> open visibility transition: the pre-paint seed in index.html already applies
  // 'tasks-panel-visible', so at boot a restored-open pane never transitions and a
  // transition-only gate would leave it on its "Loading…" placeholder until the 30s poll.
  // Keying on the room also refreshes the list when moving between two rooms that both have
  // the pane open, while a resize re-run (same room) still fetches nothing.
  let _tasksLoadedForRoom = null;
  // Full restore for `rid`. Idempotent — safe to re-run on every resize.
  function applyLayout(rid) {
    const id = rid || currentRoomId;
    const L  = readLayout(id);
    const tp = document.getElementById('tasks-panel');
    const bt = document.getElementById('btn-tasks');
    setBrowserHidden(L.b === 1);
    if (tp) {
      const open = L.t === 1;
      tp.classList.toggle('tasks-panel-visible', open);
      tp.classList.toggle('tasks-panel-hidden', !open);
      if (bt) bt.classList.toggle('active', open);
      if (open && _tasksLoadedForRoom !== id && typeof loadTasks === 'function') {
        _tasksLoadedForRoom = id;
        loadTasks();
      }
    }
    applyPaneWidths(id);
  }
  // Re-clamp on viewport change, and drop/restore inline widths across the 820px breakpoint.
  window.addEventListener('resize', () => applyLayout(currentRoomId));
  if (btnBrowserToggle) {
    btnBrowserToggle.addEventListener('click', (e) => {
      e.preventDefault();
      const hide = document.documentElement.getAttribute('data-browser-hidden') !== '1';
      setBrowserHidden(hide);
      writeLayout({ b: hide ? 1 : 0 });
    });
  }

  let globalEngine = 'claude', codexEnabled = false, roomEngineSync = false;
  let pendingEngineFork = null;   // [TASK201_SWITCH_ROOM_GATE_V1] a genuine engine change forked a fresh room; awaits room_engine ack to confirm or roll back
  // [ENGINE_GLOBAL_ONLY_V1] The ACTIVE account of each engine, used for the selector's
  // "Claude (email)" labels. `available` is a CREDENTIAL fact from the server (a registered
  // login with a healthy refresh path) — never usage/quota, so an exhausted account still
  // reads as signed in. applyEngineAccounts is the ONE consumer: /accounts on load, the 30s
  // usage poll, every room_engine frame and an account switch all funnel through it.
  let engineAccts = { claude: { email: '', available: true, reason: '', count: 0, selected: 0 },
                      codex:  { email: '', available: false, reason: 'not signed in', count: 0, selected: 0 } };
  function applyEngineAccounts(sum) {
    if (!sum || typeof sum !== 'object') return;   // older server: keep the last known labels
    for (const k of ['claude', 'codex']) {
      if (sum[k] && typeof sum[k] === 'object') {
        engineAccts[k] = { name: sum[k].name || null, email: sum[k].email || '',
                           available: !!sum[k].available, reason: sum[k].reason || '',
                           count: (typeof sum[k].count === 'number' ? sum[k].count : 0),
                           selected: (typeof sum[k].selected === 'number' ? sum[k].selected : 0) };
      }
    }
    try { renderEngineOptions(); } catch (e) {}
  }
  function engineAvailable(e) { const a = engineAccts[e === 'codex' ? 'codex' : 'claude']; return !!(a && a.available); }
  // [ENGINE_AUTHORITATIVE_V1] The engine the status bar is CURRENTLY showing (server-authoritative
  // via /usage or room_engine). This exact value is sent with every chat so the server can refuse
  // to dispatch under an engine the user was not shown. currentTurnEngine = engine of the live turn.
  let displayedEngine = null;
  let currentTurnEngine = null;
  let currentTurnAccount = null;   // [ACCT_PANE_ISO_V1] account snapshot for the live turn (stamped onto its assistant row)
  try {
    const _chipStyle = document.createElement('style');
    _chipStyle.textContent = '.msg-assistant[data-engine]::before{content:"";display:block;width:max-content;font-size:10px;font-weight:600;opacity:.6;margin:0 0 4px;padding:1px 6px;border-radius:4px;letter-spacing:.02em}'
      + '.msg-assistant[data-engine="claude"]::before{content:"🟦 Claude";background:rgba(80,120,255,.16)}'
      + '.msg-assistant[data-engine="codex"]::before{content:"🟩 Codex";background:rgba(80,200,120,.16)}'
      + '.msg-assistant[data-engine="claude"][data-account]::before{content:"🟦 Claude · " attr(data-account);background:rgba(80,120,255,.16)}'
      + '.msg-assistant[data-engine="codex"][data-account]::before{content:"🟩 Codex · " attr(data-account);background:rgba(80,200,120,.16)}';
    document.head.appendChild(_chipStyle);
  } catch (e) {}

  // ── [CONFERENCE_V1] client-side conference rendering + controls ──────────────
  let confStreamEngine = null;        // engine whose turn is currently streaming
  let confState = null;               // last known conference state for the current room
  let activeConf = false;             // true while the conference is actively orchestrating
  let confUsage = { claude: null, codex: null };   // [CONF_USAGE_PANEL_V1] per-engine 5h usage % for the conference status panel
  let _confUsageKicked = false;                     // [CONF_USAGE_PANEL_V1] one-shot first-paint poll guard
  // [CONF_USAGE_PANEL_V1] Resolve each engine's active/selected account from a /accounts response and
  // cache its 5-hour usage %, then repaint the banner. engineAccts is refreshed from the same
  // poll before this runs, so account resolution uses current selection metadata.
  function deriveConfUsage(d) {
    if (!d || !Array.isArray(d.accounts)) return;
    const claudeEmail = ((engineAccts.claude || {}).email) || d.active || '';
    const codexEmail  = (engineAccts.codex || {}).email || '';
    const cAcct = d.accounts.find(a => a.type !== 'codex' && a.email && a.email === claudeEmail)
               || d.accounts.find(a => a.type !== 'codex' && a.email && a.email === d.active);
    const xAcct = (codexEmail && d.accounts.find(a => a.type === 'codex' && a.email === codexEmail))
               || d.accounts.find(a => a.type === 'codex' && a.active);
    confUsage = { claude: cAcct ? acctUsagePct(cAcct.usage) : null,
                  codex:  xAcct ? acctUsagePct(xAcct.usage) : null };
    try { renderConfBanner(); } catch (e) {}
  }
  // [CONF_USAGE_PANEL_V1] Paint the two usage clusters flanking the banner: Codex/review left, Claude/lead
  // right. Hidden unless a conference is running/paused. Compact 5h-only, coloured via usageColor.
  function paintConfUsage(b) {
    const active = !!(confState && (confState.status === 'running' || confState.status === 'paused'));
    const L = b.querySelector('#conf-usage-left');    // Codex / review
    const R = b.querySelector('#conf-usage-right');   // Claude / lead
    const cell = (engine, pct) => {
      const s = document.createElement('span');
      const lab = document.createElement('span');
      lab.textContent = (confEngineIcon(engine) + ' ' + confEngineLabel(engine) + ' 5h ');
      const v = document.createElement('span');
      if (pct == null) { v.textContent = '\u2014'; v.style.opacity = '.6'; }
      else { v.textContent = Math.round(pct) + '%'; v.style.color = usageColor(pct); v.style.fontWeight = '600'; }
      s.appendChild(lab); s.appendChild(v); return s;
    };
    if (L) { L.style.display = active ? '' : 'none'; if (active) { L.textContent = ''; L.title = 'Codex (review) \u00B7 5-hour usage'; L.appendChild(cell('codex', confUsage.codex)); } }
    if (R) { R.style.display = active ? '' : 'none'; if (active) { R.textContent = ''; R.title = 'Claude (lead) \u00B7 5-hour usage'; R.appendChild(cell('claude', confUsage.claude)); } }
    if (active && !_confUsageKicked && confUsage.claude == null && confUsage.codex == null) {
      _confUsageKicked = true; try { pollUsage(); } catch (e) {}   // fill promptly on the first paint after a conference starts
    }
  }
  let pendingConfStart = null;        // [CONF_TASK_ASSOC_V1] held first-message payload during task-association
  let confStartGuard = false;         // armed from send until accept/cancel; blocks a competing fresh start
  let confAwaitingAck = false;        // sent; waiting for conf_started / conf_need_task
  function confUuid() { try { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12)); } catch { return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12); } }
  // ── [CONF_ROWID_V1] Stable row identity ─────────────────────────────────────
  // Every stored row carries a globally-unique id. Client-generated rows (tool/Bash,
  // ordinary bubbles) live in the "cli:" namespace and are owned by this client; the
  // conference projection owns "conf:<turnId>". The server authorizes by namespace, so
  // a cli: row can never be deleted by a conference repaint - which is what used to
  // erase the working/Bash bubbles at every turn boundary.
  let _confSeq = 0;
  function newMid() { return 'cli:' + confUuid(); }
  function confRowMid(turnId) { return 'conf:' + turnId; }
  function isConfMid(mid) { return typeof mid === 'string' && mid.indexOf('conf:') === 0; }
  // Stamp identity + conference anchoring onto a freshly-created stored row.
  function stampRow(rec, opts) {
    opts = opts || {};
    rec.mid = opts.mid || newMid();
    rec.rev = 1;
    // [BUBBLE_TS_V1] Creation instant. A replayed/restored row carries its ORIGINAL value
    // or none at all; only a genuinely new row may mint one. Absence is PERMANENT, so a
    // pre-feature row can never acquire a stamp via restore/sync/cold-rebuild.
    if (Number.isFinite(opts.ts)) rec.ts = opts.ts;
    else if (!opts.replay) rec.ts = Date.now();
    if (activeConf && confStreamTurnId && !isConfMid(rec.mid)) {
      rec.parentTurnId = confStreamTurnId;     // places the row with its turn on a cold rebuild
      rec.seq = ++_confSeq;
    }
    return rec;
  }
  function bumpRow(rec) { if (rec) rec.rev = (Number(rec.rev) || 1) + 1; return rec; }
  // The conference namespace is server-owned: never ship a local preview of it.
  function saveableRows(rows) { return (rows || []).filter(function (r) { return r && !isConfMid(r.mid); }); }

  // [CONFERENCE_HISTORY_V1] Reconcile the live preview bubble with the authoritative
  // conf_msg by STABLE turn identity (turnId from the server's confTurnId tag), not a
  // mutable global. _suppressSave stops replay/stream output being POSTed back into
  // /history; _pendingConfSync defers a sync that arrived mid-stream so it is applied
  // (never dropped) on the next 'done'.
  let confBubbleByTurn = {};
  let confDividerByTurn = {};   // turnId -> divider already drawn (survives conf_turn; reset by a renderConfSync wipe, mirroring the DOM)
  let confStreamTurnId = null;
  let _suppressSave = false;
  let _pendingConfSync = null;
  let _needResyncAfterTurn = false;   // [MOBILE_RESYNC_V1] a tagged frame arrived mid-stream; re-pull a FRESH authoritative frame at 'done' (never replay a stale snapshot)
  let _resyncInFlight = false;        // [MOBILE_RESYNC_V1] debounce request_resync until a frame lands (or 8s safety)
  function confModeKey(rid) { return 'confmode:' + (rid || currentRoomId); }
  // [ENGINE_GLOBAL_ONLY_V1] Which engine LEADS the conference armed in this room —
  // "Claude Lead Conference Room" vs "Codex Lead Conference Room". The reviewer is always
  // the other engine; the server already honours leadEngine on the starting chat message.
  function confLeadKey(rid) { return 'conflead:' + (rid || currentRoomId); }
  function confLead(rid) { try { return localStorage.getItem(confLeadKey(rid)) === 'codex' ? 'codex' : 'claude'; } catch { return 'claude'; } }
  function setConfLead(rid, engine) { try { localStorage.setItem(confLeadKey(rid), engine === 'codex' ? 'codex' : 'claude'); } catch {} }
  function confModeOn(rid) { try { return localStorage.getItem(confModeKey(rid)) === '1' || confAutoOn(rid); } catch { return false; } }   // [CONF_MODE_AUTHORITATIVE_V3]
  function setConfMode(rid, on) { try { if (on) localStorage.setItem(confModeKey(rid), '1'); else { localStorage.removeItem(confModeKey(rid)); localStorage.removeItem(confAutoKey(rid)); } } catch {} }   // [CONF_MODE_AUTHORITATIVE_V3]
  // [CONF_MODE_AUTHORITATIVE_V3] The SERVER owns conference state. A client that never
  // armed conference mode locally (a second device, or a draft room that was promoted to a
  // session id) must still send its messages as interjections, not as plain chat.
  //
  // This ADOPTED flag is deliberately a separate key from the user's explicit
  // engine-selector choice: adoption is only ever as live as the conference itself, so it
  // self-clears the moment the server reports a terminal state (stopped / superseded /
  // idle / done). Without that, Stop could never hand the room back to ordinary chat.
  function confAutoKey(rid) { return 'confauto:' + (rid || currentRoomId); }
  function confAutoOn(rid) { try { return localStorage.getItem(confAutoKey(rid)) === '1'; } catch { return false; } }
  function confAdoptMode(status, rid) {
    if (rid && rid !== currentRoomId) return;   // never touch another room's flag
    try {
      if (status === 'running' || status === 'paused') localStorage.setItem(confAutoKey(currentRoomId), '1');
      else localStorage.removeItem(confAutoKey(currentRoomId));
    } catch {}
  }
  // Carry BOTH flags across a draft->session rename, each as its own kind (an adopted flag
  // must not be promoted into a sticky explicit one).
  function confMigrateMode(oldRid, newRid) {
    try {
      if (localStorage.getItem(confModeKey(oldRid)) === '1') { localStorage.setItem(confModeKey(newRid), '1'); localStorage.removeItem(confModeKey(oldRid)); }
      if (localStorage.getItem(confAutoKey(oldRid)) === '1') { localStorage.setItem(confAutoKey(newRid), '1'); localStorage.removeItem(confAutoKey(oldRid)); }
      // [ENGINE_GLOBAL_ONLY_V1] the chosen lead travels with the room, or a promoted draft
      // would silently fall back to Claude-lead.
      const _lead = localStorage.getItem(confLeadKey(oldRid));
      if (_lead) { localStorage.setItem(confLeadKey(newRid), _lead); localStorage.removeItem(confLeadKey(oldRid)); }
    } catch {}
  }
  // [CONF_NEEDTASK_RECOVER_V1] Recovery store for a message the server refused to accept
  // (conf_need_task). Two hard rules: never write into a room other than the one the frame
  // names, and never overwrite composer text the user typed afterwards.
  function confDraftKey(rid) { return 'confdraft:' + (rid || currentRoomId); }
  function confDraftGet(rid) { try { return localStorage.getItem(confDraftKey(rid)) || ''; } catch { return ''; } }
  function confDraftSet(rid, text) { try { if (text) localStorage.setItem(confDraftKey(rid), text); else localStorage.removeItem(confDraftKey(rid)); } catch {} }
  // Entering a room offers its saved draft back — but only into an EMPTY composer.
  function confRestoreDraft(rid) {
    const t = confDraftGet(rid);
    if (!t) return;
    if (inputEl.value.trim()) { showToast('An unsent message for this room is saved as a draft', 'info'); return; }
    inputEl.value = t; confDraftSet(rid, ''); autoGrowInput();
    showToast('Restored your unsent message', 'info');
  }
  function confRecoverRejected(text, rid) {
    const t = String(text || '');
    if (!t.trim()) return;
    if (rid && rid !== currentRoomId) { confDraftSet(rid, t); return; }   // another room — hold it there, touch nothing here
    const cur = inputEl.value;
    if (!cur.trim()) {
      inputEl.value = t; autoGrowInput(); confDraftSet(rid || currentRoomId, '');
      showToast('Your message wasn\u2019t sent \u2014 restored to the box', 'warning');
      return;
    }
    if (cur.indexOf(t) !== -1) return;   // duplicate frame, or the user already has it
    confDraftSet(rid || currentRoomId, t);
    showToast('Your earlier message wasn\u2019t sent \u2014 saved as a draft for this room', 'warning');
  }
  // ── [CONF_USERROW_IDENTITY_V1] Pending-delivery ledger for conference interjections ──
  // One entry per SEND, keyed by its client-minted id (iid). The optimistic bubble is painted
  // under the id the server will give the authoritative row (conf:interject-<iid>), so the two
  // are ONE row and can never duplicate. Because a conf: row is server-owned it is never POSTed
  // to /history — so until the server acknowledges it, this ledger holds the ONLY copy of the
  // user's words. Entries are therefore never dropped by any bound: they leave only by being
  // acknowledged (resolve) or handed back to the composer (recover, exactly once).
  const CONF_PEND_MS = 10000;          // first-try acknowledgement window
  const CONF_PEND_REGRACE_MS = 8000;   // FRESH window, started when a reconnect's sync lands
  const _confPendTimers = {};
  const _confPendMem = {};             // fallback when localStorage refuses the write
  function confPendKey(rid) { return 'confpend:' + (rid || currentRoomId); }
  function confPendList(rid) {
    const k = confPendKey(rid);
    if (_confPendMem[k]) return _confPendMem[k].slice();
    try { const v = JSON.parse(localStorage.getItem(k) || '[]'); return Array.isArray(v) ? v.filter(Boolean) : []; }
    catch { return []; }
  }
  function confPendWrite(rid, list) {
    const k = confPendKey(rid);
    try {
      if (list.length) localStorage.setItem(k, JSON.stringify(list)); else localStorage.removeItem(k);
      delete _confPendMem[k];
    } catch (e) {
      // Quota / private mode: keep it in memory rather than lose the user's text.
      _confPendMem[k] = list.slice();
      showToast('Could not save your unsent message for this room \u2014 keep this tab open until it sends', 'warning');
    }
  }
  function confPendAdd(rid, entry) { const l = confPendList(rid); l.push(entry); confPendWrite(rid, l); }
  function confPendGet(rid, iid) { return confPendList(rid).find(e => e && e.iid === iid) || null; }
  function confPendDrop(rid, iid) { confPendWrite(rid, confPendList(rid).filter(e => !(e && e.iid === iid))); }
  function confPendClearTimer(rid, iid) {
    const k = confPendKey(rid) + '|' + iid;
    if (_confPendTimers[k]) { clearTimeout(_confPendTimers[k]); delete _confPendTimers[k]; }
  }
  function confPendArm(rid, iid, ms) {
    confPendClearTimer(rid, iid);
    const k = confPendKey(rid) + '|' + iid;
    _confPendTimers[k] = setTimeout(function () { delete _confPendTimers[k]; confPendRecover(rid, iid); }, ms || CONF_PEND_MS);
  }
  // Acknowledged — by the explicit ack, OR by the authoritative row arriving in a conf_sync /
  // canonical user_msg. Whichever lands first wins; a lost ack can no longer time a message out.
  function confPendResolve(rid, iid) {
    if (!iid) return false;
    const e = confPendGet(rid, iid);
    confPendClearTimer(rid, iid);
    if (!e) return false;
    confPendDrop(rid, iid);
    return true;
  }
  function confPendResolveMid(rid, mid) {
    if (typeof mid !== 'string' || mid.indexOf('conf:interject-') !== 0) return false;
    return confPendResolve(rid, mid.slice('conf:interject-'.length));
  }
  // Not delivered: take the (unsaved) optimistic row off the screen and hand the words back.
  // EXACTLY once — the entry is dropped BEFORE the composer is touched, so a reload during
  // recovery cannot restore the same text twice.
  function confPendRecover(rid, iid) {
    const e = confPendGet(rid, iid); if (!e) return false;
    confPendClearTimer(rid, iid);
    confPendDrop(rid, iid);
    const mid = 'conf:interject-' + iid;
    if (rid === currentRoomId) {
      try { const n = messagesEl.querySelector('[data-mid="' + mid + '"]'); if (n) n.remove(); } catch (_) {}
      const i = storedMsgData.findIndex(r => r && r.mid === mid);
      if (i >= 0) storedMsgData.splice(i, 1);
    }
    confRecoverRejected(e.text || '', rid);
    showToast('That message was not delivered \u2014 it is back in the box', 'warning');
    return true;
  }
  // The server's rejection frames carry no interjection id, so match on the text we sent and
  // fall back to the oldest in-flight entry for this room.
  function confPendRecoverByText(rid, text) {
    const t = String(text || '');
    const l = confPendList(rid);
    const hit = l.find(e => e && (e.text === t || e.echo === t)) || l[0];
    return hit ? confPendRecover(rid, hit.iid) : false;
  }
  function confPendSuspend() { for (const k of Object.keys(_confPendTimers)) { clearTimeout(_confPendTimers[k]); delete _confPendTimers[k]; } }
  function confPendRearm(rid, ms) { for (const e of confPendList(rid)) if (e && e.iid) confPendArm(rid, e.iid, ms); }
  // [CONF_USERROW_IDENTITY_V1] Servers are per-user and long-lived, and the bundle is shared,
  // so this client can be newer than the bridge it is talking to. Use the deterministic-row
  // path ONLY for a room whose server has advertised that it honours interjectId; against an
  // older server we fall back to exactly today's behaviour rather than to a broken hybrid.
  const _confUserRowIdent = {};
  function confIdentReady(rid) { return _confUserRowIdent[rid || currentRoomId] === true; }
  function confIdentNote(msg) { if (msg && msg.userRowIdentity) _confUserRowIdent[msg.roomId || currentRoomId] = true; }

  // false = a (re)connect has happened and the first conf_sync after it has not yet landed;
  // while false, no pending entry may be failed on age alone.
  let _confSyncGraceArmed = true;

  // [CONF_HEAL_V1] Remove ONLY a trailing, closed, JSON-parseable, schema-valid verdict
  // block, scanning backwards from the end. The old rule cut from the first delimiter to
  // the end of the message, so a turn that merely QUOTED the delimiter lost its tail —
  // that is what truncated four turns of the discussion that produced this fix. Must
  // stay identical to extractVerdict() in conf-heal.js on the server.
  var CONF_V_OPEN = '<' + '<<CONFERENCE_VERDICT';
  var CONF_V_CLOSE = 'CONFERENCE_VERDICT' + '>>>';
  var CONF_V_WORDS = { approve: 1, revise: 1, blocked: 1 };
  function confFindTrailingVerdict(s) {
    var from = s.length;
    for (;;) {
      var i = s.lastIndexOf(CONF_V_OPEN, from - 1);
      if (i === -1) return -1;
      from = i;
      if (i > 0 && s[i - 1] !== '\n') continue;                       // line-anchored
      var rest = s.slice(i + CONF_V_OPEN.length);
      var c = rest.indexOf(CONF_V_CLOSE);
      if (c === -1) continue;                                         // closed
      if (rest.slice(c + CONF_V_CLOSE.length).trim() !== '') continue; // trailing
      var j; try { j = JSON.parse(rest.slice(0, c).trim()); } catch (e) { continue; }
      if (!j || typeof j !== 'object' || Array.isArray(j)) continue;
      if (typeof j.stage !== 'string' || !CONF_V_WORDS[j.verdict]) continue;
      return i;
    }
  }
  function confStripVerdict(t) {
    var s = String(t || '');
    var i = confFindTrailingVerdict(s);
    return (i === -1 ? s : s.slice(0, i)).replace(/\s+$/, '');
  }
  function confEngineLabel(e) { return e === 'codex' ? 'Codex' : 'Claude'; }
  function confEngineIcon(e) { return e === 'codex' ? '\uD83D\uDFE9' : '\uD83D\uDFE6'; }  // 🟩 / 🟦

  function ensureConfBanner() {
    let b = $('conf-banner');
    if (b) return b;
    b = document.createElement('div');
    b.id = 'conf-banner';
    b.className = 'conf-banner';
    b.style.cssText = 'display:none;position:sticky;top:0;z-index:20;padding:8px 12px;margin:0 0 6px;border-radius:8px;background:#1f2937;color:#e5e7eb;font-size:13px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;box-shadow:0 1px 4px rgba(0,0,0,.3)';
    b.innerHTML = '<span id="conf-usage-left" class="conf-usage" style="display:none;white-space:nowrap;font-size:12px;opacity:.95"></span>' +   /* [CONF_USAGE_PANEL_V1] */
      '<span id="conf-banner-text" style="flex:1 1 auto">Conference</span>' +
      '<span id="conf-banner-task" style="display:none;padding:2px 8px;border-radius:10px;background:#374151;border:1px solid #4b5563;font-size:12px" title="Associated task"></span>' +
      '<button id="conf-btn-pause" class="conf-btn" style="cursor:pointer;padding:3px 10px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Pause</button>' +
      '<button id="conf-btn-resume" class="conf-btn" style="cursor:pointer;padding:3px 10px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb;display:none">Resume</button>' +
      '<button id="conf-btn-activate" class="conf-btn" title="[CONF_ACTIVATE_UI_V1] Restart the bridge to load the verified fix, then auto-resume verification against the live code" style="cursor:pointer;padding:3px 10px;border-radius:6px;border:1px solid #065f46;background:#047857;color:#d1fae5;display:none">\u23FB Restart &amp; activate</button>' +
      '<button id="conf-btn-stop" class="conf-btn" style="cursor:pointer;padding:3px 10px;border-radius:6px;border:1px solid #7f1d1d;background:#991b1b;color:#fee2e2">Stop</button>' +
      '<span id="conf-usage-right" class="conf-usage" style="display:none;white-space:nowrap;font-size:12px;opacity:.95"></span>';   /* [CONF_USAGE_PANEL_V1] */
    if (messagesEl && messagesEl.parentNode) messagesEl.parentNode.insertBefore(b, messagesEl);
    else document.body.appendChild(b);
    b.querySelector('#conf-btn-pause').onclick = () => { try { ws.send(JSON.stringify({ type: 'conf_pause' })); } catch {} };
    b.querySelector('#conf-btn-resume').onclick = () => { try { ws.send(JSON.stringify({ type: 'conf_resume' })); } catch {} };
    b.querySelector('#conf-btn-stop').onclick = () => { try { ws.send(JSON.stringify({ type: 'conf_stop' })); } catch {} };
    b.querySelector('#conf-btn-activate').onclick = () => {   // [CONF_ACTIVATE_UI_V1]
      if (!confirm('Restart the bridge now to activate the verified build? The conference will pause and auto-resume verification against the live code after ~3s.')) return;
      try { ws.send(JSON.stringify({ type: 'conf_activate' })); } catch {}
    };
    return b;
  }
  function renderConfBanner() {
    const b = ensureConfBanner();
    const c = confState;
    paintConfUsage(b);   // [CONF_USAGE_PANEL_V1]
    if (!c || c.status === 'stopped' || c.status === 'done' || c.status === 'idle') {
      if (c && (c.status === 'done' || c.status === 'stopped')) {
        b.style.display = '';
        b.querySelector('#conf-banner-text').textContent = c.status === 'done' ? '\u2705 Conference complete' : '\u23F9 Conference stopped';
        b.querySelector('#conf-btn-pause').style.display = 'none';
        b.querySelector('#conf-btn-resume').style.display = 'none';
        b.querySelector('#conf-btn-stop').style.display = 'none';
        b.querySelector('#conf-btn-activate') && (b.querySelector('#conf-btn-activate').style.display = 'none');   // [CONF_ACTIVATE_UI_V1]
      } else { b.style.display = 'none'; }
      return;
    }
    b.style.display = '';
    const lead = confEngineLabel(c.leadEngine), rev = confEngineLabel(c.reviewEngine);
    /* [CONFERENCE_V2] */ const who = c.subphase === 'review' ? (rev + ' reviewing') : c.subphase === 'final' ? (lead + ' finalising') : (lead + ' working');
    const stageTxt = c.stageLabel || c.stage || '';
    let txt = '\uD83E\uDD1D Conference \u00B7 ' + stageTxt + ' \u00B7 round ' + (c.round || 1) + '/' + (c.maxRounds || 4) + ' \u00B7 ' + who + (c.restriction && c.restriction !== 'write' ? ' \u00B7 \uD83D\uDD12 read-only' : '');
    if (c.status === 'paused') txt = '\u23F8 Paused' + (c.reason ? (' \u2014 ' + c.reason) : '') + ' \u00B7 round ' + (c.round || 1) + '/' + (c.maxRounds || 4);
    b.querySelector('#conf-banner-text').textContent = txt;
    const _tc = b.querySelector('#conf-banner-task');
    if (_tc) { if (c.task && (c.task.id || c.task.file)) { _tc.textContent = '\uD83D\uDDC2 task-' + (c.task.id || ''); _tc.title = c.task.title || ('Task ' + (c.task.file || '')); _tc.style.display = ''; } else { _tc.style.display = 'none'; } }
    b.querySelector('#conf-btn-pause').style.display = c.status === 'running' ? '' : 'none';
    b.querySelector('#conf-btn-resume').style.display = c.status === 'paused' ? '' : 'none';
    b.querySelector('#conf-btn-stop').style.display = '';
    const _act = b.querySelector('#conf-btn-activate'); if (_act) _act.style.display = (c.status === 'running' && c.stage === 'verification') ? '' : 'none';   // [CONF_ACTIVATE_UI_V1] restart-to-activate only when a fix is ready to prove live
  }
  function confDivider(engine, role, round, stageLabel, ts) {   /* [CONFERENCE_V2] [BUBBLE_TS_V1] */
    const d = document.createElement('div');
    d.className = 'conf-divider';
    d.style.cssText = 'margin:14px 0 4px;font-size:12px;font-weight:600;letter-spacing:.02em;opacity:.85;display:flex;align-items:center;gap:6px';
    d.textContent = confEngineIcon(engine) + ' ' + confEngineLabel(engine) + ' \u00B7 ' + (role || '') + (stageLabel ? (' \u00B7 ' + stageLabel) : '') + (round ? (' \u00B7 round ' + round) : '');
    applyStamp(d, ts);   // [BUBBLE_TS_V1]
    messagesEl.appendChild(d);
    scrollBottom();
  }
  // Render the full server-authoritative conference log (reload / second device).
  function renderConfSync(msg) {
    if (!Array.isArray(msg.messages)) return;
    if (msg.roomId && msg.roomId !== currentRoomId) return;   // [MOBILE_RESYNC_V1] a delayed conf_sync for a room we no longer show must never clear resync state or repaint the current room
    // [CONFERENCE_HISTORY_V1] Never DROP a sync that lands mid-stream — defer it and
    // apply on the next 'done' so the authoritative log always wins eventually.
    // [CONF_USERROW_IDENTITY_V1] Authoritative arrival IS acknowledgement. This runs BEFORE
    // the mid-stream defer below: a sync that lands while an engine is streaming must cancel
    // the pending timer now, not when the turn ends. The first sync after a (re)connect also
    // opens a FRESH grace window, so a frame sent before a disconnect and processed after the
    // sync is never failed on the age of its original send.
    confIdentNote(msg);   // [CONF_USERROW_IDENTITY_V1]
    _needResyncAfterTurn = false; _resyncInFlight = false;   // [MOBILE_RESYNC_V1] conference frame is authoritative for this room; drop any deferred/inflight ordinary resync
    try {
      const _prid = msg.roomId || currentRoomId;
      for (const _m of msg.messages) if (_m && _m.mid) confPendResolveMid(_prid, _m.mid);
      if (!_confSyncGraceArmed) { _confSyncGraceArmed = true; confPendRearm(_prid, CONF_PEND_REGRACE_MS); }
    } catch (e) {}
    if (busy) { _pendingConfSync = msg; return; }
    _pendingConfSync = null;
    // [CONFERENCE_HISTORY_V1] Suppress history POSTs while replaying (this is render
    // output, not a new turn) but STILL populate storedMsgData so search/load-older
    // have the full in-memory model.
    // [CONF_ROWID_V1] A sync no longer WIPES the room. The payload is the server's merged
    // DISPLAY transcript (conference rows + this client's tool/Bash rows), and rows are
    // reconciled by stable id: update what we already have, append what is new, and NEVER
    // remove a row that is not in the payload. Only a genuinely cold room is rebuilt.
    _suppressSave = true;
    try {
      const _cold = !storedMsgData.length && !messagesEl.querySelector('[data-mid]');
      if (_cold) {
        messagesEl.innerHTML = '';
        confBubbleByTurn = {};
        confDividerByTurn = {};   // the wipe removed every divider; rebuild the ledger as we redraw
        storedMsgData = []; lastAssistantDataIdx = -1; lastToolDataIdx = -1;
        for (const m of msg.messages) renderOneStored(m);
      } else {
        const _byMid = {};
        for (const r of storedMsgData) if (r && r.mid) _byMid[r.mid] = r;
        for (const m of msg.messages) {
          if (!m) continue;
          const _mid = m.mid || (m.turnId ? confRowMid(m.turnId) : null);
          if (_mid && _byMid[_mid]) {
            // Known row: refresh the server-owned text in place, touch nothing else.
            const _rec = _byMid[_mid];
            if (Number.isFinite(m.ts) && m.ts !== _rec.ts) {   // [BUBBLE_TS_V1] authoritative instant
              _rec.ts = m.ts;
              try { const _tn = messagesEl.querySelector('[data-mid="' + _mid + '"]'); if (_tn) applyStamp(_tn, m.ts); } catch (e) {}
            }
            if (m.type !== 'tool' && typeof m.text === 'string' && m.text !== _rec.text) {
              _rec.text = m.text;
              let _node = null;
              try { _node = messagesEl.querySelector('[data-mid="' + _mid + '"]'); } catch (e) { _node = null; }
              if (_node) { if (m.type === 'assistant') renderMd(_node, m.text || ''); else _node.textContent = m.text || ''; }
            }
            continue;
          }
          // Unknown row: append it (with its divider), leaving every existing row alone.
          renderOneStored(m);
          const _new = storedMsgData[storedMsgData.length - 1];
          if (_new && _mid) { _new.mid = _mid; _byMid[_mid] = _new; }
        }
      }
    } finally { _suppressSave = false; }
    confState = { status: msg.status, task: (msg.task || null), startReqId: (msg.startReqId || null), stage: msg.stage, stageLabel: msg.stageLabel, subphase: msg.subphase, restriction: msg.restriction, round: msg.round, maxRounds: msg.maxRounds, leadEngine: msg.leadEngine, reviewEngine: msg.reviewEngine }; confReconcilePending(msg.startReqId);   /* [CONFERENCE_V2] */
    activeConf = (msg.status === 'running');
    confAdoptMode(msg.status, msg.roomId);   // [CONF_MODE_AUTHORITATIVE_V3]
    renderConfBanner();
  }

  // [CONFERENCE_ROOMSWITCH_V1] Clear transient conference UI when leaving a room. The banner is a
  // singleton sibling of messagesEl (so messagesEl.innerHTML='' cannot remove it) and
  // confState is a module global that would otherwise carry the prior room's status into
  // the next room. The destination room's own conf_status/conf_sync (pushed by the
  // server's attach -> confRecover, or an explicit idle) repaints authoritatively. Does
  // NOT touch confmode:<rid> (the per-room engine-selector choice).
  function resetConfUI() {
    confState = null; activeConf = false; confStreamEngine = null;
    confUsage = { claude: null, codex: null }; _confUsageKicked = false;   // [CONF_USAGE_PANEL_V1]
    confBubbleByTurn = {}; confDividerByTurn = {}; confStreamTurnId = null; _pendingConfSync = null;   // [CONFERENCE_HISTORY_V1]
    const b = document.getElementById('conf-banner');
    if (b) { b.style.display = 'none'; const t = b.querySelector('#conf-banner-text'); if (t) t.textContent = ''; }
  }

  // ── [CONF_TASK_ASSOC_V1] Task-association step at conference start ───────────
  function confCommitPending(reqId) {
    if (!pendingConfStart || pendingConfStart.committed) return;
    if (reqId && pendingConfStart.reqId && reqId !== pendingConfStart.reqId) return;
    const p = pendingConfStart; p.committed = true;
    appendMsg('user', p.echo, { mid: 'conf:brief' });   // [CONF_USERROW_IDENTITY_V1] the server projects the brief under this exact id
    if (inputEl.value === (p.snapText || '') && pendingAttachments.map(a => a.path).join('|') === (p.snapAtt || '')) {
      inputEl.value = ''; userResizedInput = false; autoGrowInput(); clearAttachments();
    }
    if (p.text && inputHistory[inputHistory.length - 1] !== p.text) { inputHistory.push(p.text); if (inputHistory.length > 50) inputHistory.shift(); }
    historyIdx = -1;
    confStartGuard = false; confAwaitingAck = false; pendingConfStart = null;
    closeConfTaskModalUI();
  }
  // Reconnect path: conf_status/conf_sync already rendered the brief authoritatively, so
  // resolve the pending start WITHOUT re-appending; just release guard + clear if unchanged.
  function confReconcilePending(startReqId) {
    if (!pendingConfStart || pendingConfStart.committed) return;
    if (!startReqId || pendingConfStart.reqId !== startReqId) return;
    const p = pendingConfStart; p.committed = true;
    if (inputEl.value === (p.snapText || '') && pendingAttachments.map(a => a.path).join('|') === (p.snapAtt || '')) {
      inputEl.value = ''; userResizedInput = false; autoGrowInput(); clearAttachments();
    }
    confStartGuard = false; confAwaitingAck = false; pendingConfStart = null;
    closeConfTaskModalUI();
  }
  // >>> TASK_TITLE_HAIKU_V1_BEGIN
  // A monotonic token. Every teardown or navigation bumps it, so a generation
  // result that arrives late can tell it has been superseded and stays inert.
  let _ttGen = 0;
  function _ttInvalidate() { _ttGen++; }
  // [TASK_TITLE_HAIKU_V2] Last resort when the server is unreachable. Mirrors the
  // server heuristic so the Title is never the raw typed sentence (defect #1).
  const _TT_STOP = new Set(('a an the of to in on at for and or but if so then than that this those these it its is are was were be been being am do does did done can could would should will shall may might must i we you he she they them us our your my his her their me him not no yes just really very quite some any all with as from by about into over under out up down want wants wanted need needs needed like likes liked make makes made get gets got go goes went let lets please kind sort way ways thing things able new one two three something somehow whether add adds added adding investigate investigating look looking also maybe perhaps actually basically anything everything someone somebody trying try consider figure id ive im ill dont cant wont didnt doesnt isnt arent wasnt werent youre theyre weve hes shes thats whats heres').split(' '));
  function _ttFallback(s) {
    const raw = String(s || '').replace(/https?:\/\/\S+/g, ' ').replace(/['\u2019]/g, '').replace(/[^A-Za-z0-9\s-]/g, ' ').split(/\s+/).filter(function (w) { return w.length > 1; });
    if (!raw.length) return '';
    const content = raw.filter(w => !_TT_STOP.has(w.toLowerCase()));
    const picked = (content.length ? content : raw).slice(0, 7);
    return picked.map(function (w) { w = w.toLowerCase(); return w.charAt(0).toUpperCase() + w.slice(1); }).join(' ').slice(0, 80);
  }
  function _ttFetch(body) {
    const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    let timer = null;
    // [ROOMTASK_HAIKU_V3] the describe call generates two fields, so it gets the longer
    // client budget; it must always outlive the server's own kill timer (25s).
    if (ctl) timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 28000);
    const done = function (v) { if (timer) { clearTimeout(timer); timer = null; } return v; };
    return fetch(API_BASE + '/task-title', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined
    })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) { return done(d || {}); })
      .catch(function () { return done({}); });
  }
  function _ttGenBody(label) {
    return '<div style="display:flex;align-items:center;gap:10px;padding:18px 4px 22px">' +
      '<div style="font-size:20px">\u2728</div>' +
      '<div><div style="font-size:14px;font-weight:600">Generating title\u2026</div>' +
      '<div style="font-size:12px;opacity:.65;margin-top:2px">' + label + '</div></div></div>';
  }
  // Phase 1 for the conference task-association popup. Deliberately renders NO
  // input, textarea or create button — the form only exists once the data is in.
  function _confModalGeneratingView() {
    _ttInvalidate();
    const myGen = _ttGen;
    const p = _confPanel(); if (!p) return;
    const srcText = (pendingConfStart && pendingConfStart.text) ? String(pendingConfStart.text) : '';
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="conf-t-gback" style="cursor:pointer;padding:4px 8px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">\u2190</button><div style="font-size:15px;font-weight:600">Create a new task</div></div>' +
      _ttGenBody('Summarising your objective in a few words.') +
      '<div style="text-align:right"><button id="conf-t-gcancel" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Cancel</button></div>';
    p.querySelector('#conf-t-gback').onclick = function () { _ttInvalidate(); _confModalRootView(); };
    p.querySelector('#conf-t-gcancel').onclick = function () { closeConfTaskModal(true); };
    _startClassify({ text: srcText, roomId: String(currentRoomId || '') });   // [TASK_CLASSIFY_OPUS_V1] parallel Opus Area/Project
    // [LAST3_TITLE_V1] Pass roomId so the server anchors the title on the last three input
    // bubbles (this typed objective + the two prior USER turns), not just this one.
    _ttFetch({ text: srcText, roomId: String(currentRoomId || '') }).then(function (d) {
      if (myGen !== _ttGen) return;        // superseded by a teardown / navigation
      if (!_confPanel()) return;           // modal is gone
      _confModalCreateView({
        title: (d.title || d.fallback || (d && d.authFailed ? '' : _ttFallback(srcText))),
        description: (d.source || srcText)
      });
    });
  }
  // Phase 1 for the room -> task "Create task & link" form. [ROOMTASK_HAIKU_V3] the
  // server anchors on the room's MOST RECENT user comment (with the two before it as
  // background) and returns a generated title AND description in one call.
  function _rtGeneratingView() {
    _ttInvalidate();
    const myGen = _ttGen;
    const p = _rtPanelEl(); if (!p) return;
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="rt-gback" style="cursor:pointer;padding:4px 8px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">\u2190</button><div style="font-size:15px;font-weight:600">Create task &amp; link this room</div></div>' +
      _ttGenBody('Summarising your most recent request in this room.') +
      '<div style="text-align:right"><button id="rt-gcancel" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Cancel</button></div>';
    p.querySelector('#rt-gback').onclick = function () { _ttInvalidate(); _rtPaint(''); };
    p.querySelector('#rt-gcancel').onclick = _rtClose;
    _startClassify({ roomId: String(currentRoomId || '') });   // [TASK_CLASSIFY_OPUS_V1] parallel Opus Area/Project
    _ttFetch({ roomId: String(currentRoomId || ''), describe: true }).then(function (d) {
      if (myGen !== _ttGen) return;
      if (!_rtPanelEl()) return;
      // An empty room is said out loud, never rendered as two silent blank boxes.
      if (d && d.hasContent === false) { _rtCreateView({ title: '', description: '', empty: true }); return; }
      _rtCreateView({
        title: (d.title || d.fallbackTitle || d.fallback || ''),
        // Last resort covers a MIXED VERSION (new bundle, server not yet restarted):
        // the old server sends neither field, and `source` is user text in both versions.
        description: (d.description || d.fallbackDescription || d.source || '')
      });
    });
  }
  // An Event (a raw onclick handler arg) is not a seed.
  function _ttSeed(s) { return (s && typeof s === 'object' && typeof s.title === 'string') ? s : null; }
  // <<< TASK_TITLE_HAIKU_V1_END
  function _confPanel() { return document.getElementById('conf-task-panel'); }
  function closeConfTaskModalUI() {
    _ttInvalidate();   // TASK_TITLE_HAIKU_V1: covers Escape, backdrop and Cancel
    const m = document.getElementById('conf-task-modal'); if (m) m.remove();
    document.removeEventListener('keydown', _confModalEsc, true);
  }
  function closeConfTaskModal(cancel) {
    closeConfTaskModalUI();
    if (cancel) { confStartGuard = false; confAwaitingAck = false; pendingConfStart = null; }
  }
  function _confModalEsc(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeConfTaskModal(true); } }
  function submitConfStart(taskDecision, task) {
    try { _consumeInheritTaskSeed(String(currentRoomId || '')); } catch (e) {}   // [ROOM_TASK_INHERIT_V1] spend the seed once a conference start decision is made
    if (!pendingConfStart) return;
    if (ws && ws.readyState !== WebSocket.OPEN) { showToast('No connection — retry', 'warning'); return; }
    const p = pendingConfStart;
    p.reqId = confUuid(); p.taskDecision = taskDecision; p.task = task || null;
    p.snapText = inputEl.value; p.snapAtt = pendingAttachments.map(a => a.path).join('|');
    confAwaitingAck = true;
    closeConfTaskModalUI();   // hide UI but KEEP guard + pending until accept / need_task / cancel
    try {
      ws.send(JSON.stringify({ type: 'chat', text: p.text, attachments: p.attachments, engineMode: 'conference', leadEngine: confLead(currentRoomId), roomId: currentRoomId, reqId: p.reqId, taskDecision: taskDecision, task: p.task }));
    } catch (e) { confAwaitingAck = false; showToast('Could not start \u2014 try again', 'warning'); openConfTaskModal(null, true); }
  }
  function openConfTaskModal(payload, reuse) {
    closeConfTaskModalUI();
    if (!reuse) { pendingConfStart = { text: payload.text, echo: payload.echo, attachments: (payload.attachments || []), reqId: null, committed: false }; }
    confStartGuard = true;
    const wrap = document.createElement('div');
    wrap.id = 'conf-task-modal';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px';
    wrap.innerHTML = '<div id="conf-task-panel" style="background:#111827;color:#e5e7eb;border:1px solid #374151;border-radius:12px;max-width:560px;width:100%;max-height:80vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.5);padding:18px"></div>';
    wrap.addEventListener('mousedown', function (e) { if (e.target === wrap) closeConfTaskModal(true); });
    document.body.appendChild(wrap);
    document.addEventListener('keydown', _confModalEsc, true);
    _confModalRootView();
  }
  // >>> CONF_TITLE_PARALLEL_V1 — non-blocking title generation for the conference modal.
  // Dispatch the opening message immediately; name the room in the background. The name is
  // cosmetic and never gates the conference. the task-creation path stays blocking by design.
  function _confNoneStart() {
    const srcText = (pendingConfStart && pendingConfStart.text) ? String(pendingConfStart.text) : '';
    const startRid = String(currentRoomId || '');
    submitConfStart('none', null);   // starts the conference + dispatches NOW
    _ttFetch({ text: srcText, roomId: startRid }).then(function (d) {
      const nm = (d && (d.title || d.fallback)) || (d && d.authFailed ? '' : _ttFallback(srcText));
      if (!nm) return;
      const now = String(currentRoomId || '');
      if (!startRid.startsWith('draft-') && now !== startRid) return;   // navigated away
      _rsApplyRoomName(nm);
    });
  }
  function _confInheritStart(t) {
    const _t = { id: String(t.id || ''), file: String(t.file || ''), title: String(t.title || '') };
    const openingText = (pendingConfStart && pendingConfStart.text) ? String(pendingConfStart.text) : '';
    const startRid = String(currentRoomId || '');
    // Link + start the conference immediately (server does the task_rooms link from
    // taskDecision:'linked'); name provisionally from the parent title with NO confirm.
    submitConfStart('linked', _t);
    _rsRefineInheritName(startRid, _t, _t.title);
    // ...then refine to a short Haiku subtitle in the background so sibling conferences
    // off the same parent task stay distinguishable.
    _ttFetch({ text: openingText }).then(function (d) {
      const sub = (d && (d.title || d.fallback)) || (d && d.authFailed ? '' : _ttFallback(openingText));
      if (!sub) return;
      _rsRefineInheritName(startRid, _t, sub);
    });
  }
  // <<< CONF_TITLE_PARALLEL_V1

  function _confInheritGenerate(t) {   // TASKROOM_PARENT_PREFIX_V2: generate subtitle, then show the naming step
    var _t = { id: String(t.id || ''), file: String(t.file || ''), title: String(t.title || '') };
    var openingText = (typeof pendingConfStart !== 'undefined' && pendingConfStart && pendingConfStart.text) ? String(pendingConfStart.text) : '';
    // [ROOMSTART_BG_SUBTITLE_V1] no "Generating subtitle…" interstitial — hide the modal and
    // generate the Haiku subtitle silently in the background, then pop the naming step back up.
    var _m = document.getElementById('conf-task-modal');
    if (_m) _m.style.display = 'none';
    _ttFetch({ text: openingText }).then(function (d) {
      var sub = (d && (d.title || d.fallback)) || _ttFallback(openingText) || _t.title;
      var _m2 = document.getElementById('conf-task-modal');
      if (_m2) _m2.style.display = 'flex';
      _confInheritNameView(_t, sub);
    });
  }
  function _confInheritNameView(_t, sub) {   // TASKROOM_PARENT_PREFIX_V2: prefix picker + body choice, mirrors _rsInheritNameView
    var p = _confPanel(); if (!p) return;
    var prefix = '';   // '' | 'Build' | 'Res'
    var CHIP_ON = 'cursor:pointer;padding:6px 12px;border-radius:999px;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:600';
    var CHIP_OFF = 'cursor:pointer;padding:6px 12px;border-radius:999px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb';
    var GREY = 'cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb';
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="conf-i-back" style="' + GREY + '">←</button><div style="font-size:15px;font-weight:600">Name this conference?</div></div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:8px">A subtitle was generated for this room. Pick a prefix, then choose the title body.</div>' +
      '<div id="conf-i-sub" style="font-size:15px;font-weight:600;padding:10px 12px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;margin-bottom:12px;word-break:break-word"></div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:6px">Prefix</div>' +
      '<div style="display:flex;gap:8px;margin-bottom:14px">' +
        '<button id="conf-i-pfx-none"></button><button id="conf-i-pfx-build"></button><button id="conf-i-pfx-res"></button>' +
      '</div>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end">' +
        '<button id="conf-i-haiku" style="cursor:pointer;padding:6px 14px;border-radius:6px;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:600">Use Haiku title</button>' +
        '<button id="conf-i-orig" style="' + GREY + '">Use original title</button>' +
      '</div>';
    p.querySelector('#conf-i-sub').textContent = sub;   // subtitle as TEXT, never HTML
    var chips = { '': p.querySelector('#conf-i-pfx-none'), 'Build': p.querySelector('#conf-i-pfx-build'), 'Res': p.querySelector('#conf-i-pfx-res') };
    chips[''].textContent = 'None'; chips['Build'].textContent = 'Build'; chips['Res'].textContent = 'Res';
    function paintChips() { Object.keys(chips).forEach(function (k) { chips[k].style.cssText = (k === prefix) ? CHIP_ON : CHIP_OFF; }); }
    chips[''].onclick = function () { prefix = ''; paintChips(); };
    chips['Build'].onclick = function () { prefix = 'Build'; paintChips(); };
    chips['Res'].onclick = function () { prefix = 'Res'; paintChips(); };
    paintChips();
    function commit(useOriginal) {
      closeConfTaskModalUI();
      _trApply({ taskId: _t.id, taskTitle: _t.title, roomKey: currentRoomId, sessionId: currentSessionId || null, existingTask: true, parentInherit: true, parentSubtitle: true, subtitle: sub, prefix: prefix, useOriginal: useOriginal })
        .catch(function () { return false; })
        .then(function () { try { submitConfStart('linked', _t); } catch (e) {} });
    }
    p.querySelector('#conf-i-back').onclick = function () { _confModalRootView(); };
    p.querySelector('#conf-i-haiku').onclick = function () { commit(false); };
    p.querySelector('#conf-i-orig').onclick = function () { commit(true); };
  }
  function _confModalRootView() {
    const p = _confPanel(); if (!p) return;
    if (!(_inheritedParentTask && _inheritedParentTask.length)) {   // [ROOM_TASK_INHERIT_V1] pop-out new-tab path: hydrate from the persisted seed
      _inheritedParentTask = _readInheritTaskSeed(currentRoomId);
    }
    var _confInheritHtml = (_inheritedParentTask || []).map(function (t, i) {   // [ROOM_TASK_INHERIT_V1]
      return '<button id="conf-inherit-' + i + '" style="text-align:left;cursor:pointer;padding:10px 12px;border-radius:8px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb"></button>';
    }).join('');
    p.innerHTML =
      '<div style="font-size:15px;font-weight:600;margin-bottom:4px">\uD83E\uDD1D Associate this conference with a task?</div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:14px">Choose an option to continue. The conference will start after your choice.</div>' +
      '<div style="display:flex;flex-direction:column;gap:8px">' +
      _confInheritHtml +
      '<button id="conf-t-find" style="text-align:left;cursor:pointer;padding:10px 12px;border-radius:8px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb">\uD83D\uDD0D Find an existing task</button>' +
      '<button id="conf-t-new" style="text-align:left;cursor:pointer;padding:10px 12px;border-radius:8px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb">\u2795 Create a new task</button>' +
      '<button id="conf-t-none" style="text-align:left;cursor:pointer;padding:10px 12px;border-radius:8px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb">\u2014 Continue without a task</button>' +
      '</div>' +
      '<div style="margin-top:14px;text-align:right"><button id="conf-t-cancel" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Cancel</button></div>';
    (_inheritedParentTask || []).forEach(function (t, i) {   // [ROOM_TASK_INHERIT_V1] TASKROOM_PARENT_PREFIX_V2: one button -> generate -> naming step
      var b = p.querySelector('#conf-inherit-' + i);
      if (!b) return;
      b.textContent = '↳ Continue with parent\'s task';
      b.onclick = function () { _confInheritGenerate(t); };   // TASKROOM_PARENT_PREFIX_V2 restored
    });
    p.querySelector('#conf-t-find').onclick = _confModalFindView;
    p.querySelector('#conf-t-new').onclick = _confCreateDeferred;   // [RS_CREATE_DEFER_V1]
    p.querySelector('#conf-t-none').onclick = _confNoneStart;   // [CONF_TITLE_PARALLEL_V1]
    p.querySelector('#conf-t-cancel').onclick = function () { closeConfTaskModal(true); };
  }
  function _confModalFindView() {
    const p = _confPanel(); if (!p) return;
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="conf-t-back" style="cursor:pointer;padding:4px 8px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">\u2190</button><div style="font-size:15px;font-weight:600">Find a task</div></div>' +
      '<input id="conf-t-search" placeholder="Filter by title or number\u2026" style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin-bottom:10px">' +
      '<div id="conf-t-list" style="max-height:46vh;overflow:auto;display:flex;flex-direction:column;gap:4px">Loading\u2026</div>';
    p.querySelector('#conf-t-back').onclick = _confModalRootView;
    const searchEl = p.querySelector('#conf-t-search');
    let all = [];
    const draw = function () {
      const listEl = p.querySelector('#conf-t-list'); if (!listEl) return;
      const q = (searchEl.value || '').toLowerCase().trim();
      const rows = all.filter(function (t) { return !q || (taskLabel(t).toLowerCase().indexOf(q) >= 0 || String(t.id || '').indexOf(q) >= 0); });
      if (!rows.length) { listEl.innerHTML = '<div style="opacity:.6;padding:8px">No matches.</div>'; return; }
      listEl.innerHTML = '';
      rows.slice(0, 200).forEach(function (t) {
        const row = document.createElement('button');
        row.style.cssText = 'text-align:left;cursor:pointer;padding:8px 10px;border-radius:8px;border:1px solid #374151;background:#1f2937;color:#e5e7eb';
        row.textContent = 'task-' + (t.id || '?') + ' \u00b7 ' + (taskLabel(t) || '(untitled)');
        row.onclick = function () {   // [TASKROOM_TITLE_V1] existing task -> always ask
          const _t = { id: String(t.id || ''), file: String(t.file || ''), title: String(t.title || '') };
          closeConfTaskModalUI();
          _trApply({ taskId: _t.id, taskTitle: _t.title, roomKey: currentRoomId, sessionId: currentSessionId || null, existingTask: true })
            .catch(function () { return false; })
            .then(function () { try { submitConfStart('linked', _t); } catch (e) {} });
        };
        listEl.appendChild(row);
      });
    };
    searchEl.oninput = draw;
    fetch(API_BASE + '/tasks', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) { all = (d && Array.isArray(d.tasks)) ? d.tasks.filter(function (t) { return t && t.status !== 'done'; }) : []; all.sort(function (a, b) {   // [TASKPICKER_SORT_DESC_V1] highest task number first
        const na = parseInt(String((a && a.id) || ''), 10), nb = parseInt(String((b && b.id) || ''), 10);
        if (isNaN(na) && isNaN(nb)) return 0;
        if (isNaN(na)) return 1;
        if (isNaN(nb)) return -1;
        return nb - na;
      }); draw(); setTimeout(function () { try { searchEl.focus(); } catch (e) {} }, 0); })
      .catch(function () { const listEl = p.querySelector('#conf-t-list'); if (listEl) { listEl.innerHTML = '<div style="opacity:.85;padding:8px">Could not load the list. <button id="conf-t-retry" style="cursor:pointer;margin-left:6px;padding:2px 8px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Retry</button></div>'; const rb = listEl.querySelector('#conf-t-retry'); if (rb) rb.onclick = _confModalFindView; } });
  }
  // ── [CONF_TASK_FIELDS_V1] Area + Project on the create-a-task step ──────────
  // Options are the distinct values already used across tasks — the same source the
  // Tasks-panel filter menus read (GET /tasks) — plus a blank default and a "New…"
  // escape hatch. Area/Project values are user-controlled text, so every option is
  // built through the DOM (new Option sets .text, never parsed as HTML).
  function _confDistinctValues(list, key) {
    return Array.from(new Set((list || [])
      .map(function (x) { return x && x[key]; })
      .filter(Boolean).map(String)))
      .sort(function (a, b) { return a.localeCompare(b); });
  }
  // A labelled single-choice field: <select> of known values + an inline text input
  // revealed only when "New…" is chosen. getValue() returns '' when left unset.
  // ── [PROJECTS_V2] Project prefix + project rooms ──────────────────────────
  // A task in a project shows as "<project name> / <title>". The prefix comes from the
  // project link (t.project_id), never stored in the title, so renaming a project
  // updates every task at once.
  function taskLabel(t) {
    if (!t) return '';
    const title = String(t.title || '');
    return (t.project_id && t.project) ? (t.project + ' / ' + title) : title;
  }
  window.bridgeTaskLabel = taskLabel;
  let _projRooms = {};   // room_key -> { id, name }
  let _projList = [];
  function _projRoomName() {
    const p = _projRooms[String(currentRoomId || '')] || _projRooms[String(currentSessionId || '')];
    return p ? p.name : '';
  }
  function _refreshProjRooms() {
    return fetch(API_BASE + '/tasks/projects', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.projects)) return [];
        const m = {};
        d.projects.forEach(function (p) { if (p.room_key) m[p.room_key] = { id: p.id, name: p.name }; });
        _projRooms = m; _projList = d.projects;
        return d.projects;
      }).catch(function () { return []; });
  }
  window.bridgeRefreshProjects = _refreshProjRooms;
  function _projRoomForTask(t) {
    if (!t || !t.project_id) return '';
    const p = _projList.find(function (x) { return x.id === t.project_id; });
    return (p && p.room_key) ? p.room_key : '';
  }
  // Open a project's room; with none yet, start a fresh room named after the project with
  // the project brief in the composer. Nothing is sent until Peter presses Send (so no room
  // wakes by itself). On promotion the room is linked to the project.
  let _pendingProjectRoom = null;
  window.bridgeOpenProjectRoom = function (p, brief) {
    if (!p || !p.id) return;
    if (p.room_key) { switchToSession(p.room_key); return; }
    newRoom();
    _inheritedParentTask = [];
    const rid = String(currentRoomId || '');
    _pendingProjectRoom = { draftRoomId: rid, projectId: p.id, name: p.name };
    try { localStorage.setItem('bridge_pending_name::' + rid, p.name); } catch (e) {}
    pendingRoomName = p.name; updateTitlebar();
    if (brief) { inputEl.value = brief; try { autoGrowInput(); } catch (e) {} }
    try { inputEl.focus(); } catch (e) {}
    showToast('Project room for ' + p.name + ' — press Send to start it', 'info');
  };

  function _confPickerField(labelText, idPrefix, blankLabel) {
    const NEW = '\u0000__new__';   // sentinel; cannot collide with a real area/project
    const wrap = document.createElement('div');
    wrap.style.cssText = 'flex:1 1 180px;min-width:0';
    const lab = document.createElement('label');
    lab.style.cssText = 'font-size:12px;opacity:.7;display:block';
    lab.textContent = labelText;
    lab.htmlFor = idPrefix + '-sel';
    const sel = document.createElement('select');
    sel.id = idPrefix + '-sel';
    sel.style.cssText = 'width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin:4px 0 0';
    const inp = document.createElement('input');
    inp.id = idPrefix + '-new';
    inp.type = 'text';
    inp.placeholder = 'New ' + labelText.toLowerCase() + '\u2026';
    inp.style.cssText = 'display:none;width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin:6px 0 0';
    wrap.appendChild(lab); wrap.appendChild(sel); wrap.appendChild(inp);
    // Rebuild the option list, preserving the current choice exactly: blank stays
    // blank, an existing value stays selected, and a half-typed "New…" custom value
    // is never disturbed (inp.value is untouched here).
    function populate(values) {
      const want = sel.value;
      sel.textContent = '';
      sel.appendChild(new Option(blankLabel, ''));
      values.forEach(function (v) { sel.appendChild(new Option(v, v)); });
      sel.appendChild(new Option('\u2795 New\u2026', NEW));
      // [TASK_DEFAULTS_INSTANT_V1] Keep a real, currently-selected value alive across a
      // repopulate: if the rebuilt list no longer holds it, re-insert it (before the
      // trailing "New" sentinel) so a synchronously-applied default is never blanked by
      // the later /tasks refresh.
      if (want && want !== NEW && !Array.prototype.some.call(sel.options, function (o) { return o.value === want; })) {
        sel.insertBefore(new Option(want, want), sel.lastChild);
      }
      sel.value = want;
      if (sel.value !== want) sel.value = '';   // prior value vanished -> blank
      inp.style.display = (sel.value === NEW) ? '' : 'none';
    }
    // [TASK_DEFAULTS_PREFILL_V1] Once the user has touched the field it is theirs:
    // a default that arrives late (the /tasks refresh, or a slow defaults fetch)
    // must never overwrite a choice they have already made.
    let touched = false;
    sel.addEventListener('change', function () {
      touched = true;
      const on = sel.value === NEW;
      inp.style.display = on ? '' : 'none';
      if (on) { try { inp.focus(); } catch (e) {} } else { inp.value = ''; }
    });
    inp.addEventListener('input', function () { touched = true; });
    populate([]);
    return {
      el: wrap,
      populate: populate,
      // [TASK_DEFAULTS_PREFILL_V1] Prefill only: applies when the field is untouched
      // and still blank. A value with no matching option assigns as '' (the same
      // <select> semantics populate() relies on), so a remembered area or project
      // that no longer exists just leaves the field blank.
      setDefault: function (v) {
        if (touched || sel.value !== '') return;
        const want = String(v == null ? '' : v);
        if (!want) return;
        // [TASK_DEFAULTS_INSTANT_V1] Make the remembered value selectable in THIS tick
        // even when the option list does not hold it yet (e.g. Tasks panel never opened
        // so lastTasks was empty): insert it before the trailing "New" sentinel, then
        // assign. This is what lets the last-used value be present at first paint.
        if (want !== NEW && !Array.prototype.some.call(sel.options, function (o) { return o.value === want; })) {
          sel.insertBefore(new Option(want, want), sel.lastChild);
        }
        sel.value = want;
        inp.style.display = 'none';
      },
      getValue: function () {
        const v = (sel.value === NEW) ? inp.value : sel.value;
        return String(v || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
      },
      // [TASK_CLASSIFY_OPUS_V1] Apply an Opus suggestion. Unlike setDefault (prefill only),
      // this OVERRIDES a remembered default — but never a choice the user has already made.
      // Inserts the value as an option if the known list does not hold it yet.
      suggest: function (v) {
        if (touched) return;
        const want = String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!want || want === NEW) return;
        if (!Array.prototype.some.call(sel.options, function (o) { return o.value === want; })) {
          sel.insertBefore(new Option(want, want), sel.lastChild);
        }
        sel.value = want;
        inp.style.display = 'none';
      }
    };
  }
  // ── [TASK_DEFAULTS_PREFILL_V1] Last Area/Project used in a create-task modal ──
  // Read once per page load from GET /tasks/task-defaults (proxied to the Laravel
  // bridge API). Any failure — offline, 404 on a pane still using the file-based
  // task store — resolves to blanks, which is exactly the pre-feature behaviour.
  // [TASK_DEFAULTS_INSTANT_V1] Synchronous, per-pane localStorage mirror of the
  // remembered Area/Project so the create-task pickers can be pre-selected in the SAME
  // tick the modal is built — no post-open async update. Scoped by API_BASE so two
  // users sharing one browser origin never see each other's pair. The server register
  // (bridge_task_defaults) stays the cross-device source of truth; this cache is only a
  // fast path, refreshed whenever the server value is read (_fetchTaskDefaults) or a new
  // task is created (_noteTaskDefaults).
  const _TD_LS_KEY = 'bridge.taskDefaults.v1::' + API_BASE;
  function _cachedTaskDefaults() {
    try {
      const o = JSON.parse(localStorage.getItem(_TD_LS_KEY) || '{}');
      if (!o || typeof o !== 'object') return { area: '', project: '' };
      return { area: String(o.area || ''), project: String(o.project || '') };
    } catch (e) { return { area: '', project: '' }; }
  }
  function _writeTaskDefaultsCache(area, project) {
    try { localStorage.setItem(_TD_LS_KEY, JSON.stringify({ area: String(area || ''), project: String(project || '') })); } catch (e) {}
  }
  // Prefill BOTH pickers synchronously from the cache. Safe to call before any fetch:
  // setDefault no-ops once a value is set or the user has touched the field, so the
  // later server refresh never overrides what is already shown.
  function _applyCachedTaskDefaults(areaField, projField) {
    const d = _cachedTaskDefaults();
    const _pn = _projRoomName();   // [PROJECTS_V2] a project room files new tasks under its project
    if (_pn) projField.suggest(_pn);
    areaField.setDefault(d.area);
    projField.setDefault(d.project);
  }
  let _taskDefaultsPromise = null;
  function _fetchTaskDefaults() {
    if (!_taskDefaultsPromise) {
      _taskDefaultsPromise = fetch(API_BASE + '/tasks/task-defaults', { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
        .then(function (d) {
          const x = (d && d.defaults) || {};
          const out = { area: String(x.area || ''), project: String(x.project || '') };
          _writeTaskDefaultsCache(out.area, out.project);   // [TASK_DEFAULTS_INSTANT_V1] hydrate cache for the next open
          return out;
        })
        .catch(function () { return { area: '', project: '' }; });
    }
    return _taskDefaultsPromise;
  }
  // The server records the new pair as part of the create call; mirror it locally so a
  // second modal opened in the same page load prefills without a refetch.
  function _noteTaskDefaults(area, project) {
    _taskDefaultsPromise = Promise.resolve({ area: String(area || ''), project: String(project || '') });
    _writeTaskDefaultsCache(area, project);   // [TASK_DEFAULTS_INSTANT_V1] persist across reloads
  }
  // guardEl: the fields row. If it is gone the user navigated away mid-fetch.
  function _applyTaskDefaults(areaField, projField, guardEl) {
    return _fetchTaskDefaults().then(function (d) {
      if (guardEl && !guardEl.isConnected) return;
      areaField.setDefault(d.area);
      projField.setDefault(d.project);
    }).catch(function () {});
  }
  // ── [TASK_CLASSIFY_OPUS_V1] Opus-suggested Area + Project, auto-selected ──
  // A generating view kicks off _classifyFetch (parallel with the Haiku title call) and
  // stashes the promise here; the create view consumes it once and auto-selects both
  // pickers when Opus returns. Single modal at a time, so one shared slot is enough.
  let _classifyPromise = null;
  function _classifyFetch(body) {
    const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    let timer = null;
    if (ctl) timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 42000);
    const done = function (v) { if (timer) { clearTimeout(timer); timer = null; } return v; };
    return fetch(API_BASE + '/task-classify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined
    })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) { return done(d || {}); })
      .catch(function () { return done({}); });
  }
  // The real Area/Project vocabulary the modal knows about, so Opus picks from it.
  function _classifyLists() {
    let tasks = []; try { tasks = lastTasks || []; } catch (e) { tasks = []; }
    return { areas: _confDistinctValues(tasks, 'area'), projects: _confDistinctValues(tasks, 'project') };
  }
  // Begin a classification for the current modal. Pass the same {text?, roomId} shape the
  // title call uses; the known lists are merged in so Opus stays within the vocabulary.
  function _startClassify(body) {
    try { _classifyPromise = _classifyFetch(Object.assign({}, body || {}, _classifyLists())); }
    catch (e) { _classifyPromise = null; }
  }
  // Consume the pending suggestion (once) and auto-select both pickers when it resolves.
  function _applyClassify(areaField, projField, guardEl) {
    const pend = _classifyPromise; _classifyPromise = null;
    if (!pend || !pend.then) return;
    pend.then(function (d) {
      if (guardEl && !guardEl.isConnected) return;   // modal closed before Opus answered
      if (d && d.area) areaField.suggest(d.area);
      if (d && d.project && !_projRoomName()) projField.suggest(d.project);   // [PROJECTS_V2]
    }).catch(function () {});
  }
  // ── [TASKROOM_TITLE_V1] Room title derived from the task just associated ────
  // "<task id> - <task title>". The confirmed title is reused EXACTLY: the create
  // forms already collapse whitespace before POST /tasks and an existing task's
  // title comes from the server, so only the join and the length cap happen here.
  const TR_MAX = 60;
  function _trTitle(taskId, taskTitle) {
    const id = String(taskId == null ? '' : taskId).trim();
    const t = String(taskTitle == null ? '' : taskTitle).trim();
    if (!id || !t) return '';
    const s = id + ' - ' + t;
    return s.length <= TR_MAX ? s : (s.slice(0, TR_MAX - 1) + '\u2026');
  }
  // Bounded, name-aware guard against the server auto-namer (bridge-server.js
  // autoNameRoom) repainting over a name we just wrote. Only a CONFLICTING
  // session_named for that id inside the window is ignored, so a legitimate
  // rename from another client still lands.
  const _trExpect = new Map();   // sessionId -> { name, until }
  const TR_EXPECT_MS = 30000;
  function _trExpectName(sessionId, name) {
    if (sessionId && name) _trExpect.set(String(sessionId), { name: name, until: Date.now() + TR_EXPECT_MS });
  }
  function _trAcceptNamed(id, name) {
    const e = _trExpect.get(String(id));
    if (!e) return true;
    if (Date.now() > e.until) { _trExpect.delete(String(id)); return true; }
    if (name === e.name) { _trExpect.delete(String(id)); return true; }
    return false;
  }
  function _trDraftName(roomKey) {
    try { return localStorage.getItem('bridge_pending_name::' + roomKey) || ''; } catch (e) { return ''; }
  }
  // Apply the derived title to an EXPLICIT target — never infers the room from
  // currentRoomId/currentSessionId, so a room switch mid-flow cannot rename the
  // wrong room. Returns true only when applied; never throws.
  async function _trApply(o) {
    try {
      o = o || {};
      var _psfx = (o.parentInherit || o.parentSubtitle) ? '\u2800\u2800\u2800- ' : '';   /* TASKROOM_PARENT_SUBTITLE_V1 */
      var name;
      if (o.parentInherit) {   /* TASKROOM_PARENT_PREFIX_V2: <id>[ <prefix>] - <body>, no "task-" literal */
        var _id = String(o.taskId == null ? '' : o.taskId).trim();
        var _pfx = (o.prefix === 'Build' || o.prefix === 'Res') ? (' ' + o.prefix) : '';
        var _body = o.useOriginal
          ? String(o.taskTitle == null ? '' : o.taskTitle).trim()
          : String(o.subtitle == null ? '' : o.subtitle).trim();
        var _psCombo = _id + _pfx + ' - ' + _body;
        if (_psCombo.length > TR_MAX) _psCombo = _psCombo.slice(0, TR_MAX - 1) + '…';
        name = _psfx + _psCombo;
      } else {
        var _base = _trTitle(o.taskId, o.taskTitle);  /* TASKROOM_PARENT_PREFIX_V1 */
        if (!_base) return false;
        name = _psfx + _base;
      }
      const sid = o.sessionId ? String(o.sessionId) : '';
      const roomKey = String(o.roomKey || '');
      const cur = sid ? (sessionNameById[sid] || '') : _trDraftName(roomKey);
      /* RENAME_CONFIRM_REMOVED_V1: title is applied silently in every workflow — no confirm modal. */
      if (sid) {
        const r = await fetch(API_BASE + '/sessions/' + encodeURIComponent(sid) + '/name', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name }) });
        if (!r || !r.ok) return false;
        sessionNameById[sid] = name;
        _trExpectName(sid, name);
        if (currentSessionId === sid) updateTitlebar();
        if (typeof loadSessions === 'function') loadSessions();
      } else {
        if (!roomKey) return false;
        try { localStorage.setItem('bridge_pending_name::' + roomKey, name); } catch (e) {}
        if (roomKey === currentRoomId) { pendingRoomName = name; updateTitlebar(); }
      }
      return true;
    } catch (e) { return false; }
  }
  function _confModalCreateView(seed) {
    const p = _confPanel(); if (!p) return;
    // TASK_TITLE_HAIKU_V1: the Haiku 5-7 word title, not the raw typed text.
    seed = _ttSeed(seed);
    const prefill = String((seed && seed.title) || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const prefillDesc = String((seed && seed.description) || '');
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="conf-t-back" style="cursor:pointer;padding:4px 8px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">\u2190</button><div style="font-size:15px;font-weight:600">Create a new task</div></div>' +
      '<label style="font-size:12px;opacity:.7">Title</label>' +
      '<input id="conf-t-title" style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin:4px 0 10px">' +
      '<label style="font-size:12px;opacity:.7">Description (optional)</label>' +
      '<textarea id="conf-t-desc" rows="4" style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin:4px 0 10px;resize:vertical"></textarea>' +
      '<div id="conf-t-fields" style="display:flex;flex-wrap:wrap;gap:10px;margin:0 0 12px"></div>' +
      '<div style="text-align:right;display:flex;gap:8px;justify-content:flex-end"><button id="conf-t-cancel2" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Cancel</button><button id="conf-t-create" style="cursor:pointer;padding:6px 14px;border-radius:6px;border:1px solid #065f46;background:#047857;color:#ecfdf5">Create and start</button></div>' +
      '<div id="conf-t-err" style="color:#fca5a5;font-size:12px;margin-top:8px"></div>';
    const titleEl = p.querySelector('#conf-t-title'); titleEl.value = prefill;
    const descEl = p.querySelector('#conf-t-desc'); descEl.value = prefillDesc;   // TASK_TITLE_HAIKU_V1
    // [CONF_TASK_FIELDS_V1]
    const areaField = _confPickerField('Area', 'conf-t-area', '\u2014 No area \u2014');
    const projField = _confPickerField('Project', 'conf-t-project', '\u2014 No project \u2014');
    const fieldsEl = p.querySelector('#conf-t-fields');
    if (fieldsEl) { fieldsEl.appendChild(areaField.el); fieldsEl.appendChild(projField.el); }
    // Seed synchronously from whatever the Tasks panel already holds (usually
    // populated, but empty if the panel was never opened), then merge in the full
    // server list without disturbing the user's selection. A failed refresh simply
    // leaves the seeded options in place — "New…" can still supply any value.
    let _seed = []; try { _seed = lastTasks || []; } catch (e) { _seed = []; }
    areaField.populate(_confDistinctValues(_seed, 'area'));
    projField.populate(_confDistinctValues(_seed, 'project'));
    _applyCachedTaskDefaults(areaField, projField);   // [TASK_DEFAULTS_INSTANT_V1] present at first paint, before any fetch
    _applyTaskDefaults(areaField, projField, fieldsEl);   // [TASK_DEFAULTS_PREFILL_V1]
    _applyClassify(areaField, projField, fieldsEl);   // [TASK_CLASSIFY_OPUS_V1] auto-select when Opus returns
    fetch(API_BASE + '/tasks', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) {
        if (!fieldsEl || !fieldsEl.isConnected) return;   // user navigated away
        const all = (d && Array.isArray(d.tasks)) ? d.tasks : [];
        areaField.populate(_confDistinctValues(all, 'area'));
        projField.populate(_confDistinctValues(all, 'project'));
        _applyTaskDefaults(areaField, projField, fieldsEl);   // [TASK_DEFAULTS_PREFILL_V1] seed may not have held it
      })
      .catch(function () {});
    p.querySelector('#conf-t-back').onclick = _confModalRootView;
    p.querySelector('#conf-t-cancel2').onclick = function () { closeConfTaskModal(true); };
    const createBtn = p.querySelector('#conf-t-create');
    createBtn.onclick = function () {
      const title = (titleEl.value || '').replace(/\s+/g, ' ').trim();
      const errEl = p.querySelector('#conf-t-err');
      if (title.length < 3) { if (errEl) errEl.textContent = 'The title must be at least 3 characters.'; return; }
      createBtn.disabled = true; createBtn.textContent = 'Creating\u2026';
      const _area = areaField.getValue(), _project = projField.getValue();   // [TASK_DEFAULTS_PREFILL_V1]
      ccbCreateTaskChecked({ title: title, description: (descEl.value || '').trim(), area: _area, project: _project, rememberDefaults: true })   // [TASK_DUPCHECK_V1]
        .then(function (res) {
          if (res.cancelled) { createBtn.disabled = false; createBtn.textContent = 'Create and start'; return; }
          if (!res.ok || !res.j || !res.j.file) throw new Error((res.j && res.j.error) || 'error');
          if (!res.existing) _noteTaskDefaults(_area, _project);
          const _t = { id: String(res.j.id || ''), file: String(res.j.file || ''), title: String(res.j.title || title) };
          // [TASKROOM_TITLE_V1] Stage the room title BEFORE the start: submitConfStart is
          // what starts the conference AND performs the server-side link. The confirm
          // (z-index 200) must not sit under this modal (9999), so close the UI first —
          // closeConfTaskModalUI keeps pendingConfStart intact. A declined or failed
          // rename must never stop the start.
          closeConfTaskModalUI();
          return _trApply({ taskId: _t.id, taskTitle: _t.title, roomKey: currentRoomId, sessionId: currentSessionId || null, existingTask: !!res.existing })
            .catch(function () { return false; })
            .then(function () { try { submitConfStart('linked', _t); } catch (e) {} });
        })
        .catch(function () { createBtn.disabled = false; createBtn.textContent = 'Create and start'; if (errEl) errEl.textContent = 'Could not create the task. Try again.'; });
    };
    setTimeout(function () { try { titleEl.focus(); titleEl.setSelectionRange(titleEl.value.length, titleEl.value.length); } catch (e) {} }, 0);
  }

  // [ENGINE_GLOBAL_ONLY_V1] Every room runs the one global engine.
  function effectiveEngine(rid) { return globalEngine; }
  function applyEngineMeta(d) {
    if (!d) return;
    globalEngine = (d.engine === 'codex') ? 'codex' : 'claude';
    codexEnabled = !!d.codexEnabled;
    applyEngineAccounts(d.engineAccounts);
    if (typeof updateTitlebar === 'function') updateTitlebar();
  }
  (async () => { try { const _d = await (await fetch(API_BASE + '/accounts?roomId=' + encodeURIComponent(currentRoomId || ''), { cache: 'no-store' })).json(); if (_d && _d.ok) applyEngineMeta(_d); } catch {} })();
  if (_PRB || _RV) setVncRoom(currentRoomId);   // point the live panel at this room's own browser
  let storedMsgData        = [];
  // ── [HIDE_BUBBLE_V1] Per-bubble hide (UI-only, all viewers, reversible) ──────
  let _hiddenMids = new Set();
  let _showHidden = false;
  function setHiddenMids(list) { _hiddenMids = new Set(Array.isArray(list) ? list : []); applyHiddenBubbles(); updateHiddenBar(); }
  function _hbSend(mid, hide) {
    try { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: hide ? 'hide_message' : 'unhide_message', sessionId: currentSessionId, roomId: currentRoomId, mid: mid })); } catch (e) {}
  }
  var _HB_SEL = '.msg-user,.msg-assistant,.msg-tool,.msg-question';
  function _hbHash(s) { var h = 0; for (var i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; } return (h >>> 0).toString(36); }
  function _hbKey(el) {
    var role = el.classList.contains('msg-user') ? 'u' : el.classList.contains('msg-assistant') ? 'a' : el.classList.contains('msg-tool') ? 't' : el.classList.contains('msg-question') ? 'q' : 'x';
    var c = el.cloneNode(true); var d = c.querySelector('.ccb-del'); if (d && d.parentNode) d.parentNode.removeChild(d);
    var txt = (c.textContent || '').replace(/\s+/g, ' ').trim();
    return role + ':' + txt.length + ':' + _hbHash(txt);
  }
  function applyHiddenBubbles() {
    try {
      messagesEl.querySelectorAll(_HB_SEL).forEach(function (el) {
        if (el.dataset.role === 'thinking' || el.dataset.role === 'activity') return;
        var hidden = _hiddenMids.has(_hbKey(el));
        el.classList.toggle('ccb-hidden', hidden);
        el.classList.toggle('ccb-reveal', hidden && _showHidden);
        var btn = el.querySelector(':scope > .ccb-del');
        if (btn) btn.textContent = hidden ? '\u21A9' : '\u2715';
      });
    } catch (e) {}
  }
  function decorateBubbles() {
    try {
      messagesEl.querySelectorAll(_HB_SEL).forEach(function (el) {
        if (el.dataset.role === 'thinking' || el.dataset.role === 'activity') return;
        if (el.querySelector(':scope > .ccb-del')) return;
        var b = document.createElement('span');
        b.className = 'ccb-del';
        b.title = 'Hide this message for everyone (reversible)';
        b.textContent = '\u2715';
        el.appendChild(b);
      });
    } catch (e) {}
  }
  function updateHiddenBar() {
    try {
      var bar = document.getElementById('ccbHiddenBar');
      var n = _hiddenMids.size;
      if (!n) { if (bar) bar.style.display = 'none'; return; }
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'ccbHiddenBar';
        bar.addEventListener('click', function () { _showHidden = !_showHidden; applyHiddenBubbles(); updateHiddenBar(); });
        (messagesEl.parentNode || document.body).insertBefore(bar, messagesEl);
      }
      bar.style.display = '';
      bar.textContent = (_showHidden ? '\uD83D\uDE48 Hiding ' : '\uD83D\uDC41 Showing ') + n + ' hidden message' + (n === 1 ? '' : 's') + ' \u2014 click to ' + (_showHidden ? 'hide' : 'reveal');
    } catch (e) {}
  }
  var _hbObserver = null, _hbTimer = null;
  function ensureHideObserver() {
    if (_hbObserver || !messagesEl) return;
    if (!document.getElementById('ccbHideStyle')) {
      var st = document.createElement('style');
      st.id = 'ccbHideStyle';
      st.textContent = '.msg,.msg-tool,.msg-question{position:relative}'
        + '.ccb-del{position:absolute;top:3px;right:5px;width:18px;height:18px;line-height:18px;text-align:center;border-radius:4px;font-size:12px;color:#9ca3af;background:rgba(0,0,0,.28);opacity:0;cursor:pointer;user-select:none;transition:opacity .12s;z-index:4}'
        + '.msg:hover>.ccb-del,.msg-tool:hover>.ccb-del,.msg-question:hover>.ccb-del{opacity:.85}'
        + '.ccb-del:hover{color:#f87171;background:rgba(0,0,0,.5)}'
        + '.ccb-hidden{display:none !important}'
        + '.ccb-hidden.ccb-reveal{display:block !important;opacity:.45;outline:1px dashed #f87171}'
        + '#ccbHiddenBar{font-size:11px;color:#9ca3af;background:rgba(248,113,113,.08);border:1px solid rgba(248,113,113,.25);border-radius:6px;padding:3px 8px;margin:4px 8px;cursor:pointer;text-align:center;user-select:none}';
      document.head.appendChild(st);
    }
    _hbObserver = new MutationObserver(function () {
      clearTimeout(_hbTimer);
      _hbTimer = setTimeout(function () { decorateBubbles(); applyHiddenBubbles(); }, 30);
    });
    _hbObserver.observe(messagesEl, { childList: true, subtree: true });
    messagesEl.addEventListener('click', function (ev) {
      var btn = ev.target.closest && ev.target.closest('.ccb-del');
      if (!btn) return;
      ev.preventDefault(); ev.stopPropagation();
      var host = btn.closest(_HB_SEL);
      if (!host) return;
      var key = _hbKey(host);
      _hbSend(key, !_hiddenMids.has(key));
    });
    decorateBubbles(); applyHiddenBubbles(); updateHiddenBar();
  }
  let lastAssistantDataIdx = -1;
  let lastToolDataIdx      = -1;
  let _restoring           = false;

  let pendingTaskLink = null;   // task file awaiting its new session id (see openTaskChat)

  // [ROOM_TASK_ASSOC_V1] First-message task association for NORMAL rooms (conference parity).
  let _roomStartGuard = false;     // a room-start modal is open / its async choice is in flight
  let _roomStartPending = null;    // captured first-message snapshot {text, echo, attachments}; dispatched EXACTLY once
  let pendingRoomTaskLink = null;  // deferred link record, identity-bound to the originating draft room
  let _applyingRoomLink = false;   // _rtPost in flight (makes Retry double-clicks safe)
  let _inheritedParentTask = [];   // [ROOM_TASK_INHERIT_V1] parent room's task(s) to offer inheriting in the room-start modal

  let _saveTimer = null;
  function saveToStorage() {
    if (_restoring || !currentSessionId) return;
    // [CONFERENCE_HISTORY_V1] During a conf replay (_suppressSave) or a running
    // conference (activeConf), the server owns /history (served from the authoritative
    // conference log), so never POST render/stream output back — it would recreate the
    // divergent record that caused the jumbling.
    if (_suppressSave) return;   // [CONF_ROWID_V1] activeConf no longer blocks the save: conf: rows are filtered out below and the server rejects them by namespace
    // [XENGINE_STALESAVE_V1] On a bare (unpinned) load, currentSessionId is seeded
    // from the global localStorage key and can be a STALE id (e.g. a Codex thread
    // id). Persisting the first reply-less turn under it materialises an orphan
    // "second room". Defer: keep the message in storedMsgData and let the next save
    // (once the reply lands and the real session id is pinned) write it to the
    // correct room. Only skips the narrow fork case; all other saves are unchanged.
    if (!PINNED_ROOM
        && !String(currentSessionId).startsWith('draft-')
        && !(storedMsgData || []).some(function (m) { return m && m.type === 'assistant'; })) {
      return;
    }
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        // [CONF_HEAL_V1] proto:2 + full:true DECLARE what this payload is (a complete
        // client-side snapshot, every row stamped) instead of leaving the server to
        // guess from its shape. An undeclared mid-less payload is refused, not
        // half-written, so a save can never silently lose a message again.
        ws.send(JSON.stringify({ type: 'save_history', proto: 2, full: true, sessionId: currentSessionId, messages: saveableRows(storedMsgData) }));   // [CONF_ROWID_V1] never ship server-owned rows
      }
    }, 400);
  }
  async function fetchAndRestoreHistory(sessionId) {
    const epoch = roomEpoch;   // room may change while we await the fetch
    // [HISTCACHE_V1] Tail-first: paint the most recent slice instantly (cheap server-side
    // tail read / in-memory rows), then fetch the full reconciled history in the background
    // so older turns + tool cards fill in without a big room blocking the first paint.
    const apply = (data) => {
      if (roomEpoch !== epoch) return false;   // user switched rooms mid-fetch — never repaint stale history
      if (!(data && data.messages && data.messages.length > 0)) return false;
      if (Array.isArray(data.hiddenMids)) setHiddenMids(data.hiddenMids);
      renderStoredDisplay(data.messages);
      roomServerConfirmed = true;   // [ROOMLINK_V1] server has real history for this room
      if (pendingLinkRoomId && (sessionId === pendingLinkRoomId || currentRoomId === pendingLinkRoomId)) pendingLinkRoomId = null;
      hideRoomUnresolved();
      if (typeof refreshCopyLinkBtn === 'function') refreshCopyLinkBtn();
      return true;
    };
    try {
      try {
        const rt = await fetch(`${API_BASE}/history/${sessionId}?tail=60`, { cache: 'no-store' });
        if (rt.ok) { const td = await rt.json(); if (roomEpoch !== epoch) return; apply(td); }
      } catch {}
      const res = await fetch(`${API_BASE}/history/${sessionId}`, { cache: 'no-store' });
      const data = await res.json();
      if (roomEpoch !== epoch) return;
      apply(data);
    } catch {}
  }

  // ── Markdown helper ────────────────────────────────────────────────────────
  function renderMd(el, text) {
    if (typeof marked !== 'undefined') {
      el.innerHTML = marked.parse(text, { breaks: true, gfm: true });
    } else {
      el.textContent = text;
    }
  }

  // ── Toast ──────────────────────────────────────────────────────────────────
  window.showToast = function (m, t) { return showToast(m, t); };   // [PROJECTS_V2] used by projects.js
  function showToast(msg, type = 'info') {
    const c = $('toast-container');
    if (!c) return;
    const t = document.createElement('div');
    t.className = `toast toast-${type}`;
    t.textContent = msg;
    c.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 4000);
  }

  // ── Context warning banner ────────────────────────────────────────────────
  function showContextWarning(pct) {
    if (contextBanner) {
      contextBanner.querySelector('.ctx-pct').textContent = pct.toFixed(0) + '%';
      return;
    }
    contextBanner = document.createElement('div');
    contextBanner.className = 'ctx-warning';
    contextBanner.innerHTML =
      `<span>⚠ Context at <strong class="ctx-pct">${pct.toFixed(0)}%</strong> — compact to free space?</span>` +
      `<button class="ctx-btn-compact">Compact now</button>` +
      `<button class="ctx-btn-dismiss">✕</button>`;
    contextBanner.querySelector('.ctx-btn-compact').onclick = () => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'compact' }));
        showToast('Compacting conversation…', 'info');
        hideContextWarning();
      }
    };
    contextBanner.querySelector('.ctx-btn-dismiss').onclick = hideContextWarning;
    messagesEl.parentNode.insertBefore(contextBanner, messagesEl);
  }

  function hideContextWarning() {
    contextBanner?.remove();
    contextBanner = null;
  }

  // [COMPACT_NUDGE_V1] Each compaction is a LOSSY summarisation, so a room that has
  // compacted several times is bleeding older context ("doesn't remember two chats
  // ago"). The bridge auto-compacts at ~100k tokens, so a long-lived room shreds
  // itself repeatedly. Count compactions per room; past a threshold, nudge a new one.
  const COMPACT_NUDGE_AT = 3;
  const compactKey = (rid) => 'ccb-compactions::' + (rid || currentRoomId);
  function compactCount(rid) { try { return parseInt(localStorage.getItem(compactKey(rid)) || '0', 10) || 0; } catch { return 0; } }
  let compactNudgeEl = null;
  function hideCompactNudge() { if (compactNudgeEl) { compactNudgeEl.remove(); compactNudgeEl = null; } }
  function showCompactNudge(n) { return; // [COMPACT_NUDGE_DISABLED] banner removed at user request
    if (compactNudgeEl) { const s = compactNudgeEl.querySelector('.cn-n'); if (s) s.textContent = n; return; }
    compactNudgeEl = document.createElement('div');
    compactNudgeEl.className = 'ctx-warning';
    compactNudgeEl.innerHTML =
      '<span>\uD83E\uDDF9 This room has compacted <strong class="cn-n">' + n + '</strong> times \u2014 older context is being summarised away. Start a fresh room to keep full context.</span>' +
      '<button class="cn-new">+ New room</button>' +
      '<button class="cn-dismiss">Dismiss</button>';
    compactNudgeEl.querySelector('.cn-new').onclick = () => { hideCompactNudge(); if (typeof newRoom === 'function') newRoom(); };
    compactNudgeEl.querySelector('.cn-dismiss').onclick = hideCompactNudge;
    messagesEl.parentNode.insertBefore(compactNudgeEl, messagesEl);
  }
  function noteCompaction() {
    const n = compactCount(currentRoomId) + 1;
    try { localStorage.setItem(compactKey(currentRoomId), String(n)); } catch {}
    if (n >= COMPACT_NUDGE_AT) showCompactNudge(n);
  }
  function refreshCompactNudge(rid) {
    hideCompactNudge();
    const n = compactCount(rid);
    if (n >= COMPACT_NUDGE_AT) showCompactNudge(n);
  }

  // ── DOM helpers ────────────────────────────────────────────────────────────
  function appendMsg(role, text, opts) {   // [CONF_ROWID_V1] opts.mid pins a server-owned id
    try { ensureHideObserver(); } catch (e) {}   // [HIDE_BUBBLE_V2] start decorating as soon as any bubble exists
    removeThinking();
    const div = document.createElement('div');

    if (role === 'thinking') {
      div.className = 'msg msg-thinking';
      div.dataset.role = 'thinking';
      div.innerHTML = '<div class="spinner"></div><span>Claude is thinking…</span>';
      messagesEl.appendChild(div);
      scrollBottom();
      return null;
    }

    div.className = `msg msg-${role}`;

    if (role === 'assistant') {
      div.style.whiteSpace = 'normal';
      if (currentTurnEngine) div.dataset.engine = currentTurnEngine;
      if (currentTurnAccount && currentTurnAccount.label) div.dataset.account = currentTurnAccount.label;   // [ACCT_PANE_ISO_V1]
      renderMd(div, text || '');
    } else {
      div.textContent = text || '';
    }

    messagesEl.appendChild(div);
    scrollBottom();

    if (!_restoring) {
      const rec = stampRow({ type: role, text: text || '' }, opts);   // [CONF_ROWID_V1]
      if (role === 'assistant' && currentTurnEngine) rec.engine = currentTurnEngine;
      if (role === 'assistant' && currentTurnAccount) rec.account = currentTurnAccount;   // [ACCT_PANE_ISO_V1] immutable per-turn attribution
      storedMsgData.push(rec);
      if (role === 'assistant') lastAssistantDataIdx = storedMsgData.length - 1;
      saveToStorage();
    }
    if (div && !_restoring && storedMsgData.length) {
      const _r = storedMsgData[storedMsgData.length - 1];
      if (_r && _r.mid) div.dataset.mid = _r.mid;   // [CONF_ROWID_V1] DOM carries the join key
      applyStamp(div, _r && _r.ts);                 // [BUBBLE_TS_V1]
    }
    if (div && _restoring) applyStamp(div, opts && opts.ts);   // [BUBBLE_TS_V1] replay keeps the original instant

    return div;
  }

  // [WAKE_V1] scheduled-wakeup card lifecycle rendering
  const _pendingWakeStates = {};
  function _wakeRel(ts) {
    if (!ts) return '';
    const d = Math.round((ts - Date.now()) / 1000);
    const a = Math.abs(d);
    let s; if (a < 90) s = a + 's'; else if (a < 5400) s = Math.round(a / 60) + ' min'; else s = Math.round(a / 3600) + ' h';
    return d >= 0 ? ('in ' + s) : (s + ' ago');
  }
  function _wakeLabel(w) {
    switch (w.state) {
      case 'scheduled':    return '\u23F0 Wake-up scheduled \u2014 fires ' + _wakeRel(w.expectedFireAt || w.dueAt);
      case 'firing':       return '\u23F0 Wake-up firing\u2026';
      case 'completed':    return '\u2713 Wake-up fired' + (w.native ? ' (native)' : '');
      case 'rate_limited': return '\u23F3 Wake-up delayed (usage limit) \u2014 retry ' + _wakeRel(w.nextRetryAt);
      case 'failed':       return '\u26A0 Wake-up failed: ' + (w.lastError || 'unknown');
      case 'canceled':     return 'Wake-up canceled';
      case 'superseded':   return 'Wake-up superseded';
      default:             return 'Wake-up: ' + w.state;
    }
  }
  function applyWakeState(w) {
    if (!w || !w.toolUseId) return;
    _pendingWakeStates[w.toolUseId] = w;
    let card = null;
    try { card = document.querySelector('.msg-tool[data-tool-id="' + (window.CSS && CSS.escape ? CSS.escape(w.toolUseId) : w.toolUseId) + '"]'); } catch (e) { card = null; }
    if (!card) return;   // card not rendered yet; _drainWakeStates retries
    const res = card.querySelector('[data-role="tool-result"]');
    if (res) {
      card.querySelector('.tool-spin') && card.querySelector('.tool-spin').remove();
      res.classList.remove('pending');
      res.className = 'tool-result';
      res.textContent = _wakeLabel(w);
    }
    delete _pendingWakeStates[w.toolUseId];
  }
  function _drainWakeStates() { for (const k of Object.keys(_pendingWakeStates)) applyWakeState(_pendingWakeStates[k]); }
  if (!window.__wakeDrainTimer) window.__wakeDrainTimer = setInterval(_drainWakeStates, 2000);

  function appendToolMsg(name, args, id, opts) {
    removeThinking();

    // [ASK_QUESTION_V1] AskUserQuestion renders as an interactive widget, not raw JSON.
    if (name === 'AskUserQuestion' && args && Array.isArray(args.questions)) {
      const qwrap = buildQuestionWidget(args, id, (opts && opts.answered) || null);
      messagesEl.appendChild(qwrap);
      scrollBottom();
      lastToolEl = qwrap;
      if (!_restoring) {
        const _qrec = stampRow({ type: 'tool', toolName: name, args, result: null, id: id || null, answered: (opts && opts.answered) || null }, opts);   // [CONF_ROWID_V1]
        storedMsgData.push(_qrec);
        lastToolDataIdx = storedMsgData.length - 1;
        try { qwrap.dataset.mid = _qrec.mid; } catch (e) {}
        applyStamp(qwrap, _qrec.ts);   // [BUBBLE_TS_V1]
        saveToStorage();
      }
      if (_restoring) applyStamp(qwrap, opts && opts.ts);   // [BUBBLE_TS_V1]
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'msg-tool';
    if (id) wrap.dataset.toolId = id;   // [WAKE_V1] locate ScheduleWakeup cards by tool_use id

    const header = document.createElement('div');
    header.className = 'tool-header';

    const icon  = document.createElement('span');
    icon.className = 'tool-icon';
    icon.textContent = '⚙';

    const nameEl = document.createElement('span');
    nameEl.className = 'tool-name-text';
    nameEl.textContent = name || 'tool';

    const caret = document.createElement('span');
    caret.className = 'tool-caret';
    caret.textContent = '›';

    header.appendChild(icon);
    header.appendChild(nameEl);
    header.appendChild(caret);

    const body = document.createElement('div');
    body.className = 'tool-body';

    const argsEl = document.createElement('pre');
    argsEl.className = 'tool-args';
    argsEl.textContent = args ? JSON.stringify(args, null, 2) : '';

    const resEl = document.createElement('pre');
    resEl.className = 'tool-result pending';
    resEl.textContent = '…running';
    resEl.dataset.role = 'tool-result';

    body.appendChild(argsEl);
    body.appendChild(resEl);

    let expanded = false;
    header.addEventListener('click', () => {
      expanded = !expanded;
      body.style.display  = expanded ? 'block' : 'none';
      caret.style.transform = expanded ? 'rotate(90deg)' : '';
    });

    wrap.appendChild(header);
    wrap.appendChild(body);
    messagesEl.appendChild(wrap);
    scrollBottom();
    lastToolEl = wrap;

    if (!_restoring) {
      const _trec = stampRow({ type: 'tool', toolName: name, args, result: null, id: id || null }, opts);   // [CONF_ROWID_V1]
      storedMsgData.push(_trec);
      lastToolDataIdx = storedMsgData.length - 1;
      try { wrap.dataset.mid = _trec.mid; } catch (e) {}
      applyStamp(wrap, _trec.ts);   // [BUBBLE_TS_V1]
      saveToStorage();
    }
    if (_restoring) applyStamp(wrap, opts && opts.ts);   // [BUBBLE_TS_V1]
  }

  function updateLastToolResult(content) {
    if (!lastToolEl) return;
    lastToolEl.querySelector('.tool-spin')?.remove();
    const resEl = lastToolEl.querySelector('[data-role="tool-result"]');
    if (resEl) {
      resEl.classList.remove('pending');
      resEl.className = 'tool-result';
      const truncated = String(content).slice(0, 600);
      resEl.textContent = truncated + (String(content).length > 600 ? '…' : '');
    }
    if (!_restoring && lastToolDataIdx >= 0) {
      storedMsgData[lastToolDataIdx].result = String(content).slice(0, 600);
      bumpRow(storedMsgData[lastToolDataIdx]);   // [CONF_ROWID_V1] a newer rev wins over a stale save
      saveToStorage();
    }
  }

  function removeThinking() {
    messagesEl.querySelector('[data-role="thinking"]')?.remove();
  }

  function scrollBottom() { messagesEl.scrollTop = messagesEl.scrollHeight; }
  function setStatus(t)   { (statusText || statusBar).textContent = t; }

  // Deterministic, client-side map from a tool call to a plain-language intent.
  // Uses only data already in the stream — zero extra model cost.
  function toolIntent(name, input) {
    const n = name || 'tool';
    const i = input || {};
    const base = (p) => { try { return String(p).split('/').pop(); } catch { return p; } };
    const host = (u) => { try { return new URL(u).host; } catch { return u; } };
    const clip = (s, len = 60) => { s = String(s == null ? '' : s); return s.length > len ? s.slice(0, len) + '…' : s; };
    switch (n) {
      case 'Read':         return `Reading ${base(i.file_path) || 'a file'}`;
      case 'Write':        return `Writing ${base(i.file_path) || 'a file'}`;
      case 'Edit':         return `Editing ${base(i.file_path) || 'a file'}`;
      case 'NotebookEdit': return `Editing ${base(i.notebook_path) || 'a notebook'}`;
      case 'Bash':         return i.description ? `Running: ${clip(i.description)}` : 'Running a command';
      case 'Grep':         return `Searching for “${clip(i.pattern, 40)}”`;
      case 'Glob':         return `Finding files: ${clip(i.pattern, 40)}`;
      case 'WebSearch':    return `Searching the web: “${clip(i.query, 40)}”`;
      case 'WebFetch':     return `Fetching ${host(i.url) || 'a page'}`;
      case 'Task':         return 'Running a subtask';
      case 'TaskCreate':   return 'Creating a task';
      case 'TaskUpdate':   return 'Updating a task';
      case 'TaskList':     return 'Checking tasks';
    }
    if (n.startsWith('mcp__playwright__browser_')) {
      const act = n.replace('mcp__playwright__browser_', '');
      const map = {
        navigate: `Browsing to ${host(i.url) || 'a page'}`,
        navigate_back: 'Going back',
        click: `Clicking ${clip(i.element, 30) || 'an element'}`,
        type: `Typing ${clip(i.text, 30)}`,
        fill_form: 'Filling a form',
        select_option: 'Selecting an option',
        snapshot: 'Reading the page',
        take_screenshot: 'Taking a screenshot',
        wait_for: 'Waiting on the page',
        evaluate: 'Running a page script',
        press_key: `Pressing ${i.key || 'a key'}`,
        hover: 'Hovering on the page',
        tabs: 'Managing browser tabs',
        close: 'Closing the browser',
      };
      return map[act] || `Browser: ${act.replace(/_/g, ' ')}`;
    }
    if (n.startsWith('mcp__')) return `Using ${n.replace(/^mcp__/, '').replace(/__/g, ' / ')}`;
    return `Using ${n}`;
  }

  // Single turn-scoped indicator: one spinner + intent line, always pinned to
  // the bottom of the conversation while a turn is active.
  function setActivity(label) {
    if (!activityEl) {
      activityEl = document.createElement('div');
      activityEl.className = 'msg msg-activity';
      activityEl.dataset.role = 'activity';
      activityEl.innerHTML = '<div class="spinner"></div><span class="activity-text"></span>';
    }
    const t = activityEl.querySelector('.activity-text');
    if (t) t.textContent = label || 'Working…';
    messagesEl.appendChild(activityEl); // re-append => stays last, below tool rows
    scrollBottom();
  }
  function clearActivity() { activityEl?.remove(); activityEl = null; }

  function setBusy(b) {
    busy = b;
    try { _liveTurnRoom = b ? currentRoomId : null; if (typeof _updateRoomDots === "function") _updateRoomDots(); } catch (e) {}   // [GSD_ROOM_SPIN_V1]
    if (busySpin) busySpin.classList.toggle('busy-hidden', !b);
    if (b) { if (statusText) statusText.textContent = 'Working…'; }
    else {
      document.querySelectorAll('.tool-spin').forEach(e => e.remove());
      clearActivity();
    }
  }

  // ── Stall watchdog ─────────────────────────────────────────────────────────
  // While a turn is in flight, if no output arrives for STALL_MS and the socket
  // is up, probe the server for the room's real state. A missed 'done' (socket
  // blip) otherwise leaves the spinner stuck forever; this self-recovers it.
  function startStallWatch() {
    stopStallWatch();
    stallTimer = setInterval(() => {
      if (!busy) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;   // onclose handles reconnect
      if (Date.now() - lastStreamAt < STALL_MS) return;
      try { ws.send(JSON.stringify({ type: 'status_query' })); } catch {}
    }, 15_000);
  }
  function stopStallWatch() { clearInterval(stallTimer); stallTimer = null; }

  // ── Last-question highlight ────────────────────────────────────────────────
  // Pull the final question the assistant asked (last '?'-terminated sentence,
  // capped ~30 words) from the newest assistant bubble and show it as a distinct
  // highlighted callout, so the pending ask is always easy to spot.
  function extractLastQuestion(text) {
    if (!text) return '';
    const clean = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
    const m = clean.match(/[^.!?\n]*\?/g);
    if (!m || !m.length) return '';
    let q = m[m.length - 1].replace(/^[\s\-*>#0-9.)]+/, '').trim();
    const w = q.split(/\s+/);
    if (w.length > 30) q = w.slice(0, 30).join(' ') + '…';
    return q;
  }
  function updateLastQuestion() {
    messagesEl.querySelectorAll('.last-q').forEach(e => e.remove());
    const bubbles = messagesEl.querySelectorAll('.msg-assistant');
    if (!bubbles.length) return;
    const last = bubbles[bubbles.length - 1];
    const q = extractLastQuestion(last.textContent || '');
    if (!q) return;
    const box = document.createElement('div');
    box.className = 'last-q';
    box.textContent = '❓ ' + q;
    box.style.cssText = 'margin-top:8px;padding:7px 10px;border-left:3px solid #f5b301;'
      + 'background:rgba(245,179,1,0.12);border-radius:6px;font-weight:600;font-size:0.92em;line-height:1.35;';
    last.appendChild(box);
  }
  function clearLastQuestion() { messagesEl.querySelectorAll('.last-q').forEach(e => e.remove()); }

  // ── Server message handler ─────────────────────────────────────────────────
  function handleMsg(msg) {
    switch (msg.type) {

      case 'pong': break;

      // [ASK_QUESTION_V1] Answer acknowledged / expired for an AskUserQuestion widget.
      case 'wake_state': { try { applyWakeState(msg.wake); } catch (e) {} return; }   // [WAKE_V1]
      case 'question_ack': {
        const w = _questionWidgets[msg.tool_use_id];
        const map = w ? w.getMap() : null;
        if (w) w.markAnswered(map);
        try {
          for (const r of storedMsgData) { if (r && r.type === 'tool' && r.id === msg.tool_use_id) { r.answered = map || {}; } }
          saveToStorage();
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'save_history', proto: 2, full: true, sessionId: currentSessionId, messages: saveableRows(storedMsgData) }));   // [CONF_HEAL_V1] declared snapshot
        } catch (e) {}
        break;
      }
      case 'question_expired': {
        const w = _questionWidgets[msg.tool_use_id];
        if (w) w.markExpired();
        _submittedQuestionIds.delete(msg.tool_use_id);
        break;
      }

      // [CONFERENCE_V1] server-orchestrated collaboration events
      case 'conf_started':
        confCommitPending(msg.reqId);   // [CONF_TASK_ASSOC_V1] deferred commit-once (append + clear)
        confState = { status: 'running', task: (msg.task || null), startReqId: (msg.reqId || null), stage: msg.stage || 'diagnosis', stageLabel: msg.stageLabel, subphase: 'lead', round: 1, maxRounds: msg.maxRounds, leadEngine: msg.leadEngine, reviewEngine: msg.reviewEngine };   /* [CONFERENCE_V2] */
        activeConf = true; renderConfBanner();
        appendMsg('user', '\uD83E\uDD1D Conference started \u2014 lead: ' + confEngineLabel(msg.leadEngine) + ', reviewer: ' + confEngineLabel(msg.reviewEngine) + ' (up to ' + msg.maxRounds + ' rounds)');
        break;
      case 'conf_status':
        confIdentNote(msg);   // [CONF_USERROW_IDENTITY_V1]
        confAdoptMode(msg.status, msg.roomId);   // [CONF_MODE_AUTHORITATIVE_V4] every status, INCLUDING idle, settles adopted mode first
        if (msg.status === 'idle') { resetConfUI(); break; }   // [CONFERENCE_ROOMSWITCH_V1] authoritative: no conference in this room
        confState = { status: msg.status, task: (msg.task || null), startReqId: (msg.startReqId || null), stage: msg.stage, stageLabel: msg.stageLabel, subphase: msg.subphase, restriction: msg.restriction, round: msg.round, maxRounds: msg.maxRounds, leadEngine: msg.leadEngine, reviewEngine: msg.reviewEngine, nextEngine: msg.nextEngine, reason: msg.reason }; confReconcilePending(msg.startReqId);   /* [CONFERENCE_V2] */
        activeConf = (msg.status === 'running'); renderConfBanner();   // [CONF_MODE_AUTHORITATIVE_V4] adoption already applied above
        break;
      case 'conf_turn':
        confStreamEngine = msg.engine;
        confStreamTurnId = msg.turnId || null;   // [CONFERENCE_HISTORY_V1] identity for this turn's stream + bubble
        currentTurnEngine = msg.engine === 'codex' ? 'codex' : 'claude';   // colour the streamed bubble for the right engine
        confDivider(msg.engine, msg.role, msg.round, msg.stageLabel, msg.ts);   /* [CONFERENCE_V2] [BUBBLE_TS_V1] */
        if (msg.turnId) confDividerByTurn[msg.turnId] = true;   // [CONFERENCE_HISTORY_V1] this turn's divider is now on screen
        break;
      case 'conf_msg': {
        // [CONFERENCE_HISTORY_V1] Reconcile by STABLE turn id. If this turn streamed a
        // live preview bubble, REPLACE its content with the clean (verdict-stripped)
        // authoritative text. If it produced no streamed bubble (e.g. a reviewer turn
        // whose engine didn't stream, or 'done' already cleared the global), APPEND a
        // body under the divider that conf_turn already placed — so reviewer turns are
        // never body-less and Claude turns are never duplicated.
        const _tid = msg.turnId || null;
        const _clean = confStripVerdict(msg.text || '');
        // Reconcile ONLY by stable turn id. The currentAssistantEl fallback is TURN-SAFE:
        // adopt it only when it is unkeyed (an untagged live preview always belongs to the
        // current turn) or its turnId matches THIS message. This guarantees that a stale
        // deferred-sync repaint — which wipes the in-flight turn's divider + preview and
        // can leave currentAssistantEl referencing a DIFFERENT (older) synced bubble —
        // can never overwrite that other turn's content.
        let _el = (_tid && confBubbleByTurn[_tid]) || null;
        if (!_el && currentAssistantEl) {
          const _cur = currentAssistantEl.dataset ? currentAssistantEl.dataset.turnId : null;
          if (!_cur || _cur === _tid) _el = currentAssistantEl;
        }
        if (_el) { renderMd(_el, _clean); }
        else {
          // No bubble for this turn (never streamed, OR a deferred-sync repaint erased its
          // preview + divider). Redraw the divider from the message's own identity fields
          // (conclusions have none) so the divider/body pairing is always preserved, then
          // append the body.
          if (_tid && msg.role && msg.role !== 'conclusion' && !confDividerByTurn[_tid]) { confDivider(msg.engine, msg.role, msg.round, msg.stageLabel, msg.ts); confDividerByTurn[_tid] = true; }
          _el = appendMsg('assistant', _clean, { ts: msg.ts });   // [BUBBLE_TS_V1]
        }
        if (_el) { if (msg.engine) _el.dataset.engine = msg.engine; if (_tid) { _el.dataset.turnId = _tid; _el.dataset.mid = confRowMid(_tid); confBubbleByTurn[_tid] = _el; } applyStamp(_el, msg.ts); }   // [CONF_ROWID_V1] [BUBBLE_TS_V1] server instant wins over the optimistic one
        currentAssistantEl = null; currentAssistantText = '';
        break;
      }
      case 'conf_need_task':   // [CONF_TASK_ASSOC_V1] server requires an explicit, valid task decision
        if (pendingConfStart && (!msg.reqId || pendingConfStart.reqId === msg.reqId)) {
          confAwaitingAck = false;
          openConfTaskModal(null, true);
          showToast(msg.reason === 'task' ? 'That task no longer exists \u2014 pick another option' : 'Choose a task option to continue', 'warning');
        } else {
          // [CONF_USERROW_IDENTITY_V1] If this was an interjection we optimistically painted
          // (stale client conference state), that recovery removes the row AND hands the words
          // back; only fall through to the generic path when there was nothing pending.
          if (!confPendRecoverByText(msg.roomId || currentRoomId, msg.text)) {
            confRecoverRejected(msg.text, msg.roomId);   // [CONF_NEEDTASK_RECOVER_V1] no pending start: never drop the words
          }
        }
        break;
      case 'conf_sync':
        renderConfSync(msg);
        break;
      case 'conf_policy':   /* [CONFERENCE_V2] */
        appendMsg('user', '\uD83D\uDEAB Policy: a disallowed action (' + (msg.detail || 'mutation') + ') was blocked during ' + (msg.stage || '') + '. The conference is paused for your review.');
        break;

      case 'status':
        setStatus(msg.text || '');
        if (/auto-compacting|compacting to free space/i.test(msg.text || '')) noteCompaction();
        break;

      // [CONF_USERROW_IDENTITY_V1] The server accepted this interjection and tells us the
      // canonical row id it assigned — which is the id we painted, so nothing to redraw.
      case 'conf_interject_ack':
        if (msg.mid && Number.isFinite(msg.ts)) {   // [BUBBLE_TS_V1]
          try { const _n = messagesEl.querySelector('[data-mid="' + msg.mid + '"]'); if (_n) applyStamp(_n, msg.ts); } catch (e) {}
          for (const _r of storedMsgData) { if (_r && _r.mid === msg.mid) { _r.ts = msg.ts; break; } }
        }
        confPendResolve(msg.roomId || currentRoomId, msg.interjectId);
        break;

      // A message sent from another device on this shared session.
      case 'user_msg': {
        const _umid = (typeof msg.mid === 'string' && msg.mid) ? msg.mid : null;   // [CONF_USERROW_IDENTITY_V1]
        // [BUBBLE_TS_V1] The server ratified (or replaced) this row's instant. Adopt it
        // BEFORE any early-return, so the sender's optimistic bubble is corrected too and
        // no device can display a different time — including at a minute boundary.
        if (_umid && Number.isFinite(msg.ts)) {
          try { const _n = messagesEl.querySelector('[data-mid="' + _umid + '"]'); if (_n) applyStamp(_n, msg.ts); } catch (e) {}
          for (const _r of storedMsgData) { if (_r && _r.mid === _umid) { _r.ts = msg.ts; break; } }
        }
        if (_umid && confPendResolveMid(currentRoomId, _umid)) break;   // our own send: already on screen under this id
        if (_umid) { try { if (messagesEl.querySelector('[data-mid="' + _umid + '"]')) break; } catch (e) {} }
        appendMsg('user', msg.text || '', { mid: _umid || null, ts: msg.ts });   // [BUBBLE_TS_V1]
        break;
      }

      // Full history pushed by server: a second device joining mid-session, OR an
      // authoritative resync after a mobile reconnect/foreground. [MOBILE_RESYNC_V1]
      case 'history_sync': {
        if (!Array.isArray(msg.messages)) break;
        const _tagged = (typeof msg.roomId === 'string' && !!msg.roomId);
        if (_tagged) {
          // [MOBILE_RESYNC_V1] Room identity is the SOLE acceptance gate; sessionId is metadata
          // only (a pinned room may legitimately keep a different currentSessionId). Do NOT
          // acknowledge the room's resync until the frame passes that gate.
          if (msg.roomId !== currentRoomId) break;                 // frame for a room we no longer show — never acks our resync
          _resyncInFlight = false;                                 // accepted for THIS room: the resync request is answered
          // An identity-matched frame is applied even when empty (clears stale rows) and even
          // over a non-empty transcript — this is the cure for mobile stale rehydration.
          if (!msg.messages.length && !msg.resync) break;          // an incidental empty push never clears; only an explicit resync does
          if (_pendingConfSync) break;                             // a conference frame is pending — conference wins
          if (busy || msg.processing) { _needResyncAfterTurn = true; break; }   // [MOBILE_RESYNC_V1] mid-stream (busy may be stale-false after ws.onclose reset — trust the server's processing flag): never clobber a live turn, reconcile with a FRESH pull at 'done'
          if (Array.isArray(msg.hiddenMids)) setHiddenMids(msg.hiddenMids); renderStoredDisplay(msg.messages);
          roomServerConfirmed = true;   // [ROOMLINK_V1] a tagged resync (server had S.sessionId) proves the room is real — confirm even when history is empty
          if (pendingLinkRoomId && (currentRoomId === pendingLinkRoomId)) pendingLinkRoomId = null;
          hideRoomUnresolved();
          if (typeof refreshCopyLinkBtn === 'function') refreshCopyLinkBtn();
        } else if (currentSessionId && msg.messages.length && !storedMsgData.length) {
          // Legacy (untagged) frame from an older server: original empty-view-only behaviour.
          if (Array.isArray(msg.hiddenMids)) setHiddenMids(msg.hiddenMids); renderStoredDisplay(msg.messages);
          roomServerConfirmed = true;   // [ROOMLINK_V1]
          if (pendingLinkRoomId && (currentSessionId === pendingLinkRoomId || currentRoomId === pendingLinkRoomId)) pendingLinkRoomId = null;
          hideRoomUnresolved();
          if (typeof refreshCopyLinkBtn === 'function') refreshCopyLinkBtn();
        }
        break;
      }

      case 'hidden_update':
        if (msg.roomId && msg.roomId !== currentRoomId) break;
        setHiddenMids(msg.hiddenMids || []);
        break;

      case 'thinking':
        currentAssistantEl   = null;
        currentAssistantText = '';
        lastToolEl = null;
        setBusy(true);
        lastStreamAt = Date.now();
        setActivity('Thinking…');
        break;

      case 'stream':
        lastStreamAt = Date.now();
        confStreamTurnId = ('confTurnId' in msg) ? (msg.confTurnId || null) : confStreamTurnId;   // [CONFERENCE_HISTORY_V1]
        handleStreamEvent(msg.data, msg.ts);   // [BUBBLE_TS_V1]
        break;

      case 'raw':
        // Unparseable line from claude — show as assistant text
        if (!currentAssistantEl) {
          currentAssistantText = '';
          currentAssistantEl   = appendMsg('assistant', '', { ts: msg.ts });   // [BUBBLE_TS_V1]
        }
        currentAssistantText += msg.text + '\n';
        renderMd(currentAssistantEl, currentAssistantText);
        scrollBottom();
        break;

      case 'done':
        // [TASK646C] Do NOT wipe the room's outbox here — that could erase a second, still-unACKed
        // send. The server now dedups completed reqIds, so a resend-after-completion simply re-ACKs.
        removeThinking();
        setBusy(false);
        currentAssistantEl   = null;
        currentAssistantText = '';
        lastToolEl = null;
        confStreamTurnId = null;   // [CONFERENCE_HISTORY_V1] turn finished; next stream re-tags
        updateLastQuestion();
        // [CONFERENCE_HISTORY_V1] Apply a conf_sync that arrived mid-stream (deferred,
        // not dropped) now that the view is idle.
        if (_pendingConfSync) { const _m = _pendingConfSync; _pendingConfSync = null; _needResyncAfterTurn = false; renderConfSync(_m); }   // [MOBILE_RESYNC_V1] conference wins over a deferred ordinary resync
        else if (_needResyncAfterTurn) { _needResyncAfterTurn = false; requestResync(); }   // [MOBILE_RESYNC_V1] pull FRESH authoritative state now the turn is idle
        break;

      case 'chat_ack':   // [TASK646] durably accepted (or deduped as a resend/replay) — stop tracking
        outboxRemove(msg.reqId);
        break;
      case 'chat_nack':  // [TASK646] server could not persist — safe to retry; keep the entry and resend shortly
        showToast('Message not saved yet — retrying…', 'warning');
        setTimeout(() => { try { outboxFlush(); } catch (e) {} }, 1500);
        break;
      case 'turn_failed': {   // [TASK646] turn killed abnormally (hang/reaper) — surface; do NOT auto-resend a possible runaway
        const _items = (Array.isArray(msg.items) && msg.items.length) ? msg.items
                      : (Array.isArray(msg.reqIds) ? msg.reqIds.map((r, i) => ({ reqId: r, text: i === 0 ? (msg.text || null) : null })) : []);
        _items.forEach(it => { if (it && it.reqId) outboxRemove(it.reqId); });
        (Array.isArray(msg.reqIds) ? msg.reqIds : []).forEach(outboxRemove);
        if (!msg.roomId || msg.roomId === currentRoomId) {
          removeThinking(); setBusy(false);
          const _texts = _items.map(it => it && it.text).filter(Boolean);
          const _first = _texts.length ? _texts[0] : (msg.text || null);
          if (_first && !inputEl.value.trim()) { inputEl.value = _first; try { autoGrowInput(); } catch (e) {} }   // [TASK646C/E] restore the first message as a retry affordance
          let _m = '⚠ Turn failed (' + (msg.reason || 'stopped') + '). ';
          if (_texts.length <= 1) _m += 'Your message was restored to the box — press Enter to retry.';
          else _m += _texts.length + ' queued messages were not completed. The first is restored to the box; the rest are below so none are lost:\n' + _texts.slice(1).map((t, i) => (i + 2) + '. ' + String(t).slice(0, 300)).join('\n');   // [TASK646E] no silent loss of queued turns
          appendMsg('error', _m, { ts: Date.now() });
          if (msg.id) { try { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'failed_ack', roomId: msg.roomId || currentRoomId, ids: [msg.id] })); } catch (e) {} }   // [TASK646F] confirm receipt so the server stops replaying this durable failed record
        }
        break;
      }
      case 'stall':   // [TASK646] no forward progress for a while — soft, non-destructive hint
        showToast('Still working (no progress for ' + Math.round((msg.idleMs || 0) / 60000) + 'm)…', 'info');
        break;

      case 'session_named':
        /* AUTONAME_ROOM_V1: server derived a title for a still-unnamed room */
        if (msg.id && msg.name && _trAcceptNamed(msg.id, msg.name)) {   // [TASKROOM_TITLE_V1]
          sessionNameById[msg.id] = msg.name;
          pendingRoomName = '';
          updateTitlebar();
          if (typeof loadSessions === 'function') loadSessions();
        }
        break;

      case 'room_engine':
        roomEngineSync = true;
        applyEngineAccounts(msg.engineAccounts);   // [ENGINE_GLOBAL_ONLY_V1] labels follow the authoritative frame
        if (msg.roomId !== currentRoomId) break;
        globalEngine = msg.engine === 'codex' ? 'codex' : 'claude';
        displayedEngine = globalEngine;
        updateTitlebar();
        pollUsage();
        if (msg.error) {
          appendMsg('error', '⚠ ' + msg.error, { ts: msg.ts });   // [BUBBLE_TS_V1]
          setBusy(!!msg.processing);
          if (!msg.processing) removeThinking();
        }
        // [TASK201_SWITCH_ROOM_GATE_V1] Resolve a pending engine-change fork against this ack.
        if (pendingEngineFork && msg.roomId === currentRoomId) {
          const pf = pendingEngineFork;
          if (msg.engine === pf.want) {
            pendingEngineFork = null;   // the change took effect in the fresh room
          } else if (msg.error) {
            // Server refused / engine did not change: undo the fork, return to the source room.
            pendingEngineFork = null;
            try { enterRoom(pf.src, pf.srcSession); } catch (e) {}
            renderEngineOptions();   // selector snaps back to the authoritative engine
          }
        }
        break;

      case 'turn_engine':
        currentTurnEngine = msg.engine === 'codex' ? 'codex' : 'claude';
        break;

      case 'turn_account':
        currentTurnAccount = (msg.account && msg.account.label) ? msg.account : null;   // [ACCT_PANE_ISO_V1]
        if (msg.engine) currentTurnEngine = msg.engine === 'codex' ? 'codex' : 'claude';
        break;

      case 'engine_resync':
      case 'client_upgrade_required':
        if (msg.roomId && msg.roomId !== currentRoomId) break;
        applyEngineAccounts(msg.engineAccounts);   // [ENGINE_GLOBAL_ONLY_V1]
        if (msg.engine) {
          displayedEngine = msg.engine === 'codex' ? 'codex' : 'claude';
          globalEngine = displayedEngine;
        }
        if (msg.text && !inputEl.value.trim()) { inputEl.value = msg.text; inputEl.dispatchEvent(new Event('input', { bubbles: true })); }
        removeThinking(); setBusy(false);
        try { updateTitlebar(); } catch (e) {}
        pollUsage();
        showToast(msg.reason || 'Engine changed — message not sent. Please resend.', 'warning');
        break;

      case 'room_status':
        // Reply to the stall-watchdog probe. If the server says this room is
        // idle but our UI is still busy, we missed the 'done' — recover the UI.
        if (msg.processing) {
          lastStreamAt = Date.now();   // genuinely alive; reset the stall clock
        } else {
          if (busy) {
            removeThinking();
            setBusy(false);
            currentAssistantEl   = null;
            currentAssistantText = '';
            lastToolEl = null;
            updateLastQuestion();
            showToast('Recovered — the reply had already finished', 'info');
            // [ROOMVIEW_STALL_V1] The turn finished but the live stream dropped its tail
            // (the trailing tool calls + closing summary are in the transcript, not the
            // pane). Pull the server-reconciled history so the dropped tail renders now,
            // rather than leaving the pane frozen on the last tool call until a reload.
            try { requestResync(); } catch (_) {}
          }
          // [GSD_ROOM_SPIN_RECONCILE_V1] Server confirms this room is idle: drop any stale
          // live-turn flag at once so the room-button spinner clears immediately -- even if
          // `busy` already desynced to false while _liveTurnRoom lingered. Faster than waiting
          // for the next 15s room-monitor poll.
          if (_liveTurnRoom) { _liveTurnRoom = null; try { _updateRoomDots(); } catch (e) {} }
        }
        break;

      case 'queued':
        setStatus(`Message queued (${msg.queueLength} waiting)…`);
        break;

      case 'session_id':
        // [ROOM_TASK_ASSOC_V1] Capture the room id BEFORE any draft->session promotion below,
        // so a deferred task link is applied only to the room it was created for (never a room
        // we've since switched to). Uniquely named to avoid colliding with other switch cases.
        var _preLinkDraftId = currentRoomId;
        // [XENGINE_ROOMKEY_V1] Persist history under the STABLE room id, not the
        // per-engine session id. A secondary engine (Codex) reports its own thread
        // id here; adopting it as currentSessionId made saveToStorage() write a
        // SECOND chatData room with the same name (the "two rooms" fork). Keep
        // currentSessionId pinned to the room's durable id; only adopt msg.id for a
        // draft/unpinned room (the promote/pin branches below) or when it matches.
        if (!PINNED_ROOM || PINNED_ROOM.startsWith('draft-') || PINNED_ROOM === msg.id) {
          currentSessionId = msg.id;
        }
        // A brand-new room rides a temporary draft key; once Claude assigns the
        // real session id (the server re-keys the room to it too), promote the room
        // to that durable id so a reload rejoins THIS exact room/conversation.
        if (PINNED_ROOM && PINNED_ROOM.startsWith('draft-')) {
          roomServerConfirmed = false;   // [ROOMLINK_V1] id is changing; re-confirm after currentRoomId is final
          try { outboxRekeyRoom(_preLinkDraftId, msg.id); } catch {}   // [TASK646H] carry un-ACKed sends onto the promoted key
          // [ENGINE_GLOBAL_ONLY_V1] nothing engine-related to carry: the engine is global.
          try { const _bg = getRoomBg(currentRoomId); if (_bg) { setRoomBg(_bg, msg.id); setRoomBg('', currentRoomId); } applyRoomBg(msg.id); } catch {}
          try { migrateLayout(currentRoomId, msg.id); } catch {}   // [ROOM_LAYOUT_V1]
          if (pendingRoomName) {
            const _pn = pendingRoomName;
            sessionNameById[msg.id] = _pn;
            _trExpectName(msg.id, _pn);   // [TASKROOM_TITLE_V1]
            fetch(`${API_BASE}/sessions/${msg.id}/name`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: _pn })
            }).then(() => { if (typeof loadSessions === 'function') loadSessions(); }).catch(() => {});
            try { localStorage.removeItem('bridge_pending_name::' + currentRoomId); } catch {}
            pendingRoomName = '';
          }
          // [CONF_MODE_MIGRATE_V1] Carry the per-room conference flag across the
          // draft->session rename. Without this every later message in the room is sent as
          // plain chat and is lost when the conference repaints the transcript.
          confMigrateMode(currentRoomId, msg.id);   // [CONF_MODE_MIGRATE_V3]
          PINNED_ROOM = msg.id;
          currentRoomId = msg.id;
          SESSION_KEY = 'bridge_session_id::' + msg.id;
          localStorage.setItem(ROOM_KEY, msg.id);   // [ROOMKEY_PERSIST_V1] so a bare-URL/cold open resumes THIS room, not a fresh draft
          setRoomUrl(msg.id);   // [ROOMLINK_V1] reflect into ?room= AND #room=
          if (typeof refreshRoomBtn === 'function') refreshRoomBtn();
          if (_PRB || _RV) setVncRoom(msg.id);   // panel follows the promoted room id
        } else if (!PINNED_ROOM) {
          // [XENGINE_ROOMID_V1] Pin the room to the FIRST session id we learn, then
          // stop re-pointing. Previously every session_id re-pointed currentRoomId,
          // so switching engines forked a 2nd room (Claude session id -> Codex thread
          // id). Mirror the draft-promote branch: one stable room across engines.
          confMigrateMode(currentRoomId, msg.id);   // [CONF_MODE_MIGRATE_V4]
          try { outboxRekeyRoom(_preLinkDraftId, msg.id); } catch {}   // [TASK646H] carry un-ACKed sends onto the promoted key
          try { migrateLayout(currentRoomId, msg.id); } catch {}   // [ROOM_LAYOUT_V1]
          PINNED_ROOM = msg.id;
          currentRoomId = msg.id;
          SESSION_KEY = 'bridge_session_id::' + msg.id;
          localStorage.setItem(ROOM_KEY, msg.id);
          setRoomUrl(msg.id);   // [ROOMLINK_V1] reflect into ?room= AND #room=
          if (typeof refreshRoomBtn === 'function') refreshRoomBtn();
          if (_PRB || _RV) setVncRoom(msg.id);
        }
        localStorage.setItem(SESSION_KEY, currentSessionId || msg.id);
        // [ROOMLINK_V1b] Confirm ONLY when the server's session_id names the CURRENT room.
        // session_id is delivered for the socket's currently-bound room; requiring
        // msg.id === currentRoomId binds confirmation to this room+id and rejects a
        // delayed/stale session_id from a room we've since left. Promotion sets
        // currentRoomId = msg.id just above, so promoted/UUID/cold-open rooms confirm here;
        // named rooms (key !== session id) confirm via history restore instead
        // (fetchAndRestoreHistory / history_sync).
        if (msg.id === currentRoomId) roomServerConfirmed = true;
        if (pendingLinkRoomId && (msg.id === pendingLinkRoomId || currentRoomId === pendingLinkRoomId)) { pendingLinkRoomId = null; hideRoomUnresolved(); }
        if (typeof refreshCopyLinkBtn === 'function') refreshCopyLinkBtn();
        if (window._pendingTask) { localStorage.setItem(taskKey(msg.id), window._pendingTask); window._pendingTask = null; }
        updateTitlebar();
        if (pendingTaskLink) {
          const file = pendingTaskLink; pendingTaskLink = null;
          fetch(`${API_BASE}/tasks/${encodeURIComponent(file)}/session`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session: msg.id }),
          }).then(() => loadTasks()).catch(() => {});
        }
        // [ROOM_TASK_ASSOC_V1] A first-message room-task link was deferred until the draft
        // received its confirmed session id. Apply it ONLY when this confirmation is for the
        // exact draft that created it (and the promotion made msg.id the current room). Transition
        // the pending record to the confirmed id; applyRoomTaskLink clears it only on success.
        if (pendingRoomTaskLink && pendingRoomTaskLink.draftRoomId === _preLinkDraftId && msg.id === currentRoomId) {
          pendingRoomTaskLink = {
            confirmedRoomId: msg.id,
            file: pendingRoomTaskLink.file,
            taskId: pendingRoomTaskLink.taskId,
            taskTitle: pendingRoomTaskLink.taskTitle,
            existingTask: pendingRoomTaskLink.existingTask,
            parentInherit: pendingRoomTaskLink.parentInherit,  /* TASKROOM_PARENT_PREFIX_V1 */
            parentSubtitle: pendingRoomTaskLink.parentSubtitle, subtitle: pendingRoomTaskLink.subtitle,  /* TASKROOM_PARENT_SUBTITLE_V1 */
            prefix: pendingRoomTaskLink.prefix, useOriginal: pendingRoomTaskLink.useOriginal,  /* TASKROOM_PARENT_PREFIX_V2 */
          };
          applyRoomTaskLink(pendingRoomTaskLink);
        }
        // [PROJECTS_V2] A project room started from the Projects page: link it on promotion.
        if (_pendingProjectRoom && _pendingProjectRoom.draftRoomId === _preLinkDraftId && msg.id === currentRoomId && !String(msg.id).startsWith('draft-')) {
          const _pr = _pendingProjectRoom; _pendingProjectRoom = null;
          fetch(API_BASE + '/tasks/projects/' + encodeURIComponent(_pr.projectId) + '/room', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room_key: msg.id }) })
            .then(function (r) {
              if (r.ok) { _projRooms[msg.id] = { id: _pr.projectId, name: _pr.name }; showToast('Room linked to project ' + _pr.name, 'success'); _refreshProjRooms(); }
              else showToast('Could not link this room to project ' + _pr.name, 'error');
            }).catch(function () { showToast('Could not link this room to project ' + _pr.name, 'error'); });
        }
        break;

      case 'room_unresolved':
        // [ROOMLINK_V1] The server could not resolve the room this LINK asked to open.
        // Show the honest banner ONLY when it matches the id THIS page load was asked for
        // (per-room intent, so a later local draft can't trip a stale warning) and nothing
        // was restored into the view.
        if (pendingLinkRoomId && msg.roomId === pendingLinkRoomId && !storedMsgData.length && !_isSelfDraft(msg.roomId)) {
          showRoomUnresolved(msg.roomId, msg.kind);
        }
        break;

      case 'error':
        removeThinking();
        setBusy(false);
        appendMsg('error', '⚠ ' + (msg.text || 'Unknown error'), { ts: msg.ts });   // [BUBBLE_TS_V1]
        break;
    }
  }

  // ── VNC iframe health polling ──────────────────────────────────────────────
  function pollVnc() {
    try {
      const doc = vncFrame.contentDocument || vncFrame.contentWindow?.document;
      if (!doc || doc.readyState === 'loading') { setVncDot('connecting'); return; }

      // vnc_clean.html exposes #vnc-status whose className = connection state
      const cleanStatus = doc.getElementById('vnc-status');
      if (cleanStatus) {
        const s = cleanStatus.className; // 'connecting' | 'connected' | 'disconnected' | 'error'
        setVncDot(s === 'connected' ? 'connected'
                : s === 'disconnected' ? 'disconnected'
                : s === 'error' ? 'error'
                : s === 'waiting' ? 'waiting'
                : 'connecting');
        return;
      }

      // Fallback for legacy vnc_auto.html
      const bar  = doc.getElementById('noVNC_status_bar');
      const text = (doc.getElementById('noVNC_status')?.textContent || bar?.textContent || '').toLowerCase();
      if (text.includes('connect') && !text.includes('disconnect')) { setVncDot('connected'); }
      else if (text.includes('disconnect') || text.includes('closed') || text.includes('wrong')) { setVncDot('disconnected'); }
      else if (text.includes('connect')) { setVncDot('connecting'); }
      else { setVncDot('unknown'); }
    } catch { setVncDot('unknown'); }
  }
  setInterval(pollVnc, 3000);

  // ── VNC "connected-but-black" watchdog ──────────────────────────────────────
  let vncBlankStreak = 0;
  let lastVncForceReconnect = 0;
  function vncBlankCheck() {
    try {
      if (!cdotVnc.className.includes('connected')) { vncBlankStreak = 0; return; }
      const doc = vncFrame.contentDocument || vncFrame.contentWindow?.document;
      const cv  = doc && doc.querySelector('canvas');
      if (!cv || !cv.width || !cv.height) { vncBlankStreak = 0; return; }
      const ctx = cv.getContext('2d');
      if (!ctx) return;
      let nonBlack = 0;
      for (let gx = 1; gx <= 5 && nonBlack === 0; gx++) {
        for (let gy = 1; gy <= 5; gy++) {
          const p = ctx.getImageData(Math.floor(cv.width * gx / 6),
                                     Math.floor(cv.height * gy / 6), 1, 1).data;
          if (p[0] > 16 || p[1] > 16 || p[2] > 16) { nonBlack++; break; }
        }
      }
      if (nonBlack === 0) {
        vncBlankStreak++;
        if (vncBlankStreak >= 2 && Date.now() - lastVncForceReconnect > 30000) {
          lastVncForceReconnect = Date.now();
          vncBlankStreak = 0;
          try { vncFrame.contentWindow.__rfbReconnect(); } catch { reconnectVnc(); }
        }
      } else {
        vncBlankStreak = 0;
      }
    } catch { /* cross-origin / not ready — ignore */ }
  }
  setInterval(vncBlankCheck, 3000);

  // ── MCP health polling ─────────────────────────────────────────────────────
  async function pollMcp() {
    try {
      const res = await fetch(API_BASE + '/mcp-health', { cache: 'no-store' });
      const data = await res.json();
      if (data.ok) {
        // Only upgrade to connected if currently unknown/disconnected (don't override session-init detection)
        if (cdotMcp.className.includes('unknown') || cdotMcp.className.includes('disconnected')) {
          setMcpDot('connected');
        }
      } else {
        setMcpDot('disconnected');
      }
    } catch { setMcpDot('disconnected'); }
  }
  setInterval(pollMcp, 15000);

  // ── Usage section (5h / 7d / ctx + meta) ─────────────────────────────────
  const fill5h    = $('fill-5h');
  const pct5h     = $('pct-5h');
  const time5h    = $('time-5h');
  const fill7d    = $('fill-7d');
  const pct7d     = $('pct-7d');
  const time7d    = $('time-7d');
  const fillCtx   = $('fill-ctx');
  const pctCtx    = $('pct-ctx');
  const metaModel = $('meta-model');
  const metaEmail = $('meta-email');
  const metaSep   = $('meta-sep');

  function usageColor(p) {
    return p > 80 ? 'var(--red)' : p > 50 ? 'var(--orange)' : 'var(--green)';
  }

  // [7D_PACE_COLOR_V1] The 7-day bulb is colored by position vs the weekly PACE mark
  // (fraction of the 7-day window elapsed), not by absolute utilization. Ahead of pace
  // -> red; within 5 points -> orange; else green. Missing/invalid pct or reset ts means
  // no valid pace mark -> stay green (never fall back to the absolute thresholds).
  function sevenDayColor(pct, resetsAt) {
    const usage = Number(pct);
    const reset = Number(resetsAt);
    if (
      pct == null || resetsAt == null || resetsAt === '' ||
      !Number.isFinite(usage) || !Number.isFinite(reset) || reset <= 0
    ) return 'var(--green)';
    const now  = Date.now() / 1000;
    const pace = Math.min(100, Math.max(0, (1 - (reset - now) / (7 * 24 * 3600)) * 100));
    if (usage > pace)      return 'var(--red)';
    if (usage >= pace - 5) return 'var(--orange)';
    return 'var(--green)';
  }

  function setBar(fill, pctEl, pct) {
    const p = Math.min(100, Math.max(0, pct || 0));
    fill.style.width = p + '%';
    fill.style.background = usageColor(p);
    pctEl.textContent = p.toFixed(0) + '%';
  }

  function formatResetTime(tsSec, includeDay) {
    if (!tsSec) return '';
    const remaining = tsSec * 1000 - Date.now();
    if (remaining <= 0) return 'reset now';
    const totalSecs = Math.floor(remaining / 1000);
    let timeLeft;
    if (includeDay) {
      const days = Math.floor(totalSecs / 86400);
      const hrs  = Math.floor((totalSecs % 86400) / 3600);
      timeLeft = days > 0 ? `${days}d${String(hrs).padStart(2, '0')}h` : `${hrs}h`;
    } else {
      const h = Math.floor(totalSecs / 3600);
      const m = Math.floor((totalSecs % 3600) / 60);
      timeLeft = h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
    }
    const d = new Date(tsSec * 1000);
    const opts = includeDay
      ? { weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true }
      : { hour: 'numeric', minute: '2-digit', hour12: true };
    const resetStr = d.toLocaleString('en', opts).toLowerCase().replace(',', '');
    return `${timeLeft} (${resetStr})`;
  }

  let usageRequest = 0;
  async function pollUsage() {
    const request = ++usageRequest;
    const roomId = currentRoomId;
    const guess = effectiveEngine(roomId);
    const isCurrent = () => request === usageRequest && roomId === currentRoomId;
    // Optimistic label from local state; the server response is authoritative below.
    if (metaModel) metaModel.textContent = guess === 'codex' ? 'Codex' : 'Claude';
    if (metaEmail) metaEmail.textContent = '';
    if (metaSep) metaSep.style.visibility = 'hidden';
    if (btnUsageRefresh) btnUsageRefresh.style.display = guess === 'codex' ? 'none' : '';
    for (const [fill, label] of [[fill5h, pct5h], [fill7d, pct7d], [fillCtx, pctCtx]]) {
      fill.style.width = '0%'; label.textContent = '–';
    }
    if (time5h) time5h.textContent = '';
    if (time7d) time7d.textContent = '';
    try {
      // [ENGINE_AUTHORITATIVE_V1] Ask the server (roomId) and render the engine IT resolves, so the
      // bar can never show usage for an engine the server will not dispatch to. Fall back to the
      // local guess only when talking to an older server that omits data.engine.
      const qs = '?engine=' + encodeURIComponent(guess) + '&roomId=' + encodeURIComponent(roomId || '');
      const res  = await fetch(API_BASE + '/usage' + qs, { cache: 'no-store' });
      const data = await res.json();
      if (!isCurrent() || !data.ok) return;
      const engine = (data.engine === 'codex') ? 'codex' : (data.engine === 'claude' ? 'claude' : guess);
      displayedEngine = engine;
      globalEngine = engine;                       // [ENGINE_GLOBAL_ONLY_V1] one engine, server-authoritative
      applyEngineAccounts(data.engineAccounts);    // keeps the selector's emails live on every poll
      // [CONF_USAGE_PANEL_V1] While a conference is live, read /accounts ONCE per tick and derive both
      // engines' 5h usage. Cached in _accSnap489 so the codex branch below reuses it (no dup fetch).
      // Gate on the SAME running-or-paused predicate paintConfUsage uses (activeConf is running-only,
      // so a paused conference would otherwise stop refreshing and the first-paint kick would no-op).
      let _accSnap489 = null;
      const _acc489 = async () => {
        if (_accSnap489) return _accSnap489;
        try { _accSnap489 = await (await fetch(API_BASE + '/accounts?roomId=' + encodeURIComponent(currentRoomId || ''), { cache: 'no-store' })).json(); }
        catch (e) { _accSnap489 = null; }
        return _accSnap489;
      };
      const _confActive489 = !!(confState && (confState.status === 'running' || confState.status === 'paused'));
      if (_confActive489) { const _cd = await _acc489(); if (!isCurrent()) return; if (_cd && _cd.ok) deriveConfUsage(_cd); }
      if (btnUsageRefresh) btnUsageRefresh.style.display = engine === 'codex' ? 'none' : '';

      let selectedEmail = '';
      if (engine === 'codex') {
        const accounts = await _acc489();   // [CONF_USAGE_PANEL_V1] reuse the per-tick snapshot
        if (!isCurrent()) return;
        if (accounts && accounts.ok) {
          const active = (accounts.accounts || []).find(a => a.type === 'codex' && a.active);
          selectedEmail = active && active.email || '';
          if (metaEmail) metaEmail.textContent = selectedEmail;
          if (metaSep) metaSep.style.visibility = selectedEmail ? 'visible' : 'hidden';
        }
      }

      const rl = data.rateLimits || {};
      // Reject usage cached for the account that was active before switching.
      if (engine === 'codex' && (!selectedEmail || rl.email !== selectedEmail)) return;
      const b  = data.block      || {};
      const w  = data.week       || {};

      // When the backend flags the data as stale (cache belongs to another account
      // and there's no snapshot for the active one), blank the bar instead of showing
      // a cross-account ccusage estimate.
      const blankBar = (fill, pctEl) => { fill.style.width = '0%'; pctEl.textContent = '–'; };

      // 5h bar — [NO5H_FRONT_V1] When there is no 5-hour window (Anthropic no longer
      // emits the 5h rate-limit headers for some accounts), show the SAME
      // "No 5-hour window" note the account switcher shows, instead of silently
      // falling back to a ccusage block estimate that disagrees with the switcher.
      const track5h = fill5h.parentElement;   // the .ubar-track wrapping fill-5h
      if (rl.five_hour_pct == null && !rl.five_hour_reset_expired) {
        fill5h.style.width = '0%';
        if (track5h) track5h.style.display = 'none';
        pct5h.style.display = 'none';
        if (time5h) {
          time5h.textContent = 'No 5-hour window';
          time5h.style.opacity = '.6';
          time5h.style.fontStyle = 'italic';
          time5h.title = 'The last usage probe returned no 5-hour limit window for this account.';
        }
      } else {
        if (track5h) track5h.style.display = '';
        pct5h.style.display = '';
        if (time5h) { time5h.style.opacity = ''; time5h.style.fontStyle = ''; time5h.title = ''; }
        const fivePct = rl.five_hour_pct != null ? rl.five_hour_pct : (b.pct || 0);
        setBar(fill5h, pct5h, fivePct);
        const fiveReset = rl.five_hour_resets_at || (b.resetsAtMs ? b.resetsAtMs / 1000 : null);
        if (time5h) time5h.textContent = formatResetTime(fiveReset, false) + (rl.stale ? ' ~' : '');
      }

      // 7d bar
      if (rl.stale && rl.seven_day_pct == null) { blankBar(fill7d, pct7d); if (time7d) time7d.textContent = ''; }
      else {
        const sevenPct = rl.seven_day_pct != null ? rl.seven_day_pct : (w.pct || 0);
        setBar(fill7d, pct7d, sevenPct);
        fill7d.style.background = sevenDayColor(sevenPct, rl.seven_day_resets_at);   // [7D_PACE_COLOR_V1]
        if (time7d) time7d.textContent = formatResetTime(rl.seven_day_resets_at, true) + (rl.stale ? ' ~' : '');
      }

      // ctx bar — from rateLimits file (updated each Claude Code turn)
      if (rl.ctx_pct != null) setBar(fillCtx, pctCtx, rl.ctx_pct);

      // Model + email
      if (metaModel) metaModel.textContent = rl.model || (engine === 'codex' ? 'Codex' : 'Claude');
      if (metaEmail) metaEmail.textContent = rl.email || '';
      if (metaSep) metaSep.style.visibility = (rl.model && rl.email) ? 'visible' : 'hidden';

      // Claude's refresh and account auto-switch remain exactly as before, but are
      // irrelevant to a Codex room and must never fire against its metrics.
      if (btnUsageRefresh) btnUsageRefresh.style.display = engine === 'codex' ? 'none' : '';
      if (engine !== 'codex') maybeSuggestSwitch(rl);
    } catch { /* silent */ }
  }

  // ↻ Refresh usage now — fires a tiny Haiku ping on the active account so the
  // 5h/7d figures update immediately instead of waiting for the next chat turn.
  const btnUsageRefresh = $('btn-usage-refresh');
  if (btnUsageRefresh) {
    btnUsageRefresh.addEventListener('click', async () => {
      if (btnUsageRefresh.disabled) return;
      btnUsageRefresh.disabled = true;
      btnUsageRefresh.classList.add('spinning');
      try {
        const res = await fetch(API_BASE + '/usage/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomId: currentRoomId }) });   // [ACCT_RUNTIME_IDENTITY_V1] refresh the pane account
        const data = await res.json().catch(() => ({}));
        await pollUsage();
        if (data.ok) showToast(data.updated ? 'Usage refreshed' : 'Usage unchanged (already current)', 'success');
        else showToast('Refresh failed: ' + (data.error || 'error'), 'warning');
      } catch {
        showToast('Usage refresh failed', 'warning');
      } finally {
        btnUsageRefresh.disabled = false;
        btnUsageRefresh.classList.remove('spinning');
      }
    });
  }

  // -- Account auto-switch suggestion (task 120) -----------------------------
  // When the active account's 5-hour usage crosses the threshold, suggest (or,
  // in auto mode, perform) a switch to the freshest saved account. Switching
  // only swaps ~/.claude/.credentials.json; the current chat keeps its context
  // because every turn re-spawns `claude --resume <session>` under whatever
  // account is active at that moment.
  const SWITCH_THRESHOLD = 50;
  const AUTO_KEY   = 'acctAutoSwitch';
  const SNOOZE_KEY = 'acctSwitchSnooze';
  const acctUsagePct = u => (u && u.five_hour_pct != null) ? u.five_hour_pct : null;

  function hideSwitchPrompt() {
    const el = document.getElementById('acct-switch-prompt');
    if (el) el.remove();
  }

  async function doSwitchKeepContext(name, note, type) {
    try {
      const r = await fetch(API_BASE + '/accounts/switch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        // [ENGINE_GLOBAL_ONLY_V1] switch within the RUNNING engine's own account family
        body: JSON.stringify({ name, type: (type === 'codex' ? 'codex' : 'code'), roomId: currentRoomId })
      });
      const d = await r.json();
      if (r.ok && d.ok) {
        showToast((note || 'Switched') + ' to ' + name + '. Your next message continues here on the new account.', 'success');
        pollUsage();
        return true;
      }
      showToast('Switch failed: ' + ((d && (d.error || d.message)) || 'error'), 'warning');
    } catch (e) { showToast('Switch failed: ' + e.message, 'warning'); }
    return false;
  }

  function showSwitchPrompt(curPct, cand, resetsAt) {
    if (document.getElementById('acct-switch-prompt')) return;   // already showing
    const box = document.createElement('div');
    box.id = 'acct-switch-prompt';
    box.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:88px;z-index:9999;max-width:520px;width:calc(100% - 32px);background:#1f2937;color:#f3f4f6;border:1px solid #f59e0b;border-radius:10px;padding:12px 14px;box-shadow:0 8px 24px rgba(0,0,0,.4);font-size:13px;line-height:1.4';
    const msg = document.createElement('div');
    msg.style.marginBottom = '8px';
    msg.innerHTML = 'We are at <b>' + curPct + '%</b> of the 5-hour limit on this account. ' +
      'Switch to <b>' + cand.name + '</b> (' + (cand.pct === 0 ? 'available' : cand.pct + '% used') + ')? ' +
      '<span style="opacity:.7">Your chat context is kept.</span>';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
    const yes = document.createElement('button');
    yes.textContent = 'Switch to ' + cand.name;
    yes.style.cssText = 'background:#f59e0b;color:#111;border:0;border-radius:6px;padding:6px 12px;font-weight:600;cursor:pointer';
    yes.onclick = async () => {
      yes.disabled = true;
      const ok = await doSwitchKeepContext(cand.name, 'Switched (at ' + curPct + '%)', cand.type);
      if (ok) hideSwitchPrompt(); else yes.disabled = false;
    };
    const no = document.createElement('button');
    no.textContent = 'Not now';
    no.style.cssText = 'background:transparent;color:#f3f4f6;border:1px solid #4b5563;border-radius:6px;padding:6px 12px;cursor:pointer';
    no.onclick = () => { if (resetsAt) localStorage.setItem(SNOOZE_KEY, String(resetsAt)); hideSwitchPrompt(); };
    const auto = document.createElement('label');
    auto.style.cssText = 'margin-left:auto;opacity:.85;display:flex;gap:5px;align-items:center;cursor:pointer;font-size:12px';
    const cb = document.createElement('input'); cb.type = 'checkbox';
    cb.checked = localStorage.getItem(AUTO_KEY) === '1';
    cb.onchange = () => localStorage.setItem(AUTO_KEY, cb.checked ? '1' : '0');
    auto.appendChild(cb); auto.appendChild(document.createTextNode('auto-switch next time'));
    row.appendChild(yes); row.appendChild(no); row.appendChild(auto);
    box.appendChild(msg); box.appendChild(row);
    document.body.appendChild(box);
  }

  async function maybeSuggestSwitch(rl) {
    // [REMOVE_5H_SWITCH_V1] 5-hour auto-switch/suggest removed per Peter (obsolete).
    // Manual account switching (doSwitch) is unaffected; nothing auto-reverts a switch.
    hideSwitchPrompt();
    return;
    const pct = rl ? rl.five_hour_pct : null;
    const resetsAt = rl ? rl.five_hour_resets_at : null;
    if (pct == null || pct < SWITCH_THRESHOLD) { hideSwitchPrompt(); return; }
    const auto = localStorage.getItem(AUTO_KEY) === '1';
    // Respect a "Not now" dismissal (manual mode) for the current 5h window.
    if (!auto && resetsAt && localStorage.getItem(SNOOZE_KEY) === String(resetsAt)) return;
    try {
      const d = await (await fetch(API_BASE + '/accounts?roomId=' + encodeURIComponent(currentRoomId || ''), { cache: 'no-store' })).json();
      if (!d.ok) return;
      applyEngineAccounts(d.engineAccounts);
      // [ENGINE_GLOBAL_ONLY_V1] Only ever offer an account of the engine that is actually
      // running: the list now carries both engines, and switching to the other engine's
      // account would no longer even change the engine — it would just be wrong.
      const _eng = displayedEngine || globalEngine;
      const _activeEmail = (engineAccts[_eng === 'codex' ? 'codex' : 'claude'] || {}).email || d.active;
      const cands = (d.accounts || [])
        .filter(a => (_eng === 'codex' ? a.type === 'codex' : a.type !== 'codex'))
        .filter(a => a.email && a.email !== _activeEmail)
        .map(a => ({ name: a.name, type: a.type, email: a.email, pct: acctUsagePct(a.usage), expired: a.expired }))
        .filter(a => a.pct != null && a.pct < SWITCH_THRESHOLD && a.expired !== true)
        .sort((x, y) => x.pct - y.pct);
      if (!cands.length) { hideSwitchPrompt(); return; }
      const best = cands[0];
      if (auto) {
        // Only auto-switch once per window (guard against the 30s poll re-firing).
        if (resetsAt && localStorage.getItem(SNOOZE_KEY) === String(resetsAt)) return;
        if (resetsAt) localStorage.setItem(SNOOZE_KEY, String(resetsAt));
        await doSwitchKeepContext(best.name, 'Auto-switched (at ' + pct + '%)', best.type);
      } else {
        showSwitchPrompt(pct, best, resetsAt);
      }
    } catch { /* silent */ }
  }

  pollUsage();
  setInterval(pollUsage, 30_000);

  // ── Auto-reconnect schedulers ──────────────────────────────────────────────
  function scheduleVncReconnect() {
    clearTimeout(vncReconnectTimer);
    const delay = Math.min(1000 * Math.pow(2, vncReconnectAttempt), 30_000);
    vncReconnectAttempt++;
    setVncDot('reconnecting');
    vncReconnectTimer = setTimeout(reconnectVnc, delay);
  }

  function scheduleMcpReconnect() {
    clearTimeout(mcpReconnectTimer);
    const delay = Math.min(1000 * Math.pow(2, mcpReconnectAttempt), 30_000);
    mcpReconnectAttempt++;
    setMcpDot('reconnecting');
    mcpReconnectTimer = setTimeout(reconnectMcp, delay);
  }

  function reconnectVnc() {
    setVncDot('connecting');
    const src = vncFrame.src;
    vncFrame.src = '';
    setTimeout(() => { vncFrame.src = src; }, 300);
  }

  // `manual` is true only when the user clicks the MCP reconnect button. The
  // automatic scheduler must NEVER send a reset: reset kills the live Claude
  // process, and reacting to a transient MCP-down by resetting was the cause of
  // the "no response" loop (Claude was killed before it could reply). The MCP
  // server is a persistent standalone process — for an auto-recover we just
  // re-probe its health; the next spawned Claude turn picks it up on its own.
  function reconnectMcp(manual) {
    setMcpDot('connecting');
    if (manual && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'reset' }));
    setTimeout(pollMcp, 3000);
  }

  // ── Chat (WebSocket) reconnect button ──────────────────────────────────────
  // Force an immediate fresh WebSocket. The bridge reattaches our live session by
  // clientId, so an in-flight answer is preserved across the reconnect.
  if (cbtnWs) {
    cbtnWs.onclick = () => {
      showToast('Reconnecting chat…', 'info');
      wsReconnectAttempt = 0;
      clearTimeout(wsReconnectTimer);
      try { if (ws) { ws.onclose = null; ws.close(); } } catch {}
      connect();
    };
  }

  // ── MCP reconnect button ───────────────────────────────────────────────────
  if (cbtnMcp) {
    cbtnMcp.onclick = () => {
      reconnectMcp(true);
      showToast('MCP session reset — send a message to reconnect', 'info');
    };
  }

  // ── Browser (VNC) reconnect button ────────────────────────────────────────
  if (cbtnVnc) {
    cbtnVnc.onclick = () => {
      reconnectVnc();
      showToast('Reconnecting browser display…', 'info');
    };
  }

  // ── Mobile: force a fresh reconnect when the tab returns to the foreground ──
  // On mobile the OS frequently kills the VNC websocket while the tab is
  // backgrounded WITHOUT firing a clean close, so the iframe's #vnc-status is left
  // stale at 'connected' and the 3s poller never detects the drop — the pane just
  // freezes with no auto-recovery. When the page becomes visible again after being
  // hidden for more than a few seconds, proactively reload the VNC and nudge the
  // chat socket. (pageshow handles bfcache restores from mobile back/forward.)
  // [MOBILE_RESYNC_V1] Force the client to reconcile against the room-authoritative transcript
  // on resume. When the socket is still OPEN we ask the server to re-push (targeted, no teardown);
  // otherwise we (re)connect and attach() re-pushes. Debounced so a flurry of resumes sends once.
  function requestResync() {
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (_resyncInFlight) return;
      _resyncInFlight = true;
      try { ws.send(JSON.stringify({ type: 'request_resync', roomId: currentRoomId })); }
      catch (_) { _resyncInFlight = false; return; }
      setTimeout(() => { _resyncInFlight = false; }, 8000);   // safety: clear if no frame lands
    } else {
      try { connect(); } catch (_) {}
    }
  }
  let _hiddenSince = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      _hiddenSince = Date.now();
      return;
    }
    const away = _hiddenSince ? Date.now() - _hiddenSince : 0;
    _hiddenSince = 0;
    if (away > 5000) {
      reconnectVnc();
      requestResync();   // [MOBILE_RESYNC_V1] reconcile even when the socket still reports OPEN
    }
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {                       // restored from bfcache → sockets are dead
      reconnectVnc();
      requestResync();   // [MOBILE_RESYNC_V1]
    }
  });

  // ── Clipboard paste into VNC ───────────────────────────────────────────────
  async function pasteClipboardToVnc() {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) { showToast('Clipboard is empty', 'warning'); return; }
      const res = await fetch(API_BASE + '/type-text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const data = await res.json();
      if (data.ok) showToast('Pasted into browser', 'success');
      else showToast('Paste failed: ' + (data.error || 'unknown'), 'error');
    } catch (e) {
      showToast('Clipboard access denied — grant permission and try again', 'error');
    }
  }

  const btnVncPaste = $('btn-vnc-paste');
  if (btnVncPaste) btnVncPaste.onclick = pasteClipboardToVnc;

  // Ctrl+V when chat panel has focus (user typed in input, then wants to paste into browser)
  window.addEventListener('keydown', e => {
    const _ae = document.activeElement;
    const _editable = _ae && (_ae.tagName === 'INPUT' || _ae.tagName === 'TEXTAREA' || _ae.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && e.key === 'v' && !_editable) {
      e.preventDefault();
      pasteClipboardToVnc();
    }
  });

  // ── Parse Claude CLI stream-json events ────────────────────────────────────
  function handleStreamEvent(ev, frameTs) {   // [BUBBLE_TS_V1]
    if (!ev?.type) return;

    if (ev.type === 'system' && ev.subtype === 'init') {
      // tools array contains plain strings or objects depending on CLI version
      const hasMcp = (ev.tools || []).some(t => {
        const name = typeof t === 'string' ? t : (t?.name || '');
        return name.startsWith('mcp__playwright__');
      });
      setMcpDot(hasMcp ? 'connected' : 'disconnected');
      setStatus('Claude Code session ready — tools loaded.');
      return;
    }

    if (ev.type === 'assistant') {
      // Complete assistant message (possibly with tool_use blocks)
      const content = ev.message?.content || [];
      currentAssistantEl   = null;
      currentAssistantText = '';
      lastToolEl = null;

      for (const block of content) {
        if (block.type === 'text') {
          if (!currentAssistantEl) {
            currentAssistantEl = appendMsg('assistant', '', { ts: frameTs });   // [BUBBLE_TS_V1]
            // [CONFERENCE_HISTORY_V1] Key this live preview bubble to its turn so the
            // authoritative conf_msg can reconcile (replace) it by identity.
            if (activeConf && confStreamTurnId && currentAssistantEl) { currentAssistantEl.dataset.turnId = confStreamTurnId; currentAssistantEl.dataset.mid = confRowMid(confStreamTurnId); if (lastAssistantDataIdx >= 0 && storedMsgData[lastAssistantDataIdx]) { storedMsgData[lastAssistantDataIdx].mid = confRowMid(confStreamTurnId); storedMsgData[lastAssistantDataIdx].turnId = confStreamTurnId; } confBubbleByTurn[confStreamTurnId] = currentAssistantEl; }   // [CONF_ROWID_V1] same id the server projection mints
          }
          currentAssistantText += block.text;
          renderMd(currentAssistantEl, activeConf ? confStripVerdict(currentAssistantText) : currentAssistantText);   // [CONFERENCE_V1]
          // Persist THIS bubble's text immediately. Without this, assistant text
          // that precedes a tool_use is never written back to storedMsgData (only
          // the turn's final bubble was, via lastAssistantDataIdx at 'result'),
          // so it saved empty and reloaded as a blank thin line.
          if (lastAssistantDataIdx >= 0) storedMsgData[lastAssistantDataIdx].text = currentAssistantText;
          saveToStorage();
          scrollBottom();
        } else if (block.type === 'tool_use') {
          appendToolMsg(block.name, block.input, block.id, { ts: frameTs });   // [BUBBLE_TS_V1]
          setActivity(toolIntent(block.name, block.input));
          currentAssistantEl   = null;
          currentAssistantText = '';
        }
      }
      return;
    }

    if (ev.type === 'tool_result') {
      // Tool execution result from Claude Code
      const content = ev.content?.[0]?.text || ev.result || '';
      updateLastToolResult(content);
      setActivity('Thinking…');
      return;
    }

    if (ev.type === 'result') {
      const dur = ev.duration_ms ? ` in ${(ev.duration_ms / 1000).toFixed(1)}s` : '';
      const cost = ev.total_cost_usd ? ` · $${ev.total_cost_usd.toFixed(4)}` : '';
      setStatus(`Done${dur}${cost}`);
      removeThinking();
      setBusy(false);
      // Persist final accumulated assistant text
      if (lastAssistantDataIdx >= 0 && currentAssistantText) {
        storedMsgData[lastAssistantDataIdx].text = currentAssistantText;
        saveToStorage();
      }
      // Update ctx bar from live usage
      const inputTokens = ev.usage?.input_tokens || 0;
      if (inputTokens > 0) {
        const ctxPct = (inputTokens / 200_000) * 100;
        setBar(fillCtx, pctCtx, ctxPct);
        if (ctxPct >= 40) showContextWarning(ctxPct);
        else hideContextWarning();
      }
      return;
    }
  }

  // ── Restore saved chat from localStorage ───────────────────────────────────
  // ── Restore saved chat (lazy / folded for long transcripts) ───────────────
  // Long transcripts are costly to render at once, so on restore we render only
  // the most recent slice and keep older messages in _pendingOlder — revealed
  // via a "Load older" button or by scrolling to the top (infinite scroll).
  const INITIAL_RENDER = 30;   // messages rendered immediately on restore
  const OLDER_BATCH    = 30;   // messages revealed per "load older" step
  let _pendingOlder = [];
  let _olderBtn = null;
  let _olderScrollWired = false;

  function renderOneStored(m) {            // bottom-append, mirrors the live path
    if (m.type === 'tool') {
      appendToolMsg(m.toolName, m.args, m.id, { answered: m.answered, mid: m.mid || null, ts: m.ts, replay: true });   // [CONF_ROWID_V1] [BUBBLE_TS_V1]
      if (m.result !== null && m.result !== undefined && lastToolEl) {
        const resEl = lastToolEl.querySelector('[data-role="tool-result"]');
        if (resEl) { resEl.classList.remove('pending'); resEl.className = 'tool-result'; resEl.textContent = m.result; }
      }
    } else {
      // [CONFERENCE_HISTORY_V1] A conference log message carries role/stage; render its
      // divider so the /history-restore path matches renderConfSync exactly (identical
      // ordered DOM). Non-conference messages have no role, so this is a no-op for them.
      if (m.type === 'assistant' && m.role && m.role !== 'conclusion') { confDivider(m.engine, m.role, m.round, m.stageLabel, m.ts); if (m.turnId) confDividerByTurn[m.turnId] = true; }
      const _el = appendMsg(m.type, m.text || '', { mid: m.mid || null, ts: m.ts, replay: true });   // [BUBBLE_TS_V1]
      if (_el) { if (m.mid) _el.dataset.mid = m.mid; }   // [CONF_ROWID_V1]
      if (_el && m.type === 'assistant') { if (m.engine) _el.dataset.engine = m.engine; if (m.account && m.account.label) _el.dataset.account = m.account.label; if (m.turnId) { _el.dataset.turnId = m.turnId; confBubbleByTurn[m.turnId] = _el; } }
    }
  }

  function buildMsgNode(role, text, engine, ts) {   // [BUBBLE_TS_V1]
    const div = document.createElement('div');
    div.className = `msg msg-${role}`;
    if (role === 'assistant') { div.style.whiteSpace = 'normal'; if (engine) div.dataset.engine = engine; renderMd(div, text || ''); }
    else div.textContent = text || '';
    return applyStamp(div, ts);   // [BUBBLE_TS_V1]
  }

  function buildToolNode(name, args, result, ts) {   // [BUBBLE_TS_V1]
    const wrap = document.createElement('div'); wrap.className = 'msg-tool';
    const header = document.createElement('div'); header.className = 'tool-header';
    const icon = document.createElement('span'); icon.className = 'tool-icon'; icon.textContent = '⚙';
    const nameEl = document.createElement('span'); nameEl.className = 'tool-name-text'; nameEl.textContent = name || 'tool';
    const caret = document.createElement('span'); caret.className = 'tool-caret'; caret.textContent = '›';
    header.append(icon, nameEl, caret);
    const body = document.createElement('div'); body.className = 'tool-body';
    const argsEl = document.createElement('pre'); argsEl.className = 'tool-args'; argsEl.textContent = args ? JSON.stringify(args, null, 2) : '';
    const resEl = document.createElement('pre'); resEl.dataset.role = 'tool-result';
    if (result !== null && result !== undefined) { resEl.className = 'tool-result'; resEl.textContent = String(result); }
    else { resEl.className = 'tool-result pending'; resEl.textContent = '…running'; }
    body.append(argsEl, resEl);
    let expanded = false;
    header.addEventListener('click', () => { expanded = !expanded; body.style.display = expanded ? 'block' : 'none'; caret.style.transform = expanded ? 'rotate(90deg)' : ''; });
    wrap.append(header, body);
    return applyStamp(wrap, ts);   // [BUBBLE_TS_V1]
  }

  // [ASK_QUESTION_V1] Interactive renderer + submission for the AskUserQuestion tool.
  const _questionWidgets = {};              // tool_use_id -> { markAnswered, markExpired, getMap }
  const _submittedQuestionIds = new Set();

  function buildQuestionWidget(input, id, answeredState) {
    const wrap = document.createElement('div');
    wrap.className = 'msg-question';
    const questions = (input && Array.isArray(input.questions)) ? input.questions : [];
    const selections = {};   // qi -> Set (multiSelect) or single label
    const otherText = {};    // qi -> free text

    const title = document.createElement('div');
    title.className = 'q-title';
    title.textContent = '\u2753 ' + (questions.length > 1 ? (questions.length + ' questions') : 'A question for you');
    wrap.appendChild(title);

    const submitBtn = document.createElement('button');
    submitBtn.className = 'q-submit';
    submitBtn.textContent = 'Submit answer';
    const status = document.createElement('div');
    status.className = 'q-status';

    function complete() {
      return questions.every((q, qi) => {
        const s = selections[qi];
        const hasSel = s && ((s instanceof Set) ? s.size > 0 : !!s);
        const hasOther = otherText[qi] && otherText[qi].trim();
        return hasSel || hasOther;
      });
    }
    function refresh() { submitBtn.disabled = !complete(); }

    questions.forEach((q, qi) => {
      const qb = document.createElement('div'); qb.className = 'q-block';
      if (q.header) { const h = document.createElement('span'); h.className = 'q-header'; h.textContent = q.header; qb.appendChild(h); }
      const qt = document.createElement('div'); /* [Q_RENDER_V1] */ qt.className = 'q-question'; qt.style.whiteSpace = 'pre-wrap'; try { renderMd(qt, q.question || ''); } catch (e) { qt.textContent = q.question || ''; } qb.appendChild(qt);
      const multi = !!q.multiSelect;
      if (multi) selections[qi] = new Set();
      const opts = document.createElement('div'); opts.className = 'q-options';
      (Array.isArray(q.options) ? q.options : []).forEach(opt => {
        const b = document.createElement('button');
        b.className = 'q-option';
        const lab = document.createElement('span'); lab.className = 'q-option-label'; lab.textContent = opt.label || ''; b.appendChild(lab);
        if (opt.description) { const d = document.createElement('span'); d.className = 'q-option-desc'; d.textContent = opt.description; b.appendChild(d); }
        b.addEventListener('click', () => {
          if (wrap.dataset.answered) return;
          if (multi) {
            if (selections[qi].has(opt.label)) { selections[qi].delete(opt.label); b.classList.remove('sel'); }
            else { selections[qi].add(opt.label); b.classList.add('sel'); }
          } else {
            selections[qi] = opt.label;
            opts.querySelectorAll('.q-option').forEach(x => x.classList.remove('sel'));
            b.classList.add('sel');
          }
          refresh();
        });
        opts.appendChild(b);
      });
      qb.appendChild(opts);
      const other = document.createElement('input');
      other.type = 'text'; other.className = 'q-other'; other.placeholder = 'Other\u2026 (type your own answer)';
      other.addEventListener('input', () => { otherText[qi] = other.value; refresh(); });
      qb.appendChild(other);
      wrap.appendChild(qb);
    });

    function answersMap() {
      const out = {};
      questions.forEach((q, qi) => {
        const key = q.question || ('question ' + (qi + 1));
        const parts = [];
        const s = selections[qi];
        if (s instanceof Set) s.forEach(l => parts.push(l));
        else if (s) parts.push(s);
        if (otherText[qi] && otherText[qi].trim()) parts.push(otherText[qi].trim());
        out[key] = q.multiSelect ? parts : (parts[0] || '');
      });
      return out;
    }

    function lock() {
      wrap.dataset.answered = '1';
      submitBtn.disabled = true;
      wrap.querySelectorAll('.q-option, .q-other').forEach(x => { x.disabled = true; });
    }
    function markAnswered(map) {
      lock();
      const chosen = map || answersMap();
      status.className = 'q-status answered';
      status.textContent = '\u2713 Answered: ' + Object.values(chosen).map(v => Array.isArray(v) ? v.join(', ') : v).filter(Boolean).join(' \u00b7 ');
    }
    function markExpired() {
      lock();
      status.className = 'q-status expired';
      status.textContent = '\u26a0 This question expired \u2014 the session that asked it is no longer running.';
    }

    submitBtn.addEventListener('click', () => {
      if (!complete() || wrap.dataset.answered) return;
      if (!id) { status.className = 'q-status expired'; status.textContent = '\u26a0 Cannot submit \u2014 missing question id. Type your answer in the chat instead.'; return; }
      if (_submittedQuestionIds.has(id)) return;
      _submittedQuestionIds.add(id);
      const map = answersMap();
      wrap._pendingMap = map;
      wrap.dataset.answered = '1';
      submitBtn.disabled = true;
      wrap.querySelectorAll('.q-option, .q-other').forEach(x => { x.disabled = true; });
      status.className = 'q-status';
      status.textContent = '\u23f3 Sending\u2026';
      try { ws.send(JSON.stringify({ type: 'question_answer', roomId: currentRoomId, tool_use_id: id, answers: map })); }
      catch (e) {
        _submittedQuestionIds.delete(id); wrap.dataset.answered = '';
        wrap.querySelectorAll('.q-option, .q-other').forEach(x => { x.disabled = false; });
        submitBtn.disabled = false;
        status.className = 'q-status expired'; status.textContent = '\u26a0 Send failed \u2014 try again.';
      }
    });

    wrap.appendChild(submitBtn);
    wrap.appendChild(status);

    if (id) _questionWidgets[id] = { markAnswered, markExpired, getMap: () => wrap._pendingMap || answersMap() };
    if (answeredState) markAnswered(answeredState); else refresh();
    return wrap;
  }

  function ensureOlderBtn() {
    if (!_pendingOlder.length) { _olderBtn?.remove(); _olderBtn = null; return; }
    if (!_olderBtn) {
      _olderBtn = document.createElement('button');
      _olderBtn.className = 'load-older-btn';
      _olderBtn.addEventListener('click', loadOlder);
    }
    if (_olderBtn !== messagesEl.firstChild) messagesEl.insertBefore(_olderBtn, messagesEl.firstChild);
    const n = Math.min(OLDER_BATCH, _pendingOlder.length);
    _olderBtn.textContent = `↑ Load ${n} older — ${_pendingOlder.length} hidden`;
  }

  function loadOlder() {
    if (!_pendingOlder.length) return;
    const cut = Math.max(0, _pendingOlder.length - OLDER_BATCH);
    const batch = _pendingOlder.slice(cut);
    _pendingOlder = _pendingOlder.slice(0, cut);
    const prevH = messagesEl.scrollHeight, prevTop = messagesEl.scrollTop;
    const frag = document.createDocumentFragment();
    for (const m of batch) {
      const node = m.type === 'tool'
        ? ((m.toolName === 'AskUserQuestion' && m.args && Array.isArray(m.args.questions)) ? applyStamp(buildQuestionWidget(m.args, m.id, m.answered || null), m.ts) : buildToolNode(m.toolName, m.args, m.result, m.ts))
        : buildMsgNode(m.type, m.text || '', m.engine, m.ts);   // [BUBBLE_TS_V1]
      if (node) frag.appendChild(node);
    }
    const anchor = _olderBtn ? _olderBtn.nextSibling : messagesEl.firstChild;
    messagesEl.insertBefore(frag, anchor);
    ensureOlderBtn();
    messagesEl.scrollTop = prevTop + (messagesEl.scrollHeight - prevH);
  }

  function renderStoredDisplay(msgs) {
    _restoring = true;
    messagesEl.innerHTML = '';
    _olderBtn = null;
    storedMsgData        = msgs.slice();   // full data retained for save fidelity
    lastAssistantDataIdx = -1;
    lastToolDataIdx      = -1;
    for (let k = 0; k < storedMsgData.length; k++) {
      if (storedMsgData[k].type === 'assistant') lastAssistantDataIdx = k;
      else if (storedMsgData[k].type === 'tool') lastToolDataIdx = k;
    }

    const split = Math.max(0, msgs.length - INITIAL_RENDER);
    _pendingOlder = msgs.slice(0, split);
    ensureOlderBtn();
    for (const m of msgs.slice(split)) renderOneStored(m);

    if (!_olderScrollWired) {
      _olderScrollWired = true;
      messagesEl.addEventListener('scroll', () => {
        if (!_restoring && _pendingOlder.length && messagesEl.scrollTop < 60) loadOlder();
      });
    }

    // Pin to the newest message. Content (markdown/images/fonts) reflows after
    // insertion, so a single synchronous scroll lands mid-transcript; re-pin across
    // several frames + on image load, and keep _restoring=true until settled so the
    // scroll-to-load-older handler cannot fire and drag the view far back.
    pinToBottomAfterRestore();
    updateLastQuestion();
    ensureHideObserver(); decorateBubbles(); applyHiddenBubbles(); updateHiddenBar();
  }

  function pinToBottomAfterRestore() {
    let frames = 0;
    const pin = () => {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      if (++frames < 8) requestAnimationFrame(pin);
    };
    requestAnimationFrame(pin);
    messagesEl.querySelectorAll('img').forEach(img => {
      if (!img.complete) img.addEventListener('load', () => { if (_restoring) messagesEl.scrollTop = messagesEl.scrollHeight; }, { once: true });
    });
    setTimeout(() => { messagesEl.scrollTop = messagesEl.scrollHeight; _restoring = false; }, 300);
  }

  // ── WebSocket connection ───────────────────────────────────────────────────
  function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}${API_BASE}/ws`;
  }

  function startKeepalive() {
    stopKeepalive();
    keepaliveInterval = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    }, 25_000);
  }
  function stopKeepalive() { clearInterval(keepaliveInterval); keepaliveInterval = null; }

  function scheduleReconnect() {
    const delay = Math.min(2000 * Math.pow(2, wsReconnectAttempt), 30_000);
    wsReconnectAttempt++;
    setWsDot('reconnecting');
    setStatus(`Reconnecting in ${Math.ceil(delay / 1000)}s…`);
    wsReconnectTimer = setTimeout(connect, delay);
  }

  function connect() {
    clearTimeout(wsReconnectTimer);
    setWsDot('connecting');
    setStatus('Connecting…');
    ws = new WebSocket(wsUrl());

    ws.onopen = () => {
      wsReconnectAttempt = 0;
      setWsDot('connected');
      startConnTime();
      btnSend.disabled = false;
      startKeepalive();
      startStallWatch();
      // Announce our stable client id FIRST so the bridge can reattach a live
      // Claude turn that was running when we disconnected (refresh / blip).
      ws.send(JSON.stringify({ type: 'hello', clientId, roomId: currentRoomId }));
      const prevSessionId = localStorage.getItem(SESSION_KEY);
      if (prevSessionId) {
        currentSessionId = prevSessionId;
        // Pinned room adopts the session into the room (keeps stable key); legacy
        // resume_session re-roots the socket onto the session-id room.
        ws.send(JSON.stringify({ type: PINNED_ROOM ? 'adopt_session' : 'resume_session', id: prevSessionId }));
        if (!hasConnectedBefore) fetchAndRestoreHistory(prevSessionId);
        if (hasConnectedBefore) showToast('Reconnected — restoring context…', 'success');
      } else {
        if (hasConnectedBefore) showToast('Reconnected', 'success');
      }
      hasConnectedBefore = true;
      setTimeout(() => { try { outboxFlush(); } catch (e) {} }, 1000);   // [TASK646] recover any un-ACKed sends (server dedups by reqId)
      // [CONF_USERROW_IDENTITY_V1] Until the first conf_sync after this connect lands, no
      // pending send may be failed on age. The fallback re-arm covers a room that never
      // sends a sync at all (no conference), so an entry can't hang in-flight forever.
      _confSyncGraceArmed = false;
      setTimeout(function () {
        if (!_confSyncGraceArmed) { _confSyncGraceArmed = true; confPendRearm(currentRoomId, CONF_PEND_REGRACE_MS); }
      }, 20000);
    };

    ws.onclose = () => {
      stopKeepalive();
      confPendSuspend();   // [CONF_USERROW_IDENTITY_V1] a dead socket is not evidence of failure — hold, don't fail
      setBusy(false);
      setWsDot('disconnected');
      if (hasConnectedBefore) showToast('Disconnected — reconnecting…', 'warning');
      scheduleReconnect();
    };

    ws.onerror = () => { setWsDot('error'); };

    ws.onmessage = ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleMsg(msg);
    };
  }

  // ── Attachments (screenshots / files) ───────────────────────────────────────
  // Files are uploaded to the server immediately and stored per-user; Claude reads
  // them back by path. Pending uploads show as removable chips above the input.
  let pendingAttachments = [];   // { path, name, isImage, previewUrl }
  let uploadsInFlight = 0;

  function renderAttachBar() {
    attachBar.innerHTML = '';
    if (!pendingAttachments.length && uploadsInFlight === 0) {
      attachBar.classList.add('hidden');
      return;
    }
    attachBar.classList.remove('hidden');
    pendingAttachments.forEach((a, i) => {
      const chip = document.createElement('div');
      chip.className = 'attach-chip';
      if (a.isImage && a.previewUrl) {
        const img = document.createElement('img');
        img.className = 'attach-thumb';
        img.src = a.previewUrl;
        chip.appendChild(img);
      } else {
        const ic = document.createElement('span');
        ic.className = 'attach-icon';
        ic.textContent = '📄';
        chip.appendChild(ic);
      }
      const label = document.createElement('span');
      label.className = 'attach-name';
      label.textContent = a.name;
      chip.appendChild(label);
      const rm = document.createElement('button');
      rm.className = 'attach-remove';
      rm.title = 'Remove';
      rm.textContent = '×';
      rm.onclick = () => {
        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
        pendingAttachments.splice(i, 1);
        renderAttachBar();
      };
      chip.appendChild(rm);
      attachBar.appendChild(chip);
    });
    if (uploadsInFlight > 0) {
      const up = document.createElement('div');
      up.className = 'attach-chip attach-uploading';
      up.innerHTML = '<div class="spinner spinner-sm"></div><span>Uploading…</span>';
      attachBar.appendChild(up);
    }
  }

  // Reject files above a safe margin under the 30 MiB nginx / express.raw ceiling
  // so a too-large mobile capture fails loudly with a clear message instead of
  // silently 413-ing at the proxy. (task #321)
  const MAX_UPLOAD_BYTES = 28 * 1024 * 1024;   // 28 MiB

  // [MOBILE_PHOTO_DOWNSCALE_V1] Shrink large images in the browser BEFORE upload
  // so low-RAM phones (e.g. a 4 GB Samsung A14) don't run out of memory holding a
  // full-resolution camera photo. Big images are decoded and redrawn at <=2000px
  // then re-encoded (JPEG for photos, PNG kept so transparency survives). gif/svg,
  // already-small images, or ANY failure pass the ORIGINAL file straight through —
  // this never blocks an upload.
  const DOWNSCALE_MAX_SIDE = 2000;
  const DOWNSCALE_MIN_BYTES = 1024 * 1024;   // below this, not worth re-encoding
  async function maybeDownscaleImage(file) {
    try {
      const type = (file.type || '').toLowerCase();
      if (!type.startsWith('image/')) return file;
      if (type === 'image/gif' || type === 'image/svg+xml') return file;
      if (file.size < DOWNSCALE_MIN_BYTES) return file;
      if (typeof createImageBitmap !== 'function') return file;

      let bmp;
      try { bmp = await createImageBitmap(file); } catch (e) { return file; }
      const w = bmp.width, h = bmp.height;
      if (!w || !h) { if (bmp.close) bmp.close(); return file; }

      const scale = Math.min(1, DOWNSCALE_MAX_SIDE / Math.max(w, h));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));

      const canvas = document.createElement('canvas');
      canvas.width = tw; canvas.height = th;
      canvas.getContext('2d').drawImage(bmp, 0, 0, tw, th);
      if (bmp.close) bmp.close();

      const keepPng = (type === 'image/png');
      const outType = keepPng ? 'image/png' : 'image/jpeg';
      const blob = await new Promise(function (r) { canvas.toBlob(r, outType, 0.85); });
      canvas.width = canvas.height = 0;   // release the backing store promptly
      if (!blob || blob.size >= file.size) return file;   // no size win — keep original

      const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
      const ext = keepPng ? '.png' : '.jpg';
      return new File([blob], base + ext, { type: outType });
    } catch (e) {
      return file;
    }
  }

  async function uploadFile(file) {
    if (!file) return;
    file = await maybeDownscaleImage(file);
    if (file.size > MAX_UPLOAD_BYTES) {
      showToast(`"${file.name || 'file'}" is too large (max 28 MB)`, 'error');
      return;
    }
    uploadsInFlight++;
    renderAttachBar();
    try {
      const res = await fetch(API_BASE + '/upload', {
        method: 'POST',
        headers: {
          // Always octet-stream: the global express.json() (bridge-server.js) runs
          // before the raw /upload route and would consume an application/json body
          // (e.g. a .json document) into an object, making req.body a non-Buffer and
          // failing the upload. octet-stream sidesteps it; the server derives the
          // name from X-Filename and never reads this content-type. (task #321)
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name || 'file'),
        },
        body: file,
      });
      const data = await res.json();
      if (!res.ok || !data.path) throw new Error(data.error || 'upload failed');
      const isImage = (file.type || '').startsWith('image/');
      pendingAttachments.push({
        path: data.path,
        name: data.name || file.name || 'file',
        isImage,
        previewUrl: isImage ? URL.createObjectURL(file) : null,
      });
    } catch (e) {
      showToast('Upload failed: ' + e.message, 'error');
    } finally {
      uploadsInFlight--;
      renderAttachBar();
    }
  }

  function clearAttachments() {
    pendingAttachments.forEach(a => { if (a.previewUrl) URL.revokeObjectURL(a.previewUrl); });
    pendingAttachments = [];
    renderAttachBar();
  }

  // #btn-attach is a <label for="file-input">: pointer/touch taps open the picker
  // via NATIVE label activation (no JS click — the reliable path on mobile). We add
  // ONLY a keyboard path here so the role="button" label is operable via Enter/Space
  // (labels aren't in the tab order / don't self-activate on keys). No pointer click
  // handler exists, so there is no double activation. (task #321)
  btnAttach.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
      e.preventDefault();          // stop Space from scrolling the page
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => {
    Array.from(fileInput.files || []).forEach(uploadFile);
    fileInput.value = '';   // allow re-selecting the same file
  });

  // Paste a screenshot/image straight into the message box.
  inputEl.addEventListener('paste', e => {
    const imgs = Array.from(e.clipboardData?.items || [])
      .filter(it => it.kind === 'file' && it.type.startsWith('image/'));
    if (!imgs.length) return;   // plain-text paste keeps default behaviour
    e.preventDefault();
    imgs.forEach(it => {
      const blob = it.getAsFile();
      if (blob) {
        const named = new File([blob], blob.name || `screenshot-${Date.now()}.png`,
          { type: blob.type });
        uploadFile(named);
      }
    });
  });

  // ── Input history (shell-style ArrowUp/ArrowDown recall) ── INPUT_HISTORY_V1 ─
  const inputHistory = [];   // oldest first, most-recent last
  let historyIdx = -1;       // -1 = live (un-recalled) draft
  let historyDraft = '';
  function setInputValue(v) {
    inputEl.value = v;
    inputEl.dispatchEvent(new Event('input'));
    inputEl.setSelectionRange(v.length, v.length);
  }
  function recallHistory(dir) {            // dir -1 = older, +1 = newer
    if (!inputHistory.length) return false;
    if (dir < 0) {
      if (historyIdx === -1) { historyDraft = inputEl.value; historyIdx = 0; }
      else if (historyIdx < inputHistory.length - 1) historyIdx++;
      else { return true; }
    } else {
      if (historyIdx <= 0) { historyIdx = -1; setInputValue(historyDraft); return true; }
      historyIdx--;
    }
    setInputValue(inputHistory[inputHistory.length - 1 - historyIdx]);
    return true;
  }

  // ── Send ──────────────────────────────────────────────────────────────────
  // [TASK646] Durable-send client outbox. A non-conference chat is held in localStorage
  // until the server ACKs it (chat_ack) or its row completes; on reconnect any un-ACKed
  // entry is resent with its ORIGINAL reqId so the server dedups (no double-run) and a
  // silently-lost message is recovered rather than vanishing.
  const OUTBOX_KEY = 'bridge_outbox::v1';
  function _outboxAll() { try { const v = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]'); return Array.isArray(v) ? v.filter(Boolean) : []; } catch { return []; } }
  function _outboxSave(list) { try { if (list && list.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(list)); else localStorage.removeItem(OUTBOX_KEY); return true; } catch { return false; } }   // [TASK646C/E] never discard an unacked send; report persist success
  function outboxAdd(e) { const l = _outboxAll().filter(x => x.reqId !== e.reqId); l.push(e); return _outboxSave(l); }   // [TASK646E] true iff durably persisted
  function outboxRemove(reqId) { if (!reqId) return; _outboxSave(_outboxAll().filter(x => x.reqId !== reqId)); }
  function outboxRemoveRoom(roomId) { if (!roomId) return; _outboxSave(_outboxAll().filter(x => x.roomId !== roomId)); }
  // [TASK646H] Follow a draft->session room promotion: rekey any un-ACKed outbox entry from the
  // old (draft) room id onto the canonical session id. Without this, outboxFlush() — which only
  // resends entries whose roomId === currentRoomId — can never resend a message queued under the
  // draft id after currentRoomId is repointed, silently losing it. The resend keeps its reqId, and
  // the server records completion under the promoted key, so it dedups rather than re-running.
  function outboxRekeyRoom(oldId, newId) { if (!oldId || !newId || oldId === newId) return; _outboxSave(_outboxAll().map(x => (x && x.roomId === oldId) ? { ...x, roomId: newId } : x)); }
  function mintReqId() { return 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
  const OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;   // [TASK646E] mirror server DONE_TTL: older than this, the server may have forgotten the reqId
  function outboxFlush() {
    if (ws?.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    for (const e of _outboxAll().filter(x => x.roomId === currentRoomId)) {
      if ((now - (e.ts || 0)) >= OUTBOX_MAX_AGE_MS) {   // [TASK646E] too old to dedup safely — resolve WITHOUT dispatch (never a silent dup, never a silent loss)
        outboxRemove(e.reqId);
        try { appendMsg('error', '⚠ A message from ' + new Date(e.ts).toLocaleString() + ' could not be confirmed delivered (it may have run and only lost its acknowledgement). Auto-resend was suppressed to avoid a duplicate — resend manually only if you are sure it did not take effect:\n' + String(e.text || '').slice(0, 300), { ts: now }); } catch (er) {}   // [TASK646F] cannot assert not-sent
        continue;
      }
      try { ws.send(JSON.stringify({ type: 'chat', text: e.text, attachments: e.attachments || [], engineMode: e.engineMode || 'global', displayedEngine: e.displayedEngine, roomId: e.roomId, reqId: e.reqId, rowTs: e.rowTs, rowMid: e.rowMid, resend: true })); } catch (err) {}
    }
  }

  function sendMessage() {
    const text = inputEl.value.trim();
    if (!text && !pendingAttachments.length) return;
    if (uploadsInFlight > 0) { showToast('Wait for the upload to finish', 'warning'); return; }
    const _wsOpen = ws?.readyState === WebSocket.OPEN;   // [TASK646C]
    // [TASK646C] A plain non-conference send to an established/linked room is durably queued
    // even offline (flushed on reconnect). Conference, fresh-room association, and engine-unknown
    // paths need a live round-trip, so they still bail when the socket is down.
    const _plainEstablished = !confModeOn(currentRoomId) && displayedEngine && (storedMsgData.length > 0 || roomAlreadyLinked());
    if (!_wsOpen && !_plainEstablished) { if (text) showToast('Not connected — reconnecting…', 'warning'); return; }
    // [ENGINE_AUTHORITATIVE_V1] For a global-mode room, don't send until the bar's engine is known
    // (the server fails closed otherwise). Fetch it, then the user resends.
    if (!confModeOn(currentRoomId) && !displayedEngine) { pollUsage(); showToast('Confirming engine… please resend in a moment', 'info'); return; }

    const attachments = pendingAttachments.map(a => ({ path: a.path, name: a.name }));
    const echo = text + (attachments.length
      ? (text ? '\n' : '') + attachments.map(a => `📎 ${a.name}`).join('\n')
      : '');
    // [CONF_TASK_ASSOC_V1] Fresh conference: ask about task association BEFORE any optimistic render/send.
    if (confModeOn(currentRoomId) && !activeConf && !(confState && (confState.status === 'running' || confState.status === 'paused'))) {
      if (confStartGuard) { showToast('Finish the task-association step first', 'info'); return; }
      openConfTaskModal({ text: text, echo: echo, attachments: attachments });
      return;
    }
    // [ROOM_TASK_ASSOC_V1] While the room-start modal is open (or its async choice is in
    // flight), a repeated Enter/Send must NEVER fall through to the ordinary send path —
    // that would dispatch the first message without completing the association workflow.
    // Block it here, exactly like the conference guard does with confStartGuard.
    if (_roomStartGuard || _roomStartPending) { showToast('Finish the task-association step first', 'info'); return; }
    // Fresh NORMAL room: before the FIRST message is dispatched, offer the same task-
    // association workflow the conference uses. Fires only when this room has no messages
    // yet and is not already linked to a task. Cancel dispatches nothing and leaves the
    // composer intact, so the prompt re-appears on the next send attempt.
    if (!confModeOn(currentRoomId) && storedMsgData.length === 0 && !roomAlreadyLinked()) {
      openRoomStartTaskModal({ text: text, echo: echo, attachments: attachments });
      return;
    }
    // [CONF_USERROW_IDENTITY_V1] A live conference owns this room's chat, so this message
    // becomes a server-logged interjection. Mint its row id HERE and paint the optimistic
    // bubble under it, so the authoritative row reconciles onto this bubble instead of
    // appending a second one. Reaching this line with conference mode on means the
    // conference is live — a fresh start returned above, into the task-association modal.
    const _confLive = confModeOn(currentRoomId) && confIdentReady(currentRoomId);
    const _iid = _confLive ? String(confUuid()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) : '';
    const _useIid = !!(_iid && _iid.length >= 8);
    const _userBubble = appendMsg('user', echo, _useIid ? { mid: 'conf:interject-' + _iid } : null);
    // [BUBBLE_TS_V1] One canonical creation instant per row: minted HERE, declared to the
    // server, ratified there, then broadcast unchanged to every device (and to the stored
    // row), so the optimistic bubble and every other view show the same number immediately.
    const _sentRow = storedMsgData.length ? storedMsgData[storedMsgData.length - 1] : null;
    const _rowTs   = (_sentRow && Number.isFinite(_sentRow.ts)) ? _sentRow.ts : Date.now();
    const _rowMid  = (_sentRow && _sentRow.mid) || null;
    clearLastQuestion();
    if (confModeOn(currentRoomId)) {   // [CONFERENCE_V1] start / interject a conference
      if (_useIid) confPendAdd(currentRoomId, { iid: _iid, text: text, echo: echo, ts: Date.now(), state: 'sending' });
      ws.send(JSON.stringify({ type: 'chat', text, attachments, engineMode: 'conference', leadEngine: confLead(currentRoomId), roomId: currentRoomId, interjectId: _useIid ? _iid : undefined, rowTs: _rowTs, rowMid: _rowMid }));   // [BUBBLE_TS_V1]
      if (_useIid) confPendArm(currentRoomId, _iid, CONF_PEND_MS);
    } else {
      // [ENGINE_GLOBAL_ONLY_V1] One global engine: the mode is always 'global' and
      // displayedEngine is what the selector/bar is showing, which the server verifies.
      const _reqId = mintReqId();   // [TASK646] durable-send identity, stable across resend/replay
      const _persistOk = outboxAdd({ reqId: _reqId, roomId: currentRoomId, text, attachments, engineMode: 'global', displayedEngine, rowTs: _rowTs, rowMid: _rowMid, ts: Date.now() });
      if (!_persistOk) {   // [TASK646E] no durable client copy -> keep composer/attachments, undo the optimistic bubble, do NOT dispatch
        try { if (_userBubble && _userBubble.remove) _userBubble.remove(); } catch (e) {}
        showToast('Could not save your message locally — not sent. Free up browser storage and resend.', 'error');
        return;
      }
      if (_wsOpen) { try { ws.send(JSON.stringify({ type: 'chat', text, attachments, engineMode: 'global', displayedEngine, roomId: currentRoomId, reqId: _reqId, rowTs: _rowTs, rowMid: _rowMid })); } catch (e) {} }   // [BUBBLE_TS_V1]
      else showToast('Offline — your message is saved and will send when reconnected', 'info');   // [TASK646C] durable offline queue; outboxFlush() resends on reconnect
    }
    try { _liveTurnRoom = currentRoomId; if (typeof _updateRoomDots === "function") _updateRoomDots(); } catch (e) {}   // [GSD_ROOM_SPIN_V1]
    setCurrentTask(text.replace(/\s+/g, ' ').trim().slice(0, 140));
    if (text && inputHistory[inputHistory.length - 1] !== text) {
      inputHistory.push(text);
      if (inputHistory.length > 50) inputHistory.shift();
    }
    historyIdx = -1;

    inputEl.value = '';
    userResizedInput = false;
    autoGrowInput();
    clearAttachments();
  }

  btnSend.onclick = sendMessage;
  // On touch/mobile devices Enter should insert a newline (send via the button),
  // since there's no Shift key to reach for. On desktop keep Enter-to-send.
  const enterInsertsNewline = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !enterInsertsNewline) { e.preventDefault(); sendMessage(); return; }
    // ArrowUp recalls previous input only when the caret is at the very start,
    // so multi-line editing (moving up between lines) still works normally.
    if (e.key === 'ArrowUp' && inputEl.selectionStart === 0 && inputEl.selectionEnd === 0) {
      if (recallHistory(-1)) e.preventDefault();
    } else if (e.key === 'ArrowDown' && historyIdx !== -1) {
      if (recallHistory(1)) e.preventDefault();
    }
  });
  // Auto-grow up to 120px — but once the user drags the resize handle we stop
  // overriding their chosen height. INPUT_RESIZE_V1
  let userResizedInput = false;
  let lastAutoHeight = null;
  function autoGrowInput() {
    if (userResizedInput) return;
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + 'px';
    lastAutoHeight = inputEl.offsetHeight;
  }
  inputEl.addEventListener('input', autoGrowInput);
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      if (userResizedInput || lastAutoHeight == null) return;
      if (Math.abs(inputEl.offsetHeight - lastAutoHeight) > 1) userResizedInput = true;
    }).observe(inputEl);
  }

  // INPUT_RESIZE_TOP_V1 — drag the top-right grip up to grow the composer upward;
  // double-click it to return to auto-grow sizing.
  const gripEl = document.getElementById('chat-input-grip');
  if (gripEl) {
    let dragging = false, dragStartY = 0, dragStartH = 0;
    const vhMax = () => Math.round(window.innerHeight * 0.6);
    gripEl.addEventListener('pointerdown', e => {
      dragging = true; dragStartY = e.clientY; dragStartH = inputEl.offsetHeight;
      userResizedInput = true;
      try { gripEl.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });
    gripEl.addEventListener('pointermove', e => {
      if (!dragging) return;
      let h = dragStartH - (e.clientY - dragStartY);
      h = Math.max(38, Math.min(h, vhMax()));
      inputEl.style.height = h + 'px';
      e.preventDefault();
    });
    const endDrag = e => {
      if (!dragging) return;
      dragging = false;
      try { gripEl.releasePointerCapture(e.pointerId); } catch (_) {}
    };
    gripEl.addEventListener('pointerup', endDrag);
    gripEl.addEventListener('pointercancel', endDrag);
    gripEl.addEventListener('dblclick', () => {
      userResizedInput = false; inputEl.style.height = 'auto'; autoGrowInput();
    });
  }

  // ── Session management ────────────────────────────────────────────────────
  // ── [BUBBLE_TS_V1] Per-row creation stamp, always Buenos Aires ──────────────
  // Rendered as a data attribute consumed by a CSS ::after, so the text is NOT a DOM
  // text node: chat-search, textContent extraction and copy/paste never see it.
  const BA_TZ = 'America/Argentina/Buenos_Aires';
  let _baFmt = null;
  try {
    _baFmt = new Intl.DateTimeFormat('en-GB', { timeZone: BA_TZ, day: '2-digit', month: '2-digit',
                                                hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch (e) { _baFmt = null; }
  function fmtBaStamp(ms) {
    if (!Number.isFinite(ms)) return '';
    if (_baFmt) {
      try {
        const p = {};
        for (const part of _baFmt.formatToParts(ms)) p[part.type] = part.value;
        if (p.day && p.month && p.hour && p.minute) return p.day + '/' + p.month + ' ' + p.hour + ':' + p.minute;
      } catch (e) {}
    }
    // Fallback: Buenos Aires is UTC-3 all year (no DST), so this is exact.
    const d = new Date(ms - 3 * 3600000);
    const z = n => String(n).padStart(2, '0');
    return z(d.getUTCDate()) + '/' + z(d.getUTCMonth() + 1) + ' ' + z(d.getUTCHours()) + ':' + z(d.getUTCMinutes());
  }
  function applyStamp(el, ms) {
    if (!el || !el.dataset || !Number.isFinite(ms)) return el;
    try { el.dataset.ts = fmtBaStamp(ms); } catch (e) {}
    return el;
  }

  function fmtSessionDate(ts) {
    const d   = new Date(ts);
    const now = new Date();
    const time = d.toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
    if (d.toDateString() === now.toDateString()) return 'Today ' + time;
    const yest = new Date(now - 86400000);
    if (d.toDateString() === yest.toDateString()) return 'Yesterday ' + time;
    return d.toLocaleDateString('en', { month: 'short', day: 'numeric' }) + ' ' + time;
  }

  // -- Session title bar (name / current task / short id) --
  let sessionNameById = {};
  let pendingRoomName = (() => { try { return localStorage.getItem('bridge_pending_name::' + currentRoomId) || ''; } catch { return ''; } })();
  const taskKey = id => 'bridge_task_' + id;
  function setCurrentTask(text) {
    const id = currentSessionId;
    if (!id) { window._pendingTask = text; return; }
    if (text) localStorage.setItem(taskKey(id), text);
    updateTitlebar();
  }
  function updateTitlebar() {
    const id = currentSessionId;
    const nameEl = $('st-name'), idEl = $('st-id'), taskEl = $('st-task');
    if (nameEl) {
      const nm = (id && sessionNameById[id]) || pendingRoomName || 'New room';
      nameEl.textContent = nm; nameEl.title = nm;
      nameEl.style.minWidth = Math.min(20, (nm||'').length) + 'ch';
      try { document.title = (nm && nm !== 'New room') ? (nm + ' \u2014 Code Bridge') : 'Code Bridge'; } catch (e) {} /* TASK335_TAB_TITLE */
    }
    if (idEl) {
      idEl.textContent = id ? id.slice(0, 8) : '\u2014';
      idEl.title = id ? ('Claude session: ' + id + '\nRoom: ' + currentRoomId + '\n(click or press & hold to copy the full ID)') : 'No Claude session yet';
      idEl.style.cursor = id ? 'pointer' : '';
      if (!idEl._wired) {   /* SESSIDBTN_V2: click or press-and-hold #st-id to copy the full Claude session id */
        idEl._wired = true;
        // Copy the FULL session id (the complete form of the shortened code shown).
        // For a started room the room is re-keyed to its session id, so this doubles
        // as the room id; the toast also names the room. Draft/unstarted rooms have no
        // id yet -> guarded empty state.
        const copyRoomId = () => {
          const sid = currentSessionId;
          if (!sid) { if (typeof showToast === 'function') showToast('No Claude session yet \u2014 send a message first', 'info'); return; }
          const nm = (sessionNameById[sid] || pendingRoomName || 'New room');
          navigator.clipboard.writeText(sid).then(
            () => { if (typeof showToast === 'function') showToast('Room \u201C' + nm + '\u201D \u2014 ID copied: ' + sid, 'success'); },
            () => { if (typeof showToast === 'function') showToast('Copy failed \u2014 full ID is in the tooltip', 'error'); }
          );
        };
        // Press-and-hold (long-press) recognizer. Native selection / context-menu are
        // suppressed (CSS + contextmenu) so the hold wins consistently. A completed hold
        // fires copyRoomId and suppresses ONLY the trailing synthetic pointer-click
        // (detail>=1); a keyboard-activated click (detail===0) is never swallowed.
        const HOLD_MS = 500, MOVE_SLOP = 10;
        let holdTimer = null, holdPointerId = null, holdConsumed = false, holdResetTimer = null, downX = 0, downY = 0;
        const clearHoldTimer = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } };
        const scheduleHoldReset = () => { if (holdResetTimer) clearTimeout(holdResetTimer); holdResetTimer = setTimeout(() => { holdConsumed = false; holdResetTimer = null; }, 400); };
        const endTracking = () => { clearHoldTimer(); holdPointerId = null; };
        idEl.addEventListener('pointerdown', (e) => {
          if (e.button != null && e.button !== 0) return;   // primary button only
          if (e.isPrimary === false) return;                // ignore secondary touch pointers
          if (holdPointerId !== null) return;               // a pointer is already tracked -> a 2nd must not overwrite it
          holdPointerId = e.pointerId; holdConsumed = false; downX = e.clientX; downY = e.clientY;
          if (holdResetTimer) { clearTimeout(holdResetTimer); holdResetTimer = null; }
          try { idEl.setPointerCapture(e.pointerId); } catch (_) {}
          clearHoldTimer();
          holdTimer = setTimeout(() => {
            holdTimer = null;
            if (holdPointerId == null) return;
            holdConsumed = true;   // a real hold fired -> eat the synthetic click that follows
            copyRoomId();
          }, HOLD_MS);
        });
        idEl.addEventListener('pointermove', (e) => {
          if (e.pointerId !== holdPointerId) return;
          if (Math.abs(e.clientX - downX) > MOVE_SLOP || Math.abs(e.clientY - downY) > MOVE_SLOP) { endTracking(); scheduleHoldReset(); }
        });
        const onPointerEnd = (e) => { if (e.pointerId !== holdPointerId) return; endTracking(); scheduleHoldReset(); };
        idEl.addEventListener('pointerup', onPointerEnd);
        idEl.addEventListener('pointercancel', onPointerEnd);
        idEl.addEventListener('pointerleave', onPointerEnd);
        idEl.addEventListener('contextmenu', (e) => e.preventDefault());
        idEl.addEventListener('click', (e) => {
          if (e.detail !== 0 && holdConsumed) { holdConsumed = false; return; }   // swallow post-hold synthetic click only
          copyRoomId();
        });
      }
    }
    if (taskEl) {
      const t = id ? (localStorage.getItem(taskKey(id)) || '') : '';
      taskEl.textContent = t ? ('\u2316 ' + t) : '';
      taskEl.style.display = t ? '' : 'none';
    }
    const editEl = $('st-edit');
    if (editEl && !editEl._wired) { editEl._wired = true; editEl.onclick = startTitlebarRename; }
    renderEngineOptions();
  }

  // [ENGINE_GLOBAL_ONLY_V1] The LLM selector: exactly four entries \u2014 the two engines, each
  // labelled with the email of ITS OWN active account, and the two conference rooms named by
  // which engine leads. An engine whose credentials cannot start a turn right now is shown
  // greyed with the reason (re-auth lives in Settings \u25B8 Accounts, never here), and both
  // conference entries need BOTH engines usable.
  function engineOptionLabel(e) {
    const a = engineAccts[e] || {};
    const name = e === 'codex' ? 'Codex' : 'Claude';
    // [ENGINE_ACCT_COUNT_V1] "N of M" \u2014 accounts selected of accounts registered for this LLM.
    const count = (typeof a.count === 'number' && a.count > 0)
      ? ' \u00B7 ' + (a.selected || 0) + ' of ' + a.count : '';
    const acct = a.name || a.email;   // [ENGINE_LABEL_NAME_V1] show the short account tag ("Procyss"), fall back to email
    if (!a.available) return name + ' (' + (acct ? acct + ' \u00B7 re-auth needed' : (a.reason || 'not signed in')) + count + ')';
    if (acct) return name + ' (' + acct + count + ')';
    return name + (count ? ' (' + count.replace(/^ \u00B7 /, '') + ')' : '');
  }
  function renderEngineOptions() {
    const engSel = $('st-engine');
    if (!engSel) return;
    engSel.style.display = codexEnabled ? '' : 'none';
    const bothOk = engineAvailable('claude') && engineAvailable('codex');
    const opts = [
      { v: 'claude',      label: engineOptionLabel('claude'), ok: engineAvailable('claude') },
      { v: 'codex',       label: engineOptionLabel('codex'),  ok: engineAvailable('codex') },
      { v: 'conf-claude', label: '\uD83E\uDD1D Claude Lead Conference Room', ok: bothOk },
      { v: 'conf-codex',  label: '\uD83E\uDD1D Codex Lead Conference Room',  ok: bothOk },
    ];
    const inConf = confModeOn(currentRoomId);
    const want = inConf ? ('conf-' + confLead(currentRoomId)) : (displayedEngine || globalEngine);
    const sig = opts.map(o => o.v + '|' + o.label + '|' + (o.ok ? 1 : 0)).join('~');
    if (engSel._sig !== sig) {
      engSel._sig = sig;
      engSel.innerHTML = '';
      for (const o of opts) {
        const el = document.createElement('option');
        el.value = o.v; el.textContent = o.label;
        // The engine we are actually on stays selectable-as-shown even if it just went
        // unusable, so the control never lies about what the room will run.
        el.disabled = !o.ok && o.v !== want;
        engSel.appendChild(el);
      }
    }
    engSel.value = want;
    const eff = inConf ? confLead(currentRoomId) : (displayedEngine || globalEngine);
    engSel.classList.toggle('eng-codex', eff === 'codex');
    const a = engineAccts[eff === 'codex' ? 'codex' : 'claude'] || {};
    engSel.title = inConf
      ? ('Conference \u2014 ' + (eff === 'codex' ? 'Codex' : 'Claude') + ' leads, ' + (eff === 'codex' ? 'Claude' : 'Codex') + ' reviews')
      : ('LLM for this room \u2014 ' + (eff === 'codex' ? 'Codex' : 'Claude') + (a.email ? ' (' + a.email + ')' : '')
         + (a.available ? '' : ' \u2014 ' + (a.reason || 'unavailable') + '; re-authenticate in Settings \u25B8 Accounts'));
    if (!engSel._wired) {
      engSel._wired = true;
      engSel.addEventListener('change', () => {
        const v = engSel.value;
        // [TASK201_SWITCH_ROOM_GATE_V1] Capture conference state BEFORE setConfMode clears it,
        // so the engine-change gate below can tell "leaving conference" from a genuine change.
        const wasInConf = confModeOn(currentRoomId);
        if (v === 'conf-claude' || v === 'conf-codex') {   // [CONFERENCE_V1]
          const lead = v === 'conf-codex' ? 'codex' : 'claude';
          setConfLead(currentRoomId, lead);
          setConfMode(currentRoomId, true);
          if (typeof showToast === 'function') showToast('Conference mode \u2014 your next message starts a collaboration led by ' + (lead === 'codex' ? 'Codex' : 'Claude'), 'info');
          updateTitlebar();
          return;
        }
        const mode = v === 'codex' ? 'codex' : 'claude';
        const prevEngine = displayedEngine || globalEngine;   // [TASK201_SWITCH_ROOM_GATE_V1] engine before this change
        const engineChanged = mode !== prevEngine;
        setConfMode(currentRoomId, false);
        if (!roomEngineSync) {   // older server: nothing authoritative to talk to
          updateTitlebar(); pollUsage();
          return;
        }
        updateTitlebar();   // keep the acknowledged value until the server accepts
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          showToast('Not connected. Reconnect before changing the LLM.', 'error');
          return;
        }
        // [TASK201_SWITCH_ROOM_GATE_V1] A conversation can only be resumed by the engine that
        // created it, so a GENUINE Claude<->Codex change (made from outside conference) starts a
        // fresh room. Leaving conference, or re-asserting the same engine, keeps the room as before.
        if (!wasInConf && engineChanged) {
          if (!engineAvailable(mode)) {   // target engine unusable \u2014 don't fork; revert the selector
            showToast((mode === 'codex' ? 'Codex' : 'Claude') + ' is unavailable \u2014 sign in in Settings \u25b8 Accounts', 'warning');
            renderEngineOptions();
            return;
          }
          if (busy) {   // mid-turn: no local fork \u2014 let the server's authoritative refusal path decide
            ws.send(JSON.stringify({ type: 'set_engine', roomId: currentRoomId, mode, scope: 'global' }));
            return;
          }
          pendingEngineFork = { src: currentRoomId, srcSession: currentSessionId, want: mode };
          newSession();   // enter a fresh room for the new engine (currentRoomId updated synchronously)
          ws.send(JSON.stringify({ type: 'set_engine', roomId: currentRoomId, mode, scope: 'global' }));
          return;
        }
        // scope:'global' is explicit for new servers; older ones treat it as a room pin.
        ws.send(JSON.stringify({ type: 'set_engine', roomId: currentRoomId, mode, scope: 'global' }));
      });
    }
  }

  // Retained as an alias so existing callers (delete flow, usage overlays) keep
  // working; a "new session" now means "new room".
  // Inline rename of the CURRENT room straight from the titlebar pencil.
  // [ROOMNAME_NBSP_V1] Chrome trims/collapses normal spaces in a tab title but
  // keeps non-breaking spaces (U+00A0). Convert the leading/trailing regular
  // spaces a user types into U+00A0 so the padding survives; strip other stray
  // whitespace. Already-pasted U+00A0 is left untouched.
  function normRoomName(v) { // [ROOMNAME_BRAILLE_V1]
    if (v == null) return '';
    let s = String(v).replace(/[\r\n\t]+/g, ' ');
    s = s.replace(/^[ \u00A0\u2800]+/, m => '\u2800'.repeat(m.length))
         .replace(/[ \u00A0\u2800]+$/, m => '\u2800'.repeat(m.length));
    return /[^\s\u2800]/.test(s) ? s : '';
  }

  function startTitlebarRename() {
    const id = currentSessionId;
    const nameEl = $('st-name');
    if (!nameEl || nameEl.dataset.editing) return;
    const cur = (id && sessionNameById[id]) || pendingRoomName || (nameEl.textContent === 'New room' ? '' : nameEl.textContent);
    const inp = document.createElement('input');
    inp.className = 'st-rename-input';
    inp.value = cur; inp.maxLength = 200;   // [ROOMTITLE_MAXLEN_V1] allow long auto-titles to stay editable
    nameEl.dataset.editing = '1';
    nameEl.parentElement.classList.add('st-editing'); // [ROOMEDIT_FULLWIDTH_V1]
    nameEl.style.display = 'none';
    nameEl.after(inp);
    inp.focus(); inp.select();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true;
      const to = normRoomName(inp.value);
      inp.remove();
      nameEl.style.display = '';
      nameEl.parentElement.classList.remove('st-editing'); // [ROOMEDIT_FULLWIDTH_V1]
      delete nameEl.dataset.editing;
      if (save && to && to !== cur) {
        if (!id) {
          // Draft room has no server id yet: stash the name and apply it the moment
          // Claude assigns a real session id (see the 'session_id' handler).
          pendingRoomName = to;
          try { localStorage.setItem('bridge_pending_name::' + currentRoomId, to); } catch {}
          updateTitlebar();
          return;
        }
        try {
          await fetch(`${API_BASE}/sessions/${id}/name`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: to })
          });
          sessionNameById[id] = to;
          updateTitlebar();
          if (typeof loadSessions === 'function') loadSessions();
        } catch { showToast('Rename failed', 'error'); }
      }
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(true));
  }

  const newSession = () => newRoom();

  // ── Rooms ─────────────────────────────────────────────────────────────────
  // A room IS a conversation. Its key is the Claude session id once it has one,
  // or a temporary 'draft-…' id for a brand-new room. Entering a room pins THIS
  // tab to it (writes ?room= to the URL) so a reload rejoins the same room and two
  // browser tabs never cross over; two tabs on the same room mirror each other.
  async function enterRoom(roomKey, sessionId, opts) {
    sessionDropdown.classList.add('hidden');
    _inheritedParentTask = [];   // [ROOM_TASK_INHERIT_V1] never leak inheritance into an entered room
    roomEpoch++;
    roomServerConfirmed = false;   // [ROOMLINK_V1] new room until the server confirms a session
    pendingLinkRoomId = null;      // [ROOMLINK_V1] user-driven switch clears inbound-link intent
    hideRoomUnresolved();
    PINNED_ROOM   = roomKey;
    currentRoomId = roomKey;
    applyRoomBg(roomKey);
    if (!(opts && opts.keepLayout)) applyLayout(roomKey);   // [ROOM_LAYOUT_V1] restore this room's panes (sets OR clears every slot); [ROOM_INPLACE_OPEN_V1] keepLayout skips so an in-tab open from the task list leaves panes/tasks/sort untouched
    SESSION_KEY   = 'bridge_session_id::' + roomKey;
    setRoomUrl(roomKey);   // [ROOMLINK_V1] reflect into ?room= AND #room=
    if (_PRB || _RV) setVncRoom(roomKey);   // switch the live panel to this room's browser
    messagesEl.innerHTML = '';
    _pendingOlder = []; _olderBtn = null; _restoring = false;   // drop prior room's load-older backlog so it can't refill the new room
    currentAssistantEl   = null;
    currentAssistantText = '';
    lastToolEl = null;
    setBusy(false);
    resetConfUI();   // [CONFERENCE_ROOMSWITCH_V1] clear any prior room's conference banner
    confRestoreDraft(roomKey);   // [CONF_NEEDTASK_RECOVER_V1] hand back anything the server refused here
    hideContextWarning();
    refreshCompactNudge(roomKey);
    storedMsgData        = [];
    lastAssistantDataIdx = -1;
    lastToolDataIdx      = -1;
    currentSessionId = sessionId || null;
    pendingRoomName = sessionId ? '' : ((() => { try { return localStorage.getItem('bridge_pending_name::' + roomKey) || ''; } catch { return ''; } })());
    if (sessionId) localStorage.setItem(SESSION_KEY, sessionId); else localStorage.removeItem(SESSION_KEY);
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'switch_session', id: roomKey }));   // re-room this socket live
      if (sessionId) ws.send(JSON.stringify({ type: 'adopt_session', id: sessionId }));
    }
    if (sessionId) await fetchAndRestoreHistory(sessionId);
    try { if (window.__ccbT0) { var _ms = Math.round(performance.now() - window.__ccbT0); console.log("[ccb-open]", window.__ccbSrc, _ms + "ms"); if (typeof showToast === "function") showToast("open " + window.__ccbSrc + " " + _ms + "ms", "info"); window.__ccbT0 = 0; } } catch (eT) {}
    updateTitlebar();
    if (typeof refreshRoomBtn === 'function') refreshRoomBtn();
    if (typeof refreshCopyLinkBtn === 'function') refreshCopyLinkBtn();
    try { if (typeof renderTasks === 'function' && Array.isArray(lastTasks)) renderTasks(lastTasks); } catch (e) {}   // [ROOM_CURRENT_HL_ROW_V1] refresh task-row highlight on room switch
  }

  // Start a brand-new room from zero and enter it. It rides a temporary draft key
  // until the first reply assigns a real session id (see the 'session_id' handler).
  function newRoom() {
    const _src = currentRoomId;                 // [ROOM_LAYOUT_INHERIT_V1] capture BEFORE we switch
    const _id  = newDraftRoomId();
    seedAppearanceFrom(_src, _id);              // copy colour + panes so the new room matches this one
    enterRoom(_id, null);
    _inheritedParentTask = _rtLinkedTasksFor(_src);   // [ROOM_TASK_INHERIT_V1] offer to inherit the spawning room's task (set AFTER enterRoom, which clears it)
    setMcpDot('unknown');
    showToast('New room started', 'info');
  }

  // Back-compat shim: opening a past session = entering its room.
  async function switchToSession(id) {
    await enterRoom(id, id);
    showToast('Room loaded', 'success');
  }

  // ── Room picker: bind THIS tab to a named room and switch live (no reload) ──
  function refreshRoomBtn() {
    const b = document.getElementById('btn-room');
    if (b) b.textContent = '🚪 Room: ' + (PINNED_ROOM ? PINNED_ROOM.slice(0, 8) : 'none');
  }
  function switchRoom(rawName) {
    _inheritedParentTask = [];   // [ROOM_TASK_INHERIT_V1] never leak inheritance into a switched room
    const name = (rawName || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
    if (!name) return;
    if (name === PINNED_ROOM) { showToast('Already on room: ' + name, 'info'); return; }
    PINNED_ROOM = name;
    currentRoomId = name;
    applyRoomBg(name);
    applyLayout(name);   // [ROOM_LAYOUT_INHERIT_V1] restore panes on Room-button switch (A -> B -> A, no reload)
    roomEpoch++;
    roomServerConfirmed = false;   // [ROOMLINK_V1]
    pendingLinkRoomId = null;      // [ROOMLINK_V1]
    hideRoomUnresolved();
    SESSION_KEY = 'bridge_session_id::' + name;            // re-point session namespace
    setRoomUrl(name);                                      // [ROOMLINK_V1] ?room= AND #room=; a later reload/copy stays on this room
    if (_PRB || _RV) setVncRoom(name);   // switch the live panel to this room's browser
    const prev = localStorage.getItem(SESSION_KEY) || null;
    messagesEl.innerHTML = ''; _pendingOlder = []; _olderBtn = null; _restoring = false; currentAssistantEl = null; currentAssistantText = '';
    lastToolEl = null; setBusy(false); storedMsgData = []; lastAssistantDataIdx = -1; lastToolDataIdx = -1;
    resetConfUI();   // [CONFERENCE_ROOMSWITCH_V1] clear any prior room's conference banner
    confRestoreDraft(name);   // [CONF_NEEDTASK_RECOVER_V1] hand back anything the server refused here
    currentSessionId = prev;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'switch_session', id: name }));   // re-room this socket live
      if (prev) ws.send(JSON.stringify({ type: 'adopt_session', id: prev }));
    }
    if (prev) fetchAndRestoreHistory(prev);
    if (typeof updateTitlebar === 'function') updateTitlebar();
    refreshRoomBtn();
    if (typeof refreshCopyLinkBtn === 'function') refreshCopyLinkBtn();
    try { if (typeof renderTasks === 'function' && Array.isArray(lastTasks)) renderTasks(lastTasks); } catch (e) {}   // [ROOM_CURRENT_HL_ROW_V1] refresh task-row highlight on room switch
    showToast('Room: ' + name + (prev ? '' : ' (new)'), 'success');
  }
  (function wireRoomBtn() {
    const b = document.getElementById('btn-room');
    if (!b) return;
    refreshRoomBtn();
    b.onclick = () => {
      document.getElementById('settings-dropdown')?.classList.add('hidden');
      const name = prompt('Connect this tab to which room?\nTabs sharing a room name mirror each other.', PINNED_ROOM || '');
      if (name != null && name.trim()) switchRoom(name.trim());
    };
  })();

  // ── Shareable room link + inbound-link resolution (ROOMLINK_V1) ─────────────
  // Room identity used to live only in an OPTIONAL ?room= param written lazily (after the
  // first reply). A URL copied before that — or one whose param was dropped in transit —
  // arrived bare, so another device silently opened ITS OWN last room. We now (1) reflect
  // the current room into BOTH ?room= and #room= on every load/switch so the address bar is
  // never bare, (2) offer a Copy-link button that only enables once the server has confirmed
  // a session for THIS room, and (3) show an honest banner when a link points at a room the
  // server cannot resolve — instead of a silent wrong room.
  function setRoomUrl(id) {
    if (!id) return;
    try {
      const u = new URL(location.href);
      u.searchParams.set('room', id);
      u.hash = 'room=' + encodeURIComponent(id);
      history.replaceState(null, '', u);
    } catch (e) {}
  }
  function buildShareUrl(id) {
    const u = new URL(location.href);
    u.searchParams.set('room', id);
    u.hash = 'room=' + encodeURIComponent(id);
    return u.href;
  }
  function refreshCopyLinkBtn() {
    // [ROOMLINK_DELETE_V1] Shareable-link button removed; retained as the chip-refresh hook.
    try { if (typeof refreshRoomTaskChip === 'function') refreshRoomTaskChip(); } catch (e) {}
  }
  (function wireCopyLinkBtn() {   // [ROOMLINK_V1c] robust anchor: btn-room is absent in index.html
    _copyLinkBtn = document.createElement('button');
    _copyLinkBtn.id = 'btn-copy-room-link';
    _copyLinkBtn.type = 'button';
    _copyLinkBtn.className = 'st-copy-link';
    _copyLinkBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" style="display:block"><path d="M10 14a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1.5 1.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M14 10a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1.5-1.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    _copyLinkBtn.style.cssText = 'cursor:pointer;background:transparent;border:0;padding:0 4px;opacity:.85;color:#fff;line-height:0';
    _copyLinkBtn.addEventListener('click', async () => {
      if (_copyLinkBtn.disabled || !currentRoomId) return;
      const url = buildShareUrl(currentRoomId);
      try { await navigator.clipboard.writeText(url); showToast('Room link copied — anyone you send it to opens THIS room', 'success'); }
      catch (e) { showToast(url, 'info'); }
    });
    // [ROOMLINK_DELETE_V1] Shareable-link button deleted — created element is discarded, never inserted.
    _copyLinkBtn = null;
    refreshCopyLinkBtn();
  })();

  // ── [ROOMTASK_BTN_V1] Room-side "link this room to a task" control ───────────
  // A 🗂 titlebar button (beside 🔗 Copy-link) available on any confirmed room. It
  // writes to the canonical task_rooms M:N store via the same Laravel-proxied task
  // API the task-detail panel already uses (POST/DELETE /tasks/{file}/rooms). No new
  // storage: a room may link to many tasks and a task to many rooms. The chip shows
  // how many tasks THIS room is linked to, read from the in-memory lastTasks cache.
  let _rtTasks = [];
  // >>> [ROOM_MEMORY_VIEWER_V1] [ROOM_MEMORY_EDIT_V1] Viewer + editor for this room's memory + instructions.
  (function () {
    var _rmOverlay = null, _rmData = null, _rmEntry = null, _rmBtn = null;
    var _rmEditing = false, _rmDirty = false;
    var _rmView = null, _rmEdit = null, _rmHeadName = null, _rmEditBtn = null, _rmSaveBtn = null, _rmCancelBtn = null, _rmLock = null;
    function _rmEsc(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _rmTryClose(); } }
    function _rmConfirmDiscard() { return !_rmDirty || window.confirm('Discard unsaved changes?'); }
    function _rmTryClose() { if (_rmConfirmDiscard()) _rmClose(); }
    function _rmClose() {
      if (_rmOverlay && _rmOverlay.parentNode) _rmOverlay.parentNode.removeChild(_rmOverlay);
      _rmOverlay = null; _rmData = null; _rmEntry = null; _rmBtn = null; _rmEditing = false; _rmDirty = false;
      document.removeEventListener('keydown', _rmEsc, true);
    }
    function _rmFmtBytes(n) {
      n = Number(n) || 0;
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (Math.round(n / 102.4) / 10) + ' KB';
      return (Math.round(n / 104857.6) / 10) + ' MB';
    }
    function _rmLabel(e) { return (e && (e.label || e.name)) || '(sin nombre)'; }
    function _rmStripAudit(s) { return String(s || '').replace(/^<!--\s*\[ROOM_MEMORY_EDIT\][^\n]*-->\n?/, ''); }

    function _rmSetEditing(on) {
      _rmEditing = !!on;
      if (_rmView) _rmView.style.display = _rmEditing ? 'none' : 'block';
      if (_rmEdit) _rmEdit.style.display = _rmEditing ? 'block' : 'none';
      if (_rmSaveBtn) _rmSaveBtn.style.display = _rmEditing ? 'inline-block' : 'none';
      if (_rmCancelBtn) _rmCancelBtn.style.display = _rmEditing ? 'inline-block' : 'none';
      if (_rmEditBtn) _rmEditBtn.style.display = (!_rmEditing && _rmEntry && _rmEntry.editable) ? 'inline-block' : 'none';
      if (_rmLock) _rmLock.style.display = (!_rmEditing && _rmEntry && !_rmEntry.editable) ? 'inline-block' : 'none';
    }

    function _rmShow(entry, btn, buttons) {
      if (!_rmConfirmDiscard()) return;
      _rmEntry = entry; _rmBtn = btn; _rmDirty = false;
      for (var k = 0; k < buttons.length; k++) buttons[k].style.background = 'transparent';
      if (btn) btn.style.background = 'rgba(127,127,127,.25)';
      if (_rmHeadName) _rmHeadName.textContent = _rmLabel(entry);
      var meta = '';
      if (entry.omitted) meta = '\n\n[⚠ Omitted (size limit) — ' + _rmFmtBytes(entry.originalBytes) + ' on disk]';
      else if (entry.truncated) meta = '\n\n[⚠ Truncated — showing part of ' + _rmFmtBytes(entry.originalBytes) + ']';
      if (_rmView) { _rmView.textContent = (entry.content || '') + meta; _rmView.scrollTop = 0; }
      if (_rmEdit) _rmEdit.value = _rmStripAudit(entry.content || '');
      _rmSetEditing(false);
    }

    function _rmDoSave() {
      if (!_rmEntry || !_rmEntry.editable) return;
      var rid = (typeof currentRoomId !== 'undefined' && currentRoomId) ? currentRoomId : null;
      if (!rid) { if (typeof showToast === 'function') showToast('Open a room first', 'warning'); return; }
      var payload = { roomId: rid, fileType: _rmEntry.fileType, fileName: _rmEntry.postName || _rmEntry.name, content: _rmEdit.value, create: !!_rmEntry._create };
      if (_rmSaveBtn) { _rmSaveBtn.disabled = true; _rmSaveBtn.textContent = 'Saving…'; }
      fetch(API_BASE + '/room-memory', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify(payload) })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }, function () { return { ok: r.ok, status: r.status, j: {} }; }); })
        .then(function (res) {
          if (_rmSaveBtn) { _rmSaveBtn.disabled = false; _rmSaveBtn.textContent = 'Save'; }
          if (!res.ok) { if (typeof showToast === 'function') showToast((res.j && res.j.error) ? res.j.error : ('Could not save (' + res.status + ')'), 'error'); return; }
          _rmDirty = false; _rmEditing = false;
          var keepName = payload.fileName, keepType = payload.fileType;
          if (typeof showToast === 'function') showToast('Saved ✓', 'success');
          _rmReload(function () { _rmSelectByNameType(keepName, keepType); });
        })
        .catch(function () { if (_rmSaveBtn) { _rmSaveBtn.disabled = false; _rmSaveBtn.textContent = 'Save'; } if (typeof showToast === 'function') showToast('Could not save', 'error'); });
    }

    var _rmSelectByNameType = function () {};
    var _rmReload = function () {};

    function _rmOpen(data) {
      _rmClose();
      _rmData = data;
      var wrap = document.createElement('div');
      _rmOverlay = wrap;
      wrap.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px';
      wrap.addEventListener('mousedown', function (e) { if (e.target === wrap) _rmTryClose(); });
      var panel = document.createElement('div');
      panel.style.cssText = 'background:#1e1e22;color:#eaeaea;width:min(1100px,96vw);height:min(86vh,900px);border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.5);display:flex;flex-direction:column;overflow:hidden;border:1px solid rgba(255,255,255,.12)';
      var head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid rgba(255,255,255,.12);flex:0 0 auto';
      var title = document.createElement('div');
      title.textContent = '📄 Room memory and instructions';
      title.style.cssText = 'font-weight:600;font-size:14px;flex:1 1 auto';
      var closeBtn = document.createElement('button');
      closeBtn.textContent = '✕';
      closeBtn.title = 'Close (Esc)';
      closeBtn.style.cssText = 'cursor:pointer;background:transparent;border:0;color:inherit;font-size:16px;opacity:.8;padding:2px 6px';
      closeBtn.addEventListener('click', _rmTryClose);
      head.appendChild(title); head.appendChild(closeBtn);
      var body = document.createElement('div');
      body.style.cssText = 'display:flex;flex:1 1 auto;min-height:0';
      var list = document.createElement('div');
      list.style.cssText = 'flex:0 0 300px;overflow:auto;border-right:1px solid rgba(255,255,255,.12);padding:8px';
      var right = document.createElement('div');
      right.style.cssText = 'flex:1 1 auto;display:flex;flex-direction:column;min-width:0;min-height:0';
      var rhead = document.createElement('div');
      rhead.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.08);flex:0 0 auto';
      _rmHeadName = document.createElement('div');
      _rmHeadName.style.cssText = 'flex:1 1 auto;font-size:12px;opacity:.8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      _rmLock = document.createElement('span'); _rmLock.textContent = '🔒'; _rmLock.title = 'Read only'; _rmLock.style.cssText = 'font-size:12px;opacity:.6;display:none';
      _rmEditBtn = document.createElement('button'); _rmEditBtn.textContent = 'Edit';
      _rmEditBtn.style.cssText = 'cursor:pointer;background:#2d6cdf;border:0;color:#fff;font-size:12px;border-radius:6px;padding:4px 10px;display:none';
      _rmEditBtn.addEventListener('click', function () { _rmSetEditing(true); if (_rmEdit) _rmEdit.focus(); });
      _rmSaveBtn = document.createElement('button'); _rmSaveBtn.textContent = 'Save';
      _rmSaveBtn.style.cssText = 'cursor:pointer;background:#1e9e5a;border:0;color:#fff;font-size:12px;border-radius:6px;padding:4px 10px;display:none';
      _rmSaveBtn.addEventListener('click', _rmDoSave);
      _rmCancelBtn = document.createElement('button'); _rmCancelBtn.textContent = 'Cancel';
      _rmCancelBtn.style.cssText = 'cursor:pointer;background:transparent;border:1px solid rgba(255,255,255,.25);color:inherit;font-size:12px;border-radius:6px;padding:4px 10px;display:none';
      _rmCancelBtn.addEventListener('click', function () { if (!_rmConfirmDiscard()) return; _rmDirty = false; if (_rmEntry && _rmEntry._create) { _rmReload(); } else { _rmSetEditing(false); if (_rmEdit && _rmEntry) _rmEdit.value = _rmStripAudit(_rmEntry.content || ''); } });
      rhead.appendChild(_rmHeadName); rhead.appendChild(_rmLock); rhead.appendChild(_rmEditBtn); rhead.appendChild(_rmSaveBtn); rhead.appendChild(_rmCancelBtn);
      _rmView = document.createElement('pre');
      _rmView.style.cssText = 'flex:1 1 auto;overflow:auto;margin:0;padding:14px 16px;white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;display:block';
      _rmEdit = document.createElement('textarea');
      _rmEdit.spellcheck = false;
      _rmEdit.style.cssText = 'flex:1 1 auto;width:100%;box-sizing:border-box;resize:none;overflow:auto;margin:0;padding:14px 16px;border:0;outline:none;background:#141417;color:#eaeaea;white-space:pre;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;display:none';
      _rmEdit.addEventListener('input', function () { _rmDirty = true; });
      right.appendChild(rhead); right.appendChild(_rmView); right.appendChild(_rmEdit);
      body.appendChild(list); body.appendChild(right);
      panel.appendChild(head); panel.appendChild(body);
      wrap.appendChild(panel);
      document.body.appendChild(wrap);
      document.addEventListener('keydown', _rmEsc, true);

      function build() {
        list.innerHTML = '';
        var entries = [];
        var idx = (_rmData && _rmData.memoryIndex) || null;
        if (idx) entries.push({ e: idx, sec: 'Memory' });
        var mf = (_rmData && _rmData.memoryFiles) || [];
        for (var i = 0; i < mf.length; i++) entries.push({ e: mf[i], sec: 'Memory' });
        var ins = (_rmData && _rmData.instructions) || [];
        for (var j = 0; j < ins.length; j++) entries.push({ e: ins[j], sec: 'Instructions' });

        var buttons = [];
        var lastSec = null, first = null;
        for (var m = 0; m < entries.length; m++) {
          (function (rec) {
            if (rec.sec !== lastSec) {
              lastSec = rec.sec;
              var h = document.createElement('div');
              h.textContent = rec.sec;
              h.style.cssText = 'font-size:10px;text-transform:uppercase;letter-spacing:.05em;opacity:.55;margin:10px 4px 4px';
              list.appendChild(h);
            }
            var bb = document.createElement('div');
            bb.style.cssText = 'cursor:pointer;padding:6px 8px;border-radius:6px;font-size:12px;display:flex;gap:6px;align-items:baseline;background:transparent';
            var nm = document.createElement('span');
            nm.textContent = _rmLabel(rec.e);
            nm.style.cssText = 'flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
            var tag = document.createElement('span');
            tag.style.cssText = 'font-size:10px;opacity:.5;flex:0 0 auto';
            tag.textContent = rec.e.omitted ? '⚠' : (rec.e.truncated ? '✂' : (rec.e.editable ? '✎' : _rmFmtBytes(rec.e.originalBytes)));
            bb.appendChild(nm); bb.appendChild(tag);
            bb.addEventListener('click', function () { _rmShow(rec.e, bb, buttons); });
            buttons.push(bb);
            list.appendChild(bb);
            if (!first) first = { e: rec.e, b: bb };
          })(entries[m]);
        }

        // Create affordances (server says the room is editable / no room CLAUDE.md yet).
        if (_rmData && _rmData.editable) {
          var ch = document.createElement('div');
          ch.textContent = 'Create'; ch.style.cssText = 'font-size:10px;text-transform:uppercase;letter-spacing:.05em;opacity:.55;margin:14px 4px 4px';
          list.appendChild(ch);
          if (!_rmData.roomClaudePresent) {
            var cCla = document.createElement('div');
            cCla.textContent = '+ Room instruction (CLAUDE.md)';
            cCla.style.cssText = 'cursor:pointer;padding:6px 8px;border-radius:6px;font-size:12px;color:#7fbcff;background:transparent';
            cCla.addEventListener('click', function () { _rmStartCreate('instruction', 'CLAUDE.md', 'Room CLAUDE.md', buttons); });
            list.appendChild(cCla);
          }
          var cTopic = document.createElement('div');
          cTopic.textContent = '+ New topic…';
          cTopic.style.cssText = 'cursor:pointer;padding:6px 8px;border-radius:6px;font-size:12px;color:#7fbcff;background:transparent';
          cTopic.addEventListener('click', function () {
            if (!_rmConfirmDiscard()) return;
            var name = window.prompt('File name (.md):', 'notas.md');
            if (!name) return;
            if (!/^[A-Za-z0-9._-]+\.md$/i.test(name) || name === 'MEMORY.md' || name.charAt(0) === '.') { if (typeof showToast === 'function') showToast('Invalid name (use name.md)', 'error'); return; }
            _rmStartCreate('memory', name, name, buttons);
          });
          list.appendChild(cTopic);
        }

        return { buttons: buttons, first: first };
      }

      function _rmStartCreate(fileType, postName, label, buttons) {
        if (!_rmConfirmDiscard()) return;
        for (var k = 0; k < buttons.length; k++) buttons[k].style.background = 'transparent';
        _rmEntry = { editable: true, fileType: fileType, postName: postName, name: postName, label: label, content: '', _create: true };
        _rmBtn = null; _rmDirty = false;
        if (_rmHeadName) _rmHeadName.textContent = label + ' (new)';
        if (_rmView) _rmView.textContent = '';
        if (_rmEdit) _rmEdit.value = '';
        _rmSetEditing(true);
        if (_rmEdit) _rmEdit.focus();
      }

      var built = build();
      _rmSelectByNameType = function (name, type) {
        var b2 = build();
        var target = null;
        var all = [];
        var d = _rmData || {};
        if (d.memoryIndex) all.push(d.memoryIndex);
        (d.memoryFiles || []).forEach(function (e) { all.push(e); });
        (d.instructions || []).forEach(function (e) { all.push(e); });
        for (var i = 0; i < all.length; i++) {
          var e = all[i];
          if (e && ((e.postName || e.name) === name) && (type ? e.fileType === type : true)) { target = e; break; }
        }
        // find its button by label
        var idxBtn = -1, seen = [];
        // rebuild returns buttons in list order matching entries order (index/memory/instructions)
        var order = [];
        if (d.memoryIndex) order.push(d.memoryIndex);
        (d.memoryFiles || []).forEach(function (e) { order.push(e); });
        (d.instructions || []).forEach(function (e) { order.push(e); });
        for (var j = 0; j < order.length; j++) { if (order[j] === target) { idxBtn = j; break; } }
        if (target && idxBtn >= 0 && b2.buttons[idxBtn]) _rmShow(target, b2.buttons[idxBtn], b2.buttons);
        else if (b2.first) _rmShow(b2.first.e, b2.first.b, b2.buttons);
      };
      _rmReload = function (cb) {
        var rid = (typeof currentRoomId !== 'undefined' && currentRoomId) ? currentRoomId : null;
        if (!rid) return;
        fetch(API_BASE + '/room-memory?roomId=' + encodeURIComponent(rid), { headers: { 'Accept': 'application/json' } })
          .then(function (r) { return r.json(); })
          .then(function (j) { _rmData = j; var b3 = build(); if (cb) cb(); else if (b3.first) _rmShow(b3.first.e, b3.first.b, b3.buttons); })
          .catch(function () {});
      };

      if (built.first) _rmShow(built.first.e, built.first.b, built.buttons);
      else { if (_rmView) _rmView.textContent = 'No memory or instructions for this room.'; _rmSetEditing(false); }
    }

    function _rmFetch() {
      var rid = (typeof currentRoomId !== 'undefined' && currentRoomId) ? currentRoomId : null;
      if (!rid) { if (typeof showToast === 'function') showToast('Open a room first', 'warning'); return; }
      fetch(API_BASE + '/room-memory?roomId=' + encodeURIComponent(rid), { headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }, function () { return { ok: r.ok, status: r.status, j: {} }; }); })
        .then(function (res) {
          if (!res.ok) {
            var msg = (res.status === 404) ? 'Unknown room'
              : (res.status === 409) ? 'Could not determine this room’s account'
              : ('Could not load memory (' + res.status + ')');
            if (typeof showToast === 'function') showToast(msg, 'error');
            return;
          }
          _rmOpen(res.j);
        })
        .catch(function () { if (typeof showToast === 'function') showToast('Could not load memory', 'error'); });
    }
    var btn = document.createElement('button');
    btn.id = 'btn-room-memory';
    btn.type = 'button';
    btn.title = 'View and edit this room’s memory and instructions';
    btn.textContent = '📄';
    btn.style.cssText = 'cursor:pointer;background:transparent;border:0;padding:0 4px;opacity:.85;color:#fff;line-height:0;font-size:14px';
    btn.addEventListener('click', _rmFetch);
    var roomBtn = document.getElementById('btn-room');
    var bar = document.getElementById('session-titlebar') || document.getElementById('header-controls');
    if (roomBtn && roomBtn.parentNode) roomBtn.parentNode.insertBefore(btn, roomBtn.nextSibling);
    else if (bar) bar.appendChild(btn);
  })();
  // <<< [ROOM_MEMORY_VIEWER_V1]

  // >>> [ROOM_DOCS_V1] Titlebar "Documents" folder: lists documents generated into this
  // room's documents folder and offers a download link for each. Read-only (list + download).
  (function () {
    function _rdFmtBytes(n) {
      n = Number(n) || 0;
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (Math.round(n / 102.4) / 10) + ' KB';
      return (Math.round(n / 104857.6) / 10) + ' MB';
    }
    function _rdEscapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]; }); }
    function _rdClose() { var m = document.getElementById('roomdocs-modal'); if (m) m.remove(); document.removeEventListener('keydown', _rdEsc, true); }
    function _rdEsc(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _rdClose(); } }
    function _rdDownloadUrl(name) {
      return API_BASE + '/room-documents/download?roomId=' + encodeURIComponent(currentRoomId) + '&name=' + encodeURIComponent(name);
    }
    function _rdRender(docs) {
      var p = document.getElementById('roomdocs-panel'); if (!p) return;
      var html = '<div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">' +
        '<div style="font-size:15px;font-weight:600;flex:1 1 auto">\uD83D\uDCC1 Documents in this room</div>' +
        '<button id="rd-close" style="cursor:pointer;background:transparent;border:0;color:inherit;font-size:16px;opacity:.8;padding:2px 6px">\u2715</button></div>';
      if (!docs.length) {
        html += '<div style="opacity:.65;font-size:13px;padding:8px 0">No documents yet. Documents I generate for you in this room will appear here to download.</div>';
      } else {
        html += '<div style="display:flex;flex-direction:column;gap:6px">';
        docs.forEach(function (d) {
          var when = '';
          try { when = new Date(d.mtime).toLocaleString(); } catch (e) {}
          html += '<div style="display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;border:1px solid #374151;background:#0b1220">' +
            '<div style="flex:1 1 auto;min-width:0"><div style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + _rdEscapeHtml(d.name) + '</div>' +
            '<div style="font-size:11px;opacity:.6">' + _rdFmtBytes(d.size) + (when ? ' \u00b7 ' + _rdEscapeHtml(when) : '') + '</div></div>' +
            '<a href="' + _rdEscapeHtml(_rdDownloadUrl(d.name)) + '" download style="flex:0 0 auto;text-decoration:none;cursor:pointer;padding:5px 12px;border-radius:6px;border:1px solid #065f46;background:#047857;color:#ecfdf5;font-size:12px">\u2193 Download</a></div>';
        });
        html += '</div>';
      }
      p.innerHTML = html;
      var c = document.getElementById('rd-close'); if (c) c.onclick = _rdClose;
    }
    function _rdOpen() {
      var rid = (typeof currentRoomId !== 'undefined' && currentRoomId) ? currentRoomId : null;
      if (!rid || String(rid).startsWith('draft-')) { if (typeof showToast === 'function') showToast('Send a message first, then documents for this room appear here', 'info'); return; }
      _rdClose();
      var wrap = document.createElement('div');
      wrap.id = 'roomdocs-modal';
      wrap.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px';
      wrap.innerHTML = '<div id="roomdocs-panel" style="background:#111827;color:#e5e7eb;border:1px solid #374151;border-radius:12px;max-width:560px;width:100%;max-height:80vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.5);padding:18px">Loading\u2026</div>';
      wrap.addEventListener('mousedown', function (e) { if (e.target === wrap) _rdClose(); });
      document.body.appendChild(wrap);
      document.addEventListener('keydown', _rdEsc, true);
      fetch(API_BASE + '/room-documents?roomId=' + encodeURIComponent(rid), { headers: { 'Accept': 'application/json' }, cache: 'no-store' })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }, function () { return { ok: r.ok, status: r.status, j: {} }; }); })
        .then(function (res) {
          if (!res.ok) { var p = document.getElementById('roomdocs-panel'); if (p) p.textContent = (res.j && res.j.error) ? res.j.error : ('Could not load documents (' + res.status + ')'); return; }
          _rdRender((res.j && Array.isArray(res.j.documents)) ? res.j.documents : []);
        })
        .catch(function () { var p = document.getElementById('roomdocs-panel'); if (p) p.textContent = 'Could not load documents'; });
    }
    var btn = document.createElement('button');
    btn.id = 'btn-room-docs';
    btn.type = 'button';
    btn.title = 'Documents created in this room (download)';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" style="display:block"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
    btn.style.cssText = 'cursor:pointer;background:transparent;border:0;padding:0 4px;opacity:.85;color:#fff;line-height:0';
    btn.addEventListener('click', _rdOpen);
    var roomBtn = document.getElementById('btn-room');
    var bar = document.getElementById('session-titlebar') || document.getElementById('header-controls');
    if (roomBtn && roomBtn.parentNode) roomBtn.parentNode.insertBefore(btn, roomBtn.nextSibling);
    else if (bar) bar.appendChild(btn);
  })();
  // <<< [ROOM_DOCS_V1]

  function roomTaskEnabled() { return !!(roomServerConfirmed && currentRoomId && !String(currentRoomId).startsWith('draft-')); }
  function _rtLinkedTasksFor(rid) {   // [ROOM_TASK_INHERIT_V1] parameterized variant of _rtLinkedTasks
    rid = String(rid || '');
    if (!rid || typeof lastTasks === 'undefined' || !Array.isArray(lastTasks)) return [];
    return lastTasks.filter(t => t && Array.isArray(t.rooms) && t.rooms.some(rm => String(rm.room_key) === rid));
  }
  function _rtLinkedTasks() { return _rtLinkedTasksFor(currentRoomId); }
  // [ROOM_TASK_INHERIT_V1] cross-tab hand-off. The "New room in a new tab" pop-out is a fresh
  // page load in a separate JS context, so the in-memory _inheritedParentTask cannot survive it.
  // Persist the parent room’s task(s) keyed by the new draft rid (mirrors seedAppearanceFrom),
  // then hydrate + consume it when the start modal renders in the new tab.
  function _seedInheritTaskFrom(srcId, newId) {
    try {
      if (!srcId || !newId || srcId === newId) return;
      var ts = _rtLinkedTasksFor(srcId).map(function (t) { return { id: t.id, file: t.file, title: t.title }; });
      if (ts.length) localStorage.setItem('ccb-inherit-task::' + newId, JSON.stringify(ts));
    } catch (e) {}
  }
  function _readInheritTaskSeed(rid) {
    try {
      if (!rid) return [];
      var raw = localStorage.getItem('ccb-inherit-task::' + rid);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter(function (t) { return t && (t.file || t.id); }) : [];
    } catch (e) { return []; }
  }
  function _consumeInheritTaskSeed(rid) {
    try { if (rid) localStorage.removeItem('ccb-inherit-task::' + rid); } catch (e) {}
  }
  function refreshRoomTaskChip() {
    if (!_linkTaskBtn) return;
    const on = roomTaskEnabled();
    _linkTaskBtn.disabled = !on;
    _linkTaskBtn.style.opacity = on ? '0.85' : '0.35';
    // [ROOMTASK_CONSOLIDATE_V1] One control: tag alone when unlinked; tag + task number when linked.
    const linked = on ? _rtLinkedTasks() : [];
    let label = '';
    if (linked.length === 1) label = String(linked[0].id || '');   // [ROOMTASK_NUMONLY_V1] bare number, no "task-"
    else if (linked.length > 1) label = linked.length + ' tasks';
    const lbl = _linkTaskBtn.querySelector('.rt-lbl');
    if (lbl) { lbl.textContent = label; lbl.style.display = label ? '' : 'none'; }
    if (!on) _linkTaskBtn.title = 'Send a message first, then you can link this room to a task';
    else if (linked.length === 1) _linkTaskBtn.title = linked[0].title || label;
    else if (linked.length > 1) _linkTaskBtn.title = linked.map(t => 'task-' + (t.id || '') + ' ' + (t.title || '')).join('\n');
    else _linkTaskBtn.title = 'Link this room to a task';
    try { highlightCurrentRoomTask(); } catch (e) {}   // [ROOM_CURRENT_HL_ROW_V2]
  }
  function _rtSyncChip() {
    try { Promise.resolve(typeof loadTasks === 'function' ? loadTasks() : null).then(() => refreshRoomTaskChip()).catch(() => refreshRoomTaskChip()); }
    catch (e) { refreshRoomTaskChip(); }
  }
  function _rtClose() { _ttInvalidate(); const m = document.getElementById('roomtask-modal'); if (m) m.remove(); document.removeEventListener('keydown', _rtEsc, true); }
  function _rtEsc(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _rtClose(); } }
  function _rtPanelEl() { return document.getElementById('roomtask-panel'); }
  function _rtCurrentFilter() { const s = document.getElementById('rt-search'); return s ? s.value : ''; }
  async function _rtPost(file, roomKey) {
    const r = await fetch(API_BASE + '/tasks/' + encodeURIComponent(file) + '/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room_key: roomKey, label: '' }) });
    return r.ok;
  }
  async function _rtDelete(file, rid) {
    const r = await fetch(API_BASE + '/tasks/' + encodeURIComponent(file) + '/rooms/' + encodeURIComponent(rid), { method: 'DELETE' });
    return r.ok;
  }
  function _rtReload() {
    fetch(API_BASE + '/tasks', { cache: 'no-store' }).then(r => r.ok ? r.json() : { tasks: [] })
      .then(d => { _rtTasks = (d && Array.isArray(d.tasks)) ? d.tasks : _rtTasks; if (_rtPanelEl()) _rtPaint(_rtCurrentFilter()); }).catch(() => {});
    _rtSyncChip();
  }
  function openRoomTaskModal() {
    if (!roomTaskEnabled()) { showToast('Send a message first to link this room', 'info'); return; }
    _rtClose();
    const wrap = document.createElement('div');
    wrap.id = 'roomtask-modal';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px';
    wrap.innerHTML = '<div id="roomtask-panel" style="background:#111827;color:#e5e7eb;border:1px solid #374151;border-radius:12px;max-width:560px;width:100%;max-height:80vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.5);padding:18px">Loading…</div>';
    wrap.addEventListener('mousedown', e => { if (e.target === wrap) _rtClose(); });
    document.body.appendChild(wrap);
    document.addEventListener('keydown', _rtEsc, true);
    fetch(API_BASE + '/tasks', { cache: 'no-store' }).then(r => r.ok ? r.json() : { tasks: [] })
      .then(d => { _rtTasks = (d && Array.isArray(d.tasks)) ? d.tasks : []; _rtPaint(''); })
      .catch(() => { const p = _rtPanelEl(); if (p) p.textContent = 'Could not load the task list.'; });
  }
  function _rtPaint(filter) {
    const p = _rtPanelEl(); if (!p) return;
    const rid = String(currentRoomId || '');
    const linked = _rtTasks.filter(t => t && Array.isArray(t.rooms) && t.rooms.some(rm => String(rm.room_key) === rid));
    const q = (filter || '').toLowerCase().trim();
    const pool = _rtTasks.filter(t => t && t.status !== 'done')
      .filter(t => !q || taskLabel(t).toLowerCase().indexOf(q) >= 0 || String(t.id || '').indexOf(q) >= 0)
      .sort(function (a, b) {   // [ROOMTASK_SORT_DESC_V1] highest task number first
        const na = parseInt(String((a && a.id) || ''), 10), nb = parseInt(String((b && b.id) || ''), 10);
        if (isNaN(na) && isNaN(nb)) return 0;
        if (isNaN(na)) return 1;
        if (isNaN(nb)) return -1;
        return nb - na;
      });
    p.innerHTML =
      '<div style="font-size:15px;font-weight:600;margin-bottom:4px">🗂 Link this room to a task</div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:12px">Saved to task_rooms and shown in the task detail. A room can link to several tasks.</div>' +
      '<div id="rt-linked"></div>' +
      '<input id="rt-search" placeholder="Filter tasks by title or number…" style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin-bottom:8px">' +
      '<div id="rt-list" style="max-height:40vh;overflow:auto;display:flex;flex-direction:column;gap:4px"></div>' +
      '<div style="margin-top:12px;display:flex;justify-content:space-between;gap:8px">' +
        '<button id="rt-new" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #065f46;background:#047857;color:#ecfdf5">➕ Create task & link</button>' +
        '<button id="rt-close" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Close</button>' +
      '</div>';
    const lw = p.querySelector('#rt-linked');
    if (linked.length) {
      const head = document.createElement('div'); head.style.cssText = 'font-size:12px;opacity:.7;margin-bottom:4px'; head.textContent = 'Already linked to:'; lw.appendChild(head);
      linked.forEach(t => {
        const rm = t.rooms.find(r => String(r.room_key) === rid);
        const row = document.createElement('div'); row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;border:1px solid #374151;background:#0b1220;margin-bottom:4px';
        const lab = document.createElement('div'); lab.style.cssText = 'flex:1 1 auto;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'; lab.textContent = '🗂 task-' + (t.id || '') + ' · ' + taskLabel(t);
        const un = document.createElement('button'); un.style.cssText = 'flex:0 0 auto;cursor:pointer;padding:4px 10px;border-radius:6px;border:1px solid #7f1d1d;background:#3f1d1d;color:#fecaca;font-size:12px'; un.textContent = 'Unlink';
        un.onclick = () => { un.disabled = true; _rtDelete(t.file, rm.rid).then(ok => { if (ok) { showToast('Unlinked from task-' + (t.id || ''), 'success'); _rtReload(); } else { un.disabled = false; showToast('Could not unlink', 'error'); } }); };
        row.appendChild(lab); row.appendChild(un); lw.appendChild(row);
      });
      const hr = document.createElement('div'); hr.style.cssText = 'height:1px;background:#374151;margin:8px 0'; lw.appendChild(hr);
    }
    const listEl = p.querySelector('#rt-list');
    const linkedFiles = new Set(linked.map(t => t.file));
    const rows = pool.filter(t => !linkedFiles.has(t.file));
    if (!rows.length) { listEl.innerHTML = '<div style="opacity:.6;padding:8px">No matches.</div>'; }
    else rows.slice(0, 200).forEach(t => {
      const b = document.createElement('button'); b.style.cssText = 'text-align:left;cursor:pointer;padding:8px 10px;border-radius:8px;border:1px solid #374151;background:#1f2937;color:#e5e7eb';
      b.textContent = 'task-' + (t.id || '?') + ' · ' + (taskLabel(t) || '(untitled)');
      b.onclick = () => { b.disabled = true; _rtPost(t.file, rid).then(async ok => { if (ok) { showToast('Room linked to task-' + (t.id || ''), 'success');
        // [TASKROOM_TITLE_V1] existing task -> always ask; close first (confirm z-index 200 < modal 9999)
        _rtClose();
        try { await _trApply({ taskId: String(t.id || ''), taskTitle: String(t.title || ''), roomKey: rid, sessionId: rid, existingTask: true }); } catch (e) {}
        _rtReload(); } else { b.disabled = false; showToast('Could not link (invalid key)', 'error'); } }); };
      listEl.appendChild(b);
    });
    const s = p.querySelector('#rt-search'); s.value = filter || ''; s.oninput = () => _rtPaint(s.value);
    p.querySelector('#rt-close').onclick = _rtClose;
    p.querySelector('#rt-new').onclick = _rtGeneratingView;   // TASK_TITLE_HAIKU_V1
    setTimeout(() => { try { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } catch (e) {} }, 0);
  }
  function _rtCreateView(seed) {
    const p = _rtPanelEl(); if (!p) return;
    seed = _ttSeed(seed);   // TASK_TITLE_HAIKU_V1
    const rid = String(currentRoomId || '');
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="rt-back" style="cursor:pointer;padding:4px 8px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">←</button><div style="font-size:15px;font-weight:600">Create task & link this room</div></div>' +
      '<div id="rt-note" style="display:none;font-size:12px;opacity:.75;margin:0 0 10px"></div>' +
      '<label style="font-size:12px;opacity:.7">Title</label>' +
      '<input id="rt-title" style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin:4px 0 6px">' +
      '<div id="rt-title-choices" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 10px"></div>' +   /* [RS_CREATE_DEFER_V1] */
      '<label style="font-size:12px;opacity:.7">Description (optional)</label>' +
      '<textarea id="rt-desc" rows="4" style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb;margin:4px 0 12px;resize:vertical"></textarea>' +
      '<div id="rt-fields" style="display:flex;flex-wrap:wrap;gap:10px;margin:0 0 12px"></div>' +
      '<div style="text-align:right;display:flex;gap:8px;justify-content:flex-end"><button id="rt-cancel2" style="cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb">Cancel</button><button id="rt-create" style="cursor:pointer;padding:6px 14px;border-radius:6px;border:1px solid #065f46;background:#047857;color:#ecfdf5">Create & link</button></div>' +
      '<div id="rt-err" style="color:#fca5a5;font-size:12px;margin-top:8px"></div>';
    p.querySelector('#rt-back').onclick = () => _rtPaint('');
    p.querySelector('#rt-cancel2').onclick = _rtClose;
    const titleEl = p.querySelector('#rt-title'), descEl = p.querySelector('#rt-desc'), cb = p.querySelector('#rt-create'), errEl = p.querySelector('#rt-err');
    titleEl.value = String((seed && seed.title) || '').replace(/\s+/g, ' ').trim().slice(0, 120);   // TASK_TITLE_HAIKU_V1
    descEl.value = String((seed && seed.description) || '');
    // [RS_CREATE_DEFER_V1] One-tap fills: the Haiku title or the original typed text; the
    // input stays freely editable for a custom title.
    (function () {
      const box = p.querySelector('#rt-title-choices'); if (!box) return;
      const _haiku = String((seed && seed.title) || '').replace(/\s+/g, ' ').trim();
      const _origT = String((seed && seed.originalTitle) || '').replace(/\s+/g, ' ').trim();
      const chip = function (label, val) {
        if (!val) return;
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label; b.title = val;
        b.style.cssText = 'cursor:pointer;font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid #4b5563;background:#1f2937;color:#cbd5e1;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        b.onclick = function () { titleEl.value = val.slice(0, 120); try { titleEl.focus(); titleEl.setSelectionRange(titleEl.value.length, titleEl.value.length); } catch (e) {} };
        box.appendChild(b);
      };
      if (_haiku || _origT) {
        const lab = document.createElement('span'); lab.textContent = 'Use:'; lab.style.cssText = 'font-size:11px;opacity:.6'; box.appendChild(lab);
        chip('\u2728 ' + _haiku, _haiku);
        chip('\u21a9 Original', _origT);
      }
    })();
    // [ROOMTASK_HAIKU_V3] Area + Project, identical to the conference create form:
    // same picker widget, same option source (distinct values across all tasks), same
    // blank default and "New..." escape hatch.
    const areaField = _confPickerField('Area', 'rt-area', '\u2014 No area \u2014');
    const projField = _confPickerField('Project', 'rt-project', '\u2014 No project \u2014');
    const fieldsEl = p.querySelector('#rt-fields');
    if (fieldsEl) { fieldsEl.appendChild(areaField.el); fieldsEl.appendChild(projField.el); }
    let _rtSeedTasks = []; try { _rtSeedTasks = lastTasks || []; } catch (e) { _rtSeedTasks = []; }
    areaField.populate(_confDistinctValues(_rtSeedTasks, 'area'));
    projField.populate(_confDistinctValues(_rtSeedTasks, 'project'));
    _applyCachedTaskDefaults(areaField, projField);   // [TASK_DEFAULTS_INSTANT_V1] present at first paint, before any fetch
    _applyTaskDefaults(areaField, projField, fieldsEl);   // [TASK_DEFAULTS_PREFILL_V1]
    _applyClassify(areaField, projField, fieldsEl);   // [TASK_CLASSIFY_OPUS_V1] auto-select when Opus returns
    fetch(API_BASE + '/tasks', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) {
        if (!fieldsEl || !fieldsEl.isConnected) return;   // user navigated away
        const all = (d && Array.isArray(d.tasks)) ? d.tasks : [];
        areaField.populate(_confDistinctValues(all, 'area'));
        projField.populate(_confDistinctValues(all, 'project'));
        _applyTaskDefaults(areaField, projField, fieldsEl);   // [TASK_DEFAULTS_PREFILL_V1] seed may not have held it
      })
      .catch(function () {});
    // [ROOMTASK_HAIKU_V3] Never leave the user staring at two blank boxes with no reason.
    const noteEl = p.querySelector('#rt-note');
    if (noteEl && seed && seed.empty) {
      noteEl.textContent = 'This room has no conversation yet \u2014 write the title and description yourself.';
      noteEl.style.display = '';
    }
    cb.onclick = () => {
      const title = (titleEl.value || '').replace(/\s+/g, ' ').trim();
      if (title.length < 3) { errEl.textContent = 'The title must be at least 3 characters.'; return; }
      const _area = areaField.getValue(), _project = projField.getValue();   // [TASK_DEFAULTS_PREFILL_V1]
      const _desc = (descEl.value || '').trim();
      // [ROOMTASK_BG_CREATE_V1] dismiss the modal instantly; create + link + title-apply all run in the background
      _rtClose();
      showToast('Creating task…', 'info');
      (async () => {
        try {
          const res = await ccbCreateTaskChecked({ title: title, description: _desc, area: _area, project: _project, rememberDefaults: true });   // [TASK_DUPCHECK_V1]
          if (res.cancelled) { showToast('Task not created', 'info'); return; }
          const j = res.j;
          if (!res.ok || !j || !j.file) throw new Error('create');
          if (!res.existing) _noteTaskDefaults(_area, _project);
          const ok = await _rtPost(j.file, rid);
          if (!ok) throw new Error('link');
          try { await _trApply({ taskId: String(j.id || ''), taskTitle: String(j.title || title), roomKey: rid, sessionId: rid, existingTask: !!res.existing }); } catch (e) {}
          _rtSyncChip();
          showToast(res.existing ? ('Merged into task-' + j.id + ' and room linked') : 'Task created and room linked', 'success');
        } catch (e) {
          showToast('Could not create/link the task. Try again.', 'error');
        }
      })();
    };
    setTimeout(() => { try { titleEl.focus(); } catch (e) {} }, 0);
  }
  (function wireLinkTaskBtn() {
    _linkTaskBtn = document.createElement('button');
    _linkTaskBtn.id = 'btn-link-task'; _linkTaskBtn.type = 'button'; _linkTaskBtn.className = 'st-link-task';
    // [ROOMTASK_CONSOLIDATE_V1] Tag glyph + inline label span (shows the task number when linked).
    _linkTaskBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" style="display:block;flex:0 0 auto"><path d="M4 4h7l9 9-7 7-9-9V4z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><circle cx="7.5" cy="7.5" r="1.4" fill="currentColor"/></svg><span class="rt-lbl" style="display:none;font-size:12px;line-height:1;white-space:nowrap"></span>';
    _linkTaskBtn.style.cssText = 'cursor:pointer;background:transparent;border:0;padding:0 4px;opacity:.85;color:#fff;display:inline-flex;align-items:center;gap:0';
    _linkTaskBtn.addEventListener('click', () => { if (!_linkTaskBtn.disabled) openRoomTaskModal(); });
    _roomTaskChip = null;   // [ROOMTASK_CONSOLIDATE_V1] chip merged into the button
    const host = _copyLinkBtn || document.getElementById('btn-copy-room-link');
    const bar = document.getElementById('session-titlebar') || document.getElementById('header-controls');
    if (host && host.parentNode) { host.parentNode.insertBefore(_linkTaskBtn, host.nextSibling); }
    else if (bar) { bar.appendChild(_linkTaskBtn); }
    else { _linkTaskBtn = null; _roomTaskChip = null; return; }
    refreshRoomTaskChip();
  })();

  // ── [ROOM_TASK_ASSOC_V1] First-message task-association workflow for NORMAL rooms ──────
  // Parity with the conference first-message modal. Reuses the canonical task_rooms M:N link
  // (_rtPost + _trApply, same store the 🗂 button writes). For a brand-new draft room the link
  // is deferred until the draft is promoted to a confirmed session id (handled in the
  // 'session_id' case above); for an already-confirmed reopened-empty room it links inline
  // before the message is dispatched. The captured message is dispatched EXACTLY once.
  const _RS_BTN_ROW = 'text-align:left;cursor:pointer;padding:10px 12px;border-radius:8px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb';
  const _RS_BTN_GREY = 'cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid #4b5563;background:#374151;color:#e5e7eb';
  const _RS_BTN_GREEN = 'cursor:pointer;padding:6px 14px;border-radius:6px;border:1px solid #065f46;background:#047857;color:#ecfdf5';
  const _RS_INPUT = 'width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;color:#e5e7eb';

  // Already associated? Opened-from-task (pendingTaskLink) or any existing task_rooms link.
  function roomAlreadyLinked() {
    if (pendingTaskLink) return true;
    if (_pendingProjectRoom && _pendingProjectRoom.draftRoomId === String(currentRoomId || '')) return true;   // [PROJECTS_V2]
    if (_projRoomName()) return true;   // [PROJECTS_V2] a project room is linked to its project
    try { return _rtLinkedTasks().length > 0; } catch (e) { return false; }
  }
  // >>> RS_CREATE_DEFER_V1 — "Create a new task" without a spinner: send now, create later.
  // Poll until the room id is durable (server-confirmed, non-draft) so the task_rooms link
  // persists across the draft->session promotion; then run cb(rid). Bails if the user has
  // navigated to a different existing room. Fires anyway after ~20s as a last resort.
  function _afterRoomConfirmed(startRid, cb, tries) {
    tries = tries || 0;
    const rid = String(currentRoomId || '');
    if (!startRid.startsWith('draft-') && rid !== startRid) return;   // navigated away
    if ((roomServerConfirmed && rid && !rid.startsWith('draft-')) || tries > 40) { cb(rid); return; }
    setTimeout(function () { _afterRoomConfirmed(startRid, cb, tries + 1); }, 500);
  }
  // Build the roomtask modal straight into the create form, pre-seeded (no task list, no
  // spinner). Reuses _rtCreateView, whose Create & link calls _rtPost + _trApply.
  function openRoomTaskCreate(seed) {
    if (!roomTaskEnabled()) { showToast('Send a message first to link this room', 'info'); return; }
    _rtClose();
    const wrap = document.createElement('div');
    wrap.id = 'roomtask-modal';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px';
    wrap.innerHTML = '<div id="roomtask-panel" style="background:#111827;color:#e5e7eb;border:1px solid #374151;border-radius:12px;max-width:560px;width:100%;max-height:80vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.5);padding:18px"></div>';
    wrap.addEventListener('mousedown', function (e) { if (e.target === wrap) _rtClose(); });
    document.body.appendChild(wrap);
    document.addEventListener('keydown', _rtEsc, true);
    _rtCreateView(seed);
  }
  // Shared: name the room provisionally now, fetch the Haiku title in the background, then
  // open the pre-seeded create form once the room is confirmed. Used by both the normal and
  // conference "Create a new task" choices after the message / conference has been dispatched.
  function _deferredCreateTask(o) {
    const srcText = String((o && o.text) || '');
    const startRid = String((o && o.startRid) || currentRoomId || '');
    try { _rsApplyRoomName(_ttFallback(srcText)); } catch (e) {}   // instant provisional name
    _ttFetch({ text: srcText, roomId: startRid }).then(function (d) {
      const haiku = (d && (d.title || d.fallback)) || (d && d.authFailed ? '' : _ttFallback(srcText));
      const description = (d && d.source) || srcText;
      if (haiku) {
        const now = String(currentRoomId || '');
        if (startRid.startsWith('draft-') || now === startRid) { try { _rsApplyRoomName(haiku); } catch (e) {} }
      }
      _afterRoomConfirmed(startRid, function () {
        if (roomAlreadyLinked()) return;   // user linked via the 🗂 button meanwhile
        openRoomTaskCreate({ title: haiku, originalTitle: srcText, description: description });
      });
    });
  }
  // Normal room: dispatch the held first message now (task-less), then create + link later.
  function _rsCreateDeferred() {
    const snap = _roomStartPending;
    const srcText = (snap && snap.text) ? String(snap.text) : '';
    const startRid = String(currentRoomId || '');
    submitRoomStart('none', null, null);   // sends the message + closes the modal NOW
    _deferredCreateTask({ text: srcText, startRid: startRid });
  }
  // Conference: start the conference now (task-less), then create + link the task later.
  function _confCreateDeferred() {
    const srcText = (pendingConfStart && pendingConfStart.text) ? String(pendingConfStart.text) : '';
    const startRid = String(currentRoomId || '');
    submitConfStart('none', null);   // starts the conference + closes the modal NOW
    _deferredCreateTask({ text: srcText, startRid: startRid });
  }
  // <<< RS_CREATE_DEFER_V1

  // Dispatch a captured normal-room message snapshot exactly once. Mirrors the non-conference
  // path of sendMessage without ever re-reading mutable composer state. Returns the row mid.
  function _sendNormalNow(snap) {
    if (!snap) return null;
    if (ws?.readyState !== WebSocket.OPEN) { showToast('No connection — retry', 'warning'); return null; }
    const text = snap.text, echo = snap.echo, attachments = snap.attachments || [];
    appendMsg('user', echo);
    const _sentRow = storedMsgData.length ? storedMsgData[storedMsgData.length - 1] : null;
    const _rowTs   = (_sentRow && Number.isFinite(_sentRow.ts)) ? _sentRow.ts : Date.now();
    const _rowMid  = (_sentRow && _sentRow.mid) || null;
    clearLastQuestion();
    ws.send(JSON.stringify({ type: 'chat', text, attachments, engineMode: 'global', displayedEngine, roomId: currentRoomId, rowTs: _rowTs, rowMid: _rowMid }));
    setCurrentTask(text.replace(/\s+/g, ' ').trim().slice(0, 140));
    if (text && inputHistory[inputHistory.length - 1] !== text) { inputHistory.push(text); if (inputHistory.length > 50) inputHistory.shift(); }
    historyIdx = -1;
    inputEl.value = ''; userResizedInput = false; autoGrowInput(); clearAttachments();
    return _rowMid;
  }

  // ── Deferred-link error banner with a concrete Retry action (drafts) ─────────
  let _roomLinkErrBanner = null;
  function _hideRoomLinkError() { if (_roomLinkErrBanner) { _roomLinkErrBanner.remove(); _roomLinkErrBanner = null; } }
  function _showRoomLinkError(rec) {
    _hideRoomLinkError();
    const b = document.createElement('div');
    b.className = 'ctx-warning';
    const span = document.createElement('span');
    span.textContent = '🗂 Could not link this room to task-' + (rec.taskId || '') + '. ';
    const retry = document.createElement('button');
    retry.className = 'ctx-btn-dismiss'; retry.textContent = 'Retry'; retry.style.cssText = 'margin-left:6px';
    retry.onclick = function () { retry.disabled = true; applyRoomTaskLink(rec); };
    const x = document.createElement('button');
    x.className = 'ctx-btn-dismiss'; x.textContent = '✕'; x.onclick = _hideRoomLinkError;
    b.appendChild(span); b.appendChild(retry); b.appendChild(x);
    if (messagesEl && messagesEl.parentNode) messagesEl.parentNode.insertBefore(b, messagesEl);
    _roomLinkErrBanner = b;
  }

  // The ONLY writer of a deferred (draft-promoted) task_rooms link. Idempotent server-side
  // (insertOrIgnore on task_id+room_key), so repeated Retry is safe. Clears pendingRoomTaskLink
  // ONLY after _rtPost succeeds; _trApply/chip-refresh are best-effort and never re-link.
  function applyRoomTaskLink(rec) {
    if (!rec || !rec.file || !rec.confirmedRoomId) return;
    if (_applyingRoomLink) return;
    _applyingRoomLink = true;
    _rtPost(rec.file, rec.confirmedRoomId).then(function (ok) {
      if (!ok) throw new Error('link');
      _hideRoomLinkError();
      return _trApply({ taskId: rec.taskId, taskTitle: rec.taskTitle, roomKey: rec.confirmedRoomId, sessionId: rec.confirmedRoomId, existingTask: !!rec.existingTask, parentInherit: !!rec.parentInherit, parentSubtitle: !!rec.parentSubtitle, subtitle: rec.subtitle, prefix: rec.prefix, useOriginal: !!rec.useOriginal /* TASKROOM_PARENT_PREFIX_V2 */ })
        .catch(function () { return false; })
        .then(function () { try { _rtSyncChip(); } catch (e) {} showToast('Room linked to task-' + (rec.taskId || ''), 'success'); });
    }).then(function () {
      if (pendingRoomTaskLink && pendingRoomTaskLink.file === rec.file && pendingRoomTaskLink.confirmedRoomId === rec.confirmedRoomId) pendingRoomTaskLink = null;
    }).catch(function () {
      _showRoomLinkError(rec);   // keep pendingRoomTaskLink for a Retry
    }).then(function () { _applyingRoomLink = false; });
  }

  // ── Modal shell ──────────────────────────────────────────────────────────────
  function _rsPanel() { return document.getElementById('roomstart-task-panel'); }
  function _closeRoomStartUI() {
    _ttInvalidate();
    const m = document.getElementById('roomstart-task-modal'); if (m) m.remove();
    document.removeEventListener('keydown', _rsEsc, true);
  }
  function _rsCancel() { _closeRoomStartUI(); _roomStartGuard = false; _roomStartPending = null; }
  function _rsEsc(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _rsCancel(); } }
  function _rsError(msg) { const p = _rsPanel(); if (!p) return; const e = p.querySelector('#rs-err'); if (e) e.textContent = msg || ''; }
  function openRoomStartTaskModal(payload) {
    _closeRoomStartUI();
    _roomStartPending = { text: payload.text, echo: payload.echo, attachments: (payload.attachments || []) };
    _roomStartGuard = true;
    const wrap = document.createElement('div');
    wrap.id = 'roomstart-task-modal';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px';
    wrap.innerHTML = '<div id="roomstart-task-panel" style="background:#111827;color:#e5e7eb;border:1px solid #374151;border-radius:12px;max-width:560px;width:100%;max-height:80vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.5);padding:18px"></div>';
    wrap.addEventListener('mousedown', function (e) { if (e.target === wrap) _rsCancel(); });
    document.body.appendChild(wrap);
    document.addEventListener('keydown', _rsEsc, true);
    _rsRootView();
  }
  function _rsRootView() {
    const p = _rsPanel(); if (!p) return;
    if (!(_inheritedParentTask && _inheritedParentTask.length)) {   // [ROOM_TASK_INHERIT_V1] new-tab pop-out path: hydrate from the persisted seed
      _inheritedParentTask = _readInheritTaskSeed(currentRoomId);
    }
    var inheritHtml = (_inheritedParentTask || []).map(function (t, i) {   // [ROOM_TASK_INHERIT_V1]
      return '<button id="rs-inherit-' + i + '" style="' + _RS_BTN_ROW + '"></button>';
    }).join('');
    p.innerHTML =
      '<div style="font-size:15px;font-weight:600;margin-bottom:4px">🗂 Associate this room with a task?</div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:14px">Choose an option to continue. Your message is sent after your choice.</div>' +
      '<div style="display:flex;flex-direction:column;gap:8px">' +
      inheritHtml +
      '<button id="rs-find" style="' + _RS_BTN_ROW + '">🔍 Find an existing task</button>' +
      '<button id="rs-new" style="' + _RS_BTN_ROW + '">➕ Create a new task</button>' +
      '<button id="rs-none" style="' + _RS_BTN_ROW + '">— Continue without a task</button>' +
      '</div>' +
      '<div style="margin-top:14px;text-align:right"><button id="rs-cancel" style="' + _RS_BTN_GREY + '">Cancel</button></div>' +
      '<div id="rs-err" style="color:#fca5a5;font-size:12px;margin-top:8px"></div>';
    (_inheritedParentTask || []).forEach(function (t, i) {   // [ROOM_TASK_INHERIT_V1] TASKROOM_PARENT_PREFIX_V2: one button -> generate -> naming step
      var b = p.querySelector('#rs-inherit-' + i);
      if (!b) return;
      b.textContent = '↳ Continue with parent\'s task';
      b.onclick = function () { _rsInheritGenerate(t); };   // TASKROOM_PARENT_PREFIX_V2 restored
    });
    p.querySelector('#rs-find').onclick = _rsFindView;
    p.querySelector('#rs-new').onclick = _rsCreateDeferred;   // [RS_CREATE_DEFER_V1]
    p.querySelector('#rs-none').onclick = _rsNoneStart;   // [RS_NONE_TITLE_PARALLEL_V1]
    p.querySelector('#rs-cancel').onclick = _rsCancel;
  }
  function _rsFindView() {
    const p = _rsPanel(); if (!p) return;
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="rs-back" style="' + _RS_BTN_GREY + '">←</button><div style="font-size:15px;font-weight:600">Find a task</div></div>' +
      '<input id="rs-search" placeholder="Filter by title or number…" style="' + _RS_INPUT + ';margin-bottom:10px">' +
      '<div id="rs-list" style="max-height:46vh;overflow:auto;display:flex;flex-direction:column;gap:4px">Loading…</div>';
    p.querySelector('#rs-back').onclick = _rsRootView;
    const searchEl = p.querySelector('#rs-search');
    let all = [];
    const draw = function () {
      const listEl = p.querySelector('#rs-list'); if (!listEl) return;
      const q = (searchEl.value || '').toLowerCase().trim();
      const rows = all.filter(function (t) { return !q || (taskLabel(t).toLowerCase().indexOf(q) >= 0 || String(t.id || '').indexOf(q) >= 0); });
      if (!rows.length) { listEl.innerHTML = '<div style="opacity:.6;padding:8px">No matches.</div>'; return; }
      listEl.innerHTML = '';
      rows.slice(0, 200).forEach(function (t) {
        const row = document.createElement('button');
        row.style.cssText = 'text-align:left;cursor:pointer;padding:8px 10px;border-radius:8px;border:1px solid #374151;background:#1f2937;color:#e5e7eb';
        row.textContent = 'task-' + (t.id || '?') + ' · ' + (taskLabel(t) || '(untitled)');
        row.onclick = function () { submitRoomStart('linked', String(t.file || ''), { taskId: String(t.id || ''), taskTitle: String(t.title || ''), existingTask: true }); };
        listEl.appendChild(row);
      });
    };
    searchEl.oninput = draw;
    fetch(API_BASE + '/tasks', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) {
        all = (d && Array.isArray(d.tasks)) ? d.tasks.filter(function (t) { return t && t.status !== 'done'; }) : [];
        all.sort(function (a, b) {
          const na = parseInt(String((a && a.id) || ''), 10), nb = parseInt(String((b && b.id) || ''), 10);
          if (isNaN(na) && isNaN(nb)) return 0; if (isNaN(na)) return 1; if (isNaN(nb)) return -1; return nb - na;
        });
        draw(); setTimeout(function () { try { searchEl.focus(); } catch (e) {} }, 0);
      })
      .catch(function () { const listEl = p.querySelector('#rs-list'); if (listEl) { listEl.innerHTML = '<div style="opacity:.85;padding:8px">Could not load the list. <button id="rs-retry" style="' + _RS_BTN_GREY + ';margin-left:6px">Retry</button></div>'; const rb = listEl.querySelector('#rs-retry'); if (rb) rb.onclick = _rsFindView; } });
  }
  function _rsCreateGeneratingView() {
    _ttInvalidate();
    const myGen = _ttGen;
    const p = _rsPanel(); if (!p) return;
    const srcText = (_roomStartPending && _roomStartPending.text) ? String(_roomStartPending.text) : '';
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="rs-g-back" style="' + _RS_BTN_GREY + '">←</button><div style="font-size:15px;font-weight:600">Create a new task</div></div>' +
      _ttGenBody('Summarising your objective in a few words.') +
      '<div style="text-align:right"><button id="rs-g-cancel" style="' + _RS_BTN_GREY + '">Cancel</button></div>';
    p.querySelector('#rs-g-back').onclick = function () { _ttInvalidate(); _rsRootView(); };
    p.querySelector('#rs-g-cancel').onclick = _rsCancel;
    _startClassify({ text: srcText, roomId: String(currentRoomId || '') });   // [TASK_CLASSIFY_OPUS_V1] parallel Opus Area/Project
    _ttFetch({ text: srcText, roomId: String(currentRoomId || '') }).then(function (d) {
      if (myGen !== _ttGen) return;
      if (!_rsPanel()) return;
      _rsCreateView({ title: (d.title || d.fallback || (d && d.authFailed ? '' : _ttFallback(srcText))), description: (d.source || srcText) });
    });
  }
  // >>> RS_NONE_TITLE_V1 — offer a Haiku room title on the "Continue without a task" path.
  // In-modal step: generate a title, then let the user accept or skip before the message sends.
  function _rsApplyRoomName(name) {
    name = String(name == null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) return;
    const rid = String(currentRoomId || '');
    const confirmedNow = !!(roomServerConfirmed && rid && !rid.startsWith('draft-'));
    if (confirmedNow) {
      sessionNameById[rid] = name;
      try { _trExpectName(rid, name); } catch (e) {}
      fetch(API_BASE + '/sessions/' + encodeURIComponent(rid) + '/name', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name })
      }).then(function () { if (typeof loadSessions === 'function') loadSessions(); }).catch(function () {});
      if (currentSessionId === rid) updateTitlebar();
    } else {
      try { localStorage.setItem('bridge_pending_name::' + rid, name); } catch (e) {}
      pendingRoomName = name; updateTitlebar();
    }
  }
  // <<< RS_NONE_TITLE_V1
  // >>> RS_NONE_TITLE_PARALLEL_V1 — non-blocking title generation.
  // The old *GeneratingView/*NameView steps blocked the first message on a Haiku
  // round-trip (up to 25s). These starters dispatch the message immediately and name
  // the room in the background when Haiku returns — the name is cosmetic and never
  // gates turn processing. The old blocking *GeneratingView/*NameView functions were removed.
  function _rsNoneStart() {
    const srcText = (_roomStartPending && _roomStartPending.text) ? String(_roomStartPending.text) : '';
    const startRid = String(currentRoomId || '');
    submitRoomStart('none', null, null);   // sends the message + closes the modal NOW
    _ttFetch({ text: srcText, roomId: startRid }).then(function (d) {
      const nm = (d && (d.title || d.fallback)) || _ttFallback(srcText);
      if (!nm) return;
      // A fresh draft promotes in place (draft id -> session id), so an exact-match
      // check would miss the promoted room; allow that, but bail if the user has
      // navigated to a DIFFERENT existing session meanwhile.
      const now = String(currentRoomId || '');
      if (!startRid.startsWith('draft-') && now !== startRid) return;
      _rsApplyRoomName(nm);
    });
  }
  function _rsInheritStart(t) {
    const srcText = (_roomStartPending && _roomStartPending.text) ? String(_roomStartPending.text) : '';
    const startRid = String(currentRoomId || '');
    // Link + dispatch immediately using the parent's own title (no Haiku wait)...
    submitRoomStart('linked', String(t.file || ''), { taskId: String(t.id || ''), taskTitle: String(t.title || ''), existingTask: true, parentInherit: true, parentSubtitle: true, subtitle: String(t.title || ''), prefix: '', useOriginal: true });
    // ...then refine the room name to a short Haiku subtitle in the background so
    // sibling rooms off the same parent task stay distinguishable.
    _ttFetch({ text: srcText, roomId: startRid }).then(function (d) {
      const sub = (d && (d.title || d.fallback)) || _ttFallback(srcText);
      if (!sub) return;
      _rsRefineInheritName(startRid, t, sub);
    });
  }
  function _rsRefineInheritName(startRid, t, sub) {
    // Mirror the name _trApply(parentInherit) builds, minus the prefix: '<id> - <sub>'
    // behind the parent-subtitle indent marker. Applied directly (no confirm dialog).
    const _psfx = '\u2800\u2800\u2800- ';
    const _id = String((t && t.id) == null ? '' : t.id).trim();
    let combo = _id + ' - ' + String(sub || '').trim();
    if (combo.length > 60) combo = combo.slice(0, 59) + '\u2026';   // TR_MAX = 60
    const name = _psfx + combo;
    const rid = String(currentRoomId || '');
    if (!startRid.startsWith('draft-') && rid !== startRid) return;   // navigated away
    if (rid && !rid.startsWith('draft-')) {
      sessionNameById[rid] = name;
      try { _trExpectName(rid, name); } catch (e) {}
      fetch(API_BASE + '/sessions/' + encodeURIComponent(rid) + '/name', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name }) })
        .then(function () { if (typeof loadSessions === 'function') loadSessions(); }).catch(function () {});
      if (currentSessionId === rid || currentRoomId === rid) updateTitlebar();
    } else {
      try { localStorage.setItem('bridge_pending_name::' + rid, name); } catch (e) {}
      pendingRoomName = name; updateTitlebar();
    }
  }
  // <<< RS_NONE_TITLE_PARALLEL_V1

  function _rsInheritGenerate(t) {   // TASKROOM_PARENT_PREFIX_V2: generate subtitle, then show the naming step
    var openingText = (_roomStartPending && _roomStartPending.text) ? String(_roomStartPending.text) : '';
    // [ROOMSTART_BG_SUBTITLE_V1] no "Generating subtitle…" interstitial — hide the modal and
    // generate the Haiku subtitle silently in the background, then pop the naming step back up.
    var _m = document.getElementById('roomstart-task-modal');
    if (_m) _m.style.display = 'none';
    _ttFetch({ text: openingText }).then(function (d) {
      if (!_roomStartPending) return;   // cancelled meanwhile
      var sub = (d && (d.title || d.fallback)) || _ttFallback(openingText) || String(t.title || '');
      var _m2 = document.getElementById('roomstart-task-modal');
      if (_m2) _m2.style.display = 'flex';
      _rsInheritNameView(t, sub);
    });
  }
  function _rsInheritNameView(t, sub) {   // TASKROOM_PARENT_PREFIX_V2: prefix picker + body choice, modelled on _rsNoneNameView
    var p = _rsPanel(); if (!p) return;
    var prefix = '';   // '' | 'Build' | 'Res'
    var CHIP_ON = 'cursor:pointer;padding:6px 12px;border-radius:999px;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:600';
    var CHIP_OFF = 'cursor:pointer;padding:6px 12px;border-radius:999px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb';
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="rs-i-back" style="' + _RS_BTN_GREY + '">←</button><div style="font-size:15px;font-weight:600">Name this room?</div></div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:8px">A subtitle was generated for this room. Pick a prefix, then choose the title body. Your message sends either way.</div>' +
      '<div id="rs-i-sub" style="font-size:15px;font-weight:600;padding:10px 12px;border-radius:8px;border:1px solid #4b5563;background:#0b1220;margin-bottom:12px;word-break:break-word"></div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:6px">Prefix</div>' +
      '<div style="display:flex;gap:8px;margin-bottom:14px">' +
        '<button id="rs-i-pfx-none"></button><button id="rs-i-pfx-build"></button><button id="rs-i-pfx-res"></button>' +
      '</div>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end">' +
        '<button id="rs-i-haiku" style="cursor:pointer;padding:6px 14px;border-radius:6px;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:600">Use Haiku title</button>' +
        '<button id="rs-i-orig" style="' + _RS_BTN_GREY + '">Use original title</button>' +
      '</div>';
    p.querySelector('#rs-i-sub').textContent = sub;   // subtitle as TEXT, never HTML
    var chips = { '': p.querySelector('#rs-i-pfx-none'), 'Build': p.querySelector('#rs-i-pfx-build'), 'Res': p.querySelector('#rs-i-pfx-res') };
    chips[''].textContent = 'None'; chips['Build'].textContent = 'Build'; chips['Res'].textContent = 'Res';
    function paintChips() { Object.keys(chips).forEach(function (k) { chips[k].style.cssText = (k === prefix) ? CHIP_ON : CHIP_OFF; }); }
    chips[''].onclick = function () { prefix = ''; paintChips(); };
    chips['Build'].onclick = function () { prefix = 'Build'; paintChips(); };
    chips['Res'].onclick = function () { prefix = 'Res'; paintChips(); };
    paintChips();
    function commit(useOriginal) {
      submitRoomStart('linked', String(t.file || ''), { taskId: String(t.id || ''), taskTitle: String(t.title || ''), existingTask: true, parentInherit: true, parentSubtitle: true, subtitle: sub, prefix: prefix, useOriginal: useOriginal });
    }
    p.querySelector('#rs-i-back').onclick = function () { _rsRootView(); };
    p.querySelector('#rs-i-haiku').onclick = function () { commit(false); };
    p.querySelector('#rs-i-orig').onclick = function () { commit(true); };
  }
  function _rsCreateView(seed) {
    const p = _rsPanel(); if (!p) return;
    seed = _ttSeed(seed);
    const prefill = String((seed && seed.title) || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const prefillDesc = String((seed && seed.description) || '');
    p.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><button id="rs-c-back" style="' + _RS_BTN_GREY + '">←</button><div style="font-size:15px;font-weight:600">Create a new task</div></div>' +
      '<label style="font-size:12px;opacity:.7">Title</label>' +
      '<input id="rs-c-title" style="' + _RS_INPUT + ';margin:4px 0 10px">' +
      '<label style="font-size:12px;opacity:.7">Description (optional)</label>' +
      '<textarea id="rs-c-desc" rows="4" style="' + _RS_INPUT + ';margin:4px 0 10px;resize:vertical"></textarea>' +
      '<div id="rs-c-fields" style="display:flex;flex-wrap:wrap;gap:10px;margin:0 0 12px"></div>' +
      '<div style="text-align:right;display:flex;gap:8px;justify-content:flex-end"><button id="rs-c-cancel" style="' + _RS_BTN_GREY + '">Cancel</button><button id="rs-c-create" style="' + _RS_BTN_GREEN + '">Create &amp; send</button></div>' +
      '<div id="rs-err" style="color:#fca5a5;font-size:12px;margin-top:8px"></div>';
    const titleEl = p.querySelector('#rs-c-title'); titleEl.value = prefill;
    const descEl = p.querySelector('#rs-c-desc'); descEl.value = prefillDesc;
    const areaField = _confPickerField('Area', 'rs-c-area', '— No area —');
    const projField = _confPickerField('Project', 'rs-c-project', '— No project —');
    const fieldsEl = p.querySelector('#rs-c-fields');
    if (fieldsEl) { fieldsEl.appendChild(areaField.el); fieldsEl.appendChild(projField.el); }
    let _seed = []; try { _seed = lastTasks || []; } catch (e) { _seed = []; }
    areaField.populate(_confDistinctValues(_seed, 'area'));
    projField.populate(_confDistinctValues(_seed, 'project'));
    try { _applyCachedTaskDefaults(areaField, projField); } catch (e) {}
    _applyTaskDefaults(areaField, projField, fieldsEl);
    _applyClassify(areaField, projField, fieldsEl);   // [TASK_CLASSIFY_OPUS_V1] auto-select when Opus returns
    fetch(API_BASE + '/tasks', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) {
        if (!fieldsEl || !fieldsEl.isConnected) return;
        const allT = (d && Array.isArray(d.tasks)) ? d.tasks : [];
        areaField.populate(_confDistinctValues(allT, 'area'));
        projField.populate(_confDistinctValues(allT, 'project'));
        _applyTaskDefaults(areaField, projField, fieldsEl);
      })
      .catch(function () {});
    p.querySelector('#rs-c-back').onclick = _rsRootView;
    p.querySelector('#rs-c-cancel').onclick = _rsCancel;
    const createBtn = p.querySelector('#rs-c-create');
    createBtn.onclick = function () {
      const title = (titleEl.value || '').replace(/\s+/g, ' ').trim();
      const errEl = p.querySelector('#rs-err');
      if (title.length < 3) { if (errEl) errEl.textContent = 'The title must be at least 3 characters.'; return; }
      createBtn.disabled = true; createBtn.textContent = 'Creating…';
      const _area = areaField.getValue(), _project = projField.getValue();
      ccbCreateTaskChecked({ title: title, description: (descEl.value || '').trim(), area: _area, project: _project, rememberDefaults: true })   // [TASK_DUPCHECK_V1]
        .then(function (res) {
          if (res.cancelled) { createBtn.disabled = false; createBtn.textContent = 'Create & send'; return; }
          if (!res.ok || !res.j || !res.j.file) throw new Error((res.j && res.j.error) || 'error');
          if (!res.existing) _noteTaskDefaults(_area, _project);
          // Task created; the association + send is a SEPARATE step that never re-creates.
          submitRoomStart('created', String(res.j.file || ''), { taskId: String(res.j.id || ''), taskTitle: String(res.j.title || title), existingTask: !!res.existing });
        })
        .catch(function () { createBtn.disabled = false; createBtn.textContent = 'Create & send'; if (errEl) errEl.textContent = 'Could not create the task. Try again.'; });
    };
    setTimeout(function () { try { titleEl.focus(); titleEl.setSelectionRange(titleEl.value.length, titleEl.value.length); } catch (e) {} }, 0);
  }
  // Confirmed-room link step (before dispatch) with an in-panel Retry that never re-creates.
  function _rsFinalizeView(decision, file, meta) {
    const p = _rsPanel(); if (!p) return;
    p.innerHTML =
      '<div style="font-size:15px;font-weight:600;margin-bottom:10px">🗂 Linking room to task-' + (meta.taskId || '') + '…</div>' +
      '<div id="rs-fin-msg" style="font-size:13px;opacity:.85">Working…</div>' +
      '<div id="rs-fin-act" style="margin-top:14px;display:none;gap:8px;justify-content:flex-end">' +
        '<button id="rs-fin-cancel" style="' + _RS_BTN_GREY + '">Cancel</button>' +
        '<button id="rs-fin-retry" style="' + _RS_BTN_GREEN + '">Retry</button>' +
      '</div>';
  }
  function _rsFinalizeError(decision, file, meta, msg) {
    const p = _rsPanel(); if (!p) return;
    const m = p.querySelector('#rs-fin-msg'); if (m) { m.textContent = msg; m.style.color = '#fca5a5'; }
    const act = p.querySelector('#rs-fin-act'); if (act) act.style.display = 'flex';
    const c = p.querySelector('#rs-fin-cancel'); if (c) c.onclick = _rsCancel;
    const r = p.querySelector('#rs-fin-retry'); if (r) r.onclick = function () { r.disabled = true; submitRoomStart(decision, file, meta); };
  }
  // Single dispatch/association authority for a chosen outcome. Dispatches the snapshot once.
  function submitRoomStart(decision, file, meta) {
    meta = meta || {};
    try { _consumeInheritTaskSeed(String(currentRoomId || '')); } catch (e) {}   // [ROOM_TASK_INHERIT_V1] spend the seed once a start decision is made
    const snap = _roomStartPending;
    if (!snap) { _rsCancel(); return; }
    if (ws?.readyState !== WebSocket.OPEN) { _rsError('No connection — retry'); return; }
    if (decision === 'none' || !file) {
      _roomStartPending = null; _closeRoomStartUI(); _roomStartGuard = false;
      _sendNormalNow(snap);
      return;
    }
    const rid = String(currentRoomId || '');
    const confirmedNow = !!(roomServerConfirmed && rid && !rid.startsWith('draft-'));
    if (!confirmedNow) {
      // Draft room: bind identity BEFORE dispatch, defer the link to promotion, then send.
      _roomStartPending = null; _closeRoomStartUI(); _roomStartGuard = false;
      pendingRoomTaskLink = { draftRoomId: rid, rowMid: null, file: file, taskId: meta.taskId, taskTitle: meta.taskTitle, existingTask: !!meta.existingTask, parentInherit: !!meta.parentInherit, parentSubtitle: !!meta.parentSubtitle, subtitle: meta.subtitle, prefix: meta.prefix, useOriginal: !!meta.useOriginal /* TASKROOM_PARENT_PREFIX_V2 */ };
      const mid = _sendNormalNow(snap);
      if (pendingRoomTaskLink && pendingRoomTaskLink.draftRoomId === rid) pendingRoomTaskLink.rowMid = mid || null;
      return;
    }
    // Confirmed (reopened-empty) room: link BEFORE dispatch. On failure keep the modal +
    // snapshot and offer Retry (idempotent) — never send under a false linked outcome.
    _rsFinalizeView(decision, file, meta);
    _rtPost(file, rid).then(function (ok) {
      if (!ok) throw new Error('link');
      return _trApply({ taskId: meta.taskId, taskTitle: meta.taskTitle, roomKey: rid, sessionId: rid, existingTask: !!meta.existingTask, parentInherit: !!meta.parentInherit, parentSubtitle: !!meta.parentSubtitle, subtitle: meta.subtitle, prefix: meta.prefix, useOriginal: !!meta.useOriginal /* TASKROOM_PARENT_PREFIX_V2 */ }).catch(function () { return false; });
    }).then(function () {
      try { _rtSyncChip(); } catch (e) {}
      showToast('Room linked to task-' + (meta.taskId || ''), 'success');
      _roomStartPending = null; _closeRoomStartUI(); _roomStartGuard = false;
      _sendNormalNow(snap);
    }).catch(function () {
      _rsFinalizeError(decision, file, meta, 'Could not link the room to task-' + (meta.taskId || '') + '.');
    });
  }

  function hideRoomUnresolved() { if (_roomUnresolvedBanner) { _roomUnresolvedBanner.remove(); _roomUnresolvedBanner = null; } }
  function showRoomUnresolved(roomId, kind) {
    hideRoomUnresolved();
    const b = document.createElement('div');
    b.className = 'ctx-warning';
    const span = document.createElement('span');
    const code = document.createElement('code');
    code.textContent = roomId || '';   // id rendered as TEXT, never HTML
    if (kind === 'draft') {
      span.appendChild(document.createTextNode('🔗 This link points to a room that was never started ('));
      span.appendChild(code);
      span.appendChild(document.createTextNode('). Showing an empty room.'));
    } else {
      span.appendChild(document.createTextNode('🔗 This link’s room ('));
      span.appendChild(code);
      span.appendChild(document.createTextNode(') isn’t available here — it may have expired or been created on another account. Showing an empty room.'));
    }
    const x = document.createElement('button');
    x.className = 'ctx-btn-dismiss';
    x.textContent = '✕';
    x.onclick = hideRoomUnresolved;
    b.appendChild(span);
    b.appendChild(x);
    if (messagesEl && messagesEl.parentNode) messagesEl.parentNode.insertBefore(b, messagesEl);
    _roomUnresolvedBanner = b;
  }

  let _sessRows = [];
  let _taskRoomsData = [];
  let _archivedRoomsData = [];
  let _makeRow = null;
  // Filter both the rooms list and the task-rooms list by their title text.
  function applySessionFilter(q) {
    q = (q || '').trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];   // [ROOMSEARCH_CONTENT_V1] tokenised AND
    const box = document.getElementById('task-rooms-box');
    if (q && box && !box.childElementCount && _makeRow) {
      for (const s of _taskRoomsData) box.appendChild(_makeRow(s));   // render collapsed task rooms so they're searchable
    }
    const abox = document.getElementById('archived-rooms-box');
    if (q && abox && !abox.childElementCount && _makeRow) {
      for (const s of _archivedRoomsData) abox.appendChild(_makeRow(s));
    }
    let taskHits = 0, archHits = 0, normalHits = 0;
    for (const r of _sessRows) {
      if (!r || !r.dataset) continue;
      const label = r.dataset.label || '';
      const localHit  = !q || terms.every(t => label.includes(t));       // partial/reordered recall
      const remoteHit = !!q && _remoteHitIds.has(r.dataset.id);          // /search body/brief match reveals this listed row
      const hit = localHit || remoteHit;
      const titleHit = !!q && terms.every(t => (r.dataset.title || '').includes(t));   // [ROOMSEARCH_TITLEFIRST_V1] pure title match
      r.dataset.titleHit = (hit && titleHit) ? '1' : '';
      r.style.display = hit ? '' : 'none';
      if (hit && r.dataset.task === '1') taskHits++;
      if (hit && r.dataset.archived === '1') archHits++;
      if (hit && r.dataset.task !== '1' && r.dataset.archived !== '1') normalHits++;   // [ROOMSEARCH_MAINFLOOR_V1] primary/open matches
    }
    if (box) box.style.display = q ? (taskHits ? 'block' : 'none') : (taskRoomsExpanded ? 'block' : 'none');
    if (abox) abox.style.display = q ? (archHits ? 'block' : 'none') : (archivedRoomsExpanded ? 'block' : 'none');
    // [ROOMSEARCH_MAINFLOOR_V1] Reserve a min-height for #session-list ONLY while a search has
    // >=1 primary/open match, so the non-shrinking Task/Archived footer can't squeeze the active
    // rooms out of view. Gated on a real match so compact and Task/Archived-only layouts are
    // untouched; cleared automatically when q is empty or no primary rows match.
    sessionDropdown.classList.toggle('dd-has-main-results', !!q && normalHits > 0);
    _reorderRoomSections(!!q);   // [ROOMSEARCH_TITLEFIRST_V1] title-first within each section
  }
  // [ROOMSEARCH_TITLEFIRST_V1] Float title-matched rows above conversation-only matches
  // within each room section (Main / Task / Archived), preserving recency order within
  // each group and all non-room siblings (e.g. "+ New room"). Empty query restores
  // canonical recency order. Sections reorder independently — rows never cross sections.
  function _reorderRoomSections(active) {   // [ROOMSEARCH_TITLEFIRST_V2]
    const byParent = new Map();
    for (const r of _sessRows) {
      if (!r || !r.parentNode) continue;
      let g = byParent.get(r.parentNode);
      if (!g) { g = []; byParent.set(r.parentNode, g); }
      g.push(r);   // canonical recency order (source order only)
    }
    for (const [parent, rows] of byParent) {
      const set = new Set(rows);
      // CURRENT DOM order of this group's rows (diverges from canonical after a reorder).
      const domRows = Array.from(parent.children).filter(el => set.has(el));
      if (domRows.length !== rows.length) continue;   // some rows moved/detached — skip
      // Contiguity guard evaluated against CURRENT DOM order.
      let contiguous = true;
      for (let i = 1; i < domRows.length; i++) {
        if (domRows[i - 1].nextElementSibling !== domRows[i]) { contiguous = false; break; }
      }
      if (!contiguous) continue;
      // Desired order from canonical recency: title-first when searching, else recency.
      const ordered = active
        ? rows.filter(r => r.dataset.titleHit === '1').concat(rows.filter(r => r.dataset.titleHit !== '1'))
        : rows.slice();
      // Skip only if CURRENT DOM already matches the desired order.
      let same = true;
      for (let i = 0; i < ordered.length; i++) { if (domRows[i] !== ordered[i]) { same = false; break; } }
      if (same) continue;
      const beforeNode = domRows[domRows.length - 1].nextSibling;   // trailing anchor from CURRENT DOM
      const frag = document.createDocumentFragment();
      for (const r of ordered) frag.appendChild(r);                 // detaches from parent
      parent.insertBefore(frag, beforeNode);
    }
  }
  // [ROOMSEARCH_CONTENT_V1] The filter above only sees sparse row metadata for the
  // recency-capped rooms in the /sessions payload. To make a room findable by anything
  // in its conversation (incl. a conference brief embedded in the transcript) and
  // beyond the 150-room cap, run the existing server full-text /search for every settled
  // query: reveal already-listed rows via _remoteHitIds (the loop above) and synthesize
  // rows for matches NOT in the payload under a "Found in conversations" group.
  // Correctness never depends on local hit count; performance = debounce + abort.
  let _remoteHitIds = new Set();
  let _remoteGen = 0;
  let _remoteAbort = null;
  let _remoteTimer = null;
  function _clearRemoteSearch() {
    _remoteHitIds = new Set();
    const head = document.getElementById('found-convos-head');
    const fbox = document.getElementById('found-convos-box');
    if (head) head.style.display = 'none';
    if (fbox) { fbox.innerHTML = ''; fbox.style.display = 'none'; }
  }
  function _teardownRemoteSearch() {   // [ROOMSEARCH_CONTENT_V1] selector close: abort in-flight + clear
    if (_remoteTimer) { clearTimeout(_remoteTimer); _remoteTimer = null; }
    if (_remoteAbort) { try { _remoteAbort.abort(); } catch (_) {} _remoteAbort = null; }
    _remoteGen++;   // invalidate any in-flight response so a late resolve is dropped
    _clearRemoteSearch();
  }
  function _ensureFoundEls() {
    const foot = document.getElementById('session-footer');
    if (!foot) return null;
    let head = document.getElementById('found-convos-head');
    if (!head) {
      head = document.createElement('div');
      head.id = 'found-convos-head';
      head.className = 'sess-new';
      head.style.opacity = '0.85';
      head.style.pointerEvents = 'none';
      foot.appendChild(head);
    }
    let fbox = document.getElementById('found-convos-box');
    if (!fbox) { fbox = document.createElement('div'); fbox.id = 'found-convos-box'; foot.appendChild(fbox); }
    return { head, fbox };
  }
  function renderFoundConvos(results, gen) {
    if (gen !== _remoteGen) return;   // stale
    const els = _ensureFoundEls();
    if (!els) return;
    const { head, fbox } = els;
    fbox.innerHTML = '';
    const present = new Set(_sessRows.map(r => (r.dataset && r.dataset.id) || '').filter(Boolean));
    const extra = (results || []).filter(s => s && s.id && !present.has(s.id) && s.id !== currentSessionId);
    if (!extra.length) { head.style.display = 'none'; fbox.style.display = 'none'; return; }
    head.textContent = 'Found in conversations (' + extra.length + ')';
    head.style.display = '';
    fbox.style.display = 'block';
    for (const s of extra) {
      const row = document.createElement('div');
      row.className = 'sess-row';
      const btn = document.createElement('button');
      btn.className = 'sess-item';
      const title = document.createElement('span');
      title.className = 'sess-preview';
      title.textContent = s.name || s.preview || '(conversation)';   // text-only, never HTML
      btn.appendChild(title);
      if (s.snippet) {
        const sub = document.createElement('span');
        sub.className = 'sess-sub';
        sub.textContent = s.snippet;
        btn.appendChild(sub);
      }
      btn.onclick = () => { sessionDropdown.classList.add('hidden'); collapseAllTasks(); enterRoom(s.id, s.id); };
      row.appendChild(btn);
      fbox.appendChild(row);
    }
  }
  function scheduleRemoteSearch(rawQ) {
    const q = (rawQ || '').trim();
    if (_remoteTimer) { clearTimeout(_remoteTimer); _remoteTimer = null; }
    if (_remoteAbort) { try { _remoteAbort.abort(); } catch (_) {} _remoteAbort = null; }
    const gen = ++_remoteGen;
    if (q.length < 2) { _clearRemoteSearch(); applySessionFilter(rawQ); return; }   // too short: local only
    _remoteTimer = setTimeout(async () => {
      _remoteAbort = new AbortController();
      const _sig = _remoteAbort.signal;
      let data;
      try {
        const r = await fetch(API_BASE + '/search?q=' + encodeURIComponent(q), { cache: 'no-store', signal: _sig });
        data = await r.json();
      } catch (e) {
        if (e && e.name === 'AbortError') return;   // superseded query; local results intact
        if (gen === _remoteGen) { const els = _ensureFoundEls(); if (els) { els.head.textContent = 'Conversation search unavailable'; els.head.style.display = ''; els.fbox.innerHTML = ''; els.fbox.style.display = 'none'; } }
        return;
      }
      if (_sig.aborted || gen !== _remoteGen) return;   // stale response — ignore
      const results = data && Array.isArray(data.results) ? data.results : [];
      _remoteHitIds = new Set(results.map(s => s && s.id).filter(Boolean));
      renderFoundConvos(results, gen);
      const cur = document.getElementById('session-search');
      applySessionFilter(cur ? cur.value : q);   // re-run so listed rows matched only remotely are revealed
    }, 300);
  }
  let taskRoomsExpanded = false;
  let archivedRoomsExpanded = false;
  async function loadSessions() {
    sessionList.innerHTML = '';
    _sessRows = [];
    if (_remoteTimer) { clearTimeout(_remoteTimer); _remoteTimer = null; }   // [ROOMSEARCH_CONTENT_V1]
    if (_remoteAbort) { try { _remoteAbort.abort(); } catch (_) {} _remoteAbort = null; }
    _remoteHitIds = new Set();
    let _search = document.getElementById('session-search');
    if (!_search) {
      _search = document.createElement('input');
      _search.id = 'session-search';
      _search.type = 'search';
      _search.placeholder = 'Search rooms\u2026';
      _search.autocomplete = 'off';
      _search.addEventListener('click', e => e.stopPropagation());
      _search.addEventListener('input', () => { applySessionFilter(_search.value); scheduleRemoteSearch(_search.value); });
      sessionDropdown.insertBefore(_search, sessionList);
    }
    const sessionFooter = document.getElementById('session-footer');
    if (sessionFooter) sessionFooter.innerHTML = '';
    const newBtn = document.createElement('button');
    newBtn.className = 'sess-new';
    newBtn.textContent = '+ New room';
    newBtn.onclick = () => { sessionDropdown.classList.add('hidden'); newRoom(); };
    // NEWWIN_ROOM_V1 — start a fresh room in a new browser WINDOW (not a tab).
    const newWinBtn = document.createElement('a');
    newWinBtn.className = 'sess-new sess-new-win';
    newWinBtn.setAttribute('role', 'button');
    newWinBtn.target = '_blank';
    newWinBtn.rel = 'noopener';
    newWinBtn.href = '#';
    newWinBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg>';
    newWinBtn.style.flex = '0 0 auto';
    newWinBtn.style.width = 'auto';   /* NEWROOM_SPACE_V1: don't inherit .sess-new width:100% */
    newWinBtn.style.display = 'inline-flex';
    newWinBtn.style.alignItems = 'center';
    newWinBtn.style.justifyContent = 'center';
    newWinBtn.style.padding = '0 10px';
    // Normal target=_blank link: a plain click opens a standard new tab.
    newWinBtn.title = 'New room in a new tab';
    newWinBtn.setAttribute('aria-label', 'New room in a new tab');
    newWinBtn.style.textDecoration = 'none';
    newWinBtn.style.cursor = 'pointer';
    const freshNewTabHref = () => {
      const rid = (typeof newDraftRoomId === 'function') ? newDraftRoomId() : ('draft-' + Math.random().toString(36).slice(2, 10));
      try { seedAppearanceFrom(currentRoomId, rid); } catch (e) {}   // [ROOM_LAYOUT_INHERIT_V1] new tab inherits this room's look
      try { _seedInheritTaskFrom(currentRoomId, rid); } catch (e) {}   // [ROOM_TASK_INHERIT_V1] new tab inherits this room task
      const u = new URL(location.href); u.searchParams.set('room', rid);
      newWinBtn.href = u.href;
    };
    newWinBtn.addEventListener('pointerdown', freshNewTabHref);
    newWinBtn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') freshNewTabHref(); });
    newWinBtn.addEventListener('click', () => { sessionDropdown.classList.add('hidden'); });
    // Put the two buttons on one row so the icon sits just after "+ New room".
    const newRow = document.createElement('div');
    newRow.className = 'sess-new-row';
    newRow.style.display = 'flex';
    newRow.style.gap = '4px';
    newBtn.style.flex = '0 0 auto';   /* NEWROOM_ICON_ADJACENT_V1: shrink to text so icon sits right after */
    newBtn.style.width = 'auto';
    newBtn.style.whiteSpace = 'nowrap';   /* NEWROOM_SPACE_V1: keep + New room on one line */
    newRow.appendChild(newBtn);
    newRow.appendChild(newWinBtn);
    sessionList.appendChild(newRow);
    try {
      const res = await fetch(API_BASE + '/sessions', { cache: 'no-store' });
      const data = await res.json();
      if (!data.sessions || data.sessions.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'sess-empty';
        empty.textContent = 'No rooms yet';
        sessionList.appendChild(empty);
        return;
      }
      // Build one session row element (identical for normal + autonomy task rooms).
      const makeRow = (s) => {
        let _taskLabel = '';
        if (s.taskRoom) {
          const _m = String(s.taskRoom).match(/^(?:task-)+(\d+)-(.+)$/);
          if (_m) _taskLabel = '#' + _m[1] + ' · ' + _m[2].replace(/-/g, ' ');
          else _taskLabel = String(s.taskRoom).replace(/^(?:task-)+/, '').replace(/-/g, ' ');
        }
        // Header/title lookup must prefer the task label over the raw first-message
        // preview, or a task room with no server-side name shows the autonomy prompt
        // ("You are running ONE turn…") as its name instead of the task name.
        sessionNameById[s.id] = s.name || _taskLabel || s.preview || '';
        const row = document.createElement('div');
        row.className = 'sess-row';
        const colorBar = document.createElement('span');
        colorBar.className = 'sess-color';
        const _rbg = getRoomBg(s.id);
        if (_rbg) { colorBar.style.background = _rbg; colorBar.title = 'Room colour ' + _rbg; }
        row.appendChild(colorBar);
        const btn = document.createElement('button');
        btn.className = 'sess-item';
        const time = document.createElement('span');
        time.className = 'sess-time';
        time.textContent = fmtSessionDate(s.updatedAt);
        const sid = document.createElement('span');
        sid.textContent = (s.id || '').slice(0, 8);
        sid.title = s.id || '';
        sid.style.cssText = 'float:right;opacity:0.5;font-family:monospace;font-size:10px;';
        time.appendChild(sid);
        const preview = document.createElement('span');
        preview.className = 'sess-preview';
        preview.textContent = s.name || _taskLabel || s.preview || '(empty)';
        btn.appendChild(time);
        btn.appendChild(preview);
        const subText = s.lastMessage || s.preview || '';
        if (subText && subText !== preview.textContent) {
          const sub = document.createElement('span');
          sub.className = 'sess-sub';
          sub.textContent = subText;
          btn.appendChild(sub);
        }
        btn.onclick = () => { collapseAllTasks(); enterRoom(s.id, s.id); };
        row.dataset.label = ((s.name || '') + ' ' + _taskLabel + ' ' + (s.preview || '') + ' ' + (s.lastMessage || '')).toLowerCase();
        row.dataset.id = s.id || '';   // [ROOMSEARCH_CONTENT_V1] identity for remote-hit reveal
        row.dataset.title = (s.name || _taskLabel || s.preview || '').toLowerCase();   // [ROOMSEARCH_TITLEFIRST_V1] title-only key
        row.dataset.task = s.taskRoom ? '1' : '';
        row.dataset.archived = s.archived ? '1' : '';
        _sessRows.push(row);
        // ROOM_OPEN_NEWTAB_V1 — open THIS room in a new browser tab.
        const open = document.createElement('a');
        open.className = 'sess-edit';
        open.target = '_blank';
        open.rel = 'noopener';
        open.title = 'Open room in a new tab';
        open.setAttribute('aria-label', 'Open room in a new tab');
        open.style.cssText = 'cursor:pointer;flex:0 0 auto;margin-left:2px;opacity:1;color:#fff;text-decoration:none;display:inline-flex;align-items:center;';
        open.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg>';
        try { const _u = new URL(location.href); _u.searchParams.set('room', s.id); open.href = _u.href; } catch { open.href = '?room=' + encodeURIComponent(s.id); }
        open.onclick = (e) => { e.stopPropagation(); sessionDropdown.classList.add('hidden'); };
        const edit = document.createElement('span');
        edit.className = 'sess-edit';
        edit.textContent = '✎';
        edit.title = 'Rename room';
        edit.onclick = async (e) => {
          e.stopPropagation();
          let name = prompt('Room name:', s.name || '');
          if (name === null) return;
          name = normRoomName(name);
          try {
            await fetch(`${API_BASE}/sessions/${s.id}/name`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name })
            });
            loadSessions();
          } catch { showToast('Rename failed', 'error'); }
        };
        row.appendChild(btn);
        if (s.active) {
          const live = document.createElement('span');
          live.className = 'sess-live';
          live.style.cssText = 'flex:0 0 auto;margin:0 4px;display:inline-flex;align-items:center;';
          if (s.busy) {
            const sp = document.createElement('span');
            sp.className = 'spinner spinner-sm';
            live.appendChild(sp);
            live.title = 'Active — running now';
          } else {
            live.textContent = '●';                 // green dot = live room
            live.style.color = '#22c55e';
            live.style.fontSize = '22px';
            live.style.lineHeight = '1';
            live.title = s.viewers
              ? `Active — ${s.viewers} device(s) connected`
              : 'Active — running in background';
          }
          row.appendChild(live);
        }
        const del = document.createElement('span');
        del.className = 'sess-edit';
        del.textContent = '🗑';
        del.title = 'Delete room';
        del.style.cssText = 'cursor:pointer;flex:0 0 auto;margin-left:2px;opacity:0.7;';
        del.onclick = async (e) => {
          e.stopPropagation();
          if (!confirm('Delete this room and its entire conversation history? This cannot be undone.')) return;
          try {
            const r = await fetch(`${API_BASE}/sessions/${s.id}`, { method: 'DELETE' });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) { showToast(d.error || 'Delete failed', 'error'); return; }
            if (s.id === currentSessionId) newSession();
            loadSessions();
            showToast('Room deleted', 'success');
          } catch { showToast('Delete failed', 'error'); }
        };
        const arch = document.createElement('span');
        arch.className = 'sess-edit';
        arch.textContent = s.archived ? '↩' : '⤓';
        arch.title = s.archived ? 'Unarchive room' : 'Archive room';
        arch.style.cssText = 'cursor:pointer;flex:0 0 auto;margin-left:2px;opacity:0.7;';
        arch.onclick = async (e) => {
          e.stopPropagation();
          try {
            const r = await fetch(`${API_BASE}/sessions/${s.id}/archive`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ archived: !s.archived })
            });
            if (!r.ok) { showToast('Archive failed', 'error'); return; }
            loadSessions();
            showToast(s.archived ? 'Room unarchived' : 'Room archived', 'success');
          } catch { showToast('Archive failed', 'error'); }
        };
        row.appendChild(open);
        row.appendChild(edit);
        row.appendChild(del);
        row.appendChild(arch);
        return row;
      };
      // Autonomy per-task/pool rooms are kept OUT of the main list and tucked into
      // a collapsible "Task rooms" section so they never flood the dropdown.
      const _taskNum = s => { const m = String(s.taskRoom || '').match(/^(?:task-)+(\d+)-/); return m ? parseInt(m[1], 10) : -1; };
      const archivedRooms = data.sessions.filter(s => s.archived);
      const taskRooms = data.sessions.filter(s => s.taskRoom && !s.archived).sort((a, b) => _taskNum(a) - _taskNum(b));
      const normal    = data.sessions.filter(s => !s.taskRoom && !s.archived);
      _makeRow = makeRow; _taskRoomsData = taskRooms; _archivedRoomsData = archivedRooms;
      for (const s of normal) sessionList.appendChild(makeRow(s));
      if (taskRooms.length && sessionFooter) {
        const toggle = document.createElement('button');
        toggle.className = 'sess-new';
        toggle.style.opacity = '0.85';
        const box = document.createElement('div');
        box.id = 'task-rooms-box';
        const setLabel = (open) => { toggle.textContent = `${open ? '▾' : '▸'} Task rooms (${taskRooms.length})`; };
        const render = (open) => {
          box.style.display = open ? 'block' : 'none';
          if (open && !box.childElementCount) { for (const s of taskRooms) box.appendChild(makeRow(s)); }
          setLabel(open);
        };
        render(taskRoomsExpanded);   // restore prior open/closed state after a re-render
        toggle.onclick = (e) => { e.stopPropagation(); taskRoomsExpanded = !taskRoomsExpanded; render(taskRoomsExpanded); };
        sessionFooter.appendChild(toggle);
        sessionFooter.appendChild(box);
      }
      if (archivedRooms.length && sessionFooter) {
        const toggle = document.createElement('button');
        toggle.className = 'sess-new';
        toggle.style.opacity = '0.85';
        const box = document.createElement('div');
        box.id = 'archived-rooms-box';
        const setLabel = (open) => { toggle.textContent = `${open ? '▾' : '▸'} Archived rooms (${archivedRooms.length})`; };
        const render = (open) => {
          box.style.display = open ? 'block' : 'none';
          if (open && !box.childElementCount) { for (const s of archivedRooms) box.appendChild(makeRow(s)); }
          setLabel(open);
        };
        render(archivedRoomsExpanded);
        toggle.onclick = (e) => { e.stopPropagation(); archivedRoomsExpanded = !archivedRoomsExpanded; render(archivedRoomsExpanded); };
        sessionFooter.appendChild(toggle);
        sessionFooter.appendChild(box);
      }
      updateTitlebar();
      applySessionFilter(document.getElementById('session-search')?.value || '');
    } catch {
      const empty = document.createElement('div');
      empty.className = 'sess-empty';
      empty.textContent = 'Failed to load rooms';
      sessionList.appendChild(empty);
    }
  }

  // Refresh the live dots while the dropdown is open (every 60s). Self-stops when
  // the menu is closed by any path, so no stray timer keeps running.
  let sessionPollTimer = null;
  let ddHover = false;
  function startSessionPoll() {
    stopSessionPoll();
    if (!sessionDropdown._hoverWired) {
      // Never reorder the list while the pointer is over it: if a poll re-render
      // fires between mousedown and click, the row moves and the click lands on the
      // wrong room. Freeze refreshes while hovering.
      sessionDropdown.addEventListener('mouseenter', () => { ddHover = true; });
      sessionDropdown.addEventListener('mouseleave', () => { ddHover = false; });
      sessionDropdown._hoverWired = true;
    }
    sessionPollTimer = setInterval(() => {
      if (sessionDropdown.classList.contains('hidden')) { stopSessionPoll(); return; }
      if (ddHover) return;
      loadSessions();
    }, 60000);
  }
  function stopSessionPoll() {
    if (sessionPollTimer) { clearInterval(sessionPollTimer); sessionPollTimer = null; }
  }

  function openSessionMenu() {
    if (!sessionDropdown.classList.contains('hidden')) return;
    const rect = btnMenu.getBoundingClientRect();
    sessionDropdown.style.top  = (rect.bottom + 6) + 'px';
    sessionDropdown.style.left = Math.max(4, rect.right - 240) + 'px';
    loadSessions();
    sessionDropdown.classList.remove('hidden');
    // Keep the menu fully on-screen (esp. narrow mobile): clamp after layout.
    const ddw = sessionDropdown.offsetWidth;
    sessionDropdown.style.left = Math.max(4, Math.min(rect.right - 240, window.innerWidth - ddw - 4)) + 'px';
    startSessionPoll();
  }
  function closeSessionMenu() {
    if (sessionDropdown.classList.contains('hidden')) return;
    sessionDropdown.classList.add('hidden');
    stopSessionPoll();
    _teardownRemoteSearch();   // [ROOMSEARCH_CONTENT_V1]
  }

  btnMenu.addEventListener('click', e => {
    e.stopPropagation();
    if (sessionDropdown.classList.contains('hidden')) openSessionMenu();
    else closeSessionMenu();
  });

  // [ROOM_MENU_HOVER_V1] Open the room list on hover over the menu button; close
  // shortly after the pointer leaves BOTH the button and the dropdown. The grace
  // delay lets you travel from the button onto the menu without it snapping shut.
  let _menuHoverTimer = null;
  const _cancelMenuHoverClose = () => { if (_menuHoverTimer) { clearTimeout(_menuHoverTimer); _menuHoverTimer = null; } };
  const _scheduleMenuHoverClose = () => { _cancelMenuHoverClose(); _menuHoverTimer = setTimeout(closeSessionMenu, 300); };
  btnMenu.addEventListener('mouseenter', () => { _cancelMenuHoverClose(); openSessionMenu(); });
  btnMenu.addEventListener('mouseleave', _scheduleMenuHoverClose);
  sessionDropdown.addEventListener('mouseenter', _cancelMenuHoverClose);
  sessionDropdown.addEventListener('mouseleave', _scheduleMenuHoverClose);

  btnLogout.addEventListener('click', e => {
    e.stopPropagation();
    window.location.href = API_BASE + '/auth/logout';
  });

  document.addEventListener('click', () => {
    sessionDropdown.classList.add('hidden');
    _teardownRemoteSearch();   // [ROOMSEARCH_CONTENT_V1]
  });

  // ── Resizable divider ─────────────────────────────────────────────────────
  const divider   = $('divider');
  const chatPanel = $('chat-panel');
  let dragging = false;

  divider.addEventListener('mousedown', e => {
    dragging = true;
    divider.classList.add('dragging');
    vncFrame.style.pointerEvents = 'none';   // stop iframe swallowing mouse events
    chatPanel.style.maxWidth = 'none';        // lift CSS max-width cap
    e.preventDefault();
  });
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    const chatLeft = chatPanel.getBoundingClientRect().left;
    const w = Math.max(200, Math.min(e.clientX - chatLeft, window.innerWidth * 0.90));
    chatPanel.style.width = w + 'px';
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    divider.classList.remove('dragging');
    vncFrame.style.pointerEvents = '';       // restore
    // [ROOM_LAYOUT_V1] Persist the unclamped preference for THIS room. Restoring it must also
    // reapply maxWidth:'none' (see applyPaneWidths) or #chat-panel's 470px cap re-clips it.
    const n = parseInt(chatPanel.style.width, 10);
    if (Number.isFinite(n)) writeLayout({ cw: n });
  });

  // [NEWTAB_TOPBAR_V1] "New room in a new tab" button in the header title bar.
  // Mirrors the footer new-window button: on interaction, mint a fresh draft room id,
  // inherit this room's look + task, and point the target=_blank link at ?room=<rid>.
  const btnNewtabTop = document.getElementById('btn-newtab-top');
  if (btnNewtabTop) {
    const _freshTopHref = () => {
      const rid = (typeof newDraftRoomId === 'function') ? newDraftRoomId() : ('draft-' + Math.random().toString(36).slice(2, 10));
      try { seedAppearanceFrom(currentRoomId, rid); } catch (e) {}
      try { _seedInheritTaskFrom(currentRoomId, rid); } catch (e) {}
      const u = new URL(location.href); u.searchParams.set('room', rid);
      btnNewtabTop.href = u.href;
    };
    btnNewtabTop.addEventListener('pointerdown', _freshTopHref);
    btnNewtabTop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') _freshTopHref(); });
  }

  // ── Tasks panel toggle ────────────────────────────────────────────────────
  const btnTasks     = $('btn-tasks');
  const tasksPanel   = $('tasks-panel');
  const tasksDivider = $('tasks-divider');

  // Drag-to-resize the Tasks panel (mirrors #divider, but sizes #tasks-panel on its
  // chat-facing edge). [ROOM_LAYOUT_V1] The unclamped preference is now stored PER ROOM
  // (ccb-layout::<room>.tw); clamping, viewport re-application and the mobile drop are all
  // owned by applyPaneWidths()/applyLayout() in the layout module above.
  if (tasksDivider && tasksPanel) {
    let tDragging = false, tPrevPE = '';
    tasksDivider.addEventListener('mousedown', e => {
      tDragging = true;
      tasksDivider.classList.add('dragging');
      tPrevPE = vncFrame.style.pointerEvents;
      vncFrame.style.pointerEvents = 'none';   // stop iframe swallowing mouse events
      tasksPanel.style.maxWidth = 'none';       // lift CSS max-width cap
      e.preventDefault();
    });
    window.addEventListener('mousemove', e => {
      if (!tDragging) return;
      const w = clampTasksW(e.clientX - tasksPanel.getBoundingClientRect().left);
      tasksPanel.style.width = w + 'px';
    });
    window.addEventListener('mouseup', () => {
      if (!tDragging) return;
      tDragging = false;
      tasksDivider.classList.remove('dragging');
      vncFrame.style.pointerEvents = tPrevPE;   // restore prior value (not assumed empty)
      const n = parseInt(tasksPanel.style.width, 10);
      if (Number.isFinite(n)) writeLayout({ tw: n });   // [ROOM_LAYOUT_V1] per-room
    });
  }

  if (btnTasks && tasksPanel) {
    btnTasks.addEventListener('click', () => {
      const open = tasksPanel.classList.contains('tasks-panel-hidden');
      tasksPanel.classList.toggle('tasks-panel-hidden', !open);
      tasksPanel.classList.toggle('tasks-panel-visible', open);
      btnTasks.classList.toggle('active', open);
      writeLayout({ t: open ? 1 : 0 });   // [ROOM_LAYOUT_V1]
      if (open) { applyPaneWidths(currentRoomId); _tasksLoadedForRoom = currentRoomId; loadTasks(); }
    });
  }

  // ── Settings dropdown (Connectors / Settings) ─────────────────────────────
  const btnSettings      = $('btn-settings');
  const settingsDropdown = $('settings-dropdown');
  const btnOpenSettings  = $('btn-open-settings');
  const settingsPanel    = $('settings-panel');
  const btnCloseSettings = $('btn-close-settings');
  const settingsBody     = $('settings-body');

  if (btnSettings && settingsDropdown) {
    btnSettings.addEventListener('click', (e) => {
      e.stopPropagation();
      const hidden = settingsDropdown.classList.toggle('hidden');
      btnSettings.classList.toggle('active', !hidden);
    });
    settingsDropdown.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => {
      settingsDropdown.classList.add('hidden');
      btnSettings.classList.remove('active');
    });
  }
  if (btnOpenSettings && settingsPanel) {
    btnOpenSettings.addEventListener('click', () => {
      settingsDropdown.classList.add('hidden');
      btnSettings.classList.remove('active');
      settingsPanel.classList.remove('hidden');
      if (settingsBody) renderInfraHealth(settingsBody);
    });
  }

  // ── Settings > Infra Health ───────────────────────────────────────────────
  // Daily 04:00 BA health check (browser wedge/orphans/leaks + autonomy loop).
  // Reads /infra-health (status.json snapshot + history.jsonl log). All-clear
  // days register here too, so this is the standing log Peter asked for.
  async function renderInfraHealth(host) {
    host.innerHTML = '<p style="color:var(--text-dim);font-size:12px;">Loading infra health…</p>';
    let data = null;
    try { data = await (await fetch(API_BASE + '/infra-health', { cache: 'no-store' })).json(); } catch {}
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const when = (iso) => { try { return new Date(iso).toLocaleString(); } catch { return esc(iso); } };
    if (!data || !data.status) {
      host.innerHTML = '<h3 style="margin:0 0 8px;font-size:14px;">Infra Health</h3>'
        + '<p style="color:var(--text-dim);font-size:12px;">No health check has run yet. It runs daily at 04:00 (Buenos Aires); results will appear here.</p>';
      return;
    }
    const st = data.status;
    const overallOk = st.overall === 'ok';
    const rows = (st.checks || []).map((c) =>
      '<div style="display:flex;gap:8px;padding:6px 0;border-top:1px solid var(--border,#2a2a2a);">'
      + '<span style="font-size:14px;">' + (c.ok ? '✅' : '⚠️') + '</span>'
      + '<div style="flex:1;min-width:0;">'
      + '<div style="font-size:13px;color:var(--text,#eee);">' + esc(c.label) + '</div>'
      + '<div style="font-size:11px;color:var(--text-dim);word-break:break-word;">' + esc(c.detail) + '</div>'
      + '</div></div>'
    ).join('');
    const labelByKey = {}; (st.checks || []).forEach((c) => { labelByKey[c.key] = c.label; });
    const HIST_SHOWN = 4;
    const histRows = (data.history || []).map((h, i) => {
      const ok = h.overall === 'ok';
      const det = (h.checks || []).map((c) =>
        '<div style="font-size:11px;color:var(--text-dim);padding:1px 0;">'
        + (c.ok ? '✅' : '⚠️') + ' ' + esc(labelByKey[c.key] || c.key) + '</div>').join('');
      return '<div class="ih-run" data-i="' + i + '" style="display:flex;gap:8px;font-size:11px;padding:3px 0;color:var(--text-dim);cursor:pointer;">'
        + '<span class="ih-run-caret" style="width:10px;">▸</span>'
        + '<span style="flex:1;">' + when(h.iso) + '</span>'
        + '<span>' + (ok ? 'all clear' : (h.issues + ' issue' + (h.issues === 1 ? '' : 's'))) + '</span>'
        + '</div>'
        + '<div class="ih-run-det" data-i="' + i + '" style="display:none;padding:0 0 6px 18px;">' + (det || '<div style="font-size:11px;color:var(--text-dim);">no per-check detail recorded</div>') + '</div>';
    });
    const hist = histRows.slice(0, HIST_SHOWN).join('');
    const histOlder = histRows.slice(HIST_SHOWN).join('');
    host.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin:0 0 4px;">'
      + '<h3 style="margin:0;font-size:14px;flex:1;">Infra Health</h3>'
      + '<span style="font-size:12px;padding:2px 8px;border-radius:10px;background:' + (overallOk ? 'rgba(40,160,80,.18);color:#4ade80' : 'rgba(200,80,40,.18);color:#f87171') + ';">'
      + (overallOk ? 'All clear' : (st.issue_count + ' issue' + (st.issue_count === 1 ? '' : 's'))) + '</span>'
      + '</div>'
      + '<div style="font-size:11px;color:var(--text-dim);margin-bottom:8px;">Last run ' + when(st.last_run) + (st.stacks ? ' · stacks ' + esc(st.stacks) : '') + '</div>'
      + rows
      + (st.task && st.task.number ? '<div style="margin-top:8px;font-size:12px;">' + (overallOk ? 'Tracked in ' : '⚠️ Escalated to ') + '<a href="#" id="ih-task" style="color:#60a5fa;text-decoration:none;">task #' + esc(st.task.number) + (st.task.title ? ' — ' + esc(st.task.title) : '') + '</a></div>' : '')
      + (hist ? '<div style="margin-top:14px;font-size:12px;color:var(--text-dim);font-weight:600;">Recent runs</div><div style="font-size:10px;color:var(--text-dim);margin-bottom:2px;">(click a run to expand)</div>' + hist + (histOlder ? '<div id="ih-older" style="display:none;">' + histOlder + '</div>' + '<div id="ih-older-btn" style="font-size:11px;color:#60a5fa;cursor:pointer;padding:4px 0;user-select:none;">&#9662; Show ' + (histRows.length - HIST_SHOWN) + ' older</div>' : '') : '')
      + '<div style="margin-top:6px;"><button id="ih-refresh" style="font-size:11px;padding:3px 10px;cursor:pointer;">Refresh</button></div>';
    const rb = document.getElementById('ih-refresh');
    if (rb) rb.addEventListener('click', () => renderInfraHealth(host));
    // Expandable history: click a run row to toggle its per-check detail.
    host.querySelectorAll('.ih-run').forEach((el) => {
      el.addEventListener('click', () => {
        const det = host.querySelector('.ih-run-det[data-i="' + el.getAttribute('data-i') + '"]');
        if (!det) return;
        const open = det.style.display !== 'none';
        det.style.display = open ? 'none' : 'block';
        const car = el.querySelector('.ih-run-caret'); if (car) car.textContent = open ? '▸' : '▾';
      });
    });
    // Show older: reveal runs beyond the latest 4.
    const ob = host.querySelector('#ih-older-btn');
    if (ob) ob.addEventListener('click', () => {
      const box = host.querySelector('#ih-older');
      if (!box) return;
      const open = box.style.display !== 'none';
      box.style.display = open ? 'none' : 'block';
      const n = box.querySelectorAll('.ih-run').length;
      ob.innerHTML = (open ? '&#9662; Show ' : '&#9652; Hide ') + n + ' older';
    });
    // Task link: open the infra-health task (#360) in the Tasks panel.
    const tl = document.getElementById('ih-task');
    if (tl && st.task) tl.addEventListener('click', (e) => {
      e.preventDefault();
      const want = st.task.file || '';
      const t = (typeof lastTasks !== 'undefined' ? lastTasks : []).find((x) => x.file === want)
        || (typeof lastTasks !== 'undefined' ? lastTasks : []).find((x) => String(x.file || '').includes('infra-health'));
      if (t && typeof openTaskDetails === 'function') {
        if (tasksPanel && tasksPanel.classList.contains('tasks-panel-hidden')) {
          tasksPanel.classList.remove('tasks-panel-hidden'); tasksPanel.classList.add('tasks-panel-visible');
        }
        openTaskDetails(t);
      } else if (typeof showToast === 'function') {
        showToast('Task #' + st.task.number + ' — open the Tasks panel to view it', 'info');
      }
    });
    // [ROOMTABS_V1] Room browser health for the current room, appended below infra health.
    const rh = document.createElement('div'); rh.id = 'roomhealth'; rh.style.marginTop = '18px';
    rh.style.paddingTop = '14px'; rh.style.borderTop = '1px solid var(--border,#2a2a2a)';
    host.appendChild(rh);
    renderRoomHealth(rh);
    const cth = document.createElement('div'); cth.id = 'chrometabhealth'; cth.style.marginTop = '18px';
    cth.style.paddingTop = '14px'; cth.style.borderTop = '1px solid var(--border,#2a2a2a)';
    host.appendChild(cth);
    renderChromeTabHealth(cth);
  }

  // [TABHEALTH_V1] Whole-browser inventory: every open Chrome tab with its id, and either
  // WHY it stays open in the background (sticky login / Chrome-internal) or WHICH room owns
  // it. Sits under Room browser health in Settings; refreshes every 5s while open.
  async function renderChromeTabHealth(host) {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    let d = null;
    try { d = await (await fetch(API_BASE + '/tabhealth', { cache: 'no-store' })).json(); } catch {}
    if (!host.isConnected) return;
    const head = '<h3 style="margin:0 0 6px;font-size:14px;">Chrome tab health</h3>';
    if (!d || d.error) { host.innerHTML = head + '<p style="color:var(--text-dim);font-size:12px;">' + esc((d && d.error) || 'unavailable') + '</p>'; return; }
    const meta = { background: { color: '#9ca3af' }, internal: { color: '#9ca3af' }, owned: { color: '#60a5fa' }, orphan: { color: '#f87171' } };
    const rowFor = (t) => {
      const m = meta[t.kind] || meta.owned;
      const dot = '<span style="color:' + m.color + ';">&#9679;</span>';
      const right = (t.kind === 'owned')
        ? ('room <span style="font-family:monospace;color:#60a5fa;">' + esc(t.roomShort || t.room) + '</span>' + (t.isCurrent ? ' <span style="color:var(--text-dim);">&middot; current</span>' : ''))
        : '<span style="color:' + m.color + ';">' + esc(t.reason || t.kind) + '</span>';
      const multi = t.multiRoom ? '<div style="font-size:10px;color:#fbbf24;">also in: ' + esc(t.multiRoom.join(', ')) + '</div>' : '';
      return '<tr style="border-top:1px solid var(--border,#2a2a2a);">'
        + '<td style="padding:4px 6px;font-size:11px;vertical-align:top;">' + dot + ' ' + esc((t.title || t.short)).slice(0, 30)
        + '<div style="color:var(--text-dim);font-size:10px;font-family:monospace;">id ' + esc(t.short) + '</div>'
        + '<div style="color:var(--text-dim);font-size:10px;word-break:break-all;">' + esc(t.url).slice(0, 52) + '</div></td>'
        + '<td style="padding:4px 6px;font-size:11px;text-align:right;vertical-align:top;">' + right + multi + '</td></tr>';
    };
    const rows = (d.tabs || []).map(rowFor).join('');
    const c = d.counts || {};
    host.innerHTML = head
      + '<div style="font-size:11px;color:var(--text-dim);margin-bottom:6px;">' + (c.total || 0) + ' tab(s) &middot; ' + (c.background || 0) + ' background &middot; ' + (c.internal || 0) + ' internal &middot; ' + (c.owned || 0) + ' room &middot; ' + (c.orphan || 0) + ' orphan</div>'
      + (rows ? '<table style="width:100%;border-collapse:collapse;"><thead><tr style="color:var(--text-dim);font-size:10px;"><th style="text-align:left;padding:0 6px;">tab</th><th style="text-align:right;padding:0 6px;">reason / room</th></tr></thead><tbody>' + rows + '</tbody></table>' : '<p style="color:var(--text-dim);font-size:12px;">No Chrome tabs.</p>');
    if (host._t) clearTimeout(host._t);
    host._t = setTimeout(() => { const panel = document.getElementById('settings-panel'); if (host.isConnected && panel && !panel.classList.contains('hidden')) renderChromeTabHealth(host); }, 5000);
  }

  // [ROOMTABS_V1] The per-room tab-health diagnostic Peter specified: for the current
  // room, every tab and whether it is (1) associated/owned, (2) a live Chrome tab,
  // (3) painting in the viewer, (4) a visible chip in the strip — plus systemic
  // violations (orphans, multi-room, reaped-but-held) and the actual painted pixels.
  async function renderRoomHealth(host) {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const room = (typeof currentRoomId !== 'undefined' && currentRoomId) ? currentRoomId : 'default';
    let d = null;
    try { d = await (await fetch(`${API_BASE}/roomtabs?room=${encodeURIComponent(room)}`, { cache: 'no-store' })).json(); } catch {}
    if (!host.isConnected) return;
    const yn = (b) => b ? '<span style="color:#4ade80">&#10003;</span>' : '<span style="color:#f87171">&#10007;</span>';
    const head = '<div style="display:flex;align-items:center;gap:8px;margin:0 0 6px;">'
      + '<h3 style="margin:0;font-size:14px;flex:1;">Room browser health</h3>'
      + '<span style="font-size:11px;color:var(--text-dim);">' + esc(String(room).slice(0, 18)) + '</span></div>';
    if (!d || d.error) { host.innerHTML = head + '<p style="color:var(--text-dim);font-size:12px;">' + esc((d && d.error) || 'unavailable') + '</p>'; return; }
    const rows = (d.tabs || []).map((t) => {
      const flags = [];
      if (t.multiRoom) flags.push('multi-room');
      if (t.nestedBridge) flags.push('nested-bridge');
      if (t.dead) flags.push('dead');
      return '<tr style="border-top:1px solid var(--border,#2a2a2a);">'
        + '<td style="padding:4px 6px;font-size:11px;">' + (t.isCurrent ? '&#9654; ' : '') + esc((t.title || t.short)).slice(0, 30)
        + '<div style="color:var(--text-dim);font-size:10px;font-family:monospace;">id ' + esc(t.short || t.targetId) + '</div>'
        + '<div style="color:var(--text-dim);font-size:10px;word-break:break-all;">' + esc(t.url).slice(0, 48) + '</div>'
        + (flags.length ? '<div style="color:#f87171;font-size:10px;">' + esc(flags.join(' · ')) + '</div>' : '') + '</td>'
        + '<td style="text-align:center;">' + yn(t.associated) + '</td>'
        + '<td style="text-align:center;">' + yn(t.live) + '</td>'
        + '<td style="text-align:center;">' + yn(t.painting) + '</td>'
        + '<td style="text-align:center;">' + yn(t.inStrip) + '</td></tr>';
    }).join('');
    const c = d.counts || {};
    const viol = (d.orphans && d.orphans.length ? '<div style="color:#f87171;font-size:11px;margin-top:6px;">' + d.orphans.length + ' orphan tab(s) alive in Chrome, owned by no room (MCP-invisible)</div>' : '')
      + (d.multiRoom && d.multiRoom.length ? '<div style="color:#f87171;font-size:11px;">' + d.multiRoom.length + ' tab(s) connected to &gt;1 room</div>' : '')
      + (d.reaped && d.reaped.length ? '<div style="color:var(--text-dim);font-size:11px;margin-top:4px;">' + d.reaped.length + ' stale tab(s) reaped &mdash; URL held in room memory for reopen</div>' : '')
      + (d.sharedLogins && d.sharedLogins.length ? '<div style="color:var(--text-dim);font-size:11px;margin-top:4px;">' + d.sharedLogins.length + ' shared login tab(s) &mdash; kept, shared across rooms (click to peek):<div style="margin-top:2px;">' + d.sharedLogins.map((s) => '<a href="' + API_BASE + '/roomshot?target=' + encodeURIComponent(s.targetId) + '" target="_blank" rel="noopener" style="font-size:10px;color:#60a5fa;text-decoration:none;">&bull; ' + esc((s.title || s.short)).slice(0, 28) + ' <span style="font-family:monospace;color:var(--text-dim);">' + esc(s.short) + '</span></a>').join('<br>') + '</div></div>' : '');
    const hasTabs = (d.tabs || []).length > 0;
    const allGood = !(d.orphans && d.orphans.length) && !(d.multiRoom && d.multiRoom.length) && (d.tabs || []).every((t) => t.live);
    // A room with no tabs and no violations is simply idle, not unhealthy. `painting`
    // is informational (a static page legitimately paints no new frames), so it no
    // longer gates health — it's shown separately below.
    const idle = allGood && !hasTabs;
    const bodyHtml = head
      + '<div style="font-size:11px;margin-bottom:6px;">'
      + '<span style="padding:2px 8px;border-radius:10px;background:' + (idle ? 'rgba(120,120,120,.18);color:#9ca3af' : (allGood ? 'rgba(40,160,80,.18);color:#4ade80' : 'rgba(200,140,40,.18);color:#fbbf24')) + ';">' + (idle ? 'idle' : (allGood ? 'healthy' : 'needs attention')) + '</span>'
      + '<span style="color:var(--text-dim);margin-left:8px;">painting: ' + (d.painting ? 'yes' : 'no') + ' · viewers ' + (d.viewers || 0) + ' · ' + (c.roomTabs || 0) + ' tabs · ' + (c.orphan || 0) + ' orphan · ' + (c.multiRoom || 0) + ' multi</span></div>'
      + (rows ? '<table style="width:100%;border-collapse:collapse;font-size:11px;"><thead><tr style="color:var(--text-dim);font-size:10px;"><th style="text-align:left;padding:0 6px;">tab</th><th>assoc</th><th>live</th><th>paint</th><th>strip</th></tr></thead><tbody>' + rows + '</tbody></table>' : '<p style="color:var(--text-dim);font-size:12px;">No tabs in this room.</p>')
      + viol
      + '<div style="margin-top:8px;"><div style="font-size:11px;color:var(--text-dim);margin-bottom:4px;">Currently painted (' + esc(String(d.viewing || '').slice(0, 12)) + '):</div></div>';
    // Persistent structure: rebuild only the text body; keep the <img> element alive so
    // the old frame stays visible until the new JPEG has fully decoded (no flap).
    let body = host.querySelector('#rh-body');
    let shot = host.querySelector('#rh-shot');
    if (!body || !shot) {
      host.innerHTML = '<div id="rh-body"></div>'
        + '<img id="rh-shot" style="max-width:100%;margin-top:6px;border:1px solid var(--border,#2a2a2a);border-radius:4px;background:#111;min-height:40px;display:none;"/>';
      body = host.querySelector('#rh-body');
      shot = host.querySelector('#rh-shot');
    }
    body.innerHTML = bodyHtml; // shot is a sibling of body, so it survives this
    // preload the next frame; swap src only once it has loaded so pixels persist
    const nextUrl = API_BASE + '/roomshot?room=' + encodeURIComponent(room) + '&t=' + Date.now();
    const pre = new Image();
    pre.onload = () => { if (shot.isConnected) { shot.src = nextUrl; shot.style.display = ''; } };
    pre.onerror = () => { /* keep the last good frame; don't blank */ };
    pre.src = nextUrl;
    if (host._t) clearTimeout(host._t);
    host._t = setTimeout(() => { const panel = document.getElementById('settings-panel'); if (host.isConnected && panel && !panel.classList.contains('hidden')) renderRoomHealth(host); }, 3000);
  }

  if (btnCloseSettings) {
    btnCloseSettings.addEventListener('click', () => {
      settingsPanel && settingsPanel.classList.add('hidden');
    });
  }

  // Infra Health menu item -> open the settings panel showing the health checks.
  const btnInfraHealth = $('btn-infra-health');
  if (btnInfraHealth && settingsPanel) {
    btnInfraHealth.addEventListener('click', () => {
      settingsDropdown && settingsDropdown.classList.add('hidden');
      btnSettings && btnSettings.classList.remove('active');
      settingsPanel.classList.remove('hidden');
      if (settingsBody) renderInfraHealth(settingsBody);
    });
  }

  // ── Settings > Loops (autonomy loop slots: last run + history) [LOOPS_METRICS_V1] ──
  // task-355: "a loop" = a concurrent autonomy worker SLOT. Data from the canonical
  // metrics-backed GET /autonomy/loops. One card per slot showing its true last-run
  // time + last task, with an expandable bounded history of recent runs (time, task,
  // success/failure from rc, cost). Read-only; opens on click + manual Refresh only.
  async function renderLoops(host) {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    host.innerHTML = '<p style="color:var(--text-dim);font-size:12px;">Loading loops…</p>';
    let data = null;
    try { data = await (await fetch(API_BASE + '/autonomy/loops', { cache: 'no-store' })).json(); } catch {}
    if (!host.isConnected) return;
    const head = '<div style="display:flex;align-items:center;gap:8px;margin:0 0 8px;">'
      + '<h3 style="margin:0;font-size:14px;flex:1;">Loops</h3>'
      + '<button id="loops-refresh" style="font-size:11px;padding:2px 8px;cursor:pointer;">Refresh</button></div>';
    const wire = () => { const b = document.getElementById('loops-refresh'); if (b) b.addEventListener('click', () => renderLoops(host)); };
    if (!data || !Array.isArray(data.loops)) {
      host.innerHTML = head + '<p style="color:var(--text-dim);font-size:12px;">Loops are unavailable right now.</p>'; wire(); return;
    }
    const loops = data.loops;
    if (!loops.length) {
      host.innerHTML = head + '<p style="color:var(--text-dim);font-size:12px;">' + esc(data.note || 'No loop runs recorded yet.') + '</p>'; wire(); return;
    }
    const fmtAbs = (ts) => { const d = new Date(ts); return isNaN(d.getTime()) ? esc(String(ts)) : d.toLocaleString(); };
    const fmtRel = (ts) => {
      const t = Date.parse(ts); if (isNaN(t)) return '';
      const s = Math.max(0, (Date.now() - t) / 1000);
      if (s < 60) return 'just now';
      const m = s / 60; if (m < 60) return Math.floor(m) + 'm ago';
      const h = m / 60; if (h < 24) return Math.floor(h) + 'h ago';
      return Math.floor(h / 24) + 'd ago';
    };
    const titleFor = (task) => {
      const m = /^task-0*(\d+)-(.*)$/.exec(String(task || ''));
      if (!m) return '';
      let t = null;
      try { t = (typeof lastTasks !== 'undefined' ? lastTasks : []).find(x => parseInt(x.id, 10) === parseInt(m[1], 10)); } catch {}
      return (t && t.title) ? String(t.title) : m[2].replace(/-+/g, ' ').trim();
    };
    const rcBadge = (rc) => rc === 0
      ? '<span style="color:#4ade80;">✓</span>'
      : (typeof rc === 'number' ? '<span style="color:#f87171;">✗ ' + esc(String(rc)) + '</span>' : '<span style="color:var(--text-dim);">?</span>');
    const cost = (c) => (typeof c === 'number') ? '$' + c.toFixed(2) : '';
    const runRow = (r) => '<div style="display:flex;gap:8px;font-size:11px;color:var(--text-dim);padding:2px 0;border-top:1px solid var(--border,#2a2a2a);">'
      + '<span style="white-space:nowrap;">' + esc(fmtAbs(r.ts)) + '</span>'
      + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">'
      + '<span style="font-family:monospace;color:#60a5fa;">' + esc(String(r.task)) + '</span></span>'
      + '<span>' + rcBadge(r.rc) + '</span>'
      + '<span style="white-space:nowrap;">' + esc(cost(r.cost_usd)) + '</span></div>';
    const card = (lp) => {
      const runs = Array.isArray(lp.recentRuns) ? lp.recentRuns : [];
      const title = titleFor(lp.lastTask);
      return '<div style="margin:12px 0 0;padding:10px;border:1px solid var(--border,#2a2a2a);border-radius:6px;">'
        + '<div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;">'
        + '<span style="font-size:13px;font-weight:600;color:var(--text,#eee);">🔁 Slot ' + esc(String(lp.slot)) + '</span>'
        + '<span style="font-size:11px;color:var(--text-dim);">last ran ' + esc(fmtRel(lp.lastRunTs)) + ' · ' + esc(fmtAbs(lp.lastRunTs)) + '</span></div>'
        + '<div style="font-size:12px;margin:4px 0 2px;">'
        + '<span style="font-family:monospace;color:#60a5fa;">' + esc(String(lp.lastTask)) + '</span>'
        + (title ? ' <span style="color:var(--text-dim);">' + esc(title) + '</span>' : '')
        + '</div>'
        + '<details style="margin-top:4px;"><summary style="font-size:11px;color:var(--text-dim);cursor:pointer;">'
        + esc(String(lp.windowRunCount)) + ' recent run' + (lp.windowRunCount === 1 ? '' : 's') + '</summary>'
        + runs.map(runRow).join('') + '</details></div>';
    };
    host.innerHTML = head
      + '<p style="font-size:11px;color:var(--text-dim);margin:0 0 4px;line-height:1.4;">'
      + loops.length + ' loop slot' + (loops.length === 1 ? '' : 's')
      + ' — each slot is a concurrent autonomy worker; showing its last run and recent task history.</p>'
      + loops.map(card).join('');
    wire();
  }

  // Loops menu item -> settings panel showing autonomy loops grouped by task.
  const btnLoops = $('btn-loops');
  if (btnLoops && settingsPanel) {
    btnLoops.addEventListener('click', () => {
      settingsDropdown && settingsDropdown.classList.add('hidden');
      btnSettings && btnSettings.classList.remove('active');
      settingsPanel.classList.remove('hidden');
      if (settingsBody) renderLoops(settingsBody);
    });
  }

  // ── Settings > Meeting Flags (manage the reusable preset flag list) ────────
  async function renderFlagPresets(host) {
    host.innerHTML = '<p style="color:var(--text-dim);font-size:12px;">Loading meeting flags…</p>';
    await loadFlagPresets();
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const draw = () => {
      const rows = flagPresets.length
        ? flagPresets.map(l => '<div class="fp-row"><span class="fp-flag">\uD83D\uDEA9 ' + esc(l) + '</span><button class="fp-del" data-label="' + esc(l) + '" title="Remove from list">\u2715</button></div>').join('')
        : '<p style="color:var(--text-dim);font-size:12px;margin:0;">No flags yet \u2014 add one below.</p>';
      host.innerHTML =
        '<h3 style="margin:0 0 4px;font-size:14px;">Meeting Flags</h3>'
        + '<p style="font-size:11px;color:var(--text-dim);margin:0 0 10px;line-height:1.4;">Reusable flags for tagging a task to raise at a meeting or with a person / mentor. Manage the master list here; on any task use the \u22ee menu \u2192 \uD83D\uDEA9 Flag for meeting to pick from it.</p>'
        + '<div class="fp-list">' + rows + '</div>'
        + '<div class="fp-add"><input id="fp-input" type="text" maxlength="64" placeholder="New flag (e.g. Luciano, Mentor, Board)\u2026"><button id="fp-add-btn">\uFF0B Add</button></div>';
      const input = host.querySelector('#fp-input');
      const addBtn = host.querySelector('#fp-add-btn');
      const doAdd = async () => {
        const v = (input.value || '').replace(/[\r\n,]+/g, ' ').trim();
        if (!v) return;
        addBtn.disabled = true;
        const r = await addFlagPreset(v);
        addBtn.disabled = false;
        if (r && r.error) { showToast('Add failed: ' + r.error, 'error'); return; }
        input.value = ''; draw();
      };
      addBtn.addEventListener('click', doAdd);
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } });
      host.querySelectorAll('.fp-del').forEach(b => b.addEventListener('click', async () => {
        b.disabled = true;
        await removeFlagPreset(b.dataset.label);
        draw();
      }));
      input.focus();
    };
    draw();
  }
  const btnMeetingFlags = $('btn-meeting-flags');
  if (btnMeetingFlags && settingsPanel) {
    btnMeetingFlags.addEventListener('click', () => {
      settingsDropdown && settingsDropdown.classList.add('hidden');
      btnSettings && btnSettings.classList.remove('active');
      settingsPanel.classList.remove('hidden');
      if (settingsBody) renderFlagPresets(settingsBody);
    });
  }

  // ── Light / dark theme toggle ─────────────────────────────────────────────
  const btnTheme = document.getElementById('btn-theme');
  if (btnTheme) {
    const curTheme = () => (document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark');
    const refreshThemeLabel = () => { btnTheme.textContent = (curTheme() === 'light' ? '\u{1F319} Dark mode' : '\u2600\uFE0F Light mode'); };
    refreshThemeLabel();
    btnTheme.addEventListener('click', () => {
      const next = curTheme() === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('ccb-theme', next); } catch (e) {}
      refreshThemeLabel();
      settingsDropdown && settingsDropdown.classList.add('hidden');
      btnSettings && btnSettings.classList.remove('active');
    });
  }

  // ── Per-room background colour picker ──────────────────────────────────────
  (function () {
    const btn = document.getElementById('st-color');
    const pop = document.getElementById('color-pop');
    if (!btn || !pop) return;
    const PRESETS = ['', '#0f1117', '#12171e', '#1a1030', '#0f1e17', '#231016', '#1e1a0d', '#101a26', '#241a10'];
    const RECENTS_KEY = 'ccb-roombg-recents';   // local cache; server is source of truth so recents sync across browsers
    const isHex = c => /^#[0-9a-fA-F]{6}$/.test(c || '');
    let recentsCache = [];
    try { recentsCache = (JSON.parse(localStorage.getItem(RECENTS_KEY) || '[]') || []).filter(isHex); } catch {}
    function getRecents() { return recentsCache.slice(); }
    function persistRecents() {
      try { localStorage.setItem(RECENTS_KEY, JSON.stringify(recentsCache)); } catch {}
      try { fetch(`${API_BASE}/roombg/recents`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ colors: recentsCache }) }); } catch {}
    }
    function loadRecents() {
      return fetch(`${API_BASE}/roombg/recents`, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then(a => { if (Array.isArray(a)) { recentsCache = a.filter(isHex).slice(0, 12); try { localStorage.setItem(RECENTS_KEY, JSON.stringify(recentsCache)); } catch {} } })
        .catch(() => {});
    }
    function pushRecent(c) {
      if (!isHex(c)) return;
      c = c.toLowerCase();
      recentsCache = [c].concat(recentsCache.filter(x => x.toLowerCase() !== c)).slice(0, 12);
      persistRecents();
    }
    loadRecents();
    function choose(c) { setRoomBg(c, currentRoomId); applyRoomBg(currentRoomId); pushRecent(c); render(); }
    function swatch(c, cur) {
      const s = document.createElement('button');
      s.className = 'sw' + (((c || '').toLowerCase() === cur || (!c && !cur)) ? ' sel' : '');
      s.title = c || 'Default (theme)';
      s.style.background = c || 'transparent';
      if (!c) s.textContent = '\u2300';
      s.onclick = () => choose(c);
      return s;
    }
    function render() {
      const cur = (getRoomBg(currentRoomId) || '').toLowerCase();
      pop.innerHTML = '';
      PRESETS.forEach(c => pop.appendChild(swatch(c, cur)));
      const ci = document.createElement('input');
      ci.type = 'color'; ci.className = 'sw-custom'; ci.title = 'Custom colour';
      ci.value = isHex(cur) ? cur : '#101826';
      ci.oninput = () => { setRoomBg(ci.value, currentRoomId); applyRoomBg(currentRoomId); };
      ci.onchange = () => { pushRecent(ci.value); render(); };
      pop.appendChild(ci);
      const recents = getRecents().filter(c => PRESETS.indexOf(c) === -1);
      if (recents.length) {
        const sep = document.createElement('div');
        sep.className = 'sw-sep'; sep.textContent = 'Recent';
        pop.appendChild(sep);
        recents.forEach(c => pop.appendChild(swatch(c, cur)));
      }
    }
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const opening = pop.classList.contains('hidden');
      render(); pop.classList.toggle('hidden');
      if (opening) loadRecents().then(render);
    });
    document.addEventListener('click', e => { if (!pop.classList.contains('hidden') && !pop.contains(e.target) && e.target !== btn) pop.classList.add('hidden'); });
  })();

  // ── Claude Code re-authentication (per-user, self-service) ────────────────
  const btnClaudeAuth = document.getElementById('btn-claude-auth');
  if (btnClaudeAuth) {
    btnClaudeAuth.addEventListener('click', () => {
      settingsDropdown && settingsDropdown.classList.add('hidden');
      btnSettings && btnSettings.classList.remove('active');
      openClaudeAuth();
    });
  }
  function openClaudeAuth(reauthName) {
    const type = 'claude';
    document.querySelectorAll('.cauth-overlay').forEach(n => n.remove());
    const ov = document.createElement('div');
    ov.className = 'cauth-overlay';
    ov.innerHTML = `
      <div class="cauth-modal">
        <div class="cauth-head"><span>\u{2795} Add Claude account</span><button class="cauth-x" title="Close">✕</button></div>
        <div class="cauth-body">
          <p class="cauth-intro">Sign in to a Claude account and save it for one-click switching. Optionally name it, click start, open the link to sign in &amp; approve, then paste the code back here.</p>
          <div class="cauth-linkrow">
            <input id="cauth-name" type="text" placeholder="Short name (optional — defaults to the email address)" autocomplete="off" spellcheck="false" />
          </div>
          <button class="cauth-btn" id="cauth-start">Start sign-in</button>
          <div id="cauth-step2" class="cauth-hidden">
            <p><b>1.</b> Open this link, sign in and approve:</p>
            <div class="cauth-linkrow">
              <a id="cauth-link" target="_blank" rel="noopener">Open sign-in page ↗</a>
              <button class="cauth-btn cauth-sm" id="cauth-copy">Copy link</button>
            </div>
            <p><b>2.</b> Paste the code shown after approving:</p>
            <div class="cauth-linkrow">
              <input id="cauth-code" type="text" placeholder="Paste code here" autocomplete="off" spellcheck="false" />
              <button class="cauth-btn cauth-sm" id="cauth-submit">Submit</button>
            </div>
          </div>
          <div id="cauth-msg" class="cauth-msg"></div>
        </div>
      </div>`;
    document.body.appendChild(ov);
    if (reauthName) {
      const _h = ov.querySelector('.cauth-head span'); if (_h) _h.textContent = '↻ Re-authenticate ' + reauthName;
      const _i = ov.querySelector('.cauth-intro'); if (_i) _i.textContent = 'Sign in again to refresh this account’s saved login. Keep the name the same so it updates this entry.';
      const _n = ov.querySelector('#cauth-name'); if (_n) { _n.value = reauthName; _n.readOnly = true; }
    }
    const msg = ov.querySelector('#cauth-msg');
    let curAuthId = '';
    const setMsg = (t, kind) => { msg.textContent = t || ''; msg.className = 'cauth-msg' + (kind ? ' cauth-' + kind : ''); };
    const close = () => { try { fetch(`${API_BASE}/auth/cancel`, { method: 'POST' }); } catch (_) {} ov.remove(); };
    ov.querySelector('.cauth-x').addEventListener('click', close);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    const startBtn = ov.querySelector('#cauth-start');
    startBtn.addEventListener('click', async () => {
      startBtn.disabled = true; setMsg('Starting sign-in…', 'info');
      const name = (ov.querySelector('#cauth-name').value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      try {
        const r = await fetch(`${API_BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, type }) });
        const d = await r.json();
        if (!r.ok || !d.url) throw new Error(d.error || 'Could not start sign-in.');
        curAuthId = d.authId || '';
        ov.querySelector('#cauth-name').disabled = true;
        ov.querySelector('#cauth-link').href = d.url;
        ov.querySelector('#cauth-step2').classList.remove('cauth-hidden');
        startBtn.classList.add('cauth-hidden');
        setMsg('', '');
        ov.querySelector('#cauth-copy').addEventListener('click', () => {
          navigator.clipboard.writeText(d.url).then(() => setMsg('Link copied.', 'info'), () => setMsg('Copy failed — select the link manually.', 'err'));
        });
      } catch (e) { startBtn.disabled = false; setMsg(e.message, 'err'); }
    });
    const submit = async () => {
      const code = (ov.querySelector('#cauth-code').value || '').trim();
      if (!code) { setMsg('Paste the code first.', 'err'); return; }
      const sBtn = ov.querySelector('#cauth-submit'); sBtn.disabled = true;
      setMsg('Completing sign-in…', 'info');
      try {
        const r = await fetch(`${API_BASE}/auth/code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, authId: curAuthId }) });
        const d = await r.json();
        if (r.ok && d.ok) {
          setMsg('✓ ' + (d.message || 'Signed in.') + ' Your next message continues in this room.', 'ok');   // continues in this room after sign-in
          setTimeout(() => { ov.remove(); if (typeof pollUsage === 'function') pollUsage(); if (typeof updateTitlebar === 'function') updateTitlebar(); }, 2000);
        }
        else { sBtn.disabled = false; setMsg(d.message || d.error || 'Sign-in failed.', 'err'); }
      } catch (e) { sBtn.disabled = false; setMsg(e.message, 'err'); }
    };
    ov.querySelector('#cauth-submit').addEventListener('click', submit);
    ov.querySelector('#cauth-code').addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  }

  // ── Codex (ChatGPT) re-authentication via device code [CODEX_DEVICE_AUTH_V1]
  function openCodexAuth(name, isNew) {
    /* [CODEX_DEVICE_OPT_V1] Two sign-in modes:
         browser (default) — full codex login, grants api.connectors.* scopes; user
           pastes back the localhost:1455 redirect (relayed via /codex/auth/complete).
         device — codex login --device-auth; shows a URL + one-time code, codex polls
           OpenAI itself (no paste-back). Reduced scope (no api.connectors.*).
       isNew=true → prompt for a name tag and save the result as a NEW Codex account. */
    document.querySelectorAll('.cauth-overlay').forEach(n => n.remove());
    const ov = document.createElement('div');
    ov.className = 'cauth-overlay';
    ov.innerHTML = `
      <div class="cauth-modal">
        <div class="cauth-head"><span>${isNew ? '➕ Add Codex account' : '↻ Re-authenticate Codex — ' + name}</span><button class="cauth-x" title="Close">✕</button></div>
        <div class="cauth-body">
          <p class="cauth-intro">${isNew ? 'Sign a <b>new</b> ChatGPT (Codex) account in.' : 'Refresh this Codex (ChatGPT) login.'} Choose how to sign in, then click start.</p>
          <div class="cxauth-mode" style="display:flex;gap:14px;margin:0 0 10px;font-size:13px;flex-wrap:wrap">
            <label style="display:flex;gap:5px;align-items:center;cursor:pointer"><input type="radio" name="cxauthmode" value="browser" checked> Browser sign-in <span style="opacity:.6">(full scopes)</span></label>
            <label style="display:flex;gap:5px;align-items:center;cursor:pointer"><input type="radio" name="cxauthmode" value="device"> Device code <span style="opacity:.6">(simpler, no paste-back)</span></label>
          </div>
          ${isNew ? `<p style="margin:0 0 4px"><b>Name this login</b> (a short tag to identify it):</p>
          <input id="cxauth-name" type="text" placeholder="e.g. tamara" maxlength="24" autocomplete="off" spellcheck="false" style="width:100%;box-sizing:border-box;margin-bottom:8px" value="${name || ''}" />` : ''}
          <button class="cauth-btn" id="cxauth-start">Start sign-in</button>
          <div id="cxauth-step2b" class="cauth-hidden">
            <p><b>1.</b> Open this link and sign in with ChatGPT:</p>
            <div class="cauth-linkrow">
              <a id="cxauth-link" target="_blank" rel="noopener">Open ChatGPT sign-in ↗</a>
              <button class="cauth-btn cauth-sm" id="cxauth-copy">Copy link</button>
            </div>
            <p><b>2.</b> After approving, paste the <code>localhost:1455</code> address your browser lands on:</p>
            <div class="cauth-linkrow">
              <input id="cxauth-url" type="text" placeholder="http://localhost:1455/auth/callback?code=…" autocomplete="off" spellcheck="false" style="flex:1;min-width:0" />
              <button class="cauth-btn cauth-sm" id="cxauth-submit">Finish</button>
            </div>
          </div>
          <div id="cxauth-step2d" class="cauth-hidden">
            <p><b>1.</b> Open this page on any device:</p>
            <div class="cauth-linkrow">
              <a id="cxauth-dlink" target="_blank" rel="noopener">Open device sign-in ↗</a>
              <button class="cauth-btn cauth-sm" id="cxauth-dcopy">Copy link</button>
            </div>
            <p><b>2.</b> Enter this one-time code (expires in 15 min):</p>
            <div class="cauth-linkrow">
              <code id="cxauth-code" style="font-size:20px;letter-spacing:2px;font-weight:700;user-select:all">————</code>
              <button class="cauth-btn cauth-sm" id="cxauth-codecopy">Copy code</button>
            </div>
            <p style="opacity:.7;margin-top:6px">Waiting for you to approve — this finishes automatically, no paste-back needed.</p>
          </div>
          <div id="cxauth-msg" class="cauth-msg"></div>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const msg = ov.querySelector('#cxauth-msg');
    const setMsg = (t, kind) => { msg.textContent = t || ''; msg.className = 'cauth-msg' + (kind ? ' cauth-' + kind : ''); };
    let pollTimer = null;
    const close = () => { if (pollTimer) clearInterval(pollTimer); try { fetch(`${API_BASE}/codex/auth/cancel`, { method: 'POST' }); } catch (_) {} ov.remove(); };
    ov.querySelector('.cauth-x').addEventListener('click', close);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    const startBtn = ov.querySelector('#cxauth-start');
    const selectedMode = () => (ov.querySelector('input[name=cxauthmode]:checked') || {}).value || 'browser';
    const startPoll = () => {
      if (pollTimer) return;
      pollTimer = setInterval(async () => {
        try {
          const s = await fetch(`${API_BASE}/codex/auth/status`); const sd = await s.json();
          if (sd.done) {
            clearInterval(pollTimer); pollTimer = null;
            const rr = sd.result || {};
            if (rr.ok) { setMsg('✓ ' + (rr.message || 'Re-authenticated.'), 'ok'); setTimeout(() => { ov.remove(); if (typeof pollUsage === 'function') pollUsage(); if (typeof updateTitlebar === 'function') updateTitlebar(); }, 2200); }
            else setMsg(rr.message || 'Sign-in did not complete.', 'err');
          } else if (!sd.running) { clearInterval(pollTimer); pollTimer = null; setMsg('Sign-in process ended — try again.', 'err'); }
        } catch (_) {}
      }, 2500);
    };
    startBtn.addEventListener('click', async () => {
      let useName = name;
      if (isNew) {
        const ni = ov.querySelector('#cxauth-name');
        useName = ((ni && ni.value) || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
        if (!useName) { setMsg('Enter a name tag first.', 'err'); if (ni) ni.focus(); return; }
      }
      const mode = selectedMode();
      startBtn.disabled = true; setMsg('Starting sign-in…', 'info');
      try {
        const r = await fetch(`${API_BASE}/codex/auth/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: useName, mode }) });
        const d = await r.json();
        if (!r.ok || !d.url) throw new Error(d.error || 'Could not start sign-in.');
        startBtn.classList.add('cauth-hidden');
        ov.querySelectorAll('.cxauth-mode input').forEach(i => { i.disabled = true; });
        if (mode === 'device') {
          ov.querySelector('#cxauth-dlink').href = d.url;
          ov.querySelector('#cxauth-code').textContent = d.code || '————';
          ov.querySelector('#cxauth-step2d').classList.remove('cauth-hidden');
          ov.querySelector('#cxauth-dcopy').addEventListener('click', () => navigator.clipboard.writeText(d.url).then(() => setMsg('Link copied.', 'info'), () => {}));
          ov.querySelector('#cxauth-codecopy').addEventListener('click', () => navigator.clipboard.writeText(d.code || '').then(() => setMsg('Code copied.', 'info'), () => {}));
          setMsg('Open the link, enter the code, and approve — this window finishes on its own.', 'info');
          startPoll();
          return;
        }
        ov.querySelector('#cxauth-link').href = d.url;
        ov.querySelector('#cxauth-step2b').classList.remove('cauth-hidden');
        setMsg('Sign in, approve, then paste the localhost address below.', 'info');
        ov.querySelector('#cxauth-copy').addEventListener('click', () => navigator.clipboard.writeText(d.url).then(() => setMsg('Link copied.', 'info'), () => {}));
        const submit = ov.querySelector('#cxauth-submit');
        const urlInp = ov.querySelector('#cxauth-url');
        const doSubmit = async () => {
          const val = (urlInp.value || '').trim();
          if (!/code=/.test(val)) { setMsg('Paste the full localhost:1455 address (it contains code=…).', 'err'); return; }
          submit.disabled = true; setMsg('Finishing sign-in…', 'info');
          try {
            const cr = await fetch(`${API_BASE}/codex/auth/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: val }) });
            const cd = await cr.json();
            if (!cr.ok) throw new Error(cd.error || 'Could not finish sign-in.');
            setMsg('Completing…', 'info'); startPoll();
          } catch (e) { submit.disabled = false; setMsg(e.message, 'err'); }
        };
        submit.addEventListener('click', doSubmit);
        urlInp.addEventListener('keydown', e => { if (e.key === 'Enter') doSubmit(); });
      } catch (e) { startBtn.disabled = false; ov.querySelectorAll('.cxauth-mode input').forEach(i => { i.disabled = false; }); setMsg(e.message, 'err'); }
    });
  }

  // ── Account switcher (rotate between saved Claude accounts) ───────────────
  const btnSwitchAccount = document.getElementById('btn-switch-account');
  if (btnSwitchAccount) {
    btnSwitchAccount.addEventListener('click', () => {
      settingsDropdown && settingsDropdown.classList.add('hidden');
      btnSettings && btnSettings.classList.remove('active');
      openAccountSwitcher();
    });
  }
  async function openAccountSwitcher() {
    document.querySelectorAll('.cauth-overlay').forEach(n => n.remove());
    const ov = document.createElement('div');
    ov.className = 'cauth-overlay';
    ov.innerHTML = `
      <div class="cauth-modal">
        <div class="cauth-head"><span>\u{1F464} Switch Claude account</span><button class="cauth-x" title="Close">✕</button></div>
        <div class="cauth-body">
          <p class="cauth-intro">Pick which saved Claude account this pane runs on. Switching starts a fresh chat on that account — no sign-in needed.</p>
          <div id="acct-list" class="acct-list">Loading…</div>
          <div id="acct-msg" class="cauth-msg"></div>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const listEl = ov.querySelector('#acct-list');
    const msgEl  = ov.querySelector('#acct-msg');
    const setMsg = (t, kind) => { msgEl.textContent = t || ''; msgEl.className = 'cauth-msg' + (kind ? ' cauth-' + kind : ''); };
    const close = () => ov.remove();
    ov.querySelector('.cauth-x').addEventListener('click', close);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    const relTime = iso => {
      if (!iso) return '';
      const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
      if (s < 90) return 'just now';
      if (s < 3600) return Math.round(s / 60) + 'm ago';
      if (s < 86400) return Math.round(s / 3600) + 'h ago';
      return Math.round(s / 86400) + 'd ago';
    };
    // "Add Claude account" — appended at the end of the Claude (code) group.
    function addClaudeAddRow() {
      const add = document.createElement('button');
      add.className = 'acct-item acct-add';
      const nm = document.createElement('span'); nm.className = 'acct-name'; nm.textContent = '➕ Add Claude account';
      const em = document.createElement('span'); em.className = 'acct-email'; em.textContent = 'sign in to a new Claude account';
      add.appendChild(nm); add.appendChild(em);
      add.addEventListener('click', () => { ov.remove(); openClaudeAuth(); });
      listEl.appendChild(add);
    }
    // "Add Codex account" — opens the browser-OAuth flow, prompting for a name tag
    // first, and saves the result as a NEW Codex account. Appended after the Codex group.
    function addCodexAddRow() {
      const addc = document.createElement('button');
      addc.className = 'acct-item acct-add';
      const cnm = document.createElement('span'); cnm.className = 'acct-name'; cnm.textContent = '➕ Add Codex account';
      const cem = document.createElement('span'); cem.className = 'acct-email'; cem.textContent = 'sign in to a new ChatGPT (Codex) account';
      addc.appendChild(cnm); addc.appendChild(cem);
      addc.addEventListener('click', () => { ov.remove(); openCodexAuth('', true); });
      listEl.appendChild(addc);
    }
    function startRename(nmSpan, oldName) {
      const inp = document.createElement('input');
      inp.className = 'acct-rename-input'; inp.value = oldName; inp.maxLength = 40;
      nmSpan.replaceWith(inp);
      inp.focus(); inp.select();
      let done = false;
      const commit = async () => {
        const to = inp.value.trim().replace(/[^a-zA-Z0-9_-]/g, '');
        if (!to || to === oldName) return render();
        setMsg('Renaming…', 'info');
        try {
          const r = await fetch(`${API_BASE}/accounts/rename`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: oldName, to }) });
          const d = await r.json();
          if (r.ok && d.ok) setMsg('✓ ' + (d.message || 'Renamed.'), 'ok');
          else setMsg((d && (d.error || d.message)) || 'Rename failed.', 'err');
        } catch (e) { setMsg(e.message, 'err'); }
        await render();
      };
      inp.addEventListener('click', e => e.stopPropagation());
      inp.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); done = true; commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); done = true; render(); }
      });
      inp.addEventListener('blur', () => { if (!done) { done = true; commit(); } });
    }
    // [CODEX_ACCT_USAGE_V1] Mini 5h/7d meter — same visual language as the main usage
    // panel — drawn on every account row (Claude and Codex) so the whole fleet
    // reads at a glance instead of only the account this pane is signed in as.
    function acctUsageBars(u) {
      const wrap = document.createElement('span');
      wrap.className = 'acct-usage acct-usage-bars';
      const addRow = (label, pct, expired, resetsAt, includeDay) => {
        if (pct == null && !expired) {
          /* acct-ubar-nowindow */ // An absent window is information, not a blank. Only the
          // 5h row gets the note; the 7d row keeps its original silent suppression.
          if (label !== '5h') return;
          const row0 = document.createElement('span'); row0.className = 'acct-ubar-row';
          const lab0 = document.createElement('span'); lab0.className = 'acct-ubar-label'; lab0.textContent = label;
          const note = document.createElement('span'); note.textContent = 'No 5-hour window';
          note.style.opacity = '.6'; note.style.fontStyle = 'italic';
          note.title = 'The last usage probe returned no 5-hour limit window for this account.';
          row0.appendChild(lab0); row0.appendChild(note); wrap.appendChild(row0);
          return;
        }
        const p = Math.min(100, Math.max(0, pct || 0));
        const row = document.createElement('span'); row.className = 'acct-ubar-row';
        const lab = document.createElement('span'); lab.className = 'acct-ubar-label'; lab.textContent = label;
        const track = document.createElement('span'); track.className = 'acct-ubar-track';
        const fill = document.createElement('span'); fill.className = 'acct-ubar-fill';
        fill.style.width = p + '%';
        fill.style.background = (label === '7d')                                     // [7D_PACE_COLOR_V1]
          ? sevenDayColor(p, expired ? null : resetsAt)
          : usageColor(p);
        track.appendChild(fill);
        const pc = document.createElement('span'); pc.className = 'acct-ubar-pct'; pc.textContent = p.toFixed(0) + '%';
        const t = document.createElement('span'); t.className = 'acct-ubar-time';
        t.textContent = expired ? 'available' : (resetsAt ? formatResetTime(resetsAt, includeDay) : '');
        row.appendChild(lab); row.appendChild(track); row.appendChild(pc); row.appendChild(t);
        wrap.appendChild(row);
      };
      addRow('5h', u.five_hour_pct, u.five_hour_reset_expired, u.five_hour_resets_at, false);
      addRow('7d', u.seven_day_pct, u.seven_day_reset_expired, u.seven_day_resets_at, true);
      if (u.updated_at) {
        const asof = document.createElement('span'); asof.className = 'acct-ubar-asof';
        asof.textContent = 'as of ' + relTime(u.updated_at);
        wrap.appendChild(asof);
      }
      return wrap;
    }
    // A Codex row with no snapshot yet means the server is probing it now; re-poll
    // a couple of times so the meter fills in without the user reopening Settings.
    let codexUsageTries = 0;
    async function render() {
      try {
        const r = await fetch(`${API_BASE}/accounts?roomId=${encodeURIComponent(currentRoomId||'')}`);
        const d = await r.json();
        applyEngineMeta(d);
        if (!d.ok) throw new Error(d.error || 'Could not load accounts.');
        listEl.innerHTML = '';
        let codexPending = false;
        if (!d.accounts || !d.accounts.length) {
          const p = document.createElement('p'); p.className = 'cauth-intro';
          p.textContent = 'No saved accounts yet — add one below.';
          listEl.appendChild(p); addClaudeAddRow(); addCodexAddRow(); return;
        }
        const _hasCodex = d.accounts.some(a => a.type === 'codex');
        listEl._codexHeaderDone = false;
        let claudeAddDone = false;
        if (_hasCodex) { const _hc = document.createElement('div'); _hc.className = 'acct-group-label'; _hc.textContent = 'Code accounts'; listEl.appendChild(_hc); }
        d.accounts.forEach(a => {
          const isCodex = a.type === 'codex';
          // [ENGINE_GLOBAL_ONLY_V1] Each engine keeps its OWN active account, whichever
          // engine happens to be running: mark the active row per family, not per engine.
          const _paneRT = d.paneRuntime || null;   // [ACCT_RUNTIME_IDENTITY_V1] credential-first pane account
          const _selName = (d.engineAccounts && d.engineAccounts.claude && d.engineAccounts.claude.name) || null;   // [ACCT_SWITCHER_SELECTION_V1] switcher badge follows the pane SELECTION, not the running/credential account (status bar stays credential-first)
          const isActive = isCodex ? !!a.active : (_selName ? a.name === _selName : (_paneRT && _paneRT.name ? a.name === _paneRT.name : !!(a.email && d.active && a.email === d.active)));
          if (isCodex && !listEl._codexHeaderDone) { listEl._codexHeaderDone = true; if (!claudeAddDone) { claudeAddDone = true; addClaudeAddRow(); } const _h = document.createElement('div'); _h.className = 'acct-group-label'; _h.textContent = 'Codex accounts'; listEl.appendChild(_h); }
          const b = document.createElement('button');
          b.className = 'acct-item' + (isActive ? ' acct-active' : '') + (isCodex ? ' acct-codex' : '');
          const top = document.createElement('span'); top.className = 'acct-top';
          const nm = document.createElement('span'); nm.className = 'acct-name'; nm.textContent = a.name;
          top.appendChild(nm);
          /* acct-health-ui */ if (a.health === 'fail') { const w = document.createElement('span'); w.textContent = '\u26a0'; w.title = 'Token refresh failing \u2014 re-authenticate: ' + (a.healthReason || 'sign in again'); w.style.color = '#e11'; w.style.marginLeft = '4px'; w.style.cursor = 'help'; top.appendChild(w); }
          if (isActive) { const badge = document.createElement('span'); badge.className = 'acct-badge'; badge.textContent = 'active'; top.appendChild(badge); }
          const edit = document.createElement('span'); edit.className = 'acct-edit'; edit.textContent = '✎'; edit.title = 'Rename this account tag';
          edit.addEventListener('click', e => { e.stopPropagation(); startRename(nm, a.name); });
          top.appendChild(edit);
          if (!isCodex) {
            const reauth = document.createElement('span'); reauth.className = 'acct-edit acct-reauth'; reauth.textContent = '↻'; reauth.title = 'Re-authenticate (sign in again)';
            reauth.addEventListener('click', e => { e.stopPropagation(); ov.remove(); openClaudeAuth(a.name); });
            top.appendChild(reauth);
            const del = document.createElement('span'); del.className = 'acct-edit acct-del'; del.textContent = '🗑'; del.title = 'Delete this saved account';
            del.addEventListener('click', e => { e.stopPropagation(); doDelete(a.name, a.type, isActive); });
            top.appendChild(del);
          } else {
            /* CODEX_DEVICE_AUTH_V1: Codex rows get a re-auth button (no delete — one login) */
            const reauth = document.createElement('span'); reauth.className = 'acct-edit acct-reauth'; reauth.textContent = '\u21bb'; reauth.title = 'Re-authenticate this Codex login';
            reauth.addEventListener('click', e => { e.stopPropagation(); ov.remove(); openCodexAuth(a.name); });
            top.appendChild(reauth);
            const del = document.createElement('span'); del.className = 'acct-edit acct-del'; del.textContent = '\u{1F5D1}'; del.title = 'Delete this saved Codex login';
            del.addEventListener('click', e => { e.stopPropagation(); doDelete(a.name, a.type, isActive); });
            top.appendChild(del);
          }
          const em = document.createElement('span'); em.className = 'acct-email'; em.textContent = a.email || '';
          b.appendChild(top); b.appendChild(em);
          const u = normalizeAcctUsage(a.usage);
          if (u && (u.five_hour_pct != null || u.seven_day_pct != null)) {
            b.appendChild(acctUsageBars(u));
          } else {
            const usg = document.createElement('span'); usg.className = 'acct-usage acct-usage-none';
            usg.textContent = isCodex ? 'Codex \u00b7 checking usage…' : 'usage unknown (send a message on it to record)';
            b.appendChild(usg);
            if (isCodex) codexPending = true;
          }
          if (isActive) b.classList.add('acct-current');   // not disabled, so ✎ stays clickable
          b.addEventListener('click', () => { if (isActive) return; doSwitch(a.name, a.type, a.email); });
          listEl.appendChild(b);
        });
        // Claude add-row sits at the end of the Claude group; if there were no Codex
        // accounts the group boundary was never hit, so add it now. Codex add-row last.
        if (!claudeAddDone) { claudeAddDone = true; addClaudeAddRow(); }
        addCodexAddRow();
        if (codexPending && codexUsageTries < 3) {
          codexUsageTries++;
          setTimeout(() => { if (document.body.contains(ov)) render(); }, 4000);
        }
      } catch (e) { setMsg(e.message, 'err'); }
    }
    // Reset-aware usage: once a window's reset time has passed it has rolled
    // over, so show it as available rather than the stale snapshot percentage.
    function normalizeAcctUsage(u) {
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
    async function doDelete(name, type, isActive) {
      if (isActive) { setMsg('Can’t delete the active account — switch to another first.', 'err'); return; }
      const ok = (typeof confirmDialog === 'function')
        ? await confirmDialog('Delete saved account “' + name + '”? This only forgets its stored login on this pane — you can add it again by signing in.')
        : confirm('Delete saved account “' + name + '”?');
      if (!ok) return;
      setMsg('Deleting…', 'info');
      listEl.querySelectorAll('button').forEach(b => b.disabled = true);
      try {
        const r = await fetch(`${API_BASE}/accounts/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, type }) });
        const d = await r.json();
        if (r.ok && d.ok) setMsg('✓ ' + (d.message || 'Deleted.'), 'ok');
        else setMsg((d && (d.error || d.message)) || 'Delete failed.', 'err');
      } catch (e) { setMsg(e.message, 'err'); }
      await render();
    }
    async function doSwitch(name, type, targetEmail) {
      ++usageRequest;
      setMsg('Switching…', 'info');
      listEl.querySelectorAll('button').forEach(b => b.disabled = true);
      // [TASK201_SWITCH_ROOM_GATE_V1] Reuse this room unless the selection genuinely cannot
      // resume the live conversation. A transcript is account-scoped, so only the account the
      // room is CURRENTLY using (engineAccts[family].email, the server's per-room selection)
      // can resume it. Selecting an account for the engine that is NOT running, or switching a
      // room that has nothing to resume, keeps the room; anything else forks a fresh room.
      const family         = (type === 'codex') ? 'codex' : 'claude';
      const roomOwner      = (engineAccts[family] || {}).email || '';
      const hasLiveSession = !!currentSessionId && !String(currentSessionId).startsWith('draft-');
      const affectsLive    = (family === globalEngine) && hasLiveSession;
      const canResume      = (family === 'claude') ? true
                             : (!affectsLive || (!!roomOwner && !!targetEmail && targetEmail === roomOwner));
      const needNewRoom    = !canResume;   // conservative: unknown owner on a live affected session => fork
      const _src = currentRoomId, _srcSession = currentSessionId;
      if (needNewRoom) newSession();   // fresh room; currentRoomId updated synchronously so the POST binds the account to it
      try {
        const r = await fetch(`${API_BASE}/accounts/switch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, type, roomId: currentRoomId }) });
        const d = await r.json();
        if (r.ok && d.ok) {
          // [ENGINE_GLOBAL_ONLY_V1] Switching an account changes only THAT engine's account —
          // never which engine runs. Refresh the labels from the authoritative summary.
          try { const _a = await (await fetch(`${API_BASE}/accounts?roomId=${encodeURIComponent(currentRoomId||'')}`, { cache: 'no-store' })).json(); if (_a && _a.ok) applyEngineMeta(_a); } catch (e) {}
          setMsg('✓ ' + (d.message || 'Switched.'), 'ok');
          setTimeout(() => { ov.remove(); if (typeof pollUsage === 'function') pollUsage();
            if (typeof updateTitlebar === 'function') updateTitlebar();
            if (typeof showToast === 'function') showToast(needNewRoom ? 'Switched \u2014 a fresh room was started for this account.' : 'Switched \u2014 your next message continues in this room.', 'success'); }, 1200);
        } else {
          if (needNewRoom) { try { enterRoom(_src, _srcSession); } catch (e) {} }   // [TASK201_SWITCH_ROOM_GATE_V1] failed switch: return to the source room
          setMsg((d && (d.error || d.message)) || 'Switch failed.', 'err'); await render();
        }
      } catch (e) {
        if (needNewRoom) { try { enterRoom(_src, _srcSession); } catch (e2) {} }   // [TASK201_SWITCH_ROOM_GATE_V1] failed switch: return to the source room
        setMsg(e.message, 'err'); await render();
      }
    }
    render();
  }

  // ── Task panel rendering: state, filters, sort ────────────────────────────
  const tasksListEl     = $('tasks-list');
  const tasksCountEl    = $('tasks-count');
  const btnTasksRefresh = $('btn-tasks-refresh');
  const openTasks       = new Set();
  function collapseAllTasks() {   // [TASK_CONCERTINA_V1] fold every expanded task row shut on room open
    if (window.innerWidth > LAYOUT_MOBILE_BP) return;   // [TASK_CONCERTINA_MOBILE_V1] mobile layout only
    try {
      openTasks.clear();
      document.querySelectorAll('.task-row.open').forEach(function (r) { r.classList.remove('open'); });
    } catch (e) {}
  }

  const statusClass  = s => 's-' + String(s || 'new').replace(/[^a-z-]/g, '');
  const prettyStatus = s => String(s || 'new').replace(/-/g, ' ');
  const SHORT_STATUS = { 'new': 'new', 'needs-clarification': 'clarify', 'objective-clear': 'clear',
    'planned': 'plan', 'approved': 'appr', 'in-progress': 'active', 'blocked': 'block', 'done': 'done' };
  const shortStatus = s => SHORT_STATUS[s] || prettyStatus(s);

  // Organiser task "type" shown on the badge (in place of status).
  const typeClass  = t => 't-' + String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const SHORT_TYPE = { 'ai': 'AI', 'task to block': 'BLK', 'communication': 'COM',
    'idea/concept': 'IDE', 'analysis': 'ANA', 'meeting item': 'MTG' };
  const shortType = t => { const k = String(t || '').trim().toLowerCase(); return (SHORT_TYPE[k] || String(t || '').trim()).slice(0, 3); };

  const STATUS_RANK = { 'needs-clarification': 0, 'blocked': 1, 'planned': 2, 'new': 3,
    'objective-clear': 4, 'approved': 5, 'in-progress': 6, 'done': 9 };
  const rankOf = s => (STATUS_RANK[s] ?? 5);
  const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }); // [TZ_BA_V1]
  const isFuture = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && d > todayStr();
  // Idea/Concept-type tasks are hidden from the default "pending" view (task 241).
  const isIdeaConcept = t => ['idea/concept', 'idea', 'concept'].includes(String(t || '').trim().toLowerCase());
  // Status-dot state for a task row: 'red' = a question awaits Peter's answer,
  // 'green' = question(s) all answered, 'none' = no questions. Drives the Dot filter.
  const dotState = t => (Number(t.open_questions) || 0) > 0 ? 'red'
                      : (Number(t.answered_questions) || 0) > 0 ? 'green' : 'none';

  const TS_KEY = 'taskloop.tasks.v1';
  // [SORT_CHAIN_V1] Stable multi-level sort. The clicked column becomes the primary
  // key; previously-used columns are retained as tie-breakers in most-recent-first
  // order, so re-sorting keeps the prior order within each equal-value subsection.
  function normSortChain(s) {
    let chain = [];
    if (s && Array.isArray(s.sortChain)) {
      for (const e of s.sortChain) if (e && typeof e.col === 'string' && e.col) chain.push({ col: e.col, dir: e.dir === 'desc' ? 'desc' : 'asc' });
    } else if (s && typeof s.sort === 'string' && s.sort) {
      chain.push({ col: s.sort, dir: s.dir === 'desc' ? 'desc' : 'asc' });
    }
    const seen = new Set();
    return chain.filter(e => seen.has(e.col) ? false : (seen.add(e.col), true));
  }
  function loadTaskState() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(TS_KEY) || '{}'); } catch (_) {}
    const sortChain = normSortChain(s);
    const primary = sortChain[0] || null;
    return {
      sortChain,
      sort:   primary ? primary.col : '',
      dir:    primary ? primary.dir : (s.dir === 'desc' ? 'desc' : 'asc'),
      date:   ['pending','pending-exc','today','past','no-date','all'].includes(s.date) ? s.date : 'pending',
      status: Array.isArray(s.status) ? s.status : [],
      area:   Array.isArray(s.area) ? s.area : [],
      type:   Array.isArray(s.type) ? s.type : [],
      person: Array.isArray(s.person) ? s.person : [],
      project:Array.isArray(s.project) ? s.project : [],
      flags:  Array.isArray(s.flags) ? s.flags : [],
    };
  }
  let taskState  = loadTaskState();
  let taskSearch = '';
  let lastTasks  = [];
  let flagPresets = [];

  function saveTaskState() { try { localStorage.setItem(TS_KEY, JSON.stringify(taskState)); } catch (_) {} }

  // ── Saved filter presets: name -> snapshot of taskState (the 9 filter/sort
  //    fields; the live search box is intentionally excluded). Multiple presets
  //    with sticky selection, all client-side in localStorage. [TASK_FILTER_PRESETS_V1]
  const TP_KEY = 'taskloop.presets.v1';
  const TP_SEL_KEY = 'taskloop.presets.sel.v1';
  const PRESET_DATE_VALS = ['pending', 'pending-exc', 'today', 'past', 'no-date', 'all'];
  const asStrArr = a => Array.isArray(a) ? a.filter(x => typeof x === 'string') : [];
  // Coerce an arbitrary object into the canonical taskState shape (also clones arrays).
  function normState(s) {
    s = (s && typeof s === 'object') ? s : {};
    const sortChain = normSortChain(s);
    const primary = sortChain[0] || null;
    return {
      sortChain,
      sort:    primary ? primary.col : '',
      dir:     primary ? primary.dir : (s.dir === 'desc' ? 'desc' : 'asc'),
      date:    PRESET_DATE_VALS.includes(s.date) ? s.date : 'pending',
      status:  asStrArr(s.status),
      area:    asStrArr(s.area),
      type:    asStrArr(s.type),
      person:  asStrArr(s.person),
      project: asStrArr(s.project),
      flags:   asStrArr(s.flags),
    };
  }
  function newPresetId() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (_) {}
    return 'p' + Date.now() + Math.random().toString(36).slice(2);
  }
  // Canonical signature built from CLONED, sorted arrays so member order is ignored
  // and neither taskState nor stored presets are ever mutated in place.
  function stateSig(s) {
    s = normState(s);
    return JSON.stringify({
      sortChain: s.sortChain, sort: s.sort, dir: s.dir, date: s.date,
      status: [...s.status].sort(), area: [...s.area].sort(), type: [...s.type].sort(),
      person: [...s.person].sort(), project: [...s.project].sort(), flags: [...s.flags].sort(),
    });
  }
  let presets = [];
  let selectedPresetId = null;
  function loadPresets() {
    let raw = [];
    try { raw = JSON.parse(localStorage.getItem(TP_KEY) || '[]'); } catch (_) { raw = []; }
    if (!Array.isArray(raw)) raw = [];
    const seen = new Set();   // lowercased names -> enforce uniqueness incl. legacy data
    const seenIds = new Set();   // enforce unique ids so apply/delete can't collide on dup stored ids
    const out = [];
    for (const e of raw) {
      if (!e || typeof e !== 'object') continue;
      let id = (typeof e.id === 'string' && e.id) ? e.id : newPresetId();
      while (seenIds.has(id)) id = newPresetId();   // regenerate a colliding stored id
      seenIds.add(id);
      let name = (typeof e.name === 'string' ? e.name : '').trim();
      if (!name) continue;
      if (seen.has(name.toLowerCase())) {          // de-dupe pre-existing collisions
        let n = 2, cand;
        do { cand = name + ' (' + (n++) + ')'; } while (seen.has(cand.toLowerCase()));
        name = cand;
      }
      seen.add(name.toLowerCase());
      out.push({ id, name, state: normState(e.state) });
    }
    presets = out;
    let sel = null;
    try { sel = localStorage.getItem(TP_SEL_KEY); } catch (_) {}
    selectedPresetId = presets.some(p => p.id === sel) ? sel : null;   // clear stale pointer
    return presets;
  }
  function savePresets() {
    try { localStorage.setItem(TP_KEY, JSON.stringify(presets)); } catch (_) {}
    try {
      if (selectedPresetId) localStorage.setItem(TP_SEL_KEY, selectedPresetId);
      else localStorage.removeItem(TP_SEL_KEY);
    } catch (_) {}
  }
  function snapshotState() { return normState(taskState); }   // normState clones the arrays
  function findPresetByName(name) {
    const low = name.trim().toLowerCase();
    return presets.find(p => p.name.toLowerCase() === low) || null;
  }
  function addPreset(name) {
    name = name.trim(); if (!name) return null;
    const existing = findPresetByName(name);
    if (existing) { existing.state = snapshotState(); selectedPresetId = existing.id; savePresets(); return existing; }
    const p = { id: newPresetId(), name, state: snapshotState() };
    presets.push(p); selectedPresetId = p.id; savePresets(); return p;
  }
  function updateSelectedPreset() {
    const p = presets.find(x => x.id === selectedPresetId); if (!p) return;
    p.state = snapshotState(); savePresets();
  }
  function deletePreset(id) {
    presets = presets.filter(p => p.id !== id);
    if (selectedPresetId === id) selectedPresetId = null;
    savePresets();
  }
  function applyPreset(id) {
    const p = presets.find(x => x.id === id); if (!p) return;
    taskState = normState(p.state);   // clones every array
    selectedPresetId = p.id;
    saveTaskState(); savePresets();
    buildFilterMenus(lastTasks); renderTasks(lastTasks);
  }
  function selectedPreset() { return presets.find(p => p.id === selectedPresetId) || null; }
  function isPresetDirty() { const p = selectedPreset(); return p ? (stateSig(taskState) !== stateSig(p.state)) : false; }
  loadPresets();

  function applyTaskView(tasks) {
    let list = tasks.slice();
    const today = todayStr();
    switch (taskState.date) {
      case 'pending': list = list.filter(t => t.status !== 'done' && !isFuture(t.scheduled)); break;
      // Like 'pending' but hides tasks whose only outstanding flag is an already-answered
      // (green-dot) question — i.e. shows pending tasks with a red or no dot. [PENDING_EXC]
      case 'pending-exc': list = list.filter(t => t.status !== 'done' && !isFuture(t.scheduled) && dotState(t) !== 'green'); break;
      case 'today':   list = list.filter(t => t.scheduled === today); break;
      case 'scheduled': list = list.filter(t => t.status !== 'done' && isFuture(t.scheduled)); break;
      case 'past':    list = list.filter(t => /^\d{4}-\d{2}-\d{2}$/.test(t.scheduled || '') && t.scheduled < today); break;
      case 'no-date': list = list.filter(t => !t.scheduled); break;
      /* 'all' => no date constraint */
    }
    if (taskState.status.length)  list = list.filter(t => taskState.status.includes(t.status));
    if (taskState.area.length)    list = list.filter(t => taskState.area.includes(t.area || '__none__'));
    if (taskState.type.length)    list = list.filter(t => taskState.type.includes(t.type || '__none__'));
    if (taskState.person.length)  list = list.filter(t => taskState.person.includes(t.person || '__none__'));
    if (taskState.project.length) list = list.filter(t => taskState.project.includes(t.project || '__none__'));
    if (taskState.flags.length)   list = list.filter(t => { const tf = Array.isArray(t.flags) ? t.flags : []; return taskState.flags.some(f => f === '__none__' ? tf.length === 0 : tf.includes(f)); });
    const q = taskSearch.trim().toLowerCase();
    if (q) list = list.filter(t => taskLabel(t).toLowerCase().includes(q) || String(t.id ?? '').includes(q));   // [PROJECTS_V2] prefix is searchable
    const sortChain = (Array.isArray(taskState.sortChain) && taskState.sortChain.length)
      ? taskState.sortChain
      : (taskState.sort ? [{ col: taskState.sort, dir: taskState.dir }] : []);
    if (sortChain.length) {
      const val = (t, col) => col === 'priority' ? (t.priority === '' || t.priority == null || Number.isNaN(parseInt(t.priority, 10)) ? -1 : parseInt(t.priority, 10))
                     : col === 'status'   ? rankOf(t.status)
                     : col === 'id'       ? (Number.isNaN(parseInt(t.id, 10)) ? 0 : parseInt(t.id, 10))  // [TASK333] # column sorts task numbers numerically, not 1,10,2
                     : col === 'title'    ? taskLabel(t).toLowerCase()   // [PROJECTS_V2] sort on the prefixed label
                     : String(t[col] || '').toLowerCase();
      list.sort((a, b) => {
        for (const { col, dir } of sortChain) {   // [SORT_CHAIN_V1] primary first, prior sorts as tie-breakers
          const mul = dir === 'desc' ? -1 : 1;
          const va = val(a, col), vb = val(b, col);
          const c = (va < vb ? -1 : va > vb ? 1 : 0) * mul;
          if (c) return c;
        }
        return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
      });
    }
    return list;
  }

  // ── Server actions ──
  async function updateTaskFields(file, fields) {
    try {
      const res = await fetch(`${API_BASE}/tasks/${encodeURIComponent(file)}/update`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields }) });
      const data = await res.json();
      if (res.ok && data.ok) { loadTasks(); return true; }   // [INBOX_DEFER_V1] callers can await the outcome
      showToast('Update failed: ' + (data.error || res.status), 'error'); return false;
    } catch (e) { showToast('Update failed: ' + e.message, 'error'); return false; }
  }
  async function loadFlagPresets() {
    try {
      const res = await fetch(API_BASE + '/tasks/flag-presets', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.presets)) flagPresets = data.presets;
    } catch (_) {}
  }
  async function addFlagPreset(label) {
    try {
      const res = await fetch(API_BASE + '/tasks/flag-presets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
      const data = await res.json();
      if (res.ok && Array.isArray(data.presets)) flagPresets = data.presets;
      return data;
    } catch (e) { return { error: e.message }; }
  }
  async function removeFlagPreset(label) {
    try {
      const res = await fetch(API_BASE + '/tasks/flag-presets?label=' + encodeURIComponent(label), { method: 'DELETE' });
      const data = await res.json();
      if (res.ok && Array.isArray(data.presets)) flagPresets = data.presets;
      return data;
    } catch (e) { return { error: e.message }; }
  }
  // [FORCE_RUN_MENU_V1] Force ONE immediate autonomy turn on this task (bypasses the
  // 15-min queued/usage-pacing cron). Bills whichever Claude account has the most
  // spare 5h quota and is not the one being chatted on; graceful no-op if none has
  // quota or the loop is not armed. Backed by POST /tasks/:file/run-now (run-now.sh).
  async function forceRunTask(t) {
    try {
      const res = await fetch(`${API_BASE}/tasks/${encodeURIComponent(t.file)}/run-now`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) showToast('Force-run launched for "' + t.title + '" — runs within ~1 min if a Claude account has spare quota', 'success');
      else showToast('Force-run failed: ' + (data.error || res.status), 'error');
    } catch (e) { showToast('Force-run failed: ' + e.message, 'error'); }
  }
  async function reorderTask(file, move) {
    try {
      const res = await fetch(`${API_BASE}/tasks/${encodeURIComponent(file)}/reorder`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ move }) });
      const data = await res.json();
      if (res.ok && data.ok) { taskState.sort = ''; taskState.dir = 'asc'; taskState.sortChain = []; saveTaskState(); loadTasks(); }
      else showToast('Reorder failed: ' + (data.error || res.status), 'error');
    } catch (e) { showToast('Reorder failed: ' + e.message, 'error'); }
  }
  async function deleteTask(t) {
    const ok = await confirmDialog('Delete "' + t.title + '" permanently? This cannot be undone.');
    if (!ok) return;
    try {
      const res = await fetch(`${API_BASE}/tasks/${encodeURIComponent(t.file)}`, { method: 'DELETE' });
      const data = await res.json();
      if (res.ok && data.ok) { showToast('Task deleted', 'success'); openTasks.delete(t.file); loadTasks(); }
      else showToast('Delete failed: ' + (data.error || res.status), 'error');
    } catch (e) { showToast('Delete failed: ' + e.message, 'error'); }
  }
  // [INBOX_DEFER_V1] today + N as a calendar date in Buenos Aires (was UTC via toISOString, a day late after 21:00 ART)
  function baDateStr(addDays) {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
    const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + (addDays || 0));
    return d.toISOString().slice(0, 10);
  }
  function deferTask(t, days) {
    const p = updateTaskFields(t.file, { scheduled: baDateStr(days) });
    showToast('Scheduled forward ' + days + ' day' + (days > 1 ? 's' : ''), 'info');
    return p;
  }
  function scheduleTaskDate(t, anchor, onDone) {   // [INBOX_DEFER_V1] onDone(ok, date) is optional
    document.querySelectorAll('.task-menu, .area-picker, .date-picker').forEach(m => m.remove());
    const menu = document.createElement('div');
    menu.className = 'task-menu date-picker';
    menu.addEventListener('click', (e) => e.stopPropagation());
    const close = () => { menu.remove(); document.removeEventListener('click', onDoc, true); };
    const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
    const head = document.createElement('div'); head.className = 'task-menu-head'; head.textContent = 'Schedule forward to date'; menu.appendChild(head);
    const inp = document.createElement('input');
    inp.type = 'date';
    inp.value = /^\d{4}-\d{2}-\d{2}$/.test(t.scheduled || '') ? t.scheduled : baDateStr(0);
    inp.style.cssText = 'margin:8px;padding:6px;font-size:14px';
    menu.appendChild(inp);
    const act = document.createElement('div'); act.className = 'flag-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'tc-cancel'; cancel.textContent = 'Cancel';
    cancel.addEventListener('click', (e) => { e.stopPropagation(); close(); });
    const save = document.createElement('button'); save.type = 'button'; save.className = 'tf-ok'; save.textContent = 'Save';
    save.addEventListener('click', (e) => {
      e.stopPropagation();
      if (inp.value) { const v = inp.value; Promise.resolve(updateTaskFields(t.file, { scheduled: v })).then(ok => { if (onDone) onDone(ok, v); }); showToast('Scheduled for ' + v, 'info'); }
      close();
    });
    act.appendChild(cancel); act.appendChild(save); menu.appendChild(act);
    document.body.appendChild(menu);
    menu.style.position = 'fixed'; menu.style.zIndex = '100001';
    const r = (anchor && anchor.getBoundingClientRect) ? anchor.getBoundingClientRect() : { bottom: window.innerHeight / 2, right: window.innerWidth / 2, left: window.innerWidth / 2 };
    menu.style.top  = Math.max(8, Math.min(r.bottom + 2, window.innerHeight - menu.offsetHeight - 8)) + 'px';
    menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    setTimeout(() => document.addEventListener('click', onDoc, true), 0);
    inp.focus();
    try { inp.showPicker(); } catch (e) {}
  }
  // Priority levels in the picker (0 = highest, above P1). Keep in sync with the
  // DB CHECK constraint and the Organiser selector.
  const PRIORITY_LEVELS = [0, 1, 2, 3];
  // [AREA_PICKER_ANCHOR_V1] Position an already-appended fixed menu next to the
  // element that was clicked, instead of dumping it in the middle of the screen.
  // Generalises the pattern used by pickPriority / openTaskMenu / scheduleTaskDate.
  // The menu MUST already be in the DOM so offsetWidth/offsetHeight are real.
  function anchorMenuTo(menu, anchor) {
    const GAP = 2, PAD = 8;
    menu.style.position = 'fixed';
    if (!anchor || typeof anchor.getBoundingClientRect !== 'function') {
      // No usable anchor (programmatic open): keep the old centred placement.
      menu.style.left = '50%'; menu.style.top = '22%';
      menu.style.transform = 'translateX(-50%)';
      menu.style.maxHeight = '64vh'; menu.style.overflowY = 'auto';
      return;
    }
    menu.style.transform = 'none';
    const r = anchor.getBoundingClientRect();
    const vh = window.innerHeight, vw = window.innerWidth;
    menu.style.maxHeight = '';                  // measure the natural height first
    const h0 = menu.offsetHeight;
    const below = vh - r.bottom - GAP - PAD;
    const above = r.top - GAP - PAD;
    let placeBelow;
    if (h0 <= below)      placeBelow = true;    // prefer below when it fits
    else if (h0 <= above) placeBelow = false;   // else above when it fits
    else                  placeBelow = below >= above;   // else the roomier side
    const avail = Math.max(0, placeBelow ? below : above);
    let top;
    menu.style.overflowY = 'auto';
    if (avail < 80) {
      // Degenerate: neither side has usable room (very short viewport). Overlay the
      // anchor rather than render a 0-height, invisible menu.
      menu.style.maxHeight = (vh - 2 * PAD) + 'px';
      top = PAD;
    } else {
      menu.style.maxHeight = avail + 'px';      // box-sizing:border-box caps total height
      const h = menu.offsetHeight;              // re-measure after the cap
      top = placeBelow ? (r.bottom + GAP) : (r.top - GAP - h);
      top = Math.max(PAD, Math.min(top, vh - h - PAD));
    }
    menu.style.top = top + 'px';
    menu.style.left = Math.max(PAD, Math.min(r.left, vw - menu.offsetWidth - PAD)) + 'px';
  }
  function pickPriority(t, anchor) {
    document.querySelectorAll('.task-menu, .area-picker, .pri-picker').forEach(m => m.remove());
    const menu = document.createElement('div');
    menu.className = 'task-menu pri-picker';
    const cur = parseInt(t.priority, 10);
    const close = () => { menu.remove(); document.removeEventListener('click', onDoc, true); };
    const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
    const item = (label, val, cls) => {
      const b = document.createElement('button');
      b.className = 'task-menu-item' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', (e) => { e.stopPropagation(); close(); updateTaskFields(t.file, { priority: val }); });
      menu.appendChild(b);
    };
    for (const lv of PRIORITY_LEVELS) {
      item((lv === cur ? '\u25cf ' : '\u00a0\u00a0\u00a0') + 'P' + lv, String(lv));
    }
    const sepEl = document.createElement('div'); sepEl.className = 'task-menu-sep'; menu.appendChild(sepEl);
    item('\u2717 Clear', '', 'danger');
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.top  = Math.max(8, Math.min(r.bottom + 2, window.innerHeight - menu.offsetHeight - 8)) + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    setTimeout(() => document.addEventListener('click', onDoc, true), 0);
  }
  function editArea(t, anchor) {
    document.querySelectorAll('.task-menu, .area-picker').forEach(m => m.remove());
    const areas = Array.from(new Set((lastTasks || []).map(x => x.area).filter(Boolean)))
      .sort((a, b) => String(a).localeCompare(String(b)));
    const menu = document.createElement('div');
    menu.className = 'task-menu area-picker';
    menu.style.cssText = 'position:fixed;z-index:10000;overflow-y:auto';   // placement is set by anchorMenuTo()
    const close = () => { menu.remove(); document.removeEventListener('click', onDoc, true); };
    const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
    const item = (label, fn, cls) => {
      const b = document.createElement('button');
      b.className = 'task-menu-item' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', (e) => { e.stopPropagation(); close(); fn(); });
      menu.appendChild(b);
    };
    const head = document.createElement('div');
    head.className = 'task-menu-sep';
    head.textContent = 'Set area';
    head.style.cssText = 'padding:4px 12px;opacity:.55;font-size:11px';
    menu.appendChild(head);
    for (const a of areas) {
      item((a === t.area ? '\u25cf ' : '\u00a0\u00a0\u00a0') + a, () => updateTaskFields(t.file, { area: a }));
    }
    const sepEl = document.createElement('div'); sepEl.className = 'task-menu-sep'; menu.appendChild(sepEl);
    item('\u270e Custom\u2026', () => {
      const v = prompt('Area for "' + t.title + '":', t.area || '');
      if (v !== null) updateTaskFields(t.file, { area: v.trim() });
    });
    if (t.area) item('\u2717 Clear area', () => updateTaskFields(t.file, { area: '' }), 'danger');
    document.body.appendChild(menu);
    anchorMenuTo(menu, anchor);   // [AREA_PICKER_ANCHOR_V1] next to the clicked chip, not centred
    setTimeout(() => document.addEventListener('click', onDoc, true), 0);
  }
  function editProject(t) {
    document.querySelectorAll('.task-menu, .area-picker, .project-picker').forEach(m => m.remove());
    const projects = Array.from(new Set((lastTasks || []).map(x => x.project).filter(Boolean)))
      .sort((a, b) => String(a).localeCompare(String(b), undefined, { sensitivity: 'base' }));
    const menu = document.createElement('div');
    menu.className = 'task-menu project-picker';
    menu.style.cssText = 'position:fixed;left:50%;top:22%;transform:translateX(-50%);z-index:10000;max-height:64vh;overflow-y:auto';
    const close = () => { menu.remove(); document.removeEventListener('click', onDoc, true); };
    const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
    const item = (label, fn, cls) => {
      const b = document.createElement('button');
      b.className = 'task-menu-item' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', (e) => { e.stopPropagation(); close(); fn(); });
      menu.appendChild(b);
    };
    const head = document.createElement('div');
    head.className = 'task-menu-sep';
    head.textContent = 'Set project';
    head.style.cssText = 'padding:4px 12px;opacity:.55;font-size:11px';
    menu.appendChild(head);
    for (const p of projects) {
      item((p === t.project ? '\u25cf ' : '\u00a0\u00a0\u00a0') + p, () => updateTaskFields(t.file, { project: p }));
    }
    const sepEl = document.createElement('div'); sepEl.className = 'task-menu-sep'; menu.appendChild(sepEl);
    item('\u270e Custom\u2026', () => {
      const v = prompt('Project for "' + t.title + '":', t.project || '');
      if (v !== null) updateTaskFields(t.file, { project: v.trim() });
    });
    if (t.project) item('\u2717 Clear project', () => updateTaskFields(t.file, { project: '' }), 'danger');
    document.body.appendChild(menu);
    setTimeout(() => document.addEventListener('click', onDoc, true), 0);
  }
  function editPerson(t, anchor) {
    document.querySelectorAll('.task-menu, .area-picker, .project-picker, .person-picker').forEach(m => m.remove());
    const people = Array.from(new Set((lastTasks || []).map(x => x.person).filter(Boolean)))
      .sort((a, b) => String(a).localeCompare(String(b)));
    const menu = document.createElement('div');
    menu.className = 'task-menu person-picker';
    menu.style.cssText = 'z-index:10000';
    menu.addEventListener('click', (e) => e.stopPropagation());
    const close = () => { menu.remove(); document.removeEventListener('click', onDoc, true); };
    const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
    const item = (label, fn, cls) => {
      const b = document.createElement('button');
      b.className = 'task-menu-item' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', (e) => { e.stopPropagation(); close(); fn(); });
      menu.appendChild(b);
    };
    const head = document.createElement('div');
    head.className = 'task-menu-sep';
    head.textContent = 'Assign person';
    head.style.cssText = 'padding:4px 12px;opacity:.55;font-size:11px';
    menu.appendChild(head);
    for (const p of people) {
      item((p === t.person ? '\u25cf ' : '\u00a0\u00a0\u00a0') + p, () => updateTaskFields(t.file, { person: p }));
    }
    const sepEl = document.createElement('div'); sepEl.className = 'task-menu-sep'; menu.appendChild(sepEl);
    const addWrap = document.createElement('div'); addWrap.className = 'flag-add';
    const inp = document.createElement('input'); inp.type = 'text'; inp.placeholder = 'New person\u2026';
    const addBtn = document.createElement('button'); addBtn.type = 'button'; addBtn.textContent = '\uFF0B';
    const addNew = () => {
      const v = inp.value.replace(/[\r\n,]+/g, ' ').trim(); if (!v) return;
      close(); updateTaskFields(t.file, { person: v });
    };
    addBtn.addEventListener('click', (e) => { e.stopPropagation(); addNew(); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addNew(); } });
    addWrap.appendChild(inp); addWrap.appendChild(addBtn); menu.appendChild(addWrap); inp.focus();
    if (t.person) item('\u2717 Unassign', () => updateTaskFields(t.file, { person: '' }), 'danger');
    document.body.appendChild(menu);
    anchorMenuTo(menu, anchor);
    setTimeout(() => document.addEventListener('click', onDoc, true), 0);
  }
  function editPriority(t) {
    const v = prompt('Priority 0–4 (blank to clear):', t.priority || '');
    if (v === null) return;
    const n = v.trim();
    const p = parseInt(n, 10);
    updateTaskFields(t.file, { priority: n === '' || Number.isNaN(p) ? '' : String(Math.max(0, Math.min(4, p))) });
  }
  function renameTask(t) {
    const v = prompt('Task title:', t.title);
    if (v === null) return;
    const title = v.replace(/\s+/g, ' ').trim();
    if (!title) return;
    fetch(`${API_BASE}/tasks/${encodeURIComponent(t.file)}/title`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) })
      .then(r => r.json()).then(d => { if (d.ok) loadTasks(); else showToast('Rename failed: ' + (d.error || ''), 'error'); })
      .catch(e => showToast('Rename failed: ' + e.message, 'error'));
  }

  function editFlags(t) {
    document.querySelectorAll('.task-menu, .area-picker, .flag-picker').forEach(m => m.remove());
    const known = new Set(flagPresets);
    const cur = new Set(Array.isArray(t.flags) ? t.flags : []);
    cur.forEach(f => known.add(f));
    const menu = document.createElement('div');
    menu.className = 'task-menu flag-picker';
    menu.addEventListener('click', (e) => e.stopPropagation());
    const close = () => { menu.remove(); document.removeEventListener('click', onDoc, true); };
    const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
    const head = document.createElement('div'); head.className = 'task-menu-head'; head.textContent = 'Flag for meeting / person'; menu.appendChild(head);
    const scroll = document.createElement('div'); scroll.className = 'flag-scroll'; menu.appendChild(scroll);
    const esc = v => (window.CSS && CSS.escape) ? CSS.escape(v) : v;
    const drawRow = (name) => {
      const row = document.createElement('label'); row.className = 'flag-opt';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = cur.has(name); cb.dataset.flag = name;
      cb.addEventListener('change', () => { cb.checked ? cur.add(name) : cur.delete(name); });
      row.appendChild(cb); row.appendChild(document.createTextNode(' 🚩 ' + name));
      scroll.appendChild(row);
    };
    Array.from(known).sort().forEach(drawRow);
    if (!known.size) { const em = document.createElement('div'); em.className = 'flag-empty'; em.textContent = 'No flags yet — add one below.'; scroll.appendChild(em); }
    const addWrap = document.createElement('div'); addWrap.className = 'flag-add';
    const inp = document.createElement('input'); inp.type = 'text'; inp.placeholder = 'New flag (e.g. Luciano, Mentor)…';
    const addBtn = document.createElement('button'); addBtn.type = 'button'; addBtn.textContent = '＋';
    const addNew = () => {
      const v = inp.value.replace(/[\r\n,]+/g, ' ').trim(); if (!v) return;
      if (!known.has(v)) { known.add(v); const empty = scroll.querySelector('.flag-empty'); if (empty) empty.remove(); drawRow(v); }
      cur.add(v); addFlagPreset(v);
      const box = scroll.querySelector('input[data-flag="' + esc(v) + '"]'); if (box) box.checked = true;
      inp.value = ''; inp.focus();
    };
    addBtn.addEventListener('click', (e) => { e.stopPropagation(); addNew(); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addNew(); } });
    addWrap.appendChild(inp); addWrap.appendChild(addBtn); menu.appendChild(addWrap);
    const act = document.createElement('div'); act.className = 'flag-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'tc-cancel'; cancel.textContent = 'Cancel';
    cancel.addEventListener('click', (e) => { e.stopPropagation(); close(); });
    const save = document.createElement('button'); save.type = 'button'; save.className = 'tf-ok'; save.textContent = 'Save';
    save.addEventListener('click', (e) => { e.stopPropagation(); close(); updateTaskFields(t.file, { flags: Array.from(cur) }); });
    act.appendChild(cancel); act.appendChild(save); menu.appendChild(act);
    document.body.appendChild(menu);
    menu.style.position = 'fixed'; menu.style.left = '50%'; menu.style.top = '50%'; menu.style.transform = 'translate(-50%,-50%)'; menu.style.zIndex = '100001';
    setTimeout(() => document.addEventListener('click', onDoc, true), 0);
    inp.focus();
  }

  // ── Per-row ⋮ action menu ──
  function closeTaskMenu() { const m = document.querySelector('.task-menu'); if (m) m.remove(); }
  function openTaskMenu(t, anchor) {
    closeTaskMenu();
    const menu = document.createElement('div');
    menu.className = 'task-menu';
    const item = (label, fn, cls) => {
      const b = document.createElement('button');
      b.className = 'task-menu-item' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', (e) => { e.stopPropagation(); closeTaskMenu(); fn(); });
      menu.appendChild(b);
    };
    const sep = () => { const s = document.createElement('div'); s.className = 'task-menu-sep'; menu.appendChild(s); };
    if (t.session) item('💬 Open chat', () => openTaskChat(t));
    item('📄 View file', () => viewTaskFile(t));
    item('📋 Details', () => openTaskDetails(t));
    item('⚡ Force run now', () => forceRunTask(t));
    sep();
    item('▲ Move to top', () => reorderTask(t.file, 'top'));
    item('↑ Move up',     () => reorderTask(t.file, 'up'));
    item('↓ Move down',   () => reorderTask(t.file, 'down'));
    sep();
    if (t.status === 'planned') item('✓ Approve plan', () => setTaskStatus(t, 'approved'));
    if (t.status === 'blocked') item('↻ Resume',       () => setTaskStatus(t, 'approved'));
    item('✎ Rename…',       () => renameTask(t));
    item('⊞ Set area…',    () => editArea(t, anchor));
    item('🗂 Set project…', () => editProject(t));
    if (!t.project_id && window.bridgePromoteTask) item('🧩 Make it a project…', () => window.bridgePromoteTask(t));   // [PROJECTS_V2]
    item('👤 Assign person…', () => editPerson(t, anchor));
    item('🚩 Flag for meeting…', () => editFlags(t));
    item('⚑ Set priority…', () => editPriority(t));
    item(t.requires_desktop ? '🖥 Requires desktop ✓' : '🖥 Requires desktop', () => toggleRequiresDesktop(t));
    item(inGsdLoop(t) ? '🔄 GSD Loop ✓' : '🔄 GSD Loop', () => toggleGsd(t));  // [GSD_LOOP] replaces Queued / Queued Autonomous
    /* [GSD_LOOP] Queued Autonomous menu item removed */
    sep();
    item('⏰ Schedule forward 1 day',  () => deferTask(t, 1));
    item('⏰ Schedule forward 3 days', () => deferTask(t, 3));
    item('⏰ Schedule forward 7 days', () => deferTask(t, 7));
    item('⏰ Schedule forward 15 days', () => deferTask(t, 15));
    item('⏰ Schedule forward 30 days', () => deferTask(t, 30));
    item('📅 Schedule forward to date…', () => scheduleTaskDate(t, anchor));
    sep();
    if (t.status === 'done') item('↺ Reopen', () => setTaskStatus(t, 'new'));
    else                     item('✓ Completed', () => setTaskStatus(t, 'done'));
    item('🔀 Merge into…', () => openMergeDialog(t));   // [TASK_MERGE_V1]
    item('🗑 Delete', () => deleteTask(t), 'danger');
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.top  = Math.max(8, Math.min(r.bottom + 2, window.innerHeight - menu.offsetHeight - 8)) + 'px';
    menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    setTimeout(() => document.addEventListener('click', closeTaskMenu, { once: true }), 0);
  }

  // -- Rich task detail: intermediate objective (history), dated progress feed,
  //    related emails + drafts. Backed by MariaDB via /tasks/<file>/{objectives,
  //    progress,emails}. Single source of truth; no .md. [TASKDETAIL_UI_V1]
  // [TASK_ROOMS_UI_V1] Ordered, multi-valued conference-room links for a task.
  // A short display label for one room association.
  function roomLinkLabel(rm, t) {
    // [TASKROOM_BTN_FOLLOW_TITLE_V1] Follow the room's OWN title (its live session
    // name, the exact text the room header shows) so the chip always matches — and
    // updates with — the room when it is renamed. Fall back to an explicit label,
    // then the task-derived title, then a truncated key.
    const k = String(rm.room_key || '');
    const nm = k ? (sessionNameById[k] || '') : '';
    if (nm && String(nm).trim()) return String(nm).trim();
    if (rm.label && String(rm.label).trim()) return String(rm.label).trim();
    if (t) { const d = _trTitle(t.id, t.title); if (d) return d; }
    return k.length > 20 ? (k.slice(0, 8) + '\u2026' + k.slice(-6)) : k;
  }
  // Compact, read-only list rendered inline right after the Objective. Each entry
  // is a live ?room= deep-link opened in a new/adjacent tab (buildShareUrl). Full
  // add/remove management lives in the task-details overlay.
  // [CONF_SPAWN_BTN_V1] Pop-out glyph (square with arrow leaving the top-right corner).
  const _popoutSvg = '<svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true" style="vertical-align:-1px;margin-left:4px"><path d="M14 4h6v6M20 4l-9 9M19 13v6a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  // [ROOM_HIDE_V1] Eye (show hidden) + eye-off (hide this) glyphs for the per-room view filter.
  const _eyeSvg = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" style="vertical-align:-2px"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
  const _eyeOffSvg = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" style="vertical-align:-2px"><path d="M3 3l18 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M10.6 5.1A10.9 10.9 0 0 1 12 5c7 0 11 7 11 7a18.5 18.5 0 0 1-3 3.6M6.2 6.2A18.5 18.5 0 0 0 1 12s4 7 11 7a10.9 10.9 0 0 0 4-.7" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
  // [ROOM_MONITOR_V1_CLIENT] Live per-room status indicator.
  let _roomMonitorStatus = {};
  let _liveTurnRoom = null;   // [GSD_ROOM_SPIN_V1] room_key of the live turn in this tab
  const _roomDotColors = { completed: "#3b82f6", question: "#ef4444", stalled: "#f97316", idle: "#facc15", waiting: "#14b8a6" };
  const _roomDotTitles = { working: "Working \u2014 a turn is live", completed: "Completed", question: "Question for you", stalled: "Stalled / needs a look", idle: "Idle \u2014 standing by", waiting: "Waiting \u2014 on you or an external event" };
  function _ensureRoomDotStyle() {
    if (document.getElementById("ccb-room-dot-style")) return;
    const st = document.createElement("style"); st.id = "ccb-room-dot-style";
    st.textContent = "@keyframes ccbspin{to{transform:rotate(360deg)}} .ccb-spin{animation:ccbspin .8s linear infinite} .ccb-qpulse{animation:ccbqpulse 1.6s ease-in-out infinite} @keyframes ccbqpulse{0%,100%{opacity:1}50%{opacity:.4}}";
    document.head.appendChild(st);
  }
  function roomStatusDot(key) {
    _ensureRoomDotStyle();
    const st = (key && String(key) === String(_liveTurnRoom)) ? "working" : ((_roomMonitorStatus[key] || {}).status || "");   // [GSD_ROOM_SPIN_V1]
    const d = document.createElement("span");
    d.setAttribute("data-ccb-room-dot", key);
    if (st === "working") {
      d.className = "ccb-spin";
      d.style.cssText = "display:inline-block;width:9px;height:9px;margin-right:5px;border-radius:50%;border:2px solid rgba(110,168,254,.35);border-top-color:#6ea8fe;flex:0 0 auto";
      d.title = _roomDotTitles.working;
    } else if (_roomDotColors[st]) {
      d.className = "";
      d.style.cssText = "display:inline-block;width:8px;height:8px;margin-right:5px;border-radius:50%;flex:0 0 auto;background:" + _roomDotColors[st];
      d.title = _roomDotTitles[st] || st;
    } else {
      d.className = "";
      d.style.cssText = "display:inline-block;width:8px;height:8px;margin-right:5px;border-radius:50%;flex:0 0 auto;background:transparent";
      d.title = "";
    }
    return d;
  }
  function _updateRoomDots() {
    try { document.querySelectorAll("[data-ccb-room-dot]").forEach(function (el) {
      const fresh = roomStatusDot(el.getAttribute("data-ccb-room-dot"));
      el.className = fresh.className; el.style.cssText = fresh.style.cssText; el.title = fresh.title;
    }); } catch (e) {}
    try { document.querySelectorAll("[data-ccb-agg]").forEach(_applyAggDot); } catch (e) {}   /* [AGG_LIVE_TURN_V1] re-render task dots instantly too */
  }
  async function refreshRoomMonitor() {
    try {
      const r = await fetch(API_BASE + "/room-monitor", { cache: "no-store" });
      const j = await r.json();
      _roomMonitorStatus = (j && j.rooms) || {};
      // [GSD_ROOM_SPIN_RECONCILE_V1] Self-heal a stuck spinner. _liveTurnRoom is pinned to the
      // open room only while this tab is busy; a missed "done" (socket blip / mid-turn restart)
      // leaves it stuck spinning. If the authoritative room-monitor reports that room in a settled
      // (non-"working") state, the turn really ended -> clear the stale live-turn flag / busy.
      try {
        if (_liveTurnRoom) {
          const _srv = (_roomMonitorStatus[_liveTurnRoom] || {}).status || "";
          const _settled = _srv && _srv !== "working";
          if (String(_liveTurnRoom) !== String(currentRoomId)) {
            if (_settled) { _liveTurnRoom = null; }   // navigated away: clear only on a positive settled signal
          } else if (_settled && (Date.now() - lastStreamAt) > STALL_MS) {
            setBusy(false);   // same room, server settled AND no stream for STALL_MS => the done event was missed
          }
        }
      } catch (e) {}
      _updateRoomDots();
    } catch (e) {}
  }
  function _startRoomMonitorPolling() {
    if (window._ccbRoomMonitorStarted) return; window._ccbRoomMonitorStarted = true;
    refreshRoomMonitor(); setInterval(refreshRoomMonitor, 15000);
  }
  // [ROOM_AGG_V1] Task-row roll-up dot summarising all of a task's associated rooms.
  const _aggOrder = ["question", "stalled", "idle", "waiting", "completed", "working"]; /* [ROLL_RANK_V1] Q>stuck>idle>completed>working */
  const _aggColors = { completed: "#3b82f6", question: "#ef4444", stalled: "#f97316", idle: "#facc15", waiting: "#14b8a6" };
  const _aggTitles = { working: "Associated rooms: working", completed: "Associated rooms: all completed", question: "Associated rooms: a question awaits you", stalled: "Associated rooms: stalled / needs a look", idle: "Associated rooms: idle", waiting: "Associated rooms: waiting on you" };
  function _aggStatusOf(t) {
    if (t && (Number(t.oq) || 0) > 0) return "question";
    // [ROOM_DROPDOWN_HIDE_V1] exclude per-browser hidden rooms so the dot matches the dropdown/list.
    var _hidden = null;
    try { _hidden = new Set(JSON.parse(localStorage.getItem('ccb-hidden-rooms::' + ((t && t.hk) || '')) || '[]')); } catch (e) { _hidden = null; }
    const keys = (t && Array.isArray(t.rooms) ? t.rooms : []).filter(function (r) { return !(_hidden && _hidden.has(String((r && (r.rid || r.room_key)) || ''))); }).map(function (r) { return String((r && r.room_key) || ""); }).filter(Boolean);
    let best = null, bi = 99;
    keys.forEach(function (k) { const st = (String(k) === String(_liveTurnRoom)) ? "working" : (_roomMonitorStatus[k] || {}).status; const i = _aggOrder.indexOf(st); if (i >= 0 && i < bi) { bi = i; best = st; } }); /* [AGG_LIVE_TURN_V1] */
    return best;
  }
  function _applyAggDot(el) {
    _ensureRoomDotStyle();
    let t = null; try { t = JSON.parse(el.getAttribute("data-ccb-agg") || "null"); } catch (e) {}
    const st = t ? _aggStatusOf(t) : null;
    const base = "display:inline-block;flex:0 0 auto;vertical-align:middle;cursor:pointer;margin-right:5px;border-radius:50%;";
    if (st === "working") {
      el.className = "ccb-spin";
      el.style.cssText = base + "width:13px;height:13px;border:2px solid rgba(110,168,254,.35);border-top-color:#6ea8fe;";
      el.title = _aggTitles.working;
    } else if (st === "question") {
      el.className = "ccb-qpulse";
      el.style.cssText = base + "width:13px;height:13px;background:" + _aggColors.question + ";box-shadow:0 0 0 1px rgba(0,0,0,.25);";
      el.title = _aggTitles.question;
    } else if (_aggColors[st]) {
      el.className = "";
      el.style.cssText = base + "width:13px;height:13px;background:" + _aggColors[st] + ";box-shadow:0 0 0 1px rgba(0,0,0,.25);";
      el.title = _aggTitles[st] || st;
    } else {
      el.className = ""; el.style.cssText = "display:none"; el.title = "";
    }
  }
  function _startAggRestyle() {
    if (window._ccbAggRestyle) return; window._ccbAggRestyle = true;
    setInterval(function () { try { document.querySelectorAll("[data-ccb-agg]").forEach(_applyAggDot); } catch (e) {} }, 5000);
  }
  /* [ROOM_DROPDOWN_V1] per-room breakdown popover */
  function _roomStatusMeta(st) {
    var colors = { completed: "#3b82f6", question: "#ef4444", stalled: "#f97316", idle: "#facc15", waiting: "#14b8a6", working: "#6ea8fe" };
    var labels = { completed: "Completed", question: "Question", stalled: "Stuck", idle: "Idle", waiting: "Waiting", working: "Working" };
    return { color: colors[st] || "#6b7280", label: labels[st] || (st || "idle") };
  }
  function _closeRoomPopover() {
    var ex = document.getElementById("ccb-room-pop");
    if (ex && ex.parentNode) ex.parentNode.removeChild(ex);
    document.removeEventListener("mousedown", _roomPopOutside, true);
  }
  function _roomPopOutside(e) {
    var p = document.getElementById("ccb-room-pop");
    if (p && !p.contains(e.target)) _closeRoomPopover();
  }
  function _enterRoomFromMenu(k) {
    _closeRoomPopover();
    var sid = k.indexOf("draft-") === 0 ? null : k;
    try { window.__ccbT0 = performance.now(); window.__ccbSrc = "dotmenu"; } catch (e0) {}
    collapseAllTasks();
    enterRoom(k, sid, { keepLayout: true });
    if (window.innerWidth <= LAYOUT_MOBILE_BP) {
      var tp = document.getElementById("tasks-panel");
      if (tp) { tp.classList.remove("tasks-panel-visible"); tp.classList.add("tasks-panel-hidden"); }
      var bt = document.getElementById("btn-tasks"); if (bt) bt.classList.remove("active");
      try { writeLayout({ t: 0 }); } catch (err2) {}
    }
  }
  function _showRoomPopover(t, anchor) {
    _closeRoomPopover();
    var rooms = Array.isArray(t.rooms) ? t.rooms : [];
    // [ROOM_DROPDOWN_HIDE_V1] respect the same per-browser hidden-rooms set used by the inline
    // "Associated rooms" list (ROOM_HIDE_V1) so the dot dropdown lists only un-hidden rooms.
    try {
      var _HKEY = 'ccb-hidden-rooms::' + (t.file || t.id || '');
      var _hidden = new Set(JSON.parse(localStorage.getItem(_HKEY) || '[]'));
      rooms = rooms.filter(function (rm) { return !_hidden.has(String((rm && (rm.rid || rm.room_key)) || '')); });
    } catch (e) {}
    var items = rooms.map(function (rm) { var k = String((rm && rm.room_key) || ""); return { k: k, st: (_roomMonitorStatus[k] || {}) }; }).filter(function (it) { return it.k; });
    items.sort(function (a, b) { var ia = _aggOrder.indexOf(a.st.status); var ib = _aggOrder.indexOf(b.st.status); if (ia < 0) ia = 99; if (ib < 0) ib = 99; return ia - ib; });
    var pop = document.createElement("div");
    pop.id = "ccb-room-pop";
    pop.style.cssText = "position:fixed;z-index:99999;background:#1b1d22;border:1px solid rgba(255,255,255,.14);border-radius:8px;padding:5px;box-shadow:0 8px 28px rgba(0,0,0,.55);min-width:210px;max-width:340px;font-size:12px;";
    var hdr = document.createElement("div");
    hdr.style.cssText = "padding:4px 8px 6px;opacity:.6;font-size:11px;text-transform:uppercase;letter-spacing:.04em;";
    hdr.textContent = items.length + " associated rooms";
    pop.appendChild(hdr);
    items.forEach(function (it) {
      var meta = _roomStatusMeta(it.st.status || "idle");
      var row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;color:#e8e8ea;";
      row.onmouseenter = function () { row.style.background = "rgba(255,255,255,.08)"; };
      row.onmouseleave = function () { row.style.background = "transparent"; };
      var dot = document.createElement("span");
      if ((it.st.status || "") === "working") { dot.className = "ccb-spin"; dot.style.cssText = "display:inline-block;flex:0 0 auto;width:11px;height:11px;border-radius:50%;border:2px solid rgba(110,168,254,.35);border-top-color:#6ea8fe;"; }
      else { dot.style.cssText = "display:inline-block;flex:0 0 auto;width:11px;height:11px;border-radius:50%;background:" + meta.color + ";box-shadow:0 0 0 1px rgba(0,0,0,.25);"; }
      var txt = document.createElement("div"); txt.style.cssText = "flex:1 1 auto;min-width:0;";
      var l1 = document.createElement("div"); l1.style.cssText = "font-weight:600;"; l1.textContent = meta.label;
      txt.appendChild(l1);
      if (it.st.detail) { var l2 = document.createElement("div"); l2.style.cssText = "opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"; l2.textContent = it.st.detail; txt.appendChild(l2); }
      row.appendChild(dot); row.appendChild(txt);
      row.addEventListener("click", function (e) { e.stopPropagation(); _enterRoomFromMenu(it.k); });
      pop.appendChild(row);
    });
    document.body.appendChild(pop);
    var r = anchor.getBoundingClientRect();
    var pw = pop.offsetWidth, ph = pop.offsetHeight;
    var x = r.left, y = r.bottom + 4;
    if (x + pw > window.innerWidth - 8) x = window.innerWidth - pw - 8;
    if (y + ph > window.innerHeight - 8) y = r.top - ph - 4;
    if (x < 8) x = 8; if (y < 8) y = 8;
    pop.style.left = x + "px"; pop.style.top = y + "px";
    setTimeout(function () { document.addEventListener("mousedown", _roomPopOutside, true); }, 0);
  }
  function taskAggDot(t) {
    try { _startRoomMonitorPolling(); } catch (e) {}
    _startAggRestyle();
    const el = document.createElement("span");
    el.setAttribute("data-ccb-agg", JSON.stringify({ rooms: (Array.isArray(t.rooms) ? t.rooms.map(function (r) { return { room_key: r.room_key, rid: r.rid }; }) : []), oq: (Number(t.open_questions) || 0), hk: (t.file || t.id || "") }));
    _applyAggDot(el);
    el.setAttribute("data-ccb-agg-click", "1"); el.addEventListener("click", function (e) { e.stopPropagation(); try { var rooms = Array.isArray(t.rooms) ? t.rooms : []; if (rooms.length > 1) { _showRoomPopover(t, el); return; } /* [Q_CLICK_ANYDOT_V1] single room */ var order = ["question", "stalled", "working", "waiting", "idle", "completed"]; var pick = null; for (var oi = 0; oi < order.length && !pick; oi++) { rooms.forEach(function (r) { var k = String((r && r.room_key) || ""); if (!pick && k && (_roomMonitorStatus[k] || {}).status === order[oi]) pick = k; }); } if (!pick && rooms.length) pick = String((rooms[0] && rooms[0].room_key) || ""); if (pick) { var sid = pick.indexOf("draft-") === 0 ? null : pick; try { window.__ccbT0 = performance.now(); window.__ccbSrc = "dot"; } catch (e0) {} collapseAllTasks(); enterRoom(pick, sid, { keepLayout: true }); if (window.innerWidth <= LAYOUT_MOBILE_BP) { var tp = document.getElementById("tasks-panel"); if (tp) { tp.classList.remove("tasks-panel-visible"); tp.classList.add("tasks-panel-hidden"); } var bt = document.getElementById("btn-tasks"); if (bt) bt.classList.remove("active"); try { writeLayout({ t: 0 }); } catch (err2) {} } return; } openTaskDetails(t); } catch (err) { try { openTaskDetails(t); } catch (e2) {} } });
    return el;
  }
  function renderInlineRooms(detail, t) {
    const rooms = Array.isArray(t.rooms) ? t.rooms : [];
    try { _startRoomMonitorPolling(); } catch (e) {}   // [ROOM_MONITOR_V1_CLIENT]
    // [ROOM_HIDE_V1] Per-browser "hide from this list" view filter. Hidden room ids live in
    // localStorage keyed by task; purely a display convenience — no server/DB state. A room is
    // keyed by its stable rid (fallback room_key). A room stays fully functional elsewhere; this
    // only removes it from THIS inline list. The eye toggle next to the label reveals/unhides them.
    const HKEY = 'ccb-hidden-rooms::' + (t.file || t.id || '');
    const roomId = rm => String(rm.rid || rm.room_key || '');
    const getHidden = () => { try { return new Set(JSON.parse(localStorage.getItem(HKEY) || '[]')); } catch (e) { return new Set(); } };
    const saveHidden = (s) => { try { localStorage.setItem(HKEY, JSON.stringify(Array.from(s))); } catch (e) {} };

    const f = document.createElement('div'); f.className = 'tr-field tr-rooms';
    const l = document.createElement('span'); l.className = 'tr-field-label';
    l.style.cssText = 'position:relative;display:inline-flex;align-items:center;gap:6px';
    const lt = document.createElement('span'); lt.textContent = 'Associated rooms'; l.appendChild(lt);

    // [ROOM_HIDE_V1] Eye toggle + dropdown of hidden rooms; shown only when at least one is hidden.
    const hideToggle = document.createElement('button');
    hideToggle.type = 'button';
    hideToggle.title = 'Show hidden rooms';
    hideToggle.style.cssText = 'position:relative;cursor:pointer;background:transparent;border:1px solid rgba(110,168,254,.35);border-radius:4px;color:#6ea8fe;font-size:11px;line-height:1;padding:1px 5px;display:none;align-items:center;gap:3px';
    const eyeSpan = document.createElement('span'); eyeSpan.innerHTML = _eyeSvg; hideToggle.appendChild(eyeSpan);
    const cntSpan = document.createElement('span'); hideToggle.appendChild(cntSpan);
    const dd = document.createElement('div');
    dd.style.cssText = 'display:none;position:absolute;z-index:100001;top:100%;left:0;margin-top:4px;min-width:200px;max-height:240px;overflow:auto;background:#1b2130;border:1px solid rgba(110,168,254,.35);border-radius:6px;padding:4px;box-shadow:0 6px 20px rgba(0,0,0,.4);text-align:left';
    dd.addEventListener('click', e => e.stopPropagation());
    hideToggle.appendChild(dd);
    hideToggle.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); dd.style.display = (dd.style.display === 'none' ? 'block' : 'none'); });
    l.appendChild(hideToggle);

    const b = document.createElement('span'); b.className = 'tr-field-val';
    b.style.cssText = 'display:flex;flex-direction:column;gap:6px;align-items:flex-start';

    function paint() {
      const hidden = getHidden();
      b.textContent = '';
      rooms.filter(rm => !hidden.has(roomId(rm))).forEach(rm => {
      const a = document.createElement('a');
      a.href = buildShareUrl(rm.room_key);
      a.rel = 'noopener';
      a.style.cssText = 'font-size:12px;text-decoration:none;color:#ffffff;border:1px solid rgba(110,168,254,.35);border-radius:4px;padding:1px 6px;display:inline-flex;align-items:center';
      // [ROOM_CURRENT_HL_V1] highlight the button for the room currently open in this tab
      try { if (String(rm.room_key) === String(currentRoomId)) { a.style.background = 'rgba(255,255,255,0.22)'; a.style.borderColor = 'rgba(255,255,255,0.5)'; } } catch (e) {}
      try { a.appendChild(roomStatusDot(rm.room_key)); } catch (e) {}   // [ROOM_MONITOR_V1_CLIENT]
      // [ROOM_INPLACE_OPEN_V1] Split click zones: the label text switches rooms IN THIS TAB
      // (chat + live browser only — panes/tasks/sort untouched via keepLayout); the pop-out
      // glyph still opens the room in a NEW tab. Modifier-click on the label forces a new tab.
      const lbl = document.createElement('span');
      lbl.appendChild(document.createTextNode(roomLinkLabel(rm, t)));
      lbl.title = 'Open this room in the current tab';
      lbl.style.cursor = 'pointer';
      a.appendChild(lbl);
      const ic = document.createElement('span'); ic.innerHTML = _popoutSvg;
      ic.title = 'Open this room in a new tab';
      ic.style.cursor = 'pointer';
      a.appendChild(ic);
      // [ROOM_HIDE_V1] per-room hide control — removes this room from the list (this browser only)
      const hideIc = document.createElement('span'); hideIc.innerHTML = _eyeOffSvg;
      hideIc.title = 'Hide this room from the list';
      hideIc.style.cssText = 'cursor:pointer;margin-left:6px;padding-left:6px;border-left:1px solid rgba(110,168,254,.35);display:inline-flex;align-items:center;color:#9fb6d6';
      a.appendChild(hideIc);
      a.addEventListener('click', e => {
        e.stopPropagation();   // never toggle the task row
        if (hideIc.contains(e.target)) { e.preventDefault(); const s = getHidden(); s.add(roomId(rm)); saveHidden(s); paint(); return; }
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;   // let the browser force a new tab
        e.preventDefault();
        if (ic.contains(e.target)) { window.open(buildShareUrl(rm.room_key), '_blank', 'noopener'); return; }
        const sid = String(rm.room_key || '').startsWith('draft-') ? null : rm.room_key;
        try { window.__ccbT0 = performance.now(); window.__ccbSrc = 'link'; } catch (e0) {}
        collapseAllTasks();
        enterRoom(rm.room_key, sid, { keepLayout: true });
        // [ROOM_INPLACE_OPEN_V3] On mobile the Tasks panel overlays the chat, so after opening the
        // room in this tab, collapse it so the room is actually visible (mirrors the btn-tasks close).
        if (window.innerWidth <= LAYOUT_MOBILE_BP) {
          const tp = document.getElementById('tasks-panel');
          if (tp) { tp.classList.remove('tasks-panel-visible'); tp.classList.add('tasks-panel-hidden'); }
          const bt = document.getElementById('btn-tasks'); if (bt) bt.classList.remove('active');
          try { writeLayout({ t: 0 }); } catch (err) {}
        }
      });
      b.appendChild(a);
      });
      b.appendChild(addR);
      b.appendChild(add);
      // [ROOM_HIDE_V1] refresh the hidden-rooms toggle + dropdown
      const hiddenRooms = rooms.filter(rm => hidden.has(roomId(rm)));
      cntSpan.textContent = String(hiddenRooms.length);
      hideToggle.style.display = hiddenRooms.length ? 'inline-flex' : 'none';
      if (!hiddenRooms.length) dd.style.display = 'none';
      dd.textContent = '';
      hiddenRooms.forEach(rm => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 4px';
        const nm = document.createElement('span');
        nm.textContent = roomLinkLabel(rm, t);
        nm.style.cssText = 'font-size:12px;color:#cfe0ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:150px';
        const ub = document.createElement('button'); ub.type = 'button'; ub.textContent = 'Unhide';
        ub.style.cssText = 'cursor:pointer;font-size:11px;background:transparent;border:1px solid rgba(110,168,254,.35);border-radius:4px;color:#6ea8fe;padding:1px 6px;flex:0 0 auto';
        ub.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); const s = getHidden(); s.delete(roomId(rm)); saveHidden(s); paint(); });
        row.appendChild(nm); row.appendChild(ub); dd.appendChild(row);
      });
    }
    // [ROOM_INPLACE_OPEN_V2] "+ New Room": label click opens a fresh room for THIS task IN THIS
    // TAB (chat + live browser only; panes/tasks/sort untouched via keepLayout); the pop-out
    // glyph (or a modifier-click) opens it in a NEW tab. Lightweight draft-room path, no spawn.
    const addR = document.createElement('button');
    addR.type = 'button';
    addR.appendChild(document.createTextNode('+ New Room'));
    const addRIc = document.createElement('span'); addRIc.innerHTML = _popoutSvg; addR.appendChild(addRIc);
    addRIc.title = 'Open the new room in a new tab';
    addR.title = 'Create a new room for this task in the current tab (\u2197 opens a new tab)';
    addR.style.cssText = 'font-size:12px;cursor:pointer;color:#6ea8fe;background:transparent;border:1px solid rgba(110,168,254,.35);border-radius:4px;padding:1px 8px;display:inline-flex;align-items:center';
    addR.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const newTab = addRIc.contains(e.target) || e.metaKey || e.ctrlKey || e.shiftKey;
      const rid = (typeof newDraftRoomId === 'function') ? newDraftRoomId() : ('draft-' + Math.random().toString(36).slice(2, 10));
      try { seedAppearanceFrom(currentRoomId, rid); } catch (err) {}
      try { localStorage.setItem('ccb-inherit-task::' + rid, JSON.stringify([{ id: t.id, file: t.file, title: t.title }])); } catch (err) {}
      if (newTab) {
        const u = new URL(location.href); u.searchParams.set('room', rid);
        window.open(u.href, '_blank', 'noopener');
      } else {
        enterRoom(rid, null, { keepLayout: true });
        if (window.innerWidth <= LAYOUT_MOBILE_BP) {   // [ROOM_INPLACE_OPEN_V3] collapse Tasks panel on mobile
          const tp = document.getElementById('tasks-panel');
          if (tp) { tp.classList.remove('tasks-panel-visible'); tp.classList.add('tasks-panel-hidden'); }
          const bt = document.getElementById('btn-tasks'); if (bt) bt.classList.remove('active');
          try { writeLayout({ t: 0 }); } catch (err) {}
        }
        _inheritedParentTask = [{ id: t.id, file: t.file, title: t.title }];   // enterRoom cleared it; re-offer this task on first message
        try { if (typeof setMcpDot === 'function') setMcpDot('unknown'); } catch (err) {}
        showToast('New room started for this task', 'info');
      }
    });
    // [ROOM_INPLACE_OPEN_V2] "+ New Conference Room": same split as "+ New Room" — label click opens
    // a conference room for THIS task IN THIS TAB (panes/tasks/sort untouched); the pop-out glyph
    // (or a modifier-click) opens it in a NEW tab. Conference mode rides confmode::<rid>.
    const add = document.createElement('button');
    add.type = 'button';
    add.appendChild(document.createTextNode('+ New Conference Room'));
    const addIc = document.createElement('span'); addIc.innerHTML = _popoutSvg; add.appendChild(addIc);
    addIc.title = 'Open the new conference room in a new tab';
    add.title = 'Create a new conference room for this task in the current tab (\u2197 opens a new tab)';
    add.style.cssText = 'font-size:12px;cursor:pointer;color:#6ea8fe;background:transparent;border:1px solid rgba(110,168,254,.35);border-radius:4px;padding:1px 8px;display:inline-flex;align-items:center';
    add.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const newTab = addIc.contains(e.target) || e.metaKey || e.ctrlKey || e.shiftKey;
      const rid = (typeof newDraftRoomId === 'function') ? newDraftRoomId() : ('draft-' + Math.random().toString(36).slice(2, 10));
      try { seedAppearanceFrom(currentRoomId, rid); } catch (err) {}
      try { localStorage.setItem('ccb-inherit-task::' + rid, JSON.stringify([{ id: t.id, file: t.file, title: t.title }])); } catch (err) {}
      try { if (typeof setConfMode === 'function') setConfMode(rid, true); } catch (err) {}
      if (newTab) {
        const u = new URL(location.href); u.searchParams.set('room', rid);
        window.open(u.href, '_blank', 'noopener');
      } else {
        enterRoom(rid, null, { keepLayout: true });
        if (window.innerWidth <= LAYOUT_MOBILE_BP) {   // [ROOM_INPLACE_OPEN_V3] collapse Tasks panel on mobile
          const tp = document.getElementById('tasks-panel');
          if (tp) { tp.classList.remove('tasks-panel-visible'); tp.classList.add('tasks-panel-hidden'); }
          const bt = document.getElementById('btn-tasks'); if (bt) bt.classList.remove('active');
          try { writeLayout({ t: 0 }); } catch (err) {}
        }
        _inheritedParentTask = [{ id: t.id, file: t.file, title: t.title }];   // enterRoom cleared it; re-offer this task on first message
        try { if (typeof setMcpDot === 'function') setMcpDot('unknown'); } catch (err) {}
        showToast('New conference room started for this task', 'info');
      }
    });
    paint();   // [ROOM_HIDE_V1] initial render (also re-invoked on hide/unhide)
    f.appendChild(l); f.appendChild(b); detail.appendChild(f);
  }

  // ── [DECISION_CARDS_V1] Decisions queue: everything task rooms are waiting on Peter for ──
  // Structured decision cards (editable draft → Approve / Send back / Reject) plus plain
  // pending room questions, P0 first. A decision is saved via /tasks/decisions/{id}/decide
  // and injected straight into the room that asked (answer-resume), which wakes at once.
  const DC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  async function dcFetch() {
    try { const r = await fetch(`${API_BASE}/tasks/decisions`, { cache: 'no-store' }); return r.ok ? await r.json() : null; } catch (e) { return null; }
  }
  function dcSetBadge(n) {
    const b = document.getElementById('decisions-count'); if (!b) return;
    b.textContent = n > 0 ? String(n) : ''; b.style.display = n > 0 ? '' : 'none';
    const btn = document.getElementById('btn-decisions'); if (btn) btn.title = n > 0 ? (n + (n === 1 ? ' decision' : ' decisions') + ' waiting on you') : 'Decisions: nothing waiting on you';
  }
  async function dcRefreshBadge() { const d = await dcFetch(); if (d) dcSetBadge((d.pending || []).length); }
  async function dcResumeRoom(roomKey, message, taskFile) {
    if (!DC_UUID.test(String(roomKey || ''))) return 'saved';
    try {
      const rr = await (await fetch(`${API_BASE}/room/answer-resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: roomKey, answer: message }) })).json();
      if (rr && rr.ran) { try { _roomMonitorStatus[roomKey] = { status: 'working', task_file: taskFile || '', idle_min: -1, detail: 'processing your decision' }; _updateRoomDots(); } catch (e) {} return 'ran'; }
      if (rr && rr.busy) return 'busy';
      return 'saved';
    } catch (e) { return 'noresume'; }
  }
  function openDecisions() {
    const ov = document.createElement('div'); ov.className = 'task-confirm-overlay'; ov.style.zIndex = '100000';
    const box = document.createElement('div'); box.className = 'task-confirm task-details';
    box.style.cssText = 'max-width:860px;width:94%;max-height:90vh;display:flex;flex-direction:column;text-align:left;gap:12px';
    const el = (tag, css, txt) => { const n = document.createElement(tag); if (css) n.style.cssText = css; if (txt != null) n.textContent = txt; return n; };
    const head = el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px');
    const ttl = el('div', 'font-weight:600;font-size:15px', 'Decisions waiting on you');
    const x = el('button', 'flex:0 0 auto', '✕'); x.className = 'tc-cancel';
    head.appendChild(ttl); head.appendChild(x);
    const body = el('div', 'overflow:auto;display:flex;flex-direction:column;gap:12px;flex:1 1 auto');
    // [SIDE_PANELS_V1] With the panel manager loaded, the board opens as a side panel (no overlay).
    const _inPanel = !!window.bridgePanels;
    if (_inPanel && window.bridgePanels.isOpen('decisions')) return;
    box.appendChild(head); box.appendChild(body);
    if (_inPanel) {
      box.classList.add('sp-dc');
      const rf = el('button', 'flex:0 0 auto;margin-left:auto', '↻'); rf.className = 'tc-cancel'; rf.title = 'Reload'; rf.onclick = () => render();
      head.insertBefore(rf, x);
      window.bridgePanels.mount('decisions', box, () => close());
    } else { ov.appendChild(box); document.body.appendChild(ov); }
    const close = () => { if (_inPanel) { box.remove(); window.bridgePanels.closed('decisions'); } else ov.remove(); document.removeEventListener('keydown', esc); dcRefreshBadge(); };
    function esc(e) { if (e.key !== 'Escape') return; if (_inPanel && /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '')) return; close(); }
    x.addEventListener('click', close); ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
    document.addEventListener('keydown', esc);

    const lbl = (s) => el('div', 'font-size:11px;text-transform:uppercase;letter-spacing:.05em;opacity:.6;margin-bottom:2px', s);
    const block = (label, text, color) => { const b = el('div', `border-left:3px solid ${color || 'rgba(127,127,127,.4)'};padding:2px 0 2px 10px;font-size:13px;white-space:pre-wrap;word-break:break-word`); b.appendChild(lbl(label)); b.appendChild(el('div', '', text)); return b; };
    const input = (label, val, full) => { const w = el('label', `display:flex;flex-direction:column;gap:3px;min-width:0${full ? ';grid-column:1/-1' : ''}`); w.appendChild(lbl(label)); const i = el('input', 'font:inherit;font-size:13px;padding:6px 8px;width:100%;box-sizing:border-box'); i.type = 'text'; i.value = val || ''; w.appendChild(i); return [w, i]; };
    const prioTag = (p) => { const n = (p === null || p === undefined || p === '') ? null : Number(p); const t = el('span', `font:600 11px ui-monospace,monospace;border-radius:4px;padding:1px 6px;color:#fff;background:${n === 0 ? '#c0362c' : 'rgba(127,127,127,.6)'}`, n === null ? 'P?' : 'P' + n); return t; };
    const toast = (res, verb) => showToast(res === 'ran' ? `▶ ${verb} — the room is working on it now` : res === 'busy' ? `✓ ${verb} — the room is mid-turn; it will pick it up` : `✓ ${verb} (saved; the room could not be woken automatically)`, 'info');

    function cardEl(q, done) {
      const c = q.card || {}; const a = c.action || {}; const dec = q.decision || {};
      const wrap = el('div', `border:1px solid rgba(127,127,127,.35);border-left:4px solid ${done ? 'rgba(80,200,120,.7)' : 'var(--accent)'};border-radius:8px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;${done ? 'opacity:.7' : ''}`);
      const top = el('div', 'display:flex;flex-wrap:wrap;gap:6px 10px;align-items:baseline');
      top.appendChild(prioTag(q.priority));
      top.appendChild(el('span', 'font-weight:600;font-size:14px;word-break:break-word', `#${q.task_no} · ${q.task_title || ''}`));
      top.appendChild(el('span', 'font-size:11px;opacity:.55', String(q.created_at || '').replace('T', ' ').slice(0, 16)));
      if (done) top.appendChild(el('span', 'font-size:11px;font-weight:600;color:rgb(60,170,100)', ({ approve: 'Approved', redraft: 'Sent back', reject: 'Rejected', superseded: 'Superseded' }[dec.choice] || 'Answered') + (dec.edited ? ' (edited)' : '')));
      if (q.file) { const open = el('a', 'margin-left:auto;font-size:12px;color:var(--accent);cursor:pointer', 'Task details ↗'); open.onclick = () => { try { if (!_inPanel) close(); const t = (typeof _tasksCache !== 'undefined' && Array.isArray(_tasksCache)) ? _tasksCache.find(z => z.file === q.file) : null; openTaskDetails(t || { file: q.file, title: q.task_title }); } catch (e) {} }; top.appendChild(open); }
      wrap.appendChild(top);

      if (q.kind !== 'decision') {   // plain room question: answer in place
        wrap.appendChild(el('div', 'font-size:13px;white-space:pre-wrap;word-break:break-word', q.question));
        if (done) return wrap;
        const ta = el('textarea', 'font:inherit;font-size:13px;line-height:1.4;padding:8px 10px;min-height:90px;resize:vertical;width:100%;box-sizing:border-box'); ta.placeholder = 'Type your answer…';
        const send = el('button', 'align-self:flex-start', 'Send answer to room'); send.className = 'tc-ok';
        send.onclick = async () => {
          const v = ta.value.trim(); if (!v) { showToast('Type an answer first', 'error'); return; }
          send.disabled = true;
          const ok = await (async () => { try { const r = await fetch(`${API_BASE}/tasks/${encodeURIComponent(q.file)}/questions/${q.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: v }) }); return r.ok; } catch (e) { return false; } })();
          if (!ok) { send.disabled = false; showToast('⚠ Could not save your answer. Try again.', 'error'); return; }
          toast(await dcResumeRoom(String(q.asked_by || '').replace(/^room:/, ''), v, q.file), 'Answer sent');
          render();
        };
        wrap.appendChild(ta); wrap.appendChild(send);
        return wrap;
      }

      const grid = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:8px 14px');
      if (c.goal) grid.appendChild(block('Overall goal', c.goal, 'var(--accent)'));
      if (c.objective) grid.appendChild(block('Immediate objective', c.objective, 'var(--accent)'));
      if (c.next) grid.appendChild(block('Next step', c.next, 'rgba(110,168,254,.8)'));   // [NEXT_THEN_V1]
      if (c.then) grid.appendChild(block('Then', c.then, 'rgba(110,168,254,.5)'));
      wrap.appendChild(grid);
      if (c.happened) wrap.appendChild(block('What happened', c.happened));
      if (c.assumptions && c.assumptions.length) { const b = el('div', 'border-left:3px solid rgba(230,160,40,.8);padding:2px 0 2px 10px;font-size:13px'); b.appendChild(lbl('Assumptions made')); const ul = el('ul', 'margin:2px 0 0;padding-left:18px'); c.assumptions.forEach(s => ul.appendChild(el('li', '', s))); b.appendChild(ul); wrap.appendChild(b); }
      if (c.question) wrap.appendChild(block('Question', c.question, 'rgba(230,160,40,.8)'));
      if (c.recommendation) wrap.appendChild(block('Room recommends', c.recommendation, 'rgba(80,200,120,.8)'));

      if (done) {
        if (dec.draft) wrap.appendChild(block((dec.subject || 'Draft') + (dec.edited ? ' (your edited version)' : ''), dec.draft));
        if (dec.note) wrap.appendChild(block('Your note', dec.note, 'rgba(230,160,40,.8)'));
        if (dec.chase_date) wrap.appendChild(block('Follow up if no reply by', new Date(dec.chase_date + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' }), 'rgba(110,168,254,.8)'));   // [CHASE_DATE_V1]
        return wrap;
      }
      const isPark = a.type === 'park';   // [SENT_PARK_V1] "you sent an email: park until when?"
      const hasAction = !isPark && !!(a.draft || a.to || a.subject);
      let iTo, iCc, iSub, ta, iChase;
      if (hasAction) {
        wrap.appendChild(block('Proposed action', a.label || 'Email'));
        const g = el('div', 'display:grid;grid-template-columns:1fr 1fr;gap:8px');
        let w; [w, iTo] = input('To', a.to); g.appendChild(w); [w, iCc] = input('Cc', a.cc); g.appendChild(w); [w, iSub] = input('Subject', a.subject, true); g.appendChild(w);
        wrap.appendChild(g);
        const tw = el('label', 'display:flex;flex-direction:column;gap:3px'); tw.appendChild(lbl('Draft (edit freely)'));
        ta = el('textarea', 'font:inherit;font-size:13px;line-height:1.5;padding:8px 10px;min-height:260px;resize:vertical;width:100%;box-sizing:border-box'); ta.value = a.draft || ''; tw.appendChild(ta); wrap.appendChild(tw);
      }
      if (isPark) wrap.appendChild(block('Proposed action', a.label || 'Park this task until a follow-up date', 'rgba(110,168,254,.8)'));   // [SENT_PARK_V1]
      if (hasAction || isPark) {
        // [CHASE_DATE_V1] Peter sets when the room chases if there's no reply (room suggests; default 3 working days).
        const addWorkDays = (n) => { const d = new Date(); d.setHours(12, 0, 0, 0); let k = 0; while (k < n) { d.setDate(d.getDate() + 1); const w = d.getDay(); if (w !== 0 && w !== 6) k++; } return d; };
        const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        const cw = el('div', 'display:flex;flex-direction:column;gap:4px;border-left:3px solid rgba(110,168,254,.8);padding:2px 0 2px 10px');
        cw.appendChild(lbl('Follow up if no reply by'));
        const crow = el('div', 'display:flex;flex-wrap:wrap;gap:6px;align-items:center');
        iChase = el('input', 'font:inherit;font-size:13px;padding:5px 8px'); iChase.type = 'date'; iChase.min = ymd(addWorkDays(1));
        const sugg = Number(a.chase_days) > 0 ? Number(a.chase_days) : 3;
        iChase.value = ymd(addWorkDays(sugg));
        const wday = el('span', 'font-size:12px;opacity:.7');
        const showDay = () => { const v = iChase.value; wday.textContent = v ? new Date(v + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' }) : 'no follow-up date'; };
        iChase.addEventListener('input', showDay); crow.appendChild(iChase); crow.appendChild(wday);
        [[2, '2 days'], [3, '3 days'], [5, '1 week'], [10, '2 weeks']].forEach(([n, t]) => { const b = el('button', 'font-size:11px;padding:2px 8px', t); b.type = 'button'; b.className = 'tc-cancel'; b.title = n + ' working days from today'; b.onclick = () => { iChase.value = ymd(addWorkDays(n)); showDay(); }; crow.appendChild(b); });
        cw.appendChild(crow); showDay();
        if (isPark) cw.appendChild(el('div', 'font-size:12px;opacity:.65', 'Suggested ' + sugg + ' working day' + (sugg === 1 ? '' : 's') + (a.chase_reason ? ': ' + a.chase_reason : '') + '. "Park" moves the task to this date; its room is woken that morning if there is still no reply.'));
        else cw.appendChild(el('div', 'font-size:12px;opacity:.65', 'Room suggests ' + sugg + ' working day' + (sugg === 1 ? '' : 's') + (a.chase_reason ? ': ' + a.chase_reason : (Number(a.chase_days) > 0 ? '' : ' (default)')) + '. On Approve the room parks with this date and the park-waker wakes it that morning.'));
        wrap.appendChild(cw);
      }
      const note = el('textarea', 'font:inherit;font-size:13px;padding:6px 8px;min-height:44px;resize:vertical;width:100%;box-sizing:border-box'); note.placeholder = 'Notes for the room (needed for Send back)';
      wrap.appendChild(note);
      const row = el('div', 'display:flex;flex-wrap:wrap;gap:8px');
      const bA = el('button', '', isPark ? 'Park until this date' : 'Approve'); bA.className = 'tc-ok';
      const bS = el('button', '', 'Send back to room'); bS.className = 'tc-cancel';
      const bR = el('button', isPark ? '' : 'color:#c0362c', isPark ? "Don't park" : 'Reject'); bR.className = 'tc-cancel';
      row.appendChild(bA); if (!isPark) row.appendChild(bS); row.appendChild(bR); wrap.appendChild(row);
      if (isPark) note.placeholder = 'Optional note for the room';
      const decide = async (choice) => {
        if (choice === 'redraft' && !note.value.trim()) { showToast('Add a note so the room knows what to change', 'error'); note.focus(); return; }
        if (isPark && choice === 'approve' && !(iChase && iChase.value)) { showToast('Pick a follow-up date first', 'error'); return; }
        if (choice === 'reject' && !isPark && !confirm('Reject this card? The room will not take the proposed action.')) return;
        bA.disabled = bS.disabled = bR.disabled = true;
        const payload = { choice, note: note.value.trim() };
        if (hasAction) Object.assign(payload, { to: iTo.value.trim(), cc: iCc.value.trim(), subject: iSub.value.trim(), draft: ta.value });
        if ((hasAction || isPark) && choice === 'approve' && iChase && iChase.value) payload.chase_date = iChase.value;   // [CHASE_DATE_V1][SENT_PARK_V1]
        let res = null;
        try { const r = await fetch(`${API_BASE}/tasks/decisions/${q.id}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); res = r.ok ? await r.json() : null; } catch (e) {}
        if (!res || !res.ok) { bA.disabled = bS.disabled = bR.disabled = false; showToast('⚠ Could not save your decision. Nothing was sent to the room. Try again.', 'error'); return; }
        if (isPark) { showToast(choice === 'approve' ? '✓ Parked until ' + iChase.value : '✓ Left where it is', 'info'); if (res.room) dcResumeRoom(res.room, res.message, q.file); render(); return; }   // [SENT_PARK_V1]
        toast(await dcResumeRoom(res.room, res.message, q.file), { approve: 'Approved', redraft: 'Sent back', reject: 'Rejected' }[choice]);
        render();
      };
      bA.onclick = () => decide('approve'); bS.onclick = () => decide('redraft'); bR.onclick = () => decide('reject');
      return wrap;
    }

    async function render() {
      body.innerHTML = ''; body.appendChild(el('div', 'font-size:12px;opacity:.6', 'Loading…'));
      const d = await dcFetch();
      body.innerHTML = '';
      if (!d) { body.appendChild(el('div', 'font-size:13px;opacity:.7', 'Could not load decisions. Try again in a moment.')); return; }
      const pend = d.pending || [], rec = d.recent || [];
      dcSetBadge(pend.length);
      ttl.textContent = pend.length ? `Decisions waiting on you (${pend.length})` : 'Decisions waiting on you';
      body.appendChild(el('div', 'font-size:12px;opacity:.65', 'Cards from task rooms, P0 first. Edit anything, then Approve, Send back with notes, or Reject. Your decision goes straight back to the room; nothing is sent from here.'));
      if (!pend.length) body.appendChild(el('div', 'font-size:13px;padding:14px;border:1px dashed rgba(127,127,127,.4);border-radius:8px;opacity:.75', 'Nothing is waiting on you.'));
      pend.forEach(q => body.appendChild(cardEl(q, false)));
      if (rec.length) {
        const det = document.createElement('details'); det.style.cssText = 'margin-top:6px';
        const sm = document.createElement('summary'); sm.textContent = `Recently decided (${rec.length})`; sm.style.cssText = 'cursor:pointer;font-size:12px;opacity:.7';
        det.appendChild(sm); const lw = el('div', 'display:flex;flex-direction:column;gap:10px;margin-top:8px'); rec.forEach(q => lw.appendChild(cardEl(q, true))); det.appendChild(lw); body.appendChild(det);
      }
    }
    render();
  }
  setTimeout(() => {
    const b = document.getElementById('btn-decisions');
    if (b && !b.dataset.dcWired) { b.dataset.dcWired = '1'; b.addEventListener('click', (e) => { e.preventDefault(); if (window.bridgePanels) window.bridgePanels.toggle('decisions'); else openDecisions(); }); }   // [SIDE_PANELS_V1]
    dcRefreshBadge(); setInterval(dcRefreshBadge, 60000);
  }, 0);
  window.openDecisions = openDecisions;
  // [INBOX_DEFER_V1] used by the 📥 Inbox Triage page (inbox-triage.js) for its ⏰ Defer menu
  window.bridgeLoadTasks = function () { return loadTasks(); }; window.bridgeTaskUpdate = updateTaskFields; window.bridgeDeferTask = deferTask; window.bridgeScheduleTaskDate = scheduleTaskDate; window.bridgeBaDate = baDateStr;

  function openTaskDetails(t) {
    const base = `${API_BASE}/tasks/${encodeURIComponent(t.file)}`;
    const ov = document.createElement('div'); ov.className = 'task-confirm-overlay'; ov.style.zIndex = '100000';
    const box = document.createElement('div'); box.className = 'task-confirm task-details';
    box.style.cssText = 'max-width:720px;width:92%;max-height:88vh;display:flex;flex-direction:column;text-align:left;gap:12px';
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px';
    const ttl = document.createElement('div'); ttl.textContent = taskLabel(t) || t.file;   // [PROJECTS_V2]
    ttl.style.cssText = 'font-weight:600;font-size:14px;word-break:break-word';
    const x = document.createElement('button'); x.textContent = '✕'; x.className = 'tc-cancel'; x.style.flex = '0 0 auto';
    // Jump straight to this task's live room (autonomy per-task room = full
    // running context up to the last turn; falls back to any linked chat thread).
    const roomLink = document.createElement('a');
    roomLink.textContent = '↗ Live room';
    roomLink.style.cssText = 'flex:0 0 auto;font-size:12px;font-weight:600;color:var(--accent);cursor:pointer;text-decoration:none;white-space:nowrap';
    roomLink.title = "Open this task's live room (full running context)";
    roomLink.addEventListener('click', async (e) => {
      e.preventDefault(); e.stopPropagation();
      const label = roomLink.textContent; roomLink.textContent = '…';
      let sid = '';
      try {
        const d = await (await fetch(`${API_BASE}/sessions`, { cache: 'no-store' })).json();
        const list = (d && d.sessions) || [];
        const match = list.find(s => { const m = String(s.taskRoom || '').match(/^(?:task-)+(\d+)-/); return m && String(m[1]) === String(t.id); });
        sid = (match && match.id) || (t.session || '');
      } catch (_) {}
      roomLink.textContent = label;
      if (!sid) { showToast('No live room yet for this task', 'info'); return; }
      close();
      switchToSession(sid);
    });
    head.appendChild(ttl); head.appendChild(roomLink); head.appendChild(x);
    const bodyWrap = document.createElement('div');
    bodyWrap.style.cssText = 'overflow:auto;display:flex;flex-direction:column;gap:16px;flex:1 1 auto';
    box.appendChild(head); box.appendChild(bodyWrap); ov.appendChild(box); document.body.appendChild(ov);
    const close = () => { ov.remove(); document.removeEventListener('keydown', esc); };
    function esc(e){ if (e.key === 'Escape') close(); }
    x.addEventListener('click', close);
    ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
    document.addEventListener('keydown', esc);

    const el = (tag, css, txt) => { const n = document.createElement(tag); if (css) n.style.cssText = css; if (txt != null) n.textContent = txt; return n; };
    const secTitle = (s) => el('div', 'font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em;opacity:.7;margin-bottom:6px', s);
    const fmt = (s) => s ? String(s).replace('T', ' ').slice(0, 16) : '';
    async function jget(u){ const r = await fetch(u, { cache: 'no-store' }); return r.ok ? r.json() : null; }
    async function jsend(u, method, data){ const r = await fetch(u, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data || {}) }); return r.ok; }
    // [RUN_NOW_QUEUE_V1] Submit & Run feedback. POST only means "queued"; the real
    // outcome arrives from the status endpoint, so we poll a few times and report it.
    async function runNowKick(){
      let j = null;
      try {
        const r = await fetch(`${base}/run-now`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        j = await r.json();
      } catch (e) {}
      const st = j && j.state;
      if (st === 'queued' || st === 'already_queued') {
        showToast(st === 'queued' ? '\u2713 Answer saved \u2014 queued to run next' : '\u23f3 Already queued to run', 'info');
        runNowPoll(base, t.file);
      } else if (st === 'blocked') {
        const why = { not_armed: 'the autonomy loop is not armed', bad_file: 'bad task file', task_file_missing: 'task file missing' }[j.reason] || j.reason || 'unknown';
        showToast('\u26a0 Not queued: ' + why, 'error');
      } else {
        showToast('\u26a0 Could not queue the run', 'error');
      }
    }
    // [SUBMITRUN_FIX] Page-scoped (survives the modal auto-close on the last
    // question), deduped per task, two-phase timing: an ~8min cap while still only
    // queued, then a claim-anchored 1800+300s ceiling once running.
    async function runNowPoll(pollBase, taskFile){
      const guard = window.__runNowPolling || (window.__runNowPolling = new Set());
      if (guard.has(taskFile)) return;                 // a poller for this task already reports
      guard.add(taskFile);
      try {
        const QUEUE_CAP = Date.now() + 8 * 60000;      // overall cap while still only queued
        let runDeadline = null;                        // ceiling, anchored on first claimed/running
        let sawRunning = false;
        let wait = 3000;
        for (;;) {
          await new Promise(r => setTimeout(r, wait));
          wait = Math.min(wait + 5000, 30000);
          let s = null;
          try { s = await (await fetch(`${pollBase}/run-now/status`, { cache: 'no-store' })).json(); } catch (e) {}
          const nowMs = Date.now();
          if (s && s.found) {
            if ((s.state === 'claimed' || s.state === 'running') && runDeadline == null) runDeadline = nowMs + (1800 + 300) * 1000;
            if (s.state === 'running' && !sawRunning) {
              sawRunning = true;
              showToast('\u25b6 Running now on ' + ((s.entry && s.entry.account) || 'a spare account'), 'info');
            } else if (s.state === 'succeeded') {
              showToast('\u2713 Turn finished \u2014 open this task\u2019s live room to read it', 'info'); return;
            } else if (s.state === 'failed' || s.state === 'expired') {
              showToast('\u26a0 Run ' + s.state + ((s.result && s.result.reason) ? ': ' + s.result.reason : ''), 'error'); return;
            }
          }
          if (runDeadline != null) {
            if (nowMs > runDeadline) { showToast('\u23f3 Still running \u2014 check this task\u2019s live room for the result', 'info'); return; }
          } else if (nowMs > QUEUE_CAP) {
            showToast('\u23f3 Still queued \u2014 will run when a Claude account frees; check the task\u2019s live room', 'info'); return;
          }
        }
      } finally {
        guard.delete(taskFile);
      }
    }

    // [REQ_TASK_FIELDS_V1] Next step and Done-when, editable (both required: never blank).
    {
      const nsSec = el('div'); bodyWrap.appendChild(nsSec);
      nsSec.appendChild(secTitle('Next step and done when'));
      const icss = 'width:100%;box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:var(--bg-input,var(--bg-msg));color:var(--text);font:inherit;font-size:13px;margin:2px 0 8px';
      const lbl = (s) => el('div', 'font-size:12px;opacity:.7', s);
      const nIn = document.createElement('input'); nIn.style.cssText = icss; nIn.maxLength = 500; nIn.value = t.next_step || ''; nIn.className = 'td-next-step'; nIn.placeholder = 'The very next action';
      const dIn = document.createElement('input'); dIn.style.cssText = icss; dIn.maxLength = 500; dIn.value = t.done_when || ''; dIn.className = 'td-done-when'; dIn.placeholder = 'What finished looks like';
      nsSec.appendChild(lbl('Next step')); nsSec.appendChild(nIn);
      nsSec.appendChild(lbl('Done when')); nsSec.appendChild(dIn);
      const sv = document.createElement('button'); sv.textContent = 'Save'; sv.className = 'tc-ok td-steps-save'; sv.style.cssText = 'font-size:12px;padding:4px 12px';
      sv.addEventListener('click', async () => {
        const nv = nIn.value.trim(), dv = dIn.value.trim();
        if (!nv || !dv) { showToast('Next step and done-when are both required', 'error'); return; }
        const f = {}; if (nv !== (t.next_step || '')) f.next_step = nv; if (dv !== (t.done_when || '')) f.done_when = dv;
        if (!Object.keys(f).length) { showToast('No changes', 'info'); return; }
        sv.disabled = true;
        if (await updateTaskFields(t.file, f)) { Object.assign(t, f); showToast('Saved', 'info'); }
        sv.disabled = false;
      });
      nsSec.appendChild(sv);
    }

    // Questions  [TASK_QUESTIONS_UI_V1] — agent asks, Peter answers, in place.
    const qSec = el('div'); bodyWrap.appendChild(qSec);
    function qAnswerBox(row, q){
      if (row.querySelector('.q-answerbox')) return;
      const box = el('div', 'display:flex;gap:6px;margin-top:8px'); box.className = 'q-answerbox';
      const ta = el('textarea', 'flex:1 1 auto;font-family:inherit;font-size:13px;line-height:1.4;padding:8px 10px;min-height:96px;resize:vertical'); ta.placeholder = 'Type your answer…'; if (q.answer) ta.value = q.answer;
      const btn = el('button', 'flex:0 0 auto', 'Submit'); btn.className = 'tc-ok';
      const btnRun = el('button', 'flex:0 0 auto', 'Submit & Run'); btnRun.className = 'q-run'; btnRun.title = 'Save the answer and run this task now if any Claude quota is free';
      const btnApprove = el('button', 'flex:0 0 auto', 'Approve'); btnApprove.className = 'q-approve'; btnApprove.title = 'Approve: submits the exact word APPROVE (what the autonomy broker needs) without running now';
      const btnApproveRun = el('button', 'flex:0 0 auto', 'Approve & Run'); btnApproveRun.className = 'q-approve q-approve-run'; btnApproveRun.title = 'Approve the proposed procedure (submits APPROVE) and run it immediately';
      const submit = async (opts) => {
        opts = opts || {};
        const v = opts.approve ? 'APPROVE' : ta.value.trim();
        if (!v) { showToast('Type an answer before submitting', 'error'); try { ta.focus(); } catch (e) {} return; }
        btn.disabled = btnRun.disabled = btnApprove.disabled = btnApproveRun.disabled = true;
        let _saved = false;
        try { _saved = await jsend(`${base}/questions/${q.id}`, 'PATCH', { answer: v }); } catch (e) {}
        if (!_saved) { btn.disabled = btnRun.disabled = btnApprove.disabled = btnApproveRun.disabled = false; showToast('\u26a0 Could not save your answer \u2014 nothing was run. Try again.', 'error'); return; }
        // Reflect the answer on the row dot at once (don't wait for the list poll), then close.
        if (q.status !== 'answered') {
          const o = Math.max(0, (Number(t.open_questions) || 0) - 1);
          const a = (Number(t.answered_questions) || 0) + 1;
          t.open_questions = String(o); t.answered_questions = String(a);
          try {
            const sel = (window.CSS && CSS.escape) ? CSS.escape(t.file) : t.file;
            const live = document.querySelector('.task-status-dot[data-qfile="' + sel + '"]');
            if (live) {
              live.className = 'task-status-dot ' + (o > 0 ? 'q-pending' : 'q-answered');
              live.title = o > 0 ? (o === 1 ? 'A question is awaiting your answer' : (o + ' questions awaiting your answer')) : 'Your question has been answered';
            }
          } catch (e) {}
        }
        // [RUN_NOW_V1] kick an immediate autonomy turn on this task (server-side
        // no-op if no account has spare quota or the loop is not armed).
        if (opts.approve && t.status === 'planned') { try { await jsend(`${API_BASE}/tasks/${encodeURIComponent(t.file)}/status`, 'POST', { status: 'approved' }); } catch (e) {} }
        // [GSD_ANSWER_RESUME_V1] Resume the room that asked this, immediately: inject the
        // answer and start the turn now (spinner), instead of waiting on a 2-min cron.
        const _rk = String(q.asked_by || '').replace(/^room:/, '').trim();
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(_rk)) {
          try {
            const _rr = await (await fetch(`${API_BASE}/room/answer-resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: _rk, answer: v }) })).json();
            if (_rr && _rr.ran) {
              try { _roomMonitorStatus[_rk] = { status: 'working', task_file: (t && t.file) || '', idle_min: -1, detail: 'processing your answer' }; _updateRoomDots(); } catch (e) {}
              showToast('\u25b6 Answer sent \u2014 the room is working on it now', 'info');
            }
            else if (_rr && _rr.busy) showToast('\u2713 Answer saved \u2014 the room is mid-turn; it will pick it up', 'info');
            else showToast('\u2713 Answer saved', 'info');
          } catch (e) { showToast('\u2713 Answer saved (could not auto-resume the room)', 'info'); }
        }
        // Several questions can be pending at once — refresh the list in place and keep
        // the modal open until every one is answered; only auto-close on the last.
        await renderQuestions();
        if (!qSec.querySelector('.q-answerbox')) close();
      };
      btn.onclick = () => submit();
      btnRun.onclick = () => submit({ run: true });
      btnApprove.onclick = () => submit({ approve: true });
      btnApproveRun.onclick = () => submit({ approve: true, run: true });
      const btnCol = el('div', 'display:grid;grid-template-columns:1fr 1fr;gap:6px;flex:0 0 auto;align-content:start');
      btnCol.appendChild(btn); btnCol.appendChild(btnRun);
      // Only offer Approve when the question is an approval request — the broker
      // always includes the literal token APPROVE (e.g. "Reply APPROVE to run").
      if (/\bapprove\b/i.test(q.question || '')) { btnCol.appendChild(btnApprove); btnCol.appendChild(btnApproveRun); }
      box.appendChild(ta); box.appendChild(btnCol); row.appendChild(box);
    }
    async function renderQuestions(){
      qSec.innerHTML = ''; qSec.appendChild(secTitle('Questions'));
      const data = await jget(`${base}/questions`); const list = (data && data.questions) || [];
      if (!list.length){ qSec.appendChild(el('div', 'font-size:12px;opacity:.5', 'No questions on this task.')); return; }
      const lw = el('div', 'display:flex;flex-direction:column;gap:8px'); qSec.appendChild(lw);
      list.forEach(q => {
        const answered = q.status === 'answered';
        const row = el('div', `font-size:13px;border-radius:6px;padding:8px 10px;border:1px solid ${answered ? 'rgba(80,200,120,.30)' : 'rgba(255,180,60,.45)'};background:${answered ? 'rgba(80,200,120,.08)' : 'rgba(255,180,60,.10)'}`);
        const top = el('div', 'display:flex;gap:8px;align-items:flex-start');
        const qtext = el('div', 'flex:1 1 auto;white-space:pre-wrap;word-break:break-word', q.question);
        const del = el('button', 'flex:0 0 auto;background:none;border:none;color:inherit;opacity:.4;cursor:pointer;font-size:15px', '×');
        del.onclick = async () => { if (confirm('Delete this question?') && await jsend(`${base}/questions/${q.id}`, 'DELETE')) renderQuestions(); };
        top.appendChild(qtext); top.appendChild(del); row.appendChild(top);
        row.appendChild(el('div', 'font-size:11px;opacity:.5;margin-top:3px', `${q.asked_by || 'agent'} asked · ${fmt(q.created_at)}`));
        if (answered){
          row.appendChild(el('div', 'margin-top:6px;padding:6px 8px;border-radius:5px;background:rgba(255,255,255,.05);white-space:pre-wrap;word-break:break-word', q.answer));
          row.appendChild(el('div', 'font-size:11px;opacity:.5;margin-top:3px', `answered ${fmt(q.answered_at)}`));
          const edit = el('button', 'margin-top:6px', 'Edit answer'); edit.className = 'tc-cancel';
          edit.onclick = () => qAnswerBox(row, q); row.appendChild(edit);
        } else if (q.kind === 'decision') {   // [DECISION_CARDS_V1] cards are decided in the Decisions queue
          const go = el('button', 'margin-top:6px', 'Open in Decisions'); go.className = 'tc-ok';
          go.onclick = () => { close(); try { openDecisions(); } catch (e) {} }; row.appendChild(go);
        } else {
          qAnswerBox(row, q);
        }
        lw.appendChild(row);
      });
    }

    // Objectives
    const objSec = el('div'); bodyWrap.appendChild(objSec);
    async function renderObjectives(){
      objSec.innerHTML = ''; objSec.appendChild(secTitle('Intermediate objective'));
      const data = await jget(`${base}/objectives`); const list = (data && data.objectives) || [];
      const current = list.filter(o => o.status === 'current').slice(-1)[0];
      const cur = el('div', 'font-size:13px;padding:8px 10px;border-radius:6px;background:rgba(80,160,255,.10);border:1px solid rgba(80,160,255,.25);white-space:pre-wrap;word-break:break-word');
      cur.textContent = current ? current.body : '(no intermediate objective set)';
      if (!current) cur.style.opacity = '.6';
      objSec.appendChild(cur);
      const form = el('div', 'display:flex;gap:6px;margin-top:6px');
      const inp = el('input', 'flex:1 1 auto;font-size:13px;padding:6px 8px'); inp.placeholder = 'Set a new intermediate objective…';
      const btn = el('button', 'flex:0 0 auto', 'Set'); btn.className = 'tc-ok';
      btn.onclick = async () => { const v = inp.value.trim(); if (!v) return; if (await jsend(`${base}/objectives`, 'POST', { body: v })) renderObjectives(); };
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') btn.click(); });
      form.appendChild(inp); form.appendChild(btn); objSec.appendChild(form);
      const past = list.filter(o => o.status !== 'current');
      if (past.length){
        const h = el('div', 'font-size:11px;opacity:.6;margin-top:8px;cursor:pointer', '▸ History (' + past.length + ')');
        const ul = el('div', 'display:none;flex-direction:column;gap:4px;margin-top:4px');
        h.onclick = () => { const open = ul.style.display !== 'none'; ul.style.display = open ? 'none' : 'flex'; h.textContent = (open ? '▸' : '▾') + ' History (' + past.length + ')'; };
        past.slice().reverse().forEach(o => { const r = el('div', 'font-size:12px;padding:4px 8px;border-left:2px solid rgba(255,255,255,.15);white-space:pre-wrap;word-break:break-word'); r.textContent = `[${o.status}${o.achieved_at ? ' ' + fmt(o.achieved_at) : ''}] ${o.body}`; ul.appendChild(r); });
        objSec.appendChild(h); objSec.appendChild(ul);
      }
    }

    // Conference rooms  [TASK_ROOMS_UI_V1] — ordered, multi-valued, each a live link.
    const roomSec = el('div'); bodyWrap.appendChild(roomSec);
    function parseRoomKey(raw){
      raw = String(raw || '').trim();
      const m = raw.match(/[?#&]room=([A-Za-z0-9_-]+)/);
      return m ? m[1] : raw;
    }
    async function renderRooms(){
      roomSec.innerHTML = ''; roomSec.appendChild(secTitle('Conference rooms'));
      const data = await jget(`${base}/rooms`); const list = (data && data.rooms) || [];
      if (list.length){
        const lw = el('div', 'display:flex;flex-direction:column;gap:6px;margin-bottom:8px'); roomSec.appendChild(lw);
        list.forEach((rm, i) => {
          const row = el('div', 'display:flex;gap:8px;align-items:center;font-size:13px;padding:6px 8px;border-radius:6px;background:rgba(255,255,255,.04)');
          const num = el('div', 'flex:0 0 auto;font-size:11px;opacity:.5;width:16px', String(i + 1));
          const a = el('a', 'flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-decoration:none;color:#ffffff', roomLinkLabel(rm, t));
          a.href = buildShareUrl(rm.room_key); a.target = '_blank'; a.rel = 'noopener'; a.title = 'Open this room in a new tab';
          const del = el('button', 'flex:0 0 auto;background:none;border:none;color:inherit;opacity:.4;cursor:pointer;font-size:15px', '\u00d7');
          del.onclick = async () => { if (await jsend(`${base}/rooms/${rm.rid}`, 'DELETE')) { renderRooms(); loadTasks(); } };
          row.appendChild(num); row.appendChild(a); row.appendChild(del); lw.appendChild(row);
        });
      } else {
        roomSec.appendChild(el('div', 'font-size:12px;opacity:.5;margin-bottom:8px', 'No conference rooms linked yet.'));
      }
      const form = el('div', 'display:flex;gap:6px;flex-wrap:wrap');
      const key = el('input', 'flex:2 1 180px;font-size:13px;padding:6px 8px'); key.placeholder = 'Paste a room link or key\u2026';
      const lbl = el('input', 'flex:1 1 120px;font-size:13px;padding:6px 8px'); lbl.placeholder = 'Label (optional)';
      const add = el('button', 'flex:0 0 auto', 'Link'); add.className = 'tc-ok';
      const addRoom = async (rawKey, label) => {
        const rk = parseRoomKey(rawKey);
        if (!rk) return;
        if (rk.startsWith('draft-')) { showToast('That room was never started \u2014 open it and send a message first', 'info'); return; }
        if (await jsend(`${base}/rooms`, 'POST', { room_key: rk, label: label || '' })) { key.value = ''; lbl.value = ''; renderRooms(); loadTasks(); }
        else showToast('Could not link that room (invalid or unshareable key)', 'error');
      };
      add.onclick = () => addRoom(key.value, lbl.value);
      key.addEventListener('keydown', e => { if (e.key === 'Enter') add.click(); });
      form.appendChild(key); form.appendChild(lbl); form.appendChild(add);
      // One-click: link the room currently open in this browser (non-draft only).
      const cur = currentRoomId;
      if (cur && !String(cur).startsWith('draft-')){
        const curBtn = el('button', 'flex:0 0 auto', '\uFF0B Link current room'); curBtn.className = 'tc-cancel';
        curBtn.title = 'Link the conference room currently open in this tab';
        curBtn.onclick = () => addRoom(cur, '');
        form.appendChild(curBtn);
      }
      roomSec.appendChild(form);
      // Picker: link ANY existing room by name (no key hunting). [TASK_ROOMS_PICKER_V1]
      try {
        const sd = await (await fetch(`${API_BASE}/sessions`, { cache: 'no-store' })).json();
        const sess = ((sd && sd.sessions) || []).filter(s => s.id && !String(s.id).startsWith('draft-'));
        if (sess.length){
          const linked = new Set(list.map(rm => String(rm.room_key)));
          const pickRow = el('div', 'display:flex;gap:6px;margin-top:6px;align-items:center');
          const sel = el('select', 'flex:1 1 auto;font-size:13px;padding:6px 8px');
          const ph = el('option', '', '\u2026 or pick an existing room to link'); ph.value = ''; sel.appendChild(ph);
          sess.forEach(s => {
            const nm = sessionNameById[s.id] || s.name || s.preview || s.id;
            const o = el('option', '', (linked.has(String(s.id)) ? '\u2713 ' : '') + nm); o.value = s.id; sel.appendChild(o);
          });
          const go = el('button', 'flex:0 0 auto', 'Link'); go.className = 'tc-ok';
          go.onclick = () => { const id = sel.value; if (!id) return; const nm = sel.options[sel.selectedIndex].textContent.replace(/^\u2713 /, ''); addRoom(id, nm); };
          pickRow.appendChild(sel); pickRow.appendChild(go); roomSec.appendChild(pickRow);
        }
      } catch(_){}
    }

    // Progress
    const progSec = el('div'); bodyWrap.appendChild(progSec);
    async function renderProgress(){
      progSec.innerHTML = ''; progSec.appendChild(secTitle('Progress'));
      const form = el('div', 'display:flex;gap:6px;margin-bottom:8px');
      const ta = el('textarea', 'flex:1 1 auto;font-size:13px;padding:6px 8px;min-height:38px;resize:vertical'); ta.placeholder = 'Add a dated progress note…';
      const btn = el('button', 'flex:0 0 auto', 'Add'); btn.className = 'tc-ok';
      btn.onclick = async () => { const v = ta.value.trim(); if (!v) return; if (await jsend(`${base}/progress`, 'POST', { body: v, author: 'peter' })) renderProgress(); };
      form.appendChild(ta); form.appendChild(btn); progSec.appendChild(form);
      const data = await jget(`${base}/progress`); const list = (data && data.entries) || [];
      if (!list.length){ progSec.appendChild(el('div', 'font-size:12px;opacity:.5', 'No progress entries yet.')); return; }
      const feed = el('div', 'display:flex;flex-direction:column;gap:6px'); progSec.appendChild(feed);
      list.forEach(p => {
        const row = el('div', 'font-size:13px;padding:6px 8px;border-radius:6px;background:rgba(255,255,255,.04);display:flex;gap:8px;align-items:flex-start');
        const meta = el('div', 'font-size:11px;opacity:.55;white-space:nowrap;flex:0 0 auto', `${fmt(p.created_at)} · ${p.author || ''}`);
        const b = el('div', 'flex:1 1 auto;white-space:pre-wrap;word-break:break-word', p.body);
        const del = el('button', 'flex:0 0 auto;background:none;border:none;color:inherit;opacity:.4;cursor:pointer;font-size:15px', '×');
        del.onclick = async () => { if (await jsend(`${base}/progress/${p.id}`, 'DELETE')) renderProgress(); };
        row.appendChild(meta); row.appendChild(b); row.appendChild(del); feed.appendChild(row);
      });
    }

    // Emails
    const mailSec = el('div'); bodyWrap.appendChild(mailSec);
    async function renderEmails(){
      mailSec.innerHTML = ''; mailSec.appendChild(secTitle('Related emails & drafts'));
      const addBtn = el('button', 'margin-bottom:8px', '＋ Add email / draft'); addBtn.className = 'tc-cancel';
      mailSec.appendChild(addBtn);
      const fw = el('div', 'display:none;flex-direction:column;gap:6px;margin-bottom:10px;padding:8px;border:1px solid rgba(255,255,255,.12);border-radius:6px');
      const mk = (ph) => { const i = el('input', 'font-size:13px;padding:5px 8px'); i.placeholder = ph; return i; };
      const dir = el('select', 'font-size:13px;padding:5px 8px'); ['received', 'draft'].forEach(d => { const o = document.createElement('option'); o.value = d; o.textContent = d; dir.appendChild(o); });
      const src = mk('Inbox / source (e.g. gmail-castle, outlook-adlux)'); const fn = mk('From name'); const fa = mk('From email');
      const to = mk('To (for drafts / context)'); const subj = mk('Subject'); const date = mk('Date & time (e.g. 2026-07-15 09:30)'); const link = mk('Permalink (optional)');
      const bta = el('textarea', 'font-size:13px;padding:6px 8px;min-height:70px;resize:vertical'); bta.placeholder = 'Email body (stored — reusable as a prepared draft)';
      const save = el('button', null, 'Save'); save.className = 'tc-ok';
      [dir, src, fn, fa, to, subj, date, link, bta, save].forEach(n => fw.appendChild(n));
      mailSec.appendChild(fw);
      addBtn.onclick = () => { fw.style.display = fw.style.display === 'none' ? 'flex' : 'none'; };
      save.onclick = async () => { if (await jsend(`${base}/emails`, 'POST', { direction: dir.value, source: src.value, from_name: fn.value, from_addr: fa.value, to_addr: to.value, subject: subj.value, email_date: date.value, permalink: link.value, body: bta.value, match_confidence: 'confirmed', match_method: 'task_panel' })) renderEmails(); };   // [EMAIL_ROUTE_V1] Peter added it by hand = confirmed match
      const data = await jget(`${base}/emails`); const list = (data && data.emails) || [];
      if (!list.length){ mailSec.appendChild(el('div', 'font-size:12px;opacity:.5', 'No related emails yet.')); return; }
      const lw = el('div', 'display:flex;flex-direction:column;gap:6px'); mailSec.appendChild(lw);
      list.forEach(m => {
        const row = el('div', 'font-size:13px;border-radius:6px;background:rgba(255,255,255,.04);padding:8px 10px');
        const top = el('div', 'display:flex;gap:8px;align-items:center;cursor:pointer');
        const badge = el('span', `flex:0 0 auto;font-size:10px;padding:1px 6px;border-radius:4px;background:${m.direction === 'draft' ? 'rgba(255,200,60,.20)' : 'rgba(80,200,120,.18)'}`, m.direction);
        const line = el('div', 'flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', `${m.subject || '(no subject)'} — ${m.from_name || m.from_addr || ''}`);
        const dt = el('div', 'flex:0 0 auto;font-size:11px;opacity:.55', fmt(m.email_date));
        const del = el('button', 'flex:0 0 auto;background:none;border:none;color:inherit;opacity:.4;cursor:pointer;font-size:15px', '×');
        del.onclick = async (e) => { e.stopPropagation(); if (await jsend(`${base}/emails/${m.id}`, 'DELETE')) renderEmails(); };
        top.appendChild(badge); top.appendChild(line);
        // [EMAIL_ROUTE_V1] room-routing status of a received email
        if (m.route && m.route.status) {
          const RL = { delivered: '↪ room woken', queued: '⏳ queued for room', delivering: '⏳ delivering', no_room: '⏳ waiting: no room', low_confidence: '? unsure match', uncertain: '⚠ check room', failed: '⚠ not delivered', self: '↪ room recorded it', disabled: 'routing off' };
          const rb = el('span', 'flex:0 0 auto;font-size:10px;padding:1px 6px;border-radius:4px;background:rgba(120,150,255,.18)', RL[m.route.status] || m.route.status);
          rb.title = (m.route.reason || '') + (m.route.room_key ? ' · room ' + m.route.room_key : '');
          top.appendChild(rb);
        }
        top.appendChild(dt); top.appendChild(del);
        const detail = el('div', 'display:none;margin-top:8px;font-size:12px;border-top:1px solid rgba(255,255,255,.1);padding-top:8px');
        detail.appendChild(el('div', 'opacity:.6;margin-bottom:6px;word-break:break-word', `${m.source ? ('[' + m.source + '] ') : ''}${m.from_name || ''} <${m.from_addr || ''}>${m.to_addr ? (' → ' + m.to_addr) : ''}`));
        if (m.permalink){ const a = el('a', 'display:inline-block;margin-bottom:6px;font-size:12px', 'Open original'); a.href = m.permalink; a.target = '_blank'; detail.appendChild(a); }
        detail.appendChild(el('pre', 'white-space:pre-wrap;word-break:break-word;margin:0;font-family:inherit', m.body || '(no body stored)'));
        top.addEventListener('click', () => { detail.style.display = detail.style.display === 'none' ? 'block' : 'none'; });
        row.appendChild(top); row.appendChild(detail); lw.appendChild(row);
      });
    }

    // Images  [TASK_IMAGES_UI_V1]
    const imgSec = el('div'); bodyWrap.appendChild(imgSec);
    async function uploadImageFile(f){
      if (!f || !/^image\//.test(f.type)) return;
      if (f.size > 8 * 1024 * 1024){ alert('Image exceeds 8 MB.'); return; }
      const dataUrl = await new Promise((res, rej) => { const rd = new FileReader(); rd.onload = () => res(rd.result); rd.onerror = rej; rd.readAsDataURL(f); });
      if (await jsend(`${base}/images`, 'POST', { data_url: dataUrl, filename: f.name || '' })) renderImages();
      else alert('Upload failed (image too large for the proxy, or server error).');
    }
    async function renderImages(){
      imgSec.innerHTML = ''; imgSec.appendChild(secTitle('Images'));
      const bar = el('div', 'display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap');
      const pick = el('button', null, '＋ Attach image'); pick.className = 'tc-cancel';
      const fileInp = el('input'); fileInp.type = 'file'; fileInp.accept = 'image/*'; fileInp.style.display = 'none';
      pick.onclick = () => fileInp.click();
      fileInp.onchange = () => { const f = fileInp.files && fileInp.files[0]; fileInp.value = ''; uploadImageFile(f); };
      const hint = el('div', 'font-size:11px;opacity:.5', 'or paste a screenshot (Ctrl/⌘-V)');
      bar.appendChild(pick); bar.appendChild(fileInp); bar.appendChild(hint); imgSec.appendChild(bar);

      const data = await jget(`${base}/images`); const list = (data && data.images) || [];
      if (!list.length){ imgSec.appendChild(el('div', 'font-size:12px;opacity:.5', 'No images attached yet.')); return; }
      const grid = el('div', 'display:flex;flex-wrap:wrap;gap:10px'); imgSec.appendChild(grid);
      list.forEach(im => {
        const cell = el('div', 'position:relative;width:120px;border-radius:6px;overflow:hidden;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.1)');
        const thumb = el('div', 'width:120px;height:90px;display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:11px;opacity:.5');
        thumb.textContent = '…';
        const cap = el('div', 'font-size:11px;padding:4px 6px;opacity:.75;word-break:break-word', im.caption || im.filename || '');
        const del = el('button', 'position:absolute;top:2px;right:2px;background:rgba(0,0,0,.55);border:none;color:#fff;border-radius:4px;cursor:pointer;font-size:14px;line-height:1;padding:1px 5px', '×');
        del.onclick = async (e) => { e.stopPropagation(); if (await jsend(`${base}/images/${im.id}`, 'DELETE')) renderImages(); };
        cell.appendChild(thumb); cell.appendChild(cap); cell.appendChild(del); grid.appendChild(cell);
        // Lazily fetch the data URL (kept out of the list payload).
        jget(`${base}/images/${im.id}`).then(full => {
          if (!full || !full.data_url) { thumb.textContent = '⚠'; return; }
          thumb.innerHTML = ''; thumb.style.opacity = '1';
          const img = el('img', 'max-width:100%;max-height:90px;object-fit:contain;display:block'); img.src = full.data_url;
          thumb.appendChild(img);
          thumb.onclick = () => {
            const lb = el('div', 'position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:100001;display:flex;align-items:center;justify-content:center;cursor:zoom-out');
            const big = el('img', 'max-width:94vw;max-height:94vh;object-fit:contain'); big.src = full.data_url;
            lb.appendChild(big); lb.onclick = () => lb.remove(); document.body.appendChild(lb);
          };
        });
      });
    }
    // Paste-to-attach: grab image blobs pasted anywhere in the open panel.
    ov.addEventListener('paste', (e) => {
      const items = (e.clipboardData && e.clipboardData.items) || [];
      for (const it of items){ if (it.type && it.type.indexOf('image') === 0){ const f = it.getAsFile(); if (f) { e.preventDefault(); uploadImageFile(f); } } }
    });

    renderQuestions(); renderObjectives(); renderRooms(); renderProgress(); renderEmails(); renderImages();
  }

  // ── Read-only view of a task's raw .md (incl. Loop Log). [TASKFILE_VIEWER_V1] ──
  async function viewTaskFile(t) {
    const ov = document.createElement('div'); ov.className = 'task-confirm-overlay';
    const box = document.createElement('div'); box.className = 'task-confirm';
    box.style.maxWidth='760px'; box.style.width='90%'; box.style.maxHeight='85vh';
    box.style.display='flex'; box.style.flexDirection='column'; box.style.textAlign='left';
    const head = document.createElement('div');
    head.style.cssText='display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px';
    const ttl = document.createElement('div'); ttl.textContent = t.file || (t.title||'task');
    ttl.style.cssText='font-weight:600;font-size:13px;word-break:break-all';
    const x = document.createElement('button'); x.textContent='✕'; x.className='tc-cancel'; x.style.flex='0 0 auto';
    head.appendChild(ttl); head.appendChild(x);
    const pre = document.createElement('pre');
    pre.style.cssText='white-space:pre-wrap;word-break:break-word;overflow:auto;margin:0;flex:1 1 auto;font-size:12px;line-height:1.45;font-family:ui-monospace,Menlo,Consolas,monospace';
    pre.textContent='Loading…';
    box.appendChild(head); box.appendChild(pre); ov.appendChild(box); document.body.appendChild(ov);
    const close = () => { ov.remove(); document.removeEventListener('keydown', esc); };
    function esc(e){ if(e.key==='Escape') close(); }
    x.addEventListener('click', close);
    ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
    document.addEventListener('keydown', esc);
    if (!t.file) { pre.textContent='This task has no .md file on disk yet.'; return; }
    try {
      const res = await fetch(`${API_BASE}/taskfile/${encodeURIComponent(t.file)}`, { cache: 'no-store' });
      pre.textContent = res.ok ? await res.text() : `Could not load file (${res.status}).`;
    } catch (e) { pre.textContent = 'Error: ' + (e && e.message); }
  }

  // ── Confirm dialog (returns a Promise<boolean>) ──
  function confirmDialog(message, okLabel) {
    return new Promise((resolve) => {
      const ov = document.createElement('div'); ov.className = 'task-confirm-overlay';
      const box = document.createElement('div'); box.className = 'task-confirm';
      const msg = document.createElement('div'); msg.className = 'task-confirm-msg'; msg.textContent = message;
      const btns = document.createElement('div'); btns.className = 'task-confirm-btns';
      const cancel = document.createElement('button'); cancel.className = 'tc-cancel'; cancel.textContent = 'Cancel';
      const ok = document.createElement('button'); ok.className = 'tc-ok'; ok.textContent = okLabel || 'Delete';
      const done = v => { ov.remove(); resolve(v); };
      cancel.addEventListener('click', () => done(false));
      ok.addEventListener('click', () => done(true));
      ov.addEventListener('click', (e) => { if (e.target === ov) done(false); });
      btns.appendChild(cancel); btns.appendChild(ok);
      box.appendChild(msg); box.appendChild(btns); ov.appendChild(box);
      document.body.appendChild(ov);
    });
  }

  // ── [TASK_MERGE_V1] Merge one task into another  +  [TASK_DUPCHECK_V1] create-time duplicate prompt ──
  // Backed by Laravel: POST /tasks/{file}/merge {into, dry_run}, POST /tasks/{file}/absorb,
  // POST /tasks/dup-check, POST /tasks {linkTo}. All DOM is built with textContent (no HTML injection).
  function _tmEl(tag, css, text) { const e = document.createElement(tag); if (css) e.style.cssText = css; if (text != null) e.textContent = text; return e; }
  function _tmBtn(label, cls, fn) {
    const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = label;
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); }); return b;
  }
  function _tmPri(p) { return (p === '' || p == null) ? '' : ' · P' + p; }
  function _tmOverlay(onClose) {
    const ov = document.createElement('div'); ov.className = 'task-confirm-overlay'; ov.style.zIndex = '100003';
    const box = document.createElement('div'); box.className = 'task-confirm'; box.style.maxWidth = '540px';
    box.addEventListener('click', (e) => e.stopPropagation());
    ov.appendChild(box); document.body.appendChild(ov);
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(false); } };
    const close = (v) => { document.removeEventListener('keydown', onKey, true); ov.remove(); if (onClose) onClose(v); };
    ov.addEventListener('click', (e) => { if (e.target === ov) close(false); });
    document.addEventListener('keydown', onKey, true);
    return { ov, box, close };
  }
  async function _tmDupCheck(title, description, exclude) {
    try {
      const r = await fetch(API_BASE + '/tasks/dup-check', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title || '', description: description || '', exclude: exclude || '' }) });
      if (!r.ok) return [];
      const j = await r.json();
      return Array.isArray(j.matches) ? j.matches : [];
    } catch (e) { return []; }
  }
  const _TM_ROW = 'display:flex;align-items:center;gap:8px;padding:8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;background:var(--bg-msg)';
  const _TM_SMALL = 'font-size:11px;color:var(--text-dim);line-height:1.4';
  const _TM_BTN = 'border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;font-family:inherit;border:1px solid var(--border);white-space:nowrap';

  // Ask before creating a task that looks like an existing OPEN one.
  // Resolves {action:'create'|'link'|'merge'|'cancel', match}.
  async function ccbDupGate(title, description) {
    const matches = await _tmDupCheck(title, description, '');
    if (!matches.length) return { action: 'create' };
    return new Promise((resolve) => {
      let decided = null;
      const ui = _tmOverlay(() => resolve(decided || { action: 'cancel' }));
      const pick = (d) => { decided = d; ui.close(true); };
      const top = matches[0];
      ui.box.appendChild(_tmEl('div', 'font-size:15px;font-weight:600;color:var(--text);margin-bottom:4px', 'Looks like #' + top.id));
      ui.box.appendChild(_tmEl('div', 'font-size:12px;color:var(--text-dim);margin-bottom:12px;line-height:1.45',
        '“' + title + '” may already be an open task. Merge adds your title and description to the existing task instead of creating a new one. Link creates the new task and marks the two as related.'));
      for (const m of matches) {
        const row = _tmEl('div', _TM_ROW);
        const info = _tmEl('div', 'flex:1;min-width:0');
        info.appendChild(_tmEl('div', 'font-size:13px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap', '#' + m.id + ' ' + m.title));
        info.appendChild(_tmEl('div', _TM_SMALL, (m.status || 'new') + _tmPri(m.priority) + (m.area ? ' · ' + m.area : '') + ' · ' + Math.round((m.score || 0) * 100) + '% match'));
        row.appendChild(info);
        const mb = _tmBtn('Merge into #' + m.id, '', () => pick({ action: 'merge', match: m }));
        mb.style.cssText = _TM_BTN + ';background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600';
        const lb = _tmBtn('Link', '', () => pick({ action: 'link', match: m }));
        lb.style.cssText = _TM_BTN + ';background:none;color:var(--text)';
        row.appendChild(mb); row.appendChild(lb);
        ui.box.appendChild(row);
      }
      const btns = _tmEl('div'); btns.className = 'task-confirm-btns'; btns.style.marginTop = '12px';
      btns.appendChild(_tmBtn('Cancel', 'tc-cancel', () => pick({ action: 'cancel' })));
      const ca = _tmBtn('Create anyway', 'tc-cancel', () => pick({ action: 'create' }));
      ca.style.color = 'var(--text)';
      btns.appendChild(ca);
      ui.box.appendChild(btns);
    });
  }

  // [REQ_TASK_FIELDS_V1] #910: a new task needs priority, area, next step and done-when.
  // Whatever the create form did not collect is asked for here, in one small dialog with
  // required inputs, before anything is saved. Resolves to the completed payload, or null
  // when Peter cancels. Exposed for projects.js.
  const _RTF_KEYS = ['priority', 'area', 'next_step', 'done_when'];
  function ccbRequireTaskFields(payload) {
    payload = Object.assign({}, payload || {});
    const has = (k) => payload[k] !== undefined && payload[k] !== null && String(payload[k]).trim() !== '';
    if (_RTF_KEYS.every(has)) return Promise.resolve(payload);
    return new Promise((resolve) => {
      let result = null;
      const ui = _tmOverlay(() => resolve(result));
      const box = ui.box; box.classList.add('rtf-box');
      box.appendChild(_tmEl('div', 'font-size:15px;font-weight:600;color:var(--text);margin-bottom:2px', 'New task: ' + (payload.title || '')));
      box.appendChild(_tmEl('div', _TM_SMALL + ';margin-bottom:10px', 'Every task needs these four before it is saved.'));
      const lab = (txt) => _tmEl('label', 'display:block;font-size:12px;color:var(--text-dim);margin:8px 0 3px', txt);
      const inpCss = 'width:100%;box-sizing:border-box;padding:7px 9px;border-radius:6px;border:1px solid var(--border);background:var(--bg-input,var(--bg-msg));color:var(--text);font:inherit;font-size:13px';
      const row = _tmEl('div', 'display:flex;gap:10px');
      const c1 = _tmEl('div', 'flex:0 0 130px'), c2 = _tmEl('div', 'flex:1 1 auto;min-width:0');
      c1.appendChild(lab('Priority'));
      const pri = document.createElement('select'); pri.required = true; pri.style.cssText = inpCss; pri.id = 'rtf-priority';
      [['', 'Choose…'], ['0', 'P0 urgent'], ['1', 'P1 high'], ['2', 'P2 normal'], ['3', 'P3 low']].forEach(([v, l]) => { const o = document.createElement('option'); o.value = v; o.textContent = l; pri.appendChild(o); });
      pri.value = has('priority') ? String(payload.priority) : '';
      c1.appendChild(pri);
      c2.appendChild(lab('Area'));
      const area = document.createElement('input'); area.required = true; area.style.cssText = inpCss; area.id = 'rtf-area'; area.placeholder = 'e.g. Adlux';
      const dl = document.createElement('datalist'); dl.id = 'rtf-area-list';
      let areas = []; try { areas = Array.from(new Set((lastTasks || []).map(t => String(t.area || '').trim()).filter(Boolean))).sort(); } catch (e) {}
      areas.forEach(a => { const o = document.createElement('option'); o.value = a; dl.appendChild(o); });
      area.setAttribute('list', dl.id); area.value = has('area') ? String(payload.area) : '';
      c2.appendChild(area); c2.appendChild(dl);
      row.appendChild(c1); row.appendChild(c2); box.appendChild(row);
      box.appendChild(lab('Next step'));
      const next = document.createElement('input'); next.required = true; next.style.cssText = inpCss; next.id = 'rtf-next'; next.maxLength = 500;
      next.placeholder = 'The very next action, e.g. Email Kerry for a quote'; next.value = has('next_step') ? String(payload.next_step) : '';
      box.appendChild(next);
      box.appendChild(lab('Done when'));
      const dw = document.createElement('input'); dw.required = true; dw.style.cssText = inpCss; dw.id = 'rtf-done-when'; dw.maxLength = 500;
      dw.placeholder = 'What finished looks like, e.g. Kerry\u2019s valuation is signed off'; dw.value = has('done_when') ? String(payload.done_when) : '';
      box.appendChild(dw);
      const err = _tmEl('div', 'color:#fca5a5;font-size:12px;min-height:16px;margin-top:8px', '');
      box.appendChild(err);
      const btns = _tmEl('div'); btns.className = 'task-confirm-btns'; btns.style.marginTop = '6px';
      btns.appendChild(_tmBtn('Cancel', 'tc-cancel', () => ui.close(false)));
      const ok = _tmBtn('Create task', 'tc-ok', () => {
        const vals = { priority: pri.value, area: area.value.trim(), next_step: next.value.trim(), done_when: dw.value.trim() };
        const miss = [['priority', 'priority'], ['area', 'area'], ['next_step', 'next step'], ['done_when', 'done-when']].filter(([k]) => !vals[k]).map(([, l]) => l);
        if (miss.length) { err.textContent = 'Please fill in: ' + miss.join(', ') + '.'; return; }
        result = Object.assign(payload, vals); ui.close(true);
      });
      ok.id = 'rtf-ok';
      ok.style.cssText = _TM_BTN + ';background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600';
      btns.appendChild(ok); box.appendChild(btns);
      box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); ok.click(); } });
      setTimeout(() => { try { (_RTF_KEYS.map(k => ({ priority: pri, area: area, next_step: next, done_when: dw })[k]).find(el => !el.value) || next).focus(); } catch (e) {} }, 30);
    });
  }
  window.bridgeRequireTaskFields = ccbRequireTaskFields;

  // Every create-a-task path goes through here. Returns {ok, j, existing, cancelled}.
  // existing=true means the request was merged into an existing task (j = that task).
  async function ccbCreateTaskChecked(payload) {
    const full = await ccbRequireTaskFields(payload);   // [REQ_TASK_FIELDS_V1]
    if (!full) return { cancelled: true };
    payload = full;
    const gate = await ccbDupGate(payload.title, payload.description || '');
    if (gate.action === 'cancel') return { cancelled: true };
    if (gate.action === 'merge') {
      const r = await fetch(API_BASE + '/tasks/' + encodeURIComponent(gate.match.file) + '/absorb', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: payload.title, description: payload.description || '' }) });
      const j = await r.json().catch(() => null);
      return { ok: r.ok, j: j, existing: true };
    }
    const body = Object.assign({}, payload);
    if (gate.action === 'link') body.linkTo = gate.match.file;
    const r = await fetch(API_BASE + '/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, j: j, existing: !!(j && j.deduped) };
  }
  function ccbCreatedToast(res) {
    const j = res.j || {};
    if (res.existing) return 'Merged into task ' + j.id;
    return j.linked ? ('Task ' + j.id + ' created and linked to #' + j.linked) : ('Task ' + j.id + ' created');
  }

  // "Merge into…": pick the task to KEEP, preview what moves, confirm, merge.
  function openMergeDialog(t) {
    const ui = _tmOverlay();
    const render = () => {
      ui.box.innerHTML = '';
      ui.box.appendChild(_tmEl('div', 'font-size:15px;font-weight:600;color:var(--text);margin-bottom:4px', 'Merge #' + t.id + ' into…'));
      ui.box.appendChild(_tmEl('div', 'font-size:12px;color:var(--text-dim);margin-bottom:10px;line-height:1.45',
        'Pick the task to KEEP. “' + t.title + '” will be closed as “Merged into #…”, and its rooms, emails, questions, images, notes, objective and description move to the task you pick.'));
      const inp = document.createElement('input'); inp.type = 'text'; inp.placeholder = 'Search open tasks by number or title…';
      inp.style.cssText = 'width:100%;box-sizing:border-box;background:var(--bg-msg);border:1px solid var(--border);border-radius:6px;color:var(--text);padding:8px 10px;font-size:13px;font-family:inherit;margin-bottom:8px';
      ui.box.appendChild(inp);
      const list = _tmEl('div', 'max-height:340px;overflow-y:auto');
      ui.box.appendChild(list);
      const btns = _tmEl('div'); btns.className = 'task-confirm-btns'; btns.style.marginTop = '10px';
      btns.appendChild(_tmBtn('Cancel', 'tc-cancel', () => ui.close(false)));
      ui.box.appendChild(btns);
      const open = (Array.isArray(lastTasks) ? lastTasks : []).filter(x => x.file !== t.file && x.status !== 'done');
      let suggested = [];
      const row = (x, extra) => {
        const r = _tmEl('div', _TM_ROW + ';cursor:pointer');
        const info = _tmEl('div', 'flex:1;min-width:0');
        info.appendChild(_tmEl('div', 'font-size:13px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap', '#' + x.id + ' ' + x.title));
        info.appendChild(_tmEl('div', _TM_SMALL, (x.status || 'new') + _tmPri(x.priority) + (x.area ? ' · ' + x.area : '') + (extra || '')));
        r.appendChild(info);
        r.addEventListener('mouseenter', () => { r.style.borderColor = 'var(--accent)'; });
        r.addEventListener('mouseleave', () => { r.style.borderColor = 'var(--border)'; });
        r.addEventListener('click', (e) => { e.stopPropagation(); confirmStep(x); });
        return r;
      };
      const draw = () => {
        list.innerHTML = '';
        const q = inp.value.trim().toLowerCase().replace(/^#/, '');
        if (!q && suggested.length) {
          list.appendChild(_tmEl('div', _TM_SMALL + ';margin:2px 0 6px;font-weight:600', 'Likely duplicates'));
          suggested.forEach(m => list.appendChild(row(m, ' · ' + Math.round((m.score || 0) * 100) + '% match')));
          list.appendChild(_tmEl('div', _TM_SMALL + ';margin:10px 0 6px;font-weight:600', 'All open tasks'));
        }
        const hits = open.filter(x => !q || String(x.id).toLowerCase().startsWith(q) || String(x.title || '').toLowerCase().includes(q)).slice(0, 60);
        if (!hits.length) list.appendChild(_tmEl('div', _TM_SMALL, 'No open task matches.'));
        hits.forEach(x => list.appendChild(row(x)));
      };
      inp.addEventListener('input', draw);
      draw();
      setTimeout(() => { try { inp.focus(); } catch (e) {} }, 0);
      _tmDupCheck(t.title, [t.description, t.objective].filter(Boolean).join('\n'), t.file).then(ms => {
        suggested = ms.filter(m => m.file !== t.file);
        if (ui.ov.isConnected && !inp.value.trim()) draw();
      });
    };
    const confirmStep = async (k) => {
      ui.box.innerHTML = '';
      ui.box.appendChild(_tmEl('div', 'font-size:13px;color:var(--text-dim)', 'Checking what will move…'));
      let d = null;
      try {
        const r = await fetch(API_BASE + '/tasks/' + encodeURIComponent(t.file) + '/merge', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ into: k.file, dry_run: true }) });
        d = await r.json().catch(() => null);
        if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status));
      } catch (e) { showToast('Merge check failed: ' + e.message, 'error'); render(); return; }
      ui.box.innerHTML = '';
      ui.box.appendChild(_tmEl('div', 'font-size:15px;font-weight:600;color:var(--text);margin-bottom:10px', 'Merge #' + t.id + ' into #' + k.id + '?'));
      const names = { task_rooms: 'room', task_emails: 'email', task_questions: 'question', task_images: 'image', task_objectives: 'objective', task_progress: 'progress note', push_jobs: 'reminder', whatsapp_messages: 'WhatsApp message' };
      const parts = Object.keys(d.will_move || {}).filter(key => d.will_move[key] > 0).map(key => d.will_move[key] + ' ' + (names[key] || key) + (d.will_move[key] > 1 ? 's' : ''));
      const lines = [
        'Keep: #' + k.id + ' ' + k.title,
        'Close: #' + t.id + ' ' + t.title + ' (marked done as “Merged into #' + k.id + '”, not deleted)',
        'Moves: ' + (parts.length ? parts.join(', ') : 'no linked rooms, emails or questions'),
        'Its notes, objective and description are appended to #' + k.id + ' under “Merged from #' + t.id + '”.',
        'Priority after merge: ' + (d.new_priority === null || d.new_priority === undefined ? 'none' : 'P' + d.new_priority),
      ];
      lines.forEach(s => ui.box.appendChild(_tmEl('div', 'font-size:13px;color:var(--text);line-height:1.5;margin-bottom:4px', s)));
      const btns = _tmEl('div'); btns.className = 'task-confirm-btns'; btns.style.marginTop = '14px';
      btns.appendChild(_tmBtn('Back', 'tc-cancel', () => render()));
      btns.appendChild(_tmBtn('Merge', 'tc-ok', async (b) => {
        b.disabled = true; b.textContent = 'Merging…';
        try {
          const r = await fetch(API_BASE + '/tasks/' + encodeURIComponent(t.file) + '/merge', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ into: k.file }) });
          const j = await r.json().catch(() => null);
          if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
          ui.close(true);
          showToast('Merged #' + t.id + ' into #' + k.id, 'success');
          try { openTasks.delete(t.file); } catch (e) {}
          loadTasks();
        } catch (e) { b.disabled = false; b.textContent = 'Merge'; showToast('Merge failed: ' + e.message, 'error'); }
      }));
      ui.box.appendChild(btns);
    };
    render();
  }
  // <<< [TASK_MERGE_V1] / [TASK_DUPCHECK_V1]

  function toggleRequiresDesktop(t) { updateTaskFields(t.file, { requires_desktop: t.requires_desktop ? '' : 'true' }); }
  // A queued task = fully scoped but deliberately parked; the row renders green.
  function isQueued(t) { return t.queued === true || t.queued === 'yes' || t.queued === 'true' || t.queued === '1'; }
  function toggleQueued(t) { updateTaskFields(t.file, { queued: isQueued(t) ? '' : 'true' }); }
  // Queued Autonomous = scoped AND cleared for the AI to start on its own.
  function isQueuedAuto(t) { return t.queued_autonomous === true || t.queued_autonomous === 'yes' || t.queued_autonomous === 'true' || t.queued_autonomous === '1'; }
  function toggleQueuedAuto(t) { updateTaskFields(t.file, { queued_autonomous: isQueuedAuto(t) ? '' : 'true' }); }
  // [GSD_LOOP] Every task is in the GSD Loop by default; opt out via the single GSD Loop tick.
  // Stored in frontmatter as gsd_loop: off (absence / anything else = in).
  function inGsdLoop(t) { const v = String(t.gsd_loop == null ? '' : t.gsd_loop).toLowerCase(); return !(v === 'off' || v === 'false' || v === 'no' || v === '0'); }
  function toggleGsd(t) { updateTaskFields(t.file, { gsd_loop: inGsdLoop(t) ? 'off' : '' }); }
  // ── One task row ──
  // [ROOM_CURRENT_HL_ROW_V2] Paint the subtle grey on whichever task row owns the room
  // currently open in THIS tab. Runs at the same cadence as the room-task chip so it
  // tracks draft->session promotion. Matches both the room id and the session id.
  function highlightCurrentRoomTask() {
    try {
      const cur = String(currentRoomId || '');
      const sid = String(currentSessionId || '');
      const rows = document.querySelectorAll('.task-row[data-room-keys]');
      rows.forEach(function (row) {
        let keys = [];
        try { keys = JSON.parse(row.dataset.roomKeys || '[]'); } catch (e) { keys = []; }
        const on = (cur && keys.indexOf(cur) !== -1) || (sid && keys.indexOf(sid) !== -1);
        row.classList.toggle('room-current', !!on);   // [ROOM_CURRENT_HL_ROW_V3] clear accent highlight via CSS class
      });
    } catch (e) {}
  }
  function renderTaskRow(t) {
    const row = document.createElement('div');
    row.className = 'task-row ' + statusClass(t.status);
    if (isQueued(t)) row.classList.add('queued');
    if (t.person) row.classList.add('delegated');
    if (t.person) { const _pc = personColor(t.person); if (_pc) { row.style.background = _pc + '40'; row.style.borderLeft = '3px solid ' + _pc; } }
    if (openTasks.has(t.file)) row.classList.add('open');
    try { row.dataset.roomKeys = JSON.stringify((Array.isArray(t.rooms) ? t.rooms : []).map(function(rm){ return String(rm && rm.room_key || ''); })); } catch (e) {}   // [ROOM_CURRENT_HL_ROW_V2] keys stashed; highlight applied by highlightCurrentRoomTask()

    const line = document.createElement('div');
    line.className = 'task-line';

    const idEl = document.createElement('span');
    idEl.className = 'task-id';
    idEl.textContent = (t.id != null ? t.id : '?');
    idEl.title = 'Task number';

    const pri = document.createElement('span');
    pri.className = 'task-pri' + (t.priority ? ' p' + t.priority : '');
    pri.textContent = t.priority ? ('P' + t.priority) : '–';
    pri.title = 'Priority (click to change)';
    pri.addEventListener('click', (e) => { e.stopPropagation(); pickPriority(t, pri); });

    const area = document.createElement('span');
    area.className = 'task-area';
    area.textContent = t.area || '—';
    area.title = 'Area (click to edit)';
    area.addEventListener('click', (e) => { e.stopPropagation(); editArea(t, area); });

    const title = document.createElement('span');
    title.className = 'task-title-cell';
    title.textContent = taskLabel(t);   // [PROJECTS_V2] "<project> / <title>"
    if (t.session) { const c = document.createElement('span'); c.className = 'task-chat-dot'; c.textContent = ' 💬'; c.title = 'Has a chat thread'; title.appendChild(c); }
    const _tf = Array.isArray(t.flags) ? t.flags : [];
    if (_tf.length) { const fc = document.createElement('span'); fc.className = 'task-flags'; _tf.forEach(f => { const chip = document.createElement('span'); chip.className = 'task-flag'; chip.textContent = '🚩 ' + f; chip.title = 'Flagged for ' + f; fc.appendChild(chip); }); title.appendChild(fc); }

    const badge = document.createElement('span');
    // [TASK338] Task type removed from list rows (#247 dropped); always show a status chip.
    badge.className = 'task-badge task-badge-untyped ' + statusClass(t.status);
    badge.textContent = shortStatus(t.status);
    badge.title = prettyStatus(t.status);

    // Status cell = optional question dot + the (now-smaller) status/type chip.
    // Red dot = a question awaits your answer; green = your question was answered.
    const statusCell = document.createElement('span');
    statusCell.className = 'task-status-cell';
    // [PENDING_DRAFT_BADGE_V1] The autonomous loop queued an email/WhatsApp draft
    // for this task: show a glyph in the status slot (in place of the question dot).
    const pdraft = String(t.pending_draft || '');
    if (pdraft) {
      (pdraft === 'both' ? ['whatsapp', 'email'] : [pdraft]).forEach(k => {
        const g = document.createElement('span');
        g.className = 'task-draft-badge draft-' + k;
        g.style.cssText = 'flex:none;display:inline-flex;align-items:center;line-height:1;cursor:pointer;color:' + (k === 'whatsapp' ? '#25D366' : 'var(--accent, #6ea8fe)');
        g.innerHTML = k === 'whatsapp'
          ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.9c0 1.76.46 3.45 1.34 4.95L2 22l5.28-1.38a9.9 9.9 0 0 0 4.76 1.21h.004c5.46 0 9.9-4.45 9.9-9.9C21.95 6.45 17.5 2 12.04 2Zm5.8 14.16c-.24.68-1.2 1.25-1.98 1.42-.53.11-1.22.2-3.56-.77-2.99-1.24-4.92-4.29-5.07-4.49-.15-.2-1.22-1.62-1.22-3.09s.77-2.19 1.05-2.49c.27-.3.59-.37.79-.37.2 0 .39 0 .56.01.18.01.42-.07.66.5.24.58.82 2.02.89 2.16.07.15.12.32.02.52-.1.2-.15.32-.3.5-.15.18-.31.4-.44.53-.15.15-.3.31-.13.6.17.29.76 1.25 1.63 2.02 1.12.99 2.07 1.3 2.36 1.45.29.15.46.13.63-.08.17-.2.72-.84.91-1.13.19-.29.39-.24.66-.15.27.1 1.7.8 1.99.95.29.15.48.22.55.34.07.12.07.68-.17 1.36Z"/></svg>'
          : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>';
        g.title = k === 'whatsapp'
          ? 'The autonomous loop drafted a WhatsApp message for this task — open to review'
          : 'The autonomous loop drafted an email for this task — open to review and send';
        g.addEventListener('click', (e) => { e.stopPropagation(); openTaskDetails(t); });
        statusCell.appendChild(g);
      });
    }
    const nOpenQ = Number(t.open_questions) || 0;
    const nAnsQ = Number(t.answered_questions) || 0;
    if (!pdraft && (nOpenQ > 0 || nAnsQ > 0)) {
      const dot = document.createElement('span');
      dot.className = 'task-status-dot ' + (nOpenQ > 0 ? 'q-pending' : 'q-answered');
      dot.title = nOpenQ > 0
        ? (nOpenQ === 1 ? 'A question is awaiting your answer' : (nOpenQ + ' questions awaiting your answer'))
        : 'Your question has been answered';
      dot.dataset.qfile = t.file;
      dot.addEventListener('click', (e) => { e.stopPropagation(); openTaskDetails(t); });
      /* [HIDE_QDOT_V1] superseded by roll-up dot */ // statusCell.appendChild(dot);
    }
    try { statusCell.appendChild(taskAggDot(t)); } catch (e) {}   // [ROOM_AGG_V1][ROOM_AGG_V2]
    /* [HIDE_STATUS_CHIP_V1] status/type chip hidden on row per request */ // statusCell.appendChild(badge);

    const more = document.createElement('button');
    more.className = 'task-more'; more.textContent = '⋮'; more.title = 'Task actions';
    more.addEventListener('click', (e) => { e.stopPropagation(); openTaskMenu(t, more); });

    line.appendChild(idEl); line.appendChild(pri);
    line.appendChild(area); line.appendChild(title); line.appendChild(statusCell); line.appendChild(more);
    row.appendChild(line);
    // [NEXT_THEN_V1] Next/Then moved into the expanded card ([STEPS_FOLDED_V1], Peter 8 Dec): folded shows the name only.

    const detail = document.createElement('div');
    detail.className = 'task-detail';
    const meta = document.createElement('div');
    meta.className = 'tr-meta';
    meta.textContent = [
      t.scheduled ? 'sched ' + t.scheduled : '',
      t.updated ? 'upd ' + t.updated : '',
      t.completed_at ? 'done ' + String(t.completed_at).slice(0, 10) : '',
    ].filter(Boolean).join('  ·  ');
    detail.appendChild(meta);
    const addField = (label, value, cls) => {
      if (!value) return;
      const f = document.createElement('div'); f.className = 'tr-field ' + (cls || '');
      const l = document.createElement('span'); l.className = 'tr-field-label'; l.textContent = label;
      const b = document.createElement('span'); b.className = 'tr-field-val'; b.textContent = value;
      f.appendChild(l); f.appendChild(b); detail.appendChild(f);
    };
    if (t.status !== 'done') {   // [STEPS_FOLDED_V1] next / then / done-when, only when expanded
      addField('Next', t.next_step, 'tr-next');
      addField('Then', t.then_step, 'tr-then');
      addField('Done when', t.done_when, 'tr-done-when');
    }
    addField('Objective', t.objective, 'tr-objective');
    renderInlineRooms(detail, t);   // [TASK_ROOMS_UI_V1] conference-room links, right after Objective
    addField('Description', t.description, 'tr-desc');
    if (t.notes) {
      const nl = document.createElement('div'); nl.className = 'tr-field-label tr-notes-label'; nl.textContent = 'Notes / context';
      const n = document.createElement('div'); n.className = 'tr-notes'; n.textContent = t.notes;
      detail.appendChild(nl); detail.appendChild(n);
    }
    if (t.plan)  {
      const p = document.createElement('div'); p.className = 'tr-plan';
      const l = document.createElement('span'); l.className = 'tr-plan-label'; l.textContent = 'Plan';
      const b = document.createElement('span'); b.textContent = t.plan;
      p.appendChild(l); p.appendChild(b); detail.appendChild(p);
    }
    row.appendChild(detail);

    line.addEventListener('click', () => {
      row.classList.toggle('open');
      if (row.classList.contains('open')) openTasks.add(t.file); else openTasks.delete(t.file);
    });
    return row;
  }

  // ── Filter dropdown menus ──
  // ── Per-person colour swatches (browser-local) ──
  const PERSON_COLOR_KEY = 'ccb-person-colors';
  function loadPersonColors() { try { return JSON.parse(localStorage.getItem(PERSON_COLOR_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function personColor(name) { const m = loadPersonColors(); return (name && m[name]) || ''; }
  function setPersonColor(name, color) { const m = loadPersonColors(); if (color) m[name] = color; else delete m[name]; try { localStorage.setItem(PERSON_COLOR_KEY, JSON.stringify(m)); } catch (e) {} }
  function renderCheckMenu(menuEl, options, selected, onChange, labelFn, allLabel, optRender, masterToggle) {
    if (!menuEl) return;
    const temp = new Set(selected);
    const draw = () => {
      menuEl.innerHTML = '';
      const allRow = document.createElement('label'); allRow.className = 'tf-opt tf-opt-all';
      const allCb = document.createElement('input'); allCb.type = 'checkbox';
      const selectedCount = options.reduce((n, o) => n + (temp.has(o) ? 1 : 0), 0);
      const allSelected = options.length > 0 && selectedCount === options.length;
      allCb.checked = masterToggle ? allSelected : (temp.size === 0);
      allCb.indeterminate = masterToggle && selectedCount > 0 && !allSelected;
      allCb.addEventListener('change', () => {
        if (masterToggle) {
          if (allSelected) { temp.clear(); }
          else { temp.clear(); for (const o of options) temp.add(o); }
        } else { temp.clear(); }
        draw();
      });
      allRow.appendChild(allCb); allRow.appendChild(document.createTextNode(' ' + (allLabel || 'All')));
      menuEl.appendChild(allRow);
      const sep = document.createElement('div'); sep.className = 'tf-sep'; menuEl.appendChild(sep);
      const scroll = document.createElement('div'); scroll.className = 'tf-scroll';
      for (const opt of options) {
        const row = document.createElement('label'); row.className = 'tf-opt' + (opt === '__none__' ? ' tf-opt-none' : '');
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = temp.has(opt);
        cb.addEventListener('change', () => { temp.has(opt) ? temp.delete(opt) : temp.add(opt); draw(); });
        row.appendChild(cb);
        if (optRender) optRender(row, opt); else row.appendChild(document.createTextNode(' ' + labelFn(opt)));
        scroll.appendChild(row);
      }
      menuEl.appendChild(scroll);
      const okWrap = document.createElement('div'); okWrap.className = 'tf-ok-wrap';
      const ok = document.createElement('button'); ok.type = 'button'; ok.className = 'tf-ok'; ok.textContent = 'OK';
      ok.addEventListener('click', (e) => { e.stopPropagation(); onChange(Array.from(temp)); closeDropdowns(); });
      okWrap.appendChild(ok); menuEl.appendChild(okWrap);
    };
    draw();
  }
  function setFilterBtn(btn, sel, base, labelFn) {
    if (!btn) return;
    const on = sel && sel.length > 0;
    btn.classList.toggle('active', on);
    if (!on) { btn.textContent = base + ' \u25be'; return; }
    const label = sel.length === 1 ? labelFn(sel[0]) : base + ' (' + sel.length + ')';
    btn.textContent = label + ' \u25be';
  }
  const DATE_OPTS = [['pending-exc','Pending, exc. 🟢'],['pending','Pending'],['today','Today'],['scheduled','Scheduled'],['past','Past'],['no-date','No Date'],['all','All']];
  function buildDateMenu() {
    const menu = $('tf-date-menu');
    if (menu) {
      menu.innerHTML = '';
      for (const [val, label] of DATE_OPTS) {
        const row = document.createElement('label'); row.className = 'tf-opt';
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = taskState.date === val;
        cb.addEventListener('change', () => { taskState.date = val; saveTaskState(); closeDropdowns(); renderTasks(lastTasks); });
        row.appendChild(cb); row.appendChild(document.createTextNode(' ' + label));
        menu.appendChild(row);
      }
    }
    const btn = $('tf-date');
    if (btn) {
      const cur = DATE_OPTS.find(o => o[0] === taskState.date);
      btn.textContent = (cur ? cur[1] : 'Pending') + ' \u25be';
      btn.classList.toggle('active', taskState.date !== 'pending');
    }
  }
  // ── Saved-preset dropdown (button label + menu) ───────────────────────────
  function setPresetBtn() {
    const btn = $('tf-preset'); if (!btn) return;
    const p = selectedPreset();
    if (p) { btn.textContent = p.name + (isPresetDirty() ? ' \u2022' : '') + ' \u25be'; btn.classList.add('active'); }
    else { btn.textContent = 'Presets \u25be'; btn.classList.remove('active'); }
  }
  function buildPresetMenu(force) {
    const menu = $('tf-preset-menu'); if (!menu) return;
    if (!force && !menu.classList.contains('hidden')) return;   // don't clobber an open menu on background renders
    menu.innerHTML = '';
    const scroll = document.createElement('div'); scroll.className = 'tf-scroll';
    if (!presets.length) {
      const em = document.createElement('div'); em.className = 'tf-preset-empty'; em.textContent = 'No presets yet.';
      scroll.appendChild(em);
    } else {
      for (const p of presets) {
        const isSel = p.id === selectedPresetId;
        const row = document.createElement('div'); row.className = 'tf-opt tf-preset-opt';
        const name = document.createElement('span'); name.className = 'tf-preset-name';
        name.textContent = (isSel ? '\u25cf ' : '') + p.name + ((isSel && isPresetDirty()) ? ' (modified)' : '');
        name.title = p.name;
        name.addEventListener('click', (e) => { e.stopPropagation(); applyPreset(p.id); closeDropdowns(); });
        const del = document.createElement('button'); del.type = 'button'; del.className = 'tf-preset-del';
        del.textContent = '\u{1F5D1}'; del.title = 'Delete preset';
        del.addEventListener('click', async (e) => {
          e.stopPropagation();
          const ok = await confirmDialog('Delete preset "' + p.name + '"?');
          if (!ok) return;
          deletePreset(p.id); buildPresetMenu(true); setPresetBtn(); renderTasks(lastTasks);
        });
        row.appendChild(name); row.appendChild(del); scroll.appendChild(row);
      }
    }
    menu.appendChild(scroll);
    const sep = document.createElement('div'); sep.className = 'tf-sep'; menu.appendChild(sep);
    const actWrap = document.createElement('div'); actWrap.className = 'tf-preset-actions';
    const saveBtn = document.createElement('button'); saveBtn.type = 'button'; saveBtn.className = 'tf-preset-save';
    saveBtn.textContent = '\uFF0B Save current as preset\u2026';
    saveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const raw = prompt('Preset name:'); if (raw == null) return;
      const name = raw.trim(); if (!name) return;
      const dupe = findPresetByName(name);
      const commit = () => {
        addPreset(name); closeDropdowns(); setPresetBtn(); renderTasks(lastTasks);
        showToast('Preset "' + name + '" saved', 'success');
      };
      if (dupe) { confirmDialog('Replace existing preset "' + dupe.name + '"?').then(ok => { if (ok) commit(); }); return; }
      commit();
    });
    actWrap.appendChild(saveBtn);
    const sp = selectedPreset();
    if (sp && isPresetDirty()) {
      const upd = document.createElement('button'); upd.type = 'button'; upd.className = 'tf-preset-save';
      upd.textContent = '\u21bb Update "' + sp.name + '"';
      upd.addEventListener('click', (e) => {
        e.stopPropagation();
        updateSelectedPreset(); closeDropdowns(); setPresetBtn(); renderTasks(lastTasks);
        showToast('Preset "' + sp.name + '" updated', 'success');
      });
      actWrap.appendChild(upd);
    }
    menu.appendChild(actWrap);
  }
  function refreshPresetUI() { buildPresetMenu(); setPresetBtn(); }

  function buildFilterMenus(tasks) {
    const noneLabel = v => v === '__none__' ? '(unassigned)' : v;
    const optsFor = key => {
      const vals = Array.from(new Set(tasks.map(t => t[key]).filter(Boolean))).sort((a, b) => String(a).localeCompare(String(b), undefined, { sensitivity: 'base' }));   // [PROJECTS_V2] case-insensitive
      return vals.concat(tasks.some(t => !t[key]) ? ['__none__'] : []);
    };
    const menuOpen = id => { const m = $(id); return m && !m.classList.contains('hidden'); };
    if (!menuOpen('tf-status-menu')) renderCheckMenu($('tf-status-menu'),
      Array.from(new Set(tasks.map(t => t.status))).sort(), taskState.status,
      sel => { taskState.status = sel; saveTaskState(); renderTasks(lastTasks); }, prettyStatus, 'All Statuses', null, true);
    if (!menuOpen('tf-area-menu')) renderCheckMenu($('tf-area-menu'), optsFor('area'), taskState.area,
      sel => { taskState.area = sel; saveTaskState(); renderTasks(lastTasks); }, noneLabel, 'All Areas', null, true);
    if (!menuOpen('tf-type-menu')) renderCheckMenu($('tf-type-menu'), optsFor('type'), taskState.type,
      sel => { taskState.type = sel; saveTaskState(); renderTasks(lastTasks); }, noneLabel, 'All Types',
      (row, opt) => {
        if (opt === '__none__') { row.appendChild(document.createTextNode(' (untyped)')); return; }
        const chip = document.createElement('span');
        chip.className = 'task-badge tf-chip ' + typeClass(opt);
        chip.textContent = shortType(opt);
        row.appendChild(document.createTextNode(' '));
        row.appendChild(chip);
        row.appendChild(document.createTextNode(' ' + opt));
      }, true);
    if (!menuOpen('tf-person-menu')) renderCheckMenu($('tf-person-menu'), optsFor('person'), taskState.person,
      sel => { taskState.person = sel; saveTaskState(); renderTasks(lastTasks); }, noneLabel, 'All People', (row, opt) => {
        row.appendChild(document.createTextNode(' ' + noneLabel(opt)));
        if (opt === '__none__') return;
        const sw = document.createElement('input');
        sw.type = 'color'; sw.value = personColor(opt) || '#888888';
        sw.title = 'Colour for ' + opt;
        sw.style.cssText = 'margin-left:auto;width:22px;height:18px;border:none;background:none;padding:0;cursor:pointer;flex:none';
        sw.addEventListener('click', (e) => e.stopPropagation());
        sw.addEventListener('input', (e) => { e.stopPropagation(); setPersonColor(opt, sw.value); renderTasks(lastTasks); });
        row.appendChild(sw);
      }, true);
    if (!menuOpen('tf-project-menu')) renderCheckMenu($('tf-project-menu'), optsFor('project'), taskState.project,
      sel => { taskState.project = sel; saveTaskState(); renderTasks(lastTasks); }, noneLabel, 'All Projects', null, true);
    const flagOpts = (() => { const set = new Set(flagPresets); tasks.forEach(t => (Array.isArray(t.flags) ? t.flags : []).forEach(f => f && set.add(f))); const arr = Array.from(set).sort(); return arr.concat(tasks.some(t => !(Array.isArray(t.flags) && t.flags.length)) ? ['__none__'] : []); })();
    if (!menuOpen('tf-flag-menu')) renderCheckMenu($('tf-flag-menu'), flagOpts, taskState.flags,
      sel => { taskState.flags = sel; saveTaskState(); renderTasks(lastTasks); }, v => v === '__none__' ? '(no flag)' : ('🚩 ' + v), 'All Flags', null, true);
    buildDateMenu();
    setFilterBtn($('tf-status'), taskState.status, 'Status', prettyStatus);
    setFilterBtn($('tf-area'), taskState.area, 'Area', noneLabel);
    setFilterBtn($('tf-type'), taskState.type, 'Type', noneLabel);
    setFilterBtn($('tf-person'), taskState.person, 'Person', noneLabel);
    setFilterBtn($('tf-project'), taskState.project, 'Project', noneLabel);
    setFilterBtn($('tf-flag'), taskState.flags, 'Flag', v => v === '__none__' ? '(no flag)' : v);
  }

  // ── Sort-header arrows ──
  function updateSortHeader() {
    const chain = Array.isArray(taskState.sortChain) ? taskState.sortChain : [];
    const arrow = d => d === 'desc' ? ' ▼' : ' ▲';
    document.querySelectorAll('#tasks-thead .th[data-sort]').forEach(th => {
      const col = th.getAttribute('data-sort');
      let base = th.getAttribute('data-label');
      if (!base) { base = th.textContent.trim(); th.setAttribute('data-label', base); }
      const i = chain.findIndex(e => e.col === col);   // [SORT_CHAIN_V1] 0 = primary; >0 = tie-breaker rank
      th.classList.toggle('sorted', i === 0);
      th.textContent = i < 0 ? base : (i === 0 ? base + arrow(chain[0].dir) : base + arrow(chain[i].dir) + (i + 1));
    });
  }

  // ── Wire task controls ──
  function alignMenu(menu) { /* MENU_ALIGN_V2: fixed overlay, paints above the chat pane */
    const btn = menu.parentElement && menu.parentElement.querySelector('.tf-btn');
    if (!btn) return;
    const b = btn.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    menu.style.position = 'fixed';
    menu.style.zIndex = '9999';
    menu.style.top = (b.bottom + 3) + 'px';
    menu.style.left = b.left + 'px';
    menu.style.right = 'auto';
    const r = menu.getBoundingClientRect();      // clamp only at the true window edge
    if (r.right > vw - 6) { menu.style.left = 'auto'; menu.style.right = Math.max(6, vw - b.right) + 'px'; }
  }  function closeDropdowns() { document.querySelectorAll('.tf-menu').forEach(m => m.classList.add('hidden')); }
  function wireDropdown(btnId, menuId) {
    const btn = $(btnId), menu = $(menuId);
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = !menu.classList.contains('hidden');
      closeDropdowns();
      if (!wasOpen) { menu.classList.remove('hidden'); alignMenu(menu); setTimeout(() => document.addEventListener('click', closeDropdowns, { once: true }), 0); }
    });
    menu.addEventListener('click', e => e.stopPropagation());
  }
  function wireTaskControls() {
    const search = $('task-search');
    if (search) search.addEventListener('input', () => { taskSearch = search.value; renderTasks(lastTasks); });
    wireDropdown('tf-date', 'tf-date-menu');
    wireDropdown('tf-status', 'tf-status-menu');
    wireDropdown('tf-area', 'tf-area-menu');
    wireDropdown('tf-type', 'tf-type-menu');
    wireDropdown('tf-person', 'tf-person-menu');
    wireDropdown('tf-project', 'tf-project-menu');
    wireDropdown('tf-preset', 'tf-preset-menu');
    wireDropdown('tf-flag', 'tf-flag-menu');
    buildDateMenu();
    document.querySelectorAll('#tasks-thead .th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.getAttribute('data-sort');
        let chain = Array.isArray(taskState.sortChain) ? taskState.sortChain.slice() : [];
        if (chain[0] && chain[0].col === col) {            // re-click primary -> flip its direction
          chain[0] = { col, dir: chain[0].dir === 'asc' ? 'desc' : 'asc' };
        } else {                                           // new primary -> keep prior columns as tie-breakers
          chain = chain.filter(e => e.col !== col);
          chain.unshift({ col, dir: 'asc' });
        }
        taskState.sortChain = chain;
        taskState.sort = chain[0].col; taskState.dir = chain[0].dir;
        saveTaskState(); renderTasks(lastTasks);
      });
    });
  }
  wireTaskControls();

  // ── Render task list ──
  // [PROJECT_NOTES_V1] Editable notes attached to a project name. Shown as a card
  // at the top of the task list when the filter is narrowed to exactly ONE project.
  const _projNotesCache = {};
  // [PROJECT_NOTES_EDIT_PERSIST_V1] State so an open editor survives background
  // task-list re-renders (the list wipes/rebuilds its DOM on every poll).
  let _projNotesEditing = null;     // project name currently being edited
  let _projNotesEditCardEl = null;  // the live card node while editing
  let _projNotesEditTA = null;      // the open textarea
  let _projNotesEditSel = null;     // [start,end] caret to restore after a re-render
  function _singleSelectedProject() {
    const p = (taskState.project || []).filter(x => x && x !== '__none__');
    return p.length === 1 ? p[0] : null;
  }
  function renderProjectNotesCard(name) {
    // [PROJECT_NOTES_EDIT_PERSIST_V1] If this project's notes are mid-edit, reuse the
    // existing live card node so a background re-render can't wipe unsaved text.
    if (_projNotesEditing === name && _projNotesEditCardEl) {
      const ta = _projNotesEditTA;
      if (ta) setTimeout(() => {
        try { ta.focus(); if (_projNotesEditSel) ta.setSelectionRange(_projNotesEditSel[0], _projNotesEditSel[1]); } catch (_) {}
      }, 0);
      return _projNotesEditCardEl;
    }
    const card = document.createElement('div');
    card.className = 'project-notes-card';
    card.style.cssText = 'background:var(--bg-msg);border:1px solid var(--border);border-radius:4px;padding:7px 8px;margin:0 0 7px;';
    function viewMode(notes) {
      // [PROJECT_NOTES_EDIT_PERSIST_V1] Leaving edit mode — drop the edit refs.
      if (_projNotesEditing === name) { _projNotesEditing = null; _projNotesEditCardEl = null; _projNotesEditTA = null; _projNotesEditSel = null; }
      card.innerHTML = '';
      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;';
      const h = document.createElement('div');
      h.style.cssText = 'font-weight:700;font-size:12px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      h.textContent = 'Project notes — ' + name;
      const edit = document.createElement('button');
      edit.textContent = '✎';
      edit.title = 'Edit project notes';
      edit.style.cssText = 'flex:none;background:none;border:1px solid var(--border);color:var(--text-dim);border-radius:3px;cursor:pointer;font-size:11px;line-height:1;padding:2px 6px;';
      edit.onclick = () => editMode(notes);
      head.appendChild(h); head.appendChild(edit);
      const body = document.createElement('div');
      if (notes && notes.trim()) {
        body.style.cssText = 'font-size:11px;color:var(--text);white-space:pre-wrap;word-break:break-word;line-height:1.45;';
        body.textContent = notes;
      } else {
        body.style.cssText = 'font-size:11px;color:var(--text-dim);font-style:italic;';
        body.textContent = 'No notes yet — click ✎ to add a description for this project.';
      }
      card.appendChild(head); card.appendChild(body);
    }
    function editMode(notes) {
      card.innerHTML = '';
      // [PROJECT_NOTES_EDIT_PERSIST_V1] Mark this card as the live edit target so a
      // background task-list re-render reuses it instead of discarding the editor.
      _projNotesEditing = name; _projNotesEditCardEl = card;
      const h = document.createElement('div');
      h.style.cssText = 'font-weight:700;font-size:12px;color:var(--text);margin-bottom:4px;';
      h.textContent = 'Project notes — ' + name;
      const ta = document.createElement('textarea');
      ta.value = notes || '';
      ta.rows = 7;
      ta.style.cssText = 'width:100%;box-sizing:border-box;background:var(--bg-dark);color:var(--text);border:1px solid var(--border);border-radius:3px;font-size:11px;font-family:inherit;line-height:1.45;padding:5px;resize:vertical;';
      _projNotesEditTA = ta; _projNotesEditSel = [ta.value.length, ta.value.length];
      const _trackSel = () => { _projNotesEditSel = [ta.selectionStart, ta.selectionEnd]; };
      ta.addEventListener('input', _trackSel);
      ta.addEventListener('keyup', _trackSel);
      ta.addEventListener('click', _trackSel);
      const bar = document.createElement('div');
      bar.style.cssText = 'display:flex;gap:6px;justify-content:flex-end;margin-top:5px;';
      const cancel = document.createElement('button');
      cancel.textContent = 'Cancel';
      cancel.style.cssText = 'background:none;border:1px solid var(--border);color:var(--text-dim);border-radius:3px;cursor:pointer;font-size:11px;padding:3px 9px;';
      cancel.onclick = () => viewMode(_projNotesCache[name] || '');
      const save = document.createElement('button');
      save.textContent = 'Save';
      save.style.cssText = 'background:var(--bg-user);border:1px solid var(--border);color:var(--text);border-radius:3px;cursor:pointer;font-size:11px;padding:3px 11px;';
      save.onclick = async () => {
        save.disabled = true; save.textContent = 'Saving…';
        try {
          const r = await fetch(`${API_BASE}/tasks/project-notes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, notes: ta.value }) });
          if (r.ok) { _projNotesCache[name] = ta.value; viewMode(ta.value); if (typeof showToast === 'function') showToast('Project notes saved', 'info'); }
          else { save.disabled = false; save.textContent = 'Save'; if (typeof showToast === 'function') showToast('Save failed', 'error'); }
        } catch (_) { save.disabled = false; save.textContent = 'Save'; if (typeof showToast === 'function') showToast('Save failed', 'error'); }
      };
      bar.appendChild(cancel); bar.appendChild(save);
      card.appendChild(h); card.appendChild(ta); card.appendChild(bar);
      ta.focus();
    }
    if (name in _projNotesCache) {
      viewMode(_projNotesCache[name]);
    } else {
      const loading = document.createElement('div');
      loading.style.cssText = 'font-size:11px;color:var(--text-dim);';
      loading.textContent = 'Project notes — ' + name + ' · loading…';
      card.appendChild(loading);
      fetch(`${API_BASE}/tasks/project-notes?name=${encodeURIComponent(name)}`, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : { notes: '' })
        .then(d => { const n = String(d.notes || ''); _projNotesCache[name] = n; viewMode(n); })
        .catch(() => { _projNotesCache[name] = ''; viewMode(''); });
    }
    return card;
  }

  function renderTasks(tasks) {
    if (!tasksListEl) return;
    buildFilterMenus(tasks);
    refreshPresetUI();
    updateSortHeader();
    if (!tasks.length) {
      if (tasksCountEl) tasksCountEl.textContent = '(0)';
      tasksListEl.innerHTML = '<div class="tasks-empty">No tasks yet.</div>';
      return;
    }
    const list = applyTaskView(tasks);
    // Show the count of rows matching the CURRENT filter (single source of truth: applyTaskView).
    if (tasksCountEl) tasksCountEl.textContent = '(' + list.length + ')';
    tasksListEl.innerHTML = '';
    // [PROJECT_NOTES_V1] One project filtered → show its editable notes card on top.
    const _projForNotes = _singleSelectedProject();
    if (_projForNotes) tasksListEl.appendChild(renderProjectNotesCard(_projForNotes));
    if (!list.length) {
      const e = document.createElement('div');
      e.className = 'tasks-empty';
      e.textContent = 'No tasks match the current filters.';
      tasksListEl.appendChild(e);
      return;
    }
    for (const t of list) tasksListEl.appendChild(renderTaskRow(t));
    highlightCurrentRoomTask();   // [ROOM_CURRENT_HL_ROW_V2]
  }

  async function loadTasks() {
    try {
      const res = await fetch(API_BASE + '/tasks', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      lastTasks = data.tasks || [];
      renderTasks(lastTasks);
      loadFlagPresets();
      _refreshProjRooms();   // [PROJECTS_V2]
    } catch (_) {}
  }

  // ── Task chat integration ──
  function startFreshSession() {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'reset' }));
    messagesEl.innerHTML = '';
    _pendingOlder = []; _olderBtn = null; _restoring = false;   // drop prior room's load-older backlog so it can't refill the new room
    currentAssistantEl   = null;
    currentAssistantText = '';
    lastToolEl = null;
    setBusy(false);
    hideContextWarning();
    setMcpDot('unknown');
    storedMsgData        = [];
    lastAssistantDataIdx = -1;
    lastToolDataIdx      = -1;
    currentSessionId = null;
    localStorage.removeItem(SESSION_KEY);
    if (typeof updateTitlebar === 'function') updateTitlebar();
  }

  function openTaskChat(t) {
    // [PROJECTS_V2] Tasks in a project with a room use that room instead of their own.
    const _pRoom = !t.session ? _projRoomForTask(t) : '';
    if (_pRoom) { switchToSession(_pRoom); showToast('Opened the ' + (t.project || 'project') + ' room', 'info'); return; }
    if (t.session) {
      switchToSession(t.session);
      showToast('Reopened this task\'s chat', 'info');
      return;
    }
    startFreshSession();
    pendingTaskLink = t.file;
    let msg = `Let's work on this task: "${t.title}".`;
    if (t.notes) msg += `\n\nCurrent notes / objective:\n${t.notes}`;
    if (t.plan)  msg += `\n\nPlan:\n${t.plan}`;
    msg += `\n\nPlease pick up from here.`;
    inputEl.value = msg;
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    inputEl.focus();
    inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
    showToast('New chat thread for this task — review and send', 'info');
  }

  async function setTaskStatus(t, status) {
    try {
      const res = await fetch(`${API_BASE}/tasks/${encodeURIComponent(t.file)}/status`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        const msg = status === 'done'     ? 'Task marked done'
                  : status === 'approved' ? 'Plan approved'
                  : status === 'new'      ? 'Task reopened'
                  : 'Status updated';
        showToast(msg, status === 'done' || status === 'approved' ? 'success' : 'info');
        loadTasks();
      } else {
        showToast('Update failed: ' + (data.error || res.status), 'error');
      }
    } catch (e) { showToast('Update failed: ' + e.message, 'error'); }
  }

  // ── New-task form ──
  const btnTasksNew  = $('btn-tasks-new');
  const taskNewForm  = $('task-new-form');
  const taskNewTitle = $('task-new-title');
  const taskNewDesc  = $('task-new-desc');
  const taskNewCancel= $('task-new-cancel');

  function toggleNewForm(show) {
    if (!taskNewForm) return;
    taskNewForm.classList.toggle('hidden', !show);
    if (show && taskNewTitle) { taskNewTitle.value = ''; if (taskNewDesc) taskNewDesc.value = ''; taskNewTitle.focus(); }
  }
  if (btnTasksNew)   btnTasksNew.addEventListener('click', () => toggleNewForm(taskNewForm && taskNewForm.classList.contains('hidden')));
  if (taskNewCancel) taskNewCancel.addEventListener('click', () => toggleNewForm(false));
  if (taskNewForm) taskNewForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = taskNewTitle?.value.trim();
    if (!title) { taskNewTitle?.focus(); return; }
    try {
      const cr = await ccbCreateTaskChecked({ title, description: taskNewDesc?.value.trim() || '' });   // [TASK_DUPCHECK_V1]
      if (cr.cancelled) return;
      const res = { ok: cr.ok, status: cr.ok ? 200 : 'error' };
      const data = cr.j || {};
      if (res.ok && data.ok) {
        showToast(ccbCreatedToast(cr), 'success');
        toggleNewForm(false);
        loadTasks();
      } else {
        showToast('Could not create task: ' + (data.error || res.status), 'error');
      }
    } catch (err) {
      showToast('Could not create task: ' + err.message, 'error');
    }
  });

  if (btnTasksRefresh) btnTasksRefresh.addEventListener('click', loadTasks);
  setInterval(() => { if (tasksPanel && tasksPanel.classList.contains('tasks-panel-visible')) loadTasks(); }, 30000);

  // ── Mobile status dropdown ──────────────────────────────────────────────────
  const btnStatus   = $('btn-status');
  const statusStack = $('status-stack');
  const statusDot   = $('status-dot');

  if (btnStatus && statusStack) {
    btnStatus.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = statusStack.classList.toggle('open');
      if (open) {
        const r   = btnStatus.getBoundingClientRect();
        const w   = Math.min(340, window.innerWidth * 0.92);
        const top = r.bottom + 6;
        const left = Math.max(8, r.right - w);
        statusStack.style.top   = top + 'px';
        statusStack.style.width = w + 'px';
        statusStack.style.left  = left + 'px';
        statusStack.style.right = 'auto';
        // [TASK221_STATUS_STACK_SCROLL_V1] precise cap from the dropdown's real top to viewport bottom so it scrolls internally instead of overflowing off-screen
        statusStack.style.maxHeight = Math.max(140, window.innerHeight - top - 10) + 'px';
      }
    });
    document.addEventListener('click', (e) => {
      if (statusStack.classList.contains('open') &&
          !statusStack.contains(e.target) && !btnStatus.contains(e.target)) {
        statusStack.classList.remove('open');
      }
    });
  }

  function refreshStatusAlert() {
    if (!statusDot) return;
    let alert = false;
    statusStack && statusStack.querySelectorAll('.cdot').forEach((d) => {
      if (d.classList.contains('cdot-disconnected') || d.classList.contains('cdot-error')) alert = true;
    });
    ['fill-5h', 'fill-7d', 'fill-ctx'].forEach((id) => {
      const f = $(id);
      if (f && /--red/.test(f.style.background || '')) alert = true;
    });
    statusDot.classList.toggle('alert', alert);
  }
  setInterval(refreshStatusAlert, 1500);
  refreshStatusAlert();

  // ── Init ──────────────────────────────────────────────────────────────────
  // [ROOM_LAYOUT_V1] Reconcile the pre-paint seed against the authoritative store. This runs
  // here, not where the module is defined, because applyLayout() may call loadTasks(), which
  // touches consts declared much further down — calling it earlier hits their dead zone.
  migrateLegacyTasksWidth();
  applyLayout(currentRoomId);
  loadSessions();
  loadRoomBgs();
  // [ROOMBG_SYNC_V1] Converge on colour changes made in another browser when this tab regains
  // focus (eventually-consistent; not a live push). Throttled so refocus can't spam GETs.
  (function () {
    let _last = Date.now();
    function maybe() { const now = Date.now(); if (now - _last < 5000) return; _last = now; loadRoomBgs(); }
    try { window.addEventListener('focus', maybe); document.addEventListener('visibilitychange', () => { if (!document.hidden) maybe(); }); } catch {}
  })();
  updateTitlebar();
  // History is restored from server via fetchAndRestoreHistory() on first WS connect
  connect();
  confRestoreDraft(currentRoomId);   // [CONF_NEEDTASK_RECOVER_V1] a cold load on this room gets its draft back too
  // [CONFERENCE_HISTORY_V1] Gated test hook — exposes internal handlers to a jsdom
  // behavioural test. Completely inert in production (window.__CCB_TEST__ is undefined).
  try {
    if (typeof window !== 'undefined' && window.__CCB_TEST__) {
      window.__ccbHooks = {
        handleMsg,
        get messagesEl() { return messagesEl; },
        get storedMsgData() { return storedMsgData; },
        get pendingConfSync() { return _pendingConfSync; },
        get busy() { return busy; },
        get activeConf() { return activeConf; },
        set activeConf(v) { activeConf = v; },
        get confStreamTurnId() { return confStreamTurnId; },
        set confStreamTurnId(v) { confStreamTurnId = v; },
        newMid, confRowMid, isConfMid, saveableRows, stampRow,
        fmtBaStamp, applyStamp, confDivider, renderOneStored,   // [BUBBLE_TS_V1]
        confPendAdd, confPendList, confPendGet, confPendResolve, confPendResolveMid,   // [CONF_USERROW_IDENTITY_V1]
        confPendRecover, confPendRecoverByText, confPendArm, confPendRearm, confPendSuspend,
        confIdentReady,
        get confSyncGraceArmed() { return _confSyncGraceArmed; },
        set confSyncGraceArmed(v) { _confSyncGraceArmed = v; },
        renderConfSync,
        appendMsg, appendToolMsg,
      };
    }
  } catch (e) {}
})();

/* [ORCH_UI_V1] Master-room orchestration panel.
   Self-contained: appended to app.js, owns its DOM, and stays invisible unless the
   current room is a master. Reads the room id from the same localStorage keys app.js
   uses, so it needs no access to app.js internals. */
(function orchUI() {
  'use strict';
  if (window.__ORCH_UI) return;
  window.__ORCH_UI = true;

  const POLL_MS = 4000;
  let graphRev = null, masterId = null, busy = false;

  function roomId() {
    const pinned = new URLSearchParams(location.search).get('room');
    return pinned || localStorage.getItem('bridge_session_id::' + (pinned || '')) ||
           localStorage.getItem('bridge_session_id') || localStorage.getItem('bridge_room_id');
  }

  const el = document.createElement('div');
  el.id = 'orch-panel';
  el.style.cssText = 'display:none;position:fixed;right:12px;bottom:12px;width:360px;max-height:70vh;' +
    'overflow:auto;background:#12161c;color:#dfe6ee;border:1px solid #2a3340;border-radius:10px;' +
    'font:12px/1.45 ui-monospace,Menlo,monospace;padding:10px;z-index:9998;box-shadow:0 8px 28px rgba(0,0,0,.45)';
  document.addEventListener('DOMContentLoaded', () => document.body.appendChild(el));
  if (document.body) document.body.appendChild(el);

  const CHIP = {
    queued: '#6b7280', spawning: '#6b7280', running: '#2563eb', 'awaiting-instructions': '#d97706',
    reporting: '#7c3aed', integrating: '#7c3aed', done: '#16a34a', failed: '#dc2626',
    cancelled: '#6b7280', 'timed-out': '#dc2626', parked: '#475569', closed: '#475569',
  };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  async function api(method, url, body) {
    const opt = { method, headers: {} };
    if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    if (graphRev != null) opt.headers['If-Match'] = String(graphRev);
    const r = await fetch(url, opt);
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  function render(g) {
    graphRev = g.graphRev;
    const rows = [];
    rows.push('<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">' +
      '<b>Orchestration</b><span style="opacity:.6">' + esc(g.targetRef || '') +
      ' · slots ' + g.slots.used + '/' + g.slots.max + ' · seats ' + g.seats + '</span></div>');

    // Plan awaiting approval — the FULL brief is editable before anything spawns.
    if (g.plan && !g.plan.approvedAt) {
      rows.push('<div style="border:1px solid #2a3340;border-radius:8px;padding:8px;margin-bottom:8px">' +
        '<div style="margin-bottom:6px"><b>Proposed plan</b> <span style="opacity:.6">rev ' + g.plan.planRev + '</span></div>' +
        '<textarea id="orch-plan-edit" style="width:100%;height:170px;background:#0b0e13;color:#dfe6ee;' +
        'border:1px solid #2a3340;border-radius:6px;padding:6px;font:11px/1.4 ui-monospace,monospace">' +
        esc(JSON.stringify(g.plan.subtasks, null, 2)) + '</textarea>' +
        '<div style="margin-top:6px;display:flex;gap:6px">' +
        '<button data-orch="save">Save edits</button>' +
        '<button data-orch="approve" style="background:#16a34a;color:#fff;border:0;border-radius:5px;padding:4px 10px">Approve &amp; spawn</button>' +
        '</div><div id="orch-err" style="color:#f87171;margin-top:4px"></div></div>');
    }

    if (!g.children.length) rows.push('<div style="opacity:.6">No children yet.</div>');
    for (const c of g.children) {
      const colour = CHIP[c.state] || '#6b7280';
      rows.push('<div style="border-top:1px solid #222a35;padding:6px 0">' +
        '<div><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:' + colour + ';margin-right:6px"></span>' +
        '<b>' + esc(c.title) + '</b> <span style="opacity:.55">' + esc(c.cid) + ' · ' + esc(c.mode) + '</span></div>' +
        '<div style="opacity:.7">' + esc(c.state) + (c.queueReason ? ' — ' + esc(c.queueReason) : '') +
        (c.conflict && c.conflict.length ? ' — conflict: ' + esc(c.conflict.join(', ')) : '') + '</div>' +
        (c.report ? '<div style="opacity:.7">“' + esc((c.report.summary || '').slice(0, 140)) + '”</div>' : '') +
        '<div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap">' +
        '<button data-orch="open" data-cid="' + esc(c.cid) + '">open room</button>' +
        (['done', 'failed', 'cancelled', 'timed-out', 'closed'].includes(c.state)
          ? '<button data-orch="reject" data-cid="' + esc(c.cid) + '">reject</button>'
          : '<button data-orch="cancel" data-cid="' + esc(c.cid) + '">cancel</button>' +
            '<button data-orch="park" data-cid="' + esc(c.cid) + '">park</button>') +
        (['parked', 'timed-out'].includes(c.state) ? '<button data-orch="resume" data-cid="' + esc(c.cid) + '">resume</button>' : '') +
        '</div></div>');
    }
    el.innerHTML = rows.join('');
    el.style.display = 'block';
  }

  el.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-orch]');
    if (!b || busy) return;
    const act = b.getAttribute('data-orch');
    const cid = b.getAttribute('data-cid');
    const err = el.querySelector('#orch-err');
    busy = true;
    try {
      if (act === 'open') { location.search = '?room=' + encodeURIComponent(cid ? (await currentGraph()).children.find(c => c.cid === cid).roomKey : ''); return; }
      if (act === 'save') {
        const subtasks = JSON.parse(el.querySelector('#orch-plan-edit').value);
        const g = await currentGraph();
        await api('PATCH', '/orch/v1/plans/' + masterId + '/' + g.plan.planId, { subtasks });
      } else if (act === 'approve') {
        const g = await currentGraph();
        await api('POST', '/orch/v1/plans/' + masterId + '/' + g.plan.planId + '/approve', { planRev: g.plan.planRev });
      } else {
        const text = act === 'reject' ? (prompt('Why is this report rejected?') || '') : '';
        if (act === 'reject' && !text) { busy = false; return; }
        await api('POST', '/orch/v1/children/' + masterId + '/' + cid + '/' + act, { text });
      }
      await poll();
    } catch (e) {
      if (err) err.textContent = e.message;
      else console.warn('[ORCH_UI_V1]', e.message);
    } finally { busy = false; }
  });

  let lastGraph = null;
  async function currentGraph() { return lastGraph || (lastGraph = (await api('GET', '/orch/v1/graph/' + masterId))); }

  async function poll() {
    const id = roomId();
    if (!id) { el.style.display = 'none'; return; }
    try {
      const r = await fetch('/orch/v1/room/' + encodeURIComponent(id));
      if (!r.ok) { el.style.display = 'none'; return; }      // route absent: stay invisible
      const j = await r.json();
      if (!j.masterId) { masterId = null; el.style.display = 'none'; return; }
      masterId = j.masterId; lastGraph = j.graph;
      render(j.graph);
    } catch (e) { el.style.display = 'none'; }
  }

  setInterval(poll, POLL_MS);
  setTimeout(poll, 800);
})();
