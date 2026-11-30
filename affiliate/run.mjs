/**
 * Affiliate Desk run: four Claude agents, then the Publisher.
 *
 *   1. Trend Scout        web search -> products whose interest is rising now, each with evidence and a source
 *   2. Program Matcher    web search -> which affiliate programs in config.json sell each product, and stated rates
 *   3. Copywriter         short honest copy per pick (no prices, no claims of testing)
 *   4. Compliance Officer reviews the copy; the fixed rules in links.mjs run on top and always win
 *   5. Publisher          node affiliate/build-site.mjs (tags links, ranks, writes the pages)
 *
 * Writes affiliate/data/picks.json, then builds the pages.
 * Needs ANTHROPIC_API_KEY (or an `ant auth login` profile). Usage: npm run affiliate [-- --picks 12]
 */
import Anthropic from '@anthropic-ai/sdk';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { lintPick } from './links.mjs';

const root = new URL('..', import.meta.url).pathname;
const config = JSON.parse(readFileSync(`${root}affiliate/config.json`, 'utf8'));
const argIdx = process.argv.indexOf('--picks');
const N = argIdx > 0 ? Number(process.argv[argIdx + 1]) : config.picksPerRun;
const today = new Date().toISOString().slice(0, 10);
const MODEL = 'claude-opus-5-5';
const client = new Anthropic();
const log = [];
const note = (agent, text) => {
  log.push({ agent, text });
  console.log(`[${agent}] ${text}`);
};

/** One request, with refusal fallback on. Streams so long searches don't time out. */
async function call(params) {
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 32000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    ...params,
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === 'refusal') throw new Error(`model declined: ${msg.stop_details?.explanation ?? 'no reason given'}`);
  return msg;
}

const text = (msg) => msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');

/** Researches with web search (resuming pause_turn), then returns the findings as text. */
async function research(system, prompt, maxSearches) {
  const tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: maxSearches }];
  const messages = [{ role: 'user', content: prompt }];
  let msg;
  for (let i = 0; i < 5; i++) {
    msg = await call({ system, messages, tools, output_config: { effort: 'high' } });
    if (msg.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: msg.content });
  }
  return text(msg);
}

/** Turns text into JSON that matches the schema (structured outputs). */
async function extract(instructions, input, schema) {
  const msg = await call({
    messages: [{ role: 'user', content: `${instructions}\n\n<input>\n${input}\n</input>` }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
  });
  return JSON.parse(text(msg));
}

const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string' };
const num = { type: 'number' };
const nullableNum = { type: ['number', 'null'] };

// ---------- 1. Trend Scout ----------
const SCOUT = `You are the Trend Scout on an affiliate marketing desk. Today is ${today}. Your job: find physical consumer products whose shopper interest is rising fastest right now.
Good evidence: published search-growth figures (Google Trends, Google Shopping lists), retailer bestseller and movers lists, sales data from Adobe or NRF, strong social buzz reported by a news outlet. Same-day "deal roundups" list discounts, not demand, so treat them as weak evidence.
Prefer specific products or tight product types a shopper could search for. Use only sources from the last few months and say how old each is. Never invent a figure: if a source gives no growth number, say so.`;

const scoutText = await research(
  SCOUT,
  `Season: ${config.season}. Find the ${N + 4} hottest products right now. For each: the product, its category, the evidence (with any growth %), the source name and URL, and the date of the source.`,
  12,
);
const scouted = await extract(
  `Turn these findings into a list of the ${N} products with the strongest evidence of rising demand. growthPct is the published growth figure, or null if none was given. id is a short kebab-case slug.`,
  scoutText,
  obj({
    picks: {
      type: 'array',
      items: obj({ id: str, name: str, category: str, growthPct: nullableNum, note: str, source: str, sourceUrl: str }),
    },
  }),
);
note('scout', `Found ${scouted.picks.length} trending products.`);

// ---------- 2. Program Matcher ----------
const programList = Object.entries(config.programs)
  .map(([k, p]) => `- ${k}: ${p.name}`)
  .join('\n');
const matchText = await research(
  `You are the Program Matcher on an affiliate desk. For each product, decide which of these affiliate programs sell it:\n${programList}\nFind each program's commission rate for that product's category on the program's own pages. If you can't find the program's own statement of the rate, say "unconfirmed". Never estimate a rate.`,
  `Products:\n${scouted.picks.map((p) => `- ${p.id}: ${p.name} (${p.category})`).join('\n')}\n\nFor each product give: program key, a search or product URL on that retailer's site (for amazon, a search phrase instead), and the confirmed rate or "unconfirmed".`,
  10,
);
const matched = await extract(
  `Turn this into offers per product id. program must be one of: ${Object.keys(config.programs).join(', ')}. For amazon, set query and leave url empty; for others set url and leave query empty. ratePct is the confirmed rate number, or null if unconfirmed.`,
  matchText,
  obj({
    products: {
      type: 'array',
      items: obj({
        id: str,
        offers: { type: 'array', items: obj({ program: { type: 'string', enum: Object.keys(config.programs) }, url: str, query: str, ratePct: nullableNum, rateNote: str }) },
      }),
    },
  }),
);
note('matcher', `Matched programs for ${matched.products.length} products.`);

// ---------- 3. Copywriter ----------
const WRITER = `You are the Copywriter on an affiliate desk. Write short, plain, honest copy for a gift picks page.
The desk has NOT handled these products: never say or imply you tested, tried or used them. Never state a price or a discount (they change). No health claims, no guarantees, no urgency ("selling out", "last chance").
Base "why" only on the evidence given. "checkFirst" tells the shopper what to compare or check before buying.`;
const written = await extract(
  `${WRITER}\n\nFor each product write: headline (under 8 words), why (one sentence, from the evidence), whoFor (one or two sentences), checkFirst (one sentence).`,
  JSON.stringify(scouted.picks),
  obj({ copy: { type: 'array', items: obj({ id: str, headline: str, why: str, whoFor: str, checkFirst: str }) } }),
);
note('writer', `Wrote copy for ${written.copy.length} picks.`);

// ---------- 4. Compliance Officer ----------
const reviewed = await extract(
  `You are the Compliance Officer on an affiliate desk (US FTC endorsement rules, Amazon Associates rules). Review each piece of copy. ok=false if it implies hands-on testing, states or implies a price or discount, makes a health or safety claim, invents urgency, or says something the evidence does not support. Give the reason in notes.`,
  JSON.stringify({ evidence: scouted.picks, copy: written.copy }),
  obj({ reviews: { type: 'array', items: obj({ id: str, ok: { type: 'boolean' }, notes: str }) } }),
);

// ---------- assemble ----------
const byId = (arr) => Object.fromEntries(arr.map((x) => [x.id, x]));
const offers = byId(matched.products);
const copy = byId(written.copy);
const reviews = byId(reviewed.reviews);
const picks = scouted.picks.map((s) => {
  const { id, name, category, growthPct, note: n, source, sourceUrl } = s;
  const c = copy[id] ?? {};
  return {
    id,
    name,
    category,
    signal: { growthPct, note: n, source, sourceUrl },
    offers: (offers[id]?.offers ?? []).map((o) => ({ ...o, url: o.url || undefined, query: o.query || undefined })),
    copy: { headline: c.headline, why: c.why, whoFor: c.whoFor, checkFirst: c.checkFirst },
    compliance: reviews[id] ?? { ok: false, notes: 'not reviewed' },
  };
});
const blocked = picks.filter((p) => lintPick(p).length || !p.compliance.ok);
note('compliance', `Reviewed ${picks.length} picks; blocked ${blocked.length}.${blocked.length ? ' ' + blocked.map((p) => `${p.name}: ${p.compliance.notes || lintPick(p).join('; ')}`).join(' | ') : ''}`);
note('publisher', 'Building pages.');

writeFileSync(
  `${root}affiliate/data/picks.json`,
  JSON.stringify({ runAt: today, season: config.season, ranBy: `npm run affiliate (${MODEL})`, log, picks }, null, 2) + '\n',
);
execFileSync('node', [`${root}affiliate/build-site.mjs`], { stdio: 'inherit' });
