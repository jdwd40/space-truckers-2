/**
 * Two drivers in one authoritative world (#48), over the in-memory link: every message crosses as JSON text, as over
 * the WebSocket, so a client knows only what the protocol carries.
 */
import { describe, expect, it } from 'vitest';
import { STEP } from '../sim/sim';
import { Authority } from './authority';
import { LocalNet } from './link';
import { netBot } from './netbot';
import { parseClientMessage, LIMITS, type Snap, type ServerMsg } from './protocol';
import type { NetClient } from './client';

/** a world with two drivers at `station`, each behind a link of the given round trip */
function pair(rttMs: number, station = 'terra', seed = 11) {
  const authority = new Authority({ seed });
  const net = new LocalNet(authority);
  const a = net.connect('acct-1', 'ada', { rttMs, station });
  const b = net.connect('acct-2', 'bo', { rttMs, station });
  return { authority, net, a, b };
}

/** drive both clients with the scripted driver for `seconds` */
function drive(net: LocalNet, clients: NetClient[], seconds: number, toward = 'vesta') {
  const bots = clients.map(() => netBot(toward));
  net.run(seconds, 1 / 60, () => clients.forEach((c, i) => bots[i](c, c.driver.drain())));
}

/** how far a client's rig may be from the authority's: it runs ahead by the round trip and a margin, plus a little */
function aheadBy(c: NetClient, authority: Authority, v: number) {
  return (c.ct - authority.tick * STEP) * v + 30;
}

/** the authority's next snapshot for `key`, as it would go out */
function snapFor(authority: Authority, key: string): Snap {
  authority.seat(key)!.ready = true;
  const out = authority.outbox(key, true);
  return out.find((m): m is Snap => m.t === 'snap')!;
}

describe('a shared world', () => {
  it('gives each driver its own rig and shows it to the other under the same identity', () => {
    const { authority, net, a, b } = pair(100);
    drive(net, [a, b], 25);
    const ra = authority.seat('acct-1')!.driver.veh, rb = authority.seat('acct-2')!.driver.veh;
    expect(a.you.id).toBe(ra.id);
    expect(b.you.id).toBe(rb.id);
    expect(ra.id).not.toBe(rb.id);
    // each client's own rig carries its authority id, and the other's rig is a ghost under that driver's id
    expect(a.driver.veh.id).toBe(ra.id);
    const seenByA = a.vehicle(rb.id)!, seenByB = b.vehicle(ra.id)!;
    expect(seenByA).toBeTruthy();
    expect(seenByB).toBeTruthy();
    expect(seenByA.ghost && seenByB.ghost).toBe(true);
    expect(a.names.get(rb.id)).toBe('bo');
    // both see the other where that driver's own client has it, to within a few rig lengths of dead reckoning
    expect(Math.hypot(seenByA.x - b.driver.veh.x, seenByA.y - b.driver.veh.y)).toBeLessThan(60);
    expect(Math.hypot(seenByB.x - a.driver.veh.x, seenByB.y - a.driver.veh.y)).toBeLessThan(60);
  }, 30_000);

  it('shows the same ships and incidents to both drivers under stable ids', () => {
    const { authority, net, a, b } = pair(100, 'terra');
    drive(net, [a, b], 10);
    // a breakdown on the road both are on
    const rig = authority.seat('acct-1')!.driver.veh;
    const npc = authority.sim.traffic.vs.find((v) => !v.isPlayer && !v.dead && v.seg === rig.seg && v.seg.kind === 'motorway' && v.lane >= 0 && v.lane < v.seg.lanes && Math.abs(v.s - rig.s) < 1500)
      ?? authority.sim.traffic.vs.find((v) => !v.isPlayer && !v.dead && v.seg.kind === 'motorway' && v.lane >= 0 && v.lane < v.seg.lanes && Math.hypot(v.x - rig.x, v.y - rig.y) < 2500)!;
    expect(npc).toBeTruthy();
    const inc = authority.sim.inc.playerBreakdown(npc)!;
    expect(inc).toBeTruthy();
    drive(net, [a, b], 3);
    for (const c of [a, b]) {
      const mine = c.sim.inc.list.find((i) => i.id === inc.id)!;
      expect(mine).toBeTruthy();
      expect(mine.seg).toBe(c.net.segs[authority.sim.net.segs.indexOf(inc.seg)]);
      expect(mine.cas.map((v) => v.id)).toEqual(inc.cas.map((v) => v.id));
      // the casualty's blocks are in this client's roads, so its predicted rig plans around them
      expect(mine.blocks.length).toBe(inc.blocks.length);
    }
    // ships both clients see are the same ships: same ids, nearly the same places
    const common = [...a.ghosts.keys()].filter((id) => b.ghosts.has(id));
    expect(common.length).toBeGreaterThan(5);
    for (const id of common) {
      const va = a.ghosts.get(id)!.v, vb = b.ghosts.get(id)!.v;
      expect(Math.hypot(va.x - vb.x, va.y - vb.y)).toBeLessThan(40);
    }
  }, 30_000);

  it('brings a driver who joins late into the current world at once', () => {
    const { authority, net, a, b } = pair(100);
    drive(net, [a, b], 15);
    const late = net.connect('acct-3', 'cy', { rttMs: 100, station: 'terra' });
    // the welcome alone (before any snapshot) already shows the others, the clock and the signals
    expect(late.vehicle(a.you.id)).toBeTruthy();
    expect(late.vehicle(b.you.id)).toBeTruthy();
    expect(late.serverTick).toBe(authority.tick);
    // the signals run on the authority's clock, shown at the client's own (slightly later) time
    const ahead = late.ct - authority.tick * STEP;
    late.net.signals.forEach((s, i) => expect(s.t - authority.sim.net.signals[i].t).toBeCloseTo(ahead, 6));
    drive(net, [a, b, late], 2);
    expect(a.vehicle(late.you.id)).toBeTruthy();
  }, 30_000);

  it('keeps every other driver moving while one has the map or pause menu open', () => {
    const { authority, net, a, b } = pair(100);
    drive(net, [a, b], 12);
    const linkA = net.links.get('acct-1')!;
    linkA.live = false; // a's tab stops stepping and reading, as behind a menu or in the background
    const tick0 = authority.tick, snaps0 = b.stats.snaps, odo0 = authority.seat('acct-2')!.odo;
    drive(net, [b], 8);
    expect(authority.tick - tick0).toBe(Math.round(8 / STEP));
    expect(b.stats.snaps - snaps0).toBeGreaterThanOrEqual(8 * authority.snapshotHz - 2);
    expect(authority.seat('acct-2')!.odo - odo0).toBeGreaterThan(200);
    // a comes back and catches up with where its rig has been driven meanwhile
    linkA.live = true;
    drive(net, [a, b], 3);
    const ra = authority.seat('acct-1')!.driver.veh;
    expect(Math.hypot(a.driver.veh.x - ra.x, a.driver.veh.y - ra.y)).toBeLessThan(aheadBy(a, authority, ra.v));
    expect(a.stats.hard).toBe(1); // once, to take the rig back after the stall
    expect(a.stats.err.slice(-20).every((e) => e < 10)).toBe(true);
  }, 30_000);
});

describe('driving across the link', () => {
  it('merges, turns, queues and docks at a 200 ms round trip, with the prediction staying on the authority', () => {
    // a traffic layout in which neither rig misses the Vesta exit: a detour costs more than the five minutes allowed
    const { authority, net, a, b } = pair(200, 'terra', 14);
    const bots = [netBot('vesta'), netBot('vesta')];
    const seen = [new Set<string>(), new Set<string>()];
    // drive until both have docked (a missed exit costs a detour), five minutes at most
    net.run(300, 1 / 60, () => [a, b].map((c, i) => {
      const ev = c.driver.drain();
      for (const e of ev) {
        if (e.kind === 'trans' && (e.trans.type === 'merge' || e.trans.type === 'exit')) seen[i].add(e.trans.type);
        if (e.kind === 'docked') seen[i].add('docked');
      }
      const p = c.driver.veh;
      if (p.leadGap < 120 && p.leadV < 40 && p.acc < -60 && p.v > 15) seen[i].add('queue');
      bots[i](c, ev);
      return seen[i].has('docked');
    }).every(Boolean) && (seen[0].has('queue') || seen[1].has('queue')));
    net.run(1); // let the last controls land
    // between them the two drivers brake in a queue; each merges, takes an exit and docks
    expect(seen[0].has('queue') || seen[1].has('queue')).toBe(true);
    for (const [i, c] of [a, b].entries()) {
      expect([...seen[i]].filter((k) => k !== 'queue').sort()).toEqual(['docked', 'exit', 'merge']);
      const err = [...c.stats.err].sort((x, y) => x - y);
      expect(err[Math.floor(err.length * 0.95)]).toBeLessThan(2);
      expect(err[err.length - 1]).toBeLessThan(40);
      expect(c.stats.hard).toBe(0);
      // every control the driver gave was applied
      expect(c.stats.refused).toBe(0);
      expect(c.unacked).toBe(0);
      // the client and the authority agree on where the rig ends up
      const r = authority.seat(i === 0 ? 'acct-1' : 'acct-2')!.driver.veh;
      expect(Math.hypot(c.driver.veh.x - r.x, c.driver.veh.y - r.y)).toBeLessThan(aheadBy(c, authority, r.v));
    }
  }, 120_000);

  it('slides the rig back when the authority refuses a lane change the client predicted', () => {
    // at 200 ms the client has finished its lane change (0.12 s) well before the authority picks the request up
    const { authority, net, a, b } = pair(200);
    // get a onto a motorway at cruising speed, in a lane with an open lane to its left on both client and authority
    // (the first stretch out of Terra Nova is busy: it can take a couple of minutes for the moment to come)
    const bot = netBot('vesta');
    const seat = authority.seat('acct-1')!, rig = seat.driver.veh;
    let ready = false;
    net.run(180, 1 / 60, () => {
      bot(a, a.driver.drain()); b.driver.drain();
      const p = a.driver.veh, seg = p.seg;
      ready = seg.kind === 'motorway' && p.lane > 0 && p.lane < seg.lanes - 1 && p.pend === null && p.v > 120 && a.unacked === 0 && a.driver.pstate === 'drive'
        && authority.sim.net.segs.indexOf(rig.seg) === a.net.segs.indexOf(seg) && rig.lane === p.lane && rig.pend === null
        && a.sim.traffic.laneFree(seg, p.s, p.lane + 1, p.totLen) && !a.sim.traffic.laneClosed(seg, p.lane + 1, p.s);
      return ready;
    });
    expect(ready).toBe(true);
    const target = a.driver.veh.lane + 1;
    a.control({ k: 'lane', d: 1 });
    expect(a.driver.veh.pend).toBe(target);
    // the authority takes the request; by then the client has already moved over. Now a ship pulls alongside in the
    // target lane on the authority only, so its lane change cannot complete there.
    let blocker: ReturnType<typeof authority.sim.traffic.add> | null = null;
    let predicted = false, authorityMoved = false, laneBeforeOverrule = -1;
    net.run(5, 1 / 60, () => {
      if (!blocker && rig.pend === target) {
        blocker = authority.sim.traffic.add('van', rig.seg, rig.s, target, rig.v);
        blocker.lcCool = 99;
        laneBeforeOverrule = a.driver.veh.lane;
      }
      if (blocker && !blocker.dead && blocker.seg === rig.seg) { blocker.s = rig.s; blocker.v = rig.v; blocker.lane = target; blocker.pend = null; }
      if (a.driver.veh.lane === target) predicted = true;
      if (rig.lane === target) authorityMoved = true;
    });
    expect(blocker).not.toBeNull();
    expect(laneBeforeOverrule).toBe(target); // the client had predicted the move
    expect(predicted).toBe(true);
    expect(authorityMoved).toBe(false);
    // the authority's lane won, and the rig slid back without being put back outright
    expect(a.stats.overrules).toBeGreaterThanOrEqual(1);
    expect(a.driver.veh.lane).toBe(rig.lane);
    expect(a.stats.hard).toBe(0);
    expect(Math.hypot(a.driver.veh.x - rig.x, a.driver.veh.y - rig.y)).toBeLessThan(aheadBy(a, authority, rig.v));
  }, 30_000);
});

describe('what a client may send', () => {
  function seated() {
    const authority = new Authority({ seed: 3 });
    authority.connect('acct-1', { name: 'ada', station: 'terra' });
    authority.connect('acct-2', { name: 'bo', station: 'terra' });
    const take = (key: string) => authority.outbox(key, false);
    return { authority, take };
  }
  const refusals = (out: ServerMsg[]) => out.filter((m) => m.t === 'refused').map((m) => (m as { code: string }).code);

  it('refuses repeats, frames out of order, stale and far-future ticks', () => {
    const { authority, take } = seated();
    for (let i = 0; i < 60; i++) authority.step();
    const t = authority.tick;
    const send = (o: object) => authority.receive('acct-1', JSON.stringify(o));
    expect(send({ t: 'in', seq: 5, tick: t, a: { k: 'brake' } }).ok).toBe(true);
    expect(send({ t: 'in', seq: 5, tick: t, a: { k: 'brake' } }).ok).toBe(false); // repeated
    expect(send({ t: 'in', seq: 4, tick: t, a: { k: 'brake' } }).ok).toBe(false); // out of order
    expect(send({ t: 'in', seq: 6, tick: t - LIMITS.maxInputLagTicks - 1, a: { k: 'brake' } }).ok).toBe(false); // stale
    expect(send({ t: 'in', seq: 7, tick: t + LIMITS.maxInputLeadTicks + 1, a: { k: 'brake' } }).ok).toBe(false); // early
    expect(refusals(take('acct-1'))).toEqual(['duplicate', 'stale', 'stale', 'early']);
    // the accepted one is applied at its tick, once
    const q = authority.seat('acct-1')!.queue;
    expect(q.map((x) => x.seq)).toEqual([5]);
  });

  it('applies controls in the order they were sent, and acknowledges none still waiting', () => {
    const { authority, take } = seated();
    for (let i = 0; i < 60; i++) authority.step();
    const seat = authority.seat('acct-1')!;
    seat.driver.st.mode = 'drive';
    const t = authority.tick;
    const send = (o: object) => authority.receive('acct-1', JSON.stringify(o));
    // the client's clock was corrected backwards between two controls: the newer one is stamped earlier
    expect(send({ t: 'in', seq: 1, tick: t + 10, a: { k: 'speed', n: 5 } }).ok).toBe(true);
    expect(send({ t: 'in', seq: 2, tick: t + 2, a: { k: 'speed', n: 1 } }).ok).toBe(true);
    for (let i = 0; i < 5; i++) authority.step();
    expect(seat.acked).toBe(0); // nothing applied yet: seq 1 is still waiting, so seq 2 waits behind it
    for (let i = 0; i < 10; i++) authority.step();
    expect(seat.acked).toBe(2);
    expect(seat.driver.st.speedSet).toBe(1); // the newer intent stands
    expect(refusals(take('acct-1'))).toEqual([]);
  });

  it('never lets a message name a driver, a rig or an account', () => {
    const { authority, take } = seated();
    const other = authority.seat('acct-2')!.vid;
    for (const k of ['vehicle', 'driver', 'accountId', 'vid', 'rig', 'seat']) {
      const r = authority.receive('acct-1', JSON.stringify({ t: 'in', seq: 1, tick: 0, a: { k: 'lane', d: 1, [k]: other } }));
      expect(r).toMatchObject({ ok: false, code: 'forbidden-field' });
    }
    expect(authority.receive('acct-1', JSON.stringify({ t: 'in', seq: 1, tick: 0, a: { k: 'brake' }, vehicle: other })).ok).toBe(false);
    expect(refusals(take('acct-1')).every((c) => c === 'forbidden-field')).toBe(true);
    // nothing reached the other driver's rig
    expect(authority.seat('acct-2')!.queue).toEqual([]);
  });

  it('refuses malformed, oversized and unknown messages without throwing', () => {
    for (const raw of ['', 'null', '[]', '{', '{"t":"in"}', '{"t":"in","seq":0,"tick":0,"a":{"k":"brake"}}', '{"t":"in","seq":1.5,"tick":0,"a":{"k":"brake"}}',
      '{"t":"in","seq":1,"tick":-1,"a":{"k":"brake"}}', '{"t":"in","seq":1,"tick":0,"a":{"k":"speed","n":9}}', '{"t":"in","seq":1,"tick":0,"a":{"k":"lane","d":2}}',
      '{"t":"in","seq":1,"tick":0,"a":{"k":"accept","job":"<script>"}}', '{"t":"in","seq":1,"tick":0,"a":{"k":"teleport"}}', '{"t":"admin"}',
      '{"t":"in","seq":1,"tick":0,"a":{"k":"waypoint","x":1e999,"y":0}}', '{"t":"ping","c":"x"}', 'x'.repeat(LIMITS.maxClientMessageBytes + 1)]) {
      const p = parseClientMessage(raw);
      expect(p.ok, raw.slice(0, 60)).toBe(false);
    }
    expect(parseClientMessage('{"t":"in","seq":3,"tick":10,"a":{"k":"speed","n":4}}')).toEqual({ ok: true, msg: { t: 'in', seq: 3, tick: 10, a: { k: 'speed', n: 4 } } });
  });

  it('refuses a move that is not legal for the driver now, and says why', () => {
    const { authority, take } = seated();
    // docked at the board: no driving controls, and only jobs actually on offer here
    const send = (seq: number, a: object) => authority.receive('acct-1', JSON.stringify({ t: 'in', seq, tick: authority.tick, a }));
    send(1, { k: 'lane', d: 1 });
    send(2, { k: 'accept', job: 'nowhere-else' });
    send(3, { k: 'quote', ok: true });
    authority.step();
    const out = take('acct-1').filter((m) => m.t === 'refused') as { seq: number; code: string }[];
    expect(out.map((m) => [m.seq, m.code])).toEqual([[1, 'illegal'], [2, 'illegal'], [3, 'illegal']]);
    // a job another driver was offered cannot be taken from this seat either
    const theirs = authority.seat('acct-2')!.offered!.find((j) => !j.locked)!;
    const mine = authority.seat('acct-1')!.offered!.map((j) => j.id);
    if (!mine.includes(theirs.id)) {
      send(4, { k: 'accept', job: theirs.id });
      authority.step();
      expect(refusals(take('acct-1'))).toEqual(['illegal']);
    }
  });

  it('limits how fast a client may send, and drops one that keeps misbehaving', () => {
    const { authority, take } = seated();
    let ok = 0, closed = false;
    for (let i = 1; i <= LIMITS.inputBurst + 10; i++) if (authority.receive('acct-1', JSON.stringify({ t: 'in', seq: i, tick: 0, a: { k: 'brake' } })).ok) ok++;
    expect(ok).toBe(LIMITS.inputBurst);
    expect(refusals(take('acct-1'))).toContain('rate');
    for (let i = 0; i < LIMITS.maxRefusalsPerMinute + 5 && !closed; i++) closed = !!(authority.receive('acct-1', '{') as { close?: boolean }).close;
    expect(closed).toBe(true);
  });
});

describe('what a driver is told about the others', () => {
  it('sends only public facts about other drivers and nothing of their careers', () => {
    const authority = new Authority({ seed: 11 });
    const net = new LocalNet(authority);
    const a = net.connect('acct-1', 'ada', { rttMs: 100, station: 'terra' });
    const b = net.connect('acct-2', 'bo', { rttMs: 100, station: 'glacier' });
    drive(net, [a, b], 20);
    const seatB = authority.seat('acct-2')!;
    expect(seatB.driver.st.job).toBeTruthy();
    const snap = snapFor(authority, 'acct-1');
    const raw = JSON.stringify(snap);
    // the other driver appears only as a public rig record
    const rig = snap.rigs.find((r) => r.id === seatB.vid)!;
    expect(Object.keys(rig).sort()).toEqual(['flags', 'id', 'lane', 'lat', 'name', 'patrol', 'pend', 's', 'seg', 'sig', 'state', 'trailers', 'v']);
    expect(snap.me.id).toBe(authority.seat('acct-1')!.vid);
    // b's cargo, money, contract and route are nowhere in what a is sent
    const job = seatB.driver.st.job!;
    expect(raw).not.toContain(`"${job.id}"`);
    expect(raw).not.toContain(job.cargo);
    expect(raw).not.toContain('acct-2');
    if (seatB.driver.st.money !== snap.me.st.money) expect(raw).not.toMatch(new RegExp(`"money":${seatB.driver.st.money}\\b`));
    // a's own record does not leak into b's either, and neither carries account keys
    const toB = JSON.stringify(snapFor(authority, 'acct-2'));
    expect(toB).not.toContain(`"${authority.seat('acct-1')!.driver.st.job?.id ?? 'no job'}"`);
    expect(toB).not.toContain('acct-1');
    // a's events are its own: none of b's boards, toasts or deliveries
    expect(snap.ev.every((e) => e.kind !== 'board' || (e.jobs as { id: string }[]).every((j) => j.id !== job.id))).toBe(true);
  }, 30_000);

  it('keeps each snapshot bounded however busy the world is', () => {
    const { authority, net, a, b } = pair(50);
    drive(net, [a, b], 10);
    const snap = snapFor(authority, 'acct-1');
    expect(snap.vehs.length).toBeLessThanOrEqual(LIMITS.maxSnapshotVehicles);
    expect(JSON.stringify(snap).length).toBeLessThan(40_000);
  }, 30_000);
});

describe('the client world', () => {
  it('keeps the title screen until the player starts, then opens the board the authority offered', () => {
    const authority = new Authority({ seed: 11 });
    const net = new LocalNet(authority);
    const c = net.connect('acct-1', 'ada', { rttMs: 50, station: 'terra', title: true });
    net.run(1);
    expect(c.driver.st.mode).toBe('title');
    const board = c.start();
    expect(c.driver.st.mode).toBe('board');
    expect(board?.station.id).toBe('terra');
    expect(board!.jobs.map((j) => j.id)).toEqual(authority.seat('acct-1')!.offered!.map((j) => j.id));
  });

  it('never moves a ghost itself, while the predicted rig still queues behind it', () => {
    const { net, a } = pair(100);
    drive(net, [a], 12);
    const p = a.driver.veh;
    expect(p.seg.kind).toBe('motorway');
    // put one of the ghosts 150 units ahead of the rig in its lane, as a snapshot would
    const g = [...a.ghosts.values()][0]!.v;
    g.seg = p.seg; g.s = Math.min(p.seg.len - 1, p.s + 150); g.lane = p.lane; g.lat = p.lat; g.pend = null; g.v = 0;
    const before = { s: g.s, lane: g.lane };
    a.sim.traffic.update(0.02);
    expect({ s: g.s, lane: g.lane }).toEqual(before); // traffic.update left it to the snapshots
    // the predicted rig sees it as the ship it follows: the gap is to its tail
    expect(Math.abs(p.leadGap - (g.s - g.totLen - p.s))).toBeLessThan(10);
  }, 30_000);

  it('leaves the solo world as it was: no ghosts unless a client places them', () => {
    const solo = new Authority({ seed: 2 });
    expect(solo.sim.traffic.vs.every((v) => !v.ghost)).toBe(true);
  });

  it('holds snapshots back until a new connection has spoken, so a page still loading is not flooded', () => {
    const authority = new Authority({ seed: 2 });
    authority.connect('acct-1', { name: 'ada' });
    for (let i = 0; i < 10; i++) authority.step();
    expect(authority.outbox('acct-1', true).filter((m) => m.t === 'snap')).toEqual([]);
    authority.receive('acct-1', JSON.stringify({ t: 'ping', c: 1 }));
    const out = authority.outbox('acct-1', true);
    expect(out.map((m) => m.t)).toEqual(['pong', 'snap']);
    expect((out[1] as Snap).tick).toBe(authority.tick);
  });

  it('keeps a new route that arrived in a snapshot overtaken by a newer one in the same frame', () => {
    const authority = new Authority({ seed: 11 });
    const net = new LocalNet(authority);
    const c = net.connect('acct-1', 'ada', { rttMs: 100, station: 'terra' });
    net.run(0.5);
    const job = (c.lastBoard!.jobs as { id: string; locked?: boolean }[]).find((j) => !j.locked)!;
    c.driver.st.mode = 'drive';
    c.control({ k: 'accept', job: job.id });
    // the page stalls while the authority takes the job and sends the route, then several snapshots more
    const link = net.links.get('acct-1')!;
    link.live = false;
    net.run(1);
    link.live = true;
    net.run(0.05);
    const auth = authority.seat('acct-1')!.driver.veh;
    expect(auth.goal).not.toBeNull();
    expect(c.driver.veh.goal).not.toBeNull();
    expect(c.driver.veh.route.map((x) => x.id)).toEqual(auth.route.map((x) => x.id));
  });

  it('shows the board again when the authority refuses the job the player chose', () => {
    const authority = new Authority({ seed: 11 });
    const net = new LocalNet(authority);
    const c = net.connect('acct-1', 'ada', { rttMs: 100, station: 'terra' });
    net.run(0.5);
    c.driver.drain();
    // the page closes the board and starts driving when the player accepts
    c.driver.st.mode = 'drive';
    c.control({ k: 'accept', job: 'nowhere-else' });
    net.run(0.5);
    expect(c.unacked).toBe(0);
    expect(c.driver.st.mode).toBe('board');
    expect(c.driver.drain().some((e) => e.kind === 'board')).toBe(true);
  });
});
