/**
 * Illegal work through the authority (#63): what its own driver is sent and what everyone else is not, taking it on
 * purpose, standing, confiscation, and settling once across reconnects and restarts. The offers and the books are
 * tested in src/underworld.test.ts; the database side in server/test/underworld.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { COLONIES } from '../colonies';
import { cargoLabel } from '../freight';
import { Rng } from '../sim/rng';
import type { Job } from '../sim/rules';
import { STEP } from '../sim/sim';
import { declarationOf, UNDERWORLD } from '../underworld';
import { Authority, type AuthorityOptions } from './authority';
import type { Checkpoint, Outcome } from './lifecycle';
import { parseClientMessage, type EvWire, type ServerMsg, type Snap } from './protocol';

// several of these drive whole worlds, which a busy machine can take more than the usual five seconds over
vi.setConfig({ testTimeout: 60_000 });

/** illegal offers are drawn from secure random numbers; most tests here want the same ones each time */
const entropy = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 2 ** 32); };
const world = (o: AuthorityOptions = {}) => new Authority({ seed: 11, roadworks: false, populate: false, hauliers: 0, graceSeconds: 1, underworldEntropy: entropy(o.seed ?? 11), ...o });
const run = (a: Authority, seconds: number, each?: () => boolean | void) => { for (let i = 0; i < Math.round(seconds / STEP); i++) { a.step(); if (each?.()) return true; } return false; };
const seqs = new WeakMap<object, number>();
/** one control from `key`; the refusal it got, or null */
function send(a: Authority, key: string, c: object): string | null {
  const seat = a.seat(key)!, seq = Math.max(seqs.get(seat) ?? 0, seat.lastSeq) + 1;
  seqs.set(seat, seq); seat.ready = true;
  a.outbox(key, false);
  expect(a.receive(key, JSON.stringify({ t: 'in', seq, tick: a.tick, a: c })).ok).toBe(true);
  a.step(); a.step();
  const no = a.outbox(key, false).find((m) => m.t === 'refused');
  return no && no.t === 'refused' ? no.why! : null;
}
const shady = (a: Authority, key: string, source?: string) => a.seat(key)!.shady.filter((j) => !source || j.illegal!.source === source);
const take = (a: Authority, key: string, job: Job) => send(a, key, { k: 'accept', job: job.id, illegal: true });
/** put the rig on the last stretch before its next dock and let it drive in */
function dockAt(a: Authority, key: string, station: string) {
  const d = a.seat(key)!.driver, st = a.sim.net.byId[station];
  Object.assign(d.veh, { seg: st.arr[0], s: a.sim.dockS.get(st.arr[0])! - 5, v: 1, pend: null }); d.pstate = 'docking';
}
const kept = (a: Authority) => JSON.parse(JSON.stringify(a.checkpoint())) as Checkpoint;
/** a world and a driver at a colony with marked board work in the first window */
function diverted(o: AuthorityOptions = {}) {
  for (let seed = 1; seed < 40; seed++) for (const { station } of COLONIES) {
    const a = world({ seed, ...o });
    a.connect('a1', { name: 'ada', station });
    const job = shady(a, 'a1', 'board').find((j) => !j.locked);
    if (job) return { a, job, seed, station };
  }
  throw new Error('no board work');
}

describe('what a driver is offered', () => {
  it('is on a list apart from the legal rows, marked with its risk, pay and conditions', () => {
    const a = world(), w = a.connect('a1', { name: 'ada', station: 'harbor' });
    const board = w.snap.ev.find((e): e is Extract<EvWire, { kind: 'board' }> => e.kind === 'board')!;
    const illegal = board.illegal as Job[];
    expect(illegal.length).toBeGreaterThanOrEqual(UNDERWORLD.siteOffers);
    for (const j of illegal) expect(j.illegal).toMatchObject({ risk: expect.any(Number), gain: expect.any(Number), lose: expect.any(Number), cancel: 1, truth: { qty: j.qty }, manifest: expect.any(String) });
    expect((board.jobs as Job[]).length).toBeGreaterThan(0);
    for (const j of board.jobs as Job[]) expect('illegal' in j).toBe(false);
    expect(w.snap.me.underworld).toEqual({ standing: 0, contacts: [] });
  });

  it('must be asked for as illegal: neither list answers for the other', () => {
    const a = world(); a.connect('a1', { name: 'ada', station: 'harbor' });
    const bad = shady(a, 'a1', 'market').find((j) => !j.locked)!, good = a.seat('a1')!.offered!.find((j) => !j.locked)!;
    const unknown = send(a, 'a1', { k: 'accept', job: 'c_00000000-0000-4000-8000-000000000000' });
    expect(unknown).toBeTruthy();
    expect(send(a, 'a1', { k: 'accept', job: bad.id })).toBe(unknown);
    expect(send(a, 'a1', { k: 'accept', job: good.id, illegal: true })).toBe(unknown);
    expect(a.freight.active()).toEqual([]);
    expect(take(a, 'a1', bad)).toBeNull();
    expect(a.freight.contractOf('a1')!.illicit!.source).toBe('market');
    const p = (x: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 0, a: { k: 'accept', job: good.id, ...x } })).ok;
    expect([p({}), p({ illegal: true }), p({ illegal: false }), p({ illegal: 'yes' }), p({ standing: 99 })]).toEqual([true, true, false, false, false]);
  });

  it('answers a guess at a hidden contact as it answers an unknown id, and tells nobody they exist', () => {
    const c = UNDERWORLD.contacts[0], a = world();
    a.connect('a1', { name: 'ada', station: c.station, underworld: c.standing });
    const met = shady(a, 'a1', 'contact')[0], w = a.connect('a2', { name: 'bob', station: c.station, underworld: c.standing - 1 });
    expect(met.illegal!.contact).toBe(c.id);
    const text = JSON.stringify(w);
    for (const k of UNDERWORLD.contacts) { expect(text).not.toContain(k.name); expect(text).not.toContain(`"${k.id}"`); }
    expect(take(a, 'a2', met)).toBe(take(a, 'a2', { ...met, id: 'c_00000000-0000-4000-8000-000000000000' }));
    expect(a.freight.contractOf('a2')).toBeNull();
    expect(take(a, 'a1', met)).toBeNull();
  });

  it('changes nothing for a driver who never takes any: the same legal rows, market and prices with the feature on or off', () => {
    const plain = (x: unknown) => JSON.stringify(x, (k, v) => (k === 'id' || k === 'illegal' ? undefined : v));
    for (const station of ['harbor', 'terra']) {
      const [on, off] = [true, false].map((underworld) => {
        const a = world({ underworld, hauliers: 8 }), seen: string[] = [];
        a.connect('a1', { name: 'ada', station }); a.connect('a2', { name: 'bob', station: 'jove' });
        for (const k of ['a1', 'a2']) a.seat(k)!.ready = true;
        const look = () => { for (const k of ['a1', 'a2']) seen.push(plain([a.seat(k)!.offered, a.outbox(k, true).map((m) => (m as Snap).market)])); };
        look();
        for (let i = 0; i < 5; i++) { run(a, 6); look(); }
        return { a, seen };
      });
      expect(shady(on.a, 'a1').length + shady(on.a, 'a2').length).toBeGreaterThan(0);
      expect(off.a.seat('a1')!.shady).toEqual([]);
      expect(on.seen).toEqual(off.seen);
      expect(on.a.economy.checkpoint()).toEqual(off.a.economy.checkpoint());
    }
  }, 60_000);
});

describe('what everyone else is sent', () => {
  /** a driver takes a load and drives all of it past another; every byte the other is sent, and the public records of the rig */
  function journey(a: Authority, accept: () => string | null) {
    const at = a.seat('a1')!.driver.station!.id, first = a.connect('a2', { name: 'bob', station: at });
    const sent: ServerMsg[] = [], rigs: Record<string, unknown>[] = [];
    const watch = () => { a.seat('a2')!.ready = true; for (const m of a.outbox('a2', a.snapshotDue())) { sent.push(JSON.parse(JSON.stringify(m)) as ServerMsg); if (m.t === 'snap') for (const r of m.rigs) rigs.push(r as unknown as Record<string, unknown>); } };
    watch();
    expect(accept()).toBeNull();
    const c = { ...a.freight.contractOf('a1')! };
    a.seat('a1')!.driver.setSpeed(3);
    run(a, 25, watch as () => void);
    dockAt(a, 'a1', c.to);
    a.disconnect('a2', true); a.connect('a2', { name: 'bob', station: c.to }); // a fresh welcome with the load on the road
    sent.push(JSON.parse(JSON.stringify(a.welcome(a.seat('a2')!))) as ServerMsg);
    run(a, 12, watch as () => void);
    expect(a.freight.contract(c.id)!.status).toBe('delivered');
    return { first: JSON.parse(JSON.stringify(first)) as ServerMsg, sent, rigs, c, at };
  }
  /** every field path in a set of messages, array indices apart */
  const shape = (x: unknown, at = '', out = new Set<string>()): Set<string> => {
    if (Array.isArray(x)) for (const v of x) shape(v, `${at}[]`, out);
    else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) shape(v, `${at}.${k}`, out);
    else out.add(`${at}:${x === null ? 'null' : typeof x}`);
    return out;
  };

  it('says nothing of an illegal load in any byte, and shows the same rig as a legal one', () => {
    const { a, job, seed, station } = diverted();
    const bad = journey(a, () => take(a, 'a1', job));
    const b = world({ seed }); b.connect('a1', { name: 'ada', station });
    // the same run with a legal load of the same class
    const o = b.freight.commission(station, job.to, job.qty!, b.worldMs())!;
    b.seat('a1')!.offered = [b.freight.quote(o, station, 0)];
    const good = journey(b, () => send(b, 'a1', { k: 'accept', job: o.id }));
    expect(bad.c.to).toBe(good.c.to);
    expect(bad.rigs.length).toBeGreaterThan(20);
    expect(bad.rigs.some((r) => (r.trailers as number[]).length > 0)).toBe(true);
    expect([...shape(bad.rigs)].sort()).toEqual([...shape(good.rigs)].sort());
    const kinds = (r: Record<string, unknown>[]) => [...new Set(r.map((x) => JSON.stringify([x.name, x.trailers, x.patrol])))];
    expect(kinds(bad.rigs)).toEqual(kinds(good.rigs));
    // a witness: docked where it was taken, the bystander was offered the job too (docs/underworld.md), and is then sent
    // the same rows without it. Those rows are all they are told of illegal work, and none says who took the job
    type Shown = { station: string; illegal: Job[] };
    const boards = (ms: ServerMsg[]): Shown[] => ms.flatMap((m) => (m.t === 'welcome' ? m.snap.ev : m.t === 'snap' ? m.ev : [])).flatMap((e) => (e.kind === 'board' ? [{ station: e.station, illegal: (e.illegal ?? []) as Job[] }] : []));
    const was = boards([bad.first])[0].illegal, later = boards(bad.sent).filter((b) => b.station === bad.at);
    expect(was.map((j) => j.id)).toContain(bad.c.id);
    expect(later.length).toBeGreaterThan(0);
    for (const b of later) expect(b.illegal).toEqual(was.filter((j) => j.id !== bad.c.id));
    for (const row of [...was, ...boards(bad.sent).flatMap((b) => b.illegal)]) expect(JSON.stringify({ ...row, id: '' })).not.toMatch(/ada|"a1"|holder/); // (a random id can spell a name: one held 'adae')
    // once it is taken nothing at all names the contract, those rows included
    expect(JSON.stringify(bad.sent)).not.toContain(bad.c.id);
    // and outside those rows nothing names the load, its papers or that there is any illegal work
    const mine = (m: ServerMsg) => {
      const c = JSON.parse(JSON.stringify(m)), snap = c.t === 'welcome' ? c.snap : c;
      for (const e of snap.ev ?? []) if (e.kind === 'board') delete e.illegal;
      return JSON.stringify(c);
    };
    const text = bad.sent.map(mine).join('\n'), x = bad.c.illicit!;
    for (const w of [bad.c.id, 'illicit', 'illegal', 'diverted', 'contraband', 'manifest', 'declared', 'compartment', `"${x.truth.label} ×${x.truth.qty}"`]) expect(text, w).not.toContain(w);
    // the holder's id never leaves with anything of theirs either
    for (const m of bad.sent) if (m.t === 'snap') expect(JSON.stringify([m.rigs, m.vehs, m.meta, m.incs])).not.toMatch(/c_[0-9a-f]{8}/);
    const legal = shape(good.sent.map((m) => JSON.parse(mine(m))));
    expect([...shape(bad.sent.map((m) => JSON.parse(mine(m))))].filter((p) => !legal.has(p) && !/^\[\]\.(snap\.)?(me|ev)/.test(p))).toEqual([]); // `me` and `ev` are the bystander's own
  }, 60_000);

  it('lets contraband leave no mark on the public market', () => {
    const a = world(); a.connect('a1', { name: 'ada', station: 'harbor' }); a.connect('a2', { name: 'bob', station: 'harbor' });
    const stocks = () => a.economy.checkpoint().slots, was = JSON.stringify(stocks());
    const job = shady(a, 'a1', 'market').find((j) => !j.locked)!;
    expect(take(a, 'a1', job)).toBeNull();
    expect(JSON.stringify(stocks())).toBe(was);
    a.seat('a2')!.marketV = 0; // sent again in full
    expect(JSON.stringify(a.welcome(a.seat('a2')!).snap.market)).not.toContain(job.id);
    const c = a.freight.contractOf('a1')!, col = COLONIES.find((k) => k.station === c.from)!;
    expect(declarationOf(c).cargo).toBe(cargoLabel(col.exports, c.qty));
  });
});

describe('how offers are drawn', () => {
  it('cannot be worked out from the seed every client is told', () => {
    const plain = (rows: Job[]) => JSON.stringify(rows, (k, v) => (k === 'id' ? undefined : v));
    const all = (a: Authority) => COLONIES.map((c) => plain(a.underworld!.board(c.station, { rank: 9, standing: 99, nowMs: 0 })));
    const real = world({ underworldEntropy: undefined }), told = (real.connect('a1', { name: 'ada', station: 'jove' })).seed;
    const guess = world({ seed: told, underworldEntropy: undefined });
    guess.connect('a1', { name: 'eve', station: 'jove' });
    expect(all(guess)).not.toEqual(all(real));
    for (const at of UNDERWORLD.sites) { const i = COLONIES.findIndex((c) => c.station === at); expect(all(guess)[i]).not.toBe(all(real)[i]); }
    // the legal market is the seed's, as it was
    expect(plain(guess.seat('a1')!.offered!)).toBe(plain(real.seat('a1')!.offered!));
  });
});

describe('standing', () => {
  it('rises with a delivery, in the event that pays for it, apart from legal rank and pay earned', () => {
    const { a, job } = diverted();
    a.drainOutcomes();
    expect(take(a, 'a1', job)).toBeNull();
    const seat = a.seat('a1')!, earned = seat.driver.st.earned, money = seat.driver.st.money, id = seat.contractId!;
    dockAt(a, 'a1', job.to);
    expect(run(a, 10, () => seat.driver.st.deliveries > 0)).toBe(true);
    const out = a.drainOutcomes();
    expect(out.find((o) => o.t === 'accept')).toMatchObject({ contract: { id, illegal: true, cargo: job.illegal!.truth.label, quantity: job.qty } });
    const paid = out.filter((o) => o.t === 'money' && o.reason === 'delivery') as Extract<Outcome, { t: 'money' }>[];
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ eventId: `contract:${id}:delivered`, contractId: id, standing: job.illegal!.gain, seat: { underworld: job.illegal!.gain } });
    expect(seat.driver.st.money - money).toBe(paid[0].amount);
    expect(paid[0].amount).toBeGreaterThanOrEqual(job.pay);
    expect(seat.driver.st.earned).toBe(earned);
    seat.ready = true;
    expect(a.snapshot(seat).me.underworld).toEqual({ standing: job.illegal!.gain, contacts: [] });
    expect(a.snapshot(seat).me.underworld).toBeUndefined(); // only when it changes
    // the board it opened: nothing about any colony's stock
    expect(seat.boardResult).not.toHaveProperty('landed');
  });

  it('opens a contact at the delivery that reaches what they ask', () => {
    const c = UNDERWORLD.contacts[0], a = world();
    const w = a.connect('a1', { name: 'ada', station: 'harbor', underworld: c.standing - 1 });
    const seat = a.seat('a1')!;
    expect(w.snap.me.underworld!.contacts).toEqual([]);
    const job = shady(a, 'a1', 'market').find((j) => !j.locked)!;
    expect(take(a, 'a1', job)).toBeNull();
    dockAt(a, 'a1', job.to);
    expect(run(a, 10, () => seat.driver.st.deliveries > 0)).toBe(true);
    expect(a.snapshot(seat).me.underworld).toEqual({ standing: c.standing - 1 + job.illegal!.gain, contacts: [{ id: c.id, name: c.name, station: c.station }] });
  });

  it('falls when a job fails, a little when it is given up before loading, and never below nothing', () => {
    const start = (standing: number) => { const c = UNDERWORLD.contacts[0], a = world(); a.connect('a1', { name: 'ada', station: c.station, underworld: standing }); return a; };
    // a contact's load waits at another dock, so it can be given up before it is aboard
    let a = start(20), job = shady(a, 'a1', 'contact')[0];
    expect(take(a, 'a1', job)).toBeNull();
    expect(a.freight.contractOf('a1')!.status).toBe('accepted');
    a.drainOutcomes();
    expect(send(a, 'a1', { k: 'cancel' })).toBeNull();
    expect(a.drainOutcomes()).toEqual([expect.objectContaining({ t: 'contract', to: 'cancelled', standing: -1 })]);
    expect(a.seat('a1')!.standing).toBe(19);
    // picked up, then given up: the load is lost and so is the driver's name
    a = start(20); job = shady(a, 'a1', 'contact')[0];
    expect(take(a, 'a1', job)).toBeNull();
    dockAt(a, 'a1', job.from);
    expect(run(a, 10, () => a.freight.contractOf('a1')!.status === 'loaded')).toBe(true);
    run(a, 4); a.drainOutcomes();
    expect(send(a, 'a1', { k: 'cancel' })).toBeNull();
    expect(a.drainOutcomes().filter((o) => o.t === 'contract')).toEqual([expect.objectContaining({ to: 'failed', reason: 'lost', standing: -job.illegal!.lose })]);
    // timed out while the world was quiet
    a = start(0); job = shady(a, 'a1', 'board')[0] ?? shady(a, 'a1')[0];
    const d = diverted(); d.a.seat('a1')!.standing = 2; expect(take(d.a, 'a1', d.job)).toBeNull();
    d.a.disconnect('a1', true); d.a.drainOutcomes(); d.a.quietStep(3_600_000);
    expect(d.a.drainOutcomes()).toEqual([expect.objectContaining({ to: 'failed', reason: 'timeout', standing: -2 })]);
    expect(d.a.seat('a1')!.standing).toBe(0);
  });

  it('is untouched by legal work', () => {
    const a = world(); a.connect('a1', { name: 'ada', station: 'harbor', underworld: 7 });
    const seat = a.seat('a1')!, job = seat.offered!.find((j) => !j.locked && !j.remote)!;
    a.drainOutcomes();
    expect(send(a, 'a1', { k: 'accept', job: job.id })).toBeNull();
    dockAt(a, 'a1', job.to);
    expect(run(a, 10, () => seat.driver.st.deliveries > 0)).toBe(true);
    expect(seat.standing).toBe(7);
    expect(seat.driver.st.earned).toBeGreaterThan(0);
    for (const o of a.drainOutcomes()) { expect(o).not.toHaveProperty('standing'); if (o.t === 'accept') expect(o.contract).not.toHaveProperty('illegal'); }
  });
});

describe('confiscation', () => {
  it('ends the contract unpaid, once, and leaves the driver free to work', () => {
    const { a, job } = diverted(), seat = a.seat('a1')!;
    expect(a.confiscate('a1')).toBeNull();
    expect(take(a, 'a1', job)).toBeNull();
    seat.standing = 10; a.drainOutcomes();
    const id = seat.contractId!, money = seat.driver.st.money, books = JSON.stringify(a.economy.checkpoint());
    expect(a.confiscate('a1')).toEqual({ contractId: id, load: job.illegal!.truth, fine: 0 });
    expect(a.confiscate('a1')).toBeNull();
    expect(a.confiscate('nobody')).toBeNull();
    expect(a.drainOutcomes()).toEqual([expect.objectContaining({ t: 'contract', eventId: `contract:${id}:failed`, reason: 'confiscated', standing: -job.illegal!.lose })]);
    expect(a.freight.contract(id)).toMatchObject({ status: 'failed', reason: 'confiscated' });
    expect(JSON.stringify(a.economy.checkpoint())).toBe(books); // it left the books when it was loaded
    expect(seat.driver.st.job).toBeNull(); expect(seat.driver.veh.trailers).toEqual([]);
    // arriving afterwards pays nothing and opens the board
    dockAt(a, 'a1', job.to); run(a, 10, () => seat.driver.st.mode === 'board');
    expect(seat.driver.st.money).toBe(money); expect(seat.driver.st.deliveries).toBe(0);
    expect(seat.offered!.length).toBeGreaterThan(0);
  });

  it('comes to nothing for a legal load, one not yet collected, or one already delivered', () => {
    const a = world(); a.connect('a1', { name: 'ada', station: 'harbor' });
    const legal = a.seat('a1')!.offered!.find((j) => !j.locked && !j.remote)!;
    expect(send(a, 'a1', { k: 'accept', job: legal.id })).toBeNull();
    expect(a.confiscate('a1')).toBeNull();
    const c = UNDERWORLD.contacts[0], b = world(); b.connect('a1', { name: 'ada', station: c.station, underworld: 20 });
    expect(take(b, 'a1', shady(b, 'a1', 'contact')[0])).toBeNull();
    expect(b.confiscate('a1')).toBeNull();
    const d = diverted(); expect(take(d.a, 'a1', d.job)).toBeNull(); dockAt(d.a, 'a1', d.job.to);
    expect(run(d.a, 10, () => d.a.seat('a1')!.driver.st.deliveries > 0)).toBe(true);
    expect(d.a.confiscate('a1')).toBeNull();
    expect(d.a.drainOutcomes().filter((o) => o.eventId.startsWith('contract:')).map((o) => o.eventId.split(':')[2])).toEqual(['accepted', 'delivered']);
  });
});

describe('reconnecting and restarting with a load aboard', () => {
  it('keeps the load, its papers and the standing, and settles once', () => {
    const { a, job, seed } = diverted(), before = kept(a);
    a.seat('a1')!.standing = 5;
    expect(take(a, 'a1', job)).toBeNull();
    const id = a.seat('a1')!.contractId!, gone = a.economy.totals().diverted;
    a.disconnect('a1');
    const back = a.connect('a1', { name: 'ada', underworld: 0 }); // a stale career reading does not overrule the seat
    expect((back.snap.me.st.job as Job).illegal).toEqual(job.illegal);
    expect(back.snap.me.underworld!.standing).toBe(5);
    a.disconnect('a1', true);
    // the server is lost: once with the world kept since, once with it kept before the job was taken
    const later = kept(a);
    for (const cp of [later, { ...before, tick: later.tick, seats: later.seats }]) {
      const b = world({ seed }); b.restore(cp, later.tick);
      expect(b.freight.contractOf('a1')).toMatchObject({ id, status: 'loaded', backed: true, illicit: { source: 'board', truth: job.illegal!.truth, declared: job.illegal!.declared } });
      expect(b.economy.totals().diverted).toBe(gone);
      expect(b.economy.checkpoint().slots).toEqual(a.economy.checkpoint().slots);
      const w = b.connect('a1', { name: 'ada', underworld: 0 });
      expect((w.snap.me.st.job as Job).illegal).toEqual(job.illegal);
      expect(b.seat('a1')!.standing).toBe(5);
      // the offer is not there to be taken again
      b.connect('a2', { name: 'bob', station: job.from });
      expect(shady(b, 'a2').some((j) => j.id === id)).toBe(false);
      dockAt(b, 'a1', job.to);
      expect(run(b, 10, () => b.seat('a1')!.driver.st.deliveries > 0)).toBe(true);
      run(b, 3);
      expect(b.drainOutcomes().filter((o) => o.eventId === `contract:${id}:delivered`)).toEqual([expect.objectContaining({ standing: job.illegal!.gain })]);
      expect(b.seat('a1')!.standing).toBe(5 + job.illegal!.gain);
      expect(b.economy.totals().diverted).toBe(gone);
    }
  });

  it('does not offer a carried job again when neither it nor its offer was kept', () => {
    const c = UNDERWORLD.contacts[0];
    for (const source of ['board', 'market', 'contact'] as const) for (const pick of source === 'market' ? [0, 1] : [0]) {
      const d = source === 'board' ? diverted() : null, seed = d?.seed ?? 11, at = d?.station ?? (source === 'market' ? 'harbor' : c.station);
      const fresh = kept(world({ seed })); // kept before anyone looked at a board
      const a = world({ seed }); a.connect('a1', { name: 'ada', station: at, underworld: 20 });
      a.seat('a1')!.driver.st.earned = 1e6; run(a, 5); // of a rank for either of a black market's offers
      const job = shady(a, 'a1', source)[pick];
      expect(take(a, 'a1', job)).toBeNull();
      a.disconnect('a1', true);
      const late = kept(a), b = world({ seed, underworldEntropy: entropy(99) });
      b.restore({ ...fresh, tick: late.tick, seats: late.seats }, late.tick);
      expect(b.freight.contractOf('a1')!.id).toBe(job.id);
      b.connect('a2', { name: 'bob', station: at, underworld: 20 });
      expect(shady(b, 'a2', source)).toHaveLength(source === 'market' ? UNDERWORLD.siteOffers - 1 : 0);
      expect(b.economy.totals().diverted).toBe(source === 'board' ? job.qty! * 1000 : 0);
      // the next window is as any other
      const next = b.underworld!.board(at, { rank: 9, standing: 20, nowMs: b.worldMs() + UNDERWORLD.windowMs }).filter((j) => j.illegal!.source === source);
      if (source !== 'board') expect(next).toHaveLength(source === 'market' ? UNDERWORLD.siteOffers : 1);
    }
  });

  it('loads a world and a seat kept before there was illegal work', () => {
    const a = world(); a.connect('a1', { name: 'ada', station: 'harbor' });
    const job = a.seat('a1')!.offered!.find((j) => !j.locked && !j.remote)!;
    expect(send(a, 'a1', { k: 'accept', job: job.id })).toBeNull();
    a.disconnect('a1', true);
    const old = kept(a) as Checkpoint & { systems: Record<string, unknown> };
    delete old.systems.underworld; delete (old.systems.colonies as Record<string, unknown>).diverted;
    for (const s of old.seats) delete s.underworld;
    const b = world(); b.restore(old);
    expect(b.freight.active()).toEqual(a.freight.active());
    expect(b.economy.totals()).toEqual(a.economy.totals());
    expect(b.connect('a1', { name: 'ada', underworld: 12 }).snap.me.underworld!.standing).toBe(12);
    b.connect('a2', { name: 'bob', station: 'harbor' });
    expect(shady(b, 'a2', 'market')).toHaveLength(UNDERWORLD.siteOffers);
  });
});
