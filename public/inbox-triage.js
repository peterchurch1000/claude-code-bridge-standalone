/* [INBOX_TRIAGE_V1] Inbox Triage page for the Bridge (opened from the 📥 button in the Tasks header).
 * A copy of the claude.ai Inbox Triage board (https://claude.ai/artifact/JmYaJWRV1WS6KEJBMj7mdp):
 * same cards, four choices (existing task / new task / quick reply / archive), confidence, summary,
 * editable draft and task picker. Data: /tasks/inbox (bridge proxy -> Laravel InboxTriageController,
 * table inbox_triage_cards). The picker reads the live `tasks` table. Confirming only records Peter's
 * decision; the inbox-action worker [INBOX_ACTION_V1] actions + files confirmed cards within ~15 s and writes `actioned`. Nothing is ever sent.
 * Separate from the ⚖ Decisions modal on purpose. Deep link: ?inbox=1 opens it on load.
 */
(function () {
  'use strict';
  if (window.__inboxTriageLoaded) return; window.__inboxTriageLoaded = true;
  const API = (window.BRIDGE_CONFIG && window.BRIDGE_CONFIG.basePath || '').replace(/\/$/, '') + '/tasks/inbox';

  const CSS = `
.ibx{--bg:#12151b;--surface:#1a1e26;--line:#2c323d;--fg:#e6e9ef;--muted:#9aa2b2;--accent:#7d9bff;
  --c-existing:#9aa6ff;--c-existing-bg:#262c52;--c-new:#5fd0bd;--c-new-bg:#173a35;--c-reply:#f0b35c;--c-reply-bg:#3d2c14;
  --c-archive:#a3aab8;--c-archive-bg:#272b33;--c-gift:#e7a3cf;--c-gift-bg:#3a2234;--ok:#6fd38c;--ok-bg:#183323;--wa:#5fd394;--wa-bg:#163626;color-scheme:dark;
  --font:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"IBM Plex Mono",ui-monospace,Menlo,Consolas,monospace;
  position:fixed;inset:0;z-index:100000;overflow:auto;-webkit-overflow-scrolling:touch;background:var(--bg);color:var(--fg);
  font-family:var(--font);font-size:15px;line-height:1.5;text-align:left}
[data-theme="light"] .ibx{--bg:#f5f6f8;--surface:#fff;--line:#dfe2e8;--fg:#1d2330;--muted:#5d6577;--accent:#2f5bd3;
  --c-existing:#3b4fd8;--c-existing-bg:#e8ebfd;--c-new:#0f7a6b;--c-new-bg:#e0f3ef;--c-reply:#a35a00;--c-reply-bg:#fbefdc;
  --c-archive:#646b7a;--c-archive-bg:#eceef2;--c-gift:#9c2f72;--c-gift-bg:#f8e4f0;--ok:#1d7a3a;--ok-bg:#e3f4e8;--wa:#12804a;--wa-bg:#e0f4e8;color-scheme:light}
.ibx *{box-sizing:border-box}
.ibx .topbar{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:8px;padding:8px max(12px,env(safe-area-inset-right,0px)) 8px max(12px,env(safe-area-inset-left,0px));padding-top:max(8px,env(safe-area-inset-top,0px));background:var(--surface);border-bottom:1px solid var(--line)}
.ibx .topbar b{font-weight:600;font-size:14px;margin-right:auto}
.ibx .topbar button{font:inherit;font-size:14px;background:transparent;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:4px 10px;cursor:pointer;min-height:32px}
.ibx .wrap{max-width:920px;margin:0 auto;padding-block:22px 64px;padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px))}
.ibx h1{font-size:1.6em;font-weight:600;margin:0;letter-spacing:-.01em;color:var(--fg)}
.ibx .sub{color:var(--muted);margin:4px 0 0}
.ibx .strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin:22px 0 10px}
.ibx .tile{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:2px;cursor:pointer;text-align:left;font:inherit;color:inherit}
.ibx .tile:focus-visible,.ibx button:focus-visible,.ibx select:focus-visible,.ibx textarea:focus-visible,.ibx input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.ibx .tile b{font-size:1.4em;font-variant-numeric:tabular-nums;font-weight:600}
.ibx .tile span{font-size:.8em;color:var(--muted)}
.ibx .tile i{font-style:normal;font-size:.75em;color:var(--muted)}
.ibx .tile.existing b{color:var(--c-existing)}.ibx .tile.new b{color:var(--c-new)}.ibx .tile.reply b{color:var(--c-reply)}.ibx .tile.archive b{color:var(--c-archive)}.ibx .tile.gift b{color:var(--c-gift)}
.ibx .bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0 4px}
.ibx .bar label{font-size:.85em;color:var(--muted);display:flex;gap:6px;align-items:center}
.ibx .status{font-size:.85em;color:var(--muted);margin-left:auto}
.ibx section{margin-top:30px}
.ibx section > header{display:flex;flex-wrap:wrap;gap:10px;align-items:baseline;justify-content:space-between;border-bottom:1px solid var(--line);padding-bottom:6px;margin-bottom:12px;position:static;background:none}
.ibx section h2{font-size:1.05em;margin:0;font-weight:600;color:var(--fg)}
.ibx section h2 small{font-weight:400;color:var(--muted);font-size:.85em;margin-left:6px}
.ibx .hint{color:var(--muted);font-size:.85em;margin:0 0 12px}
.ibx .list{display:flex;flex-direction:column;gap:10px}
.ibx .card{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:14px 16px;display:flex;flex-direction:column;gap:8px;min-width:0}
.ibx .card.done{opacity:.62}
.ibx .card.compact{padding:9px 14px;gap:4px}
.ibx .top{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:baseline}
.ibx .from{font-weight:600;min-width:0;overflow-wrap:anywhere}
.ibx .date{font-family:var(--mono);font-size:.78em;color:var(--muted)}
.ibx .acct{font-size:.72em;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:0 5px}
.ibx .acct.wa{color:var(--wa);background:var(--wa-bg);border-color:var(--wa);font-weight:600}
.ibx .box.wa{border-color:var(--wa)}
.ibx .subj{font-weight:500;overflow-wrap:anywhere}
.ibx .summary{color:var(--fg);margin:0;overflow-wrap:anywhere}
.ibx .compact .summary{color:var(--muted);font-size:.85em}
.ibx .pill{display:inline-flex;align-items:center;gap:4px;font-size:.75em;font-weight:600;border-radius:999px;padding:1px 9px}
.ibx .pill.existing{color:var(--c-existing);background:var(--c-existing-bg)}
.ibx .pill.new{color:var(--c-new);background:var(--c-new-bg)}
.ibx .pill.reply{color:var(--c-reply);background:var(--c-reply-bg)}
.ibx .pill.archive{color:var(--c-archive);background:var(--c-archive-bg)}
.ibx .pill.gift{color:var(--c-gift);background:var(--c-gift-bg)}
.ibx .pill.ok{color:var(--ok);background:var(--ok-bg)}
.ibx .conf{font-size:.72em;color:var(--muted)}
.ibx .conf.low{color:var(--c-reply);font-weight:600}
.ibx .box{border-left:3px solid var(--line);padding:2px 0 2px 10px;font-size:.9em}
.ibx .box.existing{border-color:var(--c-existing)}.ibx .box.new{border-color:var(--c-new)}.ibx .box.reply{border-color:var(--c-reply)}
.ibx .box .lbl{font-size:.72em;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);display:block}
.ibx .controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.ibx .seg{display:inline-flex;border:1px solid var(--line);border-radius:6px;overflow:hidden;max-width:100%}
.ibx .seg button{border:0;background:transparent;color:var(--muted);font:inherit;font-size:.8em;padding:5px 10px;cursor:pointer;min-height:32px}
.ibx .seg button+button{border-left:1px solid var(--line)}
.ibx .seg button[aria-pressed="true"].existing{background:var(--c-existing-bg);color:var(--c-existing);font-weight:600}
.ibx .seg button[aria-pressed="true"].new{background:var(--c-new-bg);color:var(--c-new);font-weight:600}
.ibx .seg button[aria-pressed="true"].reply{background:var(--c-reply-bg);color:var(--c-reply);font-weight:600}
.ibx .seg button[aria-pressed="true"].archive{background:var(--c-archive-bg);color:var(--c-archive);font-weight:600}
.ibx .seg button[aria-pressed="true"].gift{background:var(--c-gift-bg);color:var(--c-gift);font-weight:600}
.ibx .seg{flex-wrap:wrap}.ibx .box.gift{border-color:var(--c-gift)}
.ibx .tile.forward b{color:var(--c-gift)}.ibx .pill.forward{color:var(--c-gift);background:var(--c-gift-bg)}.ibx .seg button[aria-pressed="true"].forward{background:var(--c-gift-bg);color:var(--c-gift);font-weight:600}.ibx .box.forward{border-color:var(--c-gift)}
.ibx .fwrow{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin-top:6px}.ibx .fwrow b{min-width:9em}.ibx .fwrow input{flex:1 1 14em;min-width:0}.ibx .fwrow .pdf{font-size:12px;opacity:.75}.ibx .fwrow .how{font-size:12px;opacity:.7;flex-basis:100%}.ibx .fwrow .how.bad{color:#c0392b;opacity:1}
/* [INBOX_SOURCE_V1] mailbox + sender address on every card */
.ibx .src{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline;font-size:.82em;color:var(--muted);min-width:0}
.ibx .mbox{font-size:.8em;font-weight:600;letter-spacing:.03em;border-radius:4px;padding:0 6px;border:1px solid currentColor}
.ibx .mbox.adlux{color:var(--c-existing)}.ibx .mbox.personal{color:var(--c-gift)}.ibx .mbox.castle{color:var(--c-new)}.ibx .mbox.whatsapp{color:var(--wa);background:var(--wa-bg)}
.ibx .addr{font-family:var(--mono);overflow-wrap:anywhere}
.ibx .btn{font:inherit;font-size:.85em;border-radius:6px;padding:6px 14px;cursor:pointer;border:1px solid var(--accent);background:var(--accent);color:var(--surface);font-weight:500;min-height:32px}
.ibx .btn.ghost{background:transparent;color:var(--accent)}
/* [INBOX_REOPEN_V1] a closed task picked in Log into task */
.ibx select.closed{border-color:#d64545!important;color:#d64545;font-weight:600;outline:1px solid #d64545}
.ibx .btn.reopen{background:#d64545;border-color:#d64545;color:#fff}
.ibx .reopen-note{color:#d64545;font-size:.85em;font-weight:600}
/* [INBOX_RULES_V1] Always-archive rules */
.ibx .rulebox{border:1px dashed var(--c-archive);border-radius:6px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;font-size:.9em}
.ibx .rulebox label{display:flex;gap:6px;align-items:center;overflow-wrap:anywhere}
.ibx .rulebox input[type=text]{width:100%}
.ibx .rulebox.special{border-color:var(--accent)}
.ibx .rulebox textarea{width:100%;box-sizing:border-box;min-height:70px}
.ibx .sprule{align-self:flex-start;font-size:.75em;color:var(--accent);border:1px solid var(--accent);border-radius:999px;padding:1px 8px}
.ibx p.summary.special{white-space:pre-line}
.ibx .rules h4{margin:10px 0 2px;font-size:1em}
.ibx .rules .instr{display:block;color:var(--fg);font-style:italic;margin-top:2px;white-space:pre-line}
.ibx .rules{border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:8px 0;background:var(--surface);font-size:.9em}
.ibx .rules li{display:flex;gap:8px;align-items:baseline;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.ibx .rules ul{list-style:none;margin:6px 0 0;padding:0}
.ibx .btn:disabled{opacity:.5;cursor:default}
.ibx select,.ibx textarea,.ibx input[type=text]{font:inherit;font-size:.88em;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:6px 8px;max-width:100%}
.ibx select{min-width:0;width:100%}
.ibx .tpick{display:flex;flex-direction:column;gap:4px;min-width:0}
.ibx .tpick .tsearch{width:100%;box-sizing:border-box;font:inherit;font-size:.88em;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:6px 8px}
.ibx .tpick select[size]{padding:2px}
.ibx .tsearch-n{font-size:.75em;color:var(--muted)}
/* [INBOX_TASKCOMBO_V1] one searchable task box */
.ibx .tcombo{position:relative;min-width:0}
.ibx .tcombo .tcombo-in{width:100%;box-sizing:border-box;padding-right:30px;text-overflow:ellipsis;cursor:pointer}
.ibx .tcombo .tcombo-in:focus{cursor:text;outline:none;border-color:var(--accent)}
.ibx .tcombo .tcombo-in.closed{border-color:#d64545!important;color:#d64545;font-weight:600;outline:1px solid #d64545}
.ibx .tcombo-caret{position:absolute;right:1px;top:1px;bottom:1px;width:28px;border:0;background:transparent;color:var(--muted);cursor:pointer;font-size:.85em;border-radius:0 6px 6px 0}
.ibx .tcombo-list{position:absolute;z-index:40;top:calc(100% + 3px);left:0;right:0;max-height:min(320px,50vh);overflow-y:auto;background:var(--surface);border:1px solid var(--line);border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.35);padding:4px 0;font-size:.88em}
.ibx .tcombo-list[hidden]{display:none}
.ibx .tcombo-g{position:sticky;top:-4px;background:var(--surface);color:var(--muted);font-size:.78em;font-weight:600;padding:6px 10px 3px}
.ibx .tcombo-o{padding:6px 10px;cursor:pointer;overflow-wrap:anywhere;color:var(--fg)}
.ibx .tcombo-o.hi{background:color-mix(in srgb,var(--accent) 22%,transparent)}
.ibx .tcombo-o.sel{font-weight:600}
.ibx .tcombo-o.sel::before{content:'✓ ';color:var(--accent)}
.ibx .tcombo-o.closed{color:#d64545}
.ibx .tcombo-empty{padding:8px 10px;color:var(--muted)}
.ibx textarea{width:100%;min-height:110px;resize:vertical;font-family:var(--font)}
.ibx input[type=text]{width:100%}
.ibx .field{display:flex;flex-direction:column;gap:4px;min-width:0}
.ibx .field > span{font-size:.75em;color:var(--muted)}
.ibx a.open{font-size:.8em;color:var(--accent);text-decoration:none}
.ibx a.open:hover{text-decoration:underline}
.ibx .empty{background:var(--surface);border:1px dashed var(--line);border-radius:8px;padding:18px;color:var(--muted)}
.ibx .toggle{font:inherit;font-size:.85em;background:none;border:0;color:var(--accent);cursor:pointer;padding:0}
.ibx .groupname{font-size:.8em;color:var(--muted);margin:14px 0 6px;font-weight:600}
@media (max-width:640px){.ibx .strip{grid-template-columns:repeat(2,minmax(0,1fr))}.ibx .status{margin-left:0;width:100%}.ibx h1{font-size:1.35em}}
@media (prefers-reduced-motion: reduce){.ibx *{transition:none!important}}
.ibx .pill.defer{color:var(--c-reply);background:var(--c-reply-bg)}
.ibx-defer-menu{position:fixed;z-index:100001;min-width:220px;max-width:calc(100vw - 16px);background:#1a1e26;color:#e6e9ef;border:1px solid #2c323d;border-radius:8px;padding:4px 0;box-shadow:0 8px 24px rgba(0,0,0,.35);font:14px system-ui,-apple-system,sans-serif}
[data-theme="light"] .ibx-defer-menu{background:#fff;color:#1d2330;border-color:#dfe2e8}
.ibx-defer-menu .h{font-size:11px;text-transform:uppercase;letter-spacing:.05em;opacity:.6;padding:6px 12px 4px}
.ibx-defer-menu button{display:block;width:100%;text-align:left;background:none;border:0;color:inherit;font:inherit;padding:9px 12px;cursor:pointer}
.ibx-defer-menu button:hover,.ibx-defer-menu button:focus-visible{background:rgba(127,127,127,.18);outline:none}
#btn-inbox{position:relative}
#inbox-count{display:none;position:absolute;top:-4px;right:-6px;min-width:15px;height:15px;padding:0 3px;border-radius:8px;background:#2f5bd3;color:#fff;font:600 10px/15px system-ui,sans-serif;text-align:center}`;

  const CATS = [
    { k: 'existing', name: 'Reply on an existing task', short: 'Existing task', hint: 'Matches a task you already have. Confirming logs the email into that task, re-queues it, and files the email. For WhatsApp, it logs the messages on the task and wakes its room.' },
    { k: 'new', name: 'Needs a new task', short: 'New task', hint: 'Something for you to do with no task yet. Confirming creates the task (P1) and files the email.' },
    { k: 'reply', name: 'One-shot reply', short: 'Quick reply', hint: 'A single reply resolves it. Confirming puts the draft in your Drafts for you to send, then files the email.' },
    { k: 'archive', name: 'Archive', short: 'Archive', hint: 'Nothing for you to do. Confirming moves it to Processed.' },
    { k: 'forward', name: 'Forward gift notice', short: 'Forward gift', hint: 'A Care Meeting gift notice. Confirming SENDS each person named their own PDF (address from the Emails tab, column D), then files it to 5. Processed. Personal Gmail only.' }, // [INBOX_GIFTFWD_V1]
    { k: 'gift', name: 'Gift archive', short: 'Gift archive', hint: 'A thank-you for a gift. Confirming files it to "2. David Holder" in your personal Gmail (not Processed, no task). Personal Gmail only.' }, // [INBOX_GIFT_V1]
  ];
  const GIFT_ACCTS = ['personal', 'ar']; // [INBOX_GIFT_V1] only personal Gmail has the gift folder
  // [INBOX_SOURCE_V1] which inbox a card came from, and the sender's address
  const MBOX = { adlux: 'Adlux', personal: 'Personal', ar: 'Personal', castle: 'Castle', whatsapp: 'WhatsApp' };
  const MBOX_ADDR = { adlux: 'peter@adlux.co.nz', personal: 'peter.church.ar@gmail.com', ar: 'peter.church.ar@gmail.com', castle: 'Castle Gmail' };
  // [INBOX_RULES_V1] subject words for a rule: drop Re:/Fw:, numbers, dates, months and days
  const RULE_STOP = /^(re|fw|fwd|rv|tr|the|a|an|of|for|to|and|y|de|la|el|en|del|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|lunes|martes|miercoles|jueves|viernes|sabado|domingo)$/i;
  const ruleWords = subj => String(subj || '').replace(/^\s*((re|fw|fwd|rv|tr)\s*:\s*)+/i, '').split(/[^\p{L}\p{N}]+/u).filter(w => w && !/\d/.test(w) && !RULE_STOP.test(w) && w.length > 1).slice(0, 6).join(' ');
  const ruleText = r => `${MBOX[r.account] || r.account} · ${r.match === 'domain' ? 'anyone @' + r.sender : r.sender}${r.subject ? ' · subject has "' + r.subject + '"' : ' · any subject'}`;
  function sender(d) {
    const f = String(d.from || '').trim(), m = /<([^>]+)>/.exec(f);
    let addr = m ? m[1].trim() : (/^[^\s<>@]+@[^\s<>@]+$/.test(f) ? f : '');
    let name = f.replace(/<[^>]*>/, '').replace(/"/g, '').trim();
    if (d.account === 'whatsapp') { const num = String(d.number || '').replace(/[^\d]/g, ''); addr = num ? '+' + num : ''; name = name.replace(/\s*\(not in contacts\)\s*$/, ''); }
    return { name: name && name !== addr ? name : '', addr };
  }
  const catName = k => (CATS.find(c => c.k === k) || {}).short || k;
  const el = (tag, attrs = {}, ...kids) => { const n = document.createElement(tag); for (const [a, v] of Object.entries(attrs)) { if (a === 'class') n.className = v; else if (a.startsWith('on')) n.addEventListener(a.slice(2), v); else if (v !== false && v != null) n.setAttribute(a, v === true ? '' : v); } for (const k of kids.flat()) { if (k == null) continue; n.append(k.nodeType ? k : document.createTextNode(String(k))); } return n; };
  const safeUrl = u => (typeof u === 'string' && u.startsWith('https://')) ? u : null;
  const isPending = d => d.status !== 'confirmed' && !d.actioned;
  // [INBOX_DEFER_V1] Defer = the Tasks menu's "Schedule forward" (app.js deferTask / scheduleTaskDate), plus 60 days
  const DEFER_DAYS = [1, 3, 7, 15, 30, 60];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const ddMmm = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? `${m[3]}-${MON[+m[2] - 1]}` : s; };
  const baToday = () => (window.bridgeBaDate ? window.bridgeBaDate(0) : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date()));

  async function api(path, method, body) {
    const opts = { method: method || 'GET', cache: 'no-store', headers: {} };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(API + path, opts);
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) { const err = new Error((j && j.error) || ('HTTP ' + r.status)); err.status = r.status; throw err; }
    return j;
  }

  function setBadge(cards) {
    const b = document.getElementById('inbox-count'); if (!b) return;
    const n = cards.filter(isPending).length;
    b.textContent = n > 0 ? String(n) : ''; b.style.display = n > 0 ? 'block' : 'none';
    const btn = document.getElementById('btn-inbox');
    if (btn) btn.title = n > 0 ? `Inbox triage: ${n} to confirm` : 'Inbox triage: nothing to confirm';
  }
  async function refreshBadge() { try { const d = await api(''); setBadge(d.cards || []); } catch (e) {} }

  let openRoot = null;
  function openInbox() {
    if (openRoot) return;
    let emails = new Map(), tasks = [];
    const local = new Map();   // unsaved edits per card
    const dropped = new Set();   // [SMOOTH_CARDS_V1] ids removed right after you acted; background refreshes keep them gone until ↻
    const redraftSeen = new Set(); let fastPoll = null;   // [INBOX_REDRAFT_V1]
    let hideDone = false; try { hideDone = localStorage.getItem('triage.hideDone') === '1'; } catch (e) {}
    let showProc = false;
    const collapsed = new Set(['archive']);

    const rulesBtn = el('button', { class: 'btn ghost', title: 'Emails matching these rules are filed to Processed automatically before each sweep', onclick: () => { showRules = !showRules; renderRules(); } }, 'Always-archive rules');
    const rulesPanel = el('div', {});
    const root = el('div', { class: 'ibx', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Inbox Triage' });
    const statusEl = el('span', { class: 'status', role: 'status' }, 'Loading your inbox…');
    const strip = el('div', { class: 'strip' });
    const sections = el('div', {}, el('div', { class: 'empty' }, 'Waiting for the inbox data. Threads appear here grouped by suggested category once it loads.'));
    const hideCb = el('input', { type: 'checkbox' }); hideCb.checked = hideDone;
    const procCb = el('input', { type: 'checkbox' });
    hideCb.addEventListener('change', e => { hideDone = e.target.checked; try { localStorage.setItem('triage.hideDone', hideDone ? '1' : '0'); } catch (_) {} render(); });
    procCb.addEventListener('change', e => { showProc = e.target.checked; render(); });
    const close = () => { clearInterval(poll); document.removeEventListener('keydown', esc); root.remove(); openRoot = null; document.documentElement.style.overflow = prevOverflow; setBadge([...emails.values()]); if (window.bridgePanels) window.bridgePanels.closed('inbox'); };   // [SIDE_PANELS_V1]
    function esc(e) { if (e.key === 'Escape' && !/^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '')) close(); }
    root.append(
      el('div', { class: 'topbar' }, el('b', {}, '📥 Inbox Triage'),
        el('button', { title: 'Reload', onclick: () => load(true) }, '↻'),
        el('button', { title: 'Close (Esc)', 'aria-label': 'Close', onclick: close }, '✕')),
      el('div', { class: 'wrap' },
        el('h1', {}, 'Inbox Triage'),
        el('p', { class: 'sub' }, 'Adlux Outlook, personal Gmail, Castle Gmail and WhatsApp, filled by each triage sweep. Each thread has a suggested category. Confirm it, or change the category or task first. Claude actions the confirmed ones on the next sweep. Nothing is sent from here.'),
        strip,
        el('div', { class: 'bar' }, el('label', {}, hideCb, ' Hide confirmed'), el('label', {}, procCb, ' Show processed'), rulesBtn, statusEl),
        rulesPanel,
        sections));
    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    if (window.bridgePanels) window.bridgePanels.mount('inbox', root, close); else document.body.appendChild(root);   // [SIDE_PANELS_V1] side panel, not full screen
    openRoot = root;
    document.addEventListener('keydown', esc);
    const setStatus = t => { statusEl.textContent = t; };

    function current(id) {
      const d = emails.get(id), l = local.get(id) || {}, dec = d.decision || {};
      return {
        cat: l.cat ?? dec.cat ?? d.suggested,
        taskId: l.taskId ?? dec.taskId ?? (d.task && d.task.id) ?? '',
        newtask: l.newtask ?? dec.newtask ?? d.newtask ?? String(d.subject || '').replace(/^((re|fw|fwd|rv)\s*:\s*)+/i, '').replace(/^WhatsApp:\s*/, '').trim(), // [INBOX_CONFIRM_MSG_V1] prefilled from the subject
        draft: l.draft ?? dec.draft ?? d.draft ?? '',
        note: l.note ?? dec.note ?? '',
        forward: l.forward ?? dec.forward ?? (d.forward || []).map(r => ({ name: r.name, email: r.email || '', pdf: r.pdf || '', how: r.how || '' })) }; // [INBOX_GIFTFWD_V1]
    }
    const isClosed = tid => !!tid && !tasks.some(t => t.id === tid); // [INBOX_REOPEN_V1] picker only lists open tasks
    let rules = [], showRules = false; const ruleForm = new Map(); // [INBOX_RULES_V1]
    const cardMsg = new Map(); // [INBOX_CONFIRM_MSG_V1] why Confirm didn't go through, shown on the card itself
    function renderRules() {
      const arch = rules.filter(r => (r.kind || 'archive') === 'archive'), spec = rules.filter(r => r.kind === 'special'); // [INBOX_SPECIAL_V1]
      rulesBtn.textContent = `Rules (${arch.length} archive · ${spec.length} special)`;
      rulesPanel.replaceChildren();
      if (!showRules) return;
      const box = el('div', { class: 'rules' }, el('h4', {}, 'Always-archive rules'), el('div', { class: 'hint', style: 'margin:2px 0 0' }, 'Just before each sweep, inbox emails matching a rule are filed to Processed with no card to confirm. They still show under "Show processed". Add one with "Always archive…" on an Archive card.'));
      const ul = el('ul');
      if (!arch.length) ul.append(el('li', {}, 'No rules yet.'));
      for (const r of arch) ul.append(el('li', {}, el('span', {}, ruleText(r), el('small', { style: 'color:var(--muted)' }, ` · ${r.hits} filed`)),
        el('button', { class: 'btn ghost', onclick: () => deleteRule(r) }, 'Delete')));
      box.append(ul);
      box.append(el('h4', {}, 'Special rules'), el('div', { class: 'hint', style: 'margin:2px 0 0' }, 'Each sweep follows your instruction when it makes the card for a matching email (for example: put the quote text on the card). The card still waits for you to confirm. Add one with "Special rule…" on any email card.'));
      const ul2 = el('ul');
      if (!spec.length) ul2.append(el('li', {}, 'No special rules yet.'));
      for (const r of spec) ul2.append(el('li', {}, el('span', {}, ruleText(r), el('small', { style: 'color:var(--muted)' }, ` · used on ${r.hits} card${r.hits === 1 ? '' : 's'}`), el('span', { class: 'instr' }, r.instruction)),
        el('span', {}, el('button', { class: 'btn ghost', onclick: () => editRule(r) }, 'Edit'), el('button', { class: 'btn ghost', onclick: () => deleteRule(r) }, 'Delete'))));
      box.append(ul2); rulesPanel.append(box);
    }
    async function loadRules() { try { rules = (await api('/rules')).rules || []; } catch (e) {} renderRules(); }
    async function editRule(r) { // [INBOX_SPECIAL_V1]
      const v = prompt('Instruction for the sweep, for emails like this:\n' + ruleText(r), r.instruction);
      if (v === null || v.trim() === r.instruction) return;
      try { await api('/rules/' + r.id, 'PATCH', { instruction: v }); await loadRules(); setStatus('Special rule updated. The next sweep uses the new wording.'); } catch (e) { setStatus("Couldn't update the rule: " + e.message); }
    }
    async function deleteRule(r) {
      if (!confirm('Delete this rule?\n' + ruleText(r) + (r.kind === 'special' ? '\nFuture emails like this will get ordinary cards.' : '\nFuture emails like this will get a card again.'))) return;
      try { await api('/rules/' + r.id, 'DELETE'); await loadRules(); setStatus('Rule deleted.'); } catch (e) { setStatus("Couldn't delete the rule: " + e.message); }
    }
    async function saveRule(id) {
      const d = emails.get(id), f = ruleForm.get(id), snd = sender(d);
      const body = { account: d.account, match: f.match, sender: f.match === 'domain' ? snd.addr.split('@')[1] : snd.addr, subject: f.subject, sourceCard: id };
      if (f.kind === 'special') { // [INBOX_SPECIAL_V1] no archive, no confirm: the sweep follows the instruction on future cards
        if (!String(f.instruction || '').trim()) { cardMsg.set(id, 'Write what the sweep should do with emails like this.'); render(); return; }
        try {
          const res = await api('/rules', 'POST', Object.assign(body, { kind: 'special', instruction: f.instruction }));
          ruleForm.delete(id); await loadRules(); render();
          setStatus(`${res.updated ? 'Special rule updated' : res.existing ? 'That special rule already existed' : 'Special rule saved'}: ${ruleText(res.rule)}. New emails like this get it from the next sweep.`);
        } catch (e) { cardMsg.set(id, "Couldn't save the rule: " + e.message); render(); }
        return;
      }
      try {
        const res = await api('/rules', 'POST', body);
        ruleForm.delete(id); await loadRules();
        setLocal(id, { cat: 'archive' }); await confirmCard(id);
        setStatus(`${res.existing ? 'That rule already existed' : 'Rule saved'}: ${ruleText(res.rule)}. This email is being archived; others like it will be filed at the next sweep.`);
      } catch (e) { cardMsg.set(id, "Couldn't save the rule: " + e.message); render(); }
    }
    function ruleFormView(id) {
      const d = emails.get(id), f = ruleForm.get(id), snd = sender(d), dom = snd.addr.split('@')[1] || '';
      if (f.kind === 'special') { // [INBOX_SPECIAL_V1]
        const radio = (v, label) => { const i = el('input', { type: 'radio', name: 'rs-' + id, value: v }); i.checked = f.match === v; i.addEventListener('change', () => { f.match = v; }); return el('label', {}, i, label); };
        const subj = el('input', { type: 'text', value: f.subject, placeholder: 'Words the subject must contain (blank = any subject)' });
        subj.addEventListener('input', e => { f.subject = e.target.value; });
        const ins = el('textarea', { placeholder: 'What should Claude do with these? e.g. "Put the full quote text on the card, then suggest Archive."' }); ins.value = f.instruction || '';
        ins.addEventListener('input', e => { f.instruction = e.target.value; });
        return el('div', { class: 'rulebox special' },
          el('b', {}, `Special rule for emails like this (${MBOX[d.account] || d.account} inbox)`),
          el('span', {}, 'From:'), radio('address', snd.addr), dom ? radio('domain', 'anyone @' + dom) : null,
          el('label', { style: 'flex-direction:column;align-items:stretch' }, el('span', {}, 'Subject contains all of these words:'), subj),
          el('label', { style: 'flex-direction:column;align-items:stretch' }, el('span', {}, 'Instruction for Claude when it makes the card:'), ins),
          el('span', { class: 'hint', style: 'margin:0' }, 'Applies to new emails from the next sweep on. Cards still wait for you to confirm, and nothing is ever sent. Edit or delete it under "Rules".'),
          el('div', { class: 'controls' }, el('button', { class: 'btn', onclick: () => saveRule(id) }, 'Save special rule'), el('button', { class: 'btn ghost', onclick: () => { ruleForm.delete(id); render(); } }, 'Cancel')));
      }
      const radio = (v, label) => { const i = el('input', { type: 'radio', name: 'rm-' + id, value: v }); i.checked = f.match === v; i.addEventListener('change', () => { f.match = v; }); return el('label', {}, i, label); };
      const subj = el('input', { type: 'text', value: f.subject, placeholder: 'Words the subject must contain (blank = any subject)' });
      subj.addEventListener('input', e => { f.subject = e.target.value; });
      return el('div', { class: 'rulebox' },
        el('b', {}, `Always archive emails like this (${MBOX[d.account] || d.account} inbox)`),
        el('span', {}, 'From:'), radio('address', snd.addr), dom ? radio('domain', 'anyone @' + dom) : null,
        el('label', { style: 'flex-direction:column;align-items:stretch' }, el('span', {}, 'Subject contains all of these words:'), subj),
        el('span', { class: 'hint', style: 'margin:0' }, 'Saving archives this email now. Matching emails are filed to Processed before each sweep, with no card. You can delete the rule any time under "Always-archive rules".'),
        el('div', { class: 'controls' }, el('button', { class: 'btn', onclick: () => saveRule(id) }, 'Save rule + archive this'), el('button', { class: 'btn ghost', onclick: () => { ruleForm.delete(id); render(); } }, 'Cancel')));
    }
    function setLocal(id, patch, rerender) { cardMsg.delete(id); local.set(id, Object.assign(local.get(id) || {}, patch)); if (rerender) render(); }
    function fmtDate(s) { const d = new Date(s); return isNaN(d) ? (s || '') : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); }
    function summaryLine() {
      const all = [...emails.values()];
      const proc = all.filter(x => x.actioned).length, done = all.filter(x => x.status === 'confirmed' && !x.actioned).length;
      const errs = all.filter(x => x.status === 'confirmed' && !x.actioned && x.act && x.act.error).length; // [INBOX_ACTION_V1]
      return `${all.length - proc} open · ${done} confirmed, being actioned${errs ? ` (${errs} need attention)` : ''} · ${proc} processed${showProc ? '' : ' (hidden)'}`;
    }
    function put(card) { if (card && card.id) emails.set(card.id, card); }

    async function confirmCard(id, opts = {}) {
      const c = current(id);
      // [INBOX_CONFIRM_MSG_V1] Peter 2026-12-04: the button never silently does nothing; say on the card what's missing
      const fwBad = c.cat === 'forward' ? (!c.forward.length ? 'No one to forward to.' : (c.forward.find(r => !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(r.email).trim()) || !r.pdf) || null)) : null; // [INBOX_GIFTFWD_V1]
      const why = c.cat === 'existing' && !c.taskId ? 'Pick a task in "Log into task" first.' : c.cat === 'new' && !String(c.newtask).trim() ? 'Type a title for the new task first.' : fwBad ? (typeof fwBad === 'string' ? fwBad : (fwBad.pdf ? `Type an email address for ${fwBad.name} first.` : `${fwBad.name} has no PDF on this email.`)) : '';
      if (why) { cardMsg.set(id, why); render(); return; }
      // [PRIORITY_CONFIRM_V1] a new task: pick its priority first; it is created with it (closing the pop-up saves nothing)
      let newPri;
      if (c.cat === 'new' && typeof window.bridgePriorityConfirm === 'function') {
        newPri = await window.bridgePriorityConfirm({ current: 2, curLabel: 'default', title: 'New task: ' + String(c.newtask).trim(), dismissLabel: 'Cancel' });
        if (newPri === null) { setStatus('Not confirmed. Pick a priority to confirm the new task.'); return; }
      }
      const _node = cardNode(id);   // [SMOOTH_CARDS_V1] optimistic: the card goes at once, the next shows, no refetch/blank
      if (_node) _node.style.display = 'none'; paintStrip(); setStatus('Saving…');
      try {
        const res = await api('/' + encodeURIComponent(id) + '/confirm', 'POST', { cat: c.cat, taskId: c.taskId, newtask: c.newtask, priority: newPri, draft: c.draft, note: c.note, send: opts.send || undefined, reopen: c.cat === 'existing' && isClosed(c.taskId), forward: c.cat === 'forward' ? c.forward.map(r => ({ name: r.name, email: String(r.email).trim(), pdf: r.pdf })) : undefined });
        put(res.card); local.delete(id);
        if (res.reopened) { dropped.add(id); if (_node) _node.remove(); await load(false); setStatus(`Reopened task${res.reopened === true ? '' : ' #' + res.reopened}. Saved.`); confirmTaskPriority(c.taskId); return; }
        dropCard(id); setStatus('Saved. ' + summaryLine());
        if (c.cat === 'existing') confirmTaskPriority(c.taskId);   // [PRIORITY_CONFIRM_V1]
      } catch (e) { if (_node) _node.style.display = ''; paintStrip(); cardMsg.set(id, "Couldn't save: " + e.message + '. Try again.'); setStatus("Couldn't save: " + e.message + '. Try again.'); render(); }
    }
    // [PRIORITY_CONFIRM_V1] existing task: after Confirm, confirm its priority; one press sets it on the task
    async function confirmTaskPriority(taskId) {
      if (typeof window.bridgePriorityConfirm !== 'function') return;
      const tk = tasks.find(x => x.id === taskId) || closedTasks.find(x => x.id === taskId);
      if (!tk || !tk.file) return;
      const p = await window.bridgePriorityConfirm({ current: tk.priority, title: '#' + tk.no + ' · ' + (tk.title || '') });
      if (p === null || String(p) === String(tk.priority)) return;
      try {
        const r = await fetch(API.replace(/\/inbox$/, '') + '/' + encodeURIComponent(tk.file) + '/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { priority: String(p) } }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) throw new Error(j.error || r.status);
        tk.priority = p; setStatus('#' + tk.no + ' set to P' + p + '. ' + summaryLine());
      } catch (e) { setStatus("Couldn't set the priority: " + e.message + '. Set it from the task list.'); }
    }
    // [INBOX_ACTION_V1] confirmed cards are actioned + filed by the worker within ~15 s; a failed one waits for Retry (or the next scheduled sweep)
    const actStarted = d => !!(d.act && (d.act.task || (d.act.logged && d.act.logged.length) || d.act.assigned || d.act.drafted || d.act.filed || d.act.note || (d.act.forwarded && Object.keys(d.act.forwarded).length)));
    async function retry(id) {
      const d = emails.get(id); const act = Object.assign({}, d.act || {}); delete act.error; delete act.errorAt; act.retry = new Date().toISOString();
      try { await api('', 'POST', { mode: 'update', cards: [{ id, act }] }); d.act = act; setStatus('Retrying…'); render(); }
      catch (e) { setStatus("Couldn't retry: " + e.message); }
    }
    // [INBOX_HANDOFF_V1] a card with a note is handed to the task's room after the standard step (room created if none)
    function handoffView(id, d) {
      const h = d.act.handoff, no = (d.act.task || {}).no || '?';
      const roomLink = k => el('a', { href: '?room=' + encodeURIComponent(k) + '#room=' + encodeURIComponent(k), target: '_blank', rel: 'noopener' }, 'open room ↗');
      if (h.status === 'sent') { const p = el('div', { class: 'pill ok', style: 'align-self:flex-start' }, `→ sent to #${no} room${h.created ? ' (new room)' : ''} `); if (h.room) p.append(roomLink(h.room)); return p; }
      if (h.status === 'error' || h.status === 'uncertain') {
        const b = el('div', { class: 'box', style: 'border-color:#c0392b;color:#c0392b' }, el('span', { class: 'lbl' }, `Note not handed to #${no} room`), h.error || h.status);
        b.append(el('button', { class: 'btn', style: 'margin-top:6px', onclick: () => retryHandoff(id) }, 'Retry handoff'));
        return b;
      }
      return el('div', { class: 'pill', style: 'align-self:flex-start' }, `⏳ → sending your note to #${no} room${(h.status === 'spawning' || h.created) ? ' (creating a room)' : ''}…`);
    }
    async function retryHandoff(id) {
      const d = emails.get(id); const act = Object.assign({}, d.act || {}); const h = act.handoff || {};
      act.handoff = { status: 'queued', archived: h.archived || [], retry: new Date().toISOString() };
      try { await api('', 'POST', { mode: 'update', cards: [{ id, act }] }); d.act = act; setStatus('Handing the note over again…'); render(); }
      catch (e) { setStatus("Couldn't retry: " + e.message); }
    }
    async function undo(id) {
      try { const res = await api('/' + encodeURIComponent(id) + '/undo', 'POST', {}); dropped.delete(id); put(res.card); replaceCard(id); setStatus('Back to pending. ' + summaryLine()); }
      catch (e) { setStatus("Couldn't undo: " + e.message); }
    }
    async function confirmAllArchive(btn) {
      const ids = [...emails.keys()].filter(id => isPending(emails.get(id)) && current(id).cat === 'archive' && !local.has(id));
      if (!ids.length) return;
      if (btn) btn.disabled = true;
      const _nodes = ids.map(id => cardNode(id)).filter(Boolean);   // [SMOOTH_CARDS_V1] optimistic: hide them all at once
      _nodes.forEach(n => n.style.display = 'none'); paintStrip();
      setStatus(`Confirming ${ids.length} archive threads…`);
      try { const res = await api('/confirm-archive', 'POST', { ids }); ids.forEach(id => dropped.add(id)); _nodes.forEach(n => n.remove()); paintStrip(); setBadge([...emails.values()]); setStatus(`Confirmed ${res.confirmed} archive threads. ` + summaryLine()); if (!sections.querySelector('.card')) render(); }
      catch (e) { _nodes.forEach(n => n.style.display = ''); paintStrip(); setStatus("Couldn't save: " + e.message); if (btn) btn.disabled = false; }
    }

    // [INBOX_TASKSEARCH_V1] (Peter 2026-12-07) search box over the "Log into task" picker: words match the title or #number
    // [INBOX_CLOSEDSEARCH_V1] (Peter 2026-12-07) searching also lists closed tasks (fetched once, on first search); picking one reopens it on confirm
    let closedTasks = null, closedLoading = null;
    function loadClosed() { return closedLoading || (closedLoading = api('/closed-tasks').then(r => { closedTasks = r.tasks || []; }).catch(() => { closedLoading = null; })); }
    const closedLabel = t => `${t.no ? '#' + t.no + ' · ' : ''}${t.title} (closed${t.closed ? ' ' + fmtDate(t.closed) : ''})`;
    const normTxt = x => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    // [INBOX_TASKCOMBO_V1] (Peter 2026-12-09) ONE box instead of search box + dropdown: it shows the chosen task;
    // click or type in it to search (title words or #number), matches drop down right under it. Keeps the
    // Suggested / open / closed groups, Enter = first match, closed tasks reopen on confirm.
    function taskSelect(id, value, alt) {
      const d = emails.get(id);
      const pinned = [...(d.task ? [d.task] : []), ...(alt || [])];
      const lid = 'tc-' + String(id).replace(/[^\w-]/g, '_');
      const labelOf = v => {
        if (!v) return '';
        const t = tasks.find(x => x.id === v); if (t) return `#${t.no} · ${t.title}`;
        const ct = (closedTasks || []).find(x => x.id === v); if (ct) return closedLabel(ct);
        const p = pinned.find(x => x && x.id === v); return p ? `${p.title} (not open)` : 'Chosen task (closed)';
      };
      const inp = el('input', { type: 'text', class: 'tcombo-in', role: 'combobox', 'aria-label': 'Task', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': lid, autocomplete: 'off', spellcheck: 'false', placeholder: 'Choose a task: type a name or #number…' });
      const caret = el('button', { type: 'button', class: 'tcombo-caret', tabindex: '-1', 'aria-label': 'Show tasks' }, '▾');
      const list = el('div', { class: 'tcombo-list', role: 'listbox', id: lid, hidden: true });
      let opts = [], hi = -1, typed = false;
      const restore = () => { inp.value = labelOf(value); inp.title = inp.value; inp.classList.toggle('closed', !!value && !tasks.some(t => t.id === value)); }; // [INBOX_REOPEN_V1]
      function draw() {
        const words = normTxt(typed ? inp.value : '').split(/\s+/).map(w => w.replace(/^#/, '')).filter(Boolean);
        const hit = txt => words.every(w => normTxt(txt).includes(w));
        list.replaceChildren(); opts = [];
        const seen = new Set();
        const group = (label, items) => {
          if (!items.length) return;
          list.append(el('div', { class: 'tcombo-g', role: 'presentation' }, label));
          for (const [v, txt, cls] of items) {
            const o = el('div', { class: 'tcombo-o' + (cls ? ' ' + cls : '') + (v === value ? ' sel' : ''), role: 'option', id: lid + '-' + opts.length, 'aria-selected': v === value ? 'true' : 'false', 'data-v': v }, txt);
            o.addEventListener('mousedown', e => { e.preventDefault(); pick(v); });
            o.addEventListener('mousemove', () => { const i = opts.indexOf(o); if (i !== hi) { hi = i; mark(false); } });
            list.append(o); opts.push(o);
          }
        };
        const sug = [];
        for (const p of pinned) { if (!p || seen.has(p.id)) continue; seen.add(p.id); const live = tasks.find(t => t.id === p.id); const txt = live ? `#${live.no} · ${live.title}` : `${p.title} (not open)`; if (!words.length || hit(txt)) sug.push([p.id, txt, live ? '' : 'closed']); }
        group('Suggested', sug);
        const open = [];
        for (const t of tasks) { if (seen.has(t.id)) continue; seen.add(t.id); const txt = `#${t.no} · ${t.title}`; if (!words.length || hit(txt)) open.push([t.id, txt]); }
        group(words.length ? 'Matching open tasks' : 'All open tasks', open);
        if (words.length && closedTasks) { // [INBOX_CLOSEDSEARCH_V1]
          const cl = [];
          for (const t of closedTasks) { if (seen.has(t.id)) continue; const txt = closedLabel(t); if (hit(txt)) { seen.add(t.id); cl.push([t.id, txt, 'closed']); if (cl.length >= 40) break; } }
          group('Closed tasks (confirm reopens it)', cl);
        }
        if (words.length && !closedTasks) loadClosed().then(() => { if (!list.hidden && typed && closedTasks) draw(); });
        if (!opts.length) list.append(el('div', { class: 'tcombo-empty' }, (closedTasks || !words.length) ? 'No task matches.' : 'No open task matches. Checking closed tasks…'));
        hi = words.length ? (opts.length ? 0 : -1) : opts.findIndex(o => o.dataset.v === value);
        mark(true);
      }
      function mark(scroll) {
        opts.forEach((o, i) => o.classList.toggle('hi', i === hi));
        if (hi >= 0) { inp.setAttribute('aria-activedescendant', opts[hi].id); if (scroll) opts[hi].scrollIntoView({ block: 'nearest' }); }
        else inp.removeAttribute('aria-activedescendant');
      }
      function show() { if (!list.hidden) return; list.hidden = false; inp.setAttribute('aria-expanded', 'true'); typed = false; draw(); }
      function hide() { list.hidden = true; inp.setAttribute('aria-expanded', 'false'); typed = false; restore(); }
      function pick(v) { hide(); if (v && v !== value) setLocal(id, { taskId: v }, true); }
      inp.addEventListener('focus', () => { show(); inp.select(); });
      inp.addEventListener('mousedown', () => { if (document.activeElement === inp && list.hidden) show(); });
      inp.addEventListener('input', () => { typed = true; if (list.hidden) { list.hidden = false; inp.setAttribute('aria-expanded', 'true'); } draw(); });
      inp.addEventListener('blur', hide);
      inp.addEventListener('keydown', e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (list.hidden) { show(); return; }
          if (!opts.length) return;
          hi = e.key === 'ArrowDown' ? Math.min(opts.length - 1, hi + 1) : Math.max(0, hi - 1); mark(true);
        } else if (e.key === 'Enter') { e.preventDefault(); if (!list.hidden && hi >= 0) pick(opts[hi].dataset.v); }
        else if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); e.stopPropagation(); hide(); inp.select(); }
      });
      list.addEventListener('mousedown', e => e.preventDefault()); // dragging the list's scrollbar must not close it
      caret.addEventListener('mousedown', e => { e.preventDefault(); if (document.activeElement !== inp) inp.focus(); else if (list.hidden) show(); else hide(); });
      restore();
      return el('div', { class: 'tcombo' }, inp, caret, list);
    }

    // [INBOX_DEFER_V1] the open task this card is linked to: the chosen task while "Existing task", else the suggested one
    function prioRank(id) { const t = linkedTask(id); return t ? (t.priority === null || t.priority === undefined || t.priority === '' ? 4 : Number(t.priority)) : 5; } // [INBOX_SORT_PRIORITY_V1]
    function linkedTask(id) {
      const d = emails.get(id), c = current(id);
      const tid = c.cat === 'existing' ? c.taskId : (d.task && d.task.id);
      return tid ? tasks.find(t => t.id === tid) || null : null;
    }
    function closeDeferMenu() { document.querySelectorAll('.ibx-defer-menu').forEach(m => m.remove()); }
    function deferMenu(id, anchor) {
      closeDeferMenu();
      const t = linkedTask(id); if (!t) return;
      if (typeof window.bridgeDeferTask !== 'function') { setStatus('Defer needs the Bridge task list. Reload the Bridge page and try again.'); return; }
      const tt = { file: t.file, title: t.title, scheduled: t.scheduled };
      const after = (ok, label) => { if (ok === false) { setStatus(`Couldn't defer #${t.no}. Try again.`); return; } load(true).then(() => { const lt = tasks.find(x => x.id === t.id); setStatus(`#${t.no} deferred to ${ddMmm(lt && lt.scheduled) || label}.`); }); };
      const m = el('div', { class: 'ibx-defer-menu', role: 'menu' }, el('div', { class: 'h' }, `Defer #${t.no}`));
      for (const n of DEFER_DAYS) m.append(el('button', { role: 'menuitem', onclick: async (e) => { e.stopPropagation(); closeDeferMenu(); after(await window.bridgeDeferTask(tt, n), ''); } }, `Schedule forward ${n} day${n > 1 ? 's' : ''}`));
      m.append(el('button', { role: 'menuitem', onclick: (e) => { e.stopPropagation(); closeDeferMenu(); window.bridgeScheduleTaskDate(tt, anchor, (ok, v) => after(ok, ddMmm(v))); } }, 'Schedule forward to date…'));
      document.body.appendChild(m);
      const r = anchor.getBoundingClientRect(), vh = window.innerHeight, vw = window.innerWidth;
      const top = (r.bottom + m.offsetHeight + 8 <= vh) ? r.bottom + 2 : Math.max(8, r.top - m.offsetHeight - 2);
      m.style.top = top + 'px'; m.style.left = Math.max(8, Math.min(r.left, vw - m.offsetWidth - 8)) + 'px';
      const off = (e) => { if (!m.contains(e.target)) { closeDeferMenu(); document.removeEventListener('click', off, true); } };
      setTimeout(() => document.addEventListener('click', off, true), 0);
    }

    function card(id) {
      const d = emails.get(id), c = current(id), done = d.status === 'confirmed';
      const lt0 = linkedTask(id), deferredTo = lt0 && lt0.scheduled && lt0.scheduled > baToday() ? lt0.scheduled : '';
      const compact = c.cat === 'archive' && d.suggested === 'archive';
      const node = el('article', { class: 'card' + (done ? ' done' : '') + (compact ? ' compact' : ''), 'data-sug': d.suggested || '', 'data-card-id': id });
      const link = safeUrl(d.permalink);
      const from = String(d.from || ''), snd = sender(d);
      node.append(el('div', { class: 'top' },
        el('span', { class: 'from' }, snd.name || snd.addr || from),
        el('span', { class: 'date' }, fmtDate(d.date) + (d.count > 1 ? ` · ${d.count} msgs` : '')),
        done ? el('span', { class: 'pill ok' }, 'Confirmed: ' + catName(d.decision && d.decision.cat)) : null,
        (!done && c.cat !== d.suggested) ? el('span', { class: 'pill ' + c.cat }, 'Changed to ' + catName(c.cat)) : null,
        d.confidence && d.confidence !== 'high' ? el('span', { class: 'conf ' + d.confidence }, d.confidence === 'low' ? 'Unsure, please check' : 'Fairly sure') : null,
        deferredTo ? el('span', { class: 'pill defer', title: `Task #${lt0.no} is scheduled for ${deferredTo}` }, `⏰ Deferred to ${ddMmm(deferredTo)}`) : null,
      ));
      node.append(el('div', { class: 'src' },
        el('span', { class: 'mbox ' + (MBOX[d.account] ? (d.account === 'ar' ? 'personal' : d.account) : ''), title: MBOX_ADDR[d.account] ? 'Inbox: ' + MBOX_ADDR[d.account] : 'Inbox' }, (MBOX[d.account] || d.account || '?') + (d.account === 'whatsapp' ? '' : ' inbox')),
        snd.addr ? el('span', { class: 'addr', title: 'Sender' }, (d.account === 'whatsapp' ? 'from ' : 'from ') + snd.addr) : (snd.name ? el('span', {}, 'from ' + snd.name + (d.account === 'whatsapp' ? ' (number not shown)' : '')) : null)));
      node.append(el('div', { class: 'subj' }, d.subject || ''));
      if (d.autoLogged) node.append(el('div', { class: 'box wa' }, el('span', { class: 'lbl' }, 'Already logged'), d.autoLogged));
      if (d.actioned) node.append(el('div', { class: 'pill ok', style: 'align-self:flex-start' }, 'Done: ' + d.actioned));
      if (d.actioned && d.act && d.act.handoff) node.append(handoffView(id, d)); // [INBOX_HANDOFF_V1]
      else if (done && d.act && d.act.error) node.append(el('div', { class: 'box', style: 'border-color:#c0392b;color:#c0392b' }, el('span', { class: 'lbl' }, "Couldn't finish (not filed)"), d.act.error));
      else if (done) node.append(el('div', { class: 'pill', style: 'align-self:flex-start' }, '⏳ Actioning and filing…'));
      if (d.special && d.special.rule) node.append(el('span', { class: 'sprule', title: d.special.instruction || '' }, '✦ Special rule applied')); // [INBOX_SPECIAL_V1]
      node.append(el('p', { class: 'summary' + (d.special ? ' special' : '') }, d.summary || ''));

      if (!compact || local.has(id)) {
        if (c.cat === 'existing') {
          const lt = tasks.find(x => x.id === c.taskId);
          const ct = !lt && closedTasks && closedTasks.find(x => x.id === c.taskId); // [INBOX_CLOSEDSEARCH_V1]
          const t = lt || (ct ? { title: closedLabel(ct) } : null) || (d.task && d.task.id === c.taskId ? d.task : null) || (done && d.decision && d.decision.taskTitle ? { title: d.decision.taskTitle } : null);
          node.append(el('div', { class: 'box existing' }, el('span', { class: 'lbl' }, 'Task'), t ? (lt ? `#${lt.no} · ${lt.title}` : t.title) : 'No task chosen yet'));
          if (d.next && d.suggested === 'existing') node.append(el('div', { class: 'box existing' }, el('span', { class: 'lbl' }, 'Proposed next step'), d.next));
          if (!done) node.append(el('div', { class: 'field' }, el('span', {}, 'Log into task'), taskSelect(id, c.taskId, d.alt)));
          if (!done && isClosed(c.taskId)) node.append(el('div', { class: 'reopen-note' }, 'This task is closed. Confirming reopens it, then logs the email on it.')); // [INBOX_REOPEN_V1]
        }
        if (c.cat === 'new') {
          if (done) node.append(el('div', { class: 'box new' }, el('span', { class: 'lbl' }, 'New task'), c.newtask));
          else { const i = el('input', { type: 'text', value: c.newtask, placeholder: 'Task title' }); i.addEventListener('input', e => { setLocal(id, { newtask: e.target.value }); syncBtn(); }); node.append(el('label', { class: 'field' }, el('span', {}, 'New task title (P1)'), i)); }
        }
        if (c.cat === 'reply') {
          if (done) node.append(el('div', { class: 'box reply' }, el('span', { class: 'lbl' }, d.account === 'whatsapp' ? 'WhatsApp draft (not sent)' : 'Draft reply'), el('div', { style: 'white-space:pre-wrap' }, c.draft)));
          else { const ta = el('textarea'); ta.value = c.draft; ta.addEventListener('input', e => setLocal(id, { draft: e.target.value })); node.append(el('label', { class: 'field' }, el('span', {}, d.account === 'whatsapp' ? 'WhatsApp draft (not sent): it goes to your own WhatsApp chat for you to forward' : 'Draft reply (goes to your Drafts, you send it)'), ta));
            // [INBOX_REDRAFT_V1] Peter 2026-12-10: give instructions and have Claude rewrite this draft (worker: ~/bin/inbox-redraft, every minute)
            const rd = d.redraft || {};
            if (rd.status === 'queued' || rd.status === 'working') node.append(el('div', { class: 'hint' }, '✎ Redrafting with your instructions… (about a minute)'));
            else {
              if (rd.status === 'error') node.append(el('div', { class: 'hint', style: 'color:#c0392b' }, 'Redraft failed: ' + (rd.error || 'unknown error') + '. Try again.'));
              const ri = el('input', { type: 'text', placeholder: 'How should it change? e.g. shorter, say yes to Tuesday', 'aria-label': 'Redraft instructions' });
              const rb = el('button', { class: 'btn ghost', title: 'Claude rewrites the draft above from your instructions. Nothing is sent.' }, '✎ Redraft');
              rb.addEventListener('click', async () => {
                const ins = ri.value.trim(); if (!ins) { ri.focus(); return; }
                rb.disabled = true;
                try {
                  const q = { status: 'queued', instructions: ins, from: current(id).draft, at: new Date().toISOString() };
                  await api('', 'POST', { id, redraft: q });
                  d.redraft = q; startFast(); render();
                } catch (e) { rb.disabled = false; alert('Could not start the redraft: ' + e.message); }
              });
              ri.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); rb.click(); } });
              node.append(el('div', { class: 'field', style: 'display:flex;gap:6px;align-items:center' }, ri, rb));
            }
          }
        }
        if (c.cat === 'forward') { // [INBOX_GIFTFWD_V1] one forward per person, their own PDF only
          const fb = el('div', { class: 'box forward' }, el('span', { class: 'lbl' }, d.actioned ? 'Forwarded (sent) to' : done ? 'Sending to (each gets their own PDF)' : 'Confirming SENDS each person their own PDF'));
          c.forward.forEach((r, i) => {
            const row = el('div', { class: 'fwrow' }, el('b', {}, r.name));
            if (done) row.append(el('span', {}, r.email));
            else { const inp = el('input', { type: 'email', value: r.email, placeholder: 'email address', 'aria-label': 'Email for ' + r.name }); inp.addEventListener('input', e => { const fw = current(id).forward.map(x => Object.assign({}, x)); fw[i].email = e.target.value; setLocal(id, { forward: fw }); }); row.append(inp); }
            row.append(el('span', { class: 'pdf' }, r.pdf ? '📎 ' + r.pdf : '📎 no PDF'));
            if (!done && r.how && r.how !== 'sheet') row.append(el('span', { class: 'how' + (r.email ? '' : ' bad') }, r.how));
            fb.append(row);
          });
          if (!done) fb.append(el('div', { class: 'hint', style: 'margin-top:6px' }, 'Addresses come from the Emails tab (column D). Then it files to 5. Processed.'));
          node.append(fb);
        }
        if (c.cat === 'gift') node.append(el('div', { class: 'box gift' }, el('span', { class: 'lbl' }, 'Gift archive'), 'Files to "2. David Holder" in your personal Gmail. No task, no reply.'));
        if (!done) { const n = el('input', { type: 'text', value: c.note, placeholder: 'Optional note for Claude' }); n.addEventListener('input', e => setLocal(id, { note: e.target.value })); node.append(n); }
      }

      const ctr = el('div', { class: 'controls' });
      let cbtn = null;
      function syncBtn() { /* [INBOX_CONFIRM_MSG_V1] never disabled: confirmCard explains what's missing */ }
      if (!done) {
        const seg = el('div', { class: 'seg', role: 'group', 'aria-label': 'Category' });
        for (const k of CATS) if ((k.k !== 'gift' || GIFT_ACCTS.includes(d.account) || c.cat === 'gift') && (k.k !== 'forward' || (d.forward && d.forward.length) || c.cat === 'forward')) seg.append(el('button', { class: k.k, 'aria-pressed': String(c.cat === k.k), onclick: () => setLocal(id, { cat: k.k }, true) }, k.short));
        const reopen = c.cat === 'existing' && isClosed(c.taskId); // [INBOX_REOPEN_V1]
        cbtn = el('button', { class: 'btn' + (reopen ? ' reopen' : ''), onclick: () => confirmCard(id) }, reopen ? 'Reopen task + confirm' : c.cat === 'forward' ? `Send ${c.forward.length} forward${c.forward.length === 1 ? '' : 's'} + file` : 'Confirm');
        ctr.append(seg, cbtn); syncBtn();
        // [APPROVE_SEND_V1] task 961: Approve & Send on reply cards (Gmail inboxes only; WhatsApp/Adlux send not wired here yet).
        if (c.cat === 'reply') {
          const gmailAcct = ['castle', 'personal', 'ar'].includes(d.account);
          const sbtn = el('button', { class: 'btn', onclick: () => { if (!gmailAcct) return; if (!String(c.draft || '').trim()) { cardMsg.set(id, 'Nothing to send: the reply is empty.'); render(); return; } if (!confirm('Send this reply now to ' + (sender(d).addr || 'the sender') + '? It goes out as written, then the email is filed.')) return; confirmCard(id, { send: true }); } }, 'Approve & Send');
          if (!gmailAcct) { sbtn.disabled = true; sbtn.title = d.account === 'adlux' ? 'Waiting on Microsoft permission' : 'Approve & Send is not available for this inbox yet'; }
          else sbtn.title = 'Send the reply now (goes straight out, then files the email)';
          ctr.append(sbtn);
        }
        if (cardMsg.has(id)) ctr.append(el('span', { class: 'reopen-note', role: 'alert' }, cardMsg.get(id)));
        // [INBOX_RULES_V1] Always archive… on archive cards with a sender address (email only)
        if (c.cat === 'archive' && d.account !== 'whatsapp' && sender(d).addr && !ruleForm.has(id))
          ctr.append(el('button', { class: 'btn ghost', title: 'Make a rule: future emails like this are filed automatically', onclick: () => { ruleForm.set(id, { match: 'address', subject: ruleWords(d.subject) }); render(); } }, 'Always archive…'));
        // [INBOX_SPECIAL_V1] Special rule… on any email card with a sender address
        if (d.account !== 'whatsapp' && sender(d).addr && !ruleForm.has(id)) {
          const ex = rules.find(r => r.kind === 'special' && r.id === (d.special && d.special.rule));
          ctr.append(el('button', { class: 'btn ghost', title: 'Tell Claude how to handle future emails like this one', onclick: () => { ruleForm.set(id, ex ? { kind: 'special', match: ex.match, subject: ex.subject, instruction: ex.instruction } : { kind: 'special', match: 'address', subject: ruleWords(d.subject), instruction: '' }); render(); } }, ex ? 'Edit special rule…' : 'Special rule…'));
        }
      } else if (!d.actioned) {
        if (d.act && d.act.error) ctr.append(el('button', { class: 'btn', onclick: () => retry(id) }, 'Retry'));
        if (!actStarted(d)) ctr.append(el('button', { class: 'btn ghost', onclick: () => undo(id) }, 'Undo'));
      }
      if (lt0) { const db = el('button', { class: 'btn ghost', title: `Defer task #${lt0.no} (sets its scheduled date; sends nothing)`, 'aria-haspopup': 'menu' }, '⏰ Defer'); db.addEventListener('click', (e) => { e.stopPropagation(); deferMenu(id, db); }); ctr.append(db); }
      if (link) ctr.append(el('a', { class: 'open', href: link, target: '_blank', rel: 'noopener' }, d.account === 'adlux' ? 'Open in Outlook ↗' : d.account === 'whatsapp' ? 'Open in WhatsApp ↗' : 'Open in Gmail ↗'));
      node.append(ctr);
      if (!done && ruleForm.has(id)) node.append(ruleFormView(id)); // [INBOX_RULES_V1]
      return node;
    }

    // [INBOX_FLAT_V1] Peter 2026-12-04: one list, no category headings. Ordered by the SUGGESTED category, then the
    // suggested task's priority, then newest. Your edits (category, task) never change the order, so a card stays put.
    const CAT_ORDER = Object.fromEntries(CATS.map((c, i) => [c.k, i]));
    function sugRank(id) { const d = emails.get(id); const t = d.task && tasks.find(x => x.id === d.task.id); return t ? (t.priority === null || t.priority === undefined || t.priority === '' ? 4 : Number(t.priority)) : 5; }
    const cardNode = (id) => { for (const n of sections.querySelectorAll('[data-card-id]')) if (n.dataset.cardId === id) return n; return null; };   // [SMOOTH_CARDS_V1]
    const scrollerOf = (node) => { for (let n = node; n && n !== document.body; n = n.parentElement) { const o = getComputedStyle(n).overflowY; if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 4) return n; } return document.scrollingElement; };
    function paintStrip() {   // [SMOOTH_CARDS_V1] redraw only the category strip counts, not the card list
      const all = [...emails.keys()].filter(id => (showProc || !emails.get(id).actioned) && !dropped.has(id));
      strip.replaceChildren();
      for (const c of CATS) {
        const sug = all.filter(id => emails.get(id).suggested === c.k);
        if ((c.k === 'gift' || c.k === 'forward') && !sug.length) continue;
        const conf = sug.filter(id => emails.get(id).status === 'confirmed').length;
        strip.append(el('button', { class: 'tile ' + c.k, title: c.hint, onclick: () => { const n = root.querySelector('[data-sug="' + c.k + '"]'); if (n) n.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, el('b', {}, sug.length), el('span', {}, c.short), el('i', {}, `${conf} confirmed`)));
      }
    }
    function dropCard(id) {   // [SMOOTH_CARDS_V1] remove just this card's node and refresh chrome; no full rebuild
      dropped.add(id); const n = cardNode(id); if (n) n.remove();
      paintStrip(); setBadge([...emails.values()]);
      if (!sections.querySelector('.card')) render();   // list emptied -> show the empty state
    }
    function replaceCard(id) {   // [SMOOTH_CARDS_V1] swap one card node in place (Undo); full render if it isn't shown
      const old = cardNode(id); if (!old) { render(); return; }
      old.replaceWith(card(id)); paintStrip(); setBadge([...emails.values()]);
    }
    let lastSig = '';
    function listSig() {   // [SMOOTH_CARDS_V1] signature of the visible list; a background poll only redraws when this changes
      const all = [...emails.keys()].filter(id => (showProc || !emails.get(id).actioned) && !dropped.has(id) && (!hideDone || emails.get(id).status !== 'confirmed'));
      return all.map(id => { const d = emails.get(id); return id + ':' + (d.status || '') + ':' + (d.actioned || '') + ':' + (d.suggested || '') + ':' + ((d.redraft && d.redraft.status) || '') + ':' + ((d.act && d.act.error) ? 'e' : ''); }).sort().join('|') + '#' + hideDone + showProc;
    }
    function render() {
      const sc = scrollerOf(sections), y = sc ? sc.scrollTop : 0;   // [SMOOTH_CARDS_V1] keep the scroll position across a rebuild
      sections.replaceChildren();
      const all = [...emails.keys()].filter(id => (showProc || !emails.get(id).actioned) && !dropped.has(id));
      const ids = all.filter(id => !hideDone || emails.get(id).status !== 'confirmed')
        .sort((a, b) => ((CAT_ORDER[emails.get(a).suggested] ?? 9) - (CAT_ORDER[emails.get(b).suggested] ?? 9)) || (sugRank(a) - sugRank(b)) || (new Date(emails.get(b).date) - new Date(emails.get(a).date)) || 0);
      paintStrip();
      if (!ids.length) { sections.append(el('div', { class: 'empty' }, emails.size ? (hideDone ? 'All confirmed.' : 'Everything here has been processed.') : 'No threads yet. They appear after the next triage sweep.')); lastSig = listSig(); return; }
      const pendArch = ids.filter(id => isPending(emails.get(id)) && current(id).cat === 'archive' && !local.has(id)).length;
      if (pendArch) { const b = el('button', { class: 'btn ghost' }, `Confirm all ${pendArch} archive`); b.addEventListener('click', () => confirmAllArchive(b)); sections.append(el('div', { class: 'controls', style: 'margin:6px 0 12px' }, b)); }
      const box = el('div', { class: 'list' });
      ids.forEach(id => box.append(card(id)));
      sections.append(box);
      lastSig = listSig();
      if (sc && y) try { sc.scrollTop = y; } catch (e) {}
    }

    async function load(userAsked) {
      try {
        if (userAsked) dropped.clear();   // [SMOOTH_CARDS_V1] an explicit ↻ brings everything back (incl. "Show processed")
        const d = await api('');
        emails = new Map((d.cards || []).map(x => [x.id, x]));
        tasks = d.tasks || [];
        // [INBOX_REDRAFT_V1] a finished redraft replaces any unsaved edit of that draft (once per redraft)
        for (const x of emails.values()) { const rd = x.redraft; if (rd && rd.status === 'done' && rd.doneAt && !redraftSeen.has(x.id + rd.doneAt)) { redraftSeen.add(x.id + rd.doneAt); if (local.has(x.id)) { const l = local.get(x.id); delete l.draft; } } }
        if ([...emails.values()].some(x => x.redraft && (x.redraft.status === 'queued' || x.redraft.status === 'working'))) startFast();
        if (userAsked || !rules.length) await loadRules(); // [INBOX_RULES_V1] awaited so cards know their special rule [INBOX_SPECIAL_V1]
        setBadge(d.cards || []);
        setStatus(summaryLine());
        // keep typing intact: a background refresh never rebuilds the cards while you're editing one
        const ae = document.activeElement;
        if (!userAsked && root.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
        // [SMOOTH_CARDS_V1] a background poll only rebuilds when the visible list actually changed; otherwise it merges quietly (no refresh)
        if (!userAsked && listSig() === lastSig) { paintStrip(); return; }
        render();
      } catch (e) { setStatus("Can't load the inbox right now (" + e.message + '). Try ↻ in a moment.'); }
    }
    const poll = setInterval(() => { if (!document.hidden) load(false); }, 30000);
    // [INBOX_REDRAFT_V1] poll every 5 s while a redraft is running
    function startFast() { if (fastPoll) return; fastPoll = setInterval(() => { if (!openRoot) { clearInterval(fastPoll); fastPoll = null; return; } if (![...emails.values()].some(x => x.redraft && (x.redraft.status === 'queued' || x.redraft.status === 'working'))) { clearInterval(fastPoll); fastPoll = null; return; } load(false); }, 5000); }
    load(true);
  }

  function wire() {
    if (!document.getElementById('inbox-triage-css')) { const st = document.createElement('style'); st.id = 'inbox-triage-css'; st.textContent = CSS; document.head.appendChild(st); }
    const b = document.getElementById('btn-inbox');
    if (b && !b.dataset.ibxWired) { b.dataset.ibxWired = '1'; b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); if (window.bridgePanels) window.bridgePanels.toggle('inbox'); else openInbox(); }); }   // [SIDE_PANELS_V1]
    refreshBadge(); setInterval(() => { if (!document.hidden) refreshBadge(); }, 60000);
    try { if (new URLSearchParams(location.search).get('inbox') === '1') openInbox(); } catch (e) {}
  }
  window.openInbox = openInbox;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
})();
