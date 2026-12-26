/**
 * Patrol controls on the HUD (#61): the keys and labels, the double-press guard, the gate (on a shift, in a department
 * car, online, driving), and the authority's refusals reaching the driver as a toast through a real client.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({
  default: { Events: { EventEmitter: class { emit() {} } }, Scene: class {} },
}));

import { WorldScene } from './world';
import { driveBarLayout, uprightPhone } from './drivebar';
import { G } from './state';
import { PATROL_MOVES } from './sim/patrol';
import type { BackupRec, BackupState } from './sim/backup';
import { SUPPORT_W } from './supportview';
import { MOVE_KEY, MOVE_LABEL, PATROL_HELP, TOGGLE_WAIT_MS, askBackup, backupFace, TOUCH_MIN, moveDimmed, patrolCompact, patrolKey, patrolPhoneLayout, patrolStatus, rigArea, type Rect } from './patrolhud';
import { SHIP_CHOICES, choiceGrid, shipChoiceLayout, stopCardLayout } from './stopview';
import { recordLayout } from './inspectview';
import { Authority } from './multiplayer/authority';
import { LocalNet } from './multiplayer/link';

const off = { beacons: false, siren: false }, lit = { beacons: true, siren: false };
const rec = (state: BackupState): BackupRec => ({ state, unit: 0, name: 'Unit 3', eta: 40, why: '' });

describe('patrol keys and labels', () => {
  it('maps L, H and 6 to 0, leaves the speed and driving keys alone, and names every manoeuvre', () => {
    expect(patrolKey('L', off, null, 0)).toEqual({ k: 'lights', on: true });
    expect(patrolKey('l', lit, null, 0)).toEqual({ k: 'lights', on: false });
    expect(patrolKey('h', lit, null, 0)).toEqual({ k: 'siren', on: true });
    expect(PATROL_MOVES.map((m) => patrolKey(MOVE_KEY[m], lit, null, 0))).toEqual(PATROL_MOVES.map((m) => ({ k: 'move', m })));
    expect(patrolKey('k', off, null, 0)).toEqual({ k: 'backup', on: true });
    expect(patrolKey('K', { ...off, backup: rec('assigned') }, null, 0)).toEqual({ k: 'backup', on: false });
    for (const k of ['1', '5', 'a', 'd', 'w', 's', 'b', ' ', 'm', 'e', 'r', 'q', 'n', 'v', 'p']) expect(patrolKey(k, lit, null, 0)).toBeNull();
    expect(new Set(Object.values(MOVE_KEY)).size).toBe(PATROL_MOVES.length);
    for (const m of PATROL_MOVES) { expect(MOVE_LABEL[m]).toBeTruthy(); expect(PATROL_HELP).toContain(`${MOVE_KEY[m]} `); }
  });

  it('asks a toggle once until the authority answers, then again', () => {
    const wait = { k: 'lights' as const, was: false, at: 1000 };
    expect(patrolKey('l', off, wait, 1500)).toBeNull();
    // the state changed: the next press asks for the opposite at once
    expect(patrolKey('l', lit, wait, 1500)).toEqual({ k: 'lights', on: false });
    // no answer in time (a lost or refused control): it may be asked again
    expect(patrolKey('l', off, wait, 1000 + TOGGLE_WAIT_MS)).toEqual({ k: 'lights', on: true });
    // a wait on the lights does not hold the siren, and manoeuvres are never held
    expect(patrolKey('h', lit, { ...wait, was: true }, 1200)).toEqual({ k: 'siren', on: true });
    expect(patrolKey('8', off, wait, 1200)).toEqual({ k: 'move', m: 'uturn' });
  });

  it('says both states in words, and shows which manoeuvres wait for the lights', () => {
    expect(patrolStatus(false, false)).toBe('Lights off · Siren off');
    expect(patrolStatus(true, true)).toBe('Lights ON · Siren ON');
    expect(PATROL_MOVES.filter((m) => moveDimmed(m, false))).toEqual(['shoulder', 'emergency', 'uturn', 'contraflow']);
    expect(PATROL_MOVES.filter((m) => moveDimmed(m, true))).toEqual([]);
  });
});

describe('the backup button', () => {
  it('asks once until the authority answers, and then offers to cancel or release', () => {
    const wait = { k: 'backup' as const, was: false, at: 1000 };
    expect(askBackup(null, wait, 1500)).toBeNull();
    expect(askBackup(rec('pending'), wait, 1500)).toEqual({ k: 'backup', on: false });
    expect(askBackup(null, wait, 1000 + TOGGLE_WAIT_MS)).toEqual({ k: 'backup', on: true });
    expect(['pending', 'assigned', 'arrived', 'unavailable'].map((s) => backupFace(rec(s as BackupState)))).toEqual(['CANCEL\nBACKUP', 'CANCEL\nBACKUP', 'RELEASE\nUNIT', 'CANCEL\nBACKUP']);
    expect(backupFace(null)).toBe('BACKUP\nASK');
  });
});

describe('the patrol controls on a phone', () => {
  const hit = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  /** the rest of the HUD as ui.ts lays it out at this size */
  const hud = (W: number, H: number) => {
    const u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720))), portrait = W < H * 0.8, NR = Math.round(112 * u);
    const bu = portrait ? Math.max(u, Math.min(1.1, (W - 16) / 330)) : u, nav = { x: W - 22 * u - NR * 2, y: H - 22 * u - NR * 2 - 14 * u, w: NR * 2, h: NR * 2 + 14 * u };
    const banner = portrait ? { x: (W - 330 * bu) / 2, y: 232 * u, w: 330 * bu, h: 118 * bu } : { x: W - 344 * u, y: nav.y - 12 * u - 118 * u, w: 330 * u, h: 118 * u };
    const controls: Rect[] = [nav, { x: 0, y: H - 128 * u, w: W, h: 128 * u }];
    const cards: Rect[] = [banner, { x: 14 * u, y: 14 * u, w: 300 * u, h: 156 * u }, { x: W - 360 * u - 26 * u, y: 14 * u, w: 372 * u, h: 112 * u }];
    let bottom = H - 136 * u - (W < H ? 14 : 0), navLeft = nav.x;
    // upright, the bottom of the screen is the driving controls of #97, and the patrol buttons stand on them
    if (uprightPhone(W, H)) {
      const bar = driveBarLayout(W, H), { x, y, R } = bar.nav;
      controls.splice(0, controls.length, ...bar.speeds, bar.brake, ...bar.lanes, bar.limit, bar.readout, { x: x - R, y: y - R, w: 2 * R, h: 2 * R });
      bottom = bar.patrolBottom; navLeft = x - R;
    }
    const room = { bottom, navLeft, top: W < H ? banner.y + banner.h : 170 * u, banner: banner.y };
    return { controls, cards, banner, L: patrolPhoneLayout(W, H, room), S: shipChoiceLayout(W, H, room), grid: choiceGrid(W, H, room) };
  };
  const sizes: [number, number][] = [[320, 568], [568, 320], [600, 400], [360, 640], [390, 844], [430, 932], [667, 375], [844, 390], [932, 430]];

  it.each(sizes)('at %i by %i: clear of the car, the accident view and the other controls, and a finger wide', (W, H) => {
    expect(patrolCompact(W, H)).toBe(true);
    const { L, controls, cards } = hud(W, H), tiny = Math.min(W, H) <= 320, always = [L.lights, L.siren, L.more, L.backup], all = [...always, ...L.moves, L.check];
    // the backup status line: on screen, and clear of the car, the cards, the controls and every button that stays
    const s = L.status;
    expect(s.x >= 0 && s.y >= 0 && s.x + s.w <= W && s.y + s.h <= H).toBe(true);
    for (const o of [...controls, ...cards, ...always, rigArea(W, H, false), rigArea(W, H, true)]) expect(hit(s, o), JSON.stringify([s, o])).toBe(false);
    expect(L.moves.length).toBe(PATROL_MOVES.length);
    for (const b of all) {
      expect(Math.min(b.w, b.h)).toBeGreaterThanOrEqual(TOUCH_MIN);
      expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= W && b.y + b.h <= H).toBe(true);
      expect(hit(b, rigArea(W, H, false))).toBe(false);
      for (const o of controls) expect(hit(b, o), JSON.stringify([b, o])).toBe(false);
      // on the smallest phones the manoeuvres, while open, may lie over the cards at the top
      if (!tiny || always.includes(b)) for (const o of cards) expect(hit(b, o), JSON.stringify([b, o])).toBe(false);
      for (const c of all) if (c !== b) expect(hit(b, c)).toBe(false);
    }
    // the manoeuvres close in an accident; the three that stay keep clear of that view too
    for (const b of always) expect(hit(b, rigArea(W, H, true))).toBe(false);
  });

  it.each(sizes)('at %i by %i: the choices for a stop are a finger wide and clear of the car, the controls and each other', (W, H) => {
    // (the eighth cell is used at a stopped vehicle, #67)
    const { S, L, controls, cards, banner, grid } = hud(W, H), all = [...SHIP_CHOICES.map((k) => S[k]), grid[7]], tiny = Math.min(W, H) <= 320;
    // an officer has no job, so the card at the top left is the short one
    const u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720))); cards[1].h = 134 * u;
    for (const b of all) {
      // the road ahead and the ship on it stay in view: upright, the sat-nav banner gives its place; on its side, they are left of the road
      expect(W < H ? b.y >= banner.y && b.y + b.h <= banner.y + banner.h : b.x + b.w <= Math.max(292, W * 0.37)).toBe(true);
      expect(Math.min(b.w, b.h)).toBeGreaterThanOrEqual(TOUCH_MIN);
      expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= W && b.y + b.h <= H).toBe(true);
      for (const o of [rigArea(W, H, false), ...controls, L.lights, L.siren, L.more, L.backup, ...all.filter((x) => x !== b), ...(tiny ? [] : cards.filter((c) => W > H || c !== banner))]) expect(hit(b, o), JSON.stringify([b, o])).toBe(false);
    }
  });

  it.each([...sizes, [1280, 720], [1024, 768], [768, 1024]] as [number, number][])('at %i by %i: the guidance card is on screen, and its button a finger wide and clear of the car and the controls', (W, H) => {
    const { banner, controls, L } = hud(W, H);
    // three or four lines of text, as narrow as the card makes them
    for (const lines of [3, 4]) for (const button of [true, false]) {
      const l = stopCardLayout(W, H, banner, (w) => Math.ceil((lines * 170) / Math.min(w, 170)) * 15, button), inside = (r: Rect) => r.x >= l.box.x && r.y >= l.box.y && r.x + r.w <= l.box.x + l.box.w + 0.01 && r.y + r.h <= l.box.y + l.box.h + 0.01;
      expect(l.box.x >= 0 && l.box.y >= 0 && l.box.x + l.box.w <= W && l.box.y + l.box.h <= H).toBe(true);
      for (const o of [...controls, ...(patrolCompact(W, H) ? [L.lights, L.siren, L.more, L.backup] : [])]) expect(hit(l.box, o), JSON.stringify([l.box, o])).toBe(false);
      if (W < H) expect(hit(l.box, rigArea(W, H, false))).toBe(false);
      expect(!!l.button).toBe(button);
      if (l.button) { expect(Math.min(l.button.w, l.button.h)).toBeGreaterThanOrEqual(TOUCH_MIN); expect(inside(l.button)).toBe(true); expect(hit(l.button, { x: l.text.x, y: l.text.y, w: l.text.w, h: 10 })).toBe(false); }
    }
  });

  it.each([...sizes, [1280, 720], [1024, 768], [768, 1024]] as [number, number][])('at %i by %i: the record of an inspection is on screen, with its buttons a finger wide and clear of the words, the car and the controls', (W, H) => {
    const { banner, controls, L } = hud(W, H), u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720)));
    for (const [n, side] of [[1], [2], [2, SUPPORT_W]]) {
      const l = recordLayout(W, H, u, banner, n, side);
      // a title and two lines of a small text at the least
      expect(l.room).toBeGreaterThanOrEqual(46);
      // and with one button four rows of 10 px type, 12 high and 3 apart: the wanted card (#69), whose last row fell behind it
      if (n === 1) expect(l.room).toBeGreaterThanOrEqual(4 * 12 + 3 * 3);
      for (const textH of [20, l.room]) {
        const box = l.box(textH), text = { x: box.x + 8, y: box.y + 8, w: l.width, h: textH }, buttons = l.buttons(box);
        expect(box.x >= 0 && box.y >= 0 && box.x + box.w <= W && box.y + box.h <= H).toBe(true);
        expect(text.y + text.h).toBeLessThanOrEqual(box.y + box.h);
        for (const o of [...controls, ...(patrolCompact(W, H) ? [L.lights, L.siren, L.more, L.backup] : []), ...(W < H ? [rigArea(W, H, false)] : [])]) expect(hit(box, o), JSON.stringify([box, o])).toBe(false);
        for (const b of buttons) {
          expect(Math.min(b.w, b.h)).toBeGreaterThanOrEqual(TOUCH_MIN);
          expect(b.x >= box.x && b.y >= box.y && b.x + b.w <= box.x + box.w && b.y + b.h <= box.y + box.h + 0.01, JSON.stringify([b, box])).toBe(true);
          expect(hit(b, text), JSON.stringify([b, text])).toBe(false);
          for (const o of buttons) if (o !== b) expect(hit(b, o)).toBe(false);
        }
      }
    }
  });

  it('leaves the desktop panel as it was', () => {
    for (const [W, H] of [[1280, 720], [1920, 1080], [1024, 768], [768, 1024]]) expect(patrolCompact(W, H)).toBe(false);
  });
});

/** a bare scene whose driver is on duty (or not) in a car of `livery`, with or without a shared-world client */
function scene(o: { shared: boolean; duty: string | null; livery: 'truck' | 'patrol' }) {
  const s = new WorldScene();
  const driver = { duty: o.duty ? { vehicle: o.duty } : null, veh: { livery: o.livery, beacons: true, siren: false }, drain: () => [] };
  const sent: unknown[] = [];
  const set = (k: string, v: unknown) => Object.defineProperty(s, k, { value: v, writable: true, configurable: true });
  set('driver', driver); set('sim', { events: [] }); set('mp', o.shared ? { control: (a: unknown) => sent.push(a) } : null);
  return { s, sent };
}

describe('the patrol controls in the world', () => {
  it('apply only online, on a shift, in a department car, while driving; otherwise nothing is sent', () => {
    const was = G.mode;
    try {
      G.mode = 'drive';
      const on = scene({ shared: true, duty: 'patrol', livery: 'patrol' });
      expect(on.s.onPatrol).toBe(true);
      expect({ beacons: on.s.beacons, siren: on.s.siren }).toEqual({ beacons: true, siren: false });
      on.s.patrolControl({ k: 'siren', on: true });
      on.s.patrolControl({ k: 'move', m: 'rejoin' });
      expect(on.sent).toEqual([{ k: 'siren', on: true }, { k: 'move', m: 'rejoin' }]);
      for (const o of [{ shared: false, duty: 'patrol', livery: 'patrol' as const }, { shared: true, duty: null, livery: 'truck' as const }, { shared: true, duty: 'patrol', livery: 'truck' as const }]) {
        const t = scene(o);
        expect(t.s.onPatrol).toBe(false);
        t.s.patrolControl({ k: 'lights', on: true });
        expect(t.sent).toEqual([]);
      }
      G.mode = 'board';
      expect(on.s.onPatrol).toBe(false);
    } finally { G.mode = was; }
  });

  it("tells the officer why the authority refused a control, through a real client, and keeps showing its state", () => {
    const authority = new Authority({ seed: 11, roadworks: false });
    authority.connect('a1', { name: 'ada', station: 'kestrel', duty: 'patrol' });
    authority.disconnect('a1');
    const net = new LocalNet(authority);
    const ada = net.connect('a1', 'ada', { rttMs: 80, station: 'kestrel' });
    net.run(1);
    const toasts = () => ada.driver.events.splice(0).filter((e) => e.kind === 'toast').map((e) => (e as { msg: string }).msg);
    toasts();
    ada.control({ k: 'siren', on: true });
    net.run(1);
    expect(toasts()).toContain('turn the lights on first');
    expect(ada.driver.veh.siren).toBe(false);
    ada.control({ k: 'lights', on: true });
    net.run(1);
    expect(ada.driver.veh.beacons).toBe(true);
    expect(toasts()).toEqual([]);
    // at the desk the car is not driving: a manoeuvre is refused, never shown as made
    ada.control({ k: 'move', m: 'uturn' });
    net.run(1);
    expect(toasts()).toContain('not driving');
  });

  it.each([['answered at once', 1, 1 / 60], ['answered while the page stood still for 4 s', 4, 4]])('says why lights, siren and a manoeuvre were each refused: %s (#58, #61)', (_, seconds, frame) => {
    const authority = new Authority({ seed: 11, roadworks: false });
    authority.connect('a1', { name: 'ada', station: 'kestrel', duty: 'patrol' });
    authority.disconnect('a1');
    const net = new LocalNet(authority), ada = net.connect('a1', 'ada', { rttMs: 20, station: 'kestrel' });
    net.run(1);
    for (const [ask, why] of [[{ k: 'lights', on: false }, 'the lights are already off'], [{ k: 'siren', on: true }, 'turn the lights on first'], [{ k: 'move', m: 'uturn' }, 'not driving']] as const) {
      ada.driver.events.length = 0;
      ada.control(ask);
      net.run(seconds, frame);
      expect(ada.driver.events.filter((e) => e.kind === 'toast').map((e) => (e as { msg: string }).msg), ask.k).toEqual([why]);
    }
  });
});

describe('an officer\'s own dispatch call (#71)', () => {
  const call = { id: 4, type: 'collision', priority: 1, x: 100, y: 200, road: 'R', towards: null, state: 'attended', responders: [] };
  /** a world on duty, and what it sends; `stage` of the officer's call, or null with none, and the waypoint already set */
  function onCall(stage: 'travel' | 'act' | 'hold' | null, waypoint: { x: number; y: number } | null) {
    G.mode = 'drive';
    const { s, sent } = scene({ shared: true, duty: 'patrol', livery: 'patrol' }), w = s as unknown as { mp: { dispatch: unknown }; driver: { waypoint: unknown }; clk: number; followCall(): void };
    const take = (st: typeof stage) => { w.mp.dispatch = { calls: [call], mine: st && { id: 4, stage: st, lead: true, step: '', progress: null, leftS: 0 } }; };
    w.driver.waypoint = waypoint; Object.defineProperty(s, 'clk', { value: 10, writable: true }); take(stage);
    return { s, sent, w, take };
  }
  const back = { k: 'call', do: 'handback' } as const, way = { k: 'waypoint', x: 100, y: 200 };

  it('is handed back at once while there is something to do, and only by a second press once that is done', () => {
    const a = onCall('act', null); a.s.callControl(back);
    expect(a.sent).toEqual([back]);
    const b = onCall('hold', null); b.s.callControl(back);
    expect(b.sent).toEqual([]);
    b.w.clk += 5; b.s.callControl(back); // too long after the first: asked again
    expect(b.sent).toEqual([]);
    b.w.clk += 1; b.s.callControl(back);
    expect(b.sent).toEqual([back]);
  });
  it('sets the sat-nav once on accepting, and on a page opened afresh only when nothing is set', () => {
    const a = onCall(null, { x: 9000, y: 9000 }); a.w.followCall(); a.take('travel'); a.w.followCall(); a.w.followCall();
    expect(a.sent).toEqual([way]);
    const own = onCall('travel', { x: 9000, y: 9000 }); own.w.followCall(); own.w.followCall();
    expect(own.sent).toEqual([]);
    const none = onCall('travel', null); none.w.followCall();
    expect(none.sent).toEqual([way]);
  });
});
