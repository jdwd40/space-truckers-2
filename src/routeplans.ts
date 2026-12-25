import type { Goal, Network, RouteStart, RoutePolicy, RouteOption, Trans } from './network';
import { ROUTE_POLICIES } from './network';

/** Seconds a rig spends pulling away from a gate; it matches START_STOP_TIME in the sim (#55 keeps ETAs comparable). */
export const PLAN_START_STOP = 7;

export const POLICY_LABEL: Record<RoutePolicy, string> = {
  fastest: 'Fastest', shortest: 'Shortest', congestion: 'Avoids congestion', safest: 'Safer',
};
/** what each policy weighs, in a phrase for the card's explanation */
export const POLICY_WHY: Record<RoutePolicy, string> = {
  fastest: 'least time at the posted limits',
  shortest: 'least distance',
  congestion: 'least time with today’s closures and queues',
  safest: 'fewest closures, cordons, queues and lane drops on the way',
};

/** One row of the route card: a distinct route and every policy it is best for. */
export interface RoutePlan {
  policies: RoutePolicy[];
  /** "Fastest · also shortest and safer" */
  label: string;
  option: RouteOption;
  /** contract clock at arrival: elapsed + legal travel time + pulling away from the gate */
  eta: number;
  /** legal travel time, seconds, pass-throughs included */
  time: number;
  distance: number;
  passThroughTime: number;
  /** deadline − eta: negative is late */
  margin: number;
}
export interface RoutePlans { deadline: number; plans: RoutePlan[]; note: string }

/**
 * The policy a row is followed by when several agree on it now: the one that adapts best when the roads change, so a row
 * that is also "avoids congestion" keeps the sat-nav's live replanning, and one that is also "safer" keeps away from closures.
 */
export const FOLLOW_ORDER: readonly RoutePolicy[] = ['congestion', 'safest', 'fastest', 'shortest'];
export function followPolicyOf(policies: readonly RoutePolicy[]): RoutePolicy | null {
  return FOLLOW_ORDER.find((p) => policies.includes(p)) ?? null;
}

export function planLabel(policies: readonly RoutePolicy[]): string {
  const [first, ...rest] = policies;
  if (!rest.length) return POLICY_LABEL[first];
  const more = rest.map((p) => POLICY_LABEL[p].toLowerCase());
  return `${POLICY_LABEL[first]} · also ${more.length > 1 ? `${more.slice(0, -1).join(', ')} and ${more[more.length - 1]}` : more[0]}`;
}

/** why there are fewer rows than policies, in one line, or '' when every policy found its own route */
export function plansNote(plans: readonly Pick<RoutePlan, 'policies'>[]): string {
  if (!plans.length) return 'No route reaches this colony from here';
  if (plans.length === 1) return 'Only one sensible way: every option drives the same roads';
  const merged = plans.filter((p) => p.policies.length > 1);
  if (!merged.length) return '';
  return merged.map((p) => `${p.policies.slice(1).map((q) => POLICY_LABEL[q]).join(' and ')} = ${POLICY_LABEL[p.policies[0]].toLowerCase()}`).join(' · ');
}

/**
 * The rows of the route card, from public road conditions only: one per distinct route, with ETA, distance, docking
 * time and the margin against the deadline. Nothing here reads cargo, contract value or police cases.
 */
export function routePlans(net: Network, starts: RouteStart[], goals: Goal[], elapsed: number, deadline: number, policies: readonly RoutePolicy[] = ROUTE_POLICIES): RoutePlans {
  const found = net.comparePolicies(starts, goals, policies);
  const plans = found.map((o) => {
    const eta = elapsed + o.time + PLAN_START_STOP;
    return { policies: o.policies, label: planLabel(o.policies), option: o.option, eta, time: o.time, distance: o.distance, passThroughTime: o.passThroughTime, margin: deadline - eta };
  });
  return { deadline, plans, note: plansNote(plans) };
}

/** the card's rows from the plans the sat-nav itself makes for the contract (`Driver.routePlans`), so the card and the cab agree */
export function cardPlans(src: { deadline: number; options: readonly { policies: RoutePolicy[]; option: RoutePlan['option']; eta: number; time: number; distance: number; passThroughTime: number }[] }): RoutePlans {
  const plans = src.options.map((o) => ({ policies: o.policies, label: planLabel(o.policies), option: o.option, eta: o.eta, time: o.time, distance: o.distance, passThroughTime: o.passThroughTime, margin: src.deadline - o.eta }));
  return { deadline: src.deadline, plans, note: plansNote(plans) };
}

/** a signed margin as "+1:20 spare" or "0:45 late" */
export function marginText(margin: number): string {
  const t = Math.abs(margin), s = `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  return margin >= 0 ? `${s} spare` : `${s} late`;
}

/**
 * The row for the route the sat-nav is following through the driver's waypoint: the remaining route from the rig, with
 * the same ETA, distance, docking time and margin as the policy rows. Null when there is no planned route.
 */
export function waypointPlan(net: Network, from: Goal, route: readonly Trans[], goal: Goal | null, elapsed: number, deadline: number): RoutePlan | null {
  if (!goal) return null;
  const r = { trans: [...route], goal };
  const { time, passThroughTime } = net.routeTime(r, from.seg, from.s);
  const distance = net.routeStretches(r, from.seg, from.s).reduce((d, p) => d + Math.max(0, p.s1 - p.s0), 0);
  const eta = elapsed + time;
  return {
    policies: [], label: 'Via your waypoint', option: net.describeRoute(from, { ...r, cost: time, distance }),
    eta, time, distance, passThroughTime, margin: deadline - eta,
  };
}
