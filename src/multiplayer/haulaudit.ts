/**
 * The books of a world with AI hauliers, checked as it runs (#59): used by the tests and by `npm run mp:hauliers`.
 *
 * `check` compares the stocks with the open contracts, unit for unit: what a depot has reserved is what its accepted
 * contracts hold, what is incoming or claimed at a colony is what contracts are bringing it, and nothing has been made
 * or lost but by production, use and loads written off. It also keeps the record a run is judged by: every contract
 * that closed, how long each colony went short, and whether a haulier could have prevented it.
 */
import { COLONIES, type Commodity } from '../colonies';
import type { Contract } from '../freight';
import { HAUL } from '../hauliers';
import type { Authority } from './authority';

/** a spell a colony went without: `idleMs` is how much of it a haulier stood idle while a depot had goods to send and none were on the way */
export interface Shortage { station: string; commodity: Commodity; fromMs: number; toMs: number | null; idleMs: number }

export class HaulAudit {
  /** closed contracts by id */
  readonly closed = new Map<string, Contract>();
  readonly shortages: Shortage[] = [];
  /** anything that does not add up, as it was found */
  readonly errors: string[] = [];
  /** the longest any haulier has gone without its trip ending, world milliseconds */
  longestTripMs = 0;
  readonly start: { held: number; made: number; used: number; diverted: number };
  private readonly open = new Map<string, Shortage>();
  private readonly tripFrom = new Map<string, { key: string; ms: number }>();
  private last: number;

  constructor(private readonly a: Authority) {
    this.start = a.economy.totals();
    this.last = a.worldMs();
    for (const c of a.freight.closed()) this.closed.set(c.id, { ...c });
    this.writtenOffBefore = this.writtenOff();
  }
  private readonly writtenOffBefore: number;

  /** units lost with loads that were aboard when their contract failed */
  writtenOff(): number {
    let n = 0;
    for (const c of this.closed.values()) if (c.status === 'failed' && c.loadedMs !== null && c.backed && !c.illicit) n += c.qty;
    return n;
  }

  /** call at least once a beat: the market remembers only its last few closed contracts */
  check(): void {
    const { a } = this, now = a.worldMs(), eco = a.economy, dt = now - this.last;
    this.last = now;
    const bad = (msg: string) => { if (this.errors.length < 50) this.errors.push(`${(now / 1000).toFixed(0)} s: ${msg}`); };
    for (const c of a.freight.closed()) if (!this.closed.has(c.id)) this.closed.set(c.id, { ...c });
    const active = a.freight.active().filter((c) => c.backed), states = a.hauliers.states();
    const sum = (f: (c: Contract) => boolean) => active.filter(f).reduce((n, c) => n + c.qty, 0);
    for (const col of COLONIES) for (const commodity of [col.exports, ...col.needs]) {
      const k = eco.stock(col.station, commodity), at = `${col.station} ${commodity}`;
      const reserved = sum((c) => c.status === 'accepted' && c.from === col.station && c.commodity === commodity);
      const claimed = sum((c) => !c.illicit && c.status === 'accepted' && c.to === col.station && c.commodity === commodity);
      const incoming = sum((c) => !c.illicit && c.status === 'loaded' && c.to === col.station && c.commodity === commodity);
      if (k.reserved !== reserved) bad(`${at} has ${k.reserved} reserved, contracts hold ${reserved}`);
      if (k.claimed !== claimed) bad(`${at} has ${k.claimed} claimed, contracts hold ${claimed}`);
      if (k.incoming !== incoming) bad(`${at} has ${k.incoming} incoming, contracts carry ${incoming}`);
      if (k.available < 0 || k.held > k.capacity) bad(`${at} holds ${k.held} of ${k.capacity}, ${k.available} available`);
      if (col.exports === commodity) continue;
      const was = this.open.get(at);
      if (k.short && !was) { const s = { station: col.station, commodity, fromMs: now, toMs: null, idleMs: 0 }; this.open.set(at, s); this.shortages.push(s); }
      else if (!k.short && was) { was.toMs = now; this.open.delete(at); }
      else if (was && !k.incoming && !k.claimed && states.some((h) => h.phase === 'idle')
        && COLONIES.some((c) => c.exports === commodity && eco.stock(c.station, commodity).spare - HAUL.leaveSpare >= HAUL.minLot)) was.idleMs += dt;
    }
    const t = eco.totals(), of = (x: typeof t) => x.held - x.made + x.used + x.diverted, moved = of(t) - of(this.start);
    const lost = (this.writtenOff() - this.writtenOffBefore) * 1000;
    if (moved !== -lost) bad(`the unit balance moved by ${moved} thousandths, write-offs explain ${-lost}`);
    // every haulier with a contract is the one the market says holds it, and one that is driving gets somewhere
    for (const h of states) {
      const c = h.contractId ? a.freight.contract(h.contractId) : null;
      if (h.contractId && (!c || c.holder !== h.id || (c.status !== 'accepted' && c.status !== 'loaded'))) bad(`${h.id} carries ${h.contractId}, the market says ${c?.status ?? 'nothing'} for ${c?.holder ?? 'nobody'}`);
      const key = `${h.phase === 'idle' ? '' : h.to ?? h.at}:${h.contractId}`, trip = this.tripFrom.get(h.id);
      if (!trip || trip.key !== key) this.tripFrom.set(h.id, { key, ms: now });
      else if (h.phase !== 'idle') this.longestTripMs = Math.max(this.longestTripMs, now - trip.ms);
    }
    for (const c of active) if (/^h\d+$/.test(c.holder) && !a.hauliers.holds(c.holder, c.id)) bad(`contract ${c.id} is held by ${c.holder}, who does not have it`);
  }

  /** contracts closed since the audit began, a haulier's or a driver's */
  of(who: 'ai' | 'driver'): Contract[] { return [...this.closed.values()].filter((c) => /^h\d+$/.test(c.holder) === (who === 'ai')); }
}
