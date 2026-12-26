/**
 * What the authority hands its host to keep (#49): one-time outcomes to commit, each seat's lasting state, and the
 * world's checkpoint. Plain JSON throughout, so it crosses the engine boundary and lands in the database as text.
 *
 * - An outcome (a contract taken, money paid or charged, a police shift started or ended) is committed by the host as it happens, exactly once: its
 *   `eventId` names the game event, and world time never runs back behind a committed outcome (see `minTick` in
 *   `Authority.restore`), so an id is never reused.
 * - A seat's state is saved with every outcome and every disconnect, and with the whole world at each checkpoint. It may
 *   rewind its position by one checkpoint interval after a crash; never its money or contract.
 */
import type { DriveState, DriverState } from '../sim/sim';
import type { StopState } from '../sim/stop';
import type { Counted, DutyBook, DutyEntry } from '../duty';
import type { RankNeeds } from '../sim/career';
import type { OfficerStanding } from '../sim/fleet';

export const CHECKPOINT_VERSION = 1;

/** a seat as it is kept: enough to put the driver back where they were, with what they carry and owe */
export interface SeatState {
  key: string;
  name: string;
  /** counts every saved change, so the newest copy of a seat wins on restore */
  rev: number;
  /** connected when this was saved: after a restart such a driver gets a fresh grace period (ADR 0002) */
  connected: boolean;
  /** the world tick the grace period ends at; null once it has ended (the seat then holds no admission slot) */
  graceUntil: number | null;
  /** the stored contract the driver's job is, while they have one */
  contractId: string | null;
  pstate: DriveState;
  station: string | null;
  /** index into the network's sections, distance along, lane and lateral offset */
  place: { seg: number; s: number; lane: number; lat: number };
  st: DriverState;
  waypoint: [number, number] | null;
  odo: number;
  epoch: number;
  /** underworld standing as last settled (#63); absent in a seat kept before it, which the career then supplies */
  underworld?: number | null;
  /**
   * on a police shift (#60): the department vehicle issued, and the truck's tank as it was parked at HQ. Absent in a
   * seat kept before #60, which reads as off duty. Committed with the `role` outcome that changed it.
   */
  duty?: { vehicle: string; truckFuel: number } | null;
  /** the HQ desk has been seen on this visit and the rig is leaving it (it does not stop there again) */
  hqDone?: boolean;
  /** the last speed camera this driver was fined at and how far they had driven then (#65), so that one crossing is fined once */
  camera?: { id: string; odo: number } | null;
  /** the last few traffic stops this account was party to that have ended (#68), and how: a restart from an older save does not take them up again */
  ended?: EndedStop[];
  /** the officer career's rank, reputation and pay as last settled (#72); like money, the host puts the books' own figures here on restore */
  officer?: OfficerStanding;
  /** the duty statements and what they are made from (#72); absent in a seat kept before it */
  book?: DutyBook;
  /** when this driver last counted for police (#72) */
  counted?: Counted;
}

export interface EndedStop { id: string; state: StopState; why: string }
/** one arrest: `capture` on evidence, or `wrongful`. Server only */
export interface ArrestCase {
  /** the stop's name for good (`stopKey`): one case per stop */
  id: string;
  kind: 'capture' | 'wrongful';
  atMs: number;
  /** the officer who made the arrest */
  by: string;
  /** everyone who finished a check at that stop, in order: they share in a capture (#72) */
  attended: string[];
  /** the contract that failed with a capture; null for an AI driver and a wrongful arrest */
  contractId: string | null;
}

/** the world apart from its seats: the clock, what quiet steps have left over, signal phases, passengers waiting */
export interface WorldState {
  v: number;
  /** the world's seed: its roadworks and traffic draw from it, so a restart must use it again */
  seed: number;
  tick: number;
  clk: number;
  quietCarryMs: number;
  signals: number[];
  pax: number[];
  /** state of the systems added later (colonies, freight, dispatch), by name */
  systems: Record<string, unknown>;
}

export interface Checkpoint extends WorldState {
  seats: SeatState[];
}

/** a game event that changes a career or an obligation: committed by the host once, by its event id */
export type Outcome = (
  | {
      t: 'accept'; key: string; eventId: string; tick: number;
      /** a freight contract (#57) names its commodity and whole units; `cargo` is what the board called the load */
      contract: { id: string; from: string; to: string; cargo: string; pay: number; targetSeconds: number; commodity?: string; quantity?: number;
        /** illegal work (#63): `cargo` is what is aboard */
        illegal?: true };
    }
  | {
      t: 'money'; key: string; eventId: string; tick: number; amount: number;
      reason: 'delivery' | 'fine' | 'fare' | 'services';
      /** delivery: the contract it settles */
      contractId: string | null;
      /** underworld standing gained with it (#63), settled in the same event */
      standing?: number;
    }
  | {
      /** a contract ended without delivery (#57): its status moves on, nothing is paid or charged */
      t: 'contract'; key: string; eventId: string; tick: number; contractId: string;
      to: 'cancelled' | 'failed';
      reason: string;
      /** underworld standing lost with it (#63), as a negative number, settled in the same event */
      standing?: number;
      /** ended by an arrest (#68): the fine charged, and the legitimate reputation lost as a negative number, in the same event */
      fine?: number; legit?: number;
    }
  | {
      /**
       * an officer's arrest (#68), once per stop: `key` is the officer. A capture follows the `contract` outcome of the
       * same tick that failed its contract; a wrongful arrest costs the officer `reputation` and `pay` (both negative)
       */
      t: 'arrest'; key: string; eventId: string; tick: number; arrest: ArrestCase; subject: string | null; reputation?: number; pay?: number;
    }
  | {
      /**
       * what a shift did to an officer's own pay and reputation (#72): salary, a deduction, a share of a capture's bonus,
       * or a mark for conduct. `capture`: the arrest it is for, already recorded, which the `first` share marks as paid.
       * `inspection`: a complete inspection to keep a record of, with nothing paid
       */
      t: 'duty'; key: string; eventId: string; tick: number; entries: DutyEntry[]; capture?: { id: string; first: boolean }; inspection?: true;
    }
  | {
      /** a promotion at the Police HQ desk (#73): from the rank below `rank`, once; `needs` is what the books must show for it */
      t: 'rank'; key: string; eventId: string; tick: number; rank: number; needs: RankNeeds;
    }
  | {
      /** a career change at the Police HQ desk (#60): a shift started in department vehicle `vehicle`, or ended */
      t: 'role'; key: string; eventId: string; tick: number; role: 'trucker' | 'officer'; vehicle: string | null;
    })
  & {
    /**
     * the driver's seat at the end of the tick the outcome happened in, committed with it: never a later state, so a
     * seat in the database never runs ahead of what the books say (a delivery not yet committed leaves the job on it)
     */
    seat?: SeatState;
  };

/**
 * A world system that is not traffic (colony stock, AI freight, dispatch, pursuit: later issues). It advances in quiet
 * steps as well as with the world, and is checkpointed with it.
 */
export interface WorldSystem {
  readonly name: string;
  /** one full tick of `ms` world milliseconds, with the drivers on the road: the same arithmetic as the quiet step */
  step?(ms: number): void;
  /** a quiet step of `ms` world milliseconds: production, consumption, journeys and deadlines in one go */
  quietStep?(ms: number): void;
  checkpoint?(): unknown;
  restore?(data: unknown): void;
}
