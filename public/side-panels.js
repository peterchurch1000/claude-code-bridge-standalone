/* [SIDE_PANELS_V1] Side panels for the Bridge: 🗂 Projects, 📥 Inbox Triage and ⚖ Decisions open as
 * panels beside the Tasks panel (same level, slide out to the left of the chat) instead of covering
 * the whole screen. Each has a toggle in the main header next to the Tasks button, a drag handle on
 * its chat-facing edge, and remembers whether it was open and how wide it was (per browser).
 *
 * Contract with the boards: a board builds its own root element as before and, instead of
 * document.body.appendChild(root), calls bridgePanels.mount(id, root, closeFn). Its own close
 * function calls bridgePanels.closed(id) after removing the root. bridgePanels.toggle(id) opens a
 * closed panel through the board's registered opener, or closes an open one through closeFn.
 * Loaded BEFORE app.js / inbox-triage.js / projects.js.
 */
(function () {
  'use strict';
  if (window.bridgePanels) return;
  const LS = 'ccb-side-panels';
  const MOBILE_BP = 820;
  const DEFS = {
    // order: lower = further left. The Tasks panel is order -1.
    projects:  { title: 'Projects',      icon: '🗂', order: -2, opener: () => window.bridgeShowProjects },
    inbox:     { title: 'Inbox triage',  icon: '📥', order: -3, opener: () => window.openInbox },
    decisions: { title: 'Decisions',     icon: '⚖', order: -4, opener: () => window.openDecisions },
  };
  const state = (function () { try { const o = JSON.parse(localStorage.getItem(LS) || '{}'); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; } })();
  const save = () => { try { localStorage.setItem(LS, JSON.stringify(state)); } catch (e) {} };
  const mounted = {};   // id -> { root, close }
  const clampW = px => Math.max(260, Math.min(px, Math.round(window.innerWidth * 0.6)));
  const mobile = () => window.innerWidth <= MOBILE_BP;

  const CSS = `
.side-panel{display:none;flex-direction:column;overflow:hidden;flex:0 1 auto;width:26vw;min-width:260px;max-width:none;
  background:var(--room-bg,#11161f);border-right:1px solid var(--border,#2c323d);position:relative}
.side-panel.sp-open{display:flex}
.side-panel > .sp-body{flex:1 1 auto;min-height:0;overflow:auto;position:relative}
.sp-divider{display:none;width:5px;background:var(--divider-col,#2c323d);cursor:col-resize;flex-shrink:0;transition:background .15s}
.sp-divider:hover,.sp-divider.dragging{background:var(--accent,#7d9bff)}
.side-panel.sp-open + .sp-divider{display:block}
/* Boards that were full-screen overlays become ordinary content inside a panel. */
.side-panel .ibx,.side-panel .prj{position:relative!important;inset:auto!important;z-index:auto!important;min-height:100%;height:auto;overflow:visible}
.side-panel .ibx .topbar,.side-panel .prj .topbar{position:sticky;top:0}
.side-panel .ibx .wrap,.side-panel .prj .wrap{padding-left:14px!important;padding-right:14px!important}
.side-panel .ibx,.side-panel .prj{font-size:13px;line-height:1.45}
.side-panel .ibx .wrap > h1,.side-panel .prj .wrap > h1{display:none}
.side-panel .ibx .wrap,.side-panel .prj .wrap{padding-top:10px!important}
.side-panel .ibx .sub,.side-panel .prj .sub{font-size:12px;margin:0 0 10px}
.side-panel .ibx .strip{grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:6px;margin:8px 0}
.side-panel .ibx .tile{padding:6px 8px}
.side-panel .ibx .tile b{font-size:1.15em}
.side-panel .ibx .topbar button,.side-panel .prj .topbar button{min-height:28px;padding:2px 8px;font-size:13px}
.side-panel .prj .card{padding:10px 12px}
.side-panel .task-confirm.sp-dc{max-width:none!important;width:100%!important;max-height:none!important;min-height:100%;border:0!important;border-radius:0!important;box-shadow:none!important;box-sizing:border-box}
.sp-toggle{background:none;border:1px solid var(--border);color:var(--text-dim);border-radius:4px;padding:3px 6px;font-size:12px;line-height:1;
  display:flex;align-items:center;justify-content:center;cursor:pointer;transition:color .2s,border-color .2s;position:relative}
.sp-toggle:hover,.sp-toggle.active{color:var(--accent);border-color:var(--accent)}
.sp-toggle .sp-badge{display:none;position:absolute;top:-5px;right:-6px;min-width:14px;height:14px;padding:0 3px;border-radius:7px;color:#fff;font:600 9px/14px system-ui,sans-serif;text-align:center}
.sp-toggle .sp-badge.on{display:block}
@media (max-width:${MOBILE_BP}px){
  .side-panel.sp-open{position:fixed;left:0;right:0;bottom:0;top:var(--sp-top,34px);width:100%!important;min-width:0;z-index:9000;border-right:0;border-top:1px solid var(--border)}
  .sp-divider,.side-panel.sp-open + .sp-divider{display:none}
  .sp-toggle{width:23px;height:21px;padding:0;border-radius:6px;font-size:12px;box-sizing:border-box;flex-shrink:0}
}`;

  function ensureDom(id) {
    let p = document.getElementById('sp-' + id);
    if (p) return p;
    const app = document.getElementById('app') || document.body;
    p = document.createElement('div');
    p.id = 'sp-' + id; p.className = 'side-panel'; p.style.order = String(DEFS[id].order);
    p.setAttribute('aria-label', DEFS[id].title);
    const body = document.createElement('div'); body.className = 'sp-body'; p.appendChild(body);
    const dv = document.createElement('div'); dv.className = 'sp-divider'; dv.style.order = String(DEFS[id].order);
    dv.title = 'Drag to resize';
    const tp = document.getElementById('tasks-panel');
    if (tp && tp.parentNode === app) { app.insertBefore(p, tp); app.insertBefore(dv, tp); } else { app.appendChild(p); app.appendChild(dv); }
    wireDrag(id, p, dv);
    return p;
  }
  function wireDrag(id, p, dv) {
    let drag = false;
    dv.addEventListener('mousedown', e => {
      drag = true; dv.classList.add('dragging'); e.preventDefault();
      const f = document.getElementById('vnc-frame'); if (f) f.style.pointerEvents = 'none';
    });
    window.addEventListener('mousemove', e => {
      if (!drag) return;
      p.style.width = clampW(e.clientX - p.getBoundingClientRect().left) + 'px';
    });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = false; dv.classList.remove('dragging');
      const f = document.getElementById('vnc-frame'); if (f) f.style.pointerEvents = '';
      const n = parseInt(p.style.width, 10);
      if (Number.isFinite(n)) { state[id] = Object.assign({}, state[id], { w: n }); save(); }
    });
  }
  function applyWidth(id) {
    const p = document.getElementById('sp-' + id); if (!p) return;
    const n = parseInt((state[id] || {}).w, 10);
    p.style.width = (!mobile() && Number.isFinite(n) && n > 0) ? clampW(n) + 'px' : '';
  }
  function setToggle(id, on) {
    document.querySelectorAll('[data-sp-toggle="' + id + '"]').forEach(b => b.classList.toggle('active', !!on));
  }
  function setMobileTop() {
    try { const h = document.getElementById('chat-header'); if (h) document.documentElement.style.setProperty('--sp-top', Math.round(h.getBoundingClientRect().bottom) + 'px'); } catch (e) {}
  }

  const api = {
    isOpen(id) { return !!mounted[id]; },
    /** A board hands over its root element. Replaces anything already mounted for that id. */
    mount(id, root, closeFn) {
      if (!DEFS[id]) { document.body.appendChild(root); return; }
      if (mounted[id] && mounted[id].root !== root) { const prev = mounted[id]; delete mounted[id]; try { prev.close && prev.close(); } catch (e) {} }
      // On a phone only one panel fits: close the others.
      if (mobile()) Object.keys(mounted).forEach(k => { if (k !== id) api.close(k); });
      const p = ensureDom(id);
      const body = p.querySelector('.sp-body');
      body.textContent = '';
      body.appendChild(root);
      mounted[id] = { root, close: closeFn };
      p.classList.add('sp-open');
      applyWidth(id); setMobileTop();
      setToggle(id, true);
      state[id] = Object.assign({}, state[id], { open: 1 }); save();
    },
    /** The board closed itself (its root is already removed). */
    closed(id) {
      delete mounted[id];
      const p = document.getElementById('sp-' + id);
      if (p) { p.classList.remove('sp-open'); const b = p.querySelector('.sp-body'); if (b) b.textContent = ''; }
      setToggle(id, false);
      state[id] = Object.assign({}, state[id], { open: 0 }); save();
    },
    close(id) {
      const m = mounted[id];
      if (m && m.close) { try { m.close(); } catch (e) {} }
      if (mounted[id]) api.closed(id);   // board's close didn't report back
    },
    open(id) {
      if (mounted[id]) return;
      const fn = DEFS[id] && DEFS[id].opener();
      if (typeof fn === 'function') fn();
    },
    toggle(id) { if (mounted[id]) api.close(id); else api.open(id); },
  };
  window.bridgePanels = api;

  function addToggles() {
    const anchor = document.getElementById('btn-tasks');
    if (!anchor || document.querySelector('[data-sp-toggle]')) return;
    let after = anchor;
    ['decisions', 'inbox', 'projects'].reverse().forEach(id => {
      const b = document.createElement('button');
      b.className = 'sp-toggle'; b.type = 'button';
      b.setAttribute('data-sp-toggle', id);
      b.title = 'Toggle ' + DEFS[id].title.toLowerCase() + ' panel';
      b.setAttribute('aria-label', b.title);
      b.textContent = DEFS[id].icon;
      const badge = document.createElement('span'); badge.className = 'sp-badge'; b.appendChild(badge);
      b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); api.toggle(id); });
      after.insertAdjacentElement('afterend', b); after = b;
    });
    // Mirror the existing counts (kept on the Tasks-header buttons) onto the header toggles.
    const mirror = (srcId, id, color) => {
      const src = document.getElementById(srcId); if (!src) return;
      const upd = () => {
        const b = document.querySelector('[data-sp-toggle="' + id + '"] .sp-badge'); if (!b) return;
        const t = (src.textContent || '').trim();
        const vis = t && getComputedStyle(src).display !== 'none';
        b.textContent = vis ? t : ''; b.style.background = color; b.classList.toggle('on', !!vis);
      };
      new MutationObserver(upd).observe(src, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['style'] });
      upd();
    };
    mirror('inbox-count', 'inbox', '#2f5bd3');
    mirror('decisions-count', 'decisions', '#c0362c');
  }

  function init() {
    if (!document.getElementById('side-panels-css')) { const st = document.createElement('style'); st.id = 'side-panels-css'; st.textContent = CSS; document.head.appendChild(st); }
    addToggles();
    window.addEventListener('resize', () => { Object.keys(mounted).forEach(applyWidth); setMobileTop(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  // Reopen the panels that were open last time, once every board's script has run.
  window.addEventListener('load', () => {
    setTimeout(() => {
      const want = Object.keys(DEFS).filter(id => state[id] && state[id].open);
      (mobile() ? want.slice(0, 1) : want).forEach(id => { try { api.open(id); } catch (e) {} });
    }, 300);
  });
})();
