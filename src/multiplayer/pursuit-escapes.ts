/**
 * How often a careful driver gets away from a pursuit (#69). One seeded chase at a time in ordinary traffic: a trucker
 * is ordered to stop on a motorway with a patrol car on its tail, refuses, and drives on as a careful person would (top
 * speed, round slower ships, never the shoulder, off at an exit when a patrol is close). Three cases:
 * - `officer`: one human officer gives chase, with a person's reaction time, and nobody else;
 * - `backup`: the same, with the AI patrol roster on the roads as well, its units joining by wanted level (#70), and
 *   the officer asking for the immobiliser and a roadblock the moment each is allowed;
 * - `none`: the officer who gave the order does not follow, and there is no roster: cameras only.
 * `npm run mp:escapes -- <first seed> <how many> [seconds wanted]`. `PURSUIT_TRY` (JSON) tries other tuning values, and
 * `PURSUIT_CASES` (comma list) runs only some cases. `PURSUIT_CAR` is the officer's vehicle and `PURSUIT_LEVEL` the
 * wanted level the chase starts at.
 *
 * `npm run mp:escapes -- <first seed> <how many> [seconds] grid` records each chase once, with no escape possible, and
 * then scores a grid of tuning values on the recordings by the rule in `src/pursuit.ts`: the way to pick values without
 * a run for each. The two drivers do not know the values, so a recording holds for all of them.
 */
import { PURSUIT } from '../pursuit';
import type { Aux, Seg } from '../network';
import { put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { SPEEDS } from '../speeds';
import type { Driver } from '../sim/sim';
import { Authority } from './authority';
import { LocalNet } from './link';

export type Case = 'officer' | 'backup' | 'none';
/** one moment of a recorded chase: seconds wanted, the suspect's place and the limit there, the nearest patrol car on its road and on any, a camera passed */
export interface Frame { t: number; x: number; y: number; limit: number; same: number; any: number; cam: { x: number; y: number } | null }
export type Tuning = Record<'sightR' | 'sightNear' | 'areaR0' | 'areaGrow' | 'areaMax' | 'outS', number>;
/** what the suspect takes for a patrol car on their tail: about what a screen shows. Not a tuning value */
const TAILED = 900;

/** the rule of `Pursuits.chase` on a recording: seconds wanted until the escape, or null when there was none */
export function score(frames: Frame[], k: Tuning): number | null {
  // (wanted starts with a sighting: the officer whose order was refused is there)
  const f0 = frames[0];
  let seen: { x: number; y: number; t: number; v: number } | null = f0 ? { x: f0.x, y: f0.y, t: f0.t, v: f0.limit } : null, out = 0, last = f0?.t ?? 0;
  for (const f of frames) {
    const dt = f.t - last; last = f.t;
    if (f.cam) { seen = { ...f.cam, t: f.t, v: f.limit }; out = 0; }
    if (f.any < k.sightNear || f.same < k.sightR) { seen = { x: f.x, y: f.y, t: f.t, v: f.limit }; out = 0; }
    if (!seen) continue;
    const r = Math.min(k.areaMax, k.areaR0 + k.areaGrow * seen.v * (f.t - seen.t));
    out = Math.hypot(f.x - seen.x, f.y - seen.y) > r ? out + dt : 0;
    if (out >= k.outS) return f.t;
  }
  return null;
}

export function chase(seed: number, mode: Case, horizon = 180, record?: Frame[], car = 'patrol') {
  const outS = PURSUIT.outS;
  if (record) (PURSUIT as { outS: number }).outS = 1e9;
  try { return run(seed, mode, horizon, record, car); } finally { (PURSUIT as { outS: number }).outS = outS; }
}

function run(seed: number, mode: Case, horizon: number, record: Frame[] | undefined, car: string) {
  const rng = new Rng(seed * 7919 + 3), ent = () => Math.floor(rng.next() * 4294967296);
  const a = new Authority({ seed, roadworks: true, ...(mode === 'backup' ? {} : { patrols: 0 }), crimeEntropy: ent, intelEntropy: ent });
  const net = new LocalNet(a);
  net.connect('o', 'officer', { rttMs: 60, station: 'kestrel' });
  net.connect('s', 'suspect', { rttMs: 60, station: 'kestrel' });
  const off = a.seat('o')!.driver, sus = a.seat('s')!.driver, O = off.veh, S = sus.veh;
  off.startDuty(car);
  sus.st.money = 5000; sus.st.fuel = 1;
  // somewhere on a long motorway carriageway, with room ahead
  // (a road ends at a station, where no dock takes a wanted ship: the chase starts with at least 24000 of it ahead)
  const long = a.sim.net.segs.filter((s) => s.kind === 'motorway' && s.len > 30000 && s.lanes >= 3);
  const seg = long[Math.floor(rng.next() * long.length)], s0 = 2500 + rng.next() * (seg.len - 27000);
  put(sus, seg, s0, 1, 250, 4);
  put(off, seg, s0 - 260, 1, 250, 4); O.beacons = true;
  net.run(0.5);
  const why = a.stops.order('o', S.id, 'nearest');
  if (why) return { seed, mode, end: `no order: ${why}`, s: 0, level: 0, seenBy: { patrol: 0, camera: 0, roadblock: 0 }, exits: 0, help: '' };
  (a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(a.stops.records()[0], 'refused', 'did not stop in time');

  // how this officer and this suspect drive: reaction time, and how late in an exit's lane the suspect leaves
  const lag = 0.6 + rng.next() * 0.8, dive = rng.next();
  const trail: { t: number; seg: Seg; s: number; lane: number }[] = [];
  let laneS = 0, laneO = 0, exits = 0, lastSeg = S.seg, seen = { patrol: 0, camera: 0, roadblock: 0 }, lastBy = '', lastAge = 0, wantedAt = -1;
  const right = (d: Driver, t: number, last: number): number => { if (d.veh.pend === null && t - last >= 0.8) { d.laneChange(1); return t; } return last; };
  const round = (d: Driver, t: number, last: number): number => {
    const p = d.veh;
    if (p.pend !== null || t - last < 1 || !(p.leadGap < 220 && p.leadV < p.v - 15) || p.lane < 0 || p.lane >= p.seg.lanes) return last;
    d.laneChange(p.lane === 0 ? 1 : p.lane === p.seg.lanes - 1 ? -1 : rng.next() < 0.5 ? 1 : -1);
    return t;
  };
  // both know of a roadblock from the moment it is asked for, and move to its open lane in good time
  const clear = (d: Driver, t: number, last: number): number | null => {
    const p = d.veh, id = a.pursuits.suspect('s')?.id, rb = id === undefined ? null : a.support.roadblockOf(id);
    if (!rb || rb.seg !== p.seg || p.s > rb.s1 || rb.s0 - p.s > 2500 || !rb.lanes.includes(p.lane)) return null;
    if (p.pend !== null || t - last < 0.8) return last;
    d.laneChange(rb.open[0] > p.lane ? 1 : -1);
    return t;
  };
  const exitAhead = (p: { seg: Seg; s: number }, to?: Seg): Aux | undefined =>
    p.seg.aux.find((z) => z.type === 'exit' && z.side === 1 && z.s1 > p.s + 60 && z.s0 - p.s < 2500 && (!to || z.trans?.to === to));

  let end = 'wanted', frame = 0, frame2 = 0, wasSeg = S.seg, wasS = S.s;
  const units = (a.patrols as unknown as { states(): { id: number }[]; vehOf(id: number): typeof S | null });
  // (the warning's clock stands still at times, so the chase is timed from when the driver is wanted)
  net.run(PURSUIT.warnS + 240 + horizon, 1 / 30, () => {
    const t = net.t, p = a.pursuits.suspect('s');
    if (!p) { end = a.pursuits.ended()[0]?.how ?? 'gone'; return true; }
    if (p.state === 'wanted' && wantedAt < 0) {
      wantedAt = t;
      // PURSUIT_LEVEL: the chase starts at this wanted level, as after earlier offences, to measure the help that level brings
      const from = Number(process.env.PURSUIT_LEVEL ?? 1);
      if (from > 1) (p as { offences: number }).offences += from - 1;
    }
    if (wantedAt >= 0 && t - wantedAt >= horizon) return true;
    if (record && p.state === 'wanted') {
      const cam = a.sim.net.cameras.find((c) => c.seg === S.seg && wasSeg === S.seg && wasS < c.s && S.s >= c.s) ?? null;
      if (cam || frame++ % 3 === 0) {
        const cars = [...(off.pstate === 'drive' ? [O] : []), ...units.states().map((u) => units.vehOf(u.id)).filter((v): v is typeof S => !!v && !v.dead)];
        let same = Infinity, any = Infinity;
        for (const c of cars) { const d = Math.hypot(c.x - S.x, c.y - S.y); any = Math.min(any, d); if (c.seg.road === S.seg.road) same = Math.min(same, d); }
        record.push({ t: t - wantedAt, x: S.x, y: S.y, limit: SPEEDS[S.seg.limitAt(S.s)], same, any, cam: cam ? { x: cam.x, y: cam.y } : null });
      }
    }
    if (process.env.PURSUIT_TRACE && p.state === 'wanted' && frame2 % 60 === 0) {
      const rb = a.support.roadblockOf(p.id), us = a.support.unitsOf(p.id).map((u) => { const v = a.patrols.vehOf(u); return v ? `${v.seg === S.seg ? Math.round(v.s - S.s) : v.seg.road}@${Math.round(v.v)}` : '-'; });
      console.log(`TR t ${(t - wantedAt).toFixed(0)} L${p.level} S ${S.seg.road} ${Math.round(S.s)} lane ${S.lane} v ${Math.round(S.v)} | O ${O.seg === S.seg ? Math.round(O.s - S.s) : O.seg.road} lane ${O.lane} v ${Math.round(O.v)} lead ${Math.round(O.leadGap)} | seen ${p.seen?.by} age ${Math.round((p.seen?.ageMs ?? 0) / 100) / 10} d ${p.seen ? Math.round(Math.hypot(p.seen.x - S.x, p.seen.y - S.y)) : '-'} out ${Math.round(p.outMs / 100) / 10} | rb ${rb ? `${rb.seg === S.seg ? Math.round(rb.s0 - S.s) : rb.seg.road} up ${rb.up} closed ${rb.lanes}` : '-'} | units ${us.join(' ')}`);
    }
    wasSeg = S.seg; wasS = S.s;
    // with help (#70): the officer asks for whatever they may, the moment they may
    if (mode === 'backup' && p.state === 'wanted' && frame2++ % 30 === 0) for (const what of ['immobilise', 'roadblock'] as const) a.support.ask('o', what, p.id);
    if (p.seen && (p.seen.by !== lastBy || p.seen.ageMs < lastAge)) { if (p.seen.by !== lastBy || lastAge > 1500) seen[p.seen.by]++; lastBy = p.seen.by; }
    lastAge = p.seen?.ageMs ?? 0;
    if (S.seg !== lastSeg) { if (S.seg.kind !== 'motorway') exits++; lastSeg = S.seg; }
    trail.push({ t, seg: S.seg, s: S.s, lane: S.lane });
    while (trail.length > 1 && trail[1].t <= t - lag) trail.shift();

    // ----- the suspect: flat out, round slower ships, and off at an exit when a patrol car is close behind
    sus.st.braking = false; sus.st.speedSet = 5;
    // caught by the immobiliser, which now holds until they stop: over to the shoulder, as they are told, and stop there
    if (a.support.caught(p.id) && sus.pstate === 'drive' && S.state === 'drive' && S.seg.kind === 'motorway') {
      if (S.lane < S.seg.lanes) laneS = right(sus, t, laneS);
      else sus.st.braking = Math.abs(S.lat - S.seg.laneLat(S.lane)) < 3;
    } else if (sus.pstate === 'drive' && S.state === 'drive' && S.seg.kind === 'motorway' && S.lane >= 0 && S.lane < S.seg.lanes) {
      const tailed = Math.hypot(O.x - S.x, O.y - S.y) < TAILED, z = tailed ? exitAhead(S) : undefined, over = clear(sus, t, laneS);
      if (over !== null) laneS = over;
      else if (z && S.lane < S.seg.lanes - 1) laneS = right(sus, t, laneS);
      else if (z && S.s > z.s0 + 40 + dive * Math.max(0, z.s1 - z.s0 - 160) && S.s < z.s1 - 60) laneS = right(sus, t, laneS);
      else if (!z) laneS = round(sus, t, laneS);
    }

    // ----- the officer
    if (mode === 'none' && p.state === 'wanted') { off.st.braking = true; off.st.speedSet = 0; return undefined; }
    if (off.pstate !== 'drive' || O.state !== 'drive') return undefined;
    const was = trail[0], same = was.seg === O.seg, gap = same ? was.s - O.s : Infinity;
    off.st.braking = same && gap < 90 && gap > 0;
    off.st.speedSet = same && gap > 0 && gap < 200 ? 4 : 5;
    if (O.seg.kind !== 'motorway' || O.lane < 0 || O.lane >= O.seg.lanes) return undefined;
    const over = clear(off, t, laneO);
    if (over !== null) laneO = over;
    else if (!same) {
      // it has turned off: after it, if the way it went is still ahead
      const z = exitAhead(O, was.seg);
      if (z && O.lane < O.seg.lanes - 1) laneO = right(off, t, laneO);
      else if (z && O.s > z.s0 + 20) laneO = right(off, t, laneO);
      else laneO = round(off, t, laneO);
    } else if (gap > 0 && gap < 1500 && was.lane >= 0 && was.lane < O.seg.lanes && was.lane !== O.lane && O.pend === null && t - laneO >= 0.8) {
      off.laneChange(was.lane > O.lane ? 1 : -1); laneO = t;
    } else laneO = round(off, t, laneO);
    return undefined;
  });
  const p = a.pursuits.suspect('s') ?? a.pursuits.ended()[0]?.p;
  const st = a.support.stats;
  return { seed, mode, end, s: wantedAt < 0 ? 0 : Math.round(net.t - wantedAt), level: p?.level ?? 0, seenBy: seen, exits, help: `units ${st.unitsTaken}, roadblocks ${st.roadblocks}, immobiliser ${st.immobilised}` };
}

if (process.argv[1]?.includes('escapes')) {
  const first = Number(process.argv[2] ?? 1), n = Number(process.argv[3] ?? 10), horizon = Number(process.argv[4] ?? 90), grid = process.argv[5] === 'grid';
  // to try other values without a rebuild of the rules: PURSUIT_TRY='{"sightR":600}' and so on
  if (process.env.PURSUIT_TRY) Object.assign(PURSUIT as unknown as Record<string, unknown>, JSON.parse(process.env.PURSUIT_TRY));
  const cases = (process.env.PURSUIT_CASES?.split(',') as Case[] | undefined) ?? (['officer', 'backup', 'none'] as Case[]);
  // the officer's vehicle: patrol, interceptor or heavy (PURSUIT_CAR)
  const car = process.env.PURSUIT_CAR ?? 'patrol';
  const now = `sight ${PURSUIT.sightR}; circle ${PURSUIT.areaR0} to ${PURSUIT.areaMax} at ${PURSUIT.areaGrow} of the limit; ${PURSUIT.outS} s outside`;
  if (grid) {
    const recs = new Map<Case, Frame[][]>();
    for (const mode of cases) {
      const all: Frame[][] = [];
      for (let seed = first; seed < first + n; seed++) {
        const frames: Frame[] = [], r = chase(seed, mode, horizon, frames);
        all.push(frames);
        const at = score(frames, PURSUIT);
        console.log(`  ${mode} seed ${seed}: ${frames.length} moments over ${Math.round(frames.at(-1)?.t ?? 0)} s, ended ${r.end}, exits taken ${r.exits}; as tuned now: ${at === null ? 'no escape' : `escaped at ${Math.round(at)} s`}`);
      }
      recs.set(mode, all);
    }
    console.log(`\n${n} chases a case, seeds ${first} to ${first + n - 1}, ${horizon} s wanted. Escapes of ${n}, by case (${cases.join(' / ')}), and the mean time to escape against one officer`);
    console.log('sightR areaR0 areaGrow areaMax outS | ' + cases.join(' ') + ' | mean s');
    for (const sightR of [400, 500, 600, 750, 900]) for (const areaR0 of [1000, 1500]) for (const areaGrow of [0.5, 0.6, 0.75, 1]) for (const areaMax of [6000, 9000]) for (const outS of [6, 10]) {
      const k: Tuning = { sightR, sightNear: Math.min(PURSUIT.sightNear, sightR), areaR0, areaGrow, areaMax, outS };
      const got = cases.map((c) => recs.get(c)!.map((f) => score(f, k)).filter((x): x is number => x !== null));
      const mean = got[0].length ? Math.round(got[0].reduce((x, y) => x + y, 0) / got[0].length) : 0;
      console.log(`${sightR} ${areaR0} ${areaGrow} ${areaMax} ${outS} | ${got.map((g) => g.length).join(' ')} | ${mean || '-'}`);
    }
  } else {
    console.log(`officer in the ${car}; warning ${PURSUIT.warnS} s; ${now}; watched ${horizon} s wanted`);
    for (const mode of cases) {
      const tally: Record<string, number> = {}, times: number[] = [];
      for (let seed = first; seed < first + n; seed++) {
        const r = chase(seed, mode, horizon, undefined, car);
        tally[r.end] = (tally[r.end] ?? 0) + 1;
        if (r.end === 'escaped') times.push(r.s);
        console.log(`  ${mode} seed ${seed}: ${r.end} after ${r.s} s, level ${r.level}, sightings patrol ${r.seenBy.patrol} camera ${r.seenBy.camera}, exits taken ${r.exits}; ${r.help}`);
      }
      const esc = tally.escaped ?? 0;
      console.log(`${mode}: escaped ${esc} of ${n} (${Math.round((100 * esc) / n)}%)${times.length ? `, in ${Math.round(times.reduce((x, y) => x + y, 0) / times.length)} s on average` : ''}; ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    }
  }
}
