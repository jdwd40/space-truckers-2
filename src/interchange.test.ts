import { describe, expect, it, vi } from 'vitest';
import {
  LW, Network, SPACEWAY_APPROACH_LANES, SPACEWAY_LANES, SPACEWAY_MEDIAN, SPACEWAY_SIGN_ADVANCE, STACK_BYPASS, STACK_LEFT, STACK_RETURN, STACK_RIGHT,
  type Seg, type Station, type Trans,
 SPACEWAY_TRUNK_DECK } from './network';
import { SPEEDS } from './speeds';
import { Sim, STEP, newDriverState, type Driver } from './sim/sim';
import { bot } from './sim/bot';
import { CLASSES } from './sim/rules';
import type { Veh } from './traffic';

/**
 * The live super-spaceways (#52): M1 and M2 with the ten-lane cross-section, the central stack interchange with its
 * right-hand-only slip roads, the re-hung through bypasses, and the drives that prove them: high-speed through runs both
 * ways, every branch, a loaded starter rig crossing from the median lane to each exit under traffic, emergency access,
 * continuous returns and a blocked approach with its alternative. Tuning values are recorded in
 * docs/spaceway-interchanges.md.
 */

const net = new Network();
const road = (name: string) => net.roads.find((r) => r.name === name)!;
const M1 = road('M1'), M2 = road('M2');
const trunk = (chain: Seg[]) => chain[1];
const E = trunk(M1.f), W = trunk(M1.r), S = trunk(M2.f), N = trunk(M2.r);
const by = (id: string) => net.byId[id];
/** s on `seg` of the point of its path nearest a world point */
const sAt = (seg: Seg, x: number, y: number) => seg.path.nearest(x, y).s;
const exitsOf = (seg: Seg) => seg.outs.filter((t) => t.type === 'exit').sort((a, b) => a.fromS - b.fromS);
const mergesOf = (seg: Seg) => net.trans.filter((t) => t.type === 'merge' && t.to === seg).sort((a, b) => a.toS - b.toS);
/** the stack's slip roads leaving `seg`: the left turn's flyover, then the right turn */
function turns(seg: Seg): { left: Trans; right: Trans; bypass: Trans } {
  const ex = exitsOf(seg).filter((t) => t.kind === 'jct'), stack = ex.filter((t) => !t.label.includes('Bypass'));
  return { bypass: ex.find((t) => t.label.includes('Bypass'))!, left: stack.find((t) => t.dir === 'L')!, right: stack.find((t) => t.dir === 'R')! };
}
/** every segment that is part of the stack or its bypass links: within 7 km of the centre and not a trunk itself */
const stackSegs = () => net.segs.filter((s) => s.kind === 'ramp' && Math.hypot(s.path.at(s.len / 2).x, s.path.at(s.len / 2).y) < 7000);

describe('M1 and M2 as super-spaceways', () => {
  it('carry ten running lanes on the trunk and the approach lanes at the stations, with the emergency lane and shoulder throughout', () => {
    for (const rd of [M1, M2]) for (const chain of [rd.f, rd.r]) {
      expect(chain.map((s) => s.lanes)).toEqual([SPACEWAY_APPROACH_LANES, SPACEWAY_LANES, SPACEWAY_APPROACH_LANES]);
      for (const seg of chain) {
        expect(seg.emergencyW).toBe(LW);
        expect(seg.shoulder).toBe(true);
        expect(seg.strips().map((s) => s.kind)).toEqual(['emergency', ...Array(seg.lanes).fill('running'), 'shoulder']);
      }
      // the lane drop and gain at the trunk's ends are one lane, as on every other motorway
      expect(chain[0].drop).toBe(0); expect(chain[1].gain).toBe(1); expect(chain[1].drop).toBe(1); expect(chain[2].gain).toBe(0);
    }
  });

  it('keep the two carriageways apart by the central separation and the two emergency lanes everywhere', () => {
    for (const rd of [M1, M2]) {
      const apart = SPACEWAY_MEDIAN + 2 * LW;
      for (const seg of rd.f) for (let s = 0; s <= seg.len; s += 200) {
        const p = seg.path.at(s, -seg.innerHalf);
        let d = Infinity;
        for (const o of rd.r) d = Math.min(d, o.path.nearest(p.x, p.y).d - o.innerHalf);
        expect(d, `${rd.name} at ${s}`).toBeGreaterThan(apart - 2 * LW - 2);
      }
    }
  });

  it('leave and rejoin only on the outer side: nothing crosses the emergency lane', () => {
    for (const rd of [M1, M2]) for (const seg of [...rd.f, ...rd.r]) {
      for (const a of seg.aux) expect(a.side, `${seg.name} ${a.type}`).toBe(1);
      for (const t of seg.outs) if (t.type === 'exit') expect(t.side, `${seg.name} ${t.label}`).toBe(1);
      for (const t of mergesOf(seg)) expect(t.side, `${seg.name} ${t.label}`).toBe(1);
    }
  });

  it('builds without a single placement warning', () => {
    const warn = vi.spyOn(console, 'warn');
    new Network();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('posts the trunk at the top limit away from the centre and the stations, and the approaches lower', () => {
    for (const seg of [E, W, S, N]) {
      expect(seg.limitAt(seg.len * 0.1)).toBe(5);
      expect(seg.limitAt(sAt(seg, 0, 0))).toBe(4);
    }
    for (const rd of [M1, M2]) for (const chain of [rd.f, rd.r]) expect(chain[0].limitAt(200)).toBe(3);
  });
});

describe('the central stack', () => {
  it('gives each trunk carriageway a bypass exit, then the left turn flyover, then the right turn, all before the centre, and the merges in reverse order after it', () => {
    const along = (seg: Seg, s: number) => { const p = seg.path.at(s); return seg === E ? p.x : seg === W ? -p.x : seg === S ? p.y : -p.y; };
    for (const seg of [E, W, S, N]) {
      const { bypass, left, right } = turns(seg);
      expect(bypass.fromS).toBeLessThan(left.fromS);
      expect(left.fromS).toBeLessThan(right.fromS);
      expect(along(seg, bypass.fromS)).toBeCloseTo(-STACK_BYPASS, -2);
      expect(along(seg, left.fromS)).toBeCloseTo(-STACK_LEFT, -2);
      expect(along(seg, right.fromS)).toBeCloseTo(-STACK_RIGHT, -2);
      expect(right.to.level).toBe(1);
      expect(left.to.level).toBeGreaterThanOrEqual(2);
      const merges = mergesOf(seg).filter((t) => t.toS > right.fromS);
      expect(merges.map((t) => Math.round(along(seg, t.toS) / 100) * 100)).toEqual([STACK_RIGHT, STACK_LEFT, STACK_RETURN]);
      // the exit lanes and merge lanes never share a stretch of the outer edge
      const zones = seg.aux.slice().sort((a, b) => a.s0 - b.s0);
      for (let i = 1; i < zones.length; i++) expect(zones[i].s0, `${seg.name} ${zones[i].type}`).toBeGreaterThanOrEqual(zones[i - 1].s1 + 60);
    }
  });

  it('connects every turn: each slip road leaves one trunk and merges onto the right carriageway of the other', () => {
    const want: [Seg, Seg, Seg, string, string][] = [
      [E, S, N, 'vesta', 'kestrel'], [W, N, S, 'kestrel', 'vesta'], [S, W, E, 'terra', 'jove'], [N, E, W, 'jove', 'terra'],
    ];
    for (const [from, rightTo, leftTo, rightLabel, leftLabel] of want) {
      const { left, right } = turns(from);
      expect(right.label).toBe(by(rightLabel).name);
      expect(left.label).toBe(by(leftLabel).name);
      expect(right.to.endT!.to).toBe(rightTo);
      expect(left.to.endT!.to).toBe(leftTo);
      expect(right.to.endT!.type).toBe('merge');
      expect(left.to.endT!.type).toBe('merge');
    }
  });

  it('separates the decks: no two slip roads at one level come within a lane width of each other except where they join', () => {
    const pieces = stackSegs();
    const connected = (a: Seg, b: Seg) => a.endT?.to === b || b.endT?.to === a || a.outs.some((t) => t.to === b) || b.outs.some((t) => t.to === a);
    let pairs = 0;
    for (let i = 0; i < pieces.length; i++) for (let j = i + 1; j < pieces.length; j++) {
      const a = pieces[i], b = pieces[j];
      if (a.level !== b.level || connected(a, b)) continue;
      pairs++;
      for (let s = 0; s <= a.len; s += 40) {
        const p = a.path.at(s), n = b.path.nearest(p.x, p.y);
        expect(n.d, `${a.name} @${s | 0} / ${b.name}`).toBeGreaterThanOrEqual(a.outerHalf + b.outerHalf + LW);
      }
    }
    expect(pairs).toBeGreaterThan(10);
    // and the flyovers that cross each other over the centre are on different decks
    expect(turns(E).left.to.level).not.toBe(turns(N).left.to.level);
    expect(turns(E).left.to.level).not.toBe(turns(S).left.to.level);
    expect(turns(W).left.to.level).not.toBe(turns(N).left.to.level);
    expect(turns(W).left.to.level).not.toBe(turns(S).left.to.level);
  });

  it('puts everything that crosses within 7 km of the centre on different decks, the two trunks included', () => {
    // centrelines sampled every 40 m; two pieces whose centrelines intersect must be on different decks unless one leads
    // into the other (a slip road at its exit or merge, or the sections of one road)
    const near = net.segs.filter((seg) => seg.path.nearest(0, 0).d < 7000);
    type P = { x: number; y: number };
    const cross = (a: P, b: P, c: P, d: P) => {
      const den = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
      if (Math.abs(den) < 1e-9) return false;
      const t = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / den, u = ((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) / den;
      return t >= 0 && t <= 1 && u >= 0 && u <= 1;
    };
    const joined = (a: Seg, b: Seg) => a.outs.some((t) => t.to === b) || b.outs.some((t) => t.to === a) || (a.road === b.road && a.name === b.name);
    const lines = new Map(near.map((seg) => [seg, seg.path.pts(0, seg.len, 0, 40)]));
    const crossings: string[] = [], clashes: string[] = [];
    for (let i = 0; i < near.length; i++) for (let j = i + 1; j < near.length; j++) {
      const a = near[i], b = near[j];
      if (joined(a, b)) continue;
      const pa = lines.get(a)!, pb = lines.get(b)!;
      let hit = false;
      for (let k = 0; k + 1 < pa.length && !hit; k++) for (let m = 0; m + 1 < pb.length && !hit; m++) hit = cross(pa[k], pa[k + 1], pb[m], pb[m + 1]);
      if (!hit) continue;
      crossings.push(`${a.name} x ${b.name}`);
      if (a.level === b.level) clashes.push(`${a.name} x ${b.name} both on deck ${a.level}`);
    }
    expect(clashes.join('; ')).toBe('');
    expect(crossings.length).toBeGreaterThan(30);
    // the trunks themselves: M2's ten-lane sections ride over M1's, and the nine-lane approaches stay on the ground
    expect(S.level).toBe(SPACEWAY_TRUNK_DECK); expect(N.level).toBe(SPACEWAY_TRUNK_DECK);
    expect(E.level).toBe(0); expect(W.level).toBe(0);
    for (const seg of [...M1.f, ...M1.r, M2.f[0], M2.f[2], M2.r[0], M2.r[2]]) expect(seg.level, seg.name).toBe(0);
    // the right turns land on M2 at its own deck; the flyovers and bypasses crossing M2's trunk are above it
    for (const host of [E, W, S, N]) {
      expect(turns(host).right.to.level).toBe(SPACEWAY_TRUNK_DECK);
      expect(turns(host).left.to.level).toBeGreaterThan(SPACEWAY_TRUNK_DECK);
    }
  });

  it('keeps every slip road off the running lanes of the trunks except at its own exit and merge', () => {
    for (const ramp of stackSegs()) for (const host of [E, W, S, N]) {
      const exitS = ramp.prev ? null : net.trans.find((t) => t.type === 'exit' && t.to === ramp && t.from === host)?.fromS ?? null;
      const mergeS = ramp.endT?.type === 'merge' && ramp.endT.to === host ? ramp.endT.toS : null;
      if (ramp.level > 0 && !(exitS !== null || mergeS !== null)) continue; // a flyover crosses the trunks it is not joined to
      for (let s = 0; s <= ramp.len; s += 50) {
        const p = ramp.path.at(s), n = host.path.nearest(p.x, p.y);
        const nearJoin = (exitS !== null && Math.abs(n.s - exitS) < 400 && s < 400) || (mergeS !== null && Math.abs(n.s - mergeS) < 400 && s > ramp.len - 400);
        if (nearJoin || ramp.level > 0) continue;
        expect(n.d, `${ramp.name} @${s | 0} over ${host.name}`).toBeGreaterThan(host.outerHalf + ramp.outerHalf - 2);
      }
    }
  });

  it('signs each junction twice in advance and at both exits, naming the exits in the order they come', () => {
    for (const seg of [E, W, S, N]) {
      const { left, right } = turns(seg);
      const gantries = net.signs.filter((sg) => sg.kind === 'gantry' && net.offset(seg, sg.seg) !== null && sg.panels.some((p) => p.title === left.label) && sg.panels.some((p) => p.title === right.label));
      const dists = gantries.map((sg) => Math.round(left.fromS - (net.offset(seg, sg.seg)! + sg.s))).sort((a, b) => b - a);
      expect(dists).toEqual([...SPACEWAY_SIGN_ADVANCE]);
      for (const sg of gantries) {
        expect(sg.panels.find((p) => p.side === 'R')!.title).toBe(left.label);
        expect(sg.panels.find((p) => p.side === 'L')!.title).toBe(right.label);
        for (const p of sg.panels) if (p.side !== 'C') expect(p.arrow).toBe(45);
      }
      for (const t of [left, right]) expect(net.signs.some((sg) => sg.kind === 'side' && sg.seg === seg && Math.abs(sg.s - (t.fromS + 50)) < 1 && sg.panels[0].title === t.label)).toBe(true);
    }
  });
});

describe('routes over the stack', () => {
  const goals = (id: string) => net.stationGoals(by(id));

  it('branch choices: from the approach to each junction, the fastest route to each of the other three hubs takes its own slip road', () => {
    const cases: [Seg, string, string, string][] = [
      [E, 'jove', 'vesta', 'kestrel'], [W, 'terra', 'kestrel', 'vesta'], [S, 'vesta', 'terra', 'jove'], [N, 'kestrel', 'jove', 'terra'],
    ];
    for (const [seg, straight, rightTo, leftTo] of cases) {
      const { left, right } = turns(seg), s = left.fromS - 6000;
      const r = net.route(seg, s, goals(straight))!;
      expect(r.trans.filter((t) => t.from === seg && t.type === 'exit')).toHaveLength(0);
      expect(net.route(seg, s, goals(rightTo))!.trans[0]).toBe(right);
      expect(net.route(seg, s, goals(leftTo))!.trans[0]).toBe(left);
    }
  });

  it('reaches every colony from every other one, with a finite legal time, and keeps the Harbor–Glacier choice (ADR 0001)', () => {
    for (const a of net.stations) for (const b of net.stations) if (a !== b) {
      const best = a.dep.map((seg) => net.route(seg, 150, goals(b.id))).filter(Boolean).sort((x, y) => x!.cost - y!.cost)[0];
      expect(best, `${a.id} → ${b.id}`).toBeTruthy();
      expect(Number.isFinite(best!.cost)).toBe(true);
    }
    const options = net.compareRoutes(by('harbor').dep.map((seg) => ({ seg, s: 150 })), goals('glacier'));
    expect(options.map((o) => o.mainRoad)).toEqual(['Polar Express', 'Harbor Run']);
    expect(net.corridor('harbor', 'glacier')).toBeTruthy();
  });

  it('keeps M1 the fastest Terra–Jove road, with the cameras and the lower posted zones still on it', () => {
    const options = net.compareRoutes(by('terra').dep.map((seg) => ({ seg, s: 150 })), goals('jove'));
    expect(options[0].mainRoad).toBe('M1');
    expect(options[0].cameras.map((c) => c.id)).toEqual(['cam-m1-f-19300']);
    expect(options[0].passThrough).toEqual([]);
    expect(options.length).toBe(2);
    // the legal time is the physical length at the posted limits, lower through the centre and at the stations
    const r = options[0].route;
    expect(r.cost).toBeGreaterThan(r.distance / SPEEDS[5]);
    expect(r.cost).toBeLessThan(r.distance / SPEEDS[3]);
    // a run that turns at the stack docks nowhere on the way
    expect(net.route(E, 1000, goals('kestrel'))!.trans.every((t) => t.kind !== 'dock')).toBe(true);
  });

  it('turns back without crossing the median: every trunk carriageway has a turn-back on each side of the stack, on the outer side', () => {
    for (const rd of [M1, M2]) for (const chain of [rd.f, rd.r]) {
      const uturns = chain.flatMap((seg) => seg.outs.filter((t) => t.type === 'exit' && t.kind === 'uturn').map((t) => ({ seg, t })));
      expect(uturns).toHaveLength(2);
      const mid = sAt(chain[1], 0, 0) + net.offset(chain[0], chain[1])!;
      const at = uturns.map(({ seg, t }) => net.offset(chain[0], seg)! + t.fromS).sort((a, b) => a - b);
      expect(at[0]).toBeLessThan(mid - STACK_BYPASS - 1000);
      expect(at[1]).toBeGreaterThan(mid + STACK_RETURN + 500);
      for (const { t } of uturns) { expect(t.side).toBe(1); expect(t.to.endT!.side).toBe(1); expect(t.to.level).toBeGreaterThan(0); }
      // from the trunk past the junction, the way back to the station behind is the next turn-back
      const back = chain[0].depStation!;
      const r = net.route(chain[1], sAt(chain[1], 0, 0) + STACK_RETURN + 800, goals(back.id))!;
      expect(r.trans.find((t) => t.type === 'exit')!.kind).toBe('uturn');
    }
  });

  it('never dead-ends: every slip road leads on to a carriageway, and every carriageway reaches every station', () => {
    for (const seg of net.segs) {
      if (seg.kind !== 'ramp') continue;
      let at: Seg = seg, hops = 0;
      while (at.kind === 'ramp' && hops < 6) { expect(at.endT, at.name).toBeTruthy(); at = at.endT!.to; hops++; }
      expect(at.kind, `${seg.name} ends on ${at.name}`).not.toBe('ramp');
    }
    for (const seg of net.segs) {
      if (seg.kind !== 'motorway' || seg.hq) continue;
      for (const st of net.stations) expect(net.route(seg, Math.min(100, seg.len / 2), goals(st.id)), `${seg.name} → ${st.id}`).not.toBeNull();
    }
  });

  it('offers a viable alternative when the approach to a slip road is blocked', () => {
    const { left } = turns(E);
    const s = left.fromS - 7000;
    const direct = net.route(E, s, goals('kestrel'), 0, true)!;
    expect(direct.trans[0]).toBe(left);
    // the flyover itself is coned off: the live route avoids it, and so does the Meridian bypass that the works sit beside
    const ramp = left.to, mark = { kind: 'roadworks' };
    ramp.blocks.push({ lane: 0, s0: 0, s1: ramp.len, inc: mark });
    try {
      const alt = net.route(E, s, goals('kestrel'), 0, true)!;
      expect(alt).not.toBeNull();
      expect(alt.trans).not.toContain(left);
      expect(alt.trans.every((t) => t.to !== ramp)).toBe(true);
      expect(alt.goal.seg.arrStation!.id).toBe('kestrel');
      expect(alt.cost).toBeGreaterThan(direct.cost);
      expect(alt.cost).toBeLessThan(direct.cost * 2.5);
      // it is a real way round, not the coned-off ramp costed as a last resort
      expect(alt.trans.some((t) => t.kind === 'uturn' || t.kind === 'dock' || t.to.road.includes('Bypass') || t.label === by('vesta').name)).toBe(true);
    } finally {
      ramp.blocks.length = 0;
    }
  });
});

// ----------------------------------------------------------------------------------------------------------- drives

/** a career with a loaded Road train contract from `from` to `to`, already under way */
function loaded(from: string, to: string, cls = CLASSES.length - 1) {
  const st = newDriverState();
  st.fuel = 1; st.deliveries = 3; st.mode = 'drive'; st.braking = false; st.speedSet = 5;
  st.job = { id: `${from}-${to}`, cargo: 'Ore', from, to, cls, pay: 1000, dist: 30000, stage: 'deliver', target: 900, elapsed: 0 };
  return st;
}
/** put a driver's rig at s in a lane of seg, moving at v, and give it a fresh route */
function teleport(d: Driver, seg: Seg, s: number, lane: number, v: number) {
  const p = d.veh, old = p.seg;
  old.veh.splice(old.veh.indexOf(p), 1);
  p.seg = seg; p.s = s; p.lane = lane; p.lat = seg.laneLat(lane); p.v = v; p.pend = null; p.resetTrail();
  seg.veh.push(p);
  d.station = null; d.pstate = 'drive';
  d.refreshRig();
  d.computeRoute(false);
}
/** a world with one loaded driver on `seg`, traffic all around and no random incidents or roadworks */
function world(seed: number, from: string, to: string, seg: Seg, s: number, lane: number, v: number) {
  const sim = new Sim({ seed, roadworks: false });
  const d = sim.addDriver('rig', loaded(from, to), sim.net.byId[from]);
  // a start before the section's beginning is on the section before it, where the rig can see the traffic around it
  const at = net.place(seg, s), live = sim.net.segs[net.segs.indexOf(at.seg)];
  teleport(d, live, at.s, Math.min(lane, live.lanes - 1), v);
  sim.populate();
  sim.inc.spawnT = sim.inc.stopT = Infinity;
  return { sim, d, seg: live };
}
/** step the world until `until` holds or `seconds` pass, with the scripted driver and a probe every step */
function drive(w: { sim: Sim; d: Driver }, seconds: number, until: () => boolean, probe: () => void = () => {}, script = bot()) {
  let t = 0;
  for (; t < seconds && !until(); t += STEP) {
    script(w.d, 0);
    w.sim.step(STEP);
    w.d.drain(); w.sim.events.length = 0;
    probe();
  }
  return t;
}
const sameRoad = (a: Seg, b: Seg) => a.road === b.road && a.name === b.name;
/** through traffic that is somewhere it has no business: a reserved strip, or the shoulder outside an aux zone */
function trespass(v: Veh): boolean {
  if (v.emergency || v.goShoulder || v.state === 'park' || v.state === 'parked' || v.wantLayby || v.seg.kind !== 'motorway') return false;
  // the player's own use of the strips is the driver's business (a patrol stop sends it to the shoulder and back): this
  // check is about AI traffic
  if (v.isPlayer) return false;
  const kind = v.seg.stripAt(v.lane), pend = v.pend === null ? 'running' : v.seg.stripAt(v.pend);
  const inAux = v.seg.auxAt(v.s, 1) !== null;
  return kind === 'emergency' || pend === 'emergency' || ((kind === 'shoulder' || pend === 'shoulder') && !inAux);
}

describe('driving the live super-spaceways', () => {
  it.each([
    ['M1 East', () => M1.f, 'terra', 'jove'], ['M1 West', () => M1.r, 'jove', 'terra'],
    ['M2 South', () => M2.f, 'kestrel', 'vesta'], ['M2 North', () => M2.r, 'vesta', 'kestrel'],
  ])('runs %s end to end at speed through traffic: the gain, the ten-lane trunk, the drop and the dock, with every ship in its own lanes', (_, chain, from, to) => {
    const first = chain()[0];
    const w = world(5, from, to, first, 400, 3, 100);
    const lanesSeen = new Set<number>(), tresp: string[] = [], median: string[] = [], lateDrop: string[] = [];
    let vMax = 0, docked = false, ticks = 0;
    const sections = chain().map((s) => w.sim.net.segs[net.segs.indexOf(s)]);
    drive(w, 240, () => docked, () => {
      const p = w.d.veh;
      ticks++;
      if (w.d.pstate === 'docked') docked = true;
      vMax = Math.max(vMax, p.v);
      if (sections.includes(p.seg)) lanesSeen.add(p.seg.lanes);
      if (ticks % 10) return;
      for (const v of w.sim.traffic.vs) {
        if (v.dead || !sections.includes(v.seg)) continue;
        if (trespass(v)) tresp.push(`${v.type} lane ${v.lane} on ${v.seg.name} ${v.s | 0}`);
        // nothing ever beyond the emergency lane's inner edge or the shoulder's outer edge
        if (v.lat < -v.seg.innerHalf + v.w / 2 - 1 || v.lat > v.seg.outerHalf - v.w / 2 + 1) median.push(`${v.type} lat ${v.lat | 0} on ${v.seg.name}`);
        // past a lane drop, nobody is still in the lane that ended
        if (v.seg.gain === 0 && v.seg.prev && v.s < 400 && v.lane === v.seg.lanes && !v.isPlayer && !v.goShoulder && v.state === 'drive' && !v.seg.auxAt(v.s, 1)) lateDrop.push(`${v.type} on ${v.seg.name} at ${v.s | 0}`);
      }
    });
    expect(docked).toBe(true);
    expect(vMax).toBeGreaterThan(SPEEDS[5] * 0.95);
    expect([...lanesSeen].sort()).toEqual([SPACEWAY_LANES, SPACEWAY_APPROACH_LANES].sort());
    expect(tresp.slice(0, 5).join('; '), 'trespass').toBe('');
    expect(median.slice(0, 5).join('; '), 'beyond the edges').toBe('');
    expect(lateDrop.slice(0, 5).join('; '), 'still in the dropped lane').toBe('');
    expect(w.d.veh.state).not.toBe('crashed');
  }, 180_000);

  it.each([
    ['E → S right turn', () => E, 'terra', 'vesta', 'right'], ['E → N flyover', () => E, 'terra', 'kestrel', 'left'],
    ['W → N right turn', () => W, 'jove', 'kestrel', 'right'], ['W → S flyover', () => W, 'jove', 'vesta', 'left'],
    ['S → W right turn', () => S, 'kestrel', 'terra', 'right'], ['S → E flyover', () => S, 'kestrel', 'jove', 'left'],
    ['N → E right turn', () => N, 'vesta', 'jove', 'right'], ['N → W flyover', () => N, 'vesta', 'terra', 'left'],
  ] as const)('takes the %s with a loaded rig under traffic and carries on along the crossing road', (_, seg, from, to, which) => {
    const host = seg(), t = turns(host)[which];
    const w = world(9, from, to, host, t.fromS - 5000, host.lanes - 3, 280);
    const onto = w.sim.net.segs[net.segs.indexOf(t.to.endT!.to)];
    let onRamp = false, maxLat = 0;
    drive(w, 90, () => w.d.veh.seg === onto && w.d.veh.s > t.to.endT!.toS + 900 && w.d.veh.lane < onto.lanes, () => {
      const p = w.d.veh;
      if (p.seg.name === t.to.name) { onRamp = true; maxLat = Math.max(maxLat, Math.abs(p.lat)); }
    });
    expect(onRamp).toBe(true);
    expect(maxLat).toBeLessThan(LW);
    expect(w.d.veh.seg).toBe(onto);
    expect(w.d.veh.lane).toBeLessThan(onto.lanes);
    expect(w.d.veh.state).not.toBe('crashed');
    expect(w.d.veh.route.every((tr) => tr.kind !== 'uturn')).toBe(true);
  }, 60_000);
});

/**
 * How much road a loaded starter rig needs to cross from the median lane to an exit under ordinary traffic, changing
 * lanes one at a time whenever the gap allows (the way a player does with the lane keys), then taking the exit lane.
 * Measured from the first advance gantry; recorded in docs/spaceway-interchanges.md.
 */
function farLaneRun(seed: number, host: Seg, t: Trans, from: string, to: string) {
  // the rig joins the road 4 km before the first gantry, in the median lane, so ordinary traffic has built up around it
  // by the time it reads the sign and starts across; distances are along the host carriageway, from the exit. The gantry
  // stands before the first turn exit (the flyover) and names both turns, so a right turn is read from the same place.
  const gantry = turns(host).left.fromS - SPACEWAY_SIGN_ADVANCE[0], at = net.place(host, gantry - 4000);
  const w = world(seed, from, to, at.seg, at.s, 0, SPEEDS[at.seg.limitAt(at.s)]);
  const live = w.sim.net.segs[net.segs.indexOf(host)], edge = host.lanes - 1;
  const along = (p: Veh) => { const off = w.sim.net.offset(live, p.seg); return off === null ? null : off + p.s; };
  let edgeAt: number | null = null, exitAt: number | null = null, blocked = 0;
  // a refused lane change reaches the driver through its onBlocked callback (a toast and a sound): count it there
  const onBlocked = w.d.onBlocked.bind(w.d);
  w.d.onBlocked = (kind, dir) => { blocked++; onBlocked(kind, dir); };
  const script = bot();
  drive(w, 90, () => { const s = along(w.d.veh); return s === null || s > t.fromS + 5; }, () => {
    const p = w.d.veh, s = along(p);
    if (s !== null && p.seg === live && p.lane === edge && edgeAt === null) edgeAt = s;
    if (s !== null && p.seg === live && p.lane === host.lanes && exitAt === null) exitAt = s;
  }, (d, i) => {
    script(d, i);
    const p = d.veh, s = along(p);
    // from the first gantry on, one legal lane change at a time towards the exit side: never while one is pending, and
    // only once the rig has settled in its lane, as a careful driver does
    if (s !== null && s >= gantry && p.pend === null && p.lane < edge && p.lane >= 0 && Math.abs(p.lat - p.seg.laneLat(p.lane)) < 2) d.laneChange(1);
  });
  const taken = w.d.veh.seg.name === t.to.name || w.d.veh.prevSeg?.name === t.to.name;
  return { taken, edgeBeforeExit: edgeAt === null ? null : t.fromS - edgeAt, exitLaneBeforeExit: exitAt === null ? null : t.fromS - exitAt, blocked, lane: w.d.veh.lane, seg: w.d.veh.seg.name };
}

describe('a loaded starter rig from the lane furthest from its exit', () => {
  const seeds = [1, 2, 3];
  it.each([
    ['E → N flyover (first exit)', () => E, 'terra', 'kestrel', 'left'], ['E → S right turn (second exit)', () => E, 'terra', 'vesta', 'right'],
    ['W → S flyover (first exit)', () => W, 'jove', 'vesta', 'left'], ['S → E flyover (first exit)', () => S, 'kestrel', 'jove', 'left'],
    ['N → W flyover (first exit)', () => N, 'vesta', 'terra', 'left'],
  ] as const)('reaches the exit lane from the median lane within the signed approach and takes the %s, for every seed', (_, seg, from, to, which) => {
    const host = seg(), t = turns(host)[which];
    for (const seed of seeds) {
      const r = farLaneRun(seed, host, t, from, to);
      expect(r.taken, `seed ${seed}: ended on ${r.seg} lane ${r.lane}`).toBe(true);
      expect(r.edgeBeforeExit, `seed ${seed}`).not.toBeNull();
      // in the edge lane before the exit lane opens, with room to spare
      expect(r.edgeBeforeExit!, `seed ${seed}`).toBeGreaterThan(t.fromS - t.aux!.s0 + 200);
    }
  }, 120_000);
});

describe('emergency access and stops on the live spaceway', () => {
  it('sends a responder along the emergency lane of each trunk, through both joins, past traffic stopped across the running lanes', () => {
    for (const [chain, label] of [[M1.f, 'M1 East'], [M1.r, 'M1 West'], [M2.f, 'M2 South'], [M2.r, 'M2 North']] as const) {
      const sim = new Sim({ seed: 4, roadworks: false });
      sim.inc.spawnT = sim.inc.stopT = Infinity;
      const segs = chain.map((s) => sim.net.segs[net.segs.indexOf(s)]);
      const wall = segs[1], wallS = 900;
      for (let lane = 0; lane < wall.lanes; lane++) {
        const v = sim.traffic.add('van', wall, wallS, lane, 0);
        v.state = 'stopped'; v.vDes = 0; v.stopAt = wallS;
      }
      const resp = sim.traffic.add('police', segs[0], segs[0].len - 1500, -1, 300);
      resp.emergency = true; resp.ignoreBlock = true; resp.siren = true; resp.vDes = 400;
      let minLat = Infinity, joins = 0, last = resp.seg;
      for (let t = 0; t < 70 && resp.seg !== segs[2]; t += STEP) {
        sim.step(STEP);
        if (resp.seg !== last) { joins++; last = resp.seg; }
        if (resp.seg.kind === 'motorway') minLat = Math.min(minLat, Math.abs(resp.lat - resp.seg.laneLat(-1)));
      }
      expect(resp.seg, label).toBe(segs[2]);
      expect(joins, label).toBe(2);
      expect(resp.lane, label).toBe(-1);
      expect(minLat, label).toBeLessThan(1);
      expect(resp.v, label).toBeGreaterThan(200);
    }
  }, 60_000);

  it('takes a breakdown from the median lane across all ten running lanes to the hard shoulder, and a responder past it', () => {
    const sim = new Sim({ seed: 6, roadworks: false });
    sim.inc.spawnT = sim.inc.stopT = Infinity;
    const live = sim.net.segs[net.segs.indexOf(E)];
    const v = sim.traffic.add('rig', live, 3000, 0, 200);
    v.state = 'broken'; v.goShoulder = true; v.stopT = 60;
    for (let t = 0; t < 40 && !(v.lane === live.lanes && v.v < 1); t += STEP) sim.step(STEP);
    expect(v.lane).toBe(live.lanes);
    expect(Math.abs(v.lat - live.laneLat(live.lanes))).toBeLessThan(2);
    const resp = sim.traffic.add('police', live, v.s - 2500, -1, 300);
    resp.emergency = true; resp.ignoreBlock = true; resp.siren = true; resp.vDes = 400;
    for (let t = 0; t < 20 && resp.s < v.s + 800; t += STEP) sim.step(STEP);
    expect(resp.s).toBeGreaterThan(v.s + 800);
    expect(resp.lane).toBe(-1);
  }, 30_000);
});

/** the same slice of the network, built twice, is the same network: the stack's geometry is deterministic */
describe('the live network is stable', () => {
  it('builds the same stack twice', () => {
    const other = new Network();
    const shape = (n: Network) => n.segs.map((s) => `${s.name}:${s.lanes}:${s.level}:${s.len.toFixed(1)}:${s.aux.map((a) => `${a.type}${a.s0 | 0}`).join(',')}`);
    expect(shape(other)).toEqual(shape(net));
    const named = (st: Station) => `${st.id}:${st.x}:${st.y}`;
    expect(other.stations.map(named)).toEqual(net.stations.map(named));
  });
});
