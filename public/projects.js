/* [PROJECTS_V2] Projects page for the Bridge (🗂 button in the Tasks header).
 * A project is an outcome made of several tasks. It never shows in the daily task list; its
 * tasks show as "<project name> / <task>". This page lists every project with its goal, parent,
 * status, room and open tasks (next step, date, waiting on), warns when a project has no open
 * task, and lets Peter create / edit / complete projects and promote a task to a project.
 * Data: /tasks/projects* (Bridge /tasks proxy -> Laravel BridgeProjectController).
 * Completing a project always shows the exact open tasks first and closes only after Peter
 * confirms that list. Nothing here sends email or WhatsApp, and no room is started by itself.
 */
(function () {
  'use strict';
  if (window.__projectsPageLoaded) return; window.__projectsPageLoaded = true;
  const BASE = (window.BRIDGE_CONFIG && window.BRIDGE_CONFIG.basePath || '').replace(/\/$/, '');
  const API = BASE + '/tasks/projects';
  const TASKS = BASE + '/tasks';

  const CSS = `
.prj{--bg:#12151b;--surface:#1a1e26;--line:#2c323d;--fg:#e6e9ef;--muted:#9aa2b2;--accent:#7d9bff;--warn:#f0b35c;--warn-bg:#3d2c14;--ok:#6fd38c;--ok-bg:#183323;--danger:#ff7b72;
  color-scheme:dark;position:fixed;inset:0;z-index:100000;overflow:auto;-webkit-overflow-scrolling:touch;background:var(--bg);color:var(--fg);
  font-family:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;font-size:15px;line-height:1.5;text-align:left}
[data-theme="light"] .prj{--bg:#f5f6f8;--surface:#fff;--line:#dfe2e8;--fg:#1d2330;--muted:#5d6577;--accent:#2f5bd3;--warn:#a35a00;--warn-bg:#fbefdc;--ok:#1d7a3a;--ok-bg:#e3f4e8;--danger:#b42318;color-scheme:light}
.prj *{box-sizing:border-box}
.prj .topbar{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:8px;padding:8px 12px;padding-top:max(8px,env(safe-area-inset-top,0px));background:var(--surface);border-bottom:1px solid var(--line)}
.prj .topbar b{font-weight:600;font-size:14px;margin-right:auto}
.prj button{font:inherit;font-size:14px;background:transparent;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:4px 10px;cursor:pointer;min-height:32px}
.prj button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.prj button.danger{color:var(--danger)}
.prj button:focus-visible,.prj input:focus-visible,.prj select:focus-visible,.prj textarea:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.prj .wrap{max-width:920px;margin:0 auto;padding:22px 16px 64px}
.prj h1{font-size:1.5em;font-weight:600;margin:0}
.prj .sub{color:var(--muted);margin:4px 0 18px}
.prj .card{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:0 0 12px;display:flex;flex-direction:column;gap:8px}
.prj .card.child{margin-left:22px;border-left:3px solid var(--accent)}
.prj .card.done{opacity:.6}
.prj .head{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:baseline}
.prj .name{font-weight:600;font-size:1.1em}
.prj .chip{font-size:.72em;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:0 5px}
.prj .chip.done{color:var(--ok);background:var(--ok-bg);border-color:var(--ok)}
.prj .meta{color:var(--muted);font-size:.88em;margin:0}
.prj .meta b{color:var(--fg);font-weight:500}
.prj .warn{color:var(--warn);background:var(--warn-bg);border-radius:6px;padding:4px 10px;font-size:.88em}
.prj table{width:100%;border-collapse:collapse;font-size:.88em}
.prj th{text-align:left;color:var(--muted);font-weight:500;border-bottom:1px solid var(--line);padding:4px 6px}
.prj td{border-bottom:1px solid var(--line);padding:5px 6px;vertical-align:top;overflow-wrap:anywhere}
.prj td.num{font-family:"IBM Plex Mono",ui-monospace,monospace;color:var(--muted);white-space:nowrap}
.prj .tlist{display:flex;flex-direction:column;border-top:1px solid var(--line)}
.prj .trow{padding:6px 4px;border-bottom:1px solid var(--line);cursor:pointer;min-width:0}
.prj .trow:hover{background:rgba(127,127,127,.08)}
.prj .trow .tt{overflow-wrap:anywhere}
.prj .trow .num{font-family:"IBM Plex Mono",ui-monospace,monospace;color:var(--muted);font-size:.9em}
.prj .trow .tm{color:var(--muted);font-size:.85em;overflow-wrap:anywhere}
.prj .actions{display:flex;flex-wrap:wrap;gap:6px}
.prj .empty{color:var(--muted);padding:20px 0}
.prj details > summary{cursor:pointer;color:var(--muted);margin:18px 0 10px}
.prj-dlg{position:fixed;inset:0;z-index:100001;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px}
.prj-dlg .box{background:var(--surface,#1a1e26);color:var(--fg,#e6e9ef);border:1px solid var(--line,#2c323d);border-radius:10px;max-width:560px;width:100%;max-height:88vh;overflow:auto;padding:16px;display:flex;flex-direction:column;gap:10px;font-family:system-ui,sans-serif;font-size:14px}
.prj-dlg h3{margin:0;font-size:16px}
.prj-dlg label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted,#9aa2b2)}
.prj-dlg input,.prj-dlg select,.prj-dlg textarea{font:inherit;font-size:14px;padding:7px 9px;border-radius:6px;border:1px solid var(--line,#2c323d);background:var(--bg,#12151b);color:var(--fg,#e6e9ef)}
.prj-dlg textarea{min-height:70px;resize:vertical}
.prj-dlg .row{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
.prj-dlg .err{color:var(--danger,#ff7b72);font-size:13px;min-height:1em}
.prj-dlg ul{margin:0;padding-left:20px}
.prj-dlg .hint{font-size:12px;color:var(--muted,#9aa2b2);margin:0}
`;

  let root = null, projects = [];

  function el(tag, attrs, kids) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'class') e.className = attrs[k];
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function toast(msg, kind) { try { if (typeof window.showToast === 'function') return window.showToast(msg, kind || 'info'); } catch (e) {} }
  async function api(method, url, body) {
    const r = await fetch(url, { method: method, cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    let d = {}; try { d = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    return d;
  }
  const words = function (s) { return String(s || '').trim().split(/\s+/).filter(Boolean).length; };
  const fmtDate = function (d) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return '—';
    const dt = new Date(d + 'T12:00:00');
    return dt.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' });
  };
  function refreshTasks() { try { if (window.bridgeLoadTasks) window.bridgeLoadTasks(); } catch (e) {} try { if (window.bridgeRefreshProjects) window.bridgeRefreshProjects(); } catch (e) {} }

  // ── Dialog helper ──
  function dialog(title, bodyKids, buttons) {
    return new Promise(function (resolve) {
      const err = el('div', { class: 'err' });
      const ov = el('div', { class: 'prj-dlg' });
      const box = el('div', { class: 'box', role: 'dialog', 'aria-label': title });
      box.appendChild(el('h3', { text: title }));
      bodyKids.forEach(function (k) { box.appendChild(k); });
      box.appendChild(err);
      const row = el('div', { class: 'row' });
      const close = function (v) { ov.remove(); resolve(v); };
      buttons.forEach(function (b) {
        row.appendChild(el('button', { text: b.label, class: b.cls || '', onclick: async function (e) {
          e.preventDefault();
          if (!b.run) return close(b.value);
          err.textContent = '';
          try { const v = await b.run(); if (v !== undefined) close(v); } catch (x) { err.textContent = x.message || String(x); }
        } }));
      });
      box.appendChild(row);
      ov.appendChild(box);
      ov.addEventListener('click', function (e) { if (e.target === ov) close(null); });
      (root || document.body).appendChild(ov);
      const f = box.querySelector('input,textarea,select'); if (f) try { f.focus(); } catch (e) {}
    });
  }
  function field(label, value, opts) {
    opts = opts || {};
    const inp = opts.multi ? el('textarea') : el('input', { type: 'text' });
    inp.value = value || '';
    if (opts.placeholder) inp.placeholder = opts.placeholder;
    if (opts.max) inp.maxLength = opts.max;
    return { el: el('label', null, [label, inp]), get: function () { return inp.value.trim(); } };
  }
  function parentField(selfId, current) {
    const sel = el('select');
    sel.appendChild(new Option('— None (top level) —', ''));
    projects.filter(function (p) { return !p.parent_id && p.id !== selfId && p.status === 'open'; })
      .forEach(function (p) { sel.appendChild(new Option(p.name, p.id)); });
    sel.value = current || '';
    return { el: el('label', null, ['Inside project (one level only)', sel]), get: function () { return sel.value; } };
  }

  // ── Project create / edit ──
  async function editProject(p) {
    const isNew = !p;
    p = p || {};
    const name = field('Name (2–3 words)', p.name, { max: 60, placeholder: 'e.g. GWC purchase' });
    const goal = field('Goal', p.goal, { multi: true });
    const doneWhen = field('Done when', p.done_when, { placeholder: 'e.g. Shares transferred' });
    const parent = parentField(p.id, p.parent_id);
    const code = field('Short code (internal, optional)', p.code, { max: 8, placeholder: 'auto' });
    const notes = field('Notes (the project room’s standing brief)', p.notes, { multi: true });
    const r = await dialog(isNew ? 'New project' : 'Edit project', [name.el, goal.el, doneWhen.el, parent.el, notes.el, code.el], [
      { label: 'Cancel', value: null },
      { label: isNew ? 'Create' : 'Save', cls: 'primary', run: async function () {
        const body = { name: name.get(), goal: goal.get(), done_when: doneWhen.get(), parent_id: parent.get(), notes: notes.get() };
        if (words(body.name) > 3) throw new Error('Project names are 2 or 3 words');
        if (code.get()) body.code = code.get();
        if (isNew) await api('POST', API, body); else await api('POST', API + '/' + p.id + '/update', body);
        return true;
      } },
    ]);
    if (r) { toast(isNew ? 'Project created' : 'Project saved', 'success'); await load(); refreshTasks(); }
  }

  // ── Add a task under a project ──
  async function addTask(p) {
    const title = field('Task (2–3 words — shown as “' + p.name + ' / …”)', '', { max: 120 });
    const who = field('Waiting on (person, optional)', '');
    const when = el('input', { type: 'date' });
    when.value = new Date().toISOString().slice(0, 10);
    // [REQ_TASK_FIELDS_V1] #910: priority, area, next step and done-when are required.
    const pri = el('select', { class: 'rtf-pri' });
    [['', 'Choose…'], ['0', 'P0 urgent'], ['1', 'P1 high'], ['2', 'P2 normal'], ['3', 'P3 low']].forEach(function (o) { pri.appendChild(el('option', { value: o[0], text: o[1] })); });
    const area0 = ((p.tasks || []).map(function (x) { return x.area; }).filter(Boolean)[0]) || '';
    const area = field('Area', area0, { max: 100, placeholder: 'e.g. Adlux' });
    const next = field('Next step', '', { max: 500, placeholder: 'The very next action' });
    const doneW = field('Done when', '', { max: 500, placeholder: 'What finished looks like' });
    const r = await dialog('New task in ' + p.name, [title.el, el('label', null, ['Priority', pri]), area.el, next.el, doneW.el, who.el, el('label', null, ['Date', when])], [
      { label: 'Cancel', value: null },
      { label: 'Create', cls: 'primary', run: async function () {
        const t = title.get();
        if (!t) throw new Error('Title is empty');
        const miss = [[pri.value, 'priority'], [area.get(), 'area'], [next.get(), 'next step'], [doneW.get(), 'done when']].filter(function (x) { return !x[0]; }).map(function (x) { return x[1]; });
        if (miss.length) throw new Error('Please fill in: ' + miss.join(', '));
        if (words(t) > 3 && !confirm('Task titles are 2–3 words. Use “' + t + '” anyway?')) return undefined;
        const d = await api('POST', TASKS, { title: t, project: p.name, scheduled: when.value || '', priority: pri.value, area: area.get(), next_step: next.get(), done_when: doneW.get() });
        if (who.get() && d.file) await api('POST', TASKS + '/' + encodeURIComponent(d.file) + '/update', { fields: { person: who.get() } });
        return d;
      } },
    ]);
    if (r) { toast('Task #' + r.id + ' added to ' + p.name, 'success'); await load(); refreshTasks(); }
  }

  // ── Complete (always shows the exact list first) ──
  async function completeProject(p) {
    let pv;
    try { pv = await api('GET', API + '/' + p.id + '/complete'); } catch (e) { toast(e.message, 'error'); return; }
    if (pv.open_children && pv.open_children.length) { toast('Complete the projects inside it first: ' + pv.open_children.join(', '), 'warning'); return; }
    const list = pv.open_tasks || [];
    const kids = [el('p', { class: 'hint', text: list.length
      ? 'This closes the project and these ' + list.length + ' open task' + (list.length === 1 ? '' : 's') + ':'
      : 'This project has no open tasks. Only the project is marked done.' })];
    if (list.length) kids.push(el('ul', null, list.map(function (t) { return el('li', { text: '#' + t.id + ' ' + t.title }); })));
    const r = await dialog('Complete ' + p.name + '?', kids, [
      { label: 'Cancel', value: null },
      { label: list.length ? 'Close project and ' + list.length + ' task' + (list.length === 1 ? '' : 's') : 'Close project', cls: 'primary', run: async function () {
        return api('POST', API + '/' + p.id + '/complete', { files: list.map(function (t) { return t.file; }) });
      } },
    ]);
    if (r) { toast(p.name + ' completed', 'success'); await load(); refreshTasks(); }
  }

  // ── Room ──
  function brief(p) {
    const lines = ['Project room: ' + p.name + '.'];
    if (p.goal) lines.push('Goal: ' + p.goal);
    if (p.done_when) lines.push('Done when: ' + p.done_when);
    if (p.parent_name) lines.push('Part of: ' + p.parent_name);
    if (p.notes) lines.push('', 'Notes:', p.notes);
    lines.push('', 'Open tasks:');
    if (p.open_tasks.length) p.open_tasks.forEach(function (t) {
      lines.push('- #' + t.id + ' ' + p.name + ' / ' + t.title + ' — ' + fmtDate(t.scheduled) + (t.person ? ' — waiting on ' + t.person : '') + (t.next_step ? ' — next: ' + t.next_step : ''));
    }); else lines.push('- none yet');
    lines.push('', 'This room works across the whole project; treat the notes above as your standing brief. ' +
      'Each task is one thread: one person or activity, with one date and one waiting-on. ' +
      'When we agree a new piece of work, create it as a task in project "' + p.name + '" with a 2–3 word title. ' +
      'When you post a card, say which task (#number) it is about. Never send email or WhatsApp without my OK.');
    return lines.join('\n');
  }
  function openRoom(p) {
    if (!window.bridgeOpenProjectRoom) { toast('Reload the Bridge to use project rooms', 'warning'); return; }
    leave();
    window.bridgeOpenProjectRoom(p, brief(p));
  }

  // ── Promote a task to a project (also called from the task menu) ──
  async function promote(t) {
    if (!projects.length) { try { projects = (await api('GET', API)).projects || []; } catch (e) {} }
    const name = field('Project name (2–3 words)', '', { max: 60 });
    const own = field('This task’s own thread (2–3 words)', t.title, { max: 120 });
    const goal = field('Goal', '', { multi: true });
    const doneWhen = field('Done when', '');
    const parent = parentField(null, '');
    const threads = field('Other threads, one per line: title | waiting on | YYYY-MM-DD', '', { multi: true, placeholder: 'Baker Tilly | Nick Li | 2026-12-10' });
    const r = await dialog('Make #' + t.id + ' a project', [
      el('p', { class: 'hint', text: '#' + t.id + ' stays as the project’s first task. Its room becomes the project room.' }),
      name.el, own.el, goal.el, doneWhen.el, parent.el, threads.el,
    ], [
      { label: 'Cancel', value: null },
      { label: 'Make project', cls: 'primary', run: async function () {
        if (words(name.get()) > 3) throw new Error('Project names are 2 or 3 words');
        const d = await api('POST', API + '/promote', { file: t.file, name: name.get(), title: own.get(), goal: goal.get(), done_when: doneWhen.get(), parent_id: parent.get() });
        const made = [];
        for (const line of threads.get().split('\n').map(function (x) { return x.trim(); }).filter(Boolean)) {
          const parts = line.split('|').map(function (x) { return x.trim(); });
          // [REQ_TASK_FIELDS_V1] quick-entry lines inherit #t's priority and area; next step names
          // the person waited on; the done-when is drafted and flagged on the task for checking.
          const c = await api('POST', TASKS, { title: parts[0], project: d.project.name, scheduled: /^\d{4}-\d{2}-\d{2}$/.test(parts[2] || '') ? parts[2] : '',
            priority: t.priority !== '' && t.priority != null ? t.priority : '', area: t.area || '', next_step: parts[1] ? 'Follow up with ' + parts[1] : '',
            fill_defaults: true, source: 'Make it a project (#' + t.id + ')' });
          if (parts[1] && c.file) await api('POST', TASKS + '/' + encodeURIComponent(c.file) + '/update', { fields: { person: parts[1] } });
          made.push('#' + c.id);
        }
        return { project: d.project, made: made };
      } },
    ]);
    if (r) { toast('Project ' + r.project.name + ' created' + (r.made.length ? ' with ' + r.made.join(', ') : ''), 'success'); await load(); refreshTasks(); }
  }
  window.bridgePromoteTask = promote;

  // ── Render ──
  function card(p, isChild) {
    const c = el('div', { class: 'card' + (isChild ? ' child' : '') + (p.status === 'done' ? ' done' : '') });
    c.appendChild(el('div', { class: 'head' }, [
      el('span', { class: 'name', text: p.name }),
      p.code ? el('span', { class: 'chip', text: p.code, title: 'Internal code' }) : null,
      p.status === 'done' ? el('span', { class: 'chip done', text: 'Done' }) : null,
      p.parent_name ? el('span', { class: 'meta', text: 'part of ' + p.parent_name }) : null,
    ]));
    if (p.goal) c.appendChild(el('p', { class: 'meta' }, [el('b', { text: 'Goal: ' }), p.goal]));
    if (p.done_when) c.appendChild(el('p', { class: 'meta' }, [el('b', { text: 'Done when: ' }), p.done_when]));
    if (p.no_open_task) c.appendChild(el('div', { class: 'warn', text: '⚠ No open task. Add the next step, or complete the project.' }));
    if (p.open_tasks.length) {
      // Two-line rows (not a table) so it reads well in a narrow side panel too.
      const list = el('div', { class: 'tlist' });
      p.open_tasks.forEach(function (t) {
        const bits = [fmtDate(t.scheduled)];
        if (t.person) bits.push('waiting on ' + t.person);
        if (t.next_step) bits.push('next: ' + t.next_step);
        const row = el('div', { class: 'trow', title: 'Show in task list', tabindex: '0' }, [
          el('div', { class: 'tt' }, [el('span', { class: 'num', text: '#' + t.id + ' ' }), t.title]),
          el('div', { class: 'tm', text: bits.join(' · ') }),
        ]);
        const go = function () {
          leave();
          try { const tp = document.getElementById('tasks-panel'); if (tp && tp.classList.contains('tasks-panel-hidden')) { const bt = document.getElementById('btn-tasks'); if (bt) bt.click(); } } catch (e) {}
          try { const s = document.getElementById('task-search'); if (s) { s.value = t.id; s.dispatchEvent(new Event('input')); } } catch (e) {}
        };
        row.addEventListener('click', go);
        row.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
        list.appendChild(row);
      });
      c.appendChild(list);
    }
    const meta = [];
    if (p.done_count) meta.push(p.done_count + ' done');
    if (p.room_key) meta.push('has a room');
    if (meta.length) c.appendChild(el('p', { class: 'meta', text: meta.join(' · ') }));
    const acts = el('div', { class: 'actions' });
    if (p.status === 'open') {
      acts.appendChild(el('button', { text: p.room_key ? '💬 Open room' : '💬 Start room', onclick: function () { openRoom(p); } }));
      acts.appendChild(el('button', { text: '+ Task', onclick: function () { addTask(p); } }));
      acts.appendChild(el('button', { text: '✎ Edit', onclick: function () { editProject(p); } }));
      acts.appendChild(el('button', { text: '✓ Complete…', onclick: function () { completeProject(p); } }));
    } else {
      acts.appendChild(el('button', { text: '↺ Reopen', onclick: async function () { try { await api('POST', API + '/' + p.id + '/reopen'); await load(); } catch (e) { toast(e.message, 'error'); } } }));
    }
    c.appendChild(acts);
    return c;
  }
  function render() {
    const body = root.querySelector('.body');
    body.textContent = '';
    const open = projects.filter(function (p) { return p.status === 'open'; });
    const done = projects.filter(function (p) { return p.status !== 'open'; });
    if (!projects.length) body.appendChild(el('p', { class: 'empty', text: 'No projects yet. Use “New project”, or “Make it a project…” on a task’s menu.' }));
    open.filter(function (p) { return !p.parent_id; }).forEach(function (p) {
      body.appendChild(card(p, false));
      open.filter(function (k) { return k.parent_id === p.id; }).forEach(function (k) { body.appendChild(card(k, true)); });
    });
    // children whose parent is done still show
    open.filter(function (k) { return k.parent_id && !open.some(function (p) { return p.id === k.parent_id; }); }).forEach(function (k) { body.appendChild(card(k, true)); });
    if (done.length) {
      const d = el('details', null, [el('summary', { text: 'Done (' + done.length + ')' })]);
      done.forEach(function (p) { d.appendChild(card(p, false)); });
      body.appendChild(d);
    }
  }
  async function load() {
    try { projects = (await api('GET', API)).projects || []; } catch (e) { toast('Projects: ' + e.message, 'error'); projects = []; }
    if (root) render();
  }
  const inPanel = () => !!window.bridgePanels;   // [SIDE_PANELS_V1]
  function hide() {
    if (root) { root.remove(); root = null; }
    document.removeEventListener('keydown', onKey);
    if (window.bridgePanels) window.bridgePanels.closed('projects');
  }
  function onKey(e) {
    if (e.key !== 'Escape' || document.querySelector('.prj-dlg')) return;
    if (inPanel() && /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '')) return;
    hide();
  }
  // Leaving the page for the task list / a room: in a side panel it simply stays open.
  function leave() { if (!inPanel()) hide(); }
  function show() {
    if (root) return;
    root = el('div', { class: 'prj', role: 'dialog', 'aria-label': 'Projects' }, [
      el('div', { class: 'topbar' }, [el('b', { text: '🗂 Projects' }),
        el('button', { text: '+ New project', onclick: function () { editProject(null); } }),
        el('button', { text: '✕ Close', onclick: hide })]),
      el('div', { class: 'wrap' }, [
        el('h1', { text: 'Projects' }),
        el('p', { class: 'sub', text: 'An outcome made of several tasks. Projects stay out of the daily list; their tasks show as “Project / task”.' }),
        el('div', { class: 'body' }, [el('p', { class: 'empty', text: 'Loading…' })]),
      ]),
    ]);
    if (window.bridgePanels) window.bridgePanels.mount('projects', root, hide); else document.body.appendChild(root);   // [SIDE_PANELS_V1]
    document.addEventListener('keydown', onKey);
    load();
  }
  window.bridgeShowProjects = show;

  function init() {
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const actions = document.querySelector('#tasks-header .tasks-actions');
    if (actions && !document.getElementById('btn-projects')) {
      const b = el('button', { id: 'btn-projects', title: 'Projects', text: '🗂', onclick: function () { if (window.bridgePanels) window.bridgePanels.toggle('projects'); else show(); } });
      actions.insertBefore(b, actions.firstChild);
    }
    try { if (new URLSearchParams(location.search).get('projects') === '1') show(); } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
