import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module
import { buildLink, lintCopy, score, status } from '../affiliate/links.mjs';

const programs = {
  amazon: { name: 'Amazon Associates', kind: 'amazon', tag: 'me-20' },
  amazonNoTag: { name: 'Amazon Associates', kind: 'amazon', tag: '' },
  shop: { name: 'Shop', kind: 'template', template: 'https://track.example/c/123?u={url}' },
  shopNoId: { name: 'Shop', kind: 'template', template: '' },
};
const copy = { headline: 'A kettle', why: 'Searches rose.', whoFor: 'Tea drinkers.', checkFirst: 'Check the lid.' };

describe('buildLink', () => {
  it('puts the Associates tag on an Amazon search link', () => {
    const l = buildLink({ program: 'amazon', query: 'steel kettle' }, programs);
    expect(l.tagged).toBe(true);
    expect(l.href).toBe('https://www.amazon.com/s?k=steel+kettle&tag=me-20');
  });
  it('leaves the link untagged when no tag is set', () => {
    const l = buildLink({ program: 'amazonNoTag', query: 'kettle' }, programs);
    expect(l.tagged).toBe(false);
    expect(l.href).not.toContain('tag=');
  });
  it('fills a network template with the encoded product URL', () => {
    const l = buildLink({ program: 'shop', url: 'https://shop.example/p?id=1' }, programs);
    expect(l).toEqual({ href: 'https://track.example/c/123?u=https%3A%2F%2Fshop.example%2Fp%3Fid%3D1', tagged: true });
  });
  it('passes through untagged for an unknown program or empty template', () => {
    expect(buildLink({ program: 'shopNoId', url: 'https://x.example/' }, programs).tagged).toBe(false);
    expect(buildLink({ program: 'nope', url: 'https://x.example/' }, programs).tagged).toBe(false);
  });
});

describe('lintCopy', () => {
  it.each([
    'We tested this kettle for a month',
    "I've used it every day",
    'Hands-on, it feels great',
    'Now just $29',
    '40% off today',
    'Lowest price ever',
    'Guaranteed to please',
    'Clinically proven to reduce puffiness',
    'Selling out fast',
  ])('blocks: %s', (t) => expect(lintCopy(t).length).toBeGreaterThan(0));
  it('passes honest copy', () => {
    expect(lintCopy('Searches for steel kettles rose 200% this year, according to Google.')).toEqual([]);
  });
});

describe('status and score', () => {
  it('is earning when at least one link is tagged', () => {
    const p = { copy, offers: [{ program: 'amazon', query: 'k' }, { program: 'shopNoId', url: 'https://x.example/' }] };
    expect(status(p, programs)).toBe('earning');
  });
  it('needs an ID when no link is tagged', () => {
    expect(status({ copy, offers: [{ program: 'amazonNoTag', query: 'k' }] }, programs)).toBe('needs ID');
  });
  it('is blocked by bad copy, a failed review, or no offers', () => {
    const offers = [{ program: 'amazon', query: 'k' }];
    expect(status({ copy: { ...copy, why: 'Only $10' }, offers }, programs)).toBe('blocked');
    expect(status({ copy, offers, compliance: { ok: false } }, programs)).toBe('blocked');
    expect(status({ copy, offers: [] }, programs)).toBe('blocked');
  });
  it('ranks faster growth and higher commission first', () => {
    const a = score({ signal: { growthPct: 400 }, offers: [{ ratePct: 10 }] });
    const b = score({ signal: { growthPct: 400 }, offers: [{ ratePct: null }] });
    const c = score({ signal: { growthPct: 100 }, offers: [{ ratePct: 10 }] });
    expect(a).toBeGreaterThan(b);
    expect(a).toBeGreaterThan(c);
    expect(score({ signal: { growthPct: 9000 } })).toBe(score({ signal: { growthPct: 400 } }));
  });
});
