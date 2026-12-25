/**
 * The headless driving simulation: everything a host needs to run the world without a browser. Nothing in this module
 * graph imports Phaser at run time or touches `window`, `document`, `localStorage` or audio (`headless-deps.test.ts`
 * holds it to that).
 */
export { Sim, Driver, STEP, newDriverState, DEADLINE, CORRIDOR_DEADLINE, START_STOP_TIME, INCIDENT_ALLOWANCE } from './sim';
export type { SimOptions, SimEvent, DriverState, DriveState, NavInfo, RepairQuote, RouteComparison, ComparedRoute, RoutePlans, PolicyPlan, DeadlineRule } from './sim';
export { Rng, unseeded } from './rng';
export type { RandomSource } from './rng';
export * from './rules';
export { edgeS, STATION_R } from './dock';
export { Network } from '../network';
export type { Seg, Station, Trans, Services, Goal, Route, RoutePolicy } from '../network';
export { Traffic, Veh, TRAFFIC_CFG } from '../traffic';
export type { PlayerCtl, View } from '../traffic';
export { Incidents, INC_CFG } from '../incidents';
export type { Incident } from '../incidents';
export { Roadworks, WORKS_CFG } from '../roadworks';
export type { Site } from '../roadworks';
export { bot, type Bot } from './bot';
