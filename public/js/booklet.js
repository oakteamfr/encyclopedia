// Builds the Handover Booklet HTML. Used by the app (print view) and by the server (offline export).
import { KINDS, REGISTERS, CHECK_STATUS, fmtBytes, fmtDate, naturalCompare } from './shared.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function registerTable(def, rows, cols) {
  const fields = cols.map((k) => def.fields.find((f) => f.key === k)).filter(Boolean);
  if (!rows.length) return '<p class="bk-empty">No entries.</p>';
  return `<table class="bk-table"><thead><tr>${fields.map((f) => `<th>${esc(f.label)}</th>`).join('')}</tr></thead><tbody>${
    rows.map((r) => `<tr>${fields.map((f) => `<td class="${f.mono ? 'mono' : ''}">${esc(f.type === 'date' ? fmtDate(r[f.key]) : r[f.key])}</td>`).join('')}</tr>`).join('')
  }</tbody></table>`;
}

/**
 * opts.render(markdown) → safe HTML
 * opts.logoUrl(which) → URL or ''
 * opts.articleHref(id) → anchor
 * opts.mediaHref(media) → URL (or '' when not available)
 */
export function buildBooklet(data, opts) {
  const s = data.settings;
  const sections = data.sections;
  const bySection = (id) => data.articles.filter((a) => a.section_id === id);
  const orphan = data.articles.filter((a) => !sections.some((sec) => sec.id === a.section_id));
  const groups = sections.map((sec) => ({ sec, arts: bySection(sec.id) })).filter((g) => g.arts.length);
  if (orphan.length) groups.push({ sec: { id: 0, title: 'Other articles', description: '' }, arts: orphan });

  const clientLogo = opts.logoUrl('client');
  const providerLogo = opts.logoUrl('provider');
  let n = 0;
  const numbered = groups.map((g) => ({ ...g, num: ++n }));
  const annexes = [
    ['annex-inventory', 'Equipment inventory'],
    ['annex-ipplan', 'IP plan'],
    ['annex-contacts', 'Contacts & contracts'],
    ['annex-media', 'Media index'],
    ['annex-checklist', 'Handover checklist'],
    ['annex-signoff', 'Handover acknowledgment'],
  ];
  const letter = (i) => String.fromCharCode(65 + i);

  const cover = `
  <section class="bk-cover">
    <div class="bk-cover-logos">
      ${clientLogo ? `<img src="${esc(clientLogo)}" alt="">` : `<div></div>`}
      ${providerLogo ? `<img src="${esc(providerLogo)}" alt="">` : ''}
    </div>
    <div class="bk-cover-main">
      <div class="bk-cover-kicker">${esc(s.client_name)}</div>
      <h1>${esc(s.document_title)}</h1>
      <div class="bk-cover-rule"></div>
      <dl class="bk-cover-meta">
        <div><dt>Prepared by</dt><dd>${esc(s.provider_name)}</dd></div>
        <div><dt>Handover date</dt><dd>${esc(fmtDate(s.handover_date) || '—')}</dd></div>
        <div><dt>Edition</dt><dd>${esc(fmtDate(new Date().toISOString()))}</dd></div>
      </dl>
    </div>
    <div class="bk-cover-foot">${esc(s.confidentiality)}</div>
  </section>`;

  const intro = `
  <section class="bk-page bk-intro">
    <h2 class="bk-h1">About this document</h2>
    <p>${esc(s.intro).replace(/\n/g, '<br>')}</p>
    <div class="bk-notice"><strong>Credentials.</strong> No password or secret appears in this document. All credentials have been handed over separately in a secure digital vault.</div>
    <h2 class="bk-h1">Contents</h2>
    <ol class="bk-toc">
      ${numbered.map((g) => `<li><a href="#sec-${g.sec.id}"><span class="n">${g.num}</span>${esc(g.sec.title)}</a>
        <ol>${g.arts.map((a) => `<li><a href="${opts.articleHref(a.id)}">${esc(a.title)}</a></li>`).join('')}</ol></li>`).join('')}
      ${annexes.map(([id, t], i) => `<li><a href="#${id}"><span class="n">${letter(i)}</span>${t}</a></li>`).join('')}
    </ol>
  </section>`;

  const body = numbered.map((g) => `
  <section class="bk-section" id="sec-${g.sec.id}">
    <header class="bk-section-head"><span class="bk-num">${g.num}</span><div><h2 class="bk-h1">${esc(g.sec.title)}</h2>${g.sec.description ? `<p>${esc(g.sec.description)}</p>` : ''}</div></header>
    ${g.arts.map((a) => `
    <article class="bk-article" id="${opts.articleHref(a.id).slice(1)}">
      <div class="bk-article-head">
        <span class="bk-kind" style="--k:${(KINDS[a.kind] || KINDS.note).color}">${esc((KINDS[a.kind] || KINDS.note).label)}</span>
        <h3>${esc(a.title)}</h3>
        ${a.summary ? `<p class="bk-summary">${esc(a.summary)}</p>` : ''}
        <p class="bk-meta">Last updated ${esc(fmtDate(a.updated_at))}${a.updated_by ? ` by ${esc(a.updated_by)}` : ''}</p>
      </div>
      <div class="md">${opts.render(a.content)}</div>
    </article>`).join('')}
  </section>`).join('');

  const assets = [...data.assets].sort((x, y) => naturalCompare(x.category, y.category) || naturalCompare(x.name, y.name));
  const cats = [...new Set(assets.map((a) => a.category || 'Uncategorized'))];
  const inv = cats.map((c) => `<h3 class="bk-h3">${esc(c)}</h3>${registerTable(REGISTERS.assets, assets.filter((a) => (a.category || 'Uncategorized') === c), ['name', 'role', 'ip', 'vlan', 'location', 'model', 'serial'])}`).join('') || '<p class="bk-empty">No entries.</p>';

  const mediaRows = data.media.length ? `<table class="bk-table"><thead><tr><th>Title</th><th>Type</th><th>Size</th><th>Related article</th></tr></thead><tbody>${
    data.media.map((m) => {
      const href = opts.mediaHref(m);
      const art = data.articles.find((a) => a.id === m.article_id);
      return `<tr><td>${href ? `<a href="${esc(href)}">${esc(m.title || m.original_name)}</a>` : esc(m.title || m.original_name)}${m.description ? `<div class="bk-sub">${esc(m.description)}</div>` : ''}</td><td>${esc((m.mime || '').split('/')[0])}</td><td>${fmtBytes(m.size)}</td><td>${art ? esc(art.title) : ''}</td></tr>`;
    }).join('')}</tbody></table>` : '<p class="bk-empty">No media.</p>';

  const secTitle = (id) => sections.find((x) => x.id === id)?.title || '';
  const check = data.checklist.length ? `<table class="bk-table"><thead><tr><th>Item</th><th>Section</th><th>Owner</th><th>Status</th></tr></thead><tbody>${
    data.checklist.map((c) => `<tr><td>${esc(c.label)}${c.notes ? `<div class="bk-sub">${esc(c.notes)}</div>` : ''}</td><td>${esc(secTitle(c.section_id))}</td><td>${esc(c.owner)}</td><td><span class="bk-status" style="--k:${CHECK_STATUS[c.status]?.color}">${esc(CHECK_STATUS[c.status]?.label || c.status)}</span></td></tr>`).join('')
  }</tbody></table>` : '<p class="bk-empty">No checklist items.</p>';

  const annexBlock = (i, id, title, html, lead = '') => `
  <section class="bk-section bk-annex" id="${id}">
    <header class="bk-section-head"><span class="bk-num">${letter(i)}</span><div><h2 class="bk-h1">${title}</h2>${lead ? `<p>${lead}</p>` : ''}</div></header>
    ${html}
  </section>`;

  const signoff = `
    <p>The undersigned confirm that the documentation of the information system described in this document, together with the secure vault containing the associated credentials, has been handed over and received.</p>
    <div class="bk-sign">
      <div><h4>Handed over by</h4><p>${esc(s.provider_name)}</p><dl><dt>Name</dt><dd></dd><dt>Title</dt><dd></dd><dt>Date</dt><dd></dd><dt>Signature</dt><dd class="tall"></dd></dl></div>
      <div><h4>Received by</h4><p>${esc(s.client_name)}</p><dl><dt>Name</dt><dd></dd><dt>Title</dt><dd></dd><dt>Date</dt><dd></dd><dt>Signature</dt><dd class="tall"></dd></dl></div>
    </div>`;

  return cover + intro + body
    + annexBlock(0, 'annex-inventory', 'Equipment inventory', inv, REGISTERS.assets.description)
    + annexBlock(1, 'annex-ipplan', 'IP plan', registerTable(REGISTERS.networks, [...data.networks].sort((a, b) => naturalCompare(a.vlan, b.vlan) || naturalCompare(a.cidr, b.cidr)), ['name', 'vlan', 'cidr', 'gateway', 'dhcp_range', 'dns', 'purpose']), REGISTERS.networks.description)
    + annexBlock(2, 'annex-contacts', 'Contacts & contracts', registerTable(REGISTERS.contacts, data.contacts, ['company', 'scope', 'name', 'phone', 'email', 'contract_ref', 'renewal']), REGISTERS.contacts.description)
    + annexBlock(3, 'annex-media', 'Media index', mediaRows, 'Videos, diagrams and documents. They can be played or downloaded from the online encyclopedia.')
    + annexBlock(4, 'annex-checklist', 'Handover checklist', check)
    + annexBlock(5, 'annex-signoff', 'Handover acknowledgment', signoff);
}
