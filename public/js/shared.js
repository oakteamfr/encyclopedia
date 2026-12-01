// Shared between the browser and the server (offline export).

export const KINDS = {
  procedure: { label: 'Procedure', color: '#1f7a4d' },
  asset: { label: 'Asset sheet', color: '#1f4e79' },
  decision: { label: 'Decision', color: '#8a4b0f' },
  note: { label: 'Note', color: '#5b6573' },
};

export const TEMPLATES = {
  procedure: `## Purpose
What this procedure achieves and when to use it.

## Prerequisites
- Access required (credentials: see the vault entry "…")
- Tools / time needed

## Steps
1. …
2. …
3. …

## Verification
How to confirm everything works.

## If something goes wrong
> [!WARNING]
> Known pitfalls and how to recover.
`,
  asset: `## Role
What this equipment / service does for the business.

## Key facts
| Item | Value |
|---|---|
| Hostname | |
| IP address | |
| Location | |
| Model / version | |
| Support / warranty | |

## Access
How to connect (credentials: see the vault entry "…").

## Dependencies
What depends on it, and what it depends on.

## Maintenance
Updates, backups, routine checks.
`,
  decision: `## Context
The situation and the constraints at the time.

## Decision
What was decided.

> [!WHY]
> The main reasons behind this choice.

## Alternatives considered
- Option A — why it was rejected
- Option B — why it was rejected

## Consequences
What this implies today, and what to keep in mind before changing it.
`,
  note: '',
};

export const CALLOUTS = {
  NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution', WHY: 'Why',
};

const escAttr = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Expand media references before Markdown rendering:
 *   ![Caption](media:12)  → embedded video / image / audio / PDF link
 *   [Label](media:12)     → download link
 * resolve(id) must return { url, mime, title } or null.
 */
export function preprocessMarkdown(md, resolve) {
  let out = String(md || '');
  out = out.replace(/!\[([^\]]*)\]\(media:(\d+)\)/g, (_, cap, id) => {
    const m = resolve(Number(id));
    if (!m) return `*[missing media #${id}]*`;
    const caption = cap || m.title || '';
    const fig = (inner) => `\n\n<figure class="media-embed">${inner}${caption ? `<figcaption>${escAttr(caption)}</figcaption>` : ''}</figure>\n\n`;
    if (/^video\//.test(m.mime)) return fig(`<video controls preload="metadata" src="${escAttr(m.url)}"></video>`);
    if (/^audio\//.test(m.mime)) return fig(`<audio controls preload="metadata" src="${escAttr(m.url)}"></audio>`);
    if (/^image\//.test(m.mime)) return fig(`<a href="${escAttr(m.url)}" target="_blank" rel="noopener"><img src="${escAttr(m.url)}" alt="${escAttr(caption)}"></a>`);
    return `\n\n<a class="media-file" href="${escAttr(m.download || m.url)}">${escAttr(caption || m.title || 'Download file')}</a>\n\n`;
  });
  out = out.replace(/\[([^\]]+)\]\(media:(\d+)\)/g, (_, label, id) => {
    const m = resolve(Number(id));
    return m ? `[${label}](${m.download || m.url})` : `*[missing media #${id}]*`;
  });
  return out;
}

/** Turn "> [!WHY]" blockquotes into styled callouts (after Markdown rendering). */
export function postprocessHtml(html) {
  return String(html).replace(/<blockquote>\s*<p>\[!(\w+)\]\s*(?:<br\s*\/?>)?\s*/g, (m, type) => {
    const t = type.toUpperCase();
    if (!CALLOUTS[t]) return m;
    return `<blockquote class="callout callout-${t.toLowerCase()}"><p class="callout-title">${CALLOUTS[t]}</p><p>`;
  }).replace(/<p><\/p>/g, '');
}

export function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
}

export function fmtDate(iso, withTime = false) {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
  if (isNaN(d)) return iso;
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', ...(withTime ? { hour: 'numeric', minute: '2-digit' } : {}) });
}

/** Natural compare, IP-aware (10.0.0.9 < 10.0.0.10). */
export function naturalCompare(a, b) {
  return String(a ?? '').localeCompare(String(b ?? ''), 'en', { numeric: true, sensitivity: 'base' });
}

/** Register definitions (columns shown in tables, fields in forms, exported in the booklet). */
export const REGISTERS = {
  assets: {
    title: 'Inventory', singular: 'asset', icon: 'box',
    description: 'All equipment and services: servers, network devices, workstations, printers, cloud services…',
    groupBy: 'category',
    fields: [
      { key: 'name', label: 'Name', required: true, table: true },
      { key: 'category', label: 'Category', table: true, options: ['Firewall', 'Switch', 'Wi-Fi', 'Router', 'Server', 'Virtual machine', 'NAS / Storage', 'Workstation', 'Laptop', 'Printer', 'Phone', 'UPS', 'Cloud service', 'Other'], free: true },
      { key: 'role', label: 'Role', table: true },
      { key: 'ip', label: 'IP address', table: true, mono: true },
      { key: 'vlan', label: 'VLAN', table: true },
      { key: 'mac', label: 'MAC address', mono: true },
      { key: 'location', label: 'Location', table: true },
      { key: 'manufacturer', label: 'Manufacturer' },
      { key: 'model', label: 'Model', table: true },
      { key: 'serial', label: 'Serial number', mono: true },
      { key: 'os', label: 'OS / Firmware' },
      { key: 'warranty', label: 'Warranty / support until', type: 'date' },
      { key: 'article_id', label: 'Documentation article', type: 'article' },
      { key: 'notes', label: 'Notes', type: 'textarea' },
    ],
  },
  networks: {
    title: 'IP Plan', singular: 'network', icon: 'network',
    description: 'Subnets, VLANs, gateways, DHCP ranges and DNS servers.',
    fields: [
      { key: 'name', label: 'Network name', required: true, table: true },
      { key: 'vlan', label: 'VLAN ID', table: true },
      { key: 'cidr', label: 'Subnet (CIDR)', table: true, mono: true },
      { key: 'gateway', label: 'Gateway', table: true, mono: true },
      { key: 'dhcp_range', label: 'DHCP range', table: true, mono: true },
      { key: 'dns', label: 'DNS servers', table: true, mono: true },
      { key: 'purpose', label: 'Purpose', table: true },
      { key: 'notes', label: 'Notes', type: 'textarea' },
    ],
  },
  contacts: {
    title: 'Contacts & Contracts', singular: 'contact', icon: 'briefcase',
    description: 'Vendors, internet providers, software editors, support contracts and renewal dates.',
    fields: [
      { key: 'company', label: 'Company', required: true, table: true },
      { key: 'scope', label: 'Scope / Service', table: true },
      { key: 'name', label: 'Contact person', table: true },
      { key: 'phone', label: 'Phone', table: true },
      { key: 'email', label: 'Email', table: true, type: 'email' },
      { key: 'contract_ref', label: 'Contract / Customer ID', table: true },
      { key: 'renewal', label: 'Renewal date', table: true, type: 'date' },
      { key: 'support_hours', label: 'Support hours' },
      { key: 'notes', label: 'Notes', type: 'textarea' },
    ],
  },
};

export const CHECK_STATUS = {
  pending: { label: 'Pending', color: '#8a94a3' },
  delivered: { label: 'Delivered', color: '#c07a12' },
  acknowledged: { label: 'Acknowledged', color: '#1f7a4d' },
};
