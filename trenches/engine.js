/**
 * Trench Radar engine: rug sweep, entry rules, paper positions and the rejected-token
 * scoreboard for brand-new Solana tokens. Paper only. Pure functions (no DOM, no network)
 * so the page can inline them and tests can import them.
 */

export const TRENCH_DEFAULTS = {
  startBalance: 1000,
  buyUsd: 25,
  /** Entry window: only tokens younger than this. */
  maxAgeMin: 30,
  minLiqUsd: 5000,
  maxLiqUsd: 500000,
  minBuys5m: 8,
  minBuyers5m: 6,
  /** 5-minute price change must be at least this (momentum), e.g. 0.05 = +5%. */
  minChg5m: 0.05,
  /** Fail the sweep when fully diluted value is this many times the pool liquidity. */
  maxFdvToLiq: 25,
  /** Fail when the top 10 holders (excluding the pool) own more than this, if known. */
  maxTop10: 0.35,
  /** Fail when RugCheck's normalised risk score is above this (0 best .. 100 worst), if known. */
  maxRugScore: 60,
  /** Warn when GeckoTerminal's trust score is below this. */
  minGtScore: 10,
  /** Fail when sells outnumber buys by this ratio in the last 5 minutes. */
  maxSellRatio: 1.5,
  /** Buy tokens with a "caution" verdict too (warnings or unknowns but no failures). */
  allowCaution: false,
  maxWarnings: 1,
  tp1: 0.5,
  tp2: 1.5,
  stop: 0.3,
  trail: 0.25,
  /** Profit lock: once a trade is in profit, sell if price falls this far below its high. 0 = off. */
  lockTrail: 0.1,
  maxHoldMin: 45,
  /** Fees per side: DEX fee + priority/Jito tip, roughly. */
  feePct: 0.01,
  /** Slippage = base + impact × (trade size / liquidity). */
  baseSlippage: 0.005,
  impactK: 2,
  /** A drop this big between two looks, or liquidity collapsing below this share, counts as a rug. */
  rugDrop: 0.8,
  rugLiqShare: 0.2,
  /** Watch rejected tokens this long to see what the sweep dodged or missed. */
  watchMin: 60,
  maxOpen: 5,
  /** Sizer: never buy more than this slippage allows, and size caution tokens down. */
  maxSlippage: 0.05,
  cautionSize: 0.5,
  minBuyUsd: 5,
  /** Rug Alarm: bail when a held token sees at least this many sells, this many times its buys, in 5 minutes. */
  alarmSells: 15,
  alarmRatio: 3,
};

/** Normalises a GeckoTerminal pool object (with included base_token) into a token record. */
export function parsePool(p, nowMs = Date.now()) {
  const a = p.attributes || {};
  const rel = p.relationships || {};
  const mint = String((rel.base_token && rel.base_token.data && rel.base_token.data.id) || '').replace(/^solana_/, '');
  const m5 = (a.transactions && a.transactions.m5) || {};
  const num = (x) => (x === null || x === undefined || x === '' ? null : Number(x));
  const created = Date.parse(a.pool_created_at || '') || nowMs;
  const name = String(a.name || '?');
  return {
    pool: a.address,
    mint,
    symbol: name.split('/')[0].trim().slice(0, 14),
    name,
    dex: (rel.dex && rel.dex.data && rel.dex.data.id) || 'unknown',
    createdMs: created,
    ageMin: Math.max(0, (nowMs - created) / 60000),
    price: num(a.base_token_price_usd),
    fdv: num(a.fdv_usd),
    liq: num(a.reserve_in_usd),
    buys5m: m5.buys || 0,
    sells5m: m5.sells || 0,
    buyers5m: m5.buyers || 0,
    sellers5m: m5.sellers || 0,
    vol5m: num(a.volume_usd && a.volume_usd.m5) || 0,
    chg5m: (num(a.price_change_percentage && a.price_change_percentage.m5) || 0) / 100,
  };
}

/**
 * Rug sweep. `facts` carries whatever we could learn about the token:
 * { mintAuthority, freezeAuthority (true = still enabled, false = revoked, null = unknown),
 *   top10 (share or null), rugScore (0-100 or null), rugRisks ([{name, level}] or null),
 *   gtScore (or null), copycats (how many other live tokens share the ticker) }.
 * Returns { checks: [{ id, label, status: 'pass'|'warn'|'fail'|'unknown', detail }], verdict, fails, warns, unknowns }.
 */
export function sweep(t, facts = {}, cfg = TRENCH_DEFAULTS, skip = new Set()) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  /** @type {{ id: string, label: string, status: string, detail: string }[]} */
  const checks = [];
  const add = (id, label, status, detail) => { if (!skip.has(id)) checks.push({ id, label, status, detail }); };
  const bool = (v, yes, no) => (v === null || v === undefined ? 'unknown' : v ? yes : no);

  add('mint', 'Mint authority revoked', bool(facts.mintAuthority, 'fail', 'pass'),
    facts.mintAuthority ? 'Creator can still print more tokens' : facts.mintAuthority === false ? 'Nobody can print more' : 'Not known yet');
  add('freeze', 'Freeze authority revoked', bool(facts.freezeAuthority, 'fail', 'pass'),
    facts.freezeAuthority ? 'Creator can freeze your tokens so you can’t sell' : facts.freezeAuthority === false ? 'Nobody can freeze wallets' : 'Not known yet');
  add('liq', 'Enough liquidity', t.liq == null ? 'unknown' : t.liq >= c.minLiqUsd ? 'pass' : 'fail',
    t.liq == null ? 'Not known' : `$${Math.round(t.liq).toLocaleString('en-US')} in the pool`);
  const ratio = t.fdv && t.liq ? t.fdv / t.liq : null;
  add('fdv', 'Valuation backed by liquidity', ratio == null ? 'unknown' : ratio <= c.maxFdvToLiq ? 'pass' : 'fail',
    ratio == null ? 'Not known' : `Valuation is ${ratio.toFixed(1)}× the pool`);
  const sellRatio = t.buys5m ? t.sells5m / t.buys5m : t.sells5m ? Infinity : 0;
  add('sells', 'No sell-off underway', sellRatio > c.maxSellRatio ? 'fail' : sellRatio > 1 ? 'warn' : 'pass',
    `${t.buys5m} buys / ${t.sells5m} sells in 5 min`);
  add('holders', 'Supply not concentrated', facts.top10 == null ? 'unknown' : facts.top10 <= c.maxTop10 ? 'pass' : 'fail',
    facts.top10 == null ? 'Holder data not available yet' : `Top 10 wallets hold ${(facts.top10 * 100).toFixed(0)}%`);
  const danger = (facts.rugRisks || []).filter((r) => String(r.level).toLowerCase() === 'danger');
  add('rugcheck', 'RugCheck report', facts.rugScore == null && !facts.rugRisks ? 'unknown'
    : danger.length || (facts.rugScore != null && facts.rugScore > c.maxRugScore) ? 'fail' : 'pass',
    facts.rugScore == null && !facts.rugRisks ? 'No report yet' : danger.length ? danger.map((r) => r.name).join(', ') : `Risk score ${facts.rugScore ?? 0}`);
  add('gt', 'GeckoTerminal trust', facts.gtScore == null ? 'unknown' : facts.gtScore >= c.minGtScore ? 'pass' : 'warn',
    facts.gtScore == null ? 'Not known' : `Score ${facts.gtScore.toFixed(0)}/100`);
  // Bidi overrides and zero-width characters make a name display as something it isn't
  // (U+202E turns "TERCES" into "SECRET"). No honest token needs them.
  const hidden = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/.test(`${t.symbol || ''}${t.name || ''}`);
  add('name', 'Honest name', hidden ? 'fail' : 'pass', hidden ? 'Name hides characters to display as something else' : 'No hidden characters');
  add('copycat', 'Original ticker', (facts.copycats || 0) > 0 ? 'warn' : 'pass',
    facts.copycats ? `${facts.copycats} other new token${facts.copycats > 1 ? 's' : ''} use $${t.symbol}` : 'No copies seen');

  const fails = checks.filter((x) => x.status === 'fail').length;
  const warns = checks.filter((x) => x.status === 'warn').length;
  const unknowns = checks.filter((x) => x.status === 'unknown').length;
  const verdict = fails || warns > c.maxWarnings ? 'fail' : warns || unknowns > 2 ? 'caution' : 'pass';
  return { checks, verdict, fails, warns, unknowns };
}

/** Entry rules: early, enough momentum, sweep good enough. Returns { buy, reason }. */
export function entryDecision(t, sw, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  /** @type {Record<string, string>} */
  const PROBLEM = { mint: 'creator can still mint', freeze: 'creator can freeze wallets', liq: 'liquidity too thin', fdv: 'valuation not backed by liquidity', sells: 'sell-off underway', holders: 'supply concentrated', rugcheck: 'RugCheck danger flag', gt: 'low trust score', copycat: 'copycat ticker', name: 'name uses hidden characters' };
  if (sw.verdict === 'fail') return { buy: false, reason: `rug sweep: ${sw.checks.filter((x) => x.status === 'fail').map((x) => PROBLEM[x.id] || x.label.toLowerCase()).join(', ') || 'too many warnings'}` };
  if (sw.verdict === 'caution' && !c.allowCaution) return { buy: false, reason: 'rug sweep: caution' };
  if (t.ageMin > c.maxAgeMin) return { buy: false, reason: `too old (${t.ageMin.toFixed(0)} min)` };
  if (t.liq != null && t.liq > c.maxLiqUsd) return { buy: false, reason: 'already big' };
  if (t.buys5m < c.minBuys5m) return { buy: false, reason: `only ${t.buys5m} buys in 5 min` };
  if (t.buyers5m < c.minBuyers5m) return { buy: false, reason: `only ${t.buyers5m} buyers in 5 min` };
  if (t.chg5m < c.minChg5m) return { buy: false, reason: `no momentum (${(t.chg5m * 100).toFixed(0)}% in 5 min)` };
  if (!t.price) return { buy: false, reason: 'no price' };
  return { buy: true, reason: 'early, momentum, sweep passed' };
}

/** Slippage for a trade of `usd` into a pool with `liq` dollars. */
export function slippage(usd, liq, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  return Math.min(0.95, c.baseSlippage + c.impactK * (usd / Math.max(1, liq || 1)));
}

/** Paper buy: pays the fee, gets filled worse than the quoted price. */
export function openPosition(t, usd, nowMs, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  const slip = slippage(usd, t.liq, c);
  const fill = t.price * (1 + slip);
  const units = (usd * (1 - c.feePct)) / fill;
  return {
    mint: t.mint, pool: t.pool, symbol: t.symbol, dex: t.dex,
    openedMs: nowMs, cost: usd, units, unitsOpen: units, entry: fill, quoted: t.price,
    entryLiq: t.liq, last: t.price, lastLiq: t.liq, high: t.price,
    stop: fill * (1 - c.stop), tp1Done: false, realized: 0, exits: [], history: [[nowMs, t.price]],
    status: 'open', reason: null,
  };
}

function sellUnits(p, units, price, liq, kind, nowMs, c) {
  const gross = units * price;
  const slip = kind === 'rug' ? Math.min(0.95, 0.3 + slippage(gross, liq, c)) : slippage(gross, liq, c);
  const proceeds = Math.max(0, gross * (1 - slip) * (1 - c.feePct));
  p.unitsOpen -= units;
  p.realized += proceeds;
  p.exits.push({ kind, price, units, proceeds, ms: nowMs });
}

/**
 * Feeds a new price/liquidity observation to an open position and applies exits:
 * rug detection, stop, take-profit 1 (half), take-profit 2, trailing stop, max hold.
 * Mutates and returns the position.
 */
export function updatePosition(p, price, liq, nowMs, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  if (p.status !== 'open' || price == null) return p;
  const prev = p.last;
  p.history.push([nowMs, price]);
  if (p.history.length > 240) p.history.shift();
  const close = (kind, reason) => {
    sellUnits(p, p.unitsOpen, price, liq, kind, nowMs, c);
    p.status = 'closed';
    p.reason = reason;
    p.closedMs = nowMs;
  };
  const rugged = (prev && price <= prev * (1 - c.rugDrop)) || (p.entryLiq && liq != null && liq < p.entryLiq * c.rugLiqShare);
  p.last = price;
  p.lastLiq = liq;
  if (rugged) {
    close('rug', 'rugged');
    return p;
  }
  p.high = Math.max(p.high, price);
  // Profit lock: once the high is above entry, keep the stop 10% (lockTrail) under the high.
  if (c.lockTrail > 0 && p.high > p.entry) {
    const lock = p.high * (1 - c.lockTrail);
    if (lock > p.stop) { p.stop = lock; p.locked = true; }
  }
  if (price <= p.stop) {
    if (p.locked) close('lock', price >= p.entry ? 'profit lock' : 'profit lock (gain gone)');
    else close(p.tp1Done ? 'trail' : 'stop', p.tp1Done ? 'trailing stop' : 'stop-loss');
    return p;
  }
  if (!p.tp1Done && price >= p.entry * (1 + c.tp1)) {
    sellUnits(p, p.unitsOpen / 2, price, liq, 'tp1', nowMs, c);
    p.tp1Done = true;
    p.stop = Math.max(p.stop, p.entry); // breakeven on the rest
  }
  if (p.tp1Done && price >= p.entry * (1 + c.tp2)) {
    close('tp2', 'take-profit 2');
    return p;
  }
  if (p.tp1Done) {
    const t = p.high * (1 - c.trail);
    if (t > p.stop) { p.stop = t; p.locked = false; }
  }
  if (nowMs - p.openedMs >= c.maxHoldMin * 60000) close('time', 'time limit');
  return p;
}

/** Current value of what is still held, after estimated exit costs. */
export function markToMarket(p, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  if (p.status !== 'open') return p.realized;
  const gross = p.unitsOpen * p.last;
  return p.realized + gross * (1 - slippage(gross, p.lastLiq, c)) * (1 - c.feePct);
}

/** Starts watching a token we did not buy, to learn what the sweep dodged or missed. */
export function watchToken(t, reason, nowMs) {
  return { mint: t.mint, pool: t.pool, symbol: t.symbol, ref: t.price, min: t.price, max: t.price, startMs: nowMs, reason, sweepFailed: reason.startsWith('rug sweep'), outcome: null };
}

/** Updates a watched token. Outcome after watchMin: 'rugged' (−80%), 'runner' (2×+) or 'nothing'. */
export function updateWatch(w, price, nowMs, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  if (w.outcome || price == null || !w.ref) return w;
  w.min = Math.min(w.min, price);
  w.max = Math.max(w.max, price);
  if (w.min <= w.ref * 0.2) w.outcome = 'rugged';
  else if (nowMs - w.startMs >= c.watchMin * 60000) w.outcome = w.max >= w.ref * 2 ? 'runner' : 'nothing';
  return w;
}

/** Scoreboard over closed positions and finished watches. */
export function scoreboard(closed, watches) {
  const pnl = closed.map((p) => p.realized - p.cost);
  const done = watches.filter((w) => w.outcome);
  const swept = done.filter((w) => w.sweepFailed);
  return {
    trades: closed.length,
    wins: pnl.filter((x) => x > 0).length,
    pnl: pnl.reduce((a, b) => a + b, 0),
    avg: pnl.length ? pnl.reduce((a, b) => a + b, 0) / pnl.length : 0,
    boughtThenRugged: closed.filter((p) => p.reason === 'rugged').length,
    rugsDodged: swept.filter((w) => w.outcome === 'rugged').length,
    runnersMissedBySweep: swept.filter((w) => w.outcome === 'runner').length,
    sweptRejected: swept.length,
    otherRejectedRugged: done.filter((w) => !w.sweepFailed && w.outcome === 'rugged').length,
  };
}

/* ------------------------------------------------------------------ */
/* Agents: each owns one job. Only the Executor trades (on paper).      */
/* ------------------------------------------------------------------ */

export const TRENCH_AGENTS = [
  { id: 'scout', name: 'Scout', icon: '🛰', team: 'Find',
    job: 'Pulls brand-new Solana pools and hands each new token to the crew.' },
  { id: 'authority', name: 'Authority Check', icon: '🔐', team: 'Check', checks: ['mint', 'freeze'],
    job: 'Makes sure the creator can no longer print more tokens or freeze holders’ wallets.' },
  { id: 'liquidity', name: 'Liquidity Guard', icon: '💧', team: 'Check', checks: ['liq', 'fdv'],
    job: 'Rejects pools too thin to exit, and valuations that liquidity can’t back.' },
  { id: 'holders', name: 'Holder Scan', icon: '🐋', team: 'Check', checks: ['holders'], switchable: true,
    job: 'Flags tokens where the top 10 wallets own too much of the supply.' },
  { id: 'rugcheck', name: 'RugCheck Agent', icon: '🧪', team: 'Check', checks: ['rugcheck'], switchable: true,
    job: 'Reads RugCheck.xyz’s report and fails any danger-level risk.' },
  { id: 'reputation', name: 'Reputation', icon: '⭐', team: 'Check', checks: ['gt'], switchable: true,
    job: 'Warns when GeckoTerminal’s trust score is low.' },
  { id: 'flow', name: 'Flow Watch', icon: '📈', team: 'Check', checks: ['sells'], switchable: true,
    job: 'Watches buys and sells: fails an active sell-off and requires real buyers and momentum before entry.' },
  { id: 'copycat', name: 'Copycat Hunter', icon: '🎭', team: 'Check', checks: ['copycat'], switchable: true,
    job: 'Warns when another new token is using the same ticker.' },
  { id: 'judge', name: 'Risk Judge', icon: '⚖', team: 'Decide',
    job: 'Weighs every checker’s result into pass, caution or fail, then applies the entry rules.' },
  { id: 'sizer', name: 'Sizer', icon: '📐', team: 'Decide', switchable: true,
    job: 'Sizes each buy so slippage stays under the limit, and halves caution tokens.' },
  { id: 'executor', name: 'Executor', icon: '⚡', team: 'Trade',
    job: 'The only agent that trades: places the paper buy (fee and slippage included).' },
  { id: 'exits', name: 'Exit Manager', icon: '🎯', team: 'Trade',
    job: 'Sells half at take-profit 1, the rest at take-profit 2, and runs the stop, profit lock, trailing stop and time limit.' },
  { id: 'alarm', name: 'Rug Alarm', icon: '🚨', team: 'Trade', switchable: true,
    job: 'Watches tokens we hold and sells early when a sell-off starts, before the crash finishes.' },
  { id: 'scribe', name: 'Scribe', icon: '📜', team: 'Log',
    job: 'Logs every trade and keeps the scoreboard of rugs dodged and runners missed.' },
];

/** @type {Record<string, boolean>} */
export const DEFAULT_AGENT_SWITCHES = Object.fromEntries(TRENCH_AGENTS.filter((a) => a.switchable).map((a) => [a.id, true]));

/** Sizer: how much to buy. Returns { usd, why }. */
export function sizeTrade(t, verdict, cfg = TRENCH_DEFAULTS, enabled = true) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  if (!enabled) return { usd: c.buyUsd, why: `flat $${c.buyUsd} (Sizer off)` };
  let usd = c.buyUsd * (verdict === 'caution' ? c.cautionSize : 1);
  // slippage = base + impactK × usd / liq  →  usd ≤ (maxSlippage − base) × liq / impactK
  const cap = t.liq ? Math.max(0, ((c.maxSlippage - c.baseSlippage) * t.liq) / c.impactK) : 0;
  const capped = usd > cap;
  usd = Math.min(usd, cap);
  if (usd < c.minBuyUsd) return { usd: 0, why: `pool too thin: max $${cap.toFixed(0)} keeps slippage under ${(c.maxSlippage * 100).toFixed(0)}%` };
  return {
    usd: Math.floor(usd * 100) / 100,
    why: capped ? `capped at $${usd.toFixed(0)} so slippage stays under ${(c.maxSlippage * 100).toFixed(0)}%`
      : verdict === 'caution' ? `half size ($${usd.toFixed(0)}) for a caution token` : `full size $${usd.toFixed(0)}`,
  };
}

/** Rug Alarm: returns a reason to bail out of a held token, or null. `flow` = { buys5m, sells5m }. */
export function rugAlarm(flow, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  if (!flow) return null;
  const buys = flow.buys5m || 0, sells = flow.sells5m || 0;
  if (sells >= c.alarmSells && sells >= c.alarmRatio * Math.max(1, buys)) return `sell-off: ${sells} sells vs ${buys} buys in 5 min`;
  return null;
}

/** Forces an early exit of an open position (Rug Alarm). Mutates and returns it. */
export function alarmExit(p, price, liq, nowMs, reason, cfg = TRENCH_DEFAULTS) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  if (p.status !== 'open') return p;
  p.last = price;
  p.lastLiq = liq;
  p.history.push([nowMs, price]);
  sellUnits(p, p.unitsOpen, price, liq, 'alarm', nowMs, c);
  p.status = 'closed';
  p.reason = 'rug alarm';
  p.alarm = reason;
  p.closedMs = nowMs;
  return p;
}

/**
 * Runs one token through the crew. Returns every agent's step for the UI, the sweep,
 * the decision and the buy size. ctx = { balance, openCount, copycats }.
 * @param {Record<string, boolean>} [switches]
 */
export function runAgents(t, facts, cfg = TRENCH_DEFAULTS, switches = DEFAULT_AGENT_SWITCHES, ctx = { balance: Infinity, openCount: 0, copycats: 0 }) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  const on = (id) => switches[id] !== false;
  const skip = new Set(TRENCH_AGENTS.filter((a) => a.checks && a.switchable && !on(a.id)).flatMap((a) => a.checks || []));
  /** @type {{ agent: string, text: string, tone: string | null, acted: boolean }[]} */
  const steps = [];
  const step = (agent, text, tone = null, acted = false) => steps.push({ agent, text, tone, acted });
  step('scout', `$${t.symbol} · ${t.ageMin.toFixed(1)} min old on ${t.dex}`, null, true);
  const sw = sweep(t, { ...(facts || {}), copycats: ctx.copycats }, c, skip);
  const toneOf = (st) => (st === 'pass' ? 'ok' : st === 'warn' ? 'warn' : st === 'fail' ? 'bad' : null);
  for (const a of TRENCH_AGENTS.filter((x) => x.checks)) {
    if (a.switchable && !on(a.id)) { step(a.id, 'switched off'); continue; }
    const mine = sw.checks.filter((ch) => (a.checks || []).includes(ch.id));
    const worst = mine.find((x) => x.status === 'fail') || mine.find((x) => x.status === 'warn') || mine.find((x) => x.status === 'unknown') || mine[0];
    if (worst) step(a.id, worst.detail, toneOf(worst.status), worst.status === 'fail' || worst.status === 'warn');
  }
  let decision = entryDecision(t, sw, c);
  if (!on('flow') && /buys in 5 min|buyers in 5 min|no momentum/.test(decision.reason)) {
    // Flow Watch off: the momentum rules don't apply
    decision = entryDecision(t, sw, { ...c, minBuys5m: 0, minBuyers5m: 0, minChg5m: -1 });
  }
  step('judge', `${sw.verdict.toUpperCase()} · ${decision.buy ? 'buy' : decision.reason}`, sw.verdict === 'pass' ? 'ok' : sw.verdict === 'caution' ? 'warn' : 'bad', sw.verdict !== 'pass');
  let usd = 0;
  if (decision.buy) {
    const size = sizeTrade(t, sw.verdict, c, on('sizer'));
    step('sizer', size.why, size.usd ? 'ok' : 'warn', size.usd !== c.buyUsd);
    usd = size.usd;
    if (!usd) decision = { buy: false, reason: size.why };
    else if (ctx.openCount >= c.maxOpen) decision = { buy: false, reason: 'max open positions' };
    else if (ctx.balance < usd) decision = { buy: false, reason: 'not enough paper balance' };
  }
  if (decision.buy) step('executor', `paper-buy $${usd.toFixed(2)} of $${t.symbol}`, 'ok', true);
  return { steps, sweep: sw, decision, usd };
}

/* ------------------------------------------------------------------ */
/* Live data scheduler: shares a per-minute API budget by priority.     */
/* ------------------------------------------------------------------ */

/**
 * Picks the next job to run. Jobs are in priority order: { id, every (ms), ready (bool) }.
 * lastRun maps id → ms. A job runs when it is ready, due, and the budget has room.
 * Returns the job id or null.
 * @param {{ id: string, every: number, ready: boolean }[]} jobs
 * @param {Record<string, number>} lastRun
 */
export function nextJob(jobs, lastRun, nowMs, usedLastMinute, budget) {
  if (usedLastMinute >= budget) return null;
  // A job that has waited 4× its interval jumps the queue, so a tight budget can't starve
  // the low-priority jobs (the scoreboard's watch job) forever. Most-starved goes first.
  let starved = null, worst = 4;
  for (const j of jobs) {
    if (!j.ready || !lastRun[j.id]) continue;
    const ratio = (nowMs - lastRun[j.id]) / j.every;
    if (ratio >= worst) { worst = ratio; starved = j.id; }
  }
  if (starved) return starved;
  for (const j of jobs) {
    if (!j.ready) continue;
    if (nowMs - (lastRun[j.id] || 0) >= j.every) return j.id;
  }
  return null;
}

/**
 * Which tokens still need a rug-sweep lookup: never looked up, or looked up while data was
 * missing (no RugCheck report or holders) and due a retry. Youngest first.
 */
export function needsFacts(entries, nowMs, cfg = TRENCH_DEFAULTS, retryAfterMs = 150000, maxRetries = 2) {
  const c = { ...TRENCH_DEFAULTS, ...cfg };
  return entries
    .filter((e) => (e.state === 'new' || e.state === 'waiting') && !e.pending)
    .filter((e) => e.t.ageMin <= c.maxAgeMin && (e.t.liq || 0) >= c.minLiqUsd * 0.5)
    .filter((e) => !e.facts || ((e.facts.rugScore == null || e.facts.top10 == null) && (e.factsTries || 0) < maxRetries && nowMs - (e.factsMs || 0) >= retryAfterMs))
    .sort((a, b) => b.t.createdMs - a.t.createdMs);
}

/* ------------------------------------------------------------------ */
/* Practice mode: a simulated trench for when live data is unreachable. */
/* ------------------------------------------------------------------ */

function rng32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYL = ['pep', 'mo', 'dog', 'cat', 'bon', 'ki', 'zu', 'wif', 'gro', 'lu', 'fart', 'moo', 'nya', 'bro', 'sol', 'chad', 'pu', 'ri', 'ta', 'xo'];

/**
 * Simulated trench. Each token gets a hidden fate (rug, bleed, flat or runner); fates
 * correlate with the red flags the sweep can see, as they tend to in real trenches.
 * Prices are random otherwise: there is no free money hidden in here.
 */
export function createPractice(seed = 1) {
  const r = rng32(seed);
  /** @type {any[]} */
  const tokens = [];
  return { r, t: Date.now(), tokens, n: 0 };
}

export function practiceStep(sim, nowMs) {
  const r = sim.r;
  sim.t = nowMs;
  // new launches
  const launches = r() < 0.7 ? 1 + Math.floor(r() * 2) : 0;
  for (let i = 0; i < launches; i++) {
    const risky = r();
    const mintAuthority = risky > 0.85;
    const freezeAuthority = risky > 0.9;
    const top10 = 0.12 + risky * 0.5 * r() + (risky > 0.7 ? 0.2 : 0);
    const fate = risky > 0.75 ? (r() < 0.7 ? 'rug' : 'bleed') : r() < 0.12 ? 'runner' : r() < 0.5 ? 'bleed' : 'flat';
    const sym = (SYL[Math.floor(r() * SYL.length)] + SYL[Math.floor(r() * SYL.length)]).toUpperCase().slice(0, 8);
    const liq = 3000 + r() * 40000;
    sim.n++;
    sim.tokens.push({
      mint: `SIM${sim.n.toString(36).toUpperCase()}${Math.floor(r() * 1e6).toString(36)}`,
      pool: `POOL${sim.n}`,
      symbol: sym, name: `${sym} / SOL`, dex: r() < 0.8 ? 'pump-fun' : 'meteora-damm-v2',
      createdMs: nowMs, price: 1e-6 * (1 + r() * 20), liq, supply: 1e9,
      fate, rugAt: nowMs + (3 + r() * 40) * 60000,
      facts: { mintAuthority, freezeAuthority, top10: r() < 0.6 ? top10 : null, rugScore: r() < 0.5 ? Math.round(risky * 90) : null, rugRisks: null, gtScore: 5 + (1 - risky) * 60 * r() },
      buys: 0, sells: 0, buyers: 0, sellers: 0, chg5m: 0, p5: null, hist: [],
    });
  }
  for (const k of sim.tokens) {
    if (k.dead) continue;
    const drift = k.fate === 'runner' ? 0.03 : k.fate === 'bleed' ? -0.02 : k.fate === 'rug' && nowMs < k.rugAt ? 0.015 : 0;
    const v = 0.08;
    k.price *= Math.exp(drift + v * (r() - 0.5) * 2 - (v * v) / 6);
    if (k.fate === 'rug' && nowMs >= k.rugAt) {
      k.price *= 0.02 + r() * 0.05;
      k.liq *= 0.05;
      k.dead = true;
    }
    const activity = Math.max(0, 30 * Math.exp(-(nowMs - k.createdMs) / 1800000));
    k.buys = Math.round(activity * (0.5 + r()) * (k.fate === 'bleed' ? 0.7 : 1.1));
    k.sells = Math.round(activity * (0.4 + r()) * (k.fate === 'bleed' ? 1.3 : 0.8));
    k.buyers = Math.round(k.buys * (0.6 + r() * 0.3));
    k.sellers = Math.round(k.sells * (0.6 + r() * 0.3));
    k.hist.push([nowMs, k.price]);
    if (k.hist.length > 20) k.hist.shift();
    const old = k.hist.find((h) => nowMs - h[0] <= 300000) || k.hist[0];
    k.chg5m = k.price / old[1] - 1;
    k.liq = Math.max(100, k.liq * (1 + (r() - 0.5) * 0.05));
  }
  sim.tokens = sim.tokens.filter((k) => nowMs - k.createdMs < 3 * 3600000);
}

/** Token record (same shape as parsePool) for a simulated token. */
export function practiceToken(k, nowMs) {
  return {
    pool: k.pool, mint: k.mint, symbol: k.symbol, name: k.name, dex: k.dex,
    createdMs: k.createdMs, ageMin: (nowMs - k.createdMs) / 60000,
    price: k.price, fdv: k.price * k.supply, liq: k.liq,
    buys5m: k.buys, sells5m: k.sells, buyers5m: k.buyers, sellers5m: k.sellers, vol5m: (k.buys + k.sells) * 50, chg5m: k.chg5m,
  };
}
