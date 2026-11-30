/**
 * Publisher agent: turns affiliate/data/picks.json into two pages.
 *   public/picks/index.html   the public page shoppers see (FTC disclosure at the top, tagged links)
 *   public/affiliate-desk.html  the desk: what each agent did, every pick's status, which IDs are missing
 * Picks that fail the copy rules are left off the public page. Deterministic: no network, no model.
 *
 * Usage: node affiliate/build-site.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { buildLink, esc, lintPick, score, status } from './links.mjs';

const root = new URL('..', import.meta.url).pathname;
const config = JSON.parse(readFileSync(`${root}affiliate/config.json`, 'utf8'));
const data = JSON.parse(readFileSync(`${root}affiliate/data/picks.json`, 'utf8'));
const { programs } = config;

const picks = data.picks
  .map((p) => ({ ...p, score: score(p), status: status(p, programs), issues: lintPick(p) }))
  .sort((a, b) => b.score - a.score);
const live = picks.filter((p) => p.status !== 'blocked');

const DISCLOSURE =
  'This page has affiliate links. If you buy through them, we may earn a commission at no extra cost to you. ' +
  'We pick products by what people are searching for, not by what pays most. We have not tested these products ourselves.';

const TOKENS = `
:root{--bg:#f7f6f2;--card:#fff;--ink:#1d1d1b;--muted:#66645e;--line:#e4e1d8;--accent:#1f6f5c;--accent-ink:#fff;--warn:#9a5b00;--warn-bg:#fff4e0;--bad:#a8322d;--bad-bg:#fde9e7;--good:#1f6f5c;--good-bg:#e3f3ee}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#151513;--card:#1f1f1c;--ink:#efede6;--muted:#a3a096;--line:#33322d;--accent:#5cc3a7;--accent-ink:#0f1f1a;--warn:#f0b35a;--warn-bg:#3a2a10;--bad:#f08a84;--bad-bg:#3d1b19;--good:#5cc3a7;--good-bg:#173229}}
:root[data-theme="dark"]{--bg:#151513;--card:#1f1f1c;--ink:#efede6;--muted:#a3a096;--line:#33322d;--accent:#5cc3a7;--accent-ink:#0f1f1a;--warn:#f0b35a;--warn-bg:#3a2a10;--bad:#f08a84;--bad-bg:#3d1b19;--good:#5cc3a7;--good-bg:#173229}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:1.7rem;line-height:1.2;margin:0 0 4px}
h2{font-size:1.15rem;margin:0 0 6px}
a{color:var(--accent)}
.muted{color:var(--muted)}
.small{font-size:.85rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:12px 0}
.disclosure{background:var(--warn-bg);color:var(--ink);border-radius:10px;padding:12px 14px;font-size:.9rem;margin:16px 0}
.chip{display:inline-block;font-size:.75rem;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted);margin-right:6px}
.btn{display:inline-block;background:var(--accent);color:var(--accent-ink);text-decoration:none;padding:8px 14px;border-radius:8px;font-weight:600;margin:6px 8px 0 0;font-size:.9rem}
.s-earning{background:var(--good-bg);color:var(--good);border-color:transparent}
.s-needs{background:var(--warn-bg);color:var(--warn);border-color:transparent}
.s-blocked{background:var(--bad-bg);color:var(--bad);border-color:transparent}
table{width:100%;border-collapse:collapse;font-size:.9rem}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}
.scroll{overflow-x:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}
.grid .card{margin:0}
dl{margin:8px 0 0}dt{font-weight:600;font-size:.85rem;color:var(--muted)}dd{margin:0 0 8px}
`;

function page(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${TOKENS}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

function offerButtons(p) {
  return p.offers
    .map((o) => {
      const { href } = buildLink(o, programs);
      const name = programs[o.program]?.name.replace(/ (affiliate program|Associates)$/, '') ?? o.program;
      return `<a class="btn" href="${esc(href)}" rel="sponsored noopener" target="_blank">Shop at ${esc(name)}</a>`;
    })
    .join('');
}

// ---- public page ----
const publicBody = `
<h1>${esc(config.siteName)}: what people are searching for</h1>
<p class="muted">Updated ${esc(data.runAt)} · ${esc(data.season)}</p>
<div class="disclosure">${esc(DISCLOSURE)}</div>
${live
  .map(
    (p, i) => `
<section class="card" id="${esc(p.id)}">
  <span class="chip">#${i + 1}</span><span class="chip">${esc(p.category)}</span>
  <h2>${esc(p.copy.headline)}</h2>
  <p class="muted small">${esc(p.name)}</p>
  <p>${esc(p.copy.why)} <a class="small" href="${esc(p.signal.sourceUrl)}" rel="noopener" target="_blank">Source</a></p>
  <dl><dt>Good for</dt><dd>${esc(p.copy.whoFor)}</dd><dt>Check before you buy</dt><dd>${esc(p.copy.checkFirst)}</dd></dl>
  ${offerButtons(p)}
  <p class="muted small">Check the current price on the retailer's site.</p>
</section>`,
  )
  .join('')}
<p class="muted small">${esc(DISCLOSURE)} As an Amazon Associate we earn from qualifying purchases.</p>
`;

// ---- desk page ----
const AGENTS = [
  ['scout', 'Trend Scout', 'Searches the web for products whose interest is rising fastest right now, with evidence and a source for each.'],
  ['matcher', 'Program Matcher', 'Finds which affiliate programs sell each product and what they pay. Leaves a rate blank unless the program itself states it.'],
  ['writer', 'Copywriter', 'Writes short, honest copy: why it is trending, who it suits, what to check. No prices, no fake reviews.'],
  ['compliance', 'Compliance Officer', 'Blocks copy that claims hands-on use, states prices or discounts, makes health claims or invents urgency. Adds the FTC disclosure.'],
  ['publisher', 'Publisher', 'Tags every link with your affiliate IDs, ranks picks by trend × commission, and builds the public page.'],
];
const counts = { earning: 0, 'needs ID': 0, blocked: 0 };
picks.forEach((p) => counts[p.status]++);
const usedPrograms = [...new Set(picks.flatMap((p) => p.offers.map((o) => o.program)))];
const missing = usedPrograms.filter((k) => {
  const p = programs[k];
  return p && !(p.kind === 'amazon' ? p.tag : p.template?.includes('{url}'));
});
const cls = (s) => (s === 'earning' ? 's-earning' : s === 'blocked' ? 's-blocked' : 's-needs');

const deskBody = `
<h1>Affiliate Desk</h1>
<p class="muted">Last run ${esc(data.runAt)} · ${esc(data.season)}<br><span class="small">${esc(data.ranBy)}</span></p>
<p><span class="chip s-earning">${counts.earning} earning</span><span class="chip s-needs">${counts['needs ID']} needs ID</span><span class="chip s-blocked">${counts.blocked} blocked</span> · <a href="picks/">Open the public page</a></p>
${
  missing.length
    ? `<div class="disclosure"><strong>No commission yet on ${missing.length} program${missing.length > 1 ? 's' : ''}.</strong> Join each one, then put your ID in <code>affiliate/config.json</code> and rebuild. Joining is something only you can do: programs need your name, tax details and a payout account.
<ul>${missing.map((k) => `<li><a href="${esc(programs[k].signup)}" target="_blank" rel="noopener">${esc(programs[k].name)}</a>: ${programs[k].kind === 'amazon' ? 'your Associates tag (like <code>yourname-20</code>)' : 'a deep-link template with <code>{url}</code> in it'}</li>`).join('')}</ul></div>`
    : ''
}
<h2>Agents</h2>
<div class="grid">
${AGENTS.map(
  ([k, name, job]) => `<div class="card"><h2>${esc(name)}</h2><p class="small muted">${esc(job)}</p>${data.log
    .filter((l) => l.agent === k)
    .map((l) => `<p class="small">${esc(l.text)}</p>`)
    .join('')}</div>`,
).join('')}
</div>
<h2 style="margin-top:24px">Picks</h2>
<div class="card scroll"><table>
<thead><tr><th>#</th><th>Product</th><th>Signal</th><th>Programs</th><th>Score</th><th>Status</th></tr></thead>
<tbody>
${picks
  .map(
    (p, i) => `<tr><td>${i + 1}</td><td>${esc(p.name)}<br><span class="muted small">${esc(p.category)}</span></td><td class="small">${esc(p.signal.note)}<br><a href="${esc(p.signal.sourceUrl)}" target="_blank" rel="noopener">${esc(p.signal.source)}</a></td><td class="small">${p.offers
      .map((o) => `${esc(programs[o.program]?.name ?? o.program)}: ${o.ratePct != null ? `${o.ratePct}%` : esc(o.rateNote)}`)
      .join('<br>')}</td><td>${p.score}</td><td><span class="chip ${cls(p.status)}">${esc(p.status)}</span>${p.issues.map((x) => `<br><span class="small">${esc(x)}</span>`).join('')}</td></tr>`,
  )
  .join('')}
</tbody></table></div>
<p class="muted small">Score = search growth (capped at 400%) × best known commission rate (3% if unknown), scaled. Rates are only filled in where the program's own page states them.</p>
`;

mkdirSync(`${root}public/picks`, { recursive: true });
writeFileSync(`${root}public/picks/index.html`, page(`${config.siteName}`, publicBody));
writeFileSync(`${root}public/affiliate-desk.html`, page('Affiliate Desk', deskBody));
console.log(`wrote public/picks/index.html (${live.length} picks) and public/affiliate-desk.html`);
console.log(`status: ${counts.earning} earning, ${counts['needs ID']} needs ID, ${counts.blocked} blocked`);
