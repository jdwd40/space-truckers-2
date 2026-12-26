import { describe, expect, it } from 'vitest';
import { canCheck, placeFace, shipChosen, shipName, shipsAhead, stopCard, type Ahead } from './stopview';
import { plainRefusal } from './boardgate';
import type { StopView } from './sim/stop';

const ship = (id: number, x: number, o: Partial<Ahead> = {}): Ahead => ({ id, x, y: 0, h: 0, type: 'rig', isPlayer: false, livery: 'truck', dead: false, lane: 1, state: 'drive', seg: { road: 'M1' }, ...o });
const me = ship(1, 0, { isPlayer: true, livery: 'patrol' });
const view = (o: Partial<StopView> = {}): StopView => ({ id: 3, role: 'driver', state: 'ordered', dir: 'nearest', place: { kind: 'shoulder', name: 'hard shoulder on Polar Express', dist: 1200 }, leftS: 38, wait: null, why: null, ship: 9, ...o });

describe('the ship an officer deals with', () => {
  const list = [me, ship(2, 100, { type: 'taxi' }), ship(3, 200), ship(4, 300, { type: 'bus' }), ship(5, 60, { type: 'police' }), ship(6, 70, { type: 'tow' }), ship(7, 80, { isPlayer: true, livery: 'patrol' }), ship(8, 50, { lane: 4 }), ship(9, 600), ship(10, -40)];
  it('is any vehicle ahead and in reach but police, crews and officers, those within two lanes first', () => {
    expect(shipsAhead(me, list).map((v) => v.id)).toEqual([2, 3, 4, 8]);
  });
  it('is the one picked while it is still ahead, else the nearest that can be checked, else the nearest', () => {
    expect(shipChosen(me, list, 4)?.id).toBe(4);
    expect(shipChosen(me, list, 9)?.id).toBe(3);
    expect(shipChosen(me, list.filter((v) => canCheck(v) === false || v === me), null)?.id).toBe(2);
    expect(shipChosen(me, [me], 4)).toBeNull();
  });
  it('is named by what anybody can see', () => {
    expect([{ type: 'long', isPlayer: false }, { type: 'player', isPlayer: true }, { type: 'bus', isPlayer: false }, { type: 'pod', isPlayer: false }].map(shipName)).toEqual(['long hauler', 'rig', 'bus', 'small ship']);
  });
});

describe('the guidance card', () => {
  it('gives both drivers the same place, distance and clock', () => {
    const d = stopCard(view()), o = stopCard(view({ role: 'officer' }));
    for (const c of [d, o]) { expect(c.lines[0]).toBe('hard shoulder on Polar Express, 1.2\u00a0km'); expect(c.clock).toContain('38 s left'); }
    expect(d.title).toBe('Police: pull over'); expect(d.lines[1]).toContain('hard shoulder, then brake'); expect(d.button).toBeNull();
    expect(o.button).toBe('Cancel stop'); expect(stopCard(view({ role: 'officer', state: 'stopped', place: null })).button).toBe('Release');
  });
  it('says why the clock stands still, for both', () => {
    for (const role of ['driver', 'officer'] as const) expect(stopCard(view({ role, wait: 'no safe place in reach', place: null })).clock).toBe('Clock stopped: no safe place in reach');
  });
  it('tells both what Follow Me asks of them, with no clock', () => {
    const d = stopCard(view({ dir: 'follow', place: null })), o = stopCard(view({ dir: 'follow', place: null, role: 'officer' }));
    expect(d.title).toContain('follow the patrol car'); expect(o.lines[0]).toContain('lead it'); expect([d.clock, o.clock]).toEqual(['', '']);
  });
  it('says how it ended and offers nothing more', () => {
    for (const role of ['driver', 'officer'] as const) for (const state of ['refused', 'cancelled'] as const) {
      const c = stopCard(view({ role, state, place: null, leftS: 0, why: 'did not stop in time' }));
      expect(c.lines).toEqual(['Did not stop in time']); expect([c.clock, c.button]).toEqual(['', null]);
    }
    expect(stopCard(view({ state: 'released', place: null })).title).toBe('You are free to go');
  });
  it('tells both parties the same reason for a wrongful arrest, and what became of the load after an arrest', () => {
    for (const [state, why] of [['released', 'wrongful arrest: no evidence was found'], ['arrested', 'the load has been confiscated']] as const) for (const role of ['driver', 'officer'] as const) {
      expect(stopCard(view({ role, state, place: null, why }))).toMatchObject({ lines: [why[0].toUpperCase() + why.slice(1)], button: null });
    }
  });
  it('never speaks of guilt', () => {
    const all = (['ordered', 'complying', 'stopped', 'refused', 'cancelled', 'released'] as const).flatMap((state) => (['driver', 'officer'] as const).flatMap((role) => (['nearest', 'follow'] as const).map((dir) => stopCard(view({ state, role, dir, why: 'x' })))));
    expect(JSON.stringify(all)).not.toMatch(/suspect|criminal|guilt|wanted|illegal|smuggl/i);
  });
  it('names a place on its button in two short lines', () => {
    expect(placeFace({ kind: 'layby', name: 'Dusty Rest', dist: 850 })).toBe('Lay-by\n850\u00a0m'); expect(placeFace(undefined)).toBe('No other\nplace');
    // not known yet is not the same as none
    expect(placeFace(undefined, false)).toBe('Asking …');
  });
});

it('a refused control is told by its rule, never in the words of the network', () => {
  expect(plainRefusal({ code: 'illegal', why: 'put your lights on first' })).toBe('put your lights on first');
  expect(plainRefusal({ code: 'stale', why: 'that input is too old' })).toBe('That did not get through. Please try again.');
});
