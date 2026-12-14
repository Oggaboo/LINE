/**
 * Kinds of people (src/population/kinds.ts) and looks by age (src/population/appearance.ts):
 * hair that goes with age, a kind's ranges held, everything from the id (the same every run),
 * dressing someone changing only their looks, and clothes beyond shirt and trousers (jackets,
 * sleeves, bare legs, shoes) making a crowd of one kind look less alike.
 */
import { describe, expect, it } from 'vitest';
import { APPEARANCE_FLOATS, appearanceFor, clothingBits, greyness, LOOKS, packAppearance, SHOES, type Appearance } from '../src/population/appearance';
import { applyKind, defineKind, dressAs, KINDS } from '../src/population/kinds';
import { personalityOf, type NpcRecord } from '../src/population/records';

const rec = (id: number, extra: Partial<NpcRecord> = {}): NpcRecord => ({
  id,
  name: `p${id}`,
  role: 'test',
  appearance: appearanceFor(id + 1000),
  speed: 1.4,
  departure: [5, 45],
  schedule: null,
  ...extra,
});

describe('looks by age', () => {
  it('without an age, a look is as it always was', () => {
    for (let i = 0; i < 50; i++) expect(appearanceFor(i, undefined)).toEqual(appearanceFor(i));
  });

  it('nobody young is grey or bald; grey and bald grow with age; the same look and age give the same hair', () => {
    const N = 4000;
    const share = (f: (i: number) => boolean) => Array.from({ length: N }, (_, i) => f(i)).filter(Boolean).length / N;
    const look = (i: number, age: number) => appearanceFor(i, age);
    expect(share((i) => look(i, 10).hairStyle === 0)).toBe(0);
    expect(share((i) => greyness(look(i, 17), 17) > 0)).toBe(0);
    const greyAt = (age: number) => share((i) => greyness(look(i, age), age) >= 0.5);
    const g = [30, 40, 50, 60, 70, 80].map(greyAt);
    for (let k = 1; k < g.length; k++) expect(g[k]!).toBeGreaterThanOrEqual(g[k - 1]!);
    // At least half grey at 50: 6 to 23% (Panhard et al. 2012); most by 70.
    expect(g[2]!).toBeGreaterThan(0.06);
    expect(g[2]!).toBeLessThan(0.23);
    expect(g[4]!).toBeGreaterThan(0.8);
    // Some grey, by age band, within two standard errors of a market sample (Anaba et al.: 0 of
    // 51 under 30, 15 of 77 in their 30s, 45 of 84 in their 40s, 51 of 60 in their 50s, 35 of 36 over 60).
    const band = (lo: number, hi: number) => share((i) => {
      const age = lo + ((i * 0.6180339887) % 1) * (hi - lo);
      return greyness(look(i, age), age) > 0;
    });
    const observed: Array<[number, number, number, number]> = [[30, 40, 15, 77], [40, 50, 45, 84], [50, 60, 51, 60], [60, 80, 35, 36]];
    for (const [lo, hi, k, n] of observed) {
      const p = k / n;
      expect(Math.abs(band(lo, hi) - p)).toBeLessThan(2 * Math.sqrt((p * (1 - p)) / n) + 0.01);
    }
    expect(band(18, 30)).toBeLessThan(0.058); // 0 of 51: the upper 95% bound
    // Bald on top: rare when young, more with age; shaved heads only among adults.
    const bald = (age: number) => share((i) => look(i, age).hairStyle === 0);
    expect(bald(30)).toBeLessThan(0.03);
    expect(bald(60)).toBeGreaterThan(bald(30));
    expect(Math.abs(bald(60) - (0.05 + 0.02 * 0.95))).toBeLessThan(0.012);
    expect(Math.abs(bald(75) - 0.08)).toBeLessThan(0.012);
    expect(look(7, 55)).toEqual(look(7, 55));
    // Grey is the natural colour mixed towards LOOKS.grey: fully grey is that colour.
    const old = Array.from({ length: 200 }, (_, i) => look(i, 95)).filter((a) => greyness(a, 95) === 1);
    expect(old.length).toBeGreaterThan(150);
    for (const a of old) expect(a.hair).toBe(LOOKS.grey);
  });
});

describe('kinds of people', () => {
  it('a kind fills what the record leaves out, inside its ranges, from the id alone', () => {
    const k = KINDS.courier!;
    const rs = Array.from({ length: 3000 }, (_, i) => applyKind(rec(i), 'courier'));
    for (const r of rs) {
      expect(r.kind).toBe('courier');
      expect(r.age!).toBeGreaterThanOrEqual(k.age![0]);
      expect(r.age!).toBeLessThanOrEqual(k.age![1]);
      const p = personalityOf(r);
      expect(p.patience).toBeLessThanOrEqual(0.5);
      expect(r.speed).toBeGreaterThanOrEqual(0.7);
      expect(r.speed).toBeLessThanOrEqual(2.0);
    }
    const hiVis = rs.filter((r) => r.wear === 'hiVis').length / rs.length;
    const box = rs.filter((r) => r.carry === 'box').length / rs.length;
    expect(Math.abs(hiVis - 0.5)).toBeLessThan(0.04);
    expect(Math.abs(box - 0.6)).toBeLessThan(0.04);
    const mean = rs.reduce((s, r) => s + r.speed, 0) / rs.length;
    const sd = Math.sqrt(rs.reduce((s, r) => s + (r.speed - mean) ** 2, 0) / rs.length);
    expect(Math.abs(mean - k.pace![0])).toBeLessThan(0.02);
    expect(Math.abs(sd - k.pace![1])).toBeLessThan(0.02);
    // The same record, the same person.
    expect(applyKind(rec(42), 'courier')).toEqual(applyKind(rec(42), 'courier'));
  });

  it("keeps what the record says: its age, clothes, things and traits", () => {
    const r = applyKind(rec(3, { age: 30, wear: 'police', carry: 'flowers', personality: { patience: 0.9 } }), 'courier');
    expect(r.age).toBe(30);
    expect(r.wear).toBe('police');
    expect(r.carry).toBe('flowers');
    expect(r.personality!.patience).toBe(0.9);
  });

  it('dressing someone as a kind changes only their looks', () => {
    for (let i = 0; i < 200; i++) {
      const before = rec(i, { age: 20 + (i % 60) });
      const after = dressAs(structuredClone(before), 'office worker');
      const { appearance: a0, ...rest0 } = before;
      const { appearance: a1, kind, ...rest1 } = after;
      expect(kind).toBe('office worker');
      expect(rest1).toEqual(rest0);
      expect([a1.height, a1.width, a1.seed, a1.skin]).toEqual([a0.height, a0.width, a0.seed, a0.skin]);
    }
    // Shirts from the kind's colours (shade varied by at most 12% either way).
    const near = (c: number, d: number) => {
      const ch = (x: number, s: number) => (x >> s) & 255;
      return [16, 8, 0].every((s) => Math.abs(ch(c, s) - ch(d, s)) <= Math.ceil(ch(d, s) * 0.12) + 1);
    };
    for (let i = 0; i < 200; i++) {
      const a = dressAs(rec(i), 'retired').appearance;
      expect(KINDS.retired!.shirts!.some((c) => near(a.shirt, c))).toBe(true);
    }
  });

  it('a map can add or change kinds', () => {
    const was = KINDS.tourist;
    try {
      defineKind('dog walker', { age: [25, 75], carry: { none: 1 } });
      expect(KINDS['dog walker']!.note).toBe('dog walker');
      defineKind('tourist', { pace: [1.0, 0.1] });
      expect(KINDS.tourist!.pace).toEqual([1.0, 0.1]);
      expect(KINDS.tourist!.note).toBe(was!.note);
    } finally {
      KINDS.tourist = was!;
      delete KINDS['dog walker'];
    }
  });
});

// CIELAB from sRGB (D65), and the colour difference ΔE*ab.
function lab(c: number): [number, number, number] {
  const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  const r = lin((c >> 16) & 255);
  const g = lin((c >> 8) & 255);
  const b = lin(c & 255);
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  const fx = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
  const fy = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const fz = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
const dE = (p: number[], q: number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);

/**
 * How many pairs among 100 people look dressed alike: every colour within ΔE 10 of the other's.
 * At a glance: the top (the jacket, else the shirt) and the trousers. Whole outfit: also the
 * strip down the front, the sleeves, bare legs and the shoes.
 */
function alikePer100(looks: Appearance[], whole: boolean): number {
  const f = looks.map((a) => {
    const top = a.jacket ?? a.shirt;
    return {
      top: lab(top),
      bottom: lab(a.pants),
      front: lab(a.jacket !== undefined && a.jacketOpen ? a.shirt : top),
      sleeves: a.jacket !== undefined || !!a.longSleeves,
      bare: !!a.bareLegs,
      shoes: lab(a.shoes ?? SHOES),
    };
  });
  let n = 0;
  for (let i = 0; i < f.length; i++) {
    for (let j = i + 1; j < f.length; j++) {
      const p = f[i]!;
      const q = f[j]!;
      if (dE(p.top, q.top) >= 10 || dE(p.bottom, q.bottom) >= 10) continue;
      if (whole && (p.sleeves !== q.sleeves || p.bare !== q.bare || dE(p.front, q.front) >= 10 || dE(p.shoes, q.shoes) >= 10)) continue;
      n++;
    }
  }
  return (n / ((f.length * (f.length - 1)) / 2)) * ((100 * 99) / 2);
}

describe('clothes', () => {
  const plain = (a: Appearance): Appearance => {
    const b = { ...a };
    delete b.jacket;
    delete b.jacketOpen;
    delete b.longSleeves;
    delete b.bareLegs;
    delete b.shoes;
    return b;
  };

  it('people not dressed as a kind pack as they always did: no jacket, short sleeves, trousers, dark shoes', () => {
    const out = new Float32Array(APPEARANCE_FLOATS);
    for (let i = 0; i < 50; i++) {
      packAppearance(appearanceFor(i), out, 0);
      expect([out[9], out[10], out[11]]).toEqual([0, SHOES, 0]);
    }
    expect(clothingBits({ ...appearanceFor(1), jacket: 0x112233, jacketOpen: true, longSleeves: true, bareLegs: true })).toBe(15);
    // Open means nothing without a jacket.
    expect(clothingBits({ ...appearanceFor(1), jacketOpen: true })).toBe(0);
  });

  it("a kind's jackets, sleeves and bare legs come in its shares", () => {
    const N = 3000;
    const k = KINDS['office worker']!;
    const looks = Array.from({ length: N }, (_, i) => dressAs(rec(i), 'office worker').appearance);
    const share = (f: (a: Appearance) => boolean, of = looks) => of.filter(f).length / of.length;
    const se = (p: number, n: number) => 3 * Math.sqrt((p * (1 - p)) / n);
    const jackets = looks.filter((a) => a.jacket !== undefined);
    expect(Math.abs(jackets.length / N - k.jackets!.share)).toBeLessThan(se(k.jackets!.share, N));
    expect(Math.abs(share((a) => !!a.jacketOpen, jackets) - k.jackets!.open!)).toBeLessThan(se(k.jackets!.open!, jackets.length));
    expect(Math.abs(share((a) => !!a.longSleeves) - k.longSleeves!)).toBeLessThan(se(k.longSleeves!, N));
    expect(Math.abs(share((a) => !!a.bareLegs) - k.bareLegs!)).toBeLessThan(se(k.bareLegs!, N));
    expect(share((a) => a.shoes !== undefined)).toBe(1);
    // The same id comes out the same.
    expect(dressAs(rec(7), 'office worker').appearance).toEqual(dressAs(rec(7), 'office worker').appearance);
  });

  it('clothes make a crowd of a kind look less alike (pairs among 100 people)', () => {
    // A crowd mostly of office workers, with a few of every other kind.
    const mix = (i: number) => {
      const r = (i * 7919) % 100;
      return r < 75 ? 'office worker' : r < 81 ? 'manual worker' : r < 85 ? 'retired' : r < 89 ? 'child' : r < 93 ? 'undergraduate' : r < 96 ? 'tourist' : r < 98 ? 'courier' : 'shop worker';
    };
    const dressed = Array.from({ length: 1200 }, (_, i) => dressAs(rec(i, { age: 20 + (i % 50) }), mix(i)).appearance);
    const before = alikePer100(dressed.map(plain), false);
    const glance = alikePer100(dressed, false);
    const whole = alikePer100(dressed, true);
    expect(glance).toBeLessThan(before);
    expect(whole).toBeLessThan(glance / 5);
    // Every kind with jacket colours that differ from its shirts gains at a glance.
    for (const kind of ['office worker', 'retired', 'undergraduate', 'tourist']) {
      const one = Array.from({ length: 600 }, (_, i) => dressAs(rec(i), kind).appearance);
      expect(alikePer100(one, false)).toBeLessThan(alikePer100(one.map(plain), false));
    }
  });
});
