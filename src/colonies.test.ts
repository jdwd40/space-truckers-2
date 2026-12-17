import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub);
import { COLONIES } from './colonies';
import { Network } from './network';
import { STATION_R } from './world';
import { G } from './state';
import { headlessWorld, boardContract, holdLimit, tick } from './test-world';

const NEW_ROADS = ['Gilt Road', 'Bullion Way'];

afterEach(() => { G.job = null; G.mode = 'drive'; G.braking = false; G.speedSet = 0; G.deliveries = 0; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('colony network', () => {
  const net = new Network();

  it('has at least eight economically distinct colonies, one per station, keeping the original seven IDs', () => {
    const ids = COLONIES.map((c) => c.station);
    expect(ids.length).toBeGreaterThanOrEqual(8);
    expect(ids).toEqual(expect.arrayContaining(['terra', 'kestrel', 'jove', 'vesta', 'harbor', 'glacier', 'ember', 'aurum']));
    expect([...ids].sort()).toEqual(net.stations.map((s) => s.id).sort());
    expect(new Set(COLONIES.map((c) => `${c.exports}:${[...c.needs].sort()}`)).size).toBe(COLONIES.length);
    for (const c of COLONIES) {
      expect(c.needs, c.station).not.toContain(c.exports);
      expect(COLONIES.some((o) => o.needs.includes(c.exports)), `${c.station} has a buyer`).toBe(true);
    }
  });

  it('drives a connected route with a finite legal time between every ordered pair', () => {
    let pairs = 0;
    for (const a of net.stations) for (const b of net.stations) if (a !== b) {
      const label = `${a.id} → ${b.id}`, goals = net.stationGoals(b);
      const routes = a.dep.map((seg) => ({ seg, route: net.route(seg, 100, goals) })).filter((r) => r.route);
      expect(routes.length, label).toBeGreaterThan(0);
      const { seg, route } = routes.sort((x, y) => x.route!.cost - y.route!.cost)[0];
      expect(Number.isFinite(route!.cost) && route!.cost > 0, label).toBe(true);
      expect(Number.isFinite(route!.distance) && route!.distance > 0, label).toBe(true);
      // every exit, merge and pass-through starts on the section the one before it ended on
      let at = seg;
      for (const t of route!.trans) {
        expect(t.from, `${label}: ${t.label}`).toBe(at);
        if (t.type === 'exit') expect(t.aux, label).toBeDefined();
        if (t.kind === 'dock') expect(t.from.arrStation, label).toBe(t.to.depStation);
        at = t.to;
      }
      expect(at, label).toBe(route!.goal.seg);
      expect(b.arr, label).toContain(at);
      pairs++;
    }
    expect(pairs).toBeGreaterThanOrEqual(56);
  });

  it('gives Aurum two signed approaches with departures, arrivals and roadside services', () => {
    const aurum = net.byId.aurum;
    expect(aurum.dep.map((s) => s.road).sort()).toEqual([...NEW_ROADS].sort());
    expect(aurum.arr.map((s) => s.road).sort()).toEqual([...NEW_ROADS].sort());
    for (const road of NEW_ROADS) {
      expect(net.signs.some((s) => s.seg.road === road && s.kind === 'gantry'), road).toBe(true);
      expect(net.services.some((s) => s.host.road === road), road).toBe(true);
    }
    const b = net.bounds();
    for (const st of net.stations) {
      expect(st.x - STATION_R >= b.x0 && st.x + STATION_R <= b.x1 && st.y - STATION_R >= b.y0 && st.y + STATION_R <= b.y1, st.id).toBe(true);
    }
  });

  it('keeps the new roads clear of other roads and stations away from their docks', () => {
    for (const road of net.roads.filter((r) => NEW_ROADS.includes(r.name))) {
      for (let s = 0; s < road.c.len; s += 200) {
        const p = road.c.at(s);
        if (net.stations.some((st) => Math.hypot(st.x - p.x, st.y - p.y) < 2500)) continue;
        for (const other of net.roads) if (other !== road) expect(other.c.nearest(p.x, p.y).d, `${road.name} vs ${other.name} at ${s | 0}`).toBeGreaterThan(1000);
      }
      const ends = [road.f[0].depStation, road.f[road.f.length - 1].arrStation];
      for (const st of net.stations) if (!ends.includes(st)) expect(road.c.nearest(st.x, st.y).d, `${road.name} vs ${st.id}`).toBeGreaterThan(STATION_R * 2);
    }
  });

  it('keeps Ore Road as the direct route between Vesta and Jove', () => {
    for (const [a, b] of [['vesta', 'jove'], ['jove', 'vesta']]) {
      const best = net.stations && net.byId[a].dep.map((seg) => net.route(seg, 100, net.stationGoals(net.byId[b])))
        .filter((r) => r).sort((x, y) => x!.cost - y!.cost)[0]!;
      expect(best.trans.every((t) => !NEW_ROADS.includes(t.to.road))).toBe(true);
    }
  });

  it.each([['vesta', 'aurum', 'Gilt Road'], ['aurum', 'jove', 'Bullion Way'], ['jove', 'aurum', 'Bullion Way'], ['aurum', 'vesta', 'Gilt Road']])(
    'launches a loaded starter rig from %s and docks it at %s by %s', (fromId, toId, road) => {
      const { scene, net, station: from } = headlessWorld(fromId);
      const job = boardContract(scene, from, toId);
      expect(job.to).toBe(toId);
      scene.acceptJob(job);
      expect(scene.player.seg.road).toBe(road);
      expect(scene.player.trailers.length).toBeGreaterThan(0);
      const roads = new Set<string>();
      let docked = false;
      while (!docked && job.elapsed < 600) {
        tick(scene, () => { if (scene.pstate === 'drive') holdLimit(scene); });
        if (scene.player.seg.kind === 'motorway') roads.add(scene.player.seg.road);
        docked = !G.job;
      }
      expect(docked).toBe(true);
      expect(scene.station).toBe(net.byId[toId]);
      expect([...roads]).toEqual([road]);
    });
});
