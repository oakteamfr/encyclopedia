import express from 'express';
import compression from 'compression';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR, seed, now, getSettings, setSettings, logActivity, DEFAULT_SETTINGS } from './db.js';
import { hashPassword, verifyPassword, newToken, ROLES, roleAtLeast, passwordProblem } from './auth.js';
import { initStorage, storageStatus, putFile, getObject, removeObject, driver } from './storage.js';
import { REGISTERS, CHECK_STATUS, KINDS } from '../public/js/shared.js';
import { streamExport } from './export.js';
import { runImport } from './import.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8080);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 8192);
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 7);
const SECURE_COOKIE = process.env.COOKIE_SECURE === 'true';
const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

seed();
await initStorage();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === 'true');
// Compress text responses (JSON, HTML, JS, CSS): far fewer packets, much more reliable over the VPN.
// Media and exports are skipped (already compressed, or streamed with HTTP Range).
app.use(compression({ threshold: 1024, filter: (req, res) => !req.path.startsWith('/api/media/') && !req.path.startsWith('/api/export') && compression.filter(req, res) }));
app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// ---------- helpers ----------
const httpError = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max = 100000) => (v === undefined || v === null ? '' : String(v).slice(0, max));
const intOrNull = (v) => (v === '' || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setSessionCookie(res, token, maxAgeSec) {
  res.setHeader('Set-Cookie', `enc_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE_COOKIE ? '; Secure' : ''}`);
}

// ---------- session ----------
app.use((req, res, next) => {
  const token = parseCookies(req.headers.cookie).enc_session;
  if (token) {
    const row = db.prepare(`SELECT u.id, u.username, u.name, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
    if (row && row.expires_at > now()) {
      req.user = { id: row.id, username: row.username, name: row.name, role: row.role };
      req.token = token;
    }
  }
  next();
});

// CSRF protection: state-changing API calls must carry a custom header (cannot be sent cross-site without CORS).
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('X-Requested-With') !== 'encyclopedia') return next(httpError(403, 'Missing request header'));
  next();
});

const need = (minRole) => (req, res, next) => {
  if (!req.user) return next(httpError(401, 'Please sign in.'));
  if (!roleAtLeast(req.user.role, minRole)) return next(httpError(403, 'You do not have permission to do this.'));
  next();
};
const who = (req) => req.user?.name || req.user?.username || 'system';

// ---------- public ----------
app.get('/healthz', (req, res) => res.json({ ok: true, storage: storageStatus.ok }));

app.get('/api/branding', (req, res) => {
  const s = getSettings();
  res.json({
    document_title: s.document_title, client_name: s.client_name, provider_name: s.provider_name, accent_color: s.accent_color,
    client_logo: !!s.client_logo_media_id, provider_logo: !!s.provider_logo_media_id,
  });
});

app.get('/api/branding/logo/:which', wrap(async (req, res) => {
  const s = getSettings();
  const id = req.params.which === 'provider' ? s.provider_logo_media_id : s.client_logo_media_id;
  const m = id && db.prepare('SELECT * FROM media WHERE id = ?').get(Number(id));
  if (!m || !/^image\//.test(m.mime)) throw httpError(404, 'No logo');
  await sendMedia(req, res, m, false);
}));

const loginAttempts = new Map();
app.post('/api/login', (req, res, next) => {
  const ip = req.ip || 'unknown';
  const a = loginAttempts.get(ip) || { n: 0, until: 0 };
  if (a.until > Date.now()) return next(httpError(429, 'Too many failed attempts. Please wait 15 minutes.'));
  const { username, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(str(username, 200));
  if (!u || !verifyPassword(password, u.password_hash)) {
    a.n += 1;
    if (a.n >= 8) { a.until = Date.now() + 15 * 60 * 1000; a.n = 0; }
    loginAttempts.set(ip, a);
    return next(httpError(401, 'Invalid username or password.'));
  }
  loginAttempts.delete(ip);
  const token = newToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
  db.prepare('INSERT INTO sessions(token, user_id, expires_at) VALUES (?, ?, ?)').run(token, u.id, expires);
  db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(now(), u.id);
  setSessionCookie(res, token, SESSION_DAYS * 86400);
  logActivity(u.name || u.username, 'signed in', '');
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  if (req.token) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  setSessionCookie(res, '', 0);
  res.json({ ok: true });
});

// ---------- me ----------
app.get('/api/me', need('reader'), (req, res) => res.json(req.user));

app.post('/api/me/password', need('reader'), (req, res) => {
  const { current, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(current, u.password_hash)) throw httpError(400, 'Current password is incorrect.');
  const p = passwordProblem(password); if (p) throw httpError(400, p);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(u.id, req.token);
  logActivity(who(req), 'changed own password', '');
  res.json({ ok: true });
});

// ---------- bootstrap ----------
function sectionsWithCounts() {
  return db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM articles a WHERE a.section_id = s.id) AS article_count FROM sections s ORDER BY position, id`).all();
}
function mediaIndex() {
  return db.prepare('SELECT id, title, original_name, mime, size, article_id FROM media ORDER BY id').all();
}

app.get('/api/bootstrap', need('reader'), (req, res) => {
  const counts = {
    articles: db.prepare('SELECT COUNT(*) c FROM articles').get().c,
    assets: db.prepare('SELECT COUNT(*) c FROM assets').get().c,
    networks: db.prepare('SELECT COUNT(*) c FROM networks').get().c,
    contacts: db.prepare('SELECT COUNT(*) c FROM contacts').get().c,
    videos: db.prepare("SELECT COUNT(*) c FROM media WHERE mime LIKE 'video/%'").get().c,
    media: db.prepare('SELECT COUNT(*) c FROM media').get().c,
    checklist_total: db.prepare('SELECT COUNT(*) c FROM checklist').get().c,
    checklist_ack: db.prepare("SELECT COUNT(*) c FROM checklist WHERE status = 'acknowledged'").get().c,
  };
  res.json({
    me: req.user, settings: getSettings(), sections: sectionsWithCounts(), media: mediaIndex(), counts,
    storage: storageStatus, max_upload_mb: MAX_UPLOAD_MB,
    recent: db.prepare(`SELECT a.id, a.title, a.kind, a.updated_at, a.updated_by, s.title AS section_title FROM articles a LEFT JOIN sections s ON s.id = a.section_id ORDER BY a.updated_at DESC LIMIT 8`).all(),
  });
});

// ---------- sections ----------
app.post('/api/sections', need('admin'), (req, res) => {
  const b = req.body || {};
  if (!str(b.title).trim()) throw httpError(400, 'Title is required.');
  const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 p FROM sections').get().p;
  const r = db.prepare('INSERT INTO sections(title, icon, description, position) VALUES (?, ?, ?, ?)').run(str(b.title, 200).trim(), str(b.icon, 40) || 'book', str(b.description, 2000), pos);
  logActivity(who(req), 'created section', b.title);
  res.json({ id: Number(r.lastInsertRowid) });
});
app.put('/api/sections/:id', need('admin'), (req, res) => {
  const b = req.body || {};
  const s = db.prepare('SELECT * FROM sections WHERE id = ?').get(Number(req.params.id));
  if (!s) throw httpError(404, 'Section not found.');
  db.prepare('UPDATE sections SET title = ?, icon = ?, description = ?, position = ? WHERE id = ?')
    .run(str(b.title ?? s.title, 200), str(b.icon ?? s.icon, 40), str(b.description ?? s.description, 2000), intOrNull(b.position) ?? s.position, s.id);
  logActivity(who(req), 'updated section', b.title ?? s.title);
  res.json({ ok: true });
});
app.post('/api/sections/reorder', need('admin'), (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const st = db.prepare('UPDATE sections SET position = ? WHERE id = ?');
  ids.forEach((id, i) => st.run(i + 1, Number(id)));
  res.json({ ok: true });
});
app.delete('/api/sections/:id', need('admin'), (req, res) => {
  const s = db.prepare('SELECT * FROM sections WHERE id = ?').get(Number(req.params.id));
  if (!s) throw httpError(404, 'Section not found.');
  const n = db.prepare('SELECT COUNT(*) c FROM articles WHERE section_id = ?').get(s.id).c;
  if (n > 0) throw httpError(400, `This section still contains ${n} article(s). Move them to another section (button “Move articles” on the section page) or delete them first.`);
  db.prepare('DELETE FROM sections WHERE id = ?').run(s.id);
  logActivity(who(req), 'deleted section', s.title);
  res.json({ ok: true });
});

// ---------- articles ----------
app.get('/api/articles', need('reader'), (req, res) => {
  const sid = intOrNull(req.query.section_id);
  const rows = sid
    ? db.prepare('SELECT id, section_id, title, kind, summary, tags, position, updated_at, updated_by FROM articles WHERE section_id = ? ORDER BY position, title').all(sid)
    : db.prepare('SELECT id, section_id, title, kind, summary, tags, position, updated_at, updated_by FROM articles ORDER BY title').all();
  res.json(rows);
});

app.get('/api/articles/:id', need('reader'), (req, res) => {
  const a = db.prepare('SELECT * FROM articles WHERE id = ?').get(Number(req.params.id));
  if (!a) throw httpError(404, 'Article not found.');
  a.section = a.section_id ? db.prepare('SELECT id, title, icon FROM sections WHERE id = ?').get(a.section_id) : null;
  a.attachments = db.prepare('SELECT id, title, original_name, mime, size FROM media WHERE article_id = ? ORDER BY id').all(a.id);
  a.assets = db.prepare('SELECT id, name, category, ip FROM assets WHERE article_id = ? ORDER BY name').all(a.id);
  a.revision_count = db.prepare('SELECT COUNT(*) c FROM article_revisions WHERE article_id = ?').get(a.id).c;
  res.json(a);
});

function articleFields(b, prev = {}) {
  const kind = KINDS[b.kind] ? b.kind : (prev.kind || 'note');
  const title = str(b.title ?? prev.title, 300).trim();
  if (!title) throw httpError(400, 'Title is required.');
  return {
    section_id: b.section_id !== undefined ? intOrNull(b.section_id) : prev.section_id ?? null,
    title, kind,
    summary: str(b.summary ?? prev.summary, 1000),
    content: str(b.content ?? prev.content, 5_000_000),
    tags: str(b.tags ?? prev.tags, 500),
    position: intOrNull(b.position) ?? prev.position ?? 0,
  };
}

app.post('/api/articles', need('editor'), (req, res) => {
  const f = articleFields(req.body || {});
  const r = db.prepare(`INSERT INTO articles(section_id, title, kind, summary, content, tags, position, created_at, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(f.section_id, f.title, f.kind, f.summary, f.content, f.tags, f.position, now(), now(), who(req));
  logActivity(who(req), 'created article', f.title);
  res.json({ id: Number(r.lastInsertRowid) });
});

// Move one or more articles to another section (appended at the end of the target section).
app.post('/api/articles/move', need('editor'), (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))];
  const target = db.prepare('SELECT id, title FROM sections WHERE id = ?').get(Number(req.body?.section_id));
  if (!target) throw httpError(400, 'Choose the destination section.');
  if (!ids.length) throw httpError(400, 'Select at least one article.');
  const arts = ids.map((id) => db.prepare('SELECT id, title, section_id FROM articles WHERE id = ?').get(id)).filter(Boolean)
    .filter((a) => a.section_id !== target.id);
  let pos = db.prepare('SELECT COALESCE(MAX(position), 0) m FROM articles WHERE section_id = ?').get(target.id).m;
  const st = db.prepare('UPDATE articles SET section_id = ?, position = ? WHERE id = ?');
  db.exec('BEGIN');
  try { for (const a of arts) st.run(target.id, ++pos, a.id); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  for (const a of arts) logActivity(who(req), 'moved article', `${a.title} → ${target.title}`);
  res.json({ ok: true, moved: arts.length });
});

app.put('/api/articles/:id', need('editor'), (req, res) => {
  const prev = db.prepare('SELECT * FROM articles WHERE id = ?').get(Number(req.params.id));
  if (!prev) throw httpError(404, 'Article not found.');
  const f = articleFields(req.body || {}, prev);
  if (prev.content !== f.content || prev.title !== f.title || prev.summary !== f.summary) {
    db.prepare('INSERT INTO article_revisions(article_id, title, summary, content, saved_at, saved_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(prev.id, prev.title, prev.summary, prev.content, prev.updated_at, prev.updated_by);
  }
  db.prepare(`UPDATE articles SET section_id = ?, title = ?, kind = ?, summary = ?, content = ?, tags = ?, position = ?, updated_at = ?, updated_by = ? WHERE id = ?`)
    .run(f.section_id, f.title, f.kind, f.summary, f.content, f.tags, f.position, now(), who(req), prev.id);
  logActivity(who(req), 'updated article', f.title);
  res.json({ ok: true });
});

app.delete('/api/articles/:id', need('editor'), (req, res) => {
  const a = db.prepare('SELECT * FROM articles WHERE id = ?').get(Number(req.params.id));
  if (!a) throw httpError(404, 'Article not found.');
  db.prepare('DELETE FROM articles WHERE id = ?').run(a.id);
  logActivity(who(req), 'deleted article', a.title);
  res.json({ ok: true });
});

app.get('/api/articles/:id/revisions', need('reader'), (req, res) => {
  res.json(db.prepare('SELECT id, title, saved_at, saved_by, length(content) AS size FROM article_revisions WHERE article_id = ? ORDER BY id DESC').all(Number(req.params.id)));
});
app.get('/api/revisions/:id', need('reader'), (req, res) => {
  const r = db.prepare('SELECT * FROM article_revisions WHERE id = ?').get(Number(req.params.id));
  if (!r) throw httpError(404, 'Revision not found.');
  res.json(r);
});
app.post('/api/revisions/:id/restore', need('editor'), (req, res) => {
  const r = db.prepare('SELECT * FROM article_revisions WHERE id = ?').get(Number(req.params.id));
  if (!r) throw httpError(404, 'Revision not found.');
  const a = db.prepare('SELECT * FROM articles WHERE id = ?').get(r.article_id);
  db.prepare('INSERT INTO article_revisions(article_id, title, summary, content, saved_at, saved_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(a.id, a.title, a.summary, a.content, a.updated_at, a.updated_by);
  db.prepare('UPDATE articles SET title = ?, summary = ?, content = ?, updated_at = ?, updated_by = ? WHERE id = ?')
    .run(r.title, r.summary, r.content, now(), who(req), a.id);
  logActivity(who(req), 'restored revision of', r.title);
  res.json({ ok: true, article_id: a.id });
});

// ---------- registers (assets / networks / contacts) ----------
function registerDef(name) {
  const def = REGISTERS[name];
  if (!def) throw httpError(404, 'Unknown register.');
  return def;
}
function registerValues(def, b) {
  const vals = {};
  for (const f of def.fields) {
    vals[f.key] = f.type === 'article' ? intOrNull(b[f.key]) : str(b[f.key], 20000).trim();
    if (f.required && !vals[f.key]) throw httpError(400, `${f.label} is required.`);
  }
  return vals;
}

app.get('/api/r/:name', need('reader'), (req, res) => {
  registerDef(req.params.name);
  res.json(db.prepare(`SELECT * FROM ${req.params.name} ORDER BY id`).all());
});

app.get('/api/r/:name/csv', need('reader'), (req, res) => {
  const def = registerDef(req.params.name);
  const rows = db.prepare(`SELECT * FROM ${req.params.name} ORDER BY id`).all();
  const cols = def.fields.filter((f) => f.type !== 'article');
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [cols.map((c) => q(c.label)).join(','), ...rows.map((r) => cols.map((c) => q(r[c.key])).join(','))].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.name}.csv"`);
  res.send('﻿' + csv);
});

app.post('/api/r/:name', need('editor'), (req, res) => {
  const def = registerDef(req.params.name);
  const v = registerValues(def, req.body || {});
  const keys = Object.keys(v);
  const r = db.prepare(`INSERT INTO ${req.params.name}(${keys.join(', ')}, created_at, updated_at) VALUES (${keys.map(() => '?').join(', ')}, ?, ?)`)
    .run(...keys.map((k) => v[k]), now(), now());
  logActivity(who(req), `added ${def.singular}`, v[def.fields[0].key]);
  res.json({ id: Number(r.lastInsertRowid) });
});

app.post('/api/r/:name/bulk', need('editor'), (req, res) => {
  const def = registerDef(req.params.name);
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const v = registerValues(def, row);
      const keys = Object.keys(v);
      db.prepare(`INSERT INTO ${req.params.name}(${keys.join(', ')}, created_at, updated_at) VALUES (${keys.map(() => '?').join(', ')}, ?, ?)`)
        .run(...keys.map((k) => v[k]), now(), now());
      n++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw httpError(400, `Row ${n + 1}: ${e.message}`); }
  logActivity(who(req), `imported ${n} ${def.singular}(s)`, def.title);
  res.json({ imported: n });
});

app.put('/api/r/:name/:id', need('editor'), (req, res) => {
  const def = registerDef(req.params.name);
  const v = registerValues(def, req.body || {});
  const keys = Object.keys(v);
  const r = db.prepare(`UPDATE ${req.params.name} SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...keys.map((k) => v[k]), now(), Number(req.params.id));
  if (!r.changes) throw httpError(404, 'Not found.');
  logActivity(who(req), `updated ${def.singular}`, v[def.fields[0].key]);
  res.json({ ok: true });
});

app.delete('/api/r/:name/:id', need('editor'), (req, res) => {
  const def = registerDef(req.params.name);
  const row = db.prepare(`SELECT * FROM ${req.params.name} WHERE id = ?`).get(Number(req.params.id));
  if (!row) throw httpError(404, 'Not found.');
  db.prepare(`DELETE FROM ${req.params.name} WHERE id = ?`).run(row.id);
  logActivity(who(req), `deleted ${def.singular}`, row[def.fields[0].key]);
  res.json({ ok: true });
});

// ---------- checklist ----------
app.get('/api/checklist', need('reader'), (req, res) => {
  res.json(db.prepare('SELECT * FROM checklist ORDER BY position, id').all());
});
app.post('/api/checklist', need('editor'), (req, res) => {
  const b = req.body || {};
  if (!str(b.label).trim()) throw httpError(400, 'Label is required.');
  const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 p FROM checklist').get().p;
  const r = db.prepare('INSERT INTO checklist(label, section_id, status, owner, notes, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(str(b.label, 500).trim(), intOrNull(b.section_id), CHECK_STATUS[b.status] ? b.status : 'pending', str(b.owner, 200), str(b.notes, 5000), pos, now(), now());
  logActivity(who(req), 'added checklist item', b.label);
  res.json({ id: Number(r.lastInsertRowid) });
});
app.put('/api/checklist/:id', need('editor'), (req, res) => {
  const b = req.body || {};
  const c = db.prepare('SELECT * FROM checklist WHERE id = ?').get(Number(req.params.id));
  if (!c) throw httpError(404, 'Not found.');
  db.prepare('UPDATE checklist SET label = ?, section_id = ?, status = ?, owner = ?, notes = ?, updated_at = ? WHERE id = ?')
    .run(str(b.label ?? c.label, 500), b.section_id !== undefined ? intOrNull(b.section_id) : c.section_id, CHECK_STATUS[b.status] ? b.status : c.status, str(b.owner ?? c.owner, 200), str(b.notes ?? c.notes, 5000), now(), c.id);
  res.json({ ok: true });
});
// Any signed-in user (including the client's readers) can acknowledge an item.
app.patch('/api/checklist/:id/status', need('reader'), (req, res) => {
  const status = req.body?.status;
  if (!CHECK_STATUS[status]) throw httpError(400, 'Invalid status.');
  const c = db.prepare('SELECT * FROM checklist WHERE id = ?').get(Number(req.params.id));
  if (!c) throw httpError(404, 'Not found.');
  if (!roleAtLeast(req.user.role, 'editor') && status !== 'acknowledged' && c.status === 'acknowledged') throw httpError(403, 'Only editors can reopen an acknowledged item.');
  db.prepare('UPDATE checklist SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), c.id);
  logActivity(who(req), `marked "${CHECK_STATUS[status].label}"`, c.label);
  res.json({ ok: true });
});
app.delete('/api/checklist/:id', need('editor'), (req, res) => {
  const c = db.prepare('SELECT * FROM checklist WHERE id = ?').get(Number(req.params.id));
  if (!c) throw httpError(404, 'Not found.');
  db.prepare('DELETE FROM checklist WHERE id = ?').run(c.id);
  logActivity(who(req), 'deleted checklist item', c.label);
  res.json({ ok: true });
});

// ---------- media ----------
const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 20 },
});

function safeName(name) {
  return String(name || 'file').normalize('NFKD').replace(/[^\w.\-]+/g, '_').replace(/_+/g, '_').slice(-120) || 'file';
}

app.get('/api/media', need('reader'), (req, res) => {
  res.json(db.prepare(`SELECT m.*, a.title AS article_title FROM media m LEFT JOIN articles a ON a.id = m.article_id ORDER BY m.uploaded_at DESC, m.id DESC`).all());
});

app.post('/api/media', need('editor'), upload.array('files', 20), wrap(async (req, res) => {
  const files = req.files || [];
  if (!files.length) throw httpError(400, 'No file received.');
  const articleId = intOrNull(req.body?.article_id);
  const created = [];
  try {
    for (const f of files) {
      const d = new Date();
      const original = Buffer.from(f.originalname, 'latin1').toString('utf8');
      const key = `media/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}-${safeName(original)}`;
      await putFile(key, f.path, f.mimetype);
      const title = (files.length === 1 && str(req.body?.title).trim()) || original.replace(/\.[^.]+$/, '');
      const r = db.prepare(`INSERT INTO media(storage_key, original_name, mime, size, title, description, article_id, uploaded_at, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(key, original, f.mimetype || 'application/octet-stream', f.size, title, str(req.body?.description, 5000), articleId, now(), who(req));
      created.push({ id: Number(r.lastInsertRowid), title, mime: f.mimetype, size: f.size });
      logActivity(who(req), 'uploaded media', original);
    }
  } finally {
    for (const f of files) fs.rm(f.path, { force: true }, () => {});
  }
  res.json({ created });
}));

app.put('/api/media/:id', need('editor'), (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
  if (!m) throw httpError(404, 'Media not found.');
  const b = req.body || {};
  db.prepare('UPDATE media SET title = ?, description = ?, article_id = ? WHERE id = ?')
    .run(str(b.title ?? m.title, 300), str(b.description ?? m.description, 5000), b.article_id !== undefined ? intOrNull(b.article_id) : m.article_id, m.id);
  res.json({ ok: true });
});

app.delete('/api/media/:id', need('editor'), wrap(async (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
  if (!m) throw httpError(404, 'Media not found.');
  await removeObject(m.storage_key);
  db.prepare('DELETE FROM media WHERE id = ?').run(m.id);
  logActivity(who(req), 'deleted media', m.original_name);
  res.json({ ok: true });
}));

async function sendMedia(req, res, m, download) {
  const r = await getObject(m.storage_key, req.headers.range, driver === 'local' ? m.size : undefined);
  res.status(r.status);
  for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
  res.setHeader('Content-Type', m.mime || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  const fname = encodeURIComponent(m.original_name || 'file');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${fname}`);
  if (!r.stream) return res.end();
  r.stream.on('error', () => res.destroy());
  req.on('close', () => r.stream.destroy?.());
  r.stream.pipe(res);
}

app.get('/api/media/:id/file', need('reader'), wrap(async (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
  if (!m) throw httpError(404, 'Media not found.');
  await sendMedia(req, res, m, req.query.download === '1');
}));

// ---------- search ----------
app.get('/api/search', need('reader'), (req, res) => {
  const q = str(req.query.q, 200).trim();
  if (!q) return res.json({ articles: [], assets: [], networks: [], contacts: [], media: [] });
  const terms = q.split(/\s+/).map((t) => t.replace(/["*():^]/g, '')).filter(Boolean);
  const ftsQuery = terms.map((t) => `"${t}"*`).join(' ');
  let articles = [];
  try {
    articles = db.prepare(`SELECT a.id, a.title, a.kind, s.title AS section_title,
        snippet(articles_fts, 2, '[[', ']]', ' … ', 24) AS snippet
      FROM articles_fts f JOIN articles a ON a.id = f.rowid LEFT JOIN sections s ON s.id = a.section_id
      WHERE articles_fts MATCH ? ORDER BY bm25(articles_fts, 10.0, 4.0, 1.0, 6.0) LIMIT 50`).all(ftsQuery);
  } catch { articles = []; }
  const like = `%${q}%`;
  const likeSearch = (table, cols, order) => db.prepare(`SELECT * FROM ${table} WHERE ${cols.map((c) => `${c} LIKE ?`).join(' OR ')} ORDER BY ${order} LIMIT 50`).all(...cols.map(() => like));
  res.json({
    articles,
    assets: likeSearch('assets', ['name', 'category', 'role', 'ip', 'vlan', 'mac', 'location', 'manufacturer', 'model', 'serial', 'os', 'notes'], 'name'),
    networks: likeSearch('networks', ['name', 'vlan', 'cidr', 'gateway', 'dhcp_range', 'dns', 'purpose', 'notes'], 'name'),
    contacts: likeSearch('contacts', ['company', 'name', 'scope', 'phone', 'email', 'contract_ref', 'notes'], 'company'),
    media: likeSearch('media', ['title', 'original_name', 'description'], 'title'),
  });
});

// ---------- booklet (everything, for print) ----------
app.get('/api/booklet', need('reader'), (req, res) => {
  res.json({
    settings: getSettings(),
    sections: db.prepare('SELECT * FROM sections ORDER BY position, id').all(),
    articles: db.prepare('SELECT * FROM articles ORDER BY position, title').all(),
    assets: db.prepare('SELECT * FROM assets ORDER BY category, name').all(),
    networks: db.prepare('SELECT * FROM networks ORDER BY name').all(),
    contacts: db.prepare('SELECT * FROM contacts ORDER BY company').all(),
    checklist: db.prepare('SELECT * FROM checklist ORDER BY position, id').all(),
    media: db.prepare('SELECT id, title, original_name, mime, size, description, article_id FROM media ORDER BY title').all(),
  });
});

// ---------- content bundle import ----------
app.post('/api/import', need('editor'), (req, res) => {
  const dryRun = req.query.dry === '1';
  const report = runImport(req.body?.bundle, { dryRun, user: who(req) });
  if (!dryRun) {
    const n = (k) => report[k].length;
    logActivity(who(req), 'imported content bundle', `${n('articles')} article(s), ${n('assets')} asset(s), ${n('networks')} network(s)`);
  }
  res.json({ dryRun, ...report });
});

// ---------- admin ----------
app.put('/api/settings', need('admin'), (req, res) => {
  const b = req.body || {};
  if (b.accent_color && !/^#[0-9a-f]{6}$/i.test(b.accent_color)) throw httpError(400, 'Accent color must look like #1f4e79.');
  setSettings(b);
  logActivity(who(req), 'updated settings', '');
  res.json(getSettings());
});

app.get('/api/users', need('admin'), (req, res) => {
  res.json(db.prepare('SELECT id, username, name, role, created_at, last_login FROM users ORDER BY username').all());
});
app.post('/api/users', need('admin'), (req, res) => {
  const b = req.body || {};
  const username = str(b.username, 100).trim();
  if (!/^[\w.@-]{2,100}$/.test(username)) throw httpError(400, 'Username may contain letters, digits, dots, dashes, underscores and @.');
  if (!ROLES.includes(b.role)) throw httpError(400, 'Invalid role.');
  const p = passwordProblem(b.password); if (p) throw httpError(400, p);
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw httpError(400, 'This username already exists.');
  const r = db.prepare('INSERT INTO users(username, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(username, str(b.name, 200), hashPassword(b.password), b.role, now());
  logActivity(who(req), 'created user', username);
  res.json({ id: Number(r.lastInsertRowid) });
});
app.put('/api/users/:id', need('admin'), (req, res) => {
  const b = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!u) throw httpError(404, 'User not found.');
  const role = ROLES.includes(b.role) ? b.role : u.role;
  if (u.role === 'admin' && role !== 'admin' && db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin'").get().c <= 1) throw httpError(400, 'There must be at least one administrator.');
  db.prepare('UPDATE users SET name = ?, role = ? WHERE id = ?').run(str(b.name ?? u.name, 200), role, u.id);
  if (b.password) {
    const p = passwordProblem(b.password); if (p) throw httpError(400, p);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(b.password), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  }
  logActivity(who(req), 'updated user', u.username);
  res.json({ ok: true });
});
app.delete('/api/users/:id', need('admin'), (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!u) throw httpError(404, 'User not found.');
  if (u.id === req.user.id) throw httpError(400, 'You cannot delete your own account.');
  if (u.role === 'admin' && db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin'").get().c <= 1) throw httpError(400, 'There must be at least one administrator.');
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  logActivity(who(req), 'deleted user', u.username);
  res.json({ ok: true });
});

app.get('/api/activity', need('admin'), (req, res) => {
  res.json(db.prepare('SELECT * FROM activity ORDER BY id DESC LIMIT 300').all());
});

app.get('/api/export', need('admin'), wrap(async (req, res) => {
  logActivity(who(req), 'downloaded full export', req.query.media === '0' ? 'without media' : 'with media');
  await streamExport(res, { includeMedia: req.query.media !== '0' });
}));

// ---------- static ----------
const vendor = (p) => path.join(ROOT, 'node_modules', p);
app.get('/vendor/marked.js', (req, res) => res.sendFile(vendor('marked/lib/marked.umd.js')));
app.get('/vendor/purify.js', (req, res) => res.sendFile(vendor('dompurify/dist/purify.min.js')));
app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: 0, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));

// ---------- errors ----------
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `File too large (max ${MAX_UPLOAD_MB} MB).` : err.message;
    return res.status(400).json({ error: msg });
  }
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  if (res.headersSent) return res.destroy();
  res.status(status).json({ error: status >= 500 ? `Server error: ${err.message}` : err.message });
});

const server = app.listen(PORT, () => {
  console.log(`[encyclopedia] Listening on port ${PORT} — data: ${DATA_DIR} — media storage: ${storageStatus.message}`);
});
// Keep idle connections open longer than browsers and VPN gateways expect, so that a browser never
// reuses a connection the server has just closed (Node's default is 5 s), and bound request time.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 0; // uploads and exports can be long
