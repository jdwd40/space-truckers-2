/** Ranks and the department fleet (#73): the rules by themselves. At the desk and on the road: src/multiplayer/career.test.ts; the books: server/test/career.test.ts. */
import { describe, expect, it } from 'vitest';
import { careerOf, GOALS, newWork, promotion, RANK_GOALS, type GoalId, type RankGoals } from './career';
import { PAY_RATE } from './duty';
import { FLEET, fleetFor, fleetVehicle, lockedReason, OFFICER_RANKS, type OfficerStanding } from './fleet';

/** an officer of the rank below `rank` with exactly what it asks for, `less` one of something */
function officer(rank: number, less?: GoalId): OfficerStanding {
  const { minutes, reputation, ...work } = { ...(RANK_GOALS[rank] as RankGoals), ...(less && { [less]: RANK_GOALS[rank]![less] - 1 }) };
  return { rank: rank - 1, reputation, work: { salary: minutes * PAY_RATE, ...work } };
}
const RANKS = OFFICER_RANKS.map((_, i) => i).slice(1);

describe('promotion', () => {
  it.each(RANKS)('to rank %i needs every goal, and each one missing alone stops it', (rank) => {
    expect(promotion(officer(rank))).toMatchObject({ rank });
    for (const id of GOALS) if (RANK_GOALS[rank]![id] > 0) {
      const o = officer(rank, id);
      expect(promotion(o), id).toBeNull();
      // and the officer is told exactly that one
      expect(careerOf(o).goals.filter((g) => g.have < g.need)).toEqual([{ id, have: RANK_GOALS[rank]![id] - 1, need: RANK_GOALS[rank]![id] }]);
    }
  });
  it('is never earned by one kind of work, however much of it', () => {
    for (const only of ['inspections', 'motorists', 'collisions', 'captures'] as const) {
      expect(promotion({ rank: 0, reputation: 9999, work: { ...newWork(), salary: 1e9, [only]: 1000 } }), only).toBeNull();
    }
  });
  it('asks for more of everything at each rank, and for good conduct beside the work', () => {
    for (const rank of RANKS.slice(1)) for (const id of GOALS) expect(RANK_GOALS[rank]![id]).toBeGreaterThan(RANK_GOALS[rank - 1]![id]);
    // above the first, the listed work alone (2 for a service, 3 for a capture) does not bring the reputation
    for (const rank of RANKS.slice(1)) { const g = RANK_GOALS[rank]!; expect(g.reputation).toBeGreaterThan(2 * (g.motorists + g.collisions) + 3 * g.captures); }
  });
  it('ends at the top, and a poor reputation takes no rank away', () => {
    expect(careerOf({ rank: 6, reputation: 500, work: newWork() })).toEqual({ rank: 'Superintendent', next: null, goals: [] });
    expect(promotion({ rank: 6, reputation: 9999, work: { salary: 1e9, inspections: 999, motorists: 999, collisions: 999, captures: 999 } })).toBeNull();
    expect(careerOf({ rank: 3, reputation: -40 })).toMatchObject({ rank: 'Sergeant', next: 'Inspector' });
  });
});

describe('the fleet', () => {
  it('is open by rank and by reputation, each on its own, and says everything that is missing', () => {
    for (const v of FLEET.slice(1)) {
      expect(lockedReason(v, { rank: v.minRank, reputation: v.minReputation })).toBeNull();
      expect(lockedReason(v, { rank: v.minRank - 1, reputation: 999 })).toMatch(/^needs rank [^;]*$/);
      expect(lockedReason(v, { rank: 6, reputation: v.minReputation - 1 })).toMatch(/^needs professional reputation [^;]*$/);
      expect(lockedReason(v, { rank: 0, reputation: 0 })).toMatch(/needs rank .*; needs professional reputation/);
    }
  });
  it('a newly promoted officer can take the vehicle of the new rank at once, and the patrol car is always open', () => {
    for (const v of FLEET.slice(1)) expect(lockedReason(v, { ...officer(v.minRank), rank: v.minRank })).toBeNull();
    expect(lockedReason(FLEET[0], { rank: 0, reputation: -500 })).toBeNull();
  });
  it('gives each better vehicle an ability of its own, and sells none', () => {
    const abilities = (['deepScan', 'immobiliser', 'roadblock', 'sceneWork'] as const).map((a) => FLEET.filter((v) => v[a]).map((v) => v.id));
    expect(abilities).toEqual([['inspection'], ['interceptor'], ['heavy'], ['heavy']]);
    for (const f of fleetFor({ rank: 6, reputation: 500 })) { expect(f.ability === null).toBe(f.id === 'patrol'); expect(f).not.toHaveProperty('price'); }
    const speed = (id: string) => fleetVehicle(id)!.drive.speed;
    expect(speed('interceptor') / speed('patrol')).toBeCloseTo(1.1);
    expect([speed('inspection'), speed('heavy')].every((s) => s < speed('patrol'))).toBe(true);
  });
});
