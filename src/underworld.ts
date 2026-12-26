/**
 * Illegal work (#63): where it is offered, what it is worth, and what its papers say. The contract itself is an ordinary
 * freight contract (`Freight.open`) with a private part, `Illicit`, and goes through the same loading, delivery,
 * cancellation and failure as any other: there is no second settlement path.
 *
 * Three sources, each riskier and better paid than the last: a marked job at any colony's board, black markets at a few
 * docks, and contacts who show themselves only to a driver of enough underworld standing. The offers are a list of
 * their own, drawn from their own numbers, so the legal market is the same whether or not anyone looks at them.
 *
 * Everything here is private to the driver it is quoted to. What an officer may be shown is `declarationOf`; nothing
 * else about a load may leave the authority for anyone but its own driver. docs/underworld.md has the whole table.
 */
import { COLONIES } from './colonies';
import { cargoLabel, FREIGHT, lotMax, lotMin, type Contract, type Freight, type Offer } from './freight';
import type { WorldSystem } from './multiplayer/lifecycle';
import { Rng } from './sim/rng';
import type { Job } from './sim/rules';

export type Source = 'board' | 'market' | 'contact';
/**
 * `diverted`: colony goods taken off the depot's shelf and out of legal circulation.
 * `contraband`: goods no colony makes, uses or counts: no legal stock moves for them at any step.
 */
export type Goods = 'diverted' | 'contraband';

/** what is written down, or what is really there: a name and whole units */
export interface Load { label: string; qty: number }

/** the private part of an illegal contract, fixed when it is taken */
export interface Illicit {
  source: Source;
  goods: Goods;
  /** 1 low, 2 medium, 3 high */
  risk: 1 | 2 | 3;
  /** the contact it came from (`UNDERWORLD.contacts`) */
  contact: string | null;
  /** what is aboard */
  truth: Load;
  /** what the manifest says: the most a routine look at the papers shows */
  declared: Load;
  /** `short`: the right goods, but fewer than are aboard. `forged`: another load altogether */
  manifest: 'short' | 'forged';
  /** the load is out of sight, in a compartment a look into the trailer does not find */
  compartment: boolean;
  /** underworld standing gained on delivery, and lost if the job fails or is given up before loading */
  gain: number; lose: number; cancel: number;
}
/** an illegal job as its own driver sees it */
export type IllicitView = Illicit & { contactName?: string };

export interface ContactDef { id: string; name: string; station: string; standing: number }

export const UNDERWORLD = {
  /** offers are drawn afresh every so often */
  windowMs: FREIGHT.offerTtlMs,
  /** the chance that a colony's board has a marked job in any window */
  boardChance: 0.6,
  /** docks with a black market, and the offers each keeps */
  sites: ['harbor', 'ember', 'aurum'] as readonly string[],
  siteOffers: 2,
  /** hidden contacts: nobody below `standing` is told that they exist */
  contacts: [
    { id: 'moth', name: 'Moth', station: 'vesta', standing: 10 },
    { id: 'sallow', name: 'Old Sallow', station: 'glacier', standing: 30 },
    { id: 'ferryman', name: 'The Ferryman', station: 'terra', standing: 60 },
  ] as readonly ContactDef[],
  /** pay against a legal load of the same class on the same run, and what it does for the driver's standing */
  terms: {
    board: { risk: 1, pay: 1.5, gain: 2, lose: 3 },
    market: { risk: 2, pay: 2.1, gain: 4, lose: 5 },
    contact: { risk: 3, pay: 3, gain: 7, lose: 8 },
  },
  /** standing lost by giving a job up before the load is aboard */
  cancel: 1,
  /** how much of a short load an AI ship's manifest owns up to (`crime.ts`); a driver's names any figure a legal load on that trailer could have */
  shortManifest: 0.4,
  contraband: ['Untaxed spirits', 'Cloned drive parts', 'Blank permits', 'Stripped beacons'] as readonly string[],
} as const;

/** contacts who deal with a driver of this standing */
export const contactsFor = (standing: number): ContactDef[] => UNDERWORLD.contacts.filter((c) => standing >= c.standing);

/** an open illegal offer: a freight offer with its private part */
interface ShadyOffer extends Offer { illicit: Illicit; station: string }

export interface ShadyViewer { rank: number; standing: number; nowMs: number }

export interface UnderworldCheckpoint { v: number; slots: { slot: string; offer: ShadyOffer | null }[] }
export const UNDERWORLD_VERSION = 1;

const round5 = (n: number) => Math.round(n / 5) * 5;

/** what an officer may be shown of a load: its papers. The same shape, and nothing more, for a legal one. */
export interface Declaration { cargo: string; from: string; to: string }
export function declarationOf(c: Pick<Contract, 'commodity' | 'qty' | 'from' | 'to' | 'illicit'>): Declaration {
  const d = c.illicit?.declared;
  return { cargo: d ? `${d.label} ×${d.qty}` : cargoLabel(c.commodity, c.qty), from: c.from, to: c.to };
}

/** the job as its own driver is told it, everything included */
export function illicitView(x: Illicit): IllicitView {
  const name = UNDERWORLD.contacts.find((c) => c.id === x.contact)?.name;
  return { ...x, truth: { ...x.truth }, declared: { ...x.declared }, ...(name && { contactName: name }) };
}

/** a secure random 32-bit number */
const secret = () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0];

export class Underworld implements WorldSystem {
  readonly name = 'underworld';
  /** one entry for every place and window an offer was drawn for; null once it has been taken */
  private slots = new Map<string, ShadyOffer | null>();
  /**
   * `entropy` gives each offer a random number of its own. It must not come from the world's seed, which every client is
   * told, nor from one kept secret: `Rng` has 32 bits of state, few enough to search for the one that fits the offers a
   * driver may see, and so find all the others. Only tests pass one.
   */
  constructor(private readonly freight: Freight, private readonly entropy: () => number = secret) {}

  /**
   * Illegal work a driver docked at `station` may be shown: marked board work, the black market if there is one here,
   * and the contacts here who will deal with them. Listed apart from the legal board, whose rows it never changes.
   */
  board(station: string, v: ShadyViewer): Job[] {
    this.expire(v.nowMs);
    return this.at(station, v).filter((o) => this.fillable(o)).map((o) => this.quote(o, station, v.rank));
  }

  private at(station: string, v: ShadyViewer): ShadyOffer[] {
    const col = COLONIES.find((c) => c.station === station);
    if (!col) return [];
    const out: (ShadyOffer | null)[] = [this.draw('board', station, null, 0, v.nowMs)];
    if (UNDERWORLD.sites.includes(station)) for (let n = 0; n < UNDERWORLD.siteOffers; n++) out.push(this.draw('market', station, null, n, v.nowMs));
    for (const c of contactsFor(v.standing)) if (c.station === station) out.push(this.draw('contact', station, c, 0, v.nowMs));
    return out.filter((o): o is ShadyOffer => o !== null);
  }

  /** the offer of one place in this window: drawn when it is first looked at, and kept until the window ends */
  private draw(source: Source, station: string, contact: ContactDef | null, n: number, nowMs: number): ShadyOffer | null {
    const window = Math.floor(nowMs / UNDERWORLD.windowMs), slot = `${source}:${contact?.id ?? station}:${n}:${window}`;
    const was = this.slots.get(slot);
    if (was !== undefined) return was;
    const rng = new Rng(this.entropy() >>> 0 || 1);
    if (source === 'board' && rng.next() >= UNDERWORLD.boardChance) { this.slots.set(slot, null); return null; }
    // loaded here, except from a contact, who names another dock; and bound for a colony that buys what is made there,
    // so that the papers read like any other load's
    const from = source === 'contact' ? rng.pick(COLONIES.filter((c) => c.station !== station)) : COLONIES.find((c) => c.station === station)!;
    const to = rng.pick(COLONIES.filter((c) => c.needs.includes(from.exports) && c.station !== from.station && c.station !== station));
    // the first black market offer and the first contact's are always within a new driver's class
    const cls = (source === 'market' && n === 0) || contact?.id === UNDERWORLD.contacts[0].id ? 0 : rng.int(2);
    // a short load needs room below it for a figure its trailer could honestly carry, or the papers would give it away (#67)
    const least = lotMin(cls) + (source === 'board' ? 1 : 0), qty = least + rng.int(lotMax(cls) - least + 1);
    const p = this.freight.price(from.station, to.station, cls), t = UNDERWORLD.terms[source];
    const pay = round5(p.base * t.pay);
    const goods: Goods = source === 'board' ? 'diverted' : 'contraband', name = cargoLabel(from.exports, 1).split(' ')[0];
    const illicit: Illicit = {
      source, goods, risk: t.risk, contact: contact?.id ?? null,
      truth: { label: goods === 'diverted' ? name : rng.pick(UNDERWORLD.contraband), qty },
      declared: { label: name, qty: goods === 'diverted' ? lotMin(cls) + rng.int(qty - lotMin(cls)) : qty },
      manifest: goods === 'diverted' ? 'short' : 'forged', compartment: source === 'contact',
      gain: t.gain, lose: t.lose, cancel: UNDERWORLD.cancel,
    };
    const offer: ShadyOffer = {
      id: this.freight.newId(), from: from.station, to: to.station, commodity: from.exports, qty, cls, ...p, pay, base: pay, urgency: 0,
      issuedMs: window * UNDERWORLD.windowMs, expiresMs: (window + 1) * UNDERWORLD.windowMs, illicit, station,
    };
    this.slots.set(slot, offer);
    return offer;
  }

  private expire(nowMs: number) {
    const window = Math.floor(nowMs / UNDERWORLD.windowMs);
    for (const k of this.slots.keys()) if (Number(k.slice(k.lastIndexOf(':') + 1)) < window) this.slots.delete(k);
  }

  /**
   * Whether the goods are there to be taken. A diverted load comes off a shelf legal drivers load from, so it may only
   * be taken if any one legal load on offer there could still be filled afterwards, and never fewer than two starter loads.
   */
  private fillable(o: ShadyOffer): boolean {
    if (o.illicit.goods === 'contraband') return true;
    const legal = this.freight.offersFrom(o.from).reduce((n, x) => Math.max(n, x.qty), FREIGHT.starters * lotMax(0));
    return this.freight.economy.stock(o.from, o.commodity).spare - o.qty >= legal;
  }

  private quote(o: ShadyOffer, at: string, rank: number): Job {
    const { commodity, ...job } = this.freight.quote(o, at, rank), x = o.illicit;
    // contraband is not a commodity: nothing that reads the colony market may take it for one
    return { ...job, ...(x.goods === 'diverted' && { commodity }), cargo: `${x.truth.label} ×${x.truth.qty}`, illegal: illicitView(x) };
  }

  /** what a driver of this standing, docked at `station`, could take under this id: null for anything they were not shown */
  private find(id: string, station: string, v: ShadyViewer): [string, ShadyOffer] | null {
    for (const [slot, o] of this.slots) {
      if (o?.id !== id || o.station !== station || o.expiresMs <= v.nowMs) continue;
      const c = UNDERWORLD.contacts.find((x) => x.id === o.illicit.contact);
      return c && v.standing < c.standing ? null : [slot, o];
    }
    return null;
  }

  /** take an illegal offer: it becomes an ordinary freight contract with its private part, or null and nothing changes */
  accept(id: string, holder: string, at: string, v: ShadyViewer): Contract | null {
    const hit = this.find(id, at, v);
    if (!hit || !this.fillable(hit[1])) return null;
    const c = this.freight.open(hit[1], holder, at, v.nowMs, hit[1].illicit);
    if (c) this.slots.set(hit[0], null);
    return c;
  }

  /**
   * Contracts the kept world still shows as offers (taken after the checkpoint, #49): nobody may take them again. A
   * diverted load delivered since then leaves its depot now, as it did the first time.
   *
   * `adopted` are the contracts the kept world did not know at all. If the offer one came from is not kept either (it was
   * first looked at after the checkpoint), its place is closed for the window, or it would be filled a second time.
   */
  reconcile(taken: readonly string[], settled: readonly { id: string; status: string }[], adopted: readonly Contract[] = []) {
    const kept = new Set([...this.slots.values()].map((o) => o?.id));
    for (const c of adopted) {
      const x = c.illicit;
      if (!x || kept.has(c.id)) continue;
      const window = Math.floor(c.acceptedMs / UNDERWORLD.windowMs);
      // which of a black market's offers it was is not known: only the later ones can be above the first class
      const places = x.source === 'market' ? [...Array(UNDERWORLD.siteOffers).keys()].sort((a, b) => (c.cls > 0 ? b - a : a - b)) : [0];
      const slot = places.map((n) => `${x.source}:${x.contact ?? c.from}:${n}:${window}`).find((k) => !this.slots.has(k));
      if (slot) this.slots.set(slot, null);
    }
    for (const [slot, o] of this.slots) {
      if (!o) continue;
      const done = settled.find((s) => s.id === o.id);
      if (!done && !taken.includes(o.id)) continue;
      this.slots.set(slot, null);
      const eco = this.freight.economy;
      if (done?.status === 'delivered' && o.illicit.goods === 'diverted' && eco.reserve(o.from, o.commodity, o.qty)) eco.divert(o.from, o.commodity, o.qty);
    }
  }

  checkpoint(): UnderworldCheckpoint { return { v: UNDERWORLD_VERSION, slots: [...this.slots].map(([slot, offer]) => ({ slot, offer })) }; }
  restore(data: unknown): void {
    const d = data as Partial<UnderworldCheckpoint> | null;
    this.slots.clear();
    // a list this build cannot read costs only what was on offer: new offers are drawn
    if (!d || d.v !== UNDERWORLD_VERSION || !Array.isArray(d.slots)) return;
    for (const s of d.slots) if (s && typeof s.slot === 'string') this.slots.set(s.slot, s.offer && typeof s.offer.id === 'string' && s.offer.illicit ? { ...s.offer } : null);
  }
}
