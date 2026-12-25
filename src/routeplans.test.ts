import { describe, expect, it } from 'vitest';
import { Network } from './network';
import { marginText, planLabel, plansNote, routePlans, PLAN_START_STOP } from './routeplans';
import { START_STOP_TIME } from './sim/sim';

const net = new Network();
const starts = (id: string) => net.byId[id].dep.map((seg) => ({ seg, s: 150 }));

describe('route plans for the sector map card', () => {
  it('keeps the start-stop allowance in step with the sim', () => expect(PLAN_START_STOP).toBe(START_STOP_TIME));

  it('labels merged policies and explains them', () => {
    expect(planLabel(['fastest'])).toBe('Fastest');
    expect(planLabel(['fastest', 'congestion', 'safest'])).toBe('Fastest · also avoids congestion and safer');
    expect(plansNote([])).toMatch(/No route/);
    expect(plansNote([{ policies: ['fastest', 'shortest', 'congestion', 'safest'] }])).toMatch(/Only one sensible way/);
    expect(plansNote([{ policies: ['fastest', 'congestion'] }, { policies: ['shortest', 'safest'] }])).toBe('Avoids congestion = fastest · Safer = shortest');
    expect(plansNote([{ policies: ['fastest'] }, { policies: ['shortest'] }])).toBe('');
  });

  it('gives ETA, distance, docking time and deadline margin for every row, ordered as the policies', () => {
    let multi = 0;
    for (const a of net.stations) for (const b of net.stations) {
      if (a === b) continue;
      const r = routePlans(net, starts(a.id), net.stationGoals(b), 30, 400);
      expect(r.plans.length).toBeGreaterThan(0);
      for (const p of r.plans) {
        expect(p.eta).toBeCloseTo(30 + p.time + PLAN_START_STOP);
        expect(p.margin).toBeCloseTo(400 - p.eta);
        expect(p.distance).toBeGreaterThan(0);
        expect(p.passThroughTime).toBeGreaterThanOrEqual(0);
      }
      expect(r.plans[0].policies[0]).toBe('fastest');
      if (r.plans.length > 1) { multi++; expect(r.note === '' || /=/.test(r.note)).toBe(true); }
      else expect(r.note).toMatch(/Only one/);
    }
    expect(multi).toBeGreaterThan(0);
  });

  it('reads only public state: the plans are the same with any contract attached', () => {
    const a = routePlans(net, starts('terra'), net.stationGoals(net.byId.jove), 0, 100);
    const b = routePlans(net, starts('terra'), net.stationGoals(net.byId.jove), 0, 9999);
    expect(b.plans.map((p) => p.label)).toEqual(a.plans.map((p) => p.label));
  });

  it('writes margins as spare or late', () => {
    expect(marginText(80)).toBe('1:20 spare');
    expect(marginText(-45)).toBe('0:45 late');
  });
});

import { waypointPlan } from './routeplans';
describe('the waypoint row', () => {
  it('costs the followed route the same way as the policy rows', () => {
    const from = { seg: net.byId.terra.dep[0], s: 150 }, goals = net.stationGoals(net.byId.jove);
    const r = net.route(from.seg, from.s, goals)!;
    const row = waypointPlan(net, from, r.trans, r.goal, 20, 500)!;
    expect(row.label).toBe('Via your waypoint');
    expect(row.distance).toBeCloseTo(r.distance, 0);
    expect(row.time).toBeCloseTo(net.routeTime(r, from.seg, from.s).time);
    expect(row.margin).toBeCloseTo(500 - row.eta);
    expect(waypointPlan(net, from, [], null, 0, 0)).toBeNull();
  });
});

import { cardPlans } from './routeplans';
describe('the card from the sat-nav’s own plans', () => {
  it('keeps the driver’s ETAs and routes and adds labels, margins and the note', () => {
    const net = new Network();
    const seg = net.roads.find((r) => r.name === 'M2')!.f[0];
    const found = net.comparePolicies([{ seg, s: 400 }], net.stationGoals(net.byId.jove));
    const options = found.map((o) => ({ ...o, eta: 60 + o.time + START_STOP_TIME }));
    const card = cardPlans({ deadline: 900, options });
    expect(card.plans.map((p) => p.option)).toEqual(found.map((o) => o.option));
    card.plans.forEach((p, i) => { expect(p.eta).toBe(options[i].eta); expect(p.margin).toBeCloseTo(900 - options[i].eta); expect(p.label).toBe(planLabel(p.policies)); });
    expect(card.note).toBe(plansNote(card.plans));
  });
});

import { followPolicyOf } from './routeplans';
describe('the policy a merged row is followed by', () => {
  it('prefers live replanning, then safety, and follows a single policy as it is', () => {
    expect(followPolicyOf(['fastest', 'shortest', 'congestion', 'safest'])).toBe('congestion');
    expect(followPolicyOf(['fastest', 'safest'])).toBe('safest');
    expect(followPolicyOf(['shortest', 'safest'])).toBe('safest');
    expect(followPolicyOf(['fastest'])).toBe('fastest');
    expect(followPolicyOf(['shortest'])).toBe('shortest');
    expect(followPolicyOf([])).toBeNull();
  });
});
