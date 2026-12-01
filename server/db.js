import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';

export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

function openDatabase() {
  try {
    return new DatabaseSync(path.join(DATA_DIR, 'encyclopedia.db'));
  } catch (e) {
    console.error(`[db] Cannot open the database in ${DATA_DIR}: ${e.message}`);
    console.error('[db] Check that the data folder mounted on /data exists and is writable by the container.');
    throw e;
  }
}
export const db = openDatabase();
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

const now = () => new Date().toISOString();
export { now };

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL COLLATE NOCASE, name TEXT,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'reader',
  created_at TEXT, last_login TEXT);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sections (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, icon TEXT DEFAULT 'book', description TEXT DEFAULT '', position INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY, section_id INTEGER REFERENCES sections(id) ON DELETE SET NULL,
  title TEXT NOT NULL, kind TEXT DEFAULT 'note', summary TEXT DEFAULT '', content TEXT DEFAULT '',
  tags TEXT DEFAULT '', position INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT, updated_by TEXT);
CREATE TABLE IF NOT EXISTS article_revisions (
  id INTEGER PRIMARY KEY, article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  title TEXT, summary TEXT, content TEXT, saved_at TEXT, saved_by TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
  title, summary, content, tags, content='articles', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
  INSERT INTO articles_fts(rowid, title, summary, content, tags) VALUES (new.id, new.title, new.summary, new.content, new.tags); END;
CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
  INSERT INTO articles_fts(articles_fts, rowid, title, summary, content, tags) VALUES ('delete', old.id, old.title, old.summary, old.content, old.tags); END;
CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE ON articles BEGIN
  INSERT INTO articles_fts(articles_fts, rowid, title, summary, content, tags) VALUES ('delete', old.id, old.title, old.summary, old.content, old.tags);
  INSERT INTO articles_fts(rowid, title, summary, content, tags) VALUES (new.id, new.title, new.summary, new.content, new.tags); END;
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT, role TEXT, ip TEXT, vlan TEXT, mac TEXT,
  location TEXT, manufacturer TEXT, model TEXT, serial TEXT, os TEXT, warranty TEXT, notes TEXT,
  article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS networks (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, vlan TEXT, cidr TEXT, gateway TEXT, dhcp_range TEXT, dns TEXT,
  purpose TEXT, notes TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY, company TEXT NOT NULL, name TEXT, scope TEXT, phone TEXT, email TEXT,
  contract_ref TEXT, renewal TEXT, support_hours TEXT, notes TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS checklist (
  id INTEGER PRIMARY KEY, label TEXT NOT NULL, section_id INTEGER REFERENCES sections(id) ON DELETE SET NULL,
  status TEXT DEFAULT 'pending', owner TEXT, notes TEXT, position INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY, storage_key TEXT NOT NULL, original_name TEXT, mime TEXT, size INTEGER,
  title TEXT, description TEXT, article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
  uploaded_at TEXT, uploaded_by TEXT);
CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY, at TEXT, username TEXT, action TEXT, target TEXT);
`);

export const DEFAULT_SETTINGS = {
  document_title: 'IT System Handover Encyclopedia',
  client_name: 'Client Company',
  provider_name: 'OAKTEAM',
  handover_date: '',
  intro: 'This encyclopedia documents the complete information system we have managed for you: architecture, network, servers, procedures, and the reasons behind each technical decision. Passwords and secrets are not stored here: they have been handed over separately in a secure digital vault.',
  accent_color: '#1f4e79',
  client_logo_media_id: '',
  provider_logo_media_id: '',
  confidentiality: 'Confidential — for internal use by the client only',
};

export function getSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}
export function setSettings(obj) {
  const st = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in obj) st.run(k, String(obj[k] ?? ''));
}

export function logActivity(username, action, target) {
  db.prepare('INSERT INTO activity(at, username, action, target) VALUES (?, ?, ?, ?)').run(now(), username || 'system', action, target || '');
}

const SEED_SECTIONS = [
  ['Overview & Architecture', 'map', 'The big picture: sites, main components, and how everything fits together.'],
  ['Network & Internet', 'network', 'Internet access, firewall, switching, Wi-Fi, VLANs, VPN and remote access.'],
  ['Servers & Virtualization', 'server', 'Physical hosts, virtual machines, storage and their roles.'],
  ['Workstations & Devices', 'monitor', 'Computers, printers, mobile devices and their standard configuration.'],
  ['Email & Microsoft 365', 'mail', 'Tenant, domains, mailboxes, licenses, Teams and SharePoint.'],
  ['Backup & Disaster Recovery', 'database', 'What is backed up, where, how often, and how to restore it.'],
  ['Security', 'shield', 'Antivirus/EDR, MFA, policies, patching and security monitoring.'],
  ['Telephony', 'phone', 'Phone system, numbers, call routing and devices.'],
  ['Business Applications', 'app', 'Line-of-business software, licenses, editors and dependencies.'],
  ['Vendors & Contracts', 'briefcase', 'Suppliers, support contracts, renewals and escalation paths.'],
  ['Standard Procedures', 'list', 'Step-by-step guides for recurring operations.'],
  ['History & Decisions', 'history', 'Why things are the way they are: key decisions and their context.'],
];

const WELCOME = `This encyclopedia is the reference documentation of your information system. It is organized as follows:

- **Sections** (left menu) group articles by domain: network, servers, backups, security…
- **Registers** list structured data: the equipment **Inventory**, the **IP Plan**, **Contacts & Contracts**, and the **Media Library** (videos, diagrams, documents).
- The **Handover Checklist** tracks every item handed over and acknowledged.
- The **Handover Booklet** compiles everything into a printable document (Print → Save as PDF).

> [!IMPORTANT]
> No password is stored in this encyclopedia. All credentials have been transferred separately in a secure digital vault. When an article mentions an account, look up its credentials in the vault.

## Article types

| Type | Purpose |
|---|---|
| **Procedure** | How to do something, step by step |
| **Asset sheet** | Description of a piece of equipment or a service |
| **Decision** | Why a technical choice was made |
| **Note** | Any other useful information |

> [!WHY]
> Documenting the *why* matters as much as the *how*: it lets your future teams change things safely, knowing what each choice was protecting against.

Use the search bar (or press **/**) to find anything: an IP address, a server name, a keyword.`;

export function seed() {
  const count = db.prepare('SELECT COUNT(*) c FROM sections').get().c;
  if (count === 0) {
    const ins = db.prepare('INSERT INTO sections(title, icon, description, position) VALUES (?, ?, ?, ?)');
    SEED_SECTIONS.forEach(([t, i, d], idx) => ins.run(t, i, d, idx + 1));
    const first = db.prepare('SELECT id FROM sections ORDER BY position LIMIT 1').get();
    db.prepare(`INSERT INTO articles(section_id, title, kind, summary, content, tags, position, created_at, updated_at, updated_by)
      VALUES (?, ?, 'note', ?, ?, 'guide, handover', 0, ?, ?, 'system')`)
      .run(first.id, 'How to use this encyclopedia', 'Start here: how the documentation is organized and where to find what you need.', WELCOME, now(), now());
  }
  const users = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (users === 0) {
    const u = process.env.ADMIN_USERNAME || 'admin';
    const p = process.env.ADMIN_PASSWORD || 'ChangeMe!2026';
    db.prepare('INSERT INTO users(username, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(u, 'Administrator', hashPassword(p), 'admin', now());
    console.log(`[init] Admin account created: ${u}${process.env.ADMIN_PASSWORD ? '' : ' / ChangeMe!2026 (change it immediately)'}`);
  }
}
