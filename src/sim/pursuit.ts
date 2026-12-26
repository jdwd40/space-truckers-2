/**
 * A pursuit as its parties are shown it (#69): shared by the server, the client and the screens. The server's record
 * (`src/pursuit.ts`) holds more; nothing here says anything about what the suspect carries.
 */

/**
 * `warning`: the driver refused a stop and has a last chance to stop somewhere safe. `wanted`: the pursuit is on.
 * `ended`: over, and shown once more with how.
 */
export type PursuitState = 'warning' | 'wanted' | 'ended';
/**
 * `complied`: stopped during the warning, nothing added. `escaped`: left the search area unseen. `surrendered`: gave
 * themselves up. `stopped`: came to a stand (out of fuel, broken down, crashed). `cancelled`: the officer called it
 * off during the warning. `gone`: the vehicle is no longer in the world, or nobody is after it any more.
 */
export type PursuitEnd = 'complied' | 'escaped' | 'surrendered' | 'stopped' | 'cancelled' | 'gone';
export type SeenBy = 'patrol' | 'camera' | 'roadblock';

/** what an officer may ask for on a pursuit (#70) */
export const SUPPORT_DOS = ['roadblock', 'immobilise'] as const;
export type SupportDo = typeof SUPPORT_DOS[number];

/**
 * The help on a pursuit (#70), as both parties are shown it: each is told what is coming and how long it lasts.
 * Seconds are whole and count down.
 */
export interface SupportView {
  /** AI units on this pursuit now, and how many its wanted level calls for */
  units: number; unitsWanted: number;
  /** a roadblock: the road and place, seconds until it is up (0 once it is), and seconds it then stands */
  roadblock: { road: string; x: number; y: number; inS: number; leftS: number } | null;
  /** the engine immobiliser: seconds until it takes hold (0 once it has), and seconds it then lasts */
  /** `caught`: beside a patrol car at a crawl for long enough; it now holds, whatever `leftS` says, until the ship is at rest */
  immobiliser: { inS: number; leftS: number; caught?: true } | null;
  /** the suspect only: the top speed the immobiliser leaves their ship now */
  cap?: number;
  /** an officer only: for each thing that can be asked for, null when it can be now, else why not in plain words */
  can?: Record<SupportDo, string | null>;
}

export interface PursuitView {
  id: number;
  role: 'suspect' | 'officer';
  state: PursuitState;
  /** wanted level, 1 to 5; 0 during the warning */
  level: number;
  /** why the driver is warned or wanted, in plain words */
  why: string;
  /** what last raised the level, in plain words; null when nothing has */
  raised: string | null;
  /** whole seconds of the warning left; 0 once wanted. It stands still while `wait` is set */
  leftS: number;
  /**
   * why the warning clock stands still, in plain words; null while it runs. Once wanted it is set only while the
   * driver is away: nothing runs then but the search area, which goes on growing
   */
  wait: string | null;
  /** the help on it (#70); absent during the warning and once it has ended */
  support?: SupportView;
  /** the suspect is away (their connection is lost): `area` and `seen` stay as they were, and the area goes on growing */
  away?: boolean;
  /** the search area: a circle round the last confirmed sighting, in world units, `r` to the nearest 50. Null during the warning */
  area: { x: number; y: number; r: number } | null;
  /** the last confirmed sighting: how many whole seconds ago, and by what. Null during the warning */
  seen: { ageS: number; by: SeenBy } | null;
  /** whole seconds the suspect has been outside the search area unseen, and how many it takes to get away */
  outS: number; needS: number;
  /** how it ended; null while it runs */
  end: PursuitEnd | null;
  /** what fleeing cost the suspect, once stopped or surrendered; 0 otherwise. Shown to the suspect only */
  charge: number;
  /** officers only: the suspect's ship id, to mark on the road while it is in sight; null otherwise */
  ship: number | null;
}

/** the line of guidance for a pursuit, the same facts for both parties but for who is addressed */
export function pursuitLine(v: PursuitView): string {
  const you = v.role === 'suspect';
  if (v.state === 'ended') {
    switch (v.end) {
      case 'complied': return you ? 'You stopped in time. Wait for the officer' : 'The driver stopped in time';
      case 'escaped': return you ? 'You got away. You are no longer wanted' : 'The suspect got away';
      case 'surrendered': return you ? `You gave yourself up${v.charge ? `. Fleeing cost you ${v.charge}` : ''}` : 'The suspect gave up';
      case 'stopped': return you ? `You have been stopped${v.charge ? `. Fleeing cost you ${v.charge}` : ''}` : 'The suspect has been stopped';
      case 'cancelled': return you ? 'The officer called it off. You are free to go' : 'Called off';
      default: return you ? 'You are no longer wanted' : 'The pursuit is over';
    }
  }
  if (v.state === 'warning') {
    const head = you ? `Last warning: stop somewhere safe now (${v.why})` : `Final warning given: ${v.why}`;
    return v.wait ? `${head} · waiting: ${v.wait}` : `${head} · ${v.leftS} s`;
  }
  const level = `Wanted level ${v.level}`;
  if (you) return v.outS > 0 ? `${level} · outside the search area: ${Math.max(0, v.needS - v.outS)} s to get away unseen` : `${level} · leave the search area unseen, or stop to give yourself up`;
  if (v.wait) return `${level}: ${v.why} · ${v.wait}`;
  return `${level}: ${v.why} · last seen ${v.seen ? `${v.seen.ageS} s ago by a ${v.seen.by}` : 'nowhere yet'}`;
}
