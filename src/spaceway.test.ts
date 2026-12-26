import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({ default: { Events: { EventEmitter: class { emit() {} } }, Scene: class {} } }));

import { Path } from './geom';
import { closedLanesText, LW, Network, Seg, SPACEWAY_LANES, SPACEWAY_MEDIAN, STRIP_ACCESS, type StripUse } from './network';
import { drawSegPiece, surfaceOf, DEPTH } from './render';
import { Roadworks } from './roadworks';
import { Traffic, TRAFFIC_CFG, type PlayerCtl, type Veh } from './traffic';

const originalConfig = { ...TRAFFIC_CFG };
afterEach(() => { Object.assign(TRAFFIC_CFG, originalConfig); vi.restoreAllMocks(); });

function seed(value = 51) {
  vi.spyOn(Math, 'random').mockImplementation(() => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 4294967296;
  });
}
const blocked: string[] = [];
const ctl: PlayerCtl = {
  desired: () => 0, extraGap: () => Infinity, obeySignal: () => true,
  brakeMin: () => null, onTrans: () => {}, onBlocked: (why) => { blocked.push(String(why)); }, onRouteNeeded: () => {},
};

const fixture = () => Network.spacewayFixture();
const road = (net: Network) => net.roads[0];
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
/** first and tenth running lanes, then the reserved strips */
const KEY_LANES = [0, SPACEWAY_LANES - 1, -1, SPACEWAY_LANES];

describe('super-spaceway cross-section', () => {
  it('has ten running lanes each way, one emergency lane and one hard shoulder per carriageway', () => {
    const net = fixture(), rd = road(net);
    expect(net.roads).toHaveLength(1);
    expect(rd.f).toHaveLength(3);
    expect(rd.r).toHaveLength(3);
    for (const seg of [...rd.f, ...rd.r]) {
      expect(seg.lanes, seg.name).toBe(10);
      const strips = seg.strips();
      expect(strips.map((x) => x.kind)).toEqual(['emergency', ...Array(10).fill('running'), 'shoulder']);
      expect(strips.filter((x) => x.kind === 'running').map((x) => x.lane)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(strips[0].lane).toBe(-1);
      expect(strips[11].lane).toBe(10);
      // strips tile the surface edge to edge, and each centre is where movement puts a vehicle in that lane
      for (let i = 1; i < strips.length; i++) expect(strips[i].lat - strips[i].w / 2).toBeCloseTo(strips[i - 1].lat + strips[i - 1].w / 2, 6);
      expect(strips[0].lat - strips[0].w / 2).toBeCloseTo(-seg.innerHalf, 6);
      expect(strips[11].lat + strips[11].w / 2).toBeCloseTo(seg.outerHalf, 6);
      for (const st of strips) expect(st.lat).toBeCloseTo(seg.laneLat(st.lane), 6);
    }
    // 10 + 10 running lanes, two emergency lanes and two shoulders in all
    const sides = [rd.f[0], rd.r[0]];
    expect(sides.reduce((a, s) => a + s.lanes, 0)).toBe(20);
    expect(sides.flatMap((s) => s.strips()).filter((x) => x.kind === 'emergency')).toHaveLength(2);
    expect(sides.flatMap((s) => s.strips()).filter((x) => x.kind === 'shoulder')).toHaveLength(2);
  });

  it('adds the reserved strips beside the running lanes instead of taking any of them', () => {
    const seg = road(fixture()).f[0];
    expect(seg.innerHalf - (seg.lanes * LW) / 2).toBe(LW);
    expect(seg.outerHalf - (seg.lanes * LW) / 2).toBe(LW);
    const sf = surfaceOf(seg);
    expect(sf.bandW).toBe(12 * LW);
    expect(sf.dividers).toHaveLength(9);
    expect(seg.stripAt(-2)).toBeNull();
    expect(seg.stripAt(11)).toBeNull();
    expect(seg.stripAt(4.5)).toBeNull();
  });

  it('keeps the two carriageways apart by the central separation along their whole length', () => {
    const rd = road(fixture());
    const innerEdge = (segs: Seg[]) => segs.flatMap((s) => s.path.pts(0, s.len, -s.innerHalf, 40));
    const f = innerEdge(rd.f), r = new Path(innerEdge(rd.r));
    let closest = Infinity;
    for (const p of f) closest = Math.min(closest, r.nearest(p.x, p.y).d);
    expect(closest).toBeGreaterThan(SPACEWAY_MEDIAN - 8);
    // and they run in opposite directions
    const a = rd.f[1].path.at(rd.f[1].len / 2), n = rd.r[1].path.nearest(a.x, a.y), b = rd.r[1].path.at(n.s);
    expect(Math.cos(a.h - b.h)).toBeLessThan(-0.95);
  });
});

describe('alignment through bends and section joins', () => {
  it('places every joined section so lanes 1 and 10 and both reserved strips line up across the join', () => {
    const rd = road(fixture());
    for (const segs of [rd.f, rd.r]) for (let i = 0; i + 1 < segs.length; i++) {
      const A = segs[i], B = segs[i + 1];
      expect(A.next).toBe(B);
      expect(A.endT?.latShift).toBe(0);
      // the join falls in a bend
      const h0 = A.path.at(A.len - 400).h, h1 = B.path.at(400).h;
      expect(Math.abs(Math.atan2(Math.sin(h1 - h0), Math.cos(h1 - h0))), `${A.name} join ${i}`).toBeGreaterThan(0.05);
      for (const lane of KEY_LANES) {
        const end = A.path.at(A.len, A.laneLat(lane)), start = B.path.at(0, B.laneLat(lane));
        expect(dist(end, start), `${A.name} join ${i} lane ${lane}`).toBeLessThan(2);
      }
      for (const lat of [-A.innerHalf, A.outerHalf]) expect(dist(A.path.at(A.len, lat), B.path.at(0, lat))).toBeLessThan(2);
    }
  });

  it('keeps lane spacing and forward direction for lanes 1 and 10 and the reserved strips around every bend', () => {
    const rd = road(fixture());
    let turned = 0;
    for (const seg of [...rd.f, ...rd.r]) {
      turned = Math.max(turned, Math.abs(seg.path.at(seg.len).h - seg.path.at(0).h));
      for (let s = 0; s + 20 <= seg.len; s += 20) {
        const c0 = seg.path.at(s), c1 = seg.path.at(s + 20);
        for (const lane of KEY_LANES) {
          const p0 = seg.path.at(s, seg.laneLat(lane)), p1 = seg.path.at(s + 20, seg.laneLat(lane));
          // the offset line never folds back on the inside of a bend
          expect((p1.x - p0.x) * Math.cos(c0.h) + (p1.y - p0.y) * Math.sin(c0.h), `${seg.name} lane ${lane} at ${s}`).toBeGreaterThan(5);
        }
        // neighbouring strips stay one lane width apart
        for (let lane = -1; lane < seg.lanes; lane++) expect(dist(seg.path.at(s, seg.laneLat(lane)), seg.path.at(s, seg.laneLat(lane + 1)))).toBeCloseTo(LW, 3);
        void c1;
      }
    }
    expect(turned).toBeGreaterThan(0.3);
  });

  it('draws the surface, edge lines and lane dividers on the strip boundaries, on the road deck below the ships', () => {
    const seg = road(fixture()).f[1];
    const strokes: { width: number; first: { x: number; y: number } }[] = [];
    let width = 0;
    const g = new Proxy({}, {
      get: (_t, k) => k === 'lineStyle' ? (w: number) => { width = w; }
        : k === 'strokePoints' ? (pts: { x: number; y: number }[]) => { strokes.push({ width, first: pts[0] }); }
        : k === 'lineBetween' ? (x: number, y: number) => { strokes.push({ width, first: { x, y } }); }
        : () => {},
    }) as any;
    drawSegPiece(g, seg, 2500, 3100);
    /** signed lateral offset of a drawn point from the section's path */
    const latOf = (p: { x: number; y: number }) => { const q = seg.path.at(seg.path.nearest(p.x, p.y).s); return -(p.x - q.x) * Math.sin(q.h) + (p.y - q.y) * Math.cos(q.h); };
    const drawnAt = (lat: number, tol = 3.5) => strokes.some((st) => Math.abs(latOf(st.first) - lat) < tol);
    const sf = surfaceOf(seg);
    expect(strokes.some((st) => st.width === sf.bandW && dist(st.first, seg.path.at(2500, sf.bandC)) < 0.5)).toBe(true);
    expect(drawnAt(sf.emergency!.lat), 'emergency lane surface').toBe(true);
    expect(drawnAt(sf.innerEdge + 2), 'central barrier').toBe(true);
    expect(drawnAt(-sf.half + 3), 'edge line between emergency lane and lane 1').toBe(true);
    expect(drawnAt(sf.half - 2), 'edge line between lane 10 and the shoulder').toBe(true);
    for (let i = 0; i < sf.dividers.length; i++) {
      // each divider runs exactly between the centres of the running lanes either side of it
      expect(sf.dividers[i]).toBeCloseTo((seg.laneLat(i) + seg.laneLat(i + 1)) / 2, 6);
      expect(drawnAt(sf.dividers[i], 1), `divider ${i + 1}`).toBe(true);
    }
    expect(seg.level).toBe(0);
    expect(DEPTH.road(seg.level)).toBeLessThan(DEPTH.veh(seg.level));
  });
});

describe('access and transitions by use', () => {
  const seg = () => road(fixture()).f[0];
  it('lets each use occupy only its own strips', () => {
    const s = seg();
    const table = (use: StripUse) => [-1, 0, 9, 10].map((l) => s.admits(l, use));
    expect(table('through')).toEqual([false, true, true, false]);
    expect(table('emergency')).toEqual([true, true, true, true]);
    expect(table('stop')).toEqual([false, true, true, true]);
    expect(table('breakdown')).toEqual([false, true, true, true]);
    expect(STRIP_ACCESS.stop.target).toBe('shoulder');
    expect(STRIP_ACCESS.emergency.target).toBe('emergency');
  });

  it('plans each transition one strip at a time and returns to the running lanes afterwards', () => {
    const s = seg();
    expect(s.stripPath(3, 'stop')).toEqual([4, 5, 6, 7, 8, 9, 10]);
    expect(s.stripPath(9, 'breakdown')).toEqual([10]);
    expect(s.stripPath(4, 'emergency')).toEqual([3, 2, 1, 0, -1]);
    expect(s.stripPath(-1, 'through')).toEqual([0]);
    expect(s.stripPath(10, 'through')).toEqual([9]);
    expect(s.stripPath(5, 'through')).toEqual([]);
    // a plain motorway has no emergency lane to head for
    const plain = new Seg('plain', new Path([{ x: 0, y: 0 }, { x: 1000, y: 0 }]), 3, 'motorway');
    plain.shoulder = true;
    expect(plain.stripPath(1, 'emergency')).toBeNull();
    expect(plain.stripAt(-1)).toBeNull();
    expect(plain.stripPath(1, 'stop')).toEqual([2, 3]);
  });

  it('carries the reserved strips across a join', () => {
    const [A, B] = road(fixture()).f;
    expect(B.laneAcross(A, -1, A.laneLat(-1))).toBe(-1);
    expect(B.laneAcross(A, 10, A.laneLat(10))).toBe(10);
    expect(B.laneAcross(A, 0, A.laneLat(0))).toBe(0);
    expect(B.laneAcross(A, 9, A.laneLat(9))).toBe(9);
  });

  it('refuses a slip road on the median side, across the emergency lane', () => {
    const net = fixture(), seg = road(net).f[1];
    expect(() => (net as any).addT({ type: 'exit', from: seg, fromS: 500, to: seg, toS: 0, side: -1, latShift: 0, label: 'x', kind: 'jct', dir: 'L' })).toThrow(/emergency lane/);
  });
});

describe('driving the fixture', () => {
  function sim(net = fixture()) {
    const tr = new Traffic(net, ctl);
    tr.view = { x: 0, y: 1500, r: 30000 };
    return tr;
  }
  function run(tr: Traffic, seconds: number, each: (t: number) => void = () => {}) {
    for (let t = 0; t < seconds; t += 1 / 30) { tr.update(1 / 30); each(t); }
  }
  const npcs = (tr: Traffic) => tr.vs.filter((v) => !v.dead && !v.isPlayer);
  /** a reserved strip used by a vehicle that has no business there */
  function trespass(v: Veh): boolean {
    if (v.emergency || v.goShoulder || v.state === 'park' || v.state === 'parked' || v.wantLayby) return false;
    if (v.seg.kind !== 'motorway') return false;
    const kind = v.seg.stripAt(v.lane), pend = v.pend === null ? 'running' : v.seg.stripAt(v.pend);
    // a lay-by visit or slip road uses the outer lane position inside its own aux zone
    const inAux = v.seg.auxAt(v.s, 1) !== null;
    return kind === 'emergency' || pend === 'emergency' || ((kind === 'shoulder' || pend === 'shoulder') && !inAux);
  }

  it('spawns and overtakes across all ten running lanes in both directions and keeps through traffic off reserved strips', () => {
    seed();
    TRAFFIC_CFG.convoyChance = 0;
    const tr = sim();
    tr.populate();
    const seen = { f: new Set<number>(), r: new Set<number>() };
    const rd = road(tr.net);
    const changed = { f: 0, r: 0 };
    const last = new Map<Veh, number>();
    let bad: string | null = null;
    run(tr, 90, () => {
      for (const v of npcs(tr)) {
        const side = rd.f.includes(v.seg) ? 'f' : rd.r.includes(v.seg) ? 'r' : null;
        if (!side) continue;
        if (v.lane >= 0 && v.lane < 10) seen[side].add(v.lane);
        if (last.has(v) && last.get(v) !== v.lane) changed[side]++;
        last.set(v, v.lane);
        if (!bad && trespass(v)) bad = `${v.type} in lane ${v.lane} (pend ${v.pend}) of ${v.seg.name} at ${v.s | 0}`;
      }
    });
    expect(bad).toBeNull();
    expect([...seen.f].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect([...seen.r].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(changed.f).toBeGreaterThan(10);
    expect(changed.r).toBeGreaterThan(10);
  }, 30_000); // ~5 s of sim alone; the full suite runs files in parallel and it tipped over the 5 s default

  it('sends a responder along the emergency lane, through a join, past a road blocked across all ten lanes and the shoulder', () => {
    seed();
    for (const dir of ['f', 'r'] as const) {
      const net = fixture(), segs = road(net)[dir], tr = sim(net);
      // a wall of stopped ships in every running lane and a breakdown on the shoulder, just past the first join
      const wallSeg = segs[1];
      for (let lane = 0; lane <= 10; lane++) {
        const v = tr.add(lane === 10 ? 'rig' : 'van', wallSeg, 400, lane, 0);
        v.state = lane === 10 ? 'broken' : 'stopped'; v.vDes = 0; v.stopAt = 400; v.goShoulder = lane === 10;
      }
      const resp = tr.add('police', segs[0], segs[0].len - 1500, -1, 300);
      resp.emergency = true; resp.ignoreBlock = true; resp.siren = true; resp.vDes = 400;
      let minLat = Infinity, crossedJoin = false;
      run(tr, 25, () => {
        if (resp.seg === wallSeg) crossedJoin = true;
        if (resp.seg === segs[0] || resp.seg === wallSeg) minLat = Math.min(minLat, Math.abs(resp.lat - resp.seg.laneLat(-1)));
      });
      expect(crossedJoin, dir).toBe(true);
      expect(resp.lane, dir).toBe(-1);
      expect(minLat, dir).toBeLessThan(1);
      // well past the wall, never slowed to a stop by it
      const off = net.offset(wallSeg, resp.seg)!;
      expect(off + resp.s, dir).toBeGreaterThan(400 + 1500);
      for (const v of wallSeg.veh) if (v !== resp) expect(v.lane).not.toBe(-1);
    }
  });

  it('lets a responder move into the emergency lane but turns away through traffic and the player', () => {
    seed();
    const net = fixture(), seg = road(net).f[1], tr = sim(net);
    const resp = tr.add('police', seg, 1500, 0, 200);
    resp.emergency = true; resp.ignoreBlock = true; resp.vDes = 300;
    const car = tr.add('van', seg, 3000, 0, 200);
    tr.ask(resp, -1, true); tr.ask(car, -1, true);
    let carMin = car.lane;
    run(tr, 3, () => { carMin = Math.min(carMin, car.lane, car.pend ?? 0); });
    expect(resp.lane).toBe(-1);
    expect(carMin).toBe(0);
    // once released, the responder returns to a running lane
    resp.emergency = false;
    run(tr, 6);
    expect(resp.seg.stripAt(resp.lane)).toBe('running');

    blocked.length = 0;
    const player = tr.add('player', seg, 4500, 0, 200);
    tr.player = player;
    tr.ask(player, -1, true);
    run(tr, 1);
    expect(player.lane).toBe(0);
    expect(blocked).toContain('nolane');
  });

  it('takes a directed stop and a breakdown across to the hard shoulder, leaving the running lanes and emergency lane clear', () => {
    seed();
    for (const dir of ['f', 'r'] as const) {
      const net = fixture(), seg = road(net)[dir][1], tr = sim(net);
      const stopped = tr.add('rig', seg, 1500, 2, 180);
      stopped.state = 'stopped'; stopped.goShoulder = true; stopped.stopAt = 3200; stopped.stopT = 60;
      const broken = tr.add('van', seg, 2500, 9, 180);
      broken.state = 'broken'; broken.goShoulder = true; broken.stopT = 60;
      run(tr, 30);
      for (const v of [stopped, broken]) {
        expect(v.lane, `${dir} ${v.type}`).toBe(seg.lanes);
        expect(v.seg.stripAt(v.lane)).toBe('shoulder');
        expect(Math.abs(v.lat - v.seg.laneLat(v.seg.lanes))).toBeLessThan(3);
        expect(v.v).toBeLessThan(5);
      }
      // stopped on the shoulder, they leave a way through: a responder in the emergency lane and traffic in lane 10
      const resp = tr.add('police', seg, 200, -1, 300);
      resp.emergency = true; resp.ignoreBlock = true; resp.vDes = 400;
      const truck = tr.add('van', seg, 300, 9, 200);
      truck.vDes = 200; truck.laybyChecked = seg.aux.find((a) => a.type === 'layby') ?? null; // a through van: no lay-by visit
      const travelled = new Map<Veh, number>([[resp, 0], [truck, 0]]);
      run(tr, 20, () => { for (const [v, d] of travelled) travelled.set(v, d + v.v / 30); });
      expect(travelled.get(resp), dir).toBeGreaterThan(3200);
      expect(travelled.get(truck), dir).toBeGreaterThan(3100);
      // released, the stopped ship returns from the shoulder to the running lanes
      stopped.stopT = 0;
      run(tr, 8);
      expect(stopped.state, dir).toBe('drive');
      expect(stopped.seg.stripAt(stopped.lane), dir).toBe('running');
    }
  });

  it('refuses the emergency lane to a ship pulling over or a held player, even when asked', () => {
    seed();
    for (const state of ['stopped', 'broken'] as const) {
      const net = fixture(), seg = road(net).f[1], tr = sim(net);
      const v = tr.add('rig', seg, 2400, 0, 150);
      v.state = state; v.goShoulder = true; v.stopAt = 4800; v.stopT = 60;
      let minLane = v.lane;
      tr.ask(v, -1, true);
      run(tr, 1, () => { minLane = Math.min(minLane, v.lane, v.pend ?? 0); });
      expect(minLane, state).toBe(0);
    }
    blocked.length = 0;
    const net = fixture(), seg = road(net).f[1], tr = sim(net);
    const player = tr.add('player', seg, 3000, 0, 0);
    tr.player = player; player.state = 'held';
    tr.ask(player, -1, true);
    run(tr, 1);
    expect(player.lane).toBe(0);
    expect(blocked).toContain('nolane');
  });

  it('carries a shoulder stop on past the lay-by to its stopping point', () => {
    seed();
    for (const occupied of [false, true]) {
      const net = fixture(), seg = road(net).f[1], tr = sim(net), lb = net.laybys[0];
      if (occupied) {
        // a visitor parked in the lay-by's first slot
        const z = lb.aux, slot = 0, at = z.slots![slot].s;
        const p = tr.add('van', seg, at, seg.lanes, 0);
        // (it pulls out as the test begins, and has to be able to roll to do it: a ship no longer moves across at rest, #126)
        p.state = 'parked'; p.slot = slot; p.wantLayby = z; z.slots![slot].occ = p;
      }
      // already on the shoulder before the lay-by, told to stop beyond it
      const v = tr.add('rig', seg, 500, seg.lanes, 140);
      v.state = 'stopped'; v.goShoulder = true; v.stopAt = 1940; v.stopT = 60;
      let left = false;
      run(tr, 25, () => { if (v.lane !== seg.lanes || v.pend !== null) left = true; });
      // it never leaves the shoulder at the lay-by's end
      expect(left, `occupied ${occupied}`).toBe(false);
      expect(v.lane, `occupied ${occupied}`).toBe(seg.lanes);
      expect(Math.abs(v.s - 1940), `occupied ${occupied}: stopped at ${v.s | 0}`).toBeLessThan(25);
      expect(v.v).toBeLessThan(5);
    }
  });

  it('never opens the emergency lane or the shoulder to traffic when running lanes are closed', () => {
    seed();
    TRAFFIC_CFG.convoyChance = 0;
    const net = fixture(), seg = road(net).f[1], works = new Roadworks(net);
    const site = works.add(seg, 3600, 4400, [0, 1]);
    expect(site).not.toBeNull();
    const closure = net.closures()[0];
    expect(closure.lanes).toBe(10);
    expect(closure.closed).toEqual([0, 1]);
    expect(closure.open).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(closedLanesText(closure.closed, closure.lanes)).toBe('2 left lanes closed');
    expect(seg.stripAt(-1)).toBe('emergency');
    expect(seg.admits(-1, 'through')).toBe(false);

    const tr = sim(net);
    const queue: Veh[] = [];
    for (let i = 0; i < 6; i++) queue.push(tr.add(i % 2 ? 'van' : 'rig', seg, 600 + i * 120, i % 2, 200));
    let bad: string | null = null;
    run(tr, 90, () => { for (const v of queue) if (!v.dead && !bad && trespass(v)) bad = `${v.type} lane ${v.lane} pend ${v.pend} at ${v.s | 0}`; });
    expect(bad).toBeNull();
    // all of them got through the works in the open lanes
    for (const v of queue) expect(net.offset(seg, v.seg)! + v.s).toBeGreaterThan(4400);
  });

  it('keeps a lay-by on the outer side, apart from the emergency lane', () => {
    const net = fixture(), seg = road(net).f[1];
    expect(net.laybys).toHaveLength(1);
    const lb = net.laybys[0];
    expect(lb.seg).toBe(seg);
    expect(lb.aux.side).toBe(1);
    for (const s of [lb.aux.s0, (lb.aux.s0 + lb.aux.s1) / 2, lb.aux.s1]) {
      expect(seg.auxAt(s, -1)).toBeNull();
      expect(seg.stripAt(-1)).toBe('emergency');
    }
    // its slots are reached from the outer edge, the far side of the carriageway from the emergency lane
    const bay = { x: lb.x, y: lb.y }, n = seg.path.nearest(bay.x, bay.y);
    expect(dist(bay, seg.path.at(n.s, seg.laneLat(seg.lanes)))).toBeLessThan(dist(bay, seg.path.at(n.s, seg.laneLat(-1))));
  });
});
