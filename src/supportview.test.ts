/** Pursuit support on both parties' screens (#70): every line and button at each stage, that they fit, and that every refusal the authority has gets a short reason. */
import { describe, expect, it } from 'vitest';
import supportSource from './support.ts?raw';
import { chaseCard, endedFor, pursuitCard, pursuitNear, suspectCard } from './pursuitview';
import { SUPPORT_KEY, blockLine, blockPassed, engineLine, shortWhy, supportFace, supportRefusal } from './supportview';
import { blockWord } from './roadblock';
import { partDone } from './callview';
import type { PursuitView, SupportView } from './sim/pursuit';
import type { DispatchRec } from './sim/dispatch';

const me = { x: 0, y: 0 };
const sup = (o: Partial<SupportView> = {}): SupportView => ({ units: 2, unitsWanted: 3, roadblock: null, immobiliser: null, ...o });
const view = (support?: SupportView, o: Partial<PursuitView> = {}): PursuitView => ({
  id: 1, role: 'suspect', state: 'wanted', level: 4, why: 'drove past the stopping place', raised: null, leftS: 0, wait: null,
  area: { x: 0, y: 0, r: 3000 }, seen: { ageS: 12, by: 'camera' }, outS: 0, needS: 6, end: null, charge: 0, ship: null, support, ...o,
});
const block = (inS: number, leftS = 90) => ({ road: 'Polar Express', x: 0, y: 6500, inS, leftS });

describe('the suspect', () => {
  it('is told of the roadblock, the engine and the units, with times', () => {
    expect(blockLine(sup({ roadblock: block(12) }), me)).toBe('Roadblock 6.5\u00a0km off, up in 12 s');
    expect(blockLine(sup({ roadblock: block(0, 72) }), me)).toBe('Roadblock 6.5\u00a0km off, 72 s left');
    expect(engineLine(sup({ immobiliser: { inS: 3, leftS: 20 } }))).toBe('Engine slows in 3 s: pull over');
    expect(engineLine(sup({ immobiliser: { inS: 0, leftS: 14 }, cap: 40 }))).toBe('Engine at 180 km/h max, 14 s');
    expect(engineLine(sup({ immobiliser: { inS: 0, leftS: 0, caught: true }, cap: 40 }))).toBe('Engine held: pull over now');
    expect(suspectCard(view(sup()), me, false).clock).toBe('3.0\u00a0km to its edge · 2 patrols');
    expect(suspectCard(view(sup({ units: 1 })), me, false).clock).toMatch(/· 1 patrol$/);
    expect(suspectCard(view(sup({ units: 0 })), me, false).clock).toBe('3.0\u00a0km to its edge');
  });
  it('is not told of a roadblock they have passed, and gets the reason back in its place', () => {
    const north = { x: 0, y: 1 }, b = { x: 0, y: 6500 }, at = (y: number, was = false) => blockPassed(was, b, { x: 0, y }, north);
    expect([at(0), at(6300), at(6700)]).toEqual([false, false, true]);
    expect(at(9000, true)).toBe(true); // it stays behind them further on
    expect(blockPassed(true, b, { x: 0, y: 6700 }, { x: 0, y: -1 })).toBe(false); // until they come back at it
    const v = view(sup({ roadblock: block(0) }));
    expect(suspectCard(v, me, false).lines[1]).toMatch(/^Roadblock/);
    expect(suspectCard(v, me, false, true).lines[1]).toBe('Drove past the stopping place');
  });
  it('has each line in one row, four rows at most, or three and the bar', () => {
    const caps = [sup(), sup({ roadblock: block(15) }), sup({ roadblock: block(0), immobiliser: { inS: 3, leftS: 20 } }), sup({ roadblock: { ...block(0), y: 12500 }, immobiliser: { inS: 0, leftS: 20 }, cap: 230 })];
    for (const s of caps) for (const rest of [true, false]) for (const outS of [0, 4]) {
      const c = suspectCard(view(s, { outS }), me, rest), rows = [c.title, ...c.lines, c.clock];
      expect(rows.length).toBeLessThanOrEqual(c.bar === null ? 4 : 3);
      for (const r of rows) expect(r.length, r).toBeLessThanOrEqual(34);
    }
  });
});

describe('the officer', () => {
  const can = (roadblock: string | null, immobilise: string | null) => sup({ can: { roadblock, immobilise } });
  it('has a button for each, live only when it can be asked for, with its time once it is on', () => {
    expect(supportFace('roadblock', can(null, null))).toEqual({ label: 'Roadblock\nready', live: true });
    expect(supportFace('roadblock', { ...can('a roadblock is on its way for this pursuit', null), roadblock: block(9) })).toEqual({ label: 'Roadblock\nup in 9 s', live: false });
    expect(supportFace('roadblock', { ...can('a roadblock is up for this pursuit', null), roadblock: block(0, 61) }).label).toBe('Roadblock\n61 s left');
    expect(supportFace('immobilise', { ...can(null, 'the immobiliser is in use on this ship'), immobiliser: { inS: 0, leftS: 8 } }).label).toBe('Immobiliser\n8 s left');
    expect(supportFace('immobilise', undefined).live).toBe(false);
  });
  it('has a short reason for every refusal the authority gives, and the whole one on pressing', () => {
    // read from the rules themselves, so a new reason there is missed here
    const body = supportSource.slice(supportSource.indexOf('private why('), supportSource.indexOf('/** how far ahead of'));
    const reasons = [...body.matchAll(/(?:return|\?|:) (['`])((?:(?!\1).){12,})\1/g)].map((m) => m[2].replace(/\$\{SUPPORT\.blockLevel\}/, '4').replace(/\$\{SUPPORT\.immobLevel\}/, '3').replace(/\$\{[^}]*\}/, '120'));
    expect(reasons.length).toBeGreaterThanOrEqual(12);
    const said = reasons.filter((r) => !/is up for|is on its way|is in use|not on the road|no such pursuit/.test(r)); // (those show their time instead, or have no card)
    for (const r of said) { expect(shortWhy(r), r).not.toBe('not now'); expect(shortWhy(r).length, r).toBeLessThanOrEqual(10); /* one row of a button at 844 by 390 */ }
    expect(supportRefusal('immobilise', view(can(null, 'needs the Interceptor')))).toBe('Immobiliser: needs the Interceptor');
    expect(supportRefusal('roadblock', view(can(null, 'needs the Interceptor')))).toBeNull();
  });
  it('sees the units and the roadblock on the card and on the map, and the card only near the pursuit', () => {
    const v = view({ ...can(null, null), roadblock: block(0) }, { role: 'officer' });
    expect(chaseCard(v).lines).toEqual(['Patrol units on it: 2 of 3', 'Roadblock on Polar Express']);
    expect(chaseCard({ ...v, away: true }).lines).toEqual(['Away: connection lost']);
    expect(pursuitCard(v, 100).lines).toEqual(expect.arrayContaining(['Patrol units on it: 2 of 3', 'Roadblock on Polar Express']));
    expect(pursuitNear([v], me)?.id).toBe(1);
    expect(pursuitNear([v], { x: 9000, y: 0 })).toBeNull();
    expect(pursuitNear([{ ...v, ship: 5 }], { x: 9000, y: 0 })?.id).toBe(1);
    // on a dispatch call: in sight, but not for being in its area alone
    expect(pursuitNear([v], me, true)).toBeNull();
    expect(pursuitNear([{ ...v, ship: 5 }], me, true)?.id).toBe(1);
  });
  it('is not told that a pursuit ended while a newer one runs', () => {
    const over = view(undefined, { role: 'officer', state: 'ended', end: 'stopped' }), on = view(sup(), { id: 2, role: 'officer' });
    expect(endedFor([over])?.id).toBe(1);
    expect(endedFor([over, on])).toBeNull();
    expect(endedFor([{ ...over, id: 3 }, on])?.id).toBe(3);
  });
  it('has keys of its own', () => expect(Object.values(SUPPORT_KEY).filter((k) => 'abdeghijklmnopqrstuvwxy0123456789'.includes(k))).toEqual([]));
});

it('writes POLICE on the closed lanes only', () => {
  const seg = { laneLat: (l: number) => (l - 1) * 32, path: { at: (s: number, lat = 0) => ({ x: s, y: lat }) } };
  for (const lanes of [[1, 2], [0, 1], [2]]) {
    const q = blockWord({ seg, s0: 100, s1: 300, lanes, dir: 1 } as never), lo = seg.laneLat(lanes[0]), hi = seg.laneLat(lanes.at(-1)!);
    expect(q.y - q.w / 2).toBeGreaterThanOrEqual(lo - 16); expect(q.y + q.w / 2).toBeLessThanOrEqual(hi + 16);
  }
});

it('a queue is as good as done only once the time counts', () => {
  const rec = (type: string, stage: string, progress: number | null) => ({ calls: [{ id: 1, type }], mine: { id: 1, stage, progress } }) as unknown as DispatchRec;
  expect([rec('traffic', 'hold', 0), rec('traffic', 'hold', 1), rec('collision', 'hold', null), rec('collision', 'act', 0.5), null].map(partDone)).toEqual([false, true, true, false, false]);
});
