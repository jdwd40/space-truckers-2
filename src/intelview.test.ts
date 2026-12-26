import { describe, expect, it } from 'vitest';
import { CAUTION, MARKER_PX, ageText, answerLines, compareLine, descText, markerAt, markers, matches, shipCard, shipToCheck, sightingCard, type Near } from './intelview';
import { compare, type Registration, type Sighting } from './sim/sightings';

const reg: Registration = { plate: 'KX419T', kind: 'tanker', colour: 'silver', trailers: 1, keeper: 'Corsair Haulage', offences: [] };
const seen = (id: number, o: Partial<Sighting['desc']> = {}, s: Partial<Sighting> = {}): Sighting => ({
  id, source: 'report', atMs: 1000, x: 0, y: 0, h: 0, road: 'M1', towards: 'Vesta', dest: null, speed: null, limit: null, pinned: false,
  desc: { kind: 'tanker', colour: 'silver', trailers: 1, plate: 'K?4??T', ...o }, ...s,
});
const ship = (id: number, x: number, o: Partial<Near> = {}): Near => ({ id, x, y: 0, h: 0, type: 'rig', isPlayer: false, livery: 'truck', dead: false, seg: { road: 'M1' }, ...o });

describe('the ship a check asks about', () => {
  const me = ship(1, 0, { isPlayer: true, livery: 'patrol' });
  it('is the nearest cargo ship or driver ahead on the same carriageway', () => {
    expect(shipToCheck(me, [me, ship(2, 300), ship(3, 200)])?.id).toBe(3);
    expect(shipToCheck(me, [ship(4, 100, { type: 'player', isPlayer: true })])?.id).toBe(4);
  });
  it('is never one that cannot be looked up', () => {
    const no = [ship(2, -50), ship(3, 100, { type: 'taxi' }), ship(4, 100, { type: 'police' }), ship(5, 100, { isPlayer: true, livery: 'patrol' }), ship(6, 100, { h: Math.PI }), ship(7, 100, { seg: { road: 'M2' } }), ship(8, 440), ship(9, 100, { dead: true })];
    expect(shipToCheck(me, no)).toBeNull();
  });
});

describe('what the screens say', () => {
  it('describes only what was made out', () => {
    expect(descText(seen(1).desc)).toBe('silver tanker, 1 trailer, plate K?4 ??T');
    expect(descText({ kind: null, colour: null, trailers: null, plate: '??????' })).toBe('ship, plate not seen');
    expect([ageText(50_000), ageText(120_000), ageText(130_000)]).toEqual(['50 s ago', '2 min ago', '2 min 10 s ago']);
  });
  it('matches a ship only with sightings nothing contradicts, the fullest first', () => {
    const list = [seen(1, { colour: null }), seen(2), seen(3, { plate: 'Z?4??T' }), seen(4, { kind: 'van' })];
    expect(matches(reg, list)).toEqual([{ id: 2, fits: 4, of: 4 }, { id: 1, fits: 3, of: 3 }]);
    expect(answerLines(reg, [seen(1, { colour: null })]).fit).toBe('Fits sighting 1 (3 of 4 details)');
    expect(answerLines(reg, [seen(3, { kind: 'van' })]).fit).toBe('Fits no sighting');
    expect(answerLines(reg, []).fit).toBe('No sightings to compare');
  });
  it('gives each row of a comparison a sign and a word', () => {
    expect(compare(seen(1, { kind: 'van', colour: null }).desc, reg).map(compareLine)).toEqual([
      '✓  Plate: KX4 19T fits K?4 ??T', '✗  Type: tanker differs from van', '–  Colour: silver (not in the sighting)', '✓  Trailers: 1 fits 1',
    ]);
  });
  it('says a match is no proof, and never speaks of guilt', () => {
    const name = () => 'Vesta', cards = [shipCard(reg, seen(1), 5000), shipCard({ ...reg, offences: [{ atMs: 1000, road: 'M1', speed: 200, limit: 150 }] }, null, 5000), sightingCard(seen(1, {}, { dest: 'vesta' }), 5000, name), sightingCard(seen(2, {}, { source: 'camera', speed: 200, limit: 150 }), 90_000, name)];
    expect(cards[0].lines).toContain(CAUTION);
    expect(cards[2].lines).toContain('Said to be going to Vesta');
    expect(cards[3].sub).toContain('getting old');
    expect(JSON.stringify([cards, answerLines(reg, [seen(1)])])).not.toMatch(/suspect|criminal|guilt|wanted|illegal|smuggl/i);
  });
});

describe('the markers', () => {
  it('stand apart when sightings share a place, and each can be tapped', () => {
    for (const px of [1, 40]) {
      const m = markers([seen(3), seen(1), seen(2), seen(4, {}, { x: 9000 })], px);
      expect(m.map((x) => x.s.id)).toEqual([1, 2, 3, 4]);
      for (const a of m) { for (const b of m) if (a !== b) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(2 * MARKER_PX * px); expect(markerAt(m, a.x, a.y, px)).toBe(a); }
      expect(markerAt(m, 0, 60 * px, px)).toBeNull();
    }
  });
});
