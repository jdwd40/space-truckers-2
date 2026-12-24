import { describe, expect, it, vi } from 'vitest';
vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub);
import { Network } from './network';
import { colonyAt, colonyDetail, COLONY_REACH } from './mapinspect';
import { exitMarks } from './sectormap';

const net = new Network();

describe('sector map planning (#55)', () => {
  it('picks a colony by its ring and nothing between colonies', () => {
    for (const st of net.stations) {
      expect(colonyAt(net, st.x, st.y, 0)).toBe(st);
      expect(colonyAt(net, st.x + COLONY_REACH * 0.9, st.y, 0)).toBe(st);
    }
    const a = net.stations[0];
    expect(colonyAt(net, a.x + COLONY_REACH + 5000, a.y + 5000, 10)).not.toBe(a);
  });

  it('describes a colony with public facts only, and a route from the rig', () => {
    const st = net.byId.jove, m1 = net.roads.find((r) => r.name === 'M1')!.f[1];
    const d = colonyDetail(net, st, { seg: m1, s: 3000 });
    expect(d.title).toBe(st.name);
    expect(d.sub).toBe(st.kind);
    const text = d.lines.join('\n');
    expect(text).toMatch(/Docks from/);
    expect(text).toMatch(/km away · \d+:\d\d at the posted limits/);
    expect(text).toMatch(/Nearest fuel/);
    expect(text).toMatch(/Market/);
    // nothing private: no cargo, pay, contract or case words
    expect(text).not.toMatch(/cargo|pay|¢|contract|suspect|case/i);
    // the economy can add its own lines in place of the placeholder
    expect(colonyDetail(net, st, null, ['Buying ore ¢12/t']).lines).toContain('Buying ore ¢12/t');
    expect(colonyDetail(net, st, null).lines.join()).not.toMatch(/away/);
  });

  it('marks each exit a route takes on the side it leaves by', () => {
    const from = net.byId.terra, to = net.byId.jove;
    let marks = 0;
    for (const a of [from, to]) for (const b of net.stations) {
      if (a === b) continue;
      const r = net.route(a.dep[0], 150, net.stationGoals(b));
      if (!r) continue;
      const m = exitMarks(r.trans);
      const exits = r.trans.filter((t) => t.type === 'exit');
      expect(m.map((x) => x.side)).toEqual(exits.map((t) => t.side));
      expect(m.map((x) => x.label)).toEqual(exits.map((t) => t.label));
      for (const x of m) expect(Number.isFinite(x.x + x.y + x.h)).toBe(true);
      marks += m.length;
    }
    expect(marks).toBeGreaterThan(0);
    // the stack exits on the super-spaceway leave to the right
    const m1e = net.segs.find((s) => s.road === 'M1' && s.lanes === 10)!;
    expect(net.trans.filter((t) => t.from === m1e && t.type === 'exit' && t.kind === 'jct').every((t) => t.side === 1)).toBe(true);
  });
});
