import { describe, expect, it } from 'vitest';
import {
  needsFacts, nextJob,
  alarmExit, DEFAULT_AGENT_SWITCHES, rugAlarm, runAgents, sizeTrade, TRENCH_AGENTS,
  createPractice, entryDecision, markToMarket, openPosition, parsePool, practiceStep, practiceToken,
  scoreboard, slippage, sweep, TRENCH_DEFAULTS, updatePosition, updateWatch, watchToken,
} from '../trenches/engine.js';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const token = (over = {}) => ({
  pool: 'P', mint: 'M', symbol: 'TEST', name: 'TEST / SOL', dex: 'pump-fun', createdMs: NOW - 5 * 60000, ageMin: 5,
  price: 0.001, fdv: 100000, liq: 20000, buys5m: 30, sells5m: 10, buyers5m: 20, sellers5m: 8, vol5m: 3000, chg5m: 0.2, ...over,
});
const clean = { mintAuthority: false, freezeAuthority: false, top10: 0.2, rugScore: 10, rugRisks: [], gtScore: 40, copycats: 0 };

describe('parsePool', () => {
  it('reads a GeckoTerminal pool', () => {
    const t = parsePool({
      attributes: {
        address: 'POOL', name: 'DOG / SOL', base_token_price_usd: '0.0000123', fdv_usd: '12300', reserve_in_usd: '2000',
        pool_created_at: '2026-11-28T11:50:00Z', transactions: { m5: { buys: 7, sells: 3, buyers: 6, sellers: 2 } },
        volume_usd: { m5: '450.5' }, price_change_percentage: { m5: '12.5' },
      },
      relationships: { base_token: { data: { id: 'solana_MINT123' } }, dex: { data: { id: 'pump-fun' } } },
    }, NOW);
    expect(t).toMatchObject({ pool: 'POOL', mint: 'MINT123', symbol: 'DOG', dex: 'pump-fun', price: 0.0000123, liq: 2000, buys5m: 7, sells5m: 3 });
    expect(t.ageMin).toBeCloseTo(10);
    expect(t.chg5m).toBeCloseTo(0.125);
  });
});

describe('rug sweep', () => {
  it('passes a clean token', () => {
    expect(sweep(token(), clean).verdict).toBe('pass');
  });
  it('fails when the creator can still mint or freeze', () => {
    expect(sweep(token(), { ...clean, mintAuthority: true }).verdict).toBe('fail');
    expect(sweep(token(), { ...clean, freezeAuthority: true }).verdict).toBe('fail');
  });
  it('fails thin liquidity, concentrated supply, an inflated valuation and an active sell-off', () => {
    expect(sweep(token({ liq: 1000 }), clean).verdict).toBe('fail');
    expect(sweep(token(), { ...clean, top10: 0.7 }).verdict).toBe('fail');
    expect(sweep(token({ fdv: 2_000_000 }), clean).verdict).toBe('fail');
    expect(sweep(token({ buys5m: 5, sells5m: 20 }), clean).verdict).toBe('fail');
  });
  it('fails on a RugCheck danger flag', () => {
    expect(sweep(token(), { ...clean, rugRisks: [{ name: 'Large LP unlocked', level: 'danger' }] }).verdict).toBe('fail');
  });
  it('marks missing data unknown instead of guessing, and gets cautious when much is unknown', () => {
    const s = sweep(token(), { mintAuthority: false, freezeAuthority: false });
    expect(s.checks.find((c) => c.id === 'holders')!.status).toBe('unknown');
    expect(s.verdict).toBe('caution');
  });
});

describe('entry rules', () => {
  it('buys an early token with momentum that passed the sweep', () => {
    expect(entryDecision(token(), sweep(token(), clean)).buy).toBe(true);
  });
  it('skips old tokens, quiet tokens, tokens without momentum and caution verdicts', () => {
    expect(entryDecision(token({ ageMin: 90 }), sweep(token(), clean)).buy).toBe(false);
    expect(entryDecision(token({ buys5m: 2 }), sweep(token(), clean)).buy).toBe(false);
    expect(entryDecision(token({ chg5m: -0.1 }), sweep(token(), clean)).buy).toBe(false);
    const caution = sweep(token(), { mintAuthority: false, freezeAuthority: false });
    expect(entryDecision(token(), caution).buy).toBe(false);
    expect(entryDecision(token(), caution, { ...TRENCH_DEFAULTS, allowCaution: true }).buy).toBe(true);
  });
});

describe('paper positions', () => {
  it('pays slippage and fees on the way in: a flat round trip loses money', () => {
    const p = openPosition(token(), 25, NOW);
    expect(p.entry).toBeGreaterThan(0.001);
    expect(markToMarket(p)).toBeLessThan(25 * 0.97);
  });
  it('slippage grows with trade size relative to liquidity', () => {
    expect(slippage(1000, 2000)).toBeGreaterThan(slippage(25, 2000));
  });
  it('takes half at TP1, then the rest at TP2', () => {
    const p = openPosition(token(), 25, NOW);
    updatePosition(p, p.entry * 1.6, 25000, NOW + 60000);
    expect(p.tp1Done).toBe(true);
    expect(p.status).toBe('open');
    updatePosition(p, p.entry * 2.6, 30000, NOW + 120000);
    expect(p.status).toBe('closed');
    expect(p.reason).toBe('take-profit 2');
    expect(p.realized).toBeGreaterThan(25);
  });
  it('stops out', () => {
    const p = openPosition(token(), 25, NOW);
    updatePosition(p, p.entry * 0.65, 18000, NOW + 60000);
    expect(p.reason).toBe('stop-loss');
    expect(p.realized).toBeLessThan(25 * 0.7);
  });
  it('detects a rug (price collapse or liquidity pulled) and recovers little', () => {
    const a = openPosition(token(), 25, NOW);
    updatePosition(a, 0.0011, 20000, NOW + 30000);
    updatePosition(a, 0.0001, 19000, NOW + 60000);
    expect(a.reason).toBe('rugged');
    expect(a.realized).toBeLessThan(3);
    const b = openPosition(token(), 25, NOW);
    updatePosition(b, 0.001, 1000, NOW + 60000);
    expect(b.reason).toBe('rugged');
  });
  it('profit lock sells 10% below the high once in profit', () => {
    const p = openPosition(token(), 25, NOW);
    updatePosition(p, p.entry * 1.3, 25000, NOW + 30000);
    expect(p.stop).toBeCloseTo(p.entry * 1.3 * 0.9);
    updatePosition(p, p.entry * 1.2, 25000, NOW + 40000); // −7.7% from the high: hold
    expect(p.status).toBe('open');
    updatePosition(p, p.entry * 1.16, 25000, NOW + 50000); // −10.8% from the high: sell
    expect(p.reason).toBe('profit lock');
    expect(p.realized).toBeGreaterThan(25);
  });
  it('profit lock can be switched off', () => {
    const p = openPosition(token(), 25, NOW);
    updatePosition(p, p.entry * 1.3, 25000, NOW + 30000, { ...TRENCH_DEFAULTS, lockTrail: 0 });
    updatePosition(p, p.entry * 1.1, 25000, NOW + 40000, { ...TRENCH_DEFAULTS, lockTrail: 0 });
    expect(p.status).toBe('open');
  });
  it('closes at the time limit', () => {
    const p = openPosition(token(), 25, NOW);
    updatePosition(p, 0.001, 20000, NOW + 46 * 60000);
    expect(p.reason).toBe('time limit');
  });
  it('never returns negative proceeds', () => {
    const p = openPosition(token(), 25, NOW);
    updatePosition(p, 0, 0, NOW + 60000);
    expect(p.realized).toBeGreaterThanOrEqual(0);
  });
});

describe('watching rejected tokens', () => {
  it('records a dodged rug and a missed runner', () => {
    const w1 = watchToken(token(), 'rug sweep: mint authority revoked', NOW);
    updateWatch(w1, 0.0001, NOW + 60000);
    expect(w1.outcome).toBe('rugged');
    const w2 = watchToken(token(), 'rug sweep: caution', NOW);
    updateWatch(w2, 0.0025, NOW + 30 * 60000);
    updateWatch(w2, 0.0021, NOW + 61 * 60000);
    expect(w2.outcome).toBe('runner');
    const s = scoreboard([], [w1, w2]);
    expect(s.rugsDodged).toBe(1);
    expect(s.runnersMissedBySweep).toBe(1);
  });
});

describe('practice trench', () => {
  it('launches tokens and moves prices, and risky tokens rug more often', () => {
    let rugRisky = 0, risky = 0, rugClean = 0, cleanN = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const sim = createPractice(seed);
      for (let i = 0; i < 120; i++) practiceStep(sim, NOW + i * 60000);
      for (const k of sim.tokens) {
        const t = practiceToken(k, NOW + 120 * 60000);
        expect(t.price).toBeGreaterThan(0);
        const red = k.facts.mintAuthority || k.facts.freezeAuthority;
        if (red) { risky++; if (k.fate === 'rug') rugRisky++; } else { cleanN++; if (k.fate === 'rug') rugClean++; }
      }
    }
    expect(risky).toBeGreaterThan(0);
    expect(rugRisky / risky).toBeGreaterThan(rugClean / cleanN);
  });
});

describe('agent crew', () => {
  it('every agent reports on a clean token and the Executor buys', () => {
    const r = runAgents(token(), clean, TRENCH_DEFAULTS, DEFAULT_AGENT_SWITCHES, { balance: 1000, openCount: 0, copycats: 0 });
    expect(r.decision.buy).toBe(true);
    const seen = new Set(r.steps.map((s) => s.agent));
    for (const id of ['scout', 'authority', 'liquidity', 'holders', 'rugcheck', 'reputation', 'flow', 'copycat', 'judge', 'sizer', 'executor']) expect(seen.has(id), id).toBe(true);
    expect(r.usd).toBeGreaterThan(0);
  });
  it('only the Executor trades, and it stays out when a checker fails', () => {
    const r = runAgents(token(), { ...clean, mintAuthority: true });
    expect(r.decision.buy).toBe(false);
    expect(r.steps.some((s) => s.agent === 'executor')).toBe(false);
    expect(r.steps.find((s) => s.agent === 'authority')!.tone).toBe('bad');
  });
  it('switching a checker off removes its check', () => {
    const r = runAgents(token(), { ...clean, top10: 0.9 }, TRENCH_DEFAULTS, { ...DEFAULT_AGENT_SWITCHES, holders: false });
    expect(r.sweep.checks.some((c) => c.id === 'holders')).toBe(false);
    expect(r.decision.buy).toBe(true);
  });
  it('Flow Watch off drops the momentum rules', () => {
    const quiet = token({ buys5m: 1, buyers5m: 1, chg5m: -0.05, sells5m: 0 });
    expect(runAgents(quiet, clean).decision.buy).toBe(false);
    expect(runAgents(quiet, clean, TRENCH_DEFAULTS, { ...DEFAULT_AGENT_SWITCHES, flow: false }).decision.buy).toBe(true);
  });
  it('respects max open positions and the paper balance', () => {
    expect(runAgents(token(), clean, TRENCH_DEFAULTS, DEFAULT_AGENT_SWITCHES, { balance: 1000, openCount: 5, copycats: 0 }).decision.buy).toBe(false);
    expect(runAgents(token(), clean, TRENCH_DEFAULTS, DEFAULT_AGENT_SWITCHES, { balance: 3, openCount: 0, copycats: 0 }).decision.buy).toBe(false);
  });
  it('lists the crew with one executor', () => {
    expect(TRENCH_AGENTS.filter((a) => a.id === 'executor')).toHaveLength(1);
    expect(TRENCH_AGENTS.length).toBeGreaterThanOrEqual(10);
  });
});

describe('Sizer', () => {
  it('keeps slippage under the limit in thin pools, and skips pools too thin', () => {
    const s = sizeTrade(token({ liq: 1000 }), 'pass');
    expect(s.usd).toBeLessThan(25);
    expect(0.005 + 2 * (s.usd / 1000)).toBeLessThanOrEqual(0.0501);
    expect(sizeTrade(token({ liq: 100 }), 'pass').usd).toBe(0);
  });
  it('halves caution tokens', () => {
    expect(sizeTrade(token(), 'caution').usd).toBeCloseTo(12.5);
  });
});

describe('Rug Alarm', () => {
  it('fires on a heavy sell-off and sells everything', () => {
    expect(rugAlarm({ buys5m: 4, sells5m: 30 })).toMatch(/sell-off/);
    expect(rugAlarm({ buys5m: 20, sells5m: 25 })).toBeNull();
    const p = openPosition(token(), 25, NOW);
    alarmExit(p, 0.0008, 15000, NOW + 60000, 'sell-off');
    expect(p.status).toBe('closed');
    expect(p.reason).toBe('rug alarm');
    expect(p.realized).toBeGreaterThan(15);
  });
});

describe('hidden-character names', () => {
  it('fails a token whose name uses a right-to-left override to fake another word', () => {
    const sw = sweep(token({ symbol: '\u202eTERCES' }), clean);
    expect(sw.checks.find((x) => x.id === 'name')?.status).toBe('fail');
    expect(entryDecision(token({ symbol: '\u202eTERCES' }), sw).reason).toContain('hidden characters');
    expect(sweep(token(), clean).checks.find((x) => x.id === 'name')?.status).toBe('pass');
  });
});

describe('live scheduler', () => {
  const jobs = [
    { id: 'open', every: 10000, ready: true },
    { id: 'scan', every: 30000, ready: true },
    { id: 'watch', every: 15000, ready: true },
  ];
  it('runs the highest-priority job that is due', () => {
    expect(nextJob(jobs, {}, 100000, 0, 25)).toBe('open');
    expect(nextJob(jobs, { open: 95000 }, 100000, 0, 25)).toBe('scan');
    expect(nextJob(jobs, { open: 95000, scan: 90000 }, 100000, 0, 25)).toBe('watch');
  });
  it('lets a starved low-priority job jump the queue on a tight budget', () => {
    // 'open' ran 5s ago and is due again soon; 'watch' has waited 4× its interval
    expect(nextJob(jobs, { open: 90000, scan: 99000, watch: 100000 - 4 * 15000 }, 100000, 0, 6)).toBe('watch');
    expect(nextJob(jobs, { open: 90000, scan: 99000, watch: 100000 - 2 * 15000 }, 100000, 0, 6)).toBe('open');
  });
  it('skips jobs that are not ready and waits when the budget is spent', () => {
    expect(nextJob([{ ...jobs[0], ready: false }, jobs[1]], {}, 100000, 0, 25)).toBe('scan');
    expect(nextJob(jobs, {}, 100000, 25, 25)).toBeNull();
  });
  it('queues rug-sweep lookups youngest first, and retries when RugCheck had no report', () => {
    const e = (over: object) => ({ state: 'new', pending: false, facts: null, t: token(), ...over });
    const fresh = e({ t: token({ mint: 'A', createdMs: NOW - 60000 }) });
    const older = e({ t: token({ mint: 'B', createdMs: NOW - 300000 }) });
    const done = e({ facts: { ...clean }, factsMs: NOW - 10 * 60000 });
    const missing = e({ facts: { ...clean, rugScore: null }, factsMs: NOW - 200000, factsTries: 1 });
    const tooSoon = e({ facts: { ...clean, rugScore: null }, factsMs: NOW - 30000, factsTries: 1 });
    const q = needsFacts([older, fresh, done, missing, tooSoon], NOW);
    expect(q[0]).toBe(fresh);
    expect(q).toContain(missing);
    expect(q).not.toContain(done);
    expect(q).not.toContain(tooSoon);
  });
});
