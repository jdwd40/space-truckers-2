/**
 * Dispatch calls (#71) as they go on the wire: what an officer on duty is shown of the calls open in the world and of
 * the one they have accepted. The rules are in src/dispatch.ts; this file is shared by the server, the client and the
 * screens, and holds no rules.
 */

/** a collision to attend, a stranded ship to recover, a queue to manage */
export type CallType = 'collision' | 'stranded' | 'traffic';
/** 1 is the most urgent */
export const CALL_PRIORITY: Record<CallType, 1 | 2 | 3> = { collision: 1, stranded: 2, traffic: 3 };
export type CallDo = 'accept' | 'handback' | 'assist';
export const CALL_DOS: readonly CallDo[] = ['accept', 'handback', 'assist'];
/** nobody on it yet, somebody on their way or at work, finished */
export type CallState = 'open' | 'attended' | 'done';

/** who is answering: a human officer, a unit of the patrol roster, or a crew brought in */
export interface CallResponder { kind: 'officer' | 'unit' | 'crew'; name: string }

export interface CallView {
  id: number;
  type: CallType;
  priority: 1 | 2 | 3;
  /** where, in world units, with the carriageway and the station it leads to */
  x: number; y: number; road: string; towards: string | null;
  state: CallState;
  responders: CallResponder[];
}

/** the officer's own call: what to do, how far along it is, and the time left to arrive or to act */
export interface CallMine {
  id: number;
  /** on the way, at the scene with the action still to do, or the action done and the scene being cleared */
  stage: 'travel' | 'act' | 'hold';
  /** whether the world's own police were stood down for this officer; otherwise they are still coming and the officer joins */
  lead: boolean;
  /** the plain instruction for this stage */
  step: string;
  /** 0 to 1 along the present stage's own measure (securing, managing); 0 where there is none */
  progress: number;
  /** seconds left to arrive, or to act once there; 0 where no clock runs */
  leftS: number;
}

export interface DispatchRec { calls: CallView[]; mine: CallMine | null }

/**
 * One finished call an officer is credited with. `drivers`: the human drivers whose ships were casualties of the
 * incident, by account key (none for AI ships and for queues); kept on the server only, for duty pay (#72) to see a
 * crash staged with a friend.
 */
export interface ServiceRec { id: number; type: CallType; officers: string[]; drivers: string[]; atMs: number; tookS: number }

export const CALL_NAMES: Record<CallType, string> = { collision: 'Collision', stranded: 'Stranded ship', traffic: 'Queue' };

/** the line both the list and the call card show for a call */
export function callLine(c: CallView): string {
  const where = c.towards ? `${c.road} towards ${c.towards}` : c.road;
  const who = c.responders.length ? c.responders.map((r) => r.name).join(', ') : 'nobody yet';
  return `P${c.priority} ${CALL_NAMES[c.type]} · ${where} · ${c.state === 'done' ? 'finished' : who}`;
}

/** the line for the officer's own call */
export function mineLine(m: CallMine): string {
  const clock = m.leftS > 0 ? ` · ${m.leftS} s` : '';
  const done = m.progress > 0 && m.progress < 1 ? ` · ${Math.round(m.progress * 100)}%` : '';
  return `${m.step}${done}${clock}`;
}
