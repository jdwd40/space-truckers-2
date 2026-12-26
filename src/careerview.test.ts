/** The career page (#73): what it says of rank, goals and fleet, where it goes on each screen, and keys that reach it. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub);
vi.mock('./radio', () => ({ radio: {} }));
vi.mock('./audio', () => ({ sfx: { click() {} } }));

import { careerBlocks, careerLayout, goalLine, lockedRow, lockSize, paginate, shortLock } from './careerview';
import type { Rect } from './dutyview';
import { careerOf, newWork, promotion } from './sim/career';
import { fleetFor, type OfficerStanding } from './sim/fleet';
import { PAY_RATE } from './sim/duty';
import { UIScene } from './ui';

const officer = (over: Partial<OfficerStanding> = {}): OfficerStanding => ({ rank: 0, reputation: 3, work: { ...newWork(), salary: 30 * PAY_RATE, inspections: 2, collisions: 1 }, ...over });

describe('what is said', () => {
  it('gives each goal as have of need, and marks the missing ones in words', () => {
    const o = officer(), blocks = careerBlocks(careerOf(o), fleetFor(o), o.reputation);
    expect(blocks.filter((b) => b.tone === 'met' || b.tone === 'missing').map((b) => [b.text, b.mark])).toEqual([
      ['Paid minutes on duty: 30 of 30', '✓ met'], ['Professional reputation: 3 of 4', '✗ 1 to go'], ['Inspections completed: 2 of 2', '✓ met'],
      ['Motorists helped: 0 of 1', '✗ 1 to go'], ['Collisions attended: 1 of 1', '✓ met'],
    ]);
    expect(blocks[0]).toMatchObject({ text: 'Rank: Probationary Officer' });
    expect(blocks[1].text).toBe('Next rank: Patrol Officer');
    expect(goalLine({ id: 'captures', have: 9, need: 3 })).toMatchObject({ met: true, mark: '✓ met' });
    expect(promotion(o)).toBeNull();
  });

  it('says what each vehicle does, and exactly why one is locked', () => {
    const o = officer(), fleet = fleetFor(o), blocks = careerBlocks(careerOf(o), fleet, o.reputation);
    const cars = blocks.filter((b) => b.tone === 'open' || b.tone === 'locked');
    expect(cars.map((b) => [b.text, b.mark])).toEqual([['Patrol car', '✓ Open'], ['Interceptor', 'Locked'], ['Inspection unit', 'Locked'], ['Heavy response', 'Locked']]);
    expect(cars[0].more).toBe('All basic police work');
    for (const [i, f] of fleet.entries()) if (f.locked) expect(cars[i].more).toBe(`${f.ability}\nLocked: ${f.locked}`);
  });

  it('cuts a reason to a few words for the desk, naming only what is missing', () => {
    const lock = (o: Partial<OfficerStanding>, id: string) => shortLock(fleetFor(officer(o)).find((f) => f.id === id)!.locked!);
    expect(lock({}, 'inspection')).toBe('Locked: Sergeant, reputation 35');
    expect(lock({ rank: 3, reputation: 3 }, 'inspection')).toBe('Locked: reputation 35');
    expect(lock({ rank: 0, reputation: 90 }, 'heavy')).toBe('Locked: Inspector');
    expect(lock({}, 'interceptor')).toBe('Locked: Senior Patrol Officer, reputation 15');
  });

  it('announces a promotion first, and has no goals left at the top', () => {
    const o = officer({ rank: 1 });
    expect(careerBlocks({ ...careerOf(o), promoted: ['Patrol Officer'] }, fleetFor(o), 4)[0]).toMatchObject({ text: '★ Promoted to Patrol Officer', tone: 'good' });
    const top = officer({ rank: 6, reputation: -2 }), blocks = careerBlocks(careerOf(top), fleetFor(top), top.reputation);
    expect(blocks[0].more).toBe('Professional reputation −2');
    expect(blocks[1].text).toBe('You hold the top rank.');
  });
});

const SIZES: [number, number][] = [[1280, 720], [390, 844], [320, 568], [844, 390], [568, 320]];
const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('layout', () => {
  it.each(SIZES)('keeps the page and its 44 px buttons on %i×%i, clear of the words', (W, H) => {
    const l = careerLayout(W, H), buttons = Object.values(l.buttons);
    expect(l.panel.x >= 0 && l.panel.y >= 0 && l.panel.x + l.panel.w <= W && l.panel.y + l.panel.h <= H).toBe(true);
    expect(l.font).toBeGreaterThanOrEqual(12);
    for (const [i, b] of buttons.entries()) {
      expect(Math.min(b.w, b.h)).toBeGreaterThanOrEqual(44);
      expect(b.x >= l.panel.x && b.x + b.w <= l.panel.x + l.panel.w && b.y + b.h <= l.panel.y + l.panel.h).toBe(true);
      for (const o of [...buttons.slice(i + 1), l.body]) expect(meet(b, o)).toBe(false);
    }
    // room for the tallest block: a locked vehicle, four lines of it
    expect(l.body.h).toBeGreaterThanOrEqual(5 * (l.font + 6));
  });

  it.each(SIZES)('keeps a locked row of the desk inside its row on %i×%i', (W, H) => {
    // the desk's own sizes (openHQ): a row of 60 units with 8 between, its name at 17
    const u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720))), h = 52 * u, line = (size: number) => Math.ceil(size * 1.2);
    for (const reasonLines of [1, 2, 3]) {
      const nameH = line(Math.round(17 * u)), fullH = reasonLines * line(Math.round(12 * u));
      const short = 30 * u + fullH > h, at = lockedRow(100, h, u, nameH, fullH, short ? line(lockSize(u)) : fullH);
      expect(at.short).toBe(short);
      expect(at.nameY).toBeGreaterThanOrEqual(100);
      expect(at.lineY).toBeGreaterThanOrEqual(at.nameY + nameH - 1);
      expect(at.lineY + (short ? line(lockSize(u)) : fullH)).toBeLessThanOrEqual(100 + h + 1);
    }
    expect(lockSize(u)).toBeGreaterThanOrEqual(12);
  });

  it('puts every block on one page, in order, and no page over its room', () => {
    const heights = [30, 30, 20, 20, 20, 90, 60, 60];
    const pages = paginate(heights, 140, 8);
    expect(pages.flat()).toEqual(heights.map((_, i) => i));
    for (const p of pages) expect(p.reduce((h, i) => h + heights[i] + 8, -8)).toBeLessThanOrEqual(140);
    expect(paginate([500], 140, 8)).toEqual([[0]]);
  });
});

describe('the keys', () => {
  it('opens the page from the desk with C, pages it, and goes back with Esc', () => {
    const open = vi.fn(), press = vi.fn(), ui = Object.create(UIScene.prototype);
    Object.assign(ui, { sheet: null, career: null, hqDesk: { role: 'trucker', blockers: [], fleet: [] }, openCareer: open, careerPress: press });
    ui.onKey({ key: 'c' });
    expect(open).toHaveBeenCalledWith(ui.hqDesk);
    ui.career = {}; ui.hqDesk = null;
    for (const key of ['ArrowDown', 'ArrowUp', 'Escape', 'c']) ui.onKey({ key });
    expect(press.mock.calls.map((c) => c[0])).toEqual(['next', 'prev', 'back', 'back']);
  });
});
