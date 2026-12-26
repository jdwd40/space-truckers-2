/**
 * AI crime by sector and driver personalities (#64): the target share is bounded and the measured share follows it
 * over large seeded samples; sustained police move crime to the sectors beside; an identity is fixed for good; the
 * four personalities answer an order differently and consistently; and none of it can be seen or worked out by a client.
 */
import { describe, expect, it } from 'vitest';
import { CRIME, PERSONALITIES, crimeTarget, decide, eligibleType, type Identity, type Personality, type Risk } from '../crime';
import { UNDERWORLD } from '../underworld';
import { cargoLabel } from '../freight';
import { Rng } from '../sim/rng';
import type { SimEvent } from '../sim/sim';
import type { Seg } from '../network';
import type { VType, Veh } from '../traffic';
import { Authority, type AuthorityOptions } from './authority';
import { LocalNet } from './link';
import { netBot } from './netbot';
import { STEP } from '../sim/sim';

const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };
const id = (o: Partial<Identity> = {}): Identity => ({ guilty: true, personality: 'calculating', nerve: 0.5, manifest: { label: 'Food ×4', qty: 4 }, hidden: { label: 'Blank permits ×2', qty: 2 }, value: 1500, known: false, key: null, ...o });

describe('the target share', () => {
  it('reaches 5% and 25% and never passes them, whatever the conditions', () => {
    // a plain sector at the low point of the cycle, quiet roads, police kept there
    expect(crimeTarget(CRIME.base.plain, 0.75, 0, 1)).toBe(0.05);
    // a black-market sector at the high point, busy roads, no police, crime pushed in from next door
    expect(crimeTarget(CRIME.base.site, 0.25, 1, 0, 0.09)).toBe(0.25);
    for (const base of Object.values(CRIME.base)) for (let ph = 0; ph < 1; ph += 0.05) for (let act = -0.5; act <= 2; act += 0.25) for (let pr = -0.5; pr <= 2; pr += 0.25) for (const spill of [0, 0.03, 0.09]) {
      const t = crimeTarget(base, ph, act, pr, spill);
      expect(t).toBeGreaterThanOrEqual(CRIME.min);
      expect(t).toBeLessThanOrEqual(CRIME.max);
    }
  });

  it('moves with each condition in between', () => {
    const mid = crimeTarget(CRIME.base.contact, 0, 0.5, 0.3);
    expect(mid).toBeGreaterThan(0.06); expect(mid).toBeLessThan(0.24);
    expect(crimeTarget(CRIME.base.site, 0, 0.5, 0.3)).toBeGreaterThan(mid); // sector
    expect(crimeTarget(CRIME.base.contact, 0.25, 0.5, 0.3)).toBeGreaterThan(mid); // time
    expect(crimeTarget(CRIME.base.contact, 0.75, 0.5, 0.3)).toBeLessThan(mid);
    expect(crimeTarget(CRIME.base.contact, 0, 1, 0.3)).toBeGreaterThan(mid); // activity
    expect(crimeTarget(CRIME.base.contact, 0, 0.5, 0.8)).toBeLessThan(mid); // police
    expect(crimeTarget(CRIME.base.contact, 0, 0.5, 0.3, 0.02)).toBeGreaterThan(mid); // police next door
  });
});

describe('a driver ordered to stop', () => {
  const order: Risk = { police: 1, exits: 2, traffic: 0.5, penalty: 1500, exposed: 0.5 };

  it('two drivers facing the same order answer differently', () => {
    const answers = Object.fromEntries(PERSONALITIES.map((p) => [p, decide(id({ personality: p }), order).comply]));
    expect(answers).toEqual({ nervous: true, calculating: true, experienced: true, reckless: false });
    // and with the hidden load about to be found and a clear way out
    const hot: Risk = { police: 1, exits: 3, traffic: 1, penalty: 1500, exposed: 0.95 };
    expect(Object.fromEntries(PERSONALITIES.map((p) => [p, decide(id({ personality: p, value: 4000 }), hot).comply])))
      .toEqual({ nervous: false, calculating: false, experienced: false, reckless: false });
  });

  it('one driver answers differently when the risk changes', () => {
    const boxed: Risk = { police: 4, exits: 0, traffic: 0, penalty: 1500, exposed: 0.5 }, open: Risk = { police: 1, exits: 3, traffic: 1, penalty: 1500, exposed: 0.95 };
    for (const p of PERSONALITIES.filter((x) => x !== 'reckless')) {
      const d = id({ personality: p, value: 4000 });
      expect(decide(d, boxed).comply, `${p} stops with no way out`).toBe(true);
      expect(decide(d, open).comply, `${p} runs with a way out and discovery near`).toBe(false);
    }
    // the calculating driver weighs the penalty; the reckless one hardly does
    const calc = id({ personality: 'calculating', value: 1200 }), mild: Risk = { police: 1, exits: 3, traffic: 1, penalty: 200, exposed: 0.9 };
    expect(decide(calc, mild).comply).toBe(false);
    expect(decide(calc, { ...mild, penalty: 60_000, exits: 1, traffic: 0 }).comply).toBe(true);
    // a cheap load is not worth a nervous driver's panic
    expect(decide(id({ personality: 'nervous', value: 4000 }), open).comply).toBe(false);
    expect(decide(id({ personality: 'nervous', value: 100 }), open).comply).toBe(true);
    // a reckless driver with steady nerve and nowhere to go does stop
    expect(decide(id({ personality: 'reckless', nerve: 0.9 }), boxed).comply).toBe(true);
  });

  it('gives the same answer every time, and an honest driver always stops', () => {
    for (const p of PERSONALITIES) for (const nerve of [0, 0.3, 0.7, 0.99]) for (const exits of [0, 1, 3]) for (const exposed of [0.1, 0.95]) {
      const d = id({ personality: p, nerve }), r: Risk = { police: 2, exits, traffic: 0.6, exposed };
      expect(decide(d, r)).toEqual(decide({ ...d }, { ...r }));
      const honest = decide(id({ personality: p, nerve, guilty: false, hidden: null, value: 0 }), r);
      expect(honest.comply).toBe(true);
      // how promptly a driver starts to stop is the driver's, not the cargo's
      expect(honest.delayS).toBe(decide(d, r).delayS);
    }
  });
});

// ---------- a population made and replaced by hand, so that thousands of ships can be sampled quickly ----------

const QUIET: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0, patrols: 0, populate: false };

function lab(seed: number) {
  const a = new Authority({ ...QUIET, crimeEntropy: seeded(seed) });
  const tr = a.sim.traffic, crime = a.crime;
  const spots = crime.sectors.map((_, i) => {
    for (const road of a.sim.net.roads) for (const seg of road.f) for (let s = 200; s < seg.len - 200; s += 500) {
      const q = seg.path.at(s);
      if (seg.kind === 'motorway' && crime.sectorAt(q.x, q.y) === i) return { seg, s };
    }
    throw new Error('no road in sector');
  });
  const live: Veh[][] = crime.sectors.map(() => []);
  const types: VType[] = ['van', 'rig', 'long', 'tanker', 'train'];
  let made = 0;
  const add = (sector: number): Veh => {
    const { seg, s } = spots[sector], v = tr.add(types[made++ % types.length], seg as Seg, s, 0);
    const q = seg.path.at(s); v.x = q.x; v.y = q.y;
    live[sector].push(v);
    return v;
  };
  const drop = (sector: number) => { const v = live[sector].shift()!; v.dead = true; tr.onRemove(v); tr.vs.splice(tr.vs.indexOf(v), 1); };
  /** police standing in a sector: so many units waiting at its station */
  const police: number[] = crime.sectors.map(() => 0);
  a.patrols.states = () => police.flatMap((n, i) => Array.from({ length: n }, (_, k) => ({ id: `p${i}-${k}`, phase: 'pass' as const, at: crime.sectors[i].id, to: crime.sectors[i].id, until: 0, place: null, task: 'patrol' as const, call: null })));
  a.patrols.vehOf = () => null;
  /** one beat: `turn` ships of each sector's `size` replaced */
  const beat = (size: number[], turn = 0.1) => {
    size.forEach((n, i) => {
      for (let k = Math.min(live[i].length, Math.ceil(n * turn)); k > 0; k--) drop(i);
      while (live[i].length > n) drop(i);
      while (live[i].length < n) add(i);
    });
    crime.step(CRIME.beatMs);
  };
  const at = (name: string) => crime.sectors.findIndex((s) => s.id === name);
  /** set the world clock to a point of the cycle */
  const phase = (ph: number) => { a.tick = Math.round(ph * CRIME.cycleMs / 1000 / STEP); };
  return { a, crime, beat, police, at, phase, live, sizes: (n: number) => crime.sectors.map(() => n) };
}

describe('the measured share', () => {
  it('holds each sector within the tolerance of its target over a large sample, at both limits and between', () => {
    for (const seed of [3, 17, 29]) {
      const w = lab(seed);
      // harbor: black market, busy, the cycle at its top, no police: 25%. Kestrel: plain, quiet, police kept there: 5%
      w.phase(0.25);
      w.police[w.at('kestrel')] = 12;
      const size = w.sizes(60); size[w.at('harbor')] = 110; size[w.at('kestrel')] = 30;
      for (let b = 0; b < 60; b++) w.beat(size); // let the smoothing settle
      for (let b = 0; b < CRIME.windowS * 1000 / CRIME.beatMs; b++) w.beat(size);
      const rep = w.crime.report(), of = (n: string) => rep[w.at(n)];
      expect(of('harbor').meanTarget).toBeCloseTo(0.25, 3);
      expect(of('kestrel').meanTarget).toBeCloseTo(0.05, 3);
      const between = rep.filter((r) => r.meanTarget > 0.07 && r.meanTarget < 0.23);
      expect(between.length).toBeGreaterThanOrEqual(3);
      for (const r of rep) {
        expect(r.ships, `${r.sector}: enough ships`).toBeGreaterThanOrEqual(CRIME.enough);
        expect(Math.abs(r.share! - r.meanTarget), `seed ${seed} ${r.sector}: share ${r.share} against ${r.meanTarget}`).toBeLessThanOrEqual(CRIME.tolerance);
        expect(r.target).toBeGreaterThanOrEqual(CRIME.min); expect(r.target).toBeLessThanOrEqual(CRIME.max);
      }
      console.log(`[#64] seed ${seed}:`, rep.map((r) => `${r.sector} ${(r.share! * 100).toFixed(1)}% of ${r.ships} (target ${(r.meanTarget * 100).toFixed(1)}%)`).join(', '));
    }
  }, 60_000);

  it('follows the cycle of the clock', () => {
    const w = lab(5), i = w.at('jove');
    w.phase(0.25); w.beat(w.sizes(40));
    const high = w.crime.targetOf(i);
    w.phase(0.75); w.beat(w.sizes(40));
    expect(high - w.crime.targetOf(i)).toBeCloseTo(2 * CRIME.time, 2);
  });
});

describe('sustained police', () => {
  it('lower a sector’s share and raise its neighbours’, and no ship already on the road is changed', () => {
    const w = lab(7), size = w.sizes(80), terra = w.at('terra'), near = w.crime.sectors[terra].near;
    const run = (beats: number) => { for (let b = 0; b < beats; b++) w.beat(size, 0.05); };
    run(260);
    const before = w.crime.report();
    // every ship on the road now, with what it is
    const snap = new Map(w.crime.all().map(({ veh, identity }) => [veh, JSON.stringify(identity)]));
    // a visit of half a minute changes little: only presence that lasts counts
    w.police[terra] = 10;
    run(5);
    expect(before[terra].target - w.crime.targetOf(terra)).toBeLessThan(0.03);
    // the ships that were on the road before and still are: unchanged, each of them
    let still = 0;
    for (const { veh, identity } of w.crime.all()) if (snap.has(veh)) { still++; expect(JSON.stringify(identity)).toBe(snap.get(veh)); }
    expect(still).toBeGreaterThan(100);
    run(255);
    const after = w.crime.report();
    expect(after[terra].pressure).toBeGreaterThan(0.95);
    expect(before[terra].meanTarget - after[terra].target).toBeCloseTo(CRIME.police, 2);
    expect(before[terra].share! - after[terra].share!).toBeGreaterThan(0.06);
    for (const j of near) {
      expect(after[j].target - before[j].meanTarget, `${after[j].sector} takes some of it`).toBeCloseTo(CRIME.police * CRIME.spill, 2);
      expect(after[j].share!).toBeGreaterThan(before[j].share!);
    }
    for (const r of after) expect(Math.abs(r.share! - r.meanTarget)).toBeLessThanOrEqual(CRIME.tolerance + 0.02); // the window still spans the change
    console.log(`[#64] terra ${(before[terra].share! * 100).toFixed(1)}% -> ${(after[terra].share! * 100).toFixed(1)}% under police; neighbours`, near.map((j) => `${after[j].sector} ${(before[j].share! * 100).toFixed(1)}% -> ${(after[j].share! * 100).toFixed(1)}%`).join(', '));
  }, 60_000);

  it('never change a ship as the target moves under it, or when it crosses into another sector', () => {
    const w = lab(9), size = w.sizes(50), terra = w.at('terra'), jove = w.at('jove');
    for (let b = 0; b < 30; b++) w.beat(size, 0);
    const snap = new Map(w.crime.all().map(({ veh, identity }) => [veh, JSON.stringify(identity)]));
    expect(snap.size).toBe(400);
    w.police[terra] = 12; w.phase(0.75);
    // twenty ships drive from terra's sector into jove's
    const spot = w.live[jove][0];
    for (const v of w.live[terra].slice(0, 20)) { v.seg = spot.seg; v.s = spot.s; v.x = spot.x; v.y = spot.y; }
    for (let b = 0; b < 200; b++) w.beat(size, 0);
    expect(w.crime.targetOf(terra)).toBe(CRIME.min);
    for (const { veh, identity } of w.crime.all()) expect(JSON.stringify(identity)).toBe(snap.get(veh));
    expect(w.crime.all().length).toBe(400);
  });
});

describe('two routes between the same colonies', () => {
  it('sustained patrols on one move crime to the other, the sectors staying on target', () => {
    // harbor to glacier: the Polar Express direct, or Harbor Run and the Frost Line by way of kestrel
    const a = new Authority({ ...QUIET, crimeEntropy: seeded(13) });
    const tr = a.sim.traffic, crime = a.crime, net = a.sim.net;
    const road = (name: string) => net.roads.find((r) => r.name === name)!;
    const places = (names: string[]) => names.flatMap((n) => road(n).f.flatMap((seg) => Array.from({ length: Math.floor(seg.len / 400) - 1 }, (_, i) => ({ seg, s: 400 * (i + 1) }))));
    const routes = { direct: places(['Polar Express']), via: places(['Harbor Run', 'Frost Line']) };
    const live = { direct: [] as Veh[], via: [] as Veh[] }, types: VType[] = ['van', 'rig', 'long', 'tanker', 'train'];
    let made = 0;
    const units: { seg: number; s: number }[] = [];
    a.patrols.states = () => units.map((u, k) => ({ id: `p${k}`, phase: 'road' as const, at: 'harbor', to: 'glacier', until: 0, place: { seg: u.seg, s: u.s, side: 0 as const, ms: 0 }, task: 'patrol' as const, call: null }));
    a.patrols.vehOf = () => null;
    const tally = { direct: { e: 0, g: 0 }, via: { e: 0, g: 0 } };
    const beat = () => {
      for (const key of ['direct', 'via'] as const) {
        const list = live[key], at = routes[key];
        for (let k = 0; k < 6 && list.length >= 120; k++) { const v = list.shift()!; v.dead = true; tr.onRemove(v); tr.vs.splice(tr.vs.indexOf(v), 1); }
        while (list.length < 120) {
          const p = at[(made * 7) % at.length], v = tr.add(types[made++ % types.length], p.seg, p.s, 0), q = p.seg.path.at(p.s);
          v.x = q.x; v.y = q.y; list.push(v);
        }
      }
      crime.step(CRIME.beatMs);
      for (const key of ['direct', 'via'] as const) for (const v of live[key]) { tally[key].e++; if (crime.identityOf(v)!.guilty) tally[key].g++; }
    };
    const measure = (beats: number) => {
      for (const t of Object.values(tally)) t.e = t.g = 0;
      for (let b = 0; b < beats; b++) beat();
      return { direct: tally.direct.g / tally.direct.e, via: tally.via.g / tally.via.e, both: (tally.direct.g + tally.via.g) / (tally.direct.e + tally.via.e) };
    };
    for (let b = 0; b < 60; b++) beat();
    const before = measure(200), target = ['harbor', 'kestrel', 'glacier'].map((n) => crime.report().find((r) => r.sector === n)!.meanTarget);
    // three units kept on the Polar Express
    const px = road('Polar Express').f[0];
    for (const s of [6000, 16000, 26000]) units.push({ seg: net.segs.indexOf(px), s });
    for (let b = 0; b < 80; b++) beat(); // the presence builds up and the old traffic leaves
    const after = measure(200);
    console.log(`[#64] harbor to glacier, criminal share: Polar Express ${(before.direct * 100).toFixed(1)}% -> ${(after.direct * 100).toFixed(1)}% with patrols on it; Harbor Run and Frost Line ${(before.via * 100).toFixed(1)}% -> ${(after.via * 100).toFixed(1)}%; both ${(before.both * 100).toFixed(1)}% -> ${(after.both * 100).toFixed(1)}%`);
    expect(crime.roadPresenceAt(px)).toBeGreaterThan(2.5);
    expect(Math.abs(before.direct - before.via)).toBeLessThan(0.03);
    expect(before.direct - after.direct, 'less crime on the patrolled route').toBeGreaterThan(0.05);
    expect(after.via - before.via, 'more on the other').toBeGreaterThan(0.03);
    // and the sectors they run through are still on their targets
    for (const n of ['harbor', 'kestrel', 'glacier']) {
      const r = crime.report().find((x) => x.sector === n)!;
      expect(Math.abs(r.share! - r.meanTarget), `${n}: ${r.share} against ${r.meanTarget}`).toBeLessThanOrEqual(CRIME.tolerance);
      expect(r.target).toBeGreaterThanOrEqual(CRIME.min);
    }
    void target;
  }, 60_000);
});

// ---------- the real world: traffic, drivers, connections ----------

function driven(seed: number, entropy: (() => number) | undefined, o: AuthorityOptions = {}, quietMs = 0) {
  const a = new Authority({ seed, roadworks: false, crimeEntropy: entropy, ...o });
  // a while with nobody about, so that the AI hauliers are out on their trips
  if (quietMs) a.quietStep(quietMs);
  const net = new LocalNet(a);
  const sent: string[] = [];
  net.tap = (_k, raw) => { sent.push(raw); };
  const cop = net.connect('cop', 'ada', { station: 'terra', rttMs: 60 }), hauler = net.connect('hauler', 'bo', { station: 'terra', rttMs: 60 });
  a.seat('cop')!.driver.startDuty('patrol');
  const bots = [netBot('vesta'), netBot('jove')], clients = [cop, hauler];
  const run = (seconds: number, each?: () => void) => net.run(seconds, 1 / 30, () => {
    clients.forEach((c, i) => { const ev: SimEvent[] = c.driver.drain(); c.sim.events.length = 0; bots[i](c, ev); });
    each?.();
  });
  return { a, net, sent, run, cop, hauler };
}
// (ship and section ids count up across every world made in one run, so ships are told apart by their order)
const signature = (a: Authority) => a.sim.traffic.vs.filter((v) => !v.dead).map((v) => `${v.type}:${a.sim.net.segs.indexOf(v.seg)}:${v.s.toFixed(2)}:${v.lane}:${v.v.toFixed(2)}`).join('|');

describe('what a client can find out', () => {
  it('nothing from the seed and the ship ids: the same world gives other identities, and the same traffic', () => {
    const one = driven(11, undefined), two = driven(11, undefined), three = driven(11, seeded(4));
    one.run(25); two.run(25); three.run(25);
    // identities change nothing that is on the road: the three worlds are ship for ship the same
    expect(signature(two.a)).toBe(signature(one.a));
    expect(signature(three.a)).toBe(signature(one.a));
    const guilt = (w: typeof one) => w.a.crime.all().map(({ identity }) => `${identity.guilty ? 'G' : '-'}${identity.personality[0]}`).join(' ');
    expect(one.a.crime.all().length).toBeGreaterThan(40);
    expect(guilt(two)).not.toBe(guilt(one));
    expect(guilt(three)).not.toBe(guilt(one));
    // with the test's own numbers the identities are reproducible
    const again = driven(11, seeded(4));
    again.run(25);
    expect(guilt(again)).toBe(guilt(three));
  }, 120_000);

  it('nothing from what a ship looks like or how it drives, and nothing is sent', () => {
    const w = driven(23, seeded(8));
    const seen = new Map<Veh, { guilty: boolean; type: string; reckless: boolean; vDes: number; lane: number; speed: number; dest: string }>();
    let next = 0;
    w.run(100, () => {
      if (w.net.t < next) return;
      next = w.net.t + 2;
      for (const { veh, identity } of w.a.crime.all()) {
        // an identity never changes while the ship is about
        const was = seen.get(veh);
        if (was) expect(identity.guilty).toBe(was.guilty);
        else seen.set(veh, { guilty: identity.guilty, type: veh.type, reckless: veh.reckless, vDes: veh.vDes, lane: veh.lane, speed: veh.v, dest: veh.dest ?? '' });
      }
    });
    const all = [...seen.values()], guilty = all.filter((x) => x.guilty), rate = guilty.length / all.length;
    expect(all.length).toBeGreaterThan(400);
    expect(rate).toBeGreaterThan(0.05); expect(rate).toBeLessThan(0.25);
    // no group of ships a client could pick out is much more or less criminal than the rest
    const lines: string[] = [];
    for (const key of ['type', 'reckless', 'lane', 'dest'] as const) {
      const groups = new Map<string, { n: number; g: number }>();
      for (const x of all) { const k = String(x[key]), e = groups.get(k) ?? { n: 0, g: 0 }; e.n++; if (x.guilty) e.g++; groups.set(k, e); }
      for (const [k, e] of groups) {
        if (e.n < 40) continue;
        const sd = Math.sqrt(rate * (1 - rate) / e.n);
        lines.push(`${key}=${k} ${(e.g / e.n * 100).toFixed(0)}% of ${e.n}`);
        expect(Math.abs(e.g / e.n - rate), `${key}=${k}: ${e.g}/${e.n} against ${rate.toFixed(3)}`).toBeLessThan(4 * sd);
      }
    }
    for (const key of ['vDes', 'speed'] as const) {
      const mean = (xs: typeof all) => xs.reduce((a, x) => a + x[key], 0) / xs.length;
      const m = mean(all), sd = Math.sqrt(all.reduce((a, x) => a + (x[key] - m) ** 2, 0) / all.length);
      expect(Math.abs(mean(guilty) - m), key).toBeLessThan(4 * sd / Math.sqrt(guilty.length));
    }
    // the best a client could do from any one of those facts: no better than calling every ship innocent
    console.log(`[#64] ${all.length} ships, ${(rate * 100).toFixed(1)}% criminal; by visible group: ${lines.join(', ')}`);
    // and nothing the server sent says anything: not the words, not the goods
    const wire = w.sent.join('\n');
    expect(w.sent.length).toBeGreaterThan(1000);
    for (const word of ['guilty', 'nerve', 'personality', 'manifest', ...PERSONALITIES, ...UNDERWORLD.contraband]) expect(wire.includes(word), word).toBe(false);
    expect(Object.keys(JSON.parse(w.sent[0]))).not.toContain('crime');
  }, 180_000);

  it('only cargo ships have identities, and every one of them has', () => {
    const w = driven(11, seeded(2));
    w.run(10);
    const tr = w.a.sim.traffic;
    for (const v of tr.vs) {
      if (v.dead) continue;
      const has = w.a.crime.identityOf(v) !== null;
      expect(has, `${v.type}`).toBe(eligibleType(v.type) && !v.isPlayer && !v.resp && !v.incidentResponder);
    }
    expect(w.a.crime.decide(w.a.seat('cop')!.driver.veh, { police: 1, exits: 1, traffic: 0 })).toBeNull();
    const counts: Record<Personality, number> = { nervous: 0, calculating: 0, experienced: 0, reckless: 0 };
    for (const { identity } of w.a.crime.all()) counts[identity.personality]++;
    for (const p of PERSONALITIES) expect(counts[p], p).toBeGreaterThan(5);
  }, 60_000);
});

describe('an AI haulier', () => {
  it('has papers that are its contract’s, and can be let go while it is off the road', () => {
    const a = new Authority({ seed: 11, roadworks: false, crimeEntropy: seeded(21) });
    a.quietStep(12 * 3_600_000);
    const net = new LocalNet(a);
    net.connect('cop', 'ada', { station: 'terra', rttMs: 60 });
    net.run(3);
    const h = a.hauliers.states().find((x) => a.hauliers.vehOf(x.id))!;
    expect(h, 'a haulier is on the road').toBeTruthy();
    const ship = a.hauliers.vehOf(h.id)!, c = a.freight.contract(h.contractId!)!, id = a.crime.identityOf(ship)!;
    expect(id.manifest).toEqual({ label: cargoLabel(c.commodity, c.qty), qty: c.qty });
    if (id.guilty) expect(UNDERWORLD.contraband.some((w) => id.hidden!.label.startsWith(w))).toBe(true);
    else expect(id.hidden).toBeNull();
    // an officer engages it; then everybody leaves and it is taken off the road
    const key = a.crime.know(ship)!;
    net.disconnect('cop');
    a.quietStep(1000);
    expect(a.hauliers.vehOf(h.id)).toBeNull();
    // engaged, nothing about it is drawn again whatever it carries
    const hauls = (a.crime as unknown as { hauls: Map<string, { contractId: string | null; identity: Identity }> }).hauls;
    expect(hauls.get(h.id)!.identity.known).toBe(true);
    expect(a.crime.checkpoint().known).toEqual([]); // a haulier's identity is saved with the hauliers, not twice
    // let go by its key while it has no ship: its next load is drawn anew
    a.crime.forget(key);
    expect(hauls.get(h.id)!.identity.known).toBe(false);
    a.quietStep(6 * 3_600_000);
    net.connect('cop', 'ada', { station: 'terra', rttMs: 60 });
    for (let i = 0; i < 40 && !(a.hauliers.vehOf(h.id) && a.hauliers.states().find((x) => x.id === h.id)!.contractId); i++) net.run(3);
    const now = a.hauliers.states().find((x) => x.id === h.id)!, again = a.hauliers.vehOf(h.id);
    if (again && now.contractId && now.contractId !== h.contractId) {
      const c2 = a.freight.contract(now.contractId)!, id2 = a.crime.identityOf(again)!;
      expect(id2.manifest).toEqual({ label: cargoLabel(c2.commodity, c2.qty), qty: c2.qty });
      expect(id2.known).toBe(false);
      expect(id2.personality).toBe(id.personality);
      expect(id2.nerve).toBe(id.nerve);
    }
  }, 120_000);
});

describe('an identity lasts', () => {
  it('through a reconnect, out of view once an officer has engaged the ship, and through a save and restart', () => {
    // twelve quiet hours first: with seed 11 a haulier is then in the middle of a trip
    const w = driven(11, seeded(6), {}, 12 * 3_600_000);
    w.run(20);
    // until an AI haulier has loaded and is out on the road
    for (let i = 0; i < 30 && !w.a.hauliers.states().some((h) => w.a.hauliers.vehOf(h.id)); i++) w.run(4);
    const before = new Map(w.a.crime.all().map(({ veh, identity }) => [veh, JSON.stringify(identity)]));
    const out = w.a.hauliers.states().find((h) => w.a.hauliers.vehOf(h.id))!;
    expect(out, 'a haulier is on the road').toBeTruthy();
    const outShip = w.a.hauliers.vehOf(out.id)!, outId = JSON.stringify(w.a.crime.identityOf(outShip));
    expect(JSON.parse(outId)).toMatchObject({ known: false });
    // both drivers drop and come back
    w.net.disconnect('cop'); w.net.disconnect('hauler');
    w.net.connect('cop', 'ada', { station: 'terra', rttMs: 60 }); w.net.connect('hauler', 'bo', { station: 'terra', rttMs: 60 });
    w.net.run(2);
    let same = 0;
    for (const { veh, identity } of w.a.crime.all()) if (before.has(veh)) { same++; expect(JSON.stringify(identity)).toBe(before.get(veh)); }
    expect(same).toBeGreaterThan(30);
    // the haulier was taken off the road while nobody was about and is on it again in another ship: the same driver and load
    for (let i = 0; i < 20 && !w.a.hauliers.vehOf(out.id); i++) w.net.run(1);
    if (w.a.hauliers.states().find((h) => h.id === out.id)!.contractId === out.contractId) expect(JSON.stringify(w.a.crime.identityOf(w.a.hauliers.vehOf(out.id)!))).toBe(outId);

    // an officer engages a guilty ship: it is kept wherever it goes, and saved under a key of its own
    const { veh, identity } = w.a.crime.all().find((x) => x.identity.guilty && !w.a.sim.traffic.durableOf(x.veh) && x.veh !== w.a.hauliers.vehOf(out.id))!;
    const key = w.a.crime.know(veh)!;
    expect(key).toMatch(/^[0-9a-f]{24}$/);
    expect(w.a.crime.know(veh)).toBe(key);
    expect(w.a.sim.traffic.durableOf(veh)).toBe('case');
    expect(w.a.crime.know(w.a.seat('cop')!.driver.veh)).toBeNull();
    const was = JSON.stringify({ ...identity });
    const haulShip = w.a.hauliers.vehOf(out.id)!, haulId = JSON.stringify(w.a.crime.identityOf(haulShip));

    const cp = JSON.parse(JSON.stringify(w.a.checkpoint()));
    expect(cp.systems.crime.known.map((k: { id: string }) => k.id)).toEqual([key]);
    const b = new Authority({ seed: 11, roadworks: false, crimeEntropy: seeded(99) });
    b.restore(cp);
    expect(JSON.stringify(b.crime.keptIdentity(key))).toBe(was);
    // the stop system puts the ship back and it is who it was, engaged still and kept alive
    const seg = b.sim.net.roads.find((r) => r.f[0].kind === 'motorway')!.f[0], back = b.sim.traffic.add(veh.type, seg, 1000, 0);
    expect(b.crime.adopt(back, key)).toBe(true);
    expect(JSON.stringify(b.crime.identityOf(back))).toBe(was);
    expect(b.sim.traffic.durableOf(back)).toBe('case');
    expect(b.crime.keptIdentity(key)).toBeNull();
    // a kept identity nobody takes up again can be dropped by its key
    const b2 = new Authority({ seed: 11, roadworks: false, crimeEntropy: seeded(98) });
    b2.restore(JSON.parse(JSON.stringify(cp)));
    b2.crime.forget(key);
    expect(b2.crime.keptIdentity(key)).toBeNull();
    expect(b2.crime.checkpoint().known).toEqual([]);
    {
      const nb = new LocalNet(b);
      nb.connect('cop', 'ada', { station: 'terra', rttMs: 60 });
      nb.run(1);
      const hv = b.hauliers.vehOf(out.id);
      if (hv && b.hauliers.states().find((h) => h.id === out.id)!.contractId === out.contractId) expect(JSON.stringify(b.crime.identityOf(hv))).toBe(haulId);
    }

    // everybody leaves and somebody comes back: the old traffic is gone, the engaged ship's identity is not
    w.net.disconnect('cop'); w.net.disconnect('hauler');
    w.a.quietStep(60_000);
    w.a.wake(); // as the server does when somebody joins a quiet world
    w.net.connect('cop', 'ada', { station: 'terra', rttMs: 60 });
    w.net.run(2);
    expect(veh.dead).toBe(true);
    expect(JSON.stringify(w.a.crime.keptIdentity(key))).toBe(was);
    expect(w.a.crime.checkpoint().known.map((k) => k.id)).toEqual([key]);
    // and nothing is kept for ships that are gone
    expect(w.a.crime.all().every((x) => !x.veh.dead)).toBe(true);
    expect((w.a.crime as unknown as { ids: Map<unknown, unknown> }).ids.size).toBe(w.a.crime.all().length);
    w.a.crime.forget(key);
    expect(w.a.crime.checkpoint().known).toEqual([]);

    // let go on the road, a ship is ordinary traffic again
    const other = w.a.crime.all().find((x) => !w.a.sim.traffic.durableOf(x.veh))!.veh, k2 = w.a.crime.know(other)!;
    expect(k2).not.toBe(key);
    w.a.crime.forget(other);
    expect(w.a.sim.traffic.durableOf(other)).toBeNull();
    expect(w.a.crime.identityOf(other)!.known).toBe(false);
    expect(w.a.crime.checkpoint().known).toEqual([]);

    // a save from before this system loads, with identities drawn afresh
    delete cp.systems.crime;
    const c = new Authority({ seed: 11, roadworks: false });
    expect(() => c.restore(cp)).not.toThrow();
    expect(c.crime.report().every((r) => r.target >= CRIME.min && r.target <= CRIME.max)).toBe(true);
  }, 120_000);
});
