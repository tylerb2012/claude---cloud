/**
 * Publisher's link and copy rules. Pure functions, no network: unit-tested in tests/affiliate.test.ts.
 *
 * A program in config.json is either
 *   kind "amazon":   your Associates tag goes on an amazon.com search link (search links are allowed by Associates)
 *   kind "template": paste the tracking link your network gives you, with {url} where the product page goes
 *                    (Impact, Rakuten, CJ and ShareASale deep-link tools all produce one)
 * With no tag/template set, the link is left untagged and the desk flags it "needs ID".
 */

/** Builds the outbound link for one offer. Returns { href, tagged }. */
export function buildLink(offer, programs) {
  const p = programs[offer.program];
  if (!p) return { href: offer.url, tagged: false };
  if (p.kind === 'amazon') {
    const base = offer.url || `https://www.amazon.com/s?k=${encodeURIComponent(offer.query)}`;
    if (!p.tag) return { href: base, tagged: false };
    const u = new URL(base);
    u.searchParams.set('tag', p.tag);
    return { href: u.toString(), tagged: true };
  }
  if (p.kind === 'template' && p.template && p.template.includes('{url}')) {
    return { href: p.template.replace('{url}', encodeURIComponent(offer.url)), tagged: true };
  }
  return { href: offer.url, tagged: false };
}

/**
 * Phrases the Compliance agent never lets through. The desk has not handled these products, so it can't
 * claim to have tested them, and prices in copy go stale (Amazon's agreement bans showing stale prices).
 */
const RULES = [
  [/\b(i|we)(['’]ve| have)? (tested|tried|used|owned|reviewed)\b/i, 'claims hands-on use the desk never had'],
  [/\bhands[- ]on\b/i, 'claims hands-on use the desk never had'],
  [/\bin (my|our) experience\b/i, 'claims personal experience'],
  [/[$£€]\s?\d/, 'states a price (prices change; link out instead)'],
  [/\b\d{1,2}% off\b/i, 'states a discount that may have ended'],
  [/\b(lowest|best) price( ever)?\b/i, 'price claim the desk cannot check'],
  [/\bguarantee(d)?\b/i, 'makes a guarantee'],
  [/\b(cures?|treats?|heals?|clinically proven)\b/i, 'health claim'],
  [/\b(only \d+ left|selling out|ends tonight|last chance)\b/i, 'false urgency'],
];

/** Returns a list of problems in a piece of copy. An empty list means it can publish. */
export function lintCopy(text) {
  const issues = [];
  for (const [re, why] of RULES) {
    const m = String(text).match(re);
    if (m) issues.push(`"${m[0]}": ${why}`);
  }
  return issues;
}

/** Lints every text field of a pick's copy. */
export function lintPick(pick) {
  const c = pick.copy ?? {};
  return [c.headline, c.why, c.whoFor, c.checkFirst].flatMap((t) => (t ? lintCopy(t) : []));
}

/**
 * Ranks picks: how fast interest is rising (search growth %, capped at 400) times what a sale pays
 * (best known commission rate among the pick's offers; unknown rates count as 3%).
 */
export function score(pick) {
  const growth = Math.min(400, Math.max(0, pick.signal?.growthPct ?? 50));
  const rates = (pick.offers ?? []).map((o) => o.ratePct).filter((r) => Number.isFinite(r));
  const rate = rates.length ? Math.max(...rates) : 3;
  return Math.round((growth / 4) * (rate / 4) * 10) / 10;
}

/** What the Publisher does with a pick: publish, publish with untagged links, or hold it back. */
export function status(pick, programs) {
  if (lintPick(pick).length || pick.compliance?.ok === false) return 'blocked';
  const links = (pick.offers ?? []).map((o) => buildLink(o, programs));
  if (!links.length) return 'blocked';
  return links.some((l) => l.tagged) ? 'earning' : 'needs ID';
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
