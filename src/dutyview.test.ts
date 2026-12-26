/** The duty screens (#72): what the officer's card and the statement say, where they go on each screen, and when one opens by itself. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub);
vi.mock('./radio', () => ({ radio: {} }));
vi.mock('./audio', () => ({ sfx: {} }));

import { dutyCard, dutyCardBox, dutyLayout, dutySheet, overCard, deskButtons, type Rect } from './dutyview';
import { patrolCompact, patrolPhoneLayout } from './patrolhud';
import type { DutyRec } from './sim/duty';
import { bus } from './state';
import { UIScene } from './ui';

/** the worked example of docs/duty-pay.md */
const example: DutyRec = {
  startedMs: 1000, endedMs: 2000, paidMin: 41, dueMin: 0, base: 4100, adjustment: -10, total: 4070, reputation: -3, earlier: 0,
  lines: [
    { atMs: 1, text: 'Bump, your fault', pay: -20, reputation: -1 },
    { atMs: 2, text: 'Wrongful arrest', pay: -150, reputation: -5 },
    { atMs: 3, text: 'Capture, shared by 2', pay: 150, reputation: 3 },
  ],
  counting: false, why: 'the shift has ended', wallet: 4070, standing: -3,
};
const running: DutyRec = { ...example, endedMs: null, counting: true, why: null, dueMin: 2, paidMin: 43 };

describe('what is said', () => {
  it('shows base pay apart from the adjustments, each in plain words with pay and reputation', () => {
    const s = dutySheet(example);
    expect(s.head.map((r) => [r.text, r.pay, r.rep])).toEqual([
      ['Base pay, 41 min on duty', '¢4,100', ''], ['Adjustments', '−¢30', ''], ['Total for the shift', '+¢4,070', 'rep −3'],
    ]);
    expect(s.rows.map((r) => [r.text, r.pay, r.rep])).toEqual([
      ['Poor reputation: taken off your salary', '−¢10', ''], ['Bump, your fault', '−¢20', 'rep −1'],
      ['Wrongful arrest', '−¢150', 'rep −5'], ['Capture, shared by 2', '+¢150', 'rep +3'],
    ]);
    // the listed adjustments add up to the difference between base pay and the total
    expect(-10 - 20 - 150 + 150).toBe(example.total - example.base);
    expect(s.foot).toEqual(['Officer wallet ¢4,070 · reputation −3']);
    const live = dutySheet({ ...running, counting: false, why: 'you are not connected', lines: [], adjustment: 0, total: 4100, earlier: 2 });
    expect(live.title).toBe('This shift so far');
    expect(live.rows.map((r) => r.text)).toEqual(['2 earlier entries, counted in the totals']);
    expect(live.foot).toContain('2 min more on duty, not paid yet');
    expect(live.foot).toContain('Not counting: you are not connected');
    expect(dutySheet({ ...example, lines: [], adjustment: 0 }).rows[0].text).toBe('No adjustments this shift');
  });

  it('gives the running total on the card, and says when time is not counting and why', () => {
    expect(dutyCard(running, false)).toMatchObject({ title: 'Duty pay +¢4,070', sub: 'Time is counting · rep −3\nTap for the statement (U)', paused: false });
    expect(dutyCard(running, true).sub).toBe('Counting · rep −3');
    const idle = { ...running, counting: false, why: 'no control used for 3 minutes' };
    expect(dutyCard(idle, false)).toMatchObject({ sub: 'Not counting: no control used for 3 minutes\nTap for the statement (U)', paused: true });
    expect(dutyCard(idle, true).sub).toBe('Not counting: idle 3 min');
    expect(dutyCard({ ...idle, why: 'you are not connected' }, true).sub).toBe('Not counting: offline');
    expect(dutyCard(idle, true, true)).toMatchObject({ title: 'Pay +¢4,070', sub: 'Not counting\nidle 3 min' });
    // the last shift's statement is not the running total of the next
    for (const s of [null, example]) expect(dutyCard(s, false).title).toBe('On duty');
  });
});

const SIZES: [number, number][] = [[1280, 720], [390, 844], [320, 568], [844, 390], [568, 320]];
const inside = (r: Rect, o: Rect) => r.x >= o.x - 0.01 && r.y >= o.y - 0.01 && r.x + r.w <= o.x + o.w + 0.01 && r.y + r.h <= o.y + o.h + 0.01;
const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('layout', () => {
  it.each(SIZES)('fits the statement on %i×%i with 44 px buttons clear of each other and of the text', (W, H) => {
    for (const rows of [1, 4, 12, 41]) for (const shifts of [1, 5]) for (const foot of [0, 3]) {
      const l = dutyLayout(W, H, rows, shifts, foot), buttons = Object.values(l.buttons);
      expect(inside(l.panel, { x: 0, y: 0, w: W, h: H }), `${W}×${H} ${rows} ${shifts} ${foot}`).toBe(true);
      expect(l.perPage * l.pages).toBeGreaterThanOrEqual(rows);
      expect(!!l.buttons.next).toBe(l.pages > 1);
      expect(!!l.buttons.older).toBe(shifts > 1);
      for (const [i, b] of buttons.entries()) {
        expect(Math.min(b.w, b.h)).toBeGreaterThanOrEqual(44);
        expect(inside(b, l.panel)).toBe(true);
        for (const other of [...buttons.slice(i + 1), ...l.head, l.list, l.foot]) expect(meet(b, other)).toBe(false);
      }
      expect(l.font).toBeGreaterThanOrEqual(12);
    }
  });

  it.each(SIZES)('keeps the buttons under the desk on %i×%i', (W, H) => {
    for (const bottom of [H / 2, H - 12]) for (const n of [1, 2]) {
      const all = deskButtons(W, H, bottom, n);
      for (const q of all) { expect(inside(q, { x: 0, y: 0, w: W, h: H })).toBe(true); expect(Math.min(q.w, q.h)).toBeGreaterThanOrEqual(44); }
      if (n === 2) expect(meet(all[0], all[1])).toBe(false);
    }
  });

  it.each(SIZES.filter(([W, H]) => patrolCompact(W, H)))('keeps the phone card on %i×%i off the patrol controls', (W, H) => {
    const u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720)));
    const card = dutyCardBox(W, u, true), map = { x: W - 386 * u, y: 79 * u, w: 112 * u, h: 40 * u };
    expect(meet(card, map)).toBe(false);
    expect(card.w).toBeGreaterThanOrEqual(90);
    const L = patrolPhoneLayout(W, H, { bottom: H - 100, navLeft: W - 130, top: W < H ? 232 * u + 118 : 170 * u, banner: H - 250 });
    for (const q of [L.status, L.lights, L.siren, L.more, L.backup]) expect(meet(card, q)).toBe(false);
  });
});

describe('the statement at the end of a shift', () => {
  const scene = (pstate = 'drive') => {
    const ui = Object.create(UIScene.prototype), open = vi.fn();
    Object.assign(ui, { world: { statement: null as DutyRec | null, duty: 'patrol', pstate, sectorOpen: false }, last: {}, sheet: null, shiftSeen: null, shiftOver: false, over: null, modal: null, hqDesk: null, quoteOpen: false, openSheet: open, giveZ: { input: {} } });
    return { ui, open, see: (s: DutyRec | null, duty: string | null = s?.endedMs ? null : 'patrol') => { ui.world.statement = s; ui.world.duty = duty; ui.watchShift(); } };
  };

  it('never opens over a truck that has driven off: the card offers it instead, and U opens it', () => {
    const { ui, open, see } = scene();
    see(running); see(example); see(example);
    expect(open).not.toHaveBeenCalled();
    expect(ui.over).not.toBeNull();
    ui.onKey({ key: 'u' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(overCard(example, false)).toMatchObject({ title: 'Shift over +¢4,070', sub: 'Statement ▸  (U)' });
    expect(overCard(example, true, true)).toMatchObject({ title: 'Over +¢4,070', sub: 'Statement ▸' });
    // parking later does not spring it on the driver
    ui.world.pstate = 'hq'; see(example);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('keeps off the road when the end arrives before the page hears the duty and the parking are over', () => {
    const { ui, open, see } = scene('hq');
    see(running); see(example, 'patrol'); see(example, 'patrol');
    expect(open).not.toHaveBeenCalled();
    expect(ui.over).not.toBeNull();
    ui.world.pstate = 'drive'; see(example);
    expect(open).not.toHaveBeenCalled();
    expect(ui.over).not.toBeNull();
  });

  it('opens by itself over the HQ desk, once, and not for a shift this page never saw', () => {
    const a = scene('hq');
    a.see(running); a.see(example);
    a.ui.hqDesk = {}; a.see(example); a.see(example);
    expect(a.open).toHaveBeenCalledTimes(1);
    const b = scene('hq');
    b.ui.hqDesk = {}; b.see(example); b.see(example);
    expect(b.open).not.toHaveBeenCalled();
    expect(b.ui.over).toBeNull();
  });

  it('takes only its closing keys on the road, so Brake and the lane keys still drive', () => {
    const { ui } = scene(), press = vi.fn();
    Object.assign(ui, { sheet: { desk: null }, sheetPress: press });
    // through the page's own key handler, to the drive
    const sent: string[] = [];
    const emit = vi.spyOn(bus, 'emit').mockImplementation(((what: string) => (sent.push(what), true)) as never);
    Object.assign(ui, { modal: {}, giveAsk: null, board: null, shady: null });
    for (const key of [' ', 'b', 'a', 'd', 'ArrowLeft', 'ArrowRight', '1']) ui.onKey({ key });
    expect(sent).toEqual(['brake', 'brake', 'lane', 'lane', 'lane', 'lane', 'speed']);
    emit.mockRestore();
    expect(press).not.toHaveBeenCalled();
    for (const k of ['escape', 'enter', 'u']) expect(ui.sheetKey(k)).toBe(true);
    ui.world.pstate = 'hq';
    expect(ui.sheetKey('arrowdown')).toBe(true);
    expect(press.mock.calls.at(-1)).toEqual(['next']);
  });
});
