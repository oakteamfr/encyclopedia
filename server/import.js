// Content bundle import: creates or updates sections, articles and register entries in one go.
//
// Bundle format (JSON):
// {
//   "format": "encyclopedia-bundle", "version": 1,
//   "sections": [{ "title": "Servers & Virtualization", "icon": "server", "description": "…" }],   // optional
//   "articles": [{ "section": "Servers & Virtualization", "title": "SRV-DC01 — Domain controller",
//                  "kind": "asset", "summary": "…", "tags": "hyper-v, vm", "content": "markdown…" }],
//   "assets":   [{ "name": "SRV-DC01", "category": "Virtual machine", "ip": "…", …,
//                  "article": "SRV-DC01 — Domain controller" }],                                   // link by article title
//   "networks": [{ "name": "Servers", "vlan": "20", "cidr": "192.168.20.0/24", … }],
//   "contacts": [{ "company": "…", … }],
//   "checklist": [{ "label": "…", "section": "…", "owner": "…", "status": "pending|delivered|acknowledged" }]
// }
// Matching (so a bundle can be imported again to update): sections by title, articles by
// section + title, assets by name, networks by name, contacts by company + name, checklist by label.
import { db, now } from './db.js';
import { REGISTERS, KINDS, CHECK_STATUS } from '../public/js/shared.js';

const s = (v, max = 100000) => (v === undefined || v === null ? '' : String(v).slice(0, max));
const norm = (v) => s(v).trim().toLowerCase();

function bad(msg) { return Object.assign(new Error(msg), { status: 400 }); }

export function runImport(bundle, { dryRun, user }) {
  if (!bundle || typeof bundle !== 'object') throw bad('The file is not a valid JSON bundle.');
  if (bundle.format && bundle.format !== 'encyclopedia-bundle') throw bad('Unknown bundle format.');
  const report = { sections: [], articles: [], assets: [], networks: [], contacts: [], checklist: [], warnings: [] };

  db.exec('BEGIN');
  try {
    // ---- sections
    const sectionByTitle = new Map(db.prepare('SELECT * FROM sections').all().map((x) => [norm(x.title), x]));
    const ensureSection = (title, extra = {}) => {
      const key = norm(title);
      if (!key) return null;
      let sec = sectionByTitle.get(key);
      if (sec) {
        if (extra.description || extra.icon) {
          db.prepare('UPDATE sections SET icon = ?, description = ? WHERE id = ?').run(s(extra.icon, 40) || sec.icon, s(extra.description, 2000) || sec.description, sec.id);
        }
        return sec;
      }
      const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 p FROM sections').get().p;
      const r = db.prepare('INSERT INTO sections(title, icon, description, position) VALUES (?, ?, ?, ?)').run(s(title, 200).trim(), s(extra.icon, 40) || 'book', s(extra.description, 2000), pos);
      sec = { id: Number(r.lastInsertRowid), title: s(title, 200).trim() };
      sectionByTitle.set(key, sec);
      report.sections.push({ action: 'create', title: sec.title });
      return sec;
    };
    for (const x of Array.isArray(bundle.sections) ? bundle.sections : []) {
      const existed = sectionByTitle.has(norm(x.title));
      ensureSection(x.title, x);
      if (existed) report.sections.push({ action: 'update', title: s(x.title) });
    }

    // ---- articles
    const articleIds = new Map(); // title (normalized) -> id, for asset links
    for (const a of Array.isArray(bundle.articles) ? bundle.articles : []) {
      const title = s(a.title, 300).trim();
      if (!title) { report.warnings.push('An article without title was skipped.'); continue; }
      const sec = ensureSection(a.section || 'Imported');
      const kind = KINDS[a.kind] ? a.kind : 'note';
      const prev = db.prepare('SELECT * FROM articles WHERE section_id IS ? AND title = ? COLLATE NOCASE').get(sec?.id ?? null, title);
      if (prev) {
        db.prepare('INSERT INTO article_revisions(article_id, title, summary, content, saved_at, saved_by) VALUES (?, ?, ?, ?, ?, ?)')
          .run(prev.id, prev.title, prev.summary, prev.content, prev.updated_at, prev.updated_by);
        db.prepare('UPDATE articles SET kind = ?, summary = ?, content = ?, tags = ?, updated_at = ?, updated_by = ? WHERE id = ?')
          .run(kind, s(a.summary, 1000), s(a.content, 5_000_000), s(a.tags, 500), now(), user, prev.id);
        articleIds.set(norm(title), prev.id);
        report.articles.push({ action: 'update', title, section: sec?.title });
      } else {
        const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 p FROM articles WHERE section_id IS ?').get(sec?.id ?? null).p;
        const r = db.prepare(`INSERT INTO articles(section_id, title, kind, summary, content, tags, position, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(sec?.id ?? null, title, kind, s(a.summary, 1000), s(a.content, 5_000_000), s(a.tags, 500), pos, now(), now(), user);
        articleIds.set(norm(title), Number(r.lastInsertRowid));
        report.articles.push({ action: 'create', title, section: sec?.title });
      }
    }
    const findArticle = (title) => {
      if (!title) return null;
      if (articleIds.has(norm(title))) return articleIds.get(norm(title));
      return db.prepare('SELECT id FROM articles WHERE title = ? COLLATE NOCASE').get(s(title))?.id ?? null;
    };

    // ---- registers
    const upsert = (table, rows, keyOf, keyWhere) => {
      const def = REGISTERS[table];
      for (const raw of Array.isArray(rows) ? rows : []) {
        const v = {};
        for (const f of def.fields) {
          if (f.type === 'article') v[f.key] = raw[f.key] != null ? Number(raw[f.key]) || null : findArticle(raw.article);
          else v[f.key] = s(raw[f.key], 20000).trim();
        }
        const label = v[def.fields[0].key];
        if (!label) { report.warnings.push(`A ${def.singular} without ${def.fields[0].label.toLowerCase()} was skipped.`); continue; }
        if (raw.article && !v.article_id && 'article_id' in v) report.warnings.push(`${label}: article "${raw.article}" not found, no link created.`);
        const prev = db.prepare(`SELECT * FROM ${table} WHERE ${keyWhere}`).get(...keyOf(v));
        const keys = Object.keys(v);
        if (prev) {
          // Keep existing values when the bundle leaves a field empty.
          const merged = keys.map((k) => (v[k] === '' || v[k] === null ? prev[k] : v[k]));
          db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...merged, now(), prev.id);
          report[table].push({ action: 'update', title: label });
        } else {
          db.prepare(`INSERT INTO ${table}(${keys.join(', ')}, created_at, updated_at) VALUES (${keys.map(() => '?').join(', ')}, ?, ?)`).run(...keys.map((k) => v[k]), now(), now());
          report[table].push({ action: 'create', title: label });
        }
      }
    };
    upsert('assets', bundle.assets, (v) => [v.name], 'name = ? COLLATE NOCASE');
    upsert('networks', bundle.networks, (v) => [v.name], 'name = ? COLLATE NOCASE');
    upsert('contacts', bundle.contacts, (v) => [v.company, v.name], 'company = ? COLLATE NOCASE AND COALESCE(name, \'\') = ? COLLATE NOCASE');

    // ---- checklist
    for (const c of Array.isArray(bundle.checklist) ? bundle.checklist : []) {
      const label = s(c.label, 500).trim();
      if (!label) continue;
      const sec = c.section ? ensureSection(c.section) : null;
      const prev = db.prepare('SELECT * FROM checklist WHERE label = ? COLLATE NOCASE').get(label);
      if (prev) {
        db.prepare('UPDATE checklist SET section_id = ?, owner = ?, notes = ?, status = ?, updated_at = ? WHERE id = ?')
          .run(sec?.id ?? prev.section_id, s(c.owner, 200) || prev.owner, s(c.notes, 5000) || prev.notes,
            CHECK_STATUS[c.status] ? c.status : prev.status, now(), prev.id);
        report.checklist.push({ action: 'update', title: label });
      } else {
        const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 p FROM checklist').get().p;
        db.prepare('INSERT INTO checklist(label, section_id, status, owner, notes, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(label, sec?.id ?? null, CHECK_STATUS[c.status] ? c.status : 'pending', s(c.owner, 200), s(c.notes, 5000), pos, now(), now());
        report.checklist.push({ action: 'create', title: label });
      }
    }

    if (dryRun) db.exec('ROLLBACK'); else db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e.status ? e : bad(`Import failed: ${e.message}`);
  }
  return report;
}
