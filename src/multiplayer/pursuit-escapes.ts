/**
 * How often a careful driver gets away from a pursuit (#69). One seeded chase at a time in ordinary traffic: a trucker
 * is ordered to stop on a motorway with a patrol car on its tail, refuses, and drives on as a careful person would (top
 * speed, round slower ships, never the shoulder, off at an exit when a patrol is close). Three cases:
 * - `officer`: one human officer gives chase, with a person's reaction time, and nobody else;
 * - `backup`: the same, with the AI patrol roster on the roads as well;
 * - `none`: the officer who gave the order does not follow, and there is no roster: cameras only.
 * `npm run mp:escapes -- <first seed> <how many> [seconds after the warning]`.
 */
import { PURSUIT } from '../pursuit';
import type { Aux, Seg } from '../network';
import { put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import type { Driver } from '../sim/sim';
import { Authority } from './authority';
import { LocalNet } from './link';

export type Case = 'officer' | 'backup' | 'none';

export function chase(seed: number, mode: Case, horizon = 180) {
  const rng = new Rng(seed * 7919 + 3), ent = () => Math.floor(rng.next() * 4294967296);
  const a = new Authority({ seed, roadworks: true, ...(mode === 'backup' ? {} : { patrols: 0 }), crimeEntropy: ent, intelEntropy: ent });
  const net = new LocalNet(a);
  net.connect('o', 'officer', { rttMs: 60, station: 'kestrel' });
  net.connect('s', 'suspect', { rttMs: 60, station: 'kestrel' });
  const off = a.seat('o')!.driver, sus = a.seat('s')!.driver, O = off.veh, S = sus.veh;
  off.startDuty('patrol');
  sus.st.money = 5000; sus.st.fuel = 1;
  // somewhere on a long motorway carriageway, with room ahead
  // (a road ends at a station, where no dock takes a wanted ship: the chase starts with at least 24000 of it ahead)
  const long = a.sim.net.segs.filter((s) => s.kind === 'motorway' && s.len > 30000 && s.lanes >= 3);
  const seg = long[Math.floor(rng.next() * long.length)], s0 = 2500 + rng.next() * (seg.len - 27000);
  put(sus, seg, s0, 1, 250, 4);
  put(off, seg, s0 - 260, 1, 250, 4); O.beacons = true;
  net.run(0.5);
  const why = a.stops.order('o', S.id, 'nearest');
  if (why) return { seed, mode, end: `no order: ${why}`, s: 0, level: 0, seenBy: { patrol: 0, camera: 0 }, exits: 0 };
  (a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(a.stops.records()[0], 'refused', 'did not stop in time');

  // how this officer and this suspect drive: reaction time, and how late in an exit's lane the suspect leaves
  const lag = 0.6 + rng.next() * 0.8, dive = rng.next();
  const trail: { t: number; seg: Seg; s: number; lane: number }[] = [];
  let laneS = 0, laneO = 0, exits = 0, lastSeg = S.seg, seen = { patrol: 0, camera: 0 }, lastBy = '', lastAge = 0, wantedAt = -1;
  const right = (d: Driver, t: number, last: number): number => { if (d.veh.pend === null && t - last >= 0.8) { d.laneChange(1); return t; } return last; };
  const round = (d: Driver, t: number, last: number): number => {
    const p = d.veh;
    if (p.pend !== null || t - last < 1 || !(p.leadGap < 220 && p.leadV < p.v - 15) || p.lane < 0 || p.lane >= p.seg.lanes) return last;
    d.laneChange(p.lane === 0 ? 1 : p.lane === p.seg.lanes - 1 ? -1 : rng.next() < 0.5 ? 1 : -1);
    return t;
  };
  const exitAhead = (p: { seg: Seg; s: number }, to?: Seg): Aux | undefined =>
    p.seg.aux.find((z) => z.type === 'exit' && z.side === 1 && z.s1 > p.s + 60 && z.s0 - p.s < 2500 && (!to || z.trans?.to === to));

  let end = 'wanted';
  net.run(PURSUIT.warnS + 5 + horizon, 1 / 30, () => {
    const t = net.t, p = a.pursuits.suspect('s');
    if (!p) { end = a.pursuits.ended()[0]?.how ?? 'gone'; return true; }
    if (p.state === 'wanted' && wantedAt < 0) wantedAt = t;
    if (p.seen && (p.seen.by !== lastBy || p.seen.ageMs < lastAge)) { if (p.seen.by !== lastBy || lastAge > 1500) seen[p.seen.by]++; lastBy = p.seen.by; }
    lastAge = p.seen?.ageMs ?? 0;
    if (S.seg !== lastSeg) { if (S.seg.kind !== 'motorway') exits++; lastSeg = S.seg; }
    trail.push({ t, seg: S.seg, s: S.s, lane: S.lane });
    if ((globalThis as { DEBUG_ESC?: boolean }).DEBUG_ESC && Math.floor(t) !== Math.floor(t - 1 / 30) && Math.floor(t) % 5 === 0) console.log('DBG', Math.floor(t), p.state, S.seg.road, S.seg.kind, Math.round(S.s), 'v', Math.round(S.v), 'lane', S.lane, sus.pstate, S.state, 'dist', p.seen ? Math.round(Math.hypot(S.x - p.seen.x, S.y - p.seen.y)) : -1, 'r', Math.round(a.pursuits.radius(p)), 'age', Math.round((p.seen?.ageMs ?? 0) / 1000), p.seen?.by, 'out', p.outMs, 'gapO', Math.round(Math.hypot(O.x - S.x, O.y - S.y)));
    while (trail.length > 1 && trail[1].t <= t - lag) trail.shift();

    // ----- the suspect: flat out, round slower ships, and off at an exit when a patrol car is close behind
    sus.st.braking = false; sus.st.speedSet = 5;
    if (sus.pstate === 'drive' && S.state === 'drive' && S.seg.kind === 'motorway' && S.lane >= 0 && S.lane < S.seg.lanes) {
      const tailed = Math.hypot(O.x - S.x, O.y - S.y) < PURSUIT.sightR, z = tailed ? exitAhead(S) : undefined;
      if (z && S.lane < S.seg.lanes - 1) laneS = right(sus, t, laneS);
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
    if (!same) {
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
  return { seed, mode, end, s: wantedAt < 0 ? 0 : Math.round(net.t - wantedAt), level: p?.level ?? 0, seenBy: seen, exits };
}

if (process.argv[1]?.includes('escapes')) {
  const first = Number(process.argv[2] ?? 1), n = Number(process.argv[3] ?? 10), horizon = Number(process.argv[4] ?? 180);
  console.log(`warning ${PURSUIT.warnS} s; sight ${PURSUIT.sightR}; circle ${PURSUIT.areaR0} to ${PURSUIT.areaMax} at ${PURSUIT.areaGrow} of the limit; ${PURSUIT.outS} s outside; watched ${horizon} s after the warning`);
  for (const mode of ['officer', 'backup', 'none'] as Case[]) {
    const tally: Record<string, number> = {}, times: number[] = [];
    for (let seed = first; seed < first + n; seed++) {
      const r = chase(seed, mode, horizon);
      tally[r.end] = (tally[r.end] ?? 0) + 1;
      if (r.end === 'escaped') times.push(r.s);
      console.log(`  ${mode} seed ${seed}: ${r.end} after ${r.s} s, level ${r.level}, sightings patrol ${r.seenBy.patrol} camera ${r.seenBy.camera}, exits taken ${r.exits}`);
    }
    const esc = tally.escaped ?? 0;
    console.log(`${mode}: escaped ${esc} of ${n} (${Math.round((100 * esc) / n)}%)${times.length ? `, in ${Math.round(times.reduce((x, y) => x + y, 0) / times.length)} s on average` : ''}; ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  }
}
