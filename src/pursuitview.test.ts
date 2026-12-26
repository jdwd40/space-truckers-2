/** Pursuits on both parties' screens (#69): the suspect's card at each stage, the officer's line, list and card, and that neither hints at a load. */
import { describe, expect, it } from 'vitest';
import { SURRENDER_KEY, endedStrip, ownPursuit, ownWarning, pursuitCard, pursuitRow, pursuitStrip, suspectCard, wantedList, warningCard } from './pursuitview';
import { callList } from './callview';
import type { PursuitEnd, PursuitView } from './sim/pursuit';

const me = { x: 0, y: 0 };
const view = (o: Partial<PursuitView> = {}): PursuitView => ({
  id: 1, role: 'suspect', state: 'wanted', level: 2, why: 'drove past the stopping place', raised: null, leftS: 0, wait: null,
  area: { x: 0, y: 1000, r: 3000 }, seen: { ageS: 12, by: 'camera' }, outS: 0, needS: 10, end: null, charge: 0, ship: null, ...o,
});
const warning = (o: Partial<PursuitView> = {}) => view({ state: 'warning', level: 0, leftS: 14, area: null, seen: null, ...o });
const ENDS: PursuitEnd[] = ['complied', 'escaped', 'surrendered', 'stopped', 'cancelled', 'gone'];

describe('the suspect', () => {
  it('is warned with the reason, what to do and the time left, and told why the clock stands', () => {
    expect(suspectCard(warning(), me, false)).toMatchObject({ title: 'Last warning: stop now', lines: ['Drove past the stopping place', 'Stop off the road, on the shoulder or in a lay-by'], clock: '14 s before you are wanted', button: null });
    expect(suspectCard(warning({ wait: 'held up in a queue' }), me, false).clock).toBe('Clock stopped: held up in a queue');
    // standing where they cannot get off the road, they can say so
    expect(suspectCard(warning(), me, true)).toMatchObject({ button: 'surrender', live: true });
  });
  it('is shown the level, the way out and how far it is, and what last raised the level', () => {
    const c = suspectCard(view(), me, false);
    expect(c).toMatchObject({ title: 'Wanted: level 2 of 5', lines: ['Leave the area unseen, or stop', 'Drove past the stopping place'], clock: '2.0\u00a0km to its edge', button: 'surrender', live: false, bar: null });
    expect(suspectCard(view({ raised: 'ran a red light' }), me, false).lines[1]).toBe('Ran a red light');
    expect(suspectCard(view(), me, true)).toMatchObject({ live: true, lines: ['Give up, or get away unseen', 'Drove past the stopping place'] });
  });
  it('is told how long they have been out of it unseen, as a number and a bar', () => {
    expect(suspectCard(view({ outS: 4, area: { x: 0, y: 9000, r: 3000 } }), me, false)).toMatchObject({ lines: ['Outside the area: stay unseen'], clock: '4 of 10 s unseen', bar: 0.4 });
  });
  it('has every line in one row beside a button, in the narrowest place it stands', () => {
    // 844x390: 62 px above the button, so four rows of 10 px type, or three and the bar; about 34 letters each
    for (const rest of [true, false]) for (const v of [view(), view({ raised: 'driving on the hard shoulder' }), view({ outS: 4 }), warning(), warning({ wait: 'held up in a queue' })]) {
      const c = suspectCard(v, me, rest);
      if (!c.button) continue;
      const rows = [c.title, ...c.lines, c.clock];
      expect(rows.length).toBeLessThanOrEqual(c.bar === null ? 4 : 3);
      for (const r of rows) expect(r.length, r).toBeLessThanOrEqual(34);
    }
  });
  it('is told how it ended, and what fleeing cost', () => {
    const end = (e: PursuitEnd, charge = 0) => { const c = suspectCard(view({ state: 'ended', end: e, charge }), me, true); expect(c.button).toBeNull(); return [c.title, ...c.lines]; };
    expect(end('surrendered', 200)).toEqual(['You gave yourself up', 'Fleeing cost you ¢200']);
    expect(end('stopped')).toEqual(['You have been stopped']);
    expect(end('escaped')).toEqual(['You got away', 'You are no longer wanted']);
    expect(new Set(ENDS.map((e) => end(e)[0])).size).toBe(ENDS.length);
  });
});

describe('the officer', () => {
  const o = (x: Partial<PursuitView> = {}) => view({ role: 'officer', ...x });
  it('can call off the warning they gave', () => {
    expect(warningCard(warning({ role: 'officer' }))).toMatchObject({ title: 'Final warning given', lines: ['Drove past the stopping place'], clock: '14 s left to stop', button: 'callOff' });
    expect(ownWarning([o(), warning({ id: 2, role: 'officer' })])?.id).toBe(2);
    expect(ownWarning([warning()])).toBeNull();
  });
  it('is told where the suspect was last seen, how long ago and by what', () => {
    expect(pursuitStrip(o(), 4230)).toBe('Wanted: level 2 of 5\nSeen 12 s ago by a camera, 4.2\u00a0km');
    expect(pursuitStrip(o({ ship: 7, seen: { ageS: 0, by: 'patrol' } }), 300)).toBe('Wanted: level 2 of 5 · in sight\nSeen now by a patrol car');
    expect(pursuitRow(o({ seen: { ageS: 80, by: 'camera' } }), 4230)).toBe('Wanted ship, level 2 of 5 · 4.2\u00a0km\nSeen 1 min 20 s ago by a camera');
    expect(pursuitCard(o({ raised: 'speeding' }), 4230)).toEqual({ title: 'Wanted ship: level 2 of 5', sub: 'Drove past the stopping place', lines: ['Seen 12 s ago by a camera, 4.2\u00a0km from you', 'Raised: speeding', 'Search area: 3.0\u00a0km round that place', 'Last seen place only, not where it is now'] });
    expect(new Set(ENDS.map((e) => endedStrip(o({ state: 'ended', end: e })))).size).toBe(ENDS.length);
  });
  it('is told when the driver has lost their connection, everywhere the pursuit is shown', () => {
    const v = o({ away: true });
    expect(pursuitStrip(v, 100)).toMatch(/^Wanted: level 2 of 5 · away\nSeen 12 s ago/);
    expect(pursuitRow(v, 100)).toContain('· away\n');
    expect(pursuitCard(v, 100).lines.at(-1)).toBe('Away: connection lost, still wanted');
    expect(warningCard(warning({ role: 'officer', away: true, wait: 'x' })).clock).toBe('Away: connection lost');
  });
  it('sees the one in sight first, then the highest level, then the freshest; never a warning or their own', () => {
    const list = [o({ id: 1 }), o({ id: 2, level: 4 }), o({ id: 3, level: 4, seen: { ageS: 1, by: 'patrol' } }), o({ id: 4, level: 1, ship: 9 }), warning({ id: 5, role: 'officer' }), view({ id: 6 })];
    expect(wantedList(list).map((v) => v.id)).toEqual([4, 3, 2, 1]);
    expect(ownPursuit(list)?.id).toBe(6);
  });
  it('has wanted ships first in the list of calls', () => {
    const calls = Array.from({ length: 5 }, (_, i) => ({ id: i, type: 'collision' as const, priority: 1 as const, x: 0, y: 0, road: 'R', towards: null, state: 'open' as const, responders: [] }));
    const l = callList({ calls, mine: null }, 'ada', () => 0, [{ id: 9, label: 'w' }]);
    expect([l.title, l.sub, l.rows.length, l.rows[0]]).toEqual(['Calls: 6, 1 wanted', 'Most urgent first, 1 more not shown', 5, { id: 9, label: 'w', wanted: true }]);
  });
});

it('says nothing of a load, to either party, at any stage', () => {
  const said: string[] = [];
  for (const state of ['warning', 'wanted', 'ended'] as const) for (const end of state === 'ended' ? ENDS : [null]) for (const rest of [true, false]) {
    const c = suspectCard(view({ state, end }), me, rest), o = view({ state, end, role: 'officer' });
    said.push(c.title, ...c.lines, c.clock, ...Object.values(warningCard(o)).flat().map(String), endedStrip(o), pursuitStrip(o, 1), pursuitRow(o, 1), JSON.stringify(pursuitCard(o, 1)));
  }
  expect(said.join('\n')).not.toMatch(/load|cargo|illegal|contraband|smuggl|guilty/i);
  expect([...'12345abdwsmenrqv pgi']).not.toContain(SURRENDER_KEY);
});
