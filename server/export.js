// Full export: offline HTML booklet + JSON data + SQLite copy + media files, streamed as a ZIP.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZipArchive } from 'archiver';
import { marked } from 'marked';
import { db, DATA_DIR, getSettings } from './db.js';
import { getObject } from './storage.js';
import { preprocessMarkdown, postprocessHtml } from '../public/js/shared.js';
import { buildBooklet } from '../public/js/booklet.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CSS = path.resolve(__dirname, '..', 'public', 'css', 'booklet.css');

const fileNameFor = (m) => `${m.id}-${String(m.original_name || 'file').replace(/[^\w.\-]+/g, '_')}`;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function collectData() {
  return {
    exported_at: new Date().toISOString(),
    settings: getSettings(),
    sections: db.prepare('SELECT * FROM sections ORDER BY position, id').all(),
    articles: db.prepare('SELECT * FROM articles ORDER BY position, title').all(),
    article_revisions: db.prepare('SELECT * FROM article_revisions ORDER BY id').all(),
    assets: db.prepare('SELECT * FROM assets ORDER BY category, name').all(),
    networks: db.prepare('SELECT * FROM networks ORDER BY name').all(),
    contacts: db.prepare('SELECT * FROM contacts ORDER BY company').all(),
    checklist: db.prepare('SELECT * FROM checklist ORDER BY position, id').all(),
    media: db.prepare('SELECT * FROM media ORDER BY id').all(),
    users: db.prepare('SELECT id, username, name, role, created_at, last_login FROM users').all(),
    activity: db.prepare('SELECT * FROM activity ORDER BY id').all(),
  };
}

export function offlineHtml(data, includeMedia) {
  const byId = new Map(data.media.map((m) => [m.id, m]));
  const s = data.settings;
  const resolve = (id) => {
    const m = byId.get(id);
    if (!m) return null;
    const url = includeMedia ? `media/${encodeURIComponent(fileNameFor(m))}` : '#';
    return { url, download: url, mime: m.mime, title: m.title };
  };
  const render = (md) => postprocessHtml(marked.parse(preprocessMarkdown(md, resolve), { gfm: true }));
  const logoUrl = (which) => {
    const id = Number(which === 'provider' ? s.provider_logo_media_id : s.client_logo_media_id);
    const m = id && byId.get(id);
    return m && includeMedia ? `media/${encodeURIComponent(fileNameFor(m))}` : '';
  };
  const body = buildBooklet(data, {
    render, logoUrl,
    articleHref: (id) => `#art-${id}`,
    mediaHref: (m) => (includeMedia ? `media/${encodeURIComponent(fileNameFor(m))}` : ''),
  });
  const css = fs.readFileSync(CSS, 'utf8');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(s.document_title)} — ${esc(s.client_name)}</title>
<style>:root{--accent:${/^#[0-9a-f]{6}$/i.test(s.accent_color) ? s.accent_color : '#1f4e79'}}${css}
body{background:#eef1f5;margin:0}.booklet{max-width:900px;margin:24px auto;background:#fff;box-shadow:0 2px 24px rgba(20,30,50,.12)}
.offline-bar{position:sticky;top:0;z-index:5;background:#16202e;color:#dfe6ef;font:13px/1.4 system-ui,sans-serif;padding:10px 16px;display:flex;justify-content:space-between;gap:12px}
.offline-bar button{background:var(--accent);color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer}
@media print{.offline-bar{display:none}.booklet{margin:0;box-shadow:none;max-width:none}body{background:#fff}}</style></head>
<body><div class="offline-bar"><span>Offline copy — exported ${esc(new Date(data.exported_at).toLocaleString('en-US'))}</span><button onclick="print()">Print / Save as PDF</button></div>
<main class="booklet">${body}</main></body></html>`;
}

export async function streamExport(res, { includeMedia }) {
  const data = collectData();
  const stamp = new Date().toISOString().slice(0, 10);
  const slug = String(data.settings.client_name || 'client').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'client';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="encyclopedia-${slug}-${stamp}.zip"`);

  const archive = new ZipArchive({ zlib: { level: 6 } });
  archive.on('warning', (e) => console.warn('[export]', e.message));
  archive.on('error', (e) => { console.error('[export]', e); res.destroy(e); });
  archive.pipe(res);

  // Consistent SQLite snapshot
  const snap = path.join(DATA_DIR, 'tmp', `snapshot-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);

  archive.append(offlineHtml(data, includeMedia), { name: 'index.html' });
  archive.append(JSON.stringify(data, null, 2), { name: 'data/encyclopedia.json' });
  archive.append(fs.createReadStream(snap), { name: 'data/encyclopedia.db' });
  archive.append(
    `${data.settings.document_title} — ${data.settings.client_name}\r\nExported on ${data.exported_at}\r\n\r\n`
    + `index.html              Offline, read-only copy of the whole encyclopedia (open in any browser; Print → Save as PDF).\r\n`
    + `media/                  ${includeMedia ? 'All videos, images and documents.' : 'Not included in this export.'}\r\n`
    + `data/encyclopedia.json  All content in an open, machine-readable format.\r\n`
    + `data/encyclopedia.db    SQLite database (can be restored into a new Encyclopedia container).\r\n`,
    { name: 'README.txt' });

  if (includeMedia) {
    for (const m of data.media) {
      try {
        const obj = await getObject(m.storage_key, null, m.size);
        await new Promise((resolve, reject) => {
          const onEntry = () => { archive.off('error', onErr); resolve(); };
          const onErr = (e) => { archive.off('entry', onEntry); reject(e); };
          archive.once('entry', onEntry);
          archive.once('error', onErr);
          archive.append(obj.stream, { name: `media/${fileNameFor(m)}` });
        });
      } catch (e) {
        console.error('[export] media', m.id, e.message);
        archive.append(`Could not export this file: ${e.message}`, { name: `media/${fileNameFor(m)}.ERROR.txt` });
      }
    }
  }
  await archive.finalize();
  fs.rm(snap, { force: true }, () => {});
}
