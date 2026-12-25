/**
 * Shared traffic across drivers (#53): what each client is told about the ships around it is bounded and consistent.
 * Two drivers in sight of each other are told about the same ships, each ship under one identity; the ring further
 * out is thinned without ships flickering on the client; a driver who reconnects in a queue takes back the same rig
 * and sees the queue at once.
 */
import { describe, expect, it } from 'vitest';
import { Path } from '../geom';
import { Seg } from '../network';
import { Veh } from '../traffic';
import { Authority } from './authority';
import { INTEREST, lingerSeconds, selectInterest } from './interest';
import { LocalNet } from './link';
import { netBot } from './netbot';
import { LIMITS, type Snap } from './protocol';
import type { NetClient } from './client';

function pair(rttMs: number, station = 'terra', seed = 11, snapshotHz?: number) {
  const authority = new Authority({ seed, snapshotHz });
  const net = new LocalNet(authority);
  const a = net.connect('acct-1', 'ada', { rttMs, station });
  const b = net.connect('acct-2', 'bo', { rttMs, station });
  return { authority, net, a, b };
}
function drive(net: LocalNet, clients: NetClient[], seconds: number, onFrame?: (t: number) => boolean | void, toward = 'vesta') {
  const bots = clients.map(() => netBot(toward));
  net.run(seconds, 1 / 60, (t) => { clients.forEach((c, i) => bots[i](c, c.driver.drain())); return onFrame?.(t); });
}
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
/** two ships on one section whose bodies (cab and trailers) overlap */
function overlapping(a: Veh, b: Veh): boolean {
  if (a.seg !== b.seg || Math.abs(a.lat - b.lat) >= (a.w + b.w) / 2 - 2) return false;
  return a.s - a.totLen < b.s - 8 && b.s - b.totLen < a.s - 8;
}

describe('the interest policy', () => {
  function ships(seg: Seg, xs: number[]): Veh[] {
    return xs.map((x) => { const v = new Veh('van', seg, x, 0, 0); v.x = x; v.y = 0; return v; });
  }
  it('sends everything near in every snapshot, thins the ring beyond by turns, and never goes past the cap', () => {
    const seg = new Seg('t', new Path([{ x: 0, y: 0 }, { x: 20000, y: 0 }]), 3, 'motorway');
    const inner = ships(seg, Array.from({ length: 30 }, (_, i) => 10000 - 2000 + i * 135));
    const outer = ships(seg, Array.from({ length: 60 }, (_, i) => (i % 2 ? 1 : -1) * (INTEREST.inner + 100 + Math.floor(i / 2) * 60) + 10000));
    const beyond = ships(seg, Array.from({ length: 10 }, (_, i) => 10000 + INTEREST.outer + 50 + i * 100));
    const vs = [...beyond, ...outer, ...inner];
    const seen = new Map<number, number>();
    for (let k = 0; k < INTEREST.outerEvery; k++) {
      const sel = selectInterest(vs, { x: 10000, y: 0, k });
      const ids = new Set(sel.map((s) => s.v.id));
      for (const v of inner) expect(ids.has(v.id)).toBe(true);
      for (const v of beyond) expect(ids.has(v.id)).toBe(false);
      const ring = sel.filter((s) => s.tier === 1);
      expect(ring.length).toBeGreaterThan(outer.length / INTEREST.outerEvery - 4);
      expect(ring.length).toBeLessThan(outer.length / INTEREST.outerEvery + 4);
      for (const s of sel) seen.set(s.v.id, (seen.get(s.v.id) ?? 0) + 1);
      // nearest first: the inner ring, then the outer by distance
      for (let i = 1; i < sel.length; i++) expect(sel[i - 1].tier < sel[i].tier || (sel[i - 1].tier === sel[i].tier && sel[i - 1].d2 <= sel[i].d2)).toBe(true);
    }
    // over one full turn, every ship in the ring was sent exactly once
    for (const v of outer) expect(seen.get(v.id)).toBe(1);
    for (const v of inner) expect(seen.get(v.id)).toBe(INTEREST.outerEvery);
    // the cap cuts the ring, never the inner ships; a durable ship in the ring is in every snapshot
    const capped = selectInterest(vs, { x: 10000, y: 0, k: 1 }, { ...INTEREST, cap: 36 });
    expect(capped).toHaveLength(36);
    expect(capped.filter((s) => s.tier === 0)).toHaveLength(30);
    const durable = outer[outer.length - 1];
    for (let k = 0; k < 3; k++) expect(selectInterest(vs, { x: 10000, y: 0, k, always: (v) => v === durable }).some((s) => s.v === durable)).toBe(true);
    expect(selectInterest(vs, { x: 10000, y: 0, k: 0, skip: (v) => v === inner[0] }).some((s) => s.v === inner[0])).toBe(false);
  });
});

describe('ships shared across drivers', () => {
  it('tells two drivers in sight of each other about the same ships, each under one identity and none on top of another', () => {
    const { authority, net, a, b } = pair(100);
    drive(net, [a, b], 20);
    const seats = [authority.seat('acct-1')!, authority.seat('acct-2')!];
    const rigs = seats.map((s) => s.driver.veh);
    expect(dist(rigs[0], rigs[1])).toBeLessThan(INTEREST.inner);
    const snaps = seats.map((s) => authority.snapshot(s));
    for (const snap of snaps) {
      const ids = [...snap.vehs.map((t) => t[0]), ...snap.rigs.map((r) => r.id), snap.me.id];
      expect(new Set(ids).size).toBe(ids.length);
      expect(snap.vehs.length).toBeLessThanOrEqual(LIMITS.maxSnapshotVehicles);
    }
    const live = authority.sim.traffic.vs.filter((v) => !v.dead && !v.isPlayer);
    // (a ship that appeared within the last round trip has not reached the clients yet)
    const between = live.filter((v) => dist(v, rigs[0]) <= INTEREST.inner && dist(v, rigs[1]) <= INTEREST.inner && v.age > 0.6);
    expect(between.length).toBeGreaterThan(8);
    const sent = snaps.map((s) => new Set(s.vehs.map((t) => t[0])));
    for (const v of between) { expect(sent[0].has(v.id)).toBe(true); expect(sent[1].has(v.id)).toBe(true); }
    // no two ships, on the authority or as either client draws them, occupy the same piece of road
    const piles: string[] = [];
    const check = (vs: Veh[], where: string) => { for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) if (vs[i].state !== 'crashed' && vs[j].state !== 'crashed' && overlapping(vs[i], vs[j])) piles.push(`${where}: ${vs[i].type} ${vs[i].id} and ${vs[j].type} ${vs[j].id} on ${vs[i].seg.name}`); };
    check(live.filter((v) => dist(v, rigs[0]) < INTEREST.outer), 'authority');
    for (const [name, c] of [['ada', a], ['bo', b]] as const) check([...c.ghosts.values()].map((g) => g.v).filter((v) => !v.dead), name);
    expect(piles.slice(0, 4).join('; ')).toBe('');
    // and both clients hold every shared ship under the authority's id
    for (const v of between) { expect(a.vehicle(v.id)).toBeTruthy(); expect(b.vehicle(v.id)).toBeTruthy(); }
  }, 60_000);

  it('keeps a ship on the client at least as long as the authority remembers telling it, at every supported snapshot rate', () => {
    // the client drops a ship after `lingerSnaps` snapshots' worth of time; the authority forgets it told the client
    // about a ship after `forgetAfter` snapshots. A dropped ship must be a forgotten one, or it comes back as an id
    // without details and is never shown again; and a ring ship (sent every `outerEvery`th snapshot) must never drop.
    expect(INTEREST.forgetAfter).toBeLessThan(INTEREST.lingerSnaps);
    expect(INTEREST.outerEvery).toBeLessThan(INTEREST.lingerSnaps);
    for (const hz of [1, 2, 5, 10, 20, 50]) {
      const linger = lingerSeconds(hz);
      expect(linger).toBeGreaterThanOrEqual(INTEREST.outerEvery / hz);
      for (let gap = 1; gap <= 20; gap++) {
        const dropped = gap / hz > linger + 1e-9, forgotten = gap > INTEREST.forgetAfter;
        if (dropped) expect(forgotten, `gap ${gap} at ${hz} Hz`).toBe(true);
        if (gap <= INTEREST.outerEvery) expect(dropped, `ring gap ${gap} at ${hz} Hz`).toBe(false);
      }
    }
    expect(lingerSeconds(20)).toBeCloseTo(0.3);
    expect(lingerSeconds(5)).toBeCloseTo(1.2);
    expect(lingerSeconds(0)).toBe(lingerSeconds(20));
    expect(lingerSeconds(NaN)).toBe(lingerSeconds(20));
  });

  function noFlicker(snapshotHz: number | undefined) {
    const { authority, net, a, b } = pair(50, 'terra', 11, snapshotHz);
    expect(a.linger).toBeCloseTo(lingerSeconds(authority.snapshotHz));
    drive(net, [a, b], 15);
    const rig = authority.seat('acct-1')!.driver.veh;
    // what the authority sends, and what the client shows, over the next seconds
    const inSnaps = new Map<number, number>(); let snaps = 0;
    const far = new Map<number, { min: number; max: number; frames: number; durable: boolean }>();
    const present = new Map<number, boolean[]>(); let frames = 0;
    net.tap = (key, raw) => {
      if (key !== 'acct-1' || !raw.startsWith('{"t":"snap"')) return;
      snaps++;
      for (const t of (JSON.parse(raw) as Snap).vehs) inSnaps.set(t[0], (inSnaps.get(t[0]) ?? 0) + 1);
    };
    drive(net, [a, b], 6, () => {
      frames++;
      for (const v of authority.sim.traffic.vs) {
        if (v.dead || v.isPlayer) continue;
        const d = dist(v, rig), f = far.get(v.id) ?? { min: Infinity, max: -Infinity, frames: 0, durable: false };
        f.min = Math.min(f.min, d); f.max = Math.max(f.max, d); f.frames++; f.durable ||= authority.sim.traffic.durableOf(v) !== null; far.set(v.id, f);
      }
      const shown = new Set(a.ghosts.keys());
      for (const id of far.keys()) { const p = present.get(id) ?? []; while (p.length < frames - 1) p.push(false); p.push(shown.has(id)); present.set(id, p); }
    });
    expect(snaps).toBeGreaterThan(6 * authority.snapshotHz - 3);
    // ships that stayed in the ring (alive most of the time), and ones that stayed near
    const alive = (f: { frames: number }) => f.frames / frames;
    const ring = [...far].filter(([, f]) => alive(f) > 0.6 && !f.durable && f.min > INTEREST.inner + 150 && f.max < INTEREST.outer - 300);
    const near = [...far].filter(([, f]) => alive(f) > 0.6 && f.max < INTEREST.inner - 150);
    expect(ring.length).toBeGreaterThan(3);
    expect(near.length).toBeGreaterThan(3);
    // the ring is sent in about one snapshot in `outerEvery` while alive, the inner ships in every one
    for (const [id, f] of ring) expect(inSnaps.get(id) ?? 0, `ring ship ${id}`).toBeLessThan(snaps * alive(f) * (1 / INTEREST.outerEvery + 0.2));
    for (const [id, f] of near) expect(inSnaps.get(id) ?? 0, `near ship ${id}`).toBeGreaterThan(snaps * alive(f) * 0.85);
    // yet the client shows a ring ship steadily: once it has appeared it stays, with no gaps
    let flickers = 0;
    for (const [id] of ring) {
      const p = present.get(id)!;
      const first = p.indexOf(true);
      if (first < 0) continue;
      for (let i = first; i < p.length; i++) if (!p[i] && p.slice(i).some(Boolean)) { flickers++; break; }
    }
    expect(flickers).toBe(0);
    expect(ring.filter(([id]) => present.get(id)!.some(Boolean)).length).toBeGreaterThan(ring.length * 0.8);
    // and at the end every ring ship still alive within the ring is on the client's screen
    const stillIn = new Set(a.ghosts.keys());
    for (const [id] of ring) {
      const v = authority.sim.traffic.vs.find((o) => o.id === id);
      if (v && !v.dead && present.get(id)!.some(Boolean) && dist(v, rig) < INTEREST.outer - 300) expect(stillIn.has(id), `ring ship ${id} at the end`).toBe(true);
    }
  }
  it('shows a ring ship through repeated position-only refreshes at 5 Hz: details once, then ids every third snapshot', () => {
    // the reviewer's case (W-13 P2): at ST_SNAPSHOT_HZ=5 a ring ship goes out at k=0 with its details, then at k=3, 6, ...
    // as an id alone, 0.6 s apart. The client must keep it across every gap, or the id-only refreshes draw nothing.
    const { authority, net, a, b } = pair(50, 'terra', 11, 5);
    expect(authority.snapshotHz).toBe(5);
    net.run(1, 1 / 60, () => { a.driver.drain(); b.driver.drain(); });
    const rig = authority.seat('acct-1')!.driver.veh, tr = authority.sim.traffic;
    // a van halted in the ring, between the inner radius and where the authority would recycle it
    let ship: Veh | null = null;
    for (const seg of authority.sim.net.segs) {
      if (seg.kind !== 'motorway' || ship) continue;
      for (let s = 200; s < seg.len - 200 && !ship; s += 100) {
        const p = seg.path.at(s);
        const d = Math.hypot(p.x - rig.x, p.y - rig.y);
        if (d > INTEREST.inner + 400 && d < INTEREST.inner + 1000 && tr.laneFree(seg, s, 1, 60, 150, 150)) {
          ship = tr.add('van', seg, s, 1, 0); ship.stopAt = s; ship.lcCool = 1e9;
        }
      }
    }
    expect(ship).not.toBeNull();
    const id = ship!.id;
    const sentAt: number[] = [], metaAt: number[] = []; let snaps = 0;
    net.tap = (key, raw) => {
      if (key !== 'acct-1' || !raw.startsWith('{"t":"snap"')) return;
      const snap = JSON.parse(raw) as Snap; snaps++;
      if (snap.vehs.some((t) => t[0] === id)) sentAt.push(snaps);
      if (snap.meta.some((m) => m[0] === id)) metaAt.push(snaps);
    };
    const shown: boolean[] = [];
    net.run(6, 1 / 60, () => { a.driver.drain(); b.driver.drain(); shown.push(a.ghosts.has(id) && !a.ghosts.get(id)!.v.dead); });
    expect(ship!.dead).toBe(false);
    expect(Math.hypot(ship!.x - rig.x, ship!.y - rig.y)).toBeGreaterThan(INTEREST.inner);
    // sent every third snapshot, its details only the first time
    expect(snaps).toBeGreaterThanOrEqual(28);
    expect(sentAt.length).toBeGreaterThanOrEqual(Math.floor(snaps / INTEREST.outerEvery) - 1);
    for (let i = 1; i < sentAt.length; i++) expect(sentAt[i] - sentAt[i - 1]).toBe(INTEREST.outerEvery);
    expect(metaAt).toEqual([sentAt[0]]);
    // and on the client it appears once and never goes away
    const first = shown.indexOf(true);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(60);
    expect(shown.slice(first).every(Boolean)).toBe(true);
  }, 30_000);
  it('thins the ring beyond the inner radius without any ship flickering on the client', () => noFlicker(undefined), 60_000);
  it('keeps the ring steady at the lowest snapshot rates the server allows (ST_SNAPSHOT_HZ=5)', () => noFlicker(5), 60_000);

  it('brings a driver who reconnects in a queue back to the same rig with the queue around it, each ship once', () => {
    const { authority, net, a, b } = pair(100);
    drive(net, [a, b], 25);
    const seat = authority.seat('acct-1')!, ra = seat.driver.veh;
    expect(ra.seg.kind).toBe('motorway');
    // a row of ships halted across every lane but the innermost a little way ahead (a dock gate's kind of stop, so the
    // sat-nav has nothing to divert around): a queue builds behind them and the rig drives into it
    const seg = ra.seg, stopS = ra.s + 2600, tr = authority.sim.traffic;
    expect(stopS).toBeLessThan(seg.len - 1500);
    const held: Veh[] = [];
    for (let lane = 1; lane < seg.lanes; lane++) {
      const v = seg.veh.find((o) => !o.isPlayer && !o.dead && o.lane === lane && o.pend === null && o.state === 'drive' && o.s > stopS - 700 && o.s < stopS - 60 && !tr.durableOf(o))
        ?? (tr.laneFree(seg, stopS - 300, lane, 60, 80, 80) ? tr.add('van', seg, stopS - 300, lane, 60) : null);
      if (v) { v.stopAt = stopS; v.lcCool = 1e9; held.push(v); }
    }
    expect(held.length).toBeGreaterThan(5);
    let queued = false;
    drive(net, [a, b], 90, () => {
      const inQueue = ra.v < 20 && ra.seg === seg && stopS - ra.s > 0 && stopS - ra.s < 1500;
      if (inQueue) queued = true;
      return queued;
    });
    expect(queued).toBe(true);
    const neighbours = authority.sim.traffic.vs.filter((v) => !v.dead && !v.isPlayer && dist(v, ra) <= INTEREST.inner);
    expect(neighbours.filter((v) => v.seg === seg && v.v < 40).length).toBeGreaterThan(3);
    const vid = ra.id, at = { seg: ra.seg, s: ra.s };
    net.disconnect('acct-1');
    drive(net, [b], 2);
    // the rig is still there, braked to a halt where it was
    expect(seat.driver.veh).toBe(ra);
    expect(ra.seg).toBe(at.seg);
    expect(ra.s - at.s).toBeLessThan(200);
    const a2 = net.connect('acct-1', 'ada', { rttMs: 100, station: 'terra' });
    expect(a2.you.id).toBe(vid);
    expect(a2.driver.veh.id).toBe(vid);
    expect(a2.driver.veh.seg).toBe(a2.net.segs[authority.sim.net.segs.indexOf(ra.seg)]);
    expect(Math.abs(a2.driver.veh.s - ra.s)).toBeLessThan(5);
    // the welcome alone shows every ship around the rig, each once, where the authority has it
    const now = authority.sim.traffic.vs.filter((v) => !v.dead && !v.isPlayer && dist(v, ra) <= INTEREST.inner);
    expect(now.length).toBeGreaterThan(3);
    for (const v of now) {
      const g = a2.vehicle(v.id)!;
      expect(g, `ship ${v.id}`).toBeTruthy();
      expect(dist(g, v)).toBeLessThan(80);
    }
    expect(a2.ghosts.size).toBe(new Set([...a2.ghosts.keys()]).size);
    const ids = [...a2.ghosts.values()].map((g) => g.v.id);
    expect(new Set(ids).size).toBe(ids.length);
    // the queue clears, and driving on from it works as before
    for (const v of held) { v.stopAt = null; v.lcCool = 0; }
    drive(net, [a2, b], 5);
    expect(a2.stats.hard).toBeLessThanOrEqual(1);
    expect(a2.closed).toBeNull();
  }, 120_000);
});
