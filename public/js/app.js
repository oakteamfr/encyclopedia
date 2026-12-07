import { icon, ICON_NAMES } from './icons.js';
import { KINDS, TEMPLATES, REGISTERS, CHECK_STATUS, preprocessMarkdown, postprocessHtml, fmtBytes, fmtDate, naturalCompare } from './shared.js';
import { buildBooklet } from './booklet.js';

// ================= utilities =================
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const can = (role) => ({ reader: 0, editor: 1, admin: 2 })[S.me?.role] >= ({ reader: 0, editor: 1, admin: 2 })[role];

// Read requests are bounded in time and retried: over a VPN a request can stall (lost packets,
// stale connection); without a timeout the page would stay on "Loading…" forever.
const READ_TIMEOUTS_MS = [10000, 15000, 20000]; // 3 attempts, about 45 s at most
async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(t); }
}
async function api(method, url, body) {
  const opts = { method, headers: { 'X-Requested-With': 'encyclopedia' }, credentials: 'same-origin' };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  let r;
  if (method === 'GET') {
    for (let i = 1; ; i++) {
      try { opts.cache = 'no-store'; r = await fetchWithTimeout(url, opts, READ_TIMEOUTS_MS[i - 1]); break; }
      catch (e) {
        if (i >= READ_TIMEOUTS_MS.length) throw Object.assign(new Error('The server did not answer. Check your network or VPN connection, then retry.'), { network: true });
        await new Promise((ok) => setTimeout(ok, 400 * i));
      }
    }
  } else {
    try { r = await fetch(url, opts); }
    catch { throw new Error('The server could not be reached. Check your network or VPN connection, then retry.'); }
  }
  if (r.status === 401 && !url.endsWith('/login')) { S.me = null; renderLogin(); throw new Error('Session expired. Please sign in again.'); }
  const data = r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error(data?.error || `Request failed (${r.status})`);
  return data;
}

function toast(msg, err = false) {
  const el = document.createElement('div');
  el.className = `toast${err ? ' err' : ''}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), err ? 6000 : 3200);
}
const fail = (e) => toast(e.message || String(e), true);

function modal({ title, body, foot = '', wide = false, onMount }) {
  return new Promise((resolve) => {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>${title}</h3><button class="btn ghost sm" data-close>${icon('x')}</button></div>
      <div class="modal-body">${body}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ''}</div>`;
    const close = (v) => { bg.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    bg.addEventListener('mousedown', (e) => { if (e.target === bg) close(null); });
    bg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => close(null)));
    document.addEventListener('keydown', onKey);
    document.body.append(bg);
    onMount?.(bg, close);
    setTimeout(() => bg.querySelector('input:not([type=hidden]):not([type=file]),textarea,select')?.focus(), 30);
  });
}

function confirmDialog(message, okLabel = 'Delete', danger = true) {
  return modal({
    title: 'Please confirm', body: `<p style="margin:0">${message}</p>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn ${danger ? 'primary' : 'primary'}" data-ok style="${danger ? 'background:var(--danger);border-color:var(--danger)' : ''}">${okLabel}</button>`,
    onMount: (bg, close) => bg.querySelector('[data-ok]').addEventListener('click', () => close(true)),
  });
}

// ================= state =================
const S = { me: null, boot: null, editingDirty: false };

function applyAccent(color) {
  if (/^#[0-9a-f]{6}$/i.test(color || '')) document.documentElement.style.setProperty('--accent', color);
}

async function loadBoot() {
  S.boot = await api('GET', '/api/bootstrap');
  S.me = S.boot.me;
  applyAccent(S.boot.settings.accent_color);
  document.title = `${S.boot.settings.document_title} — ${S.boot.settings.client_name}`;
}

const mediaById = (id) => S.boot.media.find((m) => m.id === Number(id));
function resolveMedia(id) {
  const m = mediaById(id);
  return m ? { url: `/api/media/${m.id}/file`, download: `/api/media/${m.id}/file?download=1`, mime: m.mime, title: m.title } : null;
}

function renderMd(md) {
  const html = postprocessHtml(window.marked.parse(preprocessMarkdown(md, resolveMedia), { gfm: true, breaks: false }));
  return window.DOMPurify.sanitize(html, { ADD_TAGS: ['video', 'audio', 'figure', 'figcaption'], ADD_ATTR: ['controls', 'preload', 'target'] });
}

function addHeadingIds(root) {
  const used = new Set();
  return $$('h2, h3', root).map((h) => {
    let id = h.textContent.toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'section';
    while (used.has(id)) id += '-x';
    used.add(id);
    h.id = id;
    return { id, text: h.textContent, level: h.tagName };
  });
}

// ================= router =================
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [p, qs] = raw.split('?');
  return { parts: p.split('/').filter(Boolean), query: new URLSearchParams(qs || '') };
}
const go = (h) => { location.hash = h; };

window.addEventListener('hashchange', () => {
  if (S.editingDirty && !confirm('You have unsaved changes. Leave this page?')) {
    history.replaceState(null, '', S.editingHash);
    return;
  }
  S.editingDirty = false;
  window.onbeforeunload = null;
  route();
});

let routeSeq = 0;
async function route() {
  if (!S.me) return;
  const seq = ++routeSeq;
  const { parts, query } = parseHash();
  const main = $('#main');
  $('.shell')?.classList.remove('nav-open');
  $$('.modal-bg').forEach((m) => m.remove());
  setActiveNav(parts);
  main.innerHTML = '<div class="page"><div class="empty muted">Loading…</div></div>';
  window.scrollTo(0, 0);
  try {
    const [a, b, c] = parts;
    if (!a) return await viewHome(main);
    if (a === 'section') return await viewSection(main, Number(b));
    if (a === 'article' && b === 'new') return await viewEditor(main, null, query);
    if (a === 'article' && c === 'edit') return await viewEditor(main, Number(b));
    if (a === 'article' && c === 'history') return await viewHistory(main, Number(b));
    if (a === 'article') return await viewArticle(main, Number(b));
    if (a === 'register') return await viewRegister(main, b);
    if (a === 'media') return await viewMedia(main);
    if (a === 'checklist') return await viewChecklist(main);
    if (a === 'search') return await viewSearch(main, query.get('q') || '');
    if (a === 'booklet') return await viewBooklet(main);
    if (a === 'admin' && can('admin')) return await viewAdmin(main, b || 'general');
    main.innerHTML = `<div class="page"><div class="empty">${icon('info', 32)}<p>Page not found.</p><a class="btn" href="#/">Back to home</a></div></div>`;
  } catch (e) {
    if (seq !== routeSeq) return; // the user has already moved to another page
    main.innerHTML = `<div class="page"><div class="empty">${icon('info', 32)}<p>${esc(e.message)}</p>
      <div style="display:flex;gap:8px;justify-content:center"><button class="btn primary" id="retry-route">Retry</button><a class="btn" href="#/">Back to home</a></div></div></div>`;
    $('#retry-route', main)?.addEventListener('click', () => route());
  }
}

// ================= login =================
async function renderLogin() {
  let b = { document_title: 'IT System Encyclopedia', client_name: '', provider_name: '' };
  try { b = await api('GET', '/api/branding'); applyAccent(b.accent_color); } catch {}
  document.title = b.document_title;
  $('#app').innerHTML = `
  <div class="login">
    <div class="login-art">
      <div>${b.client_logo ? '<img src="/api/branding/logo/client" alt="">' : ''}</div>
      <div><div class="kicker">${esc(b.client_name)}</div><h1>${esc(b.document_title)}</h1>
        <p>The complete reference of your information system: architecture, network, servers, procedures, videos — and the reasons behind every decision.</p></div>
      <div style="font-size:13px;opacity:.8">Prepared by ${esc(b.provider_name)}</div>
    </div>
    <div class="login-form">
      <form id="login-form" autocomplete="on">
        <h2>Sign in</h2><p>Use the account provided with your handover.</p>
        <label class="f">Username<input class="input" name="username" autocomplete="username" required></label>
        <label class="f">Password<input class="input" name="password" type="password" autocomplete="current-password" required></label>
        <div class="login-err" id="login-err"></div>
        <button class="btn primary" type="submit">${icon('lock', 16)} Sign in</button>
        <div class="login-foot">${icon('shield', 14)} Private documentation — authorized personnel only</div>
      </form>
    </div>
  </div>`;
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('POST', '/api/login', { username: fd.get('username'), password: fd.get('password') });
      await start();
    } catch (err) { $('#login-err').textContent = err.message; }
  });
}

// ================= shell =================
function renderShell() {
  const s = S.boot.settings;
  const initials = (s.client_name || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  $('#app').innerHTML = `
  <div class="shell">
    <aside class="side">
      <a class="brand" href="#/">
        <div class="brand-logo">${s.client_logo_media_id ? '<img src="/api/branding/logo/client" alt="">' : esc(initials)}</div>
        <div class="brand-text"><b>${esc(s.client_name)}</b><span>IT Encyclopedia</span></div>
      </a>
      <form class="side-search" id="side-search">${icon('search', 15)}<input name="q" placeholder="Search everything…" autocomplete="off"><kbd>/</kbd></form>
      <nav class="nav" id="nav"></nav>
      <div class="side-foot">
        <div class="who"><b>${esc(S.me.name || S.me.username)}</b><span>${esc(S.me.role)}</span></div>
        <button title="Change password" id="btn-account">${icon('key', 17)}</button>
        <button title="Sign out" id="btn-logout">${icon('logout', 17)}</button>
      </div>
    </aside>
    <div class="main">
      <div class="topbar"><button id="btn-menu">${icon('menu', 22)}</button><b>${esc(s.client_name)}</b></div>
      <div id="main"></div>
    </div>
  </div>`;
  renderNav();
  $('#side-search').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    if (q) go(`#/search?q=${encodeURIComponent(q)}`);
  });
  $('#btn-logout').addEventListener('click', async () => { await api('POST', '/api/logout'); S.me = null; renderLogin(); });
  $('#btn-account').addEventListener('click', changePassword);
  $('#btn-menu').addEventListener('click', () => $('.shell').classList.toggle('nav-open'));
  $('.side').addEventListener('click', (e) => { if (e.target === $('.side')) $('.shell').classList.remove('nav-open'); });
}

function renderNav() {
  const c = S.boot.counts;
  const link = (href, ic, label, count = '') => `<a href="${href}" data-href="${href}">${icon(ic, 17)}<span class="t">${esc(label)}</span>${count !== '' ? `<span class="count">${count}</span>` : ''}</a>`;
  $('#nav').innerHTML = `
    ${link('#/', 'home', 'Home')}
    <h6>Documentation</h6>
    ${S.boot.sections.map((s) => link(`#/section/${s.id}`, s.icon, s.title, s.article_count || '')).join('')}
    <h6>Registers</h6>
    ${link('#/register/assets', 'box', 'Inventory', c.assets || '')}
    ${link('#/register/networks', 'network', 'IP Plan', c.networks || '')}
    ${link('#/register/contacts', 'briefcase', 'Contacts & Contracts', c.contacts || '')}
    ${link('#/media', 'film', 'Media Library', c.media || '')}
    ${link('#/checklist', 'checklist', 'Handover Checklist', c.checklist_total ? `${c.checklist_ack}/${c.checklist_total}` : '')}
    <h6>Deliverables</h6>
    ${link('#/booklet', 'printer', 'Handover Booklet')}
    ${can('admin') ? `<h6>Administration</h6>${link('#/admin/general', 'settings', 'Settings')}` : ''}`;
  setActiveNav(parseHash().parts);
}

function setActiveNav(parts) {
  let key = '#/';
  if (parts[0] === 'section') key = `#/section/${parts[1]}`;
  else if (parts[0] === 'article') key = S.currentSectionHref || '';
  else if (parts[0] === 'register') key = `#/register/${parts[1]}`;
  else if (['media', 'checklist', 'booklet'].includes(parts[0])) key = `#/${parts[0]}`;
  else if (parts[0] === 'admin') key = '#/admin/general';
  else if (parts[0]) key = '';
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.href === key));
}

async function refreshNav() {
  await loadBoot();
  renderNav();
}

async function changePassword() {
  await modal({
    title: 'Change my password',
    body: `<form id="pw-form"><label class="f" style="margin-bottom:12px">Current password<input class="input" type="password" name="current" required autocomplete="current-password"></label>
      <label class="f" style="margin-bottom:12px">New password <small>At least 10 characters</small><input class="input" type="password" name="password" required minlength="10" autocomplete="new-password"></label>
      <label class="f">Confirm new password<input class="input" type="password" name="confirm" required autocomplete="new-password"></label></form>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Update password</button>`,
    onMount: (bg, close) => bg.querySelector('[data-save]').addEventListener('click', async () => {
      const f = bg.querySelector('#pw-form');
      if (!f.reportValidity()) return;
      if (f.password.value !== f.confirm.value) return toast('The two new passwords do not match.', true);
      try { await api('POST', '/api/me/password', { current: f.current.value, password: f.password.value }); toast('Password updated.'); close(true); } catch (e) { fail(e); }
    }),
  });
}

// ================= home =================
async function viewHome(main) {
  await loadBoot(); renderNav();
  const s = S.boot.settings, c = S.boot.counts;
  const pct = c.checklist_total ? Math.round((c.checklist_ack / c.checklist_total) * 100) : 0;
  main.innerHTML = `<div class="page">
    <section class="hero">
      ${s.client_logo_media_id ? '<img class="hero-logo" src="/api/branding/logo/client" alt="">' : ''}
      <div class="kicker">${esc(s.client_name)}</div>
      <h1>${esc(s.document_title)}</h1>
      <p>${esc(s.intro)}</p>
      <div class="hero-meta">
        <div><span>Prepared by</span><b>${esc(s.provider_name)}</b></div>
        ${s.handover_date ? `<div><span>Handover date</span><b>${esc(fmtDate(s.handover_date))}</b></div>` : ''}
        <div><span>Credentials</span><b>${icon('lock', 13)} Provided in the secure vault</b></div>
      </div>
    </section>
    <div class="stats">
      <a class="card stat" href="#/section/${S.boot.sections[0]?.id || ''}"><b>${c.articles}</b><span>Articles</span></a>
      <a class="card stat" href="#/register/assets"><b>${c.assets}</b><span>Inventoried assets</span></a>
      <a class="card stat" href="#/register/networks"><b>${c.networks}</b><span>Networks / VLANs</span></a>
      <a class="card stat" href="#/media"><b>${c.videos}</b><span>Videos · ${c.media} media files</span></a>
      <a class="card stat" href="#/checklist"><b>${pct}%</b><span>Handover acknowledged</span><div class="bar"><i style="width:${pct}%"></i></div></a>
    </div>
    <h2 class="h">Documentation</h2>
    <div class="grid-sections">
      ${S.boot.sections.map((sec) => `<a class="card sec-card" href="#/section/${sec.id}">
        <div class="top"><div class="ico">${icon(sec.icon, 19)}</div><b>${esc(sec.title)}</b></div>
        <p>${esc(sec.description)}</p><div class="n">${sec.article_count} article${sec.article_count === 1 ? '' : 's'}</div></a>`).join('')}
    </div>
    <div class="two-col">
      <div class="card card-pad recent"><h3>Recently updated</h3>
        ${S.boot.recent.length ? S.boot.recent.map((a) => `<a href="#/article/${a.id}">${icon('file', 17, 'muted')}<div><b>${esc(a.title)}</b><span>${esc(a.section_title || '')} · ${esc(fmtDate(a.updated_at, true))}${a.updated_by ? ` · ${esc(a.updated_by)}` : ''}</span></div></a>`).join('') : '<p class="muted">Nothing yet.</p>'}
      </div>
      <div>
        <div class="card card-pad" style="margin-bottom:14px"><h3>Quick actions</h3>
          <div class="actions" style="flex-direction:column;align-items:stretch">
            ${can('editor') ? `<a class="btn primary" href="#/article/new">${icon('plus', 16)} New article</a><a class="btn" href="#/media">${icon('upload', 16)} Upload videos &amp; files</a>` : ''}
            <a class="btn" href="#/booklet">${icon('printer', 16)} Handover booklet (PDF)</a>
            <a class="btn" href="#/checklist">${icon('checklist', 16)} Handover checklist</a>
          </div>
        </div>
        <div class="card card-pad"><h3>${icon('lock', 15)} About credentials</h3><p class="muted" style="margin:0;font-size:13px">Passwords are never stored in this encyclopedia. They have been handed over in a secure digital vault. Articles refer to vault entries by name.</p></div>
      </div>
    </div>
  </div>`;
}

// ================= section =================
async function viewSection(main, id) {
  const sec = S.boot.sections.find((s) => s.id === id);
  if (!sec) throw new Error('Section not found.');
  S.currentSectionHref = `#/section/${id}`;
  const arts = await api('GET', `/api/articles?section_id=${id}`);
  main.innerHTML = `<div class="page narrow">
    <div class="crumbs"><a href="#/">Home</a>${icon('chevron', 12)}<span>Documentation</span></div>
    <div class="page-head"><div class="ph-icon">${icon(sec.icon, 22)}</div>
      <div class="grow"><h1>${esc(sec.title)}</h1><p>${esc(sec.description)}</p></div>
      <div class="actions">
        ${can('admin') ? `<button class="btn" id="edit-sec">${icon('edit', 15)} Edit section</button>` : ''}
        ${can('editor') && arts.length ? `<button class="btn" id="move-arts">${icon('move', 15)} Move articles</button>` : ''}
        ${can('editor') ? `<a class="btn primary" href="#/article/new?section=${id}">${icon('plus', 15)} New article</a>` : ''}
      </div></div>
    <div class="art-list" id="art-list">
      ${arts.length ? arts.map((a, i) => {
        const k = KINDS[a.kind] || KINDS.note;
        const ic = { procedure: 'list', asset: 'server', decision: 'history', note: 'file' }[a.kind] || 'file';
        return `<a class="card art-row" href="#/article/${a.id}" style="--k:${k.color}">
          <div class="ico">${icon(ic, 17)}</div>
          <div class="body"><h3>${esc(a.title)}</h3>${a.summary ? `<p>${esc(a.summary)}</p>` : ''}
            <div class="meta"><span class="pill" style="--k:${k.color}">${k.label}</span> &nbsp;Updated ${esc(fmtDate(a.updated_at))}${a.tags ? ' · ' + a.tags.split(',').map((t) => esc(t.trim())).filter(Boolean).join(', ') : ''}</div></div>
          ${can('editor') && arts.length > 1 ? `<div class="move"><button data-move="${i}" data-dir="-1" title="Move up">${icon('arrowup', 16)}</button><button data-move="${i}" data-dir="1" title="Move down">${icon('arrowdown', 16)}</button></div>` : ''}
        </a>`;
      }).join('') : `<div class="card empty">${icon('book', 32)}<p>No article in this section yet.</p>${can('editor') ? `<a class="btn primary" href="#/article/new?section=${id}">${icon('plus', 15)} Write the first article</a>` : ''}</div>`}
    </div></div>`;
  $$('[data-move]', main).forEach((b) => b.addEventListener('click', async (e) => {
    e.preventDefault(); e.stopPropagation();
    const i = Number(b.dataset.move), j = i + Number(b.dataset.dir);
    if (j < 0 || j >= arts.length) return;
    [arts[i], arts[j]] = [arts[j], arts[i]];
    try {
      await Promise.all(arts.map((a, idx) => api('PUT', `/api/articles/${a.id}`, { position: idx + 1 })));
      viewSection(main, id);
    } catch (err) { fail(err); }
  }));
  $('#move-arts', main)?.addEventListener('click', async () => {
    if (await moveArticles(arts, id, [])) viewSection(main, id);
  });
  $('#edit-sec', main)?.addEventListener('click', () => editSection(sec).then((ok) => ok && refreshNav().then(() => viewSection(main, id))));
}

// Move articles to another section. `arts` = [{id, title}], `fromId` = current section (excluded from the targets).
async function moveArticles(arts, fromId, preselect = arts.map((a) => a.id)) {
  const targets = S.boot.sections.filter((s) => s.id !== fromId);
  if (!targets.length) { toast('There is no other section to move to.', true); return false; }
  const many = arts.length > 1;
  return modal({
    title: many ? 'Move articles to another section' : 'Move article to another section',
    body: `<form id="mvf" style="display:flex;flex-direction:column;gap:14px">
      <label class="f">Destination section<select class="input" name="section_id">${targets.map((s) => `<option value="${s.id}">${esc(s.title)}</option>`).join('')}</select></label>
      ${many ? `<div class="f" style="font-size:12.5px;font-weight:600;color:#3d4756">Articles to move
        <label style="font-weight:500;display:flex;gap:8px;align-items:center;margin-top:6px"><input type="checkbox" id="mv-all"> Select all</label>
        <div class="mv-list">${arts.map((a) => `<label><input type="checkbox" name="id" value="${a.id}" ${preselect.includes(a.id) ? 'checked' : ''}> <span>${esc(a.title)}</span></label>`).join('')}</div></div>`
        : `<p class="muted" style="margin:0">Article: <b>${esc(arts[0].title)}</b></p>`}
      <p class="faint" style="margin:0;font-size:12.5px">${many ? 'The articles keep their content, history, attachments and links; they are added' : 'The article keeps its content, history, attachments and links; it is added'} at the end of the destination section.</p></form>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>${icon('move', 15)} Move</button>`,
    onMount: (bg, close) => {
      const boxes = [...bg.querySelectorAll('input[name=id]')], all = bg.querySelector('#mv-all');
      const sync = () => { if (all) { const n = boxes.filter((b) => b.checked).length; all.checked = n === boxes.length; all.indeterminate = n > 0 && n < boxes.length; } };
      all?.addEventListener('change', () => { boxes.forEach((b) => { b.checked = all.checked; }); });
      boxes.forEach((b) => b.addEventListener('change', sync)); sync();
      bg.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = bg.querySelector('#mvf');
        const ids = many ? boxes.filter((b) => b.checked).map((b) => Number(b.value)) : [arts[0].id];
        if (!ids.length) { toast('Select at least one article.', true); return; }
        const sid = Number(f.section_id.value), dest = targets.find((s) => s.id === sid);
        try {
          const r = await api('POST', '/api/articles/move', { ids, section_id: sid });
          toast(`${r.moved} article${r.moved > 1 ? 's' : ''} moved to ${dest.title}.`);
          await refreshNav(); close(sid);
        } catch (e) { fail(e); }
      });
    },
  });
}

// ================= article view =================
async function viewArticle(main, id) {
  const a = await api('GET', `/api/articles/${id}`);
  S.currentSectionHref = a.section ? `#/section/${a.section.id}` : '';
  setActiveNav(['article']);
  const k = KINDS[a.kind] || KINDS.note;
  main.innerHTML = `<div class="page">
    <div class="crumbs"><a href="#/">Home</a>${icon('chevron', 12)}${a.section ? `<a href="#/section/${a.section.id}">${esc(a.section.title)}</a>${icon('chevron', 12)}` : ''}<span>${esc(a.title)}</span></div>
    <div class="art-layout">
      <article class="card art-doc">
        <span class="pill" style="--k:${k.color}">${k.label}</span>
        <h1 class="art-title">${esc(a.title)}</h1>
        ${a.summary ? `<p class="art-summary">${esc(a.summary)}</p>` : ''}
        <div class="art-meta">
          <span>${icon('clock', 14)} Updated ${esc(fmtDate(a.updated_at, true))}</span>
          ${a.updated_by ? `<span>${icon('user', 14)} ${esc(a.updated_by)}</span>` : ''}
          ${a.tags ? `<span>${a.tags.split(',').map((t) => t.trim()).filter(Boolean).map((t) => `<a class="tag" href="#/search?q=${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}</span>` : ''}
        </div>
        <div class="md" id="md">${renderMd(a.content) || '<p class="muted">This article is empty.</p>'}</div>
      </article>
      <aside class="aside">
        <div class="card no-print"><div class="actions" style="flex-direction:column;align-items:stretch">
          ${can('editor') ? `<a class="btn primary" href="#/article/${a.id}/edit">${icon('edit', 15)} Edit article</a>` : ''}
          <button class="btn" onclick="window.print()">${icon('printer', 15)} Print / PDF</button>
          <a class="btn" href="#/article/${a.id}/history">${icon('history', 15)} History (${a.revision_count})</a>
          ${can('editor') ? `<button class="btn" id="move-art">${icon('move', 15)} Move to another section</button>` : ''}
          ${can('editor') ? `<button class="btn danger" id="del-art">${icon('trash', 15)} Delete</button>` : ''}
        </div></div>
        <div class="card toc-card hidden" id="toc-card"><h4>On this page</h4><div class="toc" id="toc"></div></div>
        <div class="card"><h4>Attachments</h4><div id="att">
          ${a.attachments.length ? a.attachments.map((m) => `<a class="item" href="/api/media/${m.id}/file${/^(video|image|audio)\//.test(m.mime) || m.mime === 'application/pdf' ? '' : '?download=1'}" target="_blank">${icon(/^video/.test(m.mime) ? 'film' : /^image/.test(m.mime) ? 'image' : 'file', 15)}<span>${esc(m.title)} <small class="faint">${fmtBytes(m.size)}</small></span></a>`).join('') : '<p class="muted" style="margin:0;font-size:13px">No attachment.</p>'}
          </div>${can('editor') ? `<label class="btn sm" style="margin-top:10px">${icon('upload', 14)} Attach files<input type="file" multiple hidden id="att-up"></label>` : ''}</div>
        ${a.assets.length ? `<div class="card"><h4>Related assets</h4>${a.assets.map((x) => `<a class="item" href="#/register/assets?open=${x.id}">${icon('box', 15)}<span>${esc(x.name)} ${x.ip ? `<small class="mono faint">${esc(x.ip)}</small>` : ''}</span></a>`).join('')}</div>` : ''}
      </aside>
    </div></div>`;
  const heads = addHeadingIds($('#md'));
  if (heads.length > 2) {
    $('#toc-card').classList.remove('hidden');
    $('#toc').innerHTML = heads.map((h) => `<a href="javascript:void 0" data-id="${h.id}" class="${h.level === 'H3' ? 'h3' : ''}">${esc(h.text)}</a>`).join('');
    $$('#toc a').forEach((l) => l.addEventListener('click', () => document.getElementById(l.dataset.id)?.scrollIntoView({ behavior: 'smooth' })));
  }
  $('#move-art')?.addEventListener('click', async () => {
    if (await moveArticles([a], a.section?.id ?? null)) viewArticle(main, id);
  });
  $('#del-art')?.addEventListener('click', async () => {
    if (!(await confirmDialog(`Delete the article <b>${esc(a.title)}</b>? Its history will be deleted too.`))) return;
    try { await api('DELETE', `/api/articles/${a.id}`); toast('Article deleted.'); await refreshNav(); go(a.section ? `#/section/${a.section.id}` : '#/'); } catch (e) { fail(e); }
  });
  $('#att-up')?.addEventListener('change', async (e) => {
    const files = [...e.target.files];
    if (!files.length) return;
    toast(`Uploading ${files.length} file(s)…`);
    try { await uploadFiles(files, { article_id: a.id }); await loadBoot(); viewArticle(main, id); toast('Upload complete.'); } catch (err) { fail(err); }
  });
}

// ================= editor =================
async function viewEditor(main, id, query) {
  let a = id ? await api('GET', `/api/articles/${id}`) : { title: '', kind: 'procedure', summary: '', content: TEMPLATES.procedure, tags: '', section_id: Number(query?.get('section')) || S.boot.sections[0]?.id };
  if (!can('editor')) throw new Error('You do not have permission to edit.');
  S.editingHash = location.hash;
  main.innerHTML = `<div class="page" style="max-width:1400px">
    <div class="crumbs"><a href="#/">Home</a>${icon('chevron', 12)}${id ? `<a href="#/article/${id}">${esc(a.title)}</a>${icon('chevron', 12)}<span>Edit</span>` : '<span>New article</span>'}</div>
    <h1 style="margin:0 0 18px;font-size:23px">${id ? 'Edit article' : 'New article'}</h1>
    ${id ? '' : `<div class="kind-pick">${Object.entries(KINDS).map(([k, v]) => `<label style="--k:${v.color}"><input type="radio" name="kind" value="${k}" ${a.kind === k ? 'checked' : ''}><b>${v.label}</b><span>${{ procedure: 'How to do something, step by step', asset: 'Describe equipment or a service', decision: 'Why a choice was made', note: 'Blank page, free content' }[k]}</span></label>`).join('')}</div>`}
    <form id="ed-form">
      <div class="form-row">
        <label class="f" style="grid-column:span 2">Title<input class="input" name="title" required value="${esc(a.title)}" placeholder="e.g. Restoring a file from the NAS backup"></label>
        <label class="f">Section<select class="input" name="section_id">${S.boot.sections.map((s) => `<option value="${s.id}" ${s.id === a.section_id ? 'selected' : ''}>${esc(s.title)}</option>`).join('')}</select></label>
        ${id ? `<label class="f">Type<select class="input" name="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}" ${a.kind === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>` : ''}
      </div>
      <div class="form-row">
        <label class="f" style="grid-column:span 2">Summary <small>One sentence shown in lists and search results</small><input class="input" name="summary" value="${esc(a.summary)}"></label>
        <label class="f">Tags <small>Comma-separated</small><input class="input" name="tags" value="${esc(a.tags)}" placeholder="firewall, vpn"></label>
      </div>
      <div class="editor-grid">
        <div>
          <div class="toolbar" id="tb">
            <button type="button" data-a="h2" title="Heading">${icon('heading', 15)} H2</button>
            <button type="button" data-a="h3" title="Sub-heading">H3</button>
            <button type="button" data-a="bold" title="Bold (Ctrl+B)">${icon('bold', 15)}</button>
            <button type="button" data-a="italic" title="Italic (Ctrl+I)">${icon('italic', 15)}</button>
            <span class="sep"></span>
            <button type="button" data-a="ul" title="Bulleted list">${icon('listul', 15)}</button>
            <button type="button" data-a="ol" title="Numbered list">${icon('listol', 15)}</button>
            <button type="button" data-a="table" title="Table">${icon('table', 15)}</button>
            <button type="button" data-a="code" title="Code / command">${icon('code', 15)}</button>
            <button type="button" data-a="link" title="Link">${icon('link', 15)}</button>
            <span class="sep"></span>
            <button type="button" data-a="why" title="'Why' callout">${icon('info', 15)} Why</button>
            <button type="button" data-a="warning" title="Warning callout">${icon('shield', 15)} Warning</button>
            <button type="button" data-a="vault" title="Reference to the password vault">${icon('lock', 15)} Vault</button>
            <span class="sep"></span>
            <button type="button" data-a="media" title="Insert a video, image or file">${icon('film', 15)} Insert media</button>
          </div>
          <textarea class="input code" name="content" id="content" spellcheck="true">${esc(a.content)}</textarea>
          <p class="faint" style="font-size:12px;margin:6px 0 0">Markdown formatting · Ctrl+S to save · Never write passwords here: reference the vault entry instead.</p>
        </div>
        <div><div class="preview-label">Live preview</div><div class="preview md" id="preview"></div></div>
      </div>
      <div class="save-bar">
        <span class="status" id="ed-status">${id ? `Last saved ${esc(fmtDate(a.updated_at, true))}` : 'Not saved yet'}</span>
        <a class="btn" href="${id ? `#/article/${id}` : '#/'}">Cancel</a>
        <button class="btn primary" type="submit">${icon('check', 15)} Save article</button>
      </div>
    </form></div>`;

  const form = $('#ed-form'), ta = $('#content'), pv = $('#preview');
  const preview = () => { pv.innerHTML = renderMd(ta.value) || '<p class="faint">Nothing to preview yet.</p>'; };
  const dirty = () => { S.editingDirty = true; window.onbeforeunload = () => true; $('#ed-status').textContent = 'Unsaved changes'; };
  preview();
  ta.addEventListener('input', debounce(preview, 250));
  form.addEventListener('input', dirty);

  $$('input[name=kind]', main).forEach((r) => r.addEventListener('change', () => {
    const isTemplate = Object.values(TEMPLATES).includes(ta.value) || !ta.value.trim();
    if (isTemplate) { ta.value = TEMPLATES[r.value]; preview(); }
  }));

  const wrapSel = (before, after = before, placeholder = 'text') => {
    const { selectionStart: s, selectionEnd: e, value: v } = ta;
    const sel = v.slice(s, e) || placeholder;
    ta.setRangeText(before + sel + after, s, e, 'end');
    ta.setSelectionRange(s + before.length, s + before.length + sel.length);
    ta.focus(); ta.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const insertBlock = (text) => {
    const { selectionStart: s, value: v } = ta;
    const pre = s > 0 && v[s - 1] !== '\n' ? '\n\n' : (s > 1 && v[s - 2] !== '\n' ? '\n' : '');
    ta.setRangeText(pre + text + '\n', s, ta.selectionEnd, 'end');
    ta.focus(); ta.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const linePrefix = (prefix) => {
    const { selectionStart: s, selectionEnd: e, value: v } = ta;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    const block = v.slice(ls, e) || '';
    const lines = block.split('\n').map((l, i) => (typeof prefix === 'function' ? prefix(i) : prefix) + l);
    ta.setRangeText(lines.join('\n'), ls, e, 'end');
    ta.focus(); ta.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const actions = {
    h2: () => linePrefix('## '), h3: () => linePrefix('### '),
    bold: () => wrapSel('**'), italic: () => wrapSel('*'),
    ul: () => linePrefix('- '), ol: () => linePrefix((i) => `${i + 1}. `),
    table: () => insertBlock('| Column 1 | Column 2 | Column 3 |\n|---|---|---|\n|  |  |  |\n|  |  |  |'),
    code: () => (ta.value.slice(ta.selectionStart, ta.selectionEnd).includes('\n') || ta.selectionStart === ta.selectionEnd ? insertBlock('```\ncommand or configuration\n```') : wrapSel('`')),
    link: () => wrapSel('[', '](https://)', 'link text'),
    why: () => insertBlock('> [!WHY]\n> Explain the reason behind this choice.'),
    warning: () => insertBlock('> [!WARNING]\n> What to be careful about.'),
    vault: () => insertBlock('> [!IMPORTANT]\n> Credentials: see the vault entry **"…"**.'),
    media: () => pickMedia(id).then((m) => m && insertBlock(`![${m.title}](media:${m.id})`)),
  };
  $$('#tb button').forEach((b) => b.addEventListener('click', () => actions[b.dataset.a]()));
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'b') { e.preventDefault(); actions.bold(); }
    if ((e.ctrlKey || e.metaKey) && e.key === 'i') { e.preventDefault(); actions.italic(); }
    if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); }
  });
  const onKey = (e) => {
    if (!document.body.contains(form)) return document.removeEventListener('keydown', onKey);
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); form.requestSubmit(); }
  };
  document.addEventListener('keydown', onKey);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body = { title: fd.get('title'), section_id: Number(fd.get('section_id')), summary: fd.get('summary'), tags: fd.get('tags'), content: ta.value,
      kind: id ? fd.get('kind') : ($('input[name=kind]:checked', main)?.value || 'note') };
    try {
      let newId = id;
      if (id) await api('PUT', `/api/articles/${id}`, body);
      else newId = (await api('POST', '/api/articles', body)).id;
      S.editingDirty = false; window.onbeforeunload = null;
      toast('Article saved.');
      await refreshNav();
      go(`#/article/${newId}`);
    } catch (err) { fail(err); }
  });
}

async function pickMedia(articleId) {
  let list = await api('GET', '/api/media');
  return modal({
    title: 'Insert media', wide: true,
    body: `<div class="table-tools"><input class="input" id="pm-q" placeholder="Filter…"><label class="btn primary">${icon('upload', 15)} Upload new<input type="file" multiple hidden id="pm-up"></label><span class="muted" id="pm-status" style="font-size:13px"></span></div>
      <div class="media-grid" id="pm-grid" style="max-height:60vh;overflow:auto"></div>`,
    onMount: (bg, close) => {
      const draw = () => {
        const q = $('#pm-q', bg).value.toLowerCase();
        const items = list.filter((m) => !q || `${m.title} ${m.original_name}`.toLowerCase().includes(q));
        $('#pm-grid', bg).innerHTML = items.length ? items.map((m) => mediaCard(m)).join('') : '<div class="empty muted">No media. Upload a file to get started.</div>';
        $$('.mcard', bg).forEach((c) => c.addEventListener('click', () => close(list.find((m) => m.id === Number(c.dataset.id)))));
      };
      $('#pm-q', bg).addEventListener('input', draw);
      $('#pm-up', bg).addEventListener('change', async (e) => {
        const files = [...e.target.files]; if (!files.length) return;
        try {
          await uploadFiles(files, { article_id: articleId || '' }, (p) => { $('#pm-status', bg).textContent = `Uploading… ${p}%`; });
          $('#pm-status', bg).textContent = '';
          list = await api('GET', '/api/media'); await loadBoot(); draw();
        } catch (err) { fail(err); }
      });
      draw();
    },
  });
}

// ================= history =================
async function viewHistory(main, id) {
  const [a, revs] = await Promise.all([api('GET', `/api/articles/${id}`), api('GET', `/api/articles/${id}/revisions`)]);
  main.innerHTML = `<div class="page narrow">
    <div class="crumbs"><a href="#/">Home</a>${icon('chevron', 12)}<a href="#/article/${id}">${esc(a.title)}</a>${icon('chevron', 12)}<span>History</span></div>
    <div class="page-head"><div class="ph-icon">${icon('history', 22)}</div><div class="grow"><h1>Version history</h1><p>Every save keeps the previous version. You can view or restore any of them.</p></div></div>
    <div class="card">
      <div class="check-row"><div class="lbl"><b>Current version</b><span>${esc(fmtDate(a.updated_at, true))} · ${esc(a.updated_by || '')}</span></div><a class="btn sm" href="#/article/${id}">View</a></div>
      ${revs.map((r) => `<div class="check-row"><div class="lbl"><b>${esc(r.title)}</b><span>${esc(fmtDate(r.saved_at, true))} · ${esc(r.saved_by || '')} · ${fmtBytes(r.size)}</span></div><button class="btn sm" data-rev="${r.id}">View</button></div>`).join('') || '<div class="empty muted">No previous version yet.</div>'}
    </div></div>`;
  $$('[data-rev]', main).forEach((b) => b.addEventListener('click', async () => {
    const r = await api('GET', `/api/revisions/${b.dataset.rev}`);
    const ok = await modal({
      title: `Version of ${esc(fmtDate(r.saved_at, true))}`, wide: true,
      body: `<h2 style="margin-top:0">${esc(r.title)}</h2><div class="md">${renderMd(r.content)}</div>`,
      foot: `<button class="btn" data-close>Close</button>${can('editor') ? `<button class="btn primary" data-ok>${icon('history', 15)} Restore this version</button>` : ''}`,
      onMount: (bg, close) => bg.querySelector('[data-ok]')?.addEventListener('click', () => close(true)),
    });
    if (ok) { try { await api('POST', `/api/revisions/${r.id}/restore`); toast('Version restored.'); go(`#/article/${id}`); } catch (e) { fail(e); } }
  }));
}

// ================= registers =================
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/)[0] || '';
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : (firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',');
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

async function viewRegister(main, name) {
  const def = REGISTERS[name];
  if (!def) throw new Error('Unknown register.');
  const { query } = parseHash();
  let rows = await api('GET', `/api/r/${name}`);
  const articles = def.fields.some((f) => f.type === 'article') ? await api('GET', '/api/articles') : [];
  const cols = def.fields.filter((f) => f.table);
  let sortKey = def.groupBy ? def.groupBy : cols[0].key, sortDir = 1, filter = '', group = '';

  main.innerHTML = `<div class="page">
    <div class="crumbs"><a href="#/">Home</a>${icon('chevron', 12)}<span>Registers</span></div>
    <div class="page-head"><div class="ph-icon">${icon(def.icon, 22)}</div><div class="grow"><h1>${def.title}</h1><p>${def.description}</p></div>
      <div class="actions">
        <a class="btn" href="/api/r/${name}/csv">${icon('download', 15)} Export CSV</a>
        ${can('editor') ? `<label class="btn">${icon('upload', 15)} Import CSV<input type="file" accept=".csv,text/csv" hidden id="csv-in"></label><button class="btn primary" id="add-row">${icon('plus', 15)} Add ${def.singular}</button>` : ''}
      </div></div>
    <div class="table-tools"><input class="input" id="flt" placeholder="Filter ${def.title.toLowerCase()}…"><div class="chips" id="chips"></div><span class="muted" id="cnt" style="font-size:13px;margin-left:auto"></span></div>
    <div class="card tbl-wrap"><table class="tbl"><thead><tr>${cols.map((c) => `<th data-k="${c.key}">${c.label}</th>`).join('')}</tr></thead><tbody id="tb"></tbody></table></div>
  </div>`;

  const draw = () => {
    const f = filter.toLowerCase();
    const shown = rows.filter((r) => (!group || (r[def.groupBy] || 'Uncategorized') === group) && (!f || def.fields.some((x) => String(r[x.key] ?? '').toLowerCase().includes(f))))
      .sort((a, b) => sortDir * (naturalCompare(a[sortKey], b[sortKey]) || naturalCompare(a[cols[0].key], b[cols[0].key])));
    $('#tb', main).innerHTML = shown.length ? shown.map((r) => `<tr data-id="${r.id}">${cols.map((c) => `<td class="${c.mono ? 'mono' : ''}">${c.key === cols[0].key ? `<b>${esc(r[c.key])}</b>` : c.type === 'date' ? esc(fmtDate(r[c.key])) : c.type === 'email' && r[c.key] ? `<a href="mailto:${esc(r[c.key])}" onclick="event.stopPropagation()">${esc(r[c.key])}</a>` : esc(r[c.key])}</td>`).join('')}</tr>`).join('')
      : `<tr><td colspan="${cols.length}"><div class="empty">${rows.length ? 'No match.' : `Nothing here yet.${can('editor') ? ' Add entries one by one or import a CSV file.' : ''}`}</div></td></tr>`;
    $('#cnt', main).textContent = `${shown.length} of ${rows.length}`;
    $$('th', main).forEach((th) => { th.classList.toggle('sorted', th.dataset.k === sortKey); th.innerHTML = `${cols.find((c) => c.key === th.dataset.k).label}${th.dataset.k === sortKey ? (sortDir > 0 ? ' ▲' : ' ▼') : ''}`; });
    $$('#tb tr[data-id]', main).forEach((tr) => tr.addEventListener('click', () => openRow(rows.find((r) => r.id === Number(tr.dataset.id)))));
  };
  const drawChips = () => {
    if (!def.groupBy) return;
    const cats = [...new Set(rows.map((r) => r[def.groupBy] || 'Uncategorized'))].sort(naturalCompare);
    $('#chips', main).innerHTML = cats.length > 1 ? [`<button class="chip ${!group ? 'on' : ''}" data-g="">All</button>`, ...cats.map((c) => `<button class="chip ${group === c ? 'on' : ''}" data-g="${esc(c)}">${esc(c)} <span class="faint">${rows.filter((r) => (r[def.groupBy] || 'Uncategorized') === c).length}</span></button>`)].join('') : '';
    $$('.chip', main).forEach((b) => b.addEventListener('click', () => { group = b.dataset.g; drawChips(); draw(); }));
  };
  const reload = async () => { rows = await api('GET', `/api/r/${name}`); drawChips(); draw(); refreshNav(); };

  async function openRow(row) {
    const editable = can('editor');
    const isNew = !row;
    row = row || {};
    const fieldHtml = (f) => {
      const v = row[f.key] ?? '';
      const dis = editable ? '' : 'disabled';
      let input;
      if (f.type === 'textarea') input = `<textarea class="input" name="${f.key}" rows="4" ${dis}>${esc(v)}</textarea>`;
      else if (f.type === 'article') input = `<select class="input" name="${f.key}" ${dis}><option value="">— None —</option>${articles.map((a) => `<option value="${a.id}" ${a.id === v ? 'selected' : ''}>${esc(a.title)}</option>`).join('')}</select>`;
      else input = `<input class="input ${f.mono ? 'mono' : ''}" name="${f.key}" value="${esc(v)}" ${f.type === 'date' ? 'type="date"' : f.type === 'email' ? 'type="email"' : ''} ${f.options ? `list="dl-${f.key}"` : ''} ${f.required ? 'required' : ''} ${dis}>${f.options ? `<datalist id="dl-${f.key}">${[...new Set([...f.options, ...rows.map((r) => r[f.key]).filter(Boolean)])].map((o) => `<option value="${esc(o)}">`).join('')}</datalist>` : ''}`;
      const wide = f.type === 'textarea' || f.type === 'article';
      return `<label class="f" style="${wide ? 'grid-column:1/-1' : ''}">${f.label}${input}</label>`;
    };
    const linked = row.article_id ? articles.find((a) => a.id === row.article_id) : null;
    await modal({
      title: isNew ? `Add ${def.singular}` : esc(row[def.fields[0].key]), wide: def.fields.length > 9,
      body: `<form id="row-form" class="form-row" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr));margin:0">${def.fields.map(fieldHtml).join('')}</form>
        ${linked ? `<p style="margin:14px 0 0"><a href="#/article/${linked.id}">${icon('file', 14)} Open documentation: ${esc(linked.title)}</a></p>` : ''}`,
      foot: editable ? `${isNew ? '' : `<button class="btn danger left" data-del>${icon('trash', 15)} Delete</button>`}<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>${icon('check', 15)} Save</button>` : '<button class="btn" data-close>Close</button>',
      onMount: (bg, close) => {
        bg.querySelector('a[href^="#/article"]')?.addEventListener('click', () => close(null));
        bg.querySelector('[data-save]')?.addEventListener('click', async () => {
          const f = bg.querySelector('#row-form');
          if (!f.reportValidity()) return;
          const body = Object.fromEntries(new FormData(f));
          try {
            if (isNew) await api('POST', `/api/r/${name}`, body); else await api('PUT', `/api/r/${name}/${row.id}`, body);
            toast('Saved.'); close(true); reload();
          } catch (e) { fail(e); }
        });
        bg.querySelector('[data-del]')?.addEventListener('click', async () => {
          close(null);
          if (!(await confirmDialog(`Delete <b>${esc(row[def.fields[0].key])}</b>?`))) return;
          try { await api('DELETE', `/api/r/${name}/${row.id}`); toast('Deleted.'); reload(); } catch (e) { fail(e); }
        });
      },
    });
  }

  $('#flt', main).addEventListener('input', debounce((e) => { filter = e.target.value; draw(); }, 120));
  $$('th', main).forEach((th) => th.addEventListener('click', () => { if (sortKey === th.dataset.k) sortDir *= -1; else { sortKey = th.dataset.k; sortDir = 1; } draw(); }));
  $('#add-row', main)?.addEventListener('click', () => openRow(null));
  $('#csv-in', main)?.addEventListener('change', async (e) => {
    const file = e.target.files[0]; if (!file) return;
    e.target.value = '';
    const data = parseCsv(await file.text());
    if (data.length < 2) return toast('The CSV file needs a header row and at least one data row.', true);
    const norm = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\w]/g, '');
    const map = data[0].map((h) => def.fields.find((f) => norm(f.label) === norm(h) || norm(f.key) === norm(h))?.key || null);
    const recognized = map.filter(Boolean);
    if (!recognized.length) return toast(`No recognized column. Expected headers such as: ${def.fields.map((f) => f.label).join(', ')}`, true);
    const out = data.slice(1).map((r) => Object.fromEntries(map.map((k, i) => [k, r[i] ?? '']).filter(([k]) => k && k !== 'article_id')));
    if (!(await confirmDialog(`Import <b>${out.length}</b> row(s) into ${def.title}?<br><span class="muted">Recognized columns: ${recognized.map((k) => def.fields.find((f) => f.key === k).label).join(', ')}</span>`, 'Import', false))) return;
    try { const r = await api('POST', `/api/r/${name}/bulk`, { rows: out }); toast(`${r.imported} row(s) imported.`); reload(); } catch (err) { fail(err); }
  });
  drawChips(); draw();
  const open = Number(query.get('open'));
  if (open) { const r = rows.find((x) => x.id === open); if (r) openRow(r); }
}

// ================= media =================
function uploadFiles(files, fields = {}, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => fd.append(k, v));
    files.forEach((f) => fd.append('files', f));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/media');
    xhr.setRequestHeader('X-Requested-With', 'encyclopedia');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let d = {}; try { d = JSON.parse(xhr.responseText); } catch {}
      xhr.status < 300 ? resolve(d) : reject(new Error(d.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Network error during upload.'));
    xhr.send(fd);
  });
}

function mediaKind(m) {
  if (/^video\//.test(m.mime)) return 'video';
  if (/^image\//.test(m.mime)) return 'image';
  return 'document';
}

function mediaCard(m) {
  const k = mediaKind(m);
  const thumb = k === 'image' ? `<img src="/api/media/${m.id}/file" loading="lazy" alt="">`
    : k === 'video' ? `<video src="/api/media/${m.id}/file#t=1" preload="metadata" muted></video><div class="play">${icon('play', 38)}</div>`
    : `${icon('file', 40)}`;
  return `<div class="card mcard" data-id="${m.id}"><div class="mthumb">${thumb}</div><div class="mbody"><b title="${esc(m.title)}">${esc(m.title)}</b><span>${k[0].toUpperCase() + k.slice(1)} · ${fmtBytes(m.size)}${m.article_title ? ` · ${esc(m.article_title)}` : ''}</span></div></div>`;
}

async function viewMedia(main) {
  let list = await api('GET', '/api/media');
  const articles = await api('GET', '/api/articles');
  let type = '', q = '';
  const maxMb = S.boot.max_upload_mb;
  main.innerHTML = `<div class="page">
    <div class="crumbs"><a href="#/">Home</a>${icon('chevron', 12)}<span>Registers</span></div>
    <div class="page-head"><div class="ph-icon">${icon('film', 22)}</div><div class="grow"><h1>Media Library</h1><p>Videos, screenshots, diagrams and documents. Stored in ${S.boot.storage.driver === 's3' ? 'MinIO' : 'the local volume'}${S.boot.storage.ok ? '' : ' — <b style="color:var(--danger)">storage unreachable</b>'}.</p></div></div>
    ${can('editor') ? `<div class="dropzone" id="dz">${icon('upload', 28)}<p style="margin:8px 0 4px"><b>Drop videos or files here</b> or <label style="color:var(--accent);cursor:pointer;font-weight:600">browse<input type="file" multiple hidden id="dz-in"></label></p><span style="font-size:12.5px">Up to ${maxMb >= 1024 ? `${(maxMb / 1024).toFixed(0)} GB` : `${maxMb} MB`} per file · MP4 (H.264) plays in every browser</span></div><div class="uploads" id="ups"></div>` : ''}
    <div class="table-tools"><input class="input" id="mq" placeholder="Filter media…"><div class="chips">${[['', 'All'], ['video', 'Videos'], ['image', 'Images'], ['document', 'Documents']].map(([k, l]) => `<button class="chip ${k === type ? 'on' : ''}" data-t="${k}">${l}</button>`).join('')}</div><span class="muted" id="mcnt" style="margin-left:auto;font-size:13px"></span></div>
    <div class="media-grid" id="mg"></div></div>`;

  const draw = () => {
    const items = list.filter((m) => (!type || mediaKind(m) === type) && (!q || `${m.title} ${m.original_name} ${m.description}`.toLowerCase().includes(q)));
    $('#mg', main).innerHTML = items.length ? items.map(mediaCard).join('') : `<div class="card empty" style="grid-column:1/-1">${icon('film', 32)}<p>No media${list.length ? ' matching this filter' : ' yet'}.</p></div>`;
    $('#mcnt', main).textContent = `${items.length} of ${list.length}`;
    $$('.mcard', main).forEach((c) => c.addEventListener('click', () => openMedia(list.find((m) => m.id === Number(c.dataset.id)))));
  };
  const reload = async () => { list = await api('GET', '/api/media'); await refreshNav(); draw(); };

  async function openMedia(m) {
    const k = mediaKind(m);
    const url = `/api/media/${m.id}/file`;
    const viewer = k === 'video' ? `<video controls preload="metadata" src="${url}" style="width:100%;max-height:60vh;background:#000;border-radius:8px"></video>`
      : k === 'image' ? `<img src="${url}" style="max-width:100%;max-height:60vh;display:block;margin:auto;border-radius:8px">`
      : m.mime === 'application/pdf' ? `<iframe src="${url}" style="width:100%;height:60vh;border:1px solid var(--line);border-radius:8px"></iframe>`
      : `<div class="empty">${icon('file', 40)}<p>${esc(m.original_name)}</p></div>`;
    const ed = can('editor');
    await modal({
      title: esc(m.title), wide: true,
      body: `${viewer}
        <form id="mf" class="form-row" style="margin:16px 0 0;grid-template-columns:1fr 1fr">
          <label class="f">Title<input class="input" name="title" value="${esc(m.title)}" ${ed ? '' : 'disabled'}></label>
          <label class="f">Related article<select class="input" name="article_id" ${ed ? '' : 'disabled'}><option value="">— None —</option>${articles.map((a) => `<option value="${a.id}" ${a.id === m.article_id ? 'selected' : ''}>${esc(a.title)}</option>`).join('')}</select></label>
          <label class="f" style="grid-column:1/-1">Description<textarea class="input" name="description" rows="2" ${ed ? '' : 'disabled'}>${esc(m.description)}</textarea></label>
        </form>
        <p class="muted" style="font-size:12.5px;margin:10px 0 0">${esc(m.original_name)} · ${fmtBytes(m.size)} · uploaded ${esc(fmtDate(m.uploaded_at, true))}${m.uploaded_by ? ` by ${esc(m.uploaded_by)}` : ''}
          ${ed ? `<br>Embed in an article: <code class="mono" style="background:#f1f3f6;padding:1px 6px;border-radius:4px">![${esc(m.title)}](media:${m.id})</code> <button type="button" class="btn sm ghost" data-copy>Copy</button>` : ''}</p>`,
      foot: `${ed ? `<button class="btn danger left" data-del>${icon('trash', 15)} Delete</button>` : ''}<a class="btn" href="${url}?download=1">${icon('download', 15)} Download</a>${ed ? `<button class="btn primary" data-save>${icon('check', 15)} Save</button>` : '<button class="btn" data-close>Close</button>'}`,
      onMount: (bg, close) => {
        bg.querySelector('[data-copy]')?.addEventListener('click', () => navigator.clipboard?.writeText(`![${m.title}](media:${m.id})`).then(() => toast('Copied.')));
        bg.querySelector('[data-save]')?.addEventListener('click', async () => {
          const body = Object.fromEntries(new FormData(bg.querySelector('#mf')));
          try { await api('PUT', `/api/media/${m.id}`, body); toast('Saved.'); close(true); reload(); } catch (e) { fail(e); }
        });
        bg.querySelector('[data-del]')?.addEventListener('click', async () => {
          close(null);
          if (!(await confirmDialog(`Delete <b>${esc(m.title)}</b>? Articles embedding it will show “missing media”.`))) return;
          try { await api('DELETE', `/api/media/${m.id}`); toast('Deleted.'); reload(); } catch (e) { fail(e); }
        });
      },
    });
  }

  const handleFiles = async (files) => {
    for (const f of files) {
      const row = document.createElement('div');
      row.className = 'card upl';
      row.innerHTML = `${icon(/^video/.test(f.type) ? 'film' : 'file', 16)}<span style="width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.name)}</span><div class="bar"><i style="width:0"></i></div><span class="pct muted" style="width:120px;text-align:right">${fmtBytes(f.size)}</span>`;
      $('#ups', main).prepend(row);
      try {
        await uploadFiles([f], {}, (p) => { row.querySelector('i').style.width = `${p}%`; row.querySelector('.pct').textContent = p < 100 ? `${p}%` : 'Storing…'; });
        row.classList.add('done'); row.querySelector('.pct').textContent = 'Done';
        setTimeout(() => row.remove(), 4000);
      } catch (e) { row.classList.add('err'); row.querySelector('.pct').textContent = 'Failed'; fail(e); }
    }
    reload();
  };
  const dz = $('#dz', main);
  if (dz) {
    ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); }));
    dz.addEventListener('drop', (e) => handleFiles([...e.dataTransfer.files]));
    $('#dz-in', main).addEventListener('change', (e) => { handleFiles([...e.target.files]); e.target.value = ''; });
  }
  $('#mq', main).addEventListener('input', debounce((e) => { q = e.target.value.toLowerCase(); draw(); }, 120));
  $$('.chip', main).forEach((b) => b.addEventListener('click', () => { type = b.dataset.t; $$('.chip', main).forEach((x) => x.classList.toggle('on', x === b)); draw(); }));
  draw();
}

// ================= checklist =================
async function viewChecklist(main) {
  let items = await api('GET', '/api/checklist');
  const secs = S.boot.sections;
  const draw = () => {
    const n = items.length || 1;
    const cnt = (s) => items.filter((i) => i.status === s).length;
    const groups = [...secs.map((s) => ({ id: s.id, title: s.title, icon: s.icon })), { id: null, title: 'General', icon: 'checklist' }]
      .map((g) => ({ ...g, items: items.filter((i) => (i.section_id ?? null) === g.id || (g.id === null && i.section_id && !secs.some((s) => s.id === i.section_id))) }))
      .filter((g) => g.items.length);
    main.innerHTML = `<div class="page narrow">
      <div class="crumbs"><a href="#/">Home</a>${icon('chevron', 12)}<span>Registers</span></div>
      <div class="page-head"><div class="ph-icon">${icon('checklist', 22)}</div><div class="grow"><h1>Handover Checklist</h1><p>Every item handed over to ${esc(S.boot.settings.client_name)}. Mark items as <b>Acknowledged</b> once received and understood.</p></div>
        ${can('editor') ? `<div class="actions"><button class="btn primary" id="add-ck">${icon('plus', 15)} Add item</button></div>` : ''}</div>
      <div class="card card-pad" style="margin-bottom:18px">
        <div style="display:flex;justify-content:space-between;margin-bottom:8px"><b>${cnt('acknowledged')} of ${items.length} acknowledged</b><span class="muted">${items.length ? Math.round((cnt('acknowledged') / n) * 100) : 0}%</span></div>
        <div class="progress">${['acknowledged', 'delivered'].map((s) => `<i style="width:${(cnt(s) / n) * 100}%;background:${CHECK_STATUS[s].color}"></i>`).join('')}</div>
        <div class="legend">${Object.entries(CHECK_STATUS).map(([k, v]) => `<span style="--k:${v.color}">${v.label}: ${cnt(k)}</span>`).join('')}</div>
      </div>
      ${groups.length ? groups.map((g) => `<h2 class="h" style="display:flex;gap:8px;align-items:center;margin-top:22px">${icon(g.icon, 17)} ${esc(g.title)}</h2><div class="card">
        ${g.items.map((i) => `<div class="check-row" data-id="${i.id}">
          <div class="lbl"><b>${esc(i.label)}</b>${i.owner || i.notes ? `<span>${i.owner ? `${icon('user', 12)} ${esc(i.owner)}` : ''}${i.owner && i.notes ? ' · ' : ''}${esc(i.notes || '')}</span>` : ''}<span class="faint">Updated ${esc(fmtDate(i.updated_at))}</span></div>
          <div class="seg">${Object.entries(CHECK_STATUS).map(([k, v]) => `<button style="--k:${v.color}" class="${i.status === k ? 'on' : ''}" data-st="${k}">${v.label}</button>`).join('')}</div>
          ${can('editor') ? `<button class="btn ghost sm" data-edit>${icon('edit', 15)}</button>` : ''}
        </div>`).join('')}</div>`).join('') : `<div class="card empty">${icon('checklist', 32)}<p>No checklist item yet.</p>${can('editor') ? '<p class="faint" style="font-size:13px">Example: “Firewall configuration backup handed over”, “Training video on the backup console”…</p>' : ''}</div>`}
    </div>`;
    $$('[data-st]', main).forEach((b) => b.addEventListener('click', async () => {
      const id = Number(b.closest('[data-id]').dataset.id);
      try { await api('PATCH', `/api/checklist/${id}/status`, { status: b.dataset.st }); items = await api('GET', '/api/checklist'); draw(); refreshNav(); } catch (e) { fail(e); }
    }));
    $$('[data-edit]', main).forEach((b) => b.addEventListener('click', () => editItem(items.find((i) => i.id === Number(b.closest('[data-id]').dataset.id)))));
    $('#add-ck', main)?.addEventListener('click', () => editItem(null));
  };
  async function editItem(it) {
    const isNew = !it; it = it || { status: 'pending' };
    await modal({
      title: isNew ? 'Add checklist item' : 'Edit checklist item',
      body: `<form id="ck" class="form-row" style="grid-template-columns:1fr 1fr;margin:0">
        <label class="f" style="grid-column:1/-1">Item<input class="input" name="label" required value="${esc(it.label)}" placeholder="e.g. Firewall configuration explained and backup handed over"></label>
        <label class="f">Section<select class="input" name="section_id"><option value="">General</option>${secs.map((s) => `<option value="${s.id}" ${s.id === it.section_id ? 'selected' : ''}>${esc(s.title)}</option>`).join('')}</select></label>
        <label class="f">Owner on client side<input class="input" name="owner" value="${esc(it.owner)}"></label>
        <label class="f" style="grid-column:1/-1">Notes<textarea class="input" name="notes" rows="3">${esc(it.notes)}</textarea></label></form>`,
      foot: `${isNew ? '' : `<button class="btn danger left" data-del>${icon('trash', 15)} Delete</button>`}<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>`,
      onMount: (bg, close) => {
        bg.querySelector('[data-save]').addEventListener('click', async () => {
          const f = bg.querySelector('#ck'); if (!f.reportValidity()) return;
          const body = Object.fromEntries(new FormData(f));
          try { if (isNew) await api('POST', '/api/checklist', body); else await api('PUT', `/api/checklist/${it.id}`, body); close(true); items = await api('GET', '/api/checklist'); draw(); refreshNav(); } catch (e) { fail(e); }
        });
        bg.querySelector('[data-del]')?.addEventListener('click', async () => {
          close(null);
          if (!(await confirmDialog(`Delete “${esc(it.label)}”?`))) return;
          try { await api('DELETE', `/api/checklist/${it.id}`); items = await api('GET', '/api/checklist'); draw(); refreshNav(); } catch (e) { fail(e); }
        });
      },
    });
  }
  draw();
}

// ================= search =================
async function viewSearch(main, q) {
  $('#side-search input').value = q;
  const r = await api('GET', `/api/search?q=${encodeURIComponent(q)}`);
  const hl = (s) => { let out = esc(s); q.split(/\s+/).filter((t) => t.length > 1).forEach((t) => { out = out.replace(new RegExp(`(${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'), '<mark>$1</mark>'); }); return out; };
  const snip = (s) => esc(s).replace(/\[\[/g, '<mark>').replace(/\]\]/g, '</mark>');
  const total = Object.values(r).reduce((a, b) => a + b.length, 0);
  const grp = (title, arr, fn) => arr.length ? `<div class="res-group"><h3>${title} (${arr.length})</h3><div class="card">${arr.map(fn).join('')}</div></div>` : '';
  main.innerHTML = `<div class="page narrow">
    <form id="sf" style="display:flex;gap:8px;margin-bottom:22px"><input class="input" name="q" value="${esc(q)}" style="font-size:16px;padding:11px 14px" placeholder="Search an IP, a server, a keyword…"><button class="btn primary">${icon('search', 16)} Search</button></form>
    <p class="muted">${total} result${total === 1 ? '' : 's'} for “${esc(q)}”</p>
    ${grp('Articles', r.articles, (a) => `<a class="res" href="#/article/${a.id}"><b>${esc(a.title)}</b> <span class="pill" style="--k:${(KINDS[a.kind] || KINDS.note).color}">${(KINDS[a.kind] || KINDS.note).label}</span><p>${esc(a.section_title || '')}${a.snippet ? ' — ' + snip(a.snippet) : ''}</p></a>`)}
    ${grp('Inventory', r.assets, (x) => `<a class="res" href="#/register/assets?open=${x.id}"><b>${hl(x.name)}</b><p>${hl([x.category, x.role, x.ip, x.location, x.model].filter(Boolean).join(' · '))}</p></a>`)}
    ${grp('IP plan', r.networks, (x) => `<a class="res" href="#/register/networks?open=${x.id}"><b>${hl(x.name)}</b><p class="mono">${hl([x.vlan && `VLAN ${x.vlan}`, x.cidr, x.gateway && `gw ${x.gateway}`].filter(Boolean).join(' · '))}</p></a>`)}
    ${grp('Contacts & contracts', r.contacts, (x) => `<a class="res" href="#/register/contacts?open=${x.id}"><b>${hl(x.company)}</b><p>${hl([x.scope, x.name, x.phone, x.email].filter(Boolean).join(' · '))}</p></a>`)}
    ${grp('Media', r.media, (x) => `<a class="res" href="/api/media/${x.id}/file" target="_blank"><b>${hl(x.title)}</b><p>${hl(x.original_name)} · ${fmtBytes(x.size)}</p></a>`)}
    ${total ? '' : `<div class="card empty">${icon('search', 32)}<p>No result. Try another word, part of an IP address, or a hostname.</p></div>`}
  </div>`;
  $('#sf', main).addEventListener('submit', (e) => { e.preventDefault(); const v = e.target.q.value.trim(); if (v) go(`#/search?q=${encodeURIComponent(v)}`); });
}

// ================= booklet =================
async function viewBooklet(main) {
  const data = await api('GET', '/api/booklet');
  const html = buildBooklet(data, {
    render: renderMd,
    logoUrl: (w) => ((w === 'provider' ? data.settings.provider_logo_media_id : data.settings.client_logo_media_id) ? `/api/branding/logo/${w}` : ''),
    articleHref: (id) => `#art-${id}`,
    mediaHref: (m) => `/api/media/${m.id}/file`,
  });
  main.innerHTML = `<div class="booklet-wrap">
    <div class="booklet-bar"><a class="btn ghost" href="#/">${icon('home', 15)} Back</a>
      <div class="grow">${icon('info', 14)} In the print dialog, choose <b>Save as PDF</b> and enable <b>Background graphics</b> for the best result.</div>
      <button class="btn primary" onclick="window.print()">${icon('printer', 15)} Print / Save as PDF</button></div>
    <main class="booklet">${html}</main></div>`;
  $$('.booklet a[href^="#art-"], .booklet a[href^="#sec-"], .booklet a[href^="#annex-"]', main).forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault(); document.getElementById(a.getAttribute('href').slice(1))?.scrollIntoView({ behavior: 'smooth' });
  }));
}

// ================= admin =================
async function editSection(sec) {
  const isNew = !sec; sec = sec || { title: '', icon: 'book', description: '' };
  return modal({
    title: isNew ? 'New section' : 'Edit section',
    body: `<form id="sf" style="display:flex;flex-direction:column;gap:14px">
      <label class="f">Title<input class="input" name="title" required value="${esc(sec.title)}"></label>
      <label class="f">Description<textarea class="input" name="description" rows="2">${esc(sec.description)}</textarea></label>
      <div class="f" style="font-size:12.5px;font-weight:600;color:#3d4756">Icon<div class="icon-pick">${ICON_NAMES.map((n) => `<label title="${n}"><input type="radio" name="icon" value="${n}" ${sec.icon === n ? 'checked' : ''}>${icon(n, 18)}</label>`).join('')}</div></div></form>`,
    foot: `${!isNew ? `<button class="btn danger left" data-del>${icon('trash', 15)} Delete</button>` : ''}<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>`,
    onMount: (bg, close) => {
      bg.querySelector('[data-save]').addEventListener('click', async () => {
        const f = bg.querySelector('#sf'); if (!f.reportValidity()) return;
        const body = Object.fromEntries(new FormData(f));
        try { if (isNew) await api('POST', '/api/sections', body); else await api('PUT', `/api/sections/${sec.id}`, body); toast('Section saved.'); close(true); } catch (e) { fail(e); }
      });
      bg.querySelector('[data-del]')?.addEventListener('click', async () => {
        if (sec.article_count > 0) { toast(`This section still contains ${sec.article_count} article(s): move them first (button “Move articles” on the section page).`, true); return; }
        if (!(await confirmDialog(`Delete the section <b>${esc(sec.title)}</b>?`))) return;
        try { await api('DELETE', `/api/sections/${sec.id}`); toast('Section deleted.'); close(true); go('#/admin/sections'); } catch (e) { fail(e); }
      });
    },
  });
}

async function viewAdmin(main, tab) {
  const tabs = [['general', 'General'], ['sections', 'Sections'], ['users', 'Users'], ['import', 'Import content'], ['backup', 'Backup & export'], ['activity', 'Activity log']];
  main.innerHTML = `<div class="page narrow">
    <div class="page-head"><div class="ph-icon">${icon('settings', 22)}</div><div class="grow"><h1>Settings</h1><p>Branding, structure, accounts and backups.</p></div></div>
    <div class="tabs">${tabs.map(([k, l]) => `<a href="#/admin/${k}" class="${k === tab ? 'on' : ''}">${l}</a>`).join('')}</div>
    <div id="tab"></div></div>`;
  const el = $('#tab', main);
  const s = S.boot.settings;

  if (tab === 'general') {
    const logoBox = (which, id) => `<div class="logo-pick"><div class="prev" id="prev-${which}">${id ? `<img src="/api/branding/logo/${which}?v=${id}">` : 'No logo'}</div>
      <label class="btn sm">${icon('upload', 14)} Upload<input type="file" accept="image/*" hidden data-logo="${which}"></label>${id ? `<button type="button" class="btn sm ghost" data-rmlogo="${which}">Remove</button>` : ''}</div>`;
    el.innerHTML = `<form id="gf" class="card card-pad">
      <div class="form-row"><label class="f">Client name<input class="input" name="client_name" value="${esc(s.client_name)}" required></label><label class="f">Prepared by (provider)<input class="input" name="provider_name" value="${esc(s.provider_name)}"></label></div>
      <div class="form-row"><label class="f" style="grid-column:span 2">Document title<input class="input" name="document_title" value="${esc(s.document_title)}"></label><label class="f">Handover date<input class="input" type="date" name="handover_date" value="${esc(s.handover_date)}"></label></div>
      <label class="f" style="margin-bottom:14px">Introduction <small>Shown on the home page and in the booklet</small><textarea class="input" name="intro" rows="4">${esc(s.intro)}</textarea></label>
      <div class="form-row"><label class="f">Confidentiality notice<input class="input" name="confidentiality" value="${esc(s.confidentiality)}"></label><label class="f">Accent color<input class="input" type="color" name="accent_color" value="${esc(s.accent_color)}" style="height:40px;padding:4px"></label></div>
      <div class="form-row"><div class="f">Client logo${logoBox('client', s.client_logo_media_id)}</div><div class="f">Provider logo${logoBox('provider', s.provider_logo_media_id)}</div></div>
      <div class="actions" style="justify-content:flex-end"><button class="btn primary">${icon('check', 15)} Save settings</button></div></form>`;
    $('#gf').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api('PUT', '/api/settings', Object.fromEntries(new FormData(e.target))); toast('Settings saved.'); await loadBoot(); renderShell(); route(); } catch (err) { fail(err); }
    });
    $$('[data-logo]', el).forEach((inp) => inp.addEventListener('change', async () => {
      const f = inp.files[0]; if (!f) return;
      try {
        const r = await uploadFiles([f], { title: `${inp.dataset.logo === 'client' ? 'Client' : 'Provider'} logo` });
        await api('PUT', '/api/settings', { [`${inp.dataset.logo}_logo_media_id`]: r.created[0].id });
        toast('Logo updated.'); await loadBoot(); renderShell(); route();
      } catch (err) { fail(err); }
    }));
    $$('[data-rmlogo]', el).forEach((b) => b.addEventListener('click', async () => {
      await api('PUT', '/api/settings', { [`${b.dataset.rmlogo}_logo_media_id`]: '' }); await loadBoot(); renderShell(); route();
    }));
  }

  if (tab === 'sections') {
    const secs = S.boot.sections;
    el.innerHTML = `<div class="actions" style="justify-content:flex-end;margin-bottom:12px"><button class="btn primary" id="new-sec">${icon('plus', 15)} New section</button></div>
      <div class="card">${secs.map((x, i) => `<div class="sec-admin" data-id="${x.id}">${icon(x.icon, 18, 'muted')}<div class="t"><b>${esc(x.title)}</b><div class="muted" style="font-size:12.5px">${x.article_count} article(s)</div></div>
        <button class="btn ghost sm" data-mv="-1" ${i === 0 ? 'disabled' : ''}>${icon('arrowup', 15)}</button><button class="btn ghost sm" data-mv="1" ${i === secs.length - 1 ? 'disabled' : ''}>${icon('arrowdown', 15)}</button>
        <button class="btn sm" data-ed>${icon('edit', 14)} Edit</button></div>`).join('')}</div>`;
    const refresh = async () => { await refreshNav(); viewAdmin(main, 'sections'); };
    $('#new-sec').addEventListener('click', () => editSection(null).then((ok) => ok && refresh()));
    $$('[data-ed]', el).forEach((b) => b.addEventListener('click', () => editSection(secs.find((x) => x.id === Number(b.closest('[data-id]').dataset.id))).then((ok) => ok && refresh())));
    $$('[data-mv]', el).forEach((b) => b.addEventListener('click', async () => {
      const ids = secs.map((x) => x.id);
      const i = ids.indexOf(Number(b.closest('[data-id]').dataset.id)), j = i + Number(b.dataset.mv);
      [ids[i], ids[j]] = [ids[j], ids[i]];
      await api('POST', '/api/sections/reorder', { ids }); refresh();
    }));
  }

  if (tab === 'users') {
    const users = await api('GET', '/api/users');
    el.innerHTML = `<div class="card card-pad" style="margin-bottom:14px;font-size:13px" ><b>Roles</b> — <b>Reader</b>: consults everything and acknowledges checklist items · <b>Editor</b>: writes articles, registers and media · <b>Administrator</b>: also manages settings, users and exports.</div>
      <div class="actions" style="justify-content:flex-end;margin-bottom:12px"><button class="btn primary" id="new-user">${icon('plus', 15)} New user</button></div>
      <div class="card tbl-wrap"><table class="tbl"><thead><tr><th>Username</th><th>Name</th><th>Role</th><th>Last sign-in</th></tr></thead><tbody>
      ${users.map((u) => `<tr data-id="${u.id}"><td><b>${esc(u.username)}</b></td><td>${esc(u.name)}</td><td style="text-transform:capitalize">${esc(u.role)}</td><td>${esc(fmtDate(u.last_login, true) || 'Never')}</td></tr>`).join('')}</tbody></table></div>`;
    const editUser = (u) => {
      const isNew = !u; u = u || { role: 'reader' };
      modal({
        title: isNew ? 'New user' : `Edit ${esc(u.username)}`,
        body: `<form id="uf" class="form-row" style="grid-template-columns:1fr 1fr;margin:0">
          <label class="f">Username<input class="input" name="username" value="${esc(u.username)}" ${isNew ? 'required' : 'disabled'}></label>
          <label class="f">Full name<input class="input" name="name" value="${esc(u.name)}"></label>
          <label class="f">Role<select class="input" name="role">${['reader', 'editor', 'admin'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${{ reader: 'Reader', editor: 'Editor', admin: 'Administrator' }[r]}</option>`).join('')}</select></label>
          <label class="f">${isNew ? 'Password' : 'New password'} <small>${isNew ? 'At least 10 characters' : 'Leave empty to keep'}</small><input class="input" name="password" type="password" autocomplete="new-password" ${isNew ? 'required minlength="10"' : ''}></label></form>`,
        foot: `${isNew ? '' : `<button class="btn danger left" data-del>${icon('trash', 15)} Delete</button>`}<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>`,
        onMount: (bg, close) => {
          bg.querySelector('[data-save]').addEventListener('click', async () => {
            const f = bg.querySelector('#uf'); if (!f.reportValidity()) return;
            const body = Object.fromEntries(new FormData(f));
            try { if (isNew) await api('POST', '/api/users', body); else await api('PUT', `/api/users/${u.id}`, body); toast('User saved.'); close(true); viewAdmin(main, 'users'); } catch (e) { fail(e); }
          });
          bg.querySelector('[data-del]')?.addEventListener('click', async () => {
            close(null);
            if (!(await confirmDialog(`Delete the user <b>${esc(u.username)}</b>?`))) return;
            try { await api('DELETE', `/api/users/${u.id}`); toast('User deleted.'); viewAdmin(main, 'users'); } catch (e) { fail(e); }
          });
        },
      });
    };
    $('#new-user').addEventListener('click', () => editUser(null));
    $$('tr[data-id]', el).forEach((tr) => tr.addEventListener('click', () => editUser(users.find((u) => u.id === Number(tr.dataset.id)))));
  }

  if (tab === 'backup') {
    const st = S.boot.storage;
    el.innerHTML = `
      <div class="card card-pad" style="margin-bottom:14px"><h3>${icon('database', 16)} Media storage</h3>
        <p style="margin:0" class="${st.ok ? 'status-ok' : 'status-bad'}">${icon(st.ok ? 'check' : 'info', 15)} ${esc(st.message)}</p></div>
      <div class="card card-pad" style="margin-bottom:14px"><h3>${icon('archive', 16)} Full export</h3>
        <p class="muted" style="margin-top:0">A ZIP archive containing an offline, read-only copy of the whole encyclopedia (opens in any browser, no server needed), all data in JSON, a copy of the database and — optionally — every media file.</p>
        <div class="actions"><a class="btn primary" href="/api/export?media=1">${icon('download', 15)} Export with media</a><a class="btn" href="/api/export?media=0">${icon('download', 15)} Export without media (light)</a></div></div>
      <div class="card card-pad"><h3>${icon('shield', 16)} Recommended backup on the Synology</h3>
        <ul class="muted" style="margin:0;padding-left:18px;font-size:13.5px">
          <li>Include the application data folder (database) in a <b>Hyper Backup</b> task.</li>
          <li>Include the MinIO data folder (or the MinIO bucket) in the same backup.</li>
          <li>Download a full export after each major update and store it off-site.</li></ul></div>`;
  }

  if (tab === 'import') {
    el.innerHTML = `<div class="card card-pad" style="margin-bottom:14px"><h3>${icon('upload', 16)} Import a content bundle</h3>
        <p class="muted" style="margin-top:0">A bundle is a <code>.json</code> file containing ready-made articles, inventory items, networks, contacts and checklist items
        (for example the server sheets generated from a Hyper-V inventory). Existing items with the same title or name are <b>updated</b> (the previous version of an article stays in its history); new ones are created.</p>
        <label class="btn primary">${icon('file', 15)} Choose a bundle file…<input type="file" accept=".json,application/json" hidden id="bundle-in"></label></div>
      <div id="bundle-preview"></div>`;
    const kinds = [['sections', 'Sections'], ['articles', 'Articles'], ['assets', 'Inventory'], ['networks', 'IP plan'], ['contacts', 'Contacts'], ['checklist', 'Checklist']];
    const showReport = (rep, bundle, fileName) => {
      const rows = kinds.flatMap(([k, l]) => rep[k].map((x) => `<tr style="cursor:default"><td>${l}</td><td><span class="pill" style="--k:${x.action === 'create' ? 'var(--ok)' : 'var(--warn)'}">${x.action === 'create' ? 'New' : 'Update'}</span></td><td>${esc(x.title)}${x.section ? ` <span class="faint">· ${esc(x.section)}</span>` : ''}</td></tr>`)).join('');
      const total = kinds.reduce((n, [k]) => n + rep[k].length, 0);
      $('#bundle-preview').innerHTML = `<div class="card card-pad" style="margin-bottom:14px">
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><div style="flex:1"><b>${rep.dryRun ? 'Preview' : 'Imported'}: ${esc(fileName)}</b><div class="muted" style="font-size:13px">${kinds.map(([k, l]) => rep[k].length ? `${rep[k].length} ${l.toLowerCase()}` : '').filter(Boolean).join(' · ') || 'Nothing to import'}</div></div>
          ${rep.dryRun && total ? `<button class="btn primary" id="bundle-go">${icon('check', 15)} Import now</button>` : ''}</div>
          ${rep.warnings.length ? `<div class="callout callout-warning" style="border-left:4px solid;padding:8px 14px;margin-top:12px;border-radius:0 6px 6px 0">${rep.warnings.map(esc).join('<br>')}</div>` : ''}</div>
        ${total ? `<div class="card tbl-wrap"><table class="tbl"><thead><tr><th>Type</th><th>Action</th><th>Item</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}`;
      $('#bundle-go')?.addEventListener('click', async () => {
        try { const r = await api('POST', '/api/import', { bundle }); toast('Import complete.'); await refreshNav(); showReport(r, bundle, fileName); } catch (e) { fail(e); }
      });
    };
    $('#bundle-in').addEventListener('change', async (e) => {
      const f = e.target.files[0]; if (!f) return;
      e.target.value = '';
      let bundle;
      try { bundle = JSON.parse(await f.text()); } catch { return toast('This file is not valid JSON.', true); }
      try { showReport(await api('POST', '/api/import?dry=1', { bundle }), bundle, f.name); } catch (err) { fail(err); }
    });
  }

  if (tab === 'activity') {
    const log = await api('GET', '/api/activity');
    el.innerHTML = `<div class="card tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>Who</th><th>Action</th></tr></thead><tbody>
      ${log.map((l) => `<tr style="cursor:default"><td style="white-space:nowrap">${esc(fmtDate(l.at, true))}</td><td>${esc(l.username)}</td><td>${esc(l.action)} ${l.target ? `<b>${esc(l.target)}</b>` : ''}</td></tr>`).join('') || '<tr><td colspan="3"><div class="empty">No activity yet.</div></td></tr>'}</tbody></table></div>`;
  }
}

// ================= start =================
async function start() {
  try {
    await loadBoot();
  } catch (e) {
    if (!e.network) return renderLogin();
    $('#app').innerHTML = `<div class="page" style="padding-top:18vh"><div class="empty">${icon('info', 32)}<p>${esc(e.message)}</p><button class="btn primary" id="retry-start">Retry</button></div></div>`;
    $('#retry-start').addEventListener('click', () => start());
    return;
  }
  renderShell();
  route();
}

document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && $('#side-search input')) {
    e.preventDefault(); $('#side-search input').focus();
  }
});

start();
