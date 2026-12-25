import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({
  default: {
    Events: { EventEmitter: class { emit() {} } }, Scene: class {}, BlendModes: { SKIP_CHECK: -1, NORMAL: 0, ADD: 1 },
    Geom: { Point: class { constructor(public x: number, public y: number) {} } },
  },
}));

import { Baker } from './bake';
import { easeGantry, gantryAlpha, gantryGap, GANTRY_EASE, GANTRY_FADED, type Gantry } from './gantry';
import { Network, type Sign } from './network';
import { DEPTH, drawWorld, type GantryItem } from './render';
import { Roadworks } from './roadworks';
import { Traffic, type PlayerCtl } from './traffic';
import { WorldScene } from './world';

/** a stand-in for a Graphics, Text or Container: remembers its depth, place and children, and accepts any drawing call */
function fake(kind: string, x = 0, y = 0): any {
  const o: any = { kind, x, y, depth: 0, rotation: 0, scaleX: 1, scaleY: 1, alpha: 1, blendMode: kind === 'container' ? -1 : 0, width: 10, list: [] as any[],
    setDepth(d: number) { o.depth = d; return p; }, setPosition(a: number, b: number) { o.x = a; o.y = b; return p; },
    setRotation(r: number) { o.rotation = r; return p; }, setAlpha(a: number) { o.alpha = a; return p; }, setBlendMode(m: number) { o.blendMode = m; return p; }, add(c: any) { o.list.push(c); return p; } };
  const p: any = new Proxy(o, { get: (t, k) => (k in t ? t[k] : () => p), set: (t, k, v) => { t[k] = v; return true; } });
  return p;
}
function fakeScene(): any {
  const make = (kind: string) => (x?: number, y?: number) => fake(kind, x, y);
  return { add: { graphics: () => fake('graphics'), container: make('container'), text: make('text'), image: make('image') },
    textures: { addDynamicTexture: (_k: string, w: number, h: number) => ({ width: w, height: h, camera: { setZoom() {}, centerOn() {} }, draw() {} }), remove() {} } };
}
/** every sign object drawWorld makes for `signs`, on an otherwise real network */
function drawn(net: Network, signs: Sign[]) {
  net.signs.length = 0; net.signs.push(...signs);
  const made: { src: any }[] = [], gantries: GantryItem[] = [];
  const baker = { add: (src: any) => { const b = { src, alpha: 1, setAlpha() {}, setVisible() {} }; made.push(b); return b; } };
  drawWorld(fakeScene(), net, {} as any, baker as any, gantries);
  return { made, gantries };
}
const at = (made: { src: any }[], sg: Sign) => { const q = sg.seg.path.at(sg.s, 0); return made.filter((b) => b.src.x === q.x && b.src.y === q.y && Math.abs(b.src.rotation - q.h - Math.PI / 2) < 1e-9).map((b) => b.src); };

describe('gantry layering (#90)', () => {
  it('draws the beam and boards above their own deck\'s ships and below the next deck, with the shadow on the road', () => {
    const net = new Network(), levels = [...new Set(net.segs.map((s) => s.level))].sort();
    expect(levels.length).toBeGreaterThan(2);
    const signs: Sign[] = levels.map((level) => { const seg = net.segs.find((s) => s.level === level && s.len > 800)!;
      return { seg, s: 377, kind: 'gantry', side: 1, panels: [{ side: 'L', color: 1, title: 'a', arrow: 0 }, { side: 'R', color: 1, title: 'b', arrow: 45 }] }; });
    const { made, gantries } = drawn(net, signs);
    expect(gantries.length).toBe(signs.length);
    for (const sg of signs) {
      const l = sg.seg.level, parts = at(made, sg);
      const over = parts.find((o) => o.kind === 'container'), shadow = parts.find((o) => o.kind === 'graphics');
      // ships, then their closures (+0.25), lamps, halos and the player ring (+0.4)
      expect(over.depth, `deck ${l}`).toBeGreaterThan(DEPTH.veh(l) + 0.4);
      // a flyover's shadow, road and ships are all above a gantry on the deck below; its shadow falls on the ships there
      expect(over.depth).toBeLessThan(DEPTH.road(l + 1));
      expect(over.depth).toBeLessThan(DEPTH.veh(l + 1) - 0.05);
      expect(shadow.depth).toBeGreaterThan(DEPTH.road(l));
      expect(shadow.depth).toBeLessThan(DEPTH.veh(l) - 0.05); // a ship's own shadow
    }
  });

  it('treats roadworks gantries the same and leaves roadside and speed-limit signs just above the road', () => {
    const net = new Network(), n = net.signs.length;
    const works = new Roadworks(net), seg = net.roads.find((r) => r.name === 'M1')!.f[1];
    works.sites.length || works.add(seg, 6000, 7000, [0]);
    const signs = net.signs.slice(), added = signs.slice(n);
    const warnings = (added.length ? added : signs.filter((s) => s.panels[0].title.startsWith('Roadworks'))).filter((s) => s.kind === 'gantry');
    expect(warnings.length).toBeGreaterThan(0);
    const { made } = drawn(net, signs);
    for (const sg of warnings) expect(at(made, sg).find((o) => o.kind === 'container').depth).toBe(DEPTH.gantry(sg.seg.level));
    for (const sg of signs.filter((s) => s.kind === 'side')) {
      const parts = at(made, sg).filter((o) => o.kind === 'container');
      expect(parts.some((o) => o.depth === DEPTH.road(sg.seg.level) + 0.7)).toBe(true);
    }
    const ls = net.limitSigns[0], half = (ls.seg.lanes * 32) / 2 + (ls.seg.shoulder ? 32 : 0), q = ls.seg.path.at(ls.s, half + 34);
    expect(made.find((b) => b.src.x === q.x && b.src.y === q.y)!.src.depth).toBe(DEPTH.road(ls.seg.level) + 0.7);
  });
});

describe('a gantry eases to see-through over the player\'s rig (#90)', () => {
  const g: Gantry = { x: 0, y: 0, h: 0, level: 0, left: -200, right: 200, halfDepth: 29 };
  const rig = (nose: number, lat = 0, lvl = 0) => [{ x: nose - 20, y: lat, L: 40, lvl }, { x: nose - 70, y: lat, L: 50, lvl }, { x: nose - 124, y: lat, L: 50, lvl }];

  it('is faded for the whole time any unit is under it, solid well before and after, and never jumps', () => {
    let last = gantryAlpha(gantryGap(g, rig(-400))), worst = 0;
    expect(last).toBe(1);
    // 345 units a second at 30 frames a second: the fastest a rig passes, on a slow phone
    for (let nose = -400; nose < 600; nose += 11.5) {
      const a = gantryAlpha(gantryGap(g, rig(nose)));
      if (nose >= -29 && nose - 149 <= 29) expect(a).toBe(GANTRY_FADED);
      worst = Math.max(worst, Math.abs(a - last)); last = a;
    }
    expect(last).toBe(1);
    expect(worst).toBeLessThan(0.1);
    expect(easeGantry(1, GANTRY_FADED, 1 / 30)).toBeCloseTo(0.8, 9); // the rate limit never lags that
    expect(easeGantry(0.5, 0.51, 1 / 30)).toBe(0.51);
    expect(easeGantry(0.5, 1, 0)).toBe(0.5);
  });

  it('ignores a rig on another deck or beside the road, whichever way the road runs', () => {
    expect(gantryGap(g, rig(0, 0, 1))).toBe(Infinity);
    expect(gantryAlpha(Infinity)).toBe(1);
    expect(gantryAlpha(gantryGap(g, rig(0, 200 + GANTRY_EASE)))).toBe(1);
    // the same rig and gantry turned by 90 degrees
    const turned = { ...g, h: Math.PI / 2 };
    expect(gantryGap(turned, [{ x: 150, y: 0, L: 40, lvl: 0 }])).toBeCloseTo(0, 9);
    expect(gantryGap(turned, [{ x: 0, y: 150, L: 40, lvl: 0 }])).toBeCloseTo(150 - 20 - 29, 9);
  });

  it('fades only for the player, not for traffic, and only the gantry on the player\'s deck', () => {
    const net = new Network(), ctl: PlayerCtl = { desired: () => 0, extraGap: () => Infinity, obeySignal: () => true, brakeMin: () => null, onTrans() {}, onBlocked() {}, onRouteNeeded() {} };
    const seg = net.roads.find((r) => r.name === 'M1')!.f[1], tr = new Traffic(net, ctl), scene = new WorldScene();
    const q = seg.path.at(3000), item = (level: number) => { const o = { alpha: 1, setAlpha(a: number) { o.alpha = a; } }; return { at: { x: q.x, y: q.y, h: q.h, level, left: -200, right: 200, halfDepth: 29 }, obj: o }; };
    const own = item(seg.level), above = item(seg.level + 1);
    const van = tr.add('van', seg, 3010, 2, 0), player = tr.add('player', seg, 1000, 2, 0);
    for (const v of [van, player]) { v.alpha = 1; v.gfx = { units: [undefined], shadows: [], livery: v.livery }; }
    for (const [k, v] of Object.entries({ traffic: tr, player, clk: 0 })) Object.defineProperty(scene, k, { value: v, writable: true, configurable: true });
    Object.assign(scene as any, { gantries: [own, above], zoomCur: 1, fx: [fake('g'), fake('g'), fake('g')], glow: [fake('g'), fake('g'), fake('g')], fxTop: fake('g'), glowTop: fake('g'),
      cameras: { main: { width: 1280, height: 720, midPoint: { x: q.x, y: q.y } } } });
    const frames = () => { for (let i = 0; i < 30; i++) (scene as any).updateVisuals(1 / 60); };
    frames();
    expect(own.obj.alpha).toBe(1);
    player.s = 3010; player.lat = seg.laneLat(2); player.resetTrail();
    const p = seg.path.at(3010, player.lat); player.x = p.x; player.y = p.y;
    frames();
    expect(own.obj.alpha).toBeCloseTo(GANTRY_FADED, 6);
    expect(above.obj.alpha).toBe(1);
  });

  it('keeps a baked sign\'s opacity and plain blending when its texture is freed and baked again', () => {
    vi.stubGlobal('performance', { now: () => 0 });
    const baker = new Baker(fakeScene(), { add() {} } as any), b = baker.add(fake('container'), { x0: -10, y0: -10, x1: 10, y1: 10 }, 1);
    b.setAlpha(0.35); b.setVisible(true);
    expect(b.img!.alpha).toBeCloseTo(0.35, 9);
    b.setAlpha(0.6);
    expect(b.img!.alpha).toBeCloseTo(0.6, 9);
    baker.sweep(3, 1e6, 1e6, 10);
    expect(b.img).toBeNull();
    b.setVisible(true);
    expect(b.img!.alpha).toBeCloseTo(0.6, 9);
    // a sign drawn right after the ships' additive glows must not inherit their blending
    expect(b.img!.blendMode).toBe(0);
    const glow = baker.add(fake('graphics').setBlendMode(1), { x0: -10, y0: -10, x1: 10, y1: 10 }, 1); glow.setVisible(true);
    expect(glow.img!.blendMode).toBe(1);
    vi.unstubAllGlobals();
  });
});
