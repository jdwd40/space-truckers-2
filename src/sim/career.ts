/**
 * An officer's career (#73): the ranks, what each asks for, and how far along an officer is. Rules: docs/careers.md.
 * Every goal of a rank must be met together, and counts the whole career; the four kinds of police work do not stand in
 * for each other. Shared with the browser, which only shows what the authority sends.
 */
import { PAY_RATE } from './duty';
import { OFFICER_RANKS, rankName, type OfficerStanding } from './fleet';

/** the police work an officer has been credited with, as the ledger has it. `salary`: all salary ever paid, which is time on duty */
export interface CareerWork { salary: number; inspections: number; motorists: number; collisions: number; captures: number }
export const newWork = (): CareerWork => ({ salary: 0, inspections: 0, motorists: 0, collisions: 0, captures: 0 });

export const GOALS = ['minutes', 'reputation', 'inspections', 'motorists', 'collisions', 'captures'] as const;
export type GoalId = (typeof GOALS)[number];
export type RankGoals = Readonly<Record<GoalId, number>>;

/** what each rank asks for, by rank: tuning. The lowest asks for nothing, whatever an officer's reputation */
export const RANK_GOALS: readonly (RankGoals | null)[] = [
  null,
  { minutes: 30, reputation: 4, inspections: 2, motorists: 1, collisions: 1, captures: 0 },
  { minutes: 120, reputation: 20, inspections: 5, motorists: 3, collisions: 3, captures: 1 },
  { minutes: 240, reputation: 45, inspections: 10, motorists: 6, collisions: 6, captures: 3 },
  { minutes: 420, reputation: 75, inspections: 18, motorists: 10, collisions: 10, captures: 6 },
  { minutes: 660, reputation: 115, inspections: 28, motorists: 15, collisions: 15, captures: 10 },
  { minutes: 960, reputation: 160, inspections: 40, motorists: 22, collisions: 22, captures: 15 },
];

/** how much of `goal` an officer has */
const have = (o: OfficerStanding, goal: GoalId): number => {
  const w = o.work ?? newWork();
  return goal === 'minutes' ? Math.floor(w.salary / PAY_RATE) : goal === 'reputation' ? o.reputation : w[goal];
};

export interface CareerGoal { id: GoalId; have: number; need: number }
/** where an officer stands: `next` is null at the top. A goal is met when `have` is at least `need` */
export interface CareerView {
  rank: string; next: string | null; goals: CareerGoal[];
  /** ranks gained on arriving at the desk this time, lowest first; absent when none */
  promoted?: string[];
}

export function careerOf(o: OfficerStanding): CareerView {
  const next = o.rank + 1, goals = RANK_GOALS[next];
  return {
    rank: rankName(o.rank), next: goals ? OFFICER_RANKS[next] : null,
    goals: goals ? GOALS.filter((id) => goals[id] > 0).map((id) => ({ id, have: have(o, id), need: goals[id] })) : [],
  };
}

/** what the books must show for a promotion, for the server to check them against: minutes as the salary paid for them */
export type RankNeeds = CareerWork & { reputation: number };

/** the rank this officer has earned next and what it asked for, or null while anything is missing */
export function promotion(o: OfficerStanding): { rank: number; needs: RankNeeds } | null {
  const rank = o.rank + 1, goals = RANK_GOALS[rank];
  if (!goals || GOALS.some((id) => have(o, id) < goals[id])) return null;
  const { minutes, ...rest } = goals;
  return { rank, needs: { salary: minutes * PAY_RATE, ...rest } };
}
