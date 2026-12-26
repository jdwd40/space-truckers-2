/**
 * Freight contracts through the authority (#57): boards, the last-unit race between two drivers, remote pickup and
 * loading, cancellation before and after loading, the clock running out while a driver is away, delivery settling
 * stock, demand and wallet once, repeat boards after a reconnect, and the books after a restart from an older
 * checkpoint than the seats.
 */
import { describe, expect, it } from 'vitest';
import { STEP } from '../sim/sim';
import type { Job } from '../sim/rules';
import { FREIGHT } from '../freight';
import { Authority, BOARD_REFRESH_TICKS } from './authority';
import { LocalNet } from './link';
import { netBot } from './netbot';
import { boardStillWanted } from '../boardgate';
import type { NetClient } from './client';
import type { Outcome, SeatState } from './lifecycle';
import type { EvWire } from './protocol';

const run = (a: Authority, seconds: number, each?: () => void) => { for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) { each?.(); a.step(); } };
const frame = (a: Authority, seq: number, action: object) => JSON.stringify({ t: 'in', seq, tick: a.tick, a: action });
/** what the world holds less what it made plus what it used, in thousandths: constant but for units written off */
function units(a: Authority): number {
  const t = a.economy.totals();
  return t.held - t.made + t.used;
}
const K = 1000;
const boards = (ev: EvWire[]) => ev.filter((e): e is Extract<EvWire, { kind: 'board' }> => e.kind === 'board');
const drive = (net: LocalNet, clients: NetClient[], seconds: number, toward?: string, stop?: () => boolean) => {
  const bots = clients.map(() => netBot(toward));
  net.run(seconds, 1 / 60, () => { clients.forEach((c, i) => bots[i](c, c.driver.drain())); return stop?.(); });
};

describe('the job board', () => {
  it('is the market\'s: the same offers to every driver at the station, the same again after a reconnect, and a stale one is refused with a refresh', () => {
    const a = new Authority({ seed: 11, populate: false });
    const w1 = a.connect('a1', { name: 'ada', station: 'terra' }), w2 = a.connect('a2', { name: 'bo', station: 'terra' });
    const b1 = boards(w1.snap.ev)[0], b2 = boards(w2.snap.ev)[0];
    expect(b1.jobs.length).toBe(3);
    const ids = (b: typeof b1) => (b.jobs as Job[]).map((j) => j.id).sort();
    expect(ids(b1)).toEqual(ids(b2));
    // two newcomers start on different starter rows, so they need not race for one load
    expect((b1.jobs as Job[])[0].id).not.toBe((b2.jobs as Job[])[0].id);
    for (const j of b1.jobs as Job[]) { expect(j.from).toBe('terra'); expect(j.commodity).toBe('food'); expect(j.qty).toBeGreaterThan(0); }
    // away and back: the board shows the same offers
    a.disconnect('a1');
    const w1b = a.connect('a1', { name: 'ada', station: 'terra' });
    expect((boards(w1b.snap.ev)[0].jobs as Job[]).map((j) => j.id)).toEqual((b1.jobs as Job[]).map((j) => j.id));
    expect(boards(w1b.snap.ev)[0].jobs.length).toBe(3);
    // an offer that is not on the board, or no longer open, is refused and the board comes again
    expect(a.receive('a1', frame(a, 1, { k: 'accept', job: 'c_00000000-0000-4000-8000-000000000000' })).ok).toBe(true);
    a.step();
    const out1 = a.outbox('a1', true);
    expect(out1.some((m) => m.t === 'refused' && m.code === 'illegal')).toBe(true);
    expect(a.seat('a1')!.driver.st.job).toBeNull();
  });

  it('is sent again to a driver standing at it when its rows change, an emptied board included, and not while they stay the same', () => {
    const a = new Authority({ seed: 11, populate: false });
    const w1 = a.connect('a1', { name: 'ada', station: 'terra' });
    a.connect('a2', { name: 'bob', station: 'terra' });
    a.seat('a1')!.ready = true; // ada's client has the welcome: snapshots flow
    a.outbox('a1', true);
    const first = boards(w1.snap.ev)[0].jobs as Job[];
    // nothing changes: no board is re-sent however long ada looks at it
    run(a, 12);
    const quiet = a.outbox('a1', true).flatMap((m) => (m.t === 'snap' ? boards(m.ev) : []));
    expect(quiet).toEqual([]);
    expect(a.outbox('a1', true).some((m) => m.t === 'snap')).toBe(true);
    // bob takes a load ada's board shows: within the refresh interval her board comes again without it
    const taken = first.find((j) => !j.locked)!;
    expect(a.receive('a2', frame(a, 1, { k: 'accept', job: taken.id })).ok).toBe(true);
    run(a, (BOARD_REFRESH_TICKS + 2) * STEP);
    const again = a.outbox('a1', true).flatMap((m) => (m.t === 'snap' ? boards(m.ev) : []));
    expect(again.length).toBe(1);
    expect((again[0].jobs as Job[]).some((j) => j.id === taken.id)).toBe(false);
    expect((again[0].jobs as Job[]).some((j) => !j.locked)).toBe(true);
    expect(a.seat('a1')!.offered!.map((j) => j.id)).toEqual((again[0].jobs as Job[]).map((j) => j.id));
    // and the refreshed row can be accepted
    const next = (again[0].jobs as Job[]).find((j) => !j.locked)!;
    expect(a.receive('a1', frame(a, 1, { k: 'accept', job: next.id })).ok).toBe(true);
    a.step();
    expect(a.seat('a1')!.driver.st.job?.id).toBe(next.id);
  });

  // the refresh can cross with the player's own choice: the board it carries must never open over the road
  for (const choice of ['accept', 'toHQ'] as const) {
    it(`never shows a refreshed board that crossed with the player's ${choice}, at any timing`, () => {
      let crossed = 0;
      for (let lead = 1; lead <= 12; lead++) {
        const a = new Authority({ seed: 11, populate: false }), net = new LocalNet(a);
        const c = net.connect('a1', 'ada', { rttMs: 100, station: 'terra' }), b = net.connect('a2', 'bob', { rttMs: 20, station: 'terra' });
        net.run(1, 1 / 60, () => { c.driver.drain(); b.driver.drain(); });
        const open = (c.lastBoard!.jobs as Job[]).filter((j) => !j.locked);
        // bob takes a row, so the next refresh changes ada's board; ada chooses just before that refresh is sent
        b.control({ k: 'accept', job: open[0].id });
        let sent = false, shown = 0;
        net.run(9, 1 / 60, () => {
          b.driver.drain();
          const toGo = BOARD_REFRESH_TICKS - (a.tick % BOARD_REFRESH_TICKS);
          if (!sent && a.tick > 60 && toGo <= lead) {
            c.driver.drain();
            c.driver.st.mode = 'drive'; // as the page does when the player chooses
            c.control(choice === 'accept' ? { k: 'accept', job: open[1].id } : { k: 'toHQ' });
            sent = true;
            return;
          }
          for (const e of c.driver.drain()) if (sent && e.kind === 'board') shown++;
        });
        const d = a.seat('a1')!.driver;
        expect(sent).toBe(true);
        expect(d.st.mode, `lead ${lead}`).toBe('drive');
        if (choice === 'accept') expect(d.st.job?.id).toBe(open[1].id);
        expect(shown, `lead ${lead}`).toBe(0);
        expect(c.driver.st.mode).toBe('drive');
        if ((c.lastBoard!.jobs as Job[]).every((j) => j.id !== open[0].id)) crossed++;
      }
      // the crossing really happened in some of these runs: the late board reached the client and was kept unseen
      expect(crossed).toBeGreaterThan(0);
    }, 120_000);
  }

  it('still shows the board again after a choice the authority really refuses, and not once the rig is driving', () => {
    const a = new Authority({ seed: 11, populate: false }), net = new LocalNet(a);
    const c = net.connect('a1', 'ada', { rttMs: 100, station: 'terra' }), b = net.connect('a2', 'bob', { rttMs: 20, station: 'terra' });
    net.run(1, 1 / 60, () => { c.driver.drain(); b.driver.drain(); });
    const open = (c.lastBoard!.jobs as Job[]).filter((j) => !j.locked);
    // both go for the same load; bob's link is quicker
    b.control({ k: 'accept', job: open[0].id });
    c.driver.st.mode = 'drive';
    c.control({ k: 'accept', job: open[0].id });
    let shown: Job[][] = [];
    net.run(2, 1 / 60, () => { b.driver.drain(); for (const e of c.driver.drain()) if (e.kind === 'board') shown.push(e.jobs); });
    expect(c.stats.refused).toBe(1);
    expect(a.seat('a1')!.driver.st.mode).toBe('board');
    expect(shown.length).toBeGreaterThan(0);
    expect(shown[shown.length - 1].some((j) => j.id === open[0].id)).toBe(false);
    expect(c.driver.st.mode).toBe('board');
    // she takes another and drives; a stale accept sent after that is refused without the board coming back
    const next = shown[shown.length - 1].find((j) => !j.locked)!;
    c.driver.st.mode = 'drive';
    c.control({ k: 'accept', job: next.id });
    net.run(1, 1 / 60, () => { b.driver.drain(); c.driver.drain(); });
    expect(a.seat('a1')!.driver.st.job?.id).toBe(next.id);
    shown = [];
    c.control({ k: 'accept', job: open[1]?.id ?? next.id });
    net.run(1, 1 / 60, () => { b.driver.drain(); for (const e of c.driver.drain()) if (e.kind === 'board') shown.push(e.jobs); });
    expect(c.stats.refused).toBe(2);
    expect(shown).toEqual([]);
    expect(c.driver.st.mode).toBe('drive');
  });

  it('does not open a board that waited its turn while the player chose from the one before it', () => {
    // the page shows a board 200 ms after it arrives; a click on the board already open during that wait sets the
    // page driving, and the waiting board must then stay shut. Solo boards always open.
    const gate = { mode: 'board', authorityMode: 'board', choosing: false };
    expect(boardStillWanted(gate)).toBe(true);
    expect(boardStillWanted({ ...gate, mode: 'drive', choosing: true })).toBe(false);
    expect(boardStillWanted({ ...gate, authorityMode: 'drive' })).toBe(false);
    expect(boardStillWanted({ ...gate, mode: 'title' })).toBe(false);
    expect(boardStillWanted(null)).toBe(true);
  });

  it('opens the dock\'s board on a slow link although a key pressed just before docking is unanswered (#58)', () => {
    // the review's case: at a 300 ms round trip, a key on or just before the docking frame hid the board for good
    let waiting = 0;
    for (const [rttMs, before] of [[300, 0], [600, 6]]) {
      const a = new Authority({ seed: 11, populate: false }), net = new LocalNet(a);
      const c = net.connect('a1', 'ada', { rttMs, station: 'terra' });
      net.run(1, 1 / 60, () => { c.driver.drain(); });
      const d = a.seat('a1')!.driver, home = d.station!;
      c.driver.st.mode = 'drive'; c.control({ k: 'toHQ' });
      net.run(2, 1 / 60, () => { c.driver.drain(); });
      let f = 0, boardAt = -1, opened: boolean | null = null;
      net.run(3, 1 / 60, () => {
        if (f === 30 - before) c.control({ k: 'brake' });
        if (f === 30) { d.station = home; d.pstate = 'docked'; d.openFirstBoard(); }
        for (const e of c.driver.drain()) if (e.kind === 'board' && boardAt < 0) boardAt = f;
        // ui.ts shows it 200 ms after it arrives
        if (boardAt >= 0 && opened === null && f - boardAt >= 12) { opened = boardStillWanted(c.boardGate()); if (c.driver.st.mode !== 'board') waiting++; }
        f++;
      });
      expect(opened, `round trip ${rttMs} ms, key ${before} frames before docking`).toBe(true);
    }
    // the page's own mode was still behind in some of these: the old check would have hidden those boards
    expect(waiting).toBeGreaterThan(0);
  }, 30_000);

  it('brings the board back after a refused job although the page stood still while the answer came (#58)', () => {
    // two seconds of snapshots waiting are folded in as they arrive; the refusal ahead of them has to be read first
    const a = new Authority({ seed: 11, populate: false }), net = new LocalNet(a);
    const b = net.connect('a1', 'ada', { rttMs: 20, station: 'jove' }), c = net.connect('a2', 'bob', { rttMs: 20, station: 'jove' });
    net.run(1, 1 / 60, () => { b.driver.drain(); c.driver.drain(); });
    const job = b.lastBoard!.jobs.find((j) => !j.locked && c.lastBoard!.jobs.some((x) => x.id === j.id))!;
    for (const x of [b, c]) { x.driver.st.mode = 'drive'; x.control({ k: 'accept', job: job.id }); }
    net.run(4, 4);
    const boards = c.driver.drain().filter((e) => e.kind === 'board');
    expect(c.stats.refusedCodes.illegal).toBe(1);
    expect(boards.length).toBeGreaterThan(0);
    expect((boards[boards.length - 1] as { jobs: Job[] }).jobs.some((j) => j.id === job.id)).toBe(false);
    expect(boardStillWanted(c.boardGate())).toBe(true);
  });

  it('keeps the delivery summary on a board that is refreshed', () => {
    const a = new Authority({ seed: 11, populate: false });
    a.connect('a1', { name: 'ada', station: 'terra' });
    a.connect('a2', { name: 'bob', station: 'terra' });
    const seat = a.seat('a1')!, d = seat.driver;
    seat.ready = true;
    a.outbox('a1', true);
    // ada's board as it opens after a delivery, summary and all
    const result = { cargo: '6 food', pay: 240, bonus: 0, rankUp: null };
    d.emit({ kind: 'board', station: d.station!, jobs: seat.offered!, result });
    a.step();
    const taken = seat.offered!.find((j) => !j.locked)!;
    expect(a.receive('a2', frame(a, 1, { k: 'accept', job: taken.id })).ok).toBe(true);
    run(a, (BOARD_REFRESH_TICKS + 2) * STEP);
    const sent = a.outbox('a1', true).flatMap((m) => (m.t === 'snap' ? boards(m.ev) : []));
    expect(sent.length).toBe(2);
    expect(sent[1].jobs.some((j) => (j as Job).id === taken.id)).toBe(false);
    expect(sent[1].result).toEqual(result);
  });

  it('lets exactly one of two drivers racing for the same load have it; the other is refused and sees a fresh board', () => {
    const a = new Authority({ seed: 11, populate: false });
    const w1 = a.connect('a1', { name: 'ada', station: 'terra' }), w2 = a.connect('a2', { name: 'bo', station: 'terra' });
    const job = (boards(w1.snap.ev)[0].jobs as Job[]).find((j) => !j.locked)!;
    expect((boards(w2.snap.ev)[0].jobs as Job[]).some((j) => j.id === job.id)).toBe(true);
    const src0 = a.economy.stock('terra', 'food'), dst0 = a.economy.stock(job.to, 'food');
    // both controls arrive for the same tick
    expect(a.receive('a2', frame(a, 1, { k: 'accept', job: job.id })).ok).toBe(true);
    expect(a.receive('a1', frame(a, 1, { k: 'accept', job: job.id })).ok).toBe(true);
    a.step();
    const holders = ['a1', 'a2'].filter((k) => a.seat(k)!.driver.st.job?.id === job.id);
    expect(holders).toHaveLength(1);
    const [winKey] = holders, loseKey = winKey === 'a1' ? 'a2' : 'a1';
    const win = a.seat(winKey)!, lose = a.seat(loseKey)!;
    expect(win.contractId).toBe(job.id);
    expect(lose.driver.st.job).toBeNull();
    expect(lose.contractId).toBeNull();
    const loseOut = a.outbox(loseKey, true);
    const refused = loseOut.find((m) => m.t === 'refused');
    expect(refused).toMatchObject({ t: 'refused', code: 'illegal' });
    const snap = loseOut.find((m) => m.t === 'snap')!;
    const again = boards(snap.t === 'snap' ? snap.ev : [])[0];
    expect(again).toBeDefined();
    expect((again.jobs as Job[]).some((j) => j.id === job.id)).toBe(false);
    expect((again.jobs as Job[]).length).toBeGreaterThan(0);
    // one reservation, one claim, one contract on the market
    expect(a.economy.stock('terra', 'food').available).toBe(src0.available - job.qty!);
    expect(a.freight.contractOf(winKey)).toMatchObject({ id: job.id, holder: winKey, status: 'loaded' });
    expect(a.freight.contractOf(loseKey)).toBeNull();
    // the load was taken at its own depot: it is on the road already, filling the room it claimed
    expect(a.economy.stock('terra', 'food').reserved).toBe(0);
    expect(a.economy.stock(job.to, 'food').incoming).toBe(dst0.incoming + job.qty!);
    expect(a.economy.stock(job.to, 'food').claimed).toBe(dst0.claimed);
    const accepted = a.drainOutcomes().filter((o): o is Extract<Outcome, { t: 'accept' }> => o.t === 'accept');
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ key: winKey, eventId: `contract:${job.id}:accepted`, contract: { id: job.id, commodity: 'food', quantity: job.qty, pay: job.pay, from: 'terra', to: job.to } });
    // the winner's contract is fixed at the quote
    expect(win.driver.st.job).toMatchObject({ pay: job.pay, target: job.target, commodity: 'food', qty: job.qty });
  });
});

describe('a contract', () => {
  /** a driver past their first delivery, so the board offers a pickup elsewhere */
  function veteranBoard(a: Authority, key: string, station: string) {
    a.connect(key, { name: key, station, money: 500 });
    const seat = a.seat(key)!;
    seat.driver.st.deliveries = 1;
    seat.driver.openFirstBoard();
    a.step();
    return { seat, board: seat.offered! };
  }

  it('taken as a remote pickup reserves at the depot and claims at the destination, loads when the rig docks there, and is cancelled with its goods on the shelf until then', () => {
    const a = new Authority({ seed: 11, populate: false });
    const { seat, board } = veteranBoard(a, 'a1', 'kestrel');
    const remote = board.find((j) => j.remote)!;
    expect(remote).toBeDefined();
    expect(remote.stage).toBe('pickup');
    const depot = remote.from, c = remote.commodity!, q = remote.qty!;
    const total = units(a), src0 = a.economy.stock(depot, c), dst0 = a.economy.stock(remote.to, c);
    expect(a.receive('a1', frame(a, 1, { k: 'accept', job: remote.id })).ok).toBe(true);
    a.step();
    expect(seat.driver.st.job).toMatchObject({ id: remote.id, stage: 'pickup', remote: true, pay: remote.pay });
    expect(a.freight.contract(remote.id)).toMatchObject({ status: 'accepted', remote: true, holder: 'a1' });
    expect(a.economy.stock(depot, c)).toMatchObject({ available: src0.available - q, reserved: src0.reserved + q });
    expect(a.economy.stock(remote.to, c)).toMatchObject({ claimed: dst0.claimed + q, incoming: dst0.incoming });
    // cancelled before the pickup: everything goes back, the contract is closed, the rig drives on empty
    expect(a.receive('a1', frame(a, 2, { k: 'cancel' })).ok).toBe(true);
    a.step();
    expect(seat.driver.st.job).toBeNull();
    expect(seat.contractId).toBeNull();
    expect(a.freight.contract(remote.id)).toMatchObject({ status: 'cancelled', reason: 'cancelled' });
    expect(a.economy.stock(depot, c)).toMatchObject({ available: src0.available, reserved: src0.reserved });
    expect(a.economy.stock(remote.to, c)).toMatchObject({ claimed: dst0.claimed, incoming: dst0.incoming });
    expect(units(a)).toBe(total);
    const out = a.drainOutcomes();
    expect(out.map((o) => o.t)).toEqual(['accept', 'contract']);
    expect(out[1]).toMatchObject({ t: 'contract', eventId: `contract:${remote.id}:cancelled`, contractId: remote.id, to: 'cancelled', reason: 'cancelled' });
    // nothing more to cancel
    expect(a.receive('a1', frame(a, 3, { k: 'cancel' })).ok).toBe(true);
    a.step();
    expect(a.outbox('a1', false).some((m) => m.t === 'refused' && m.why === 'no contract to cancel')).toBe(true);
  });

  it('loads at the remote depot when the rig docks there, and cancelled after loading writes the load off', () => {
    const a = new Authority({ seed: 11 });
    const net = new LocalNet(a);
    const client = net.connect('a1', 'ada', { rttMs: 50, station: 'kestrel' });
    const seat = a.seat('a1')!;
    seat.driver.st.deliveries = 1; client.driver.st.deliveries = 1;
    seat.driver.openFirstBoard();
    a.step();
    const remote = seat.offered!.find((j) => j.remote)!;
    const depot = remote.from, c = remote.commodity!, q = remote.qty!;
    const total = units(a);
    client.control({ k: 'accept', job: remote.id });
    net.run(1, 1 / 60, () => { client.driver.drain(); });
    expect(seat.driver.st.job?.stage).toBe('pickup');
    // drive to the depot: the sat-nav leads there, and the load goes aboard on docking
    drive(net, [client], 900, undefined, () => seat.driver.st.job?.stage === 'deliver' || !seat.driver.st.job);
    expect(seat.driver.st.job?.stage).toBe('deliver');
    expect(a.freight.contract(remote.id)).toMatchObject({ status: 'loaded' });
    expect(a.economy.stock(depot, c).reserved).toBe(0);
    expect(a.economy.stock(remote.to, c).incoming).toBe(q);
    expect(a.economy.stock(remote.to, c).claimed).toBe(0);
    client.control({ k: 'cancel' });
    net.run(1, 1 / 60, () => { client.driver.drain(); });
    expect(seat.driver.st.job).toBeNull();
    expect(a.freight.contract(remote.id)).toMatchObject({ status: 'failed', reason: 'lost' });
    expect(a.economy.stock(remote.to, c).incoming).toBe(0);
    expect(units(a)).toBe(total - q * K);
    const ended = a.drainOutcomes().filter((o) => o.t === 'contract');
    expect(ended).toEqual([expect.objectContaining({ eventId: `contract:${remote.id}:failed`, to: 'failed', reason: 'lost' })]);
    expect(client.stats.refused).toBe(0);
  }, 120_000);

  it('is not given up on a cost the driver was not told, stays given up after a reconnect, and leaves them free for another (#104)', () => {
    const a = new Authority({ seed: 11, populate: false });
    a.connect('a1', { name: 'ada', station: 'terra' });
    const job = a.seat('a1')!.offered!.find((j) => !j.locked && !j.remote)!;
    expect(a.receive('a1', frame(a, 1, { k: 'accept', job: job.id })).ok).toBe(true);
    a.step();
    // asked while it was thought to be waiting at a depot, answered after it had gone aboard: nothing happens
    expect(a.receive('a1', frame(a, 2, { k: 'cancel', loaded: false })).ok).toBe(true);
    a.step();
    expect(a.freight.contract(job.id)).toMatchObject({ status: 'loaded' });
    expect(a.outbox('a1', false).some((m) => m.t === 'refused' && /check the cost again/.test(m.why))).toBe(true);
    expect(a.receive('a1', frame(a, 3, { k: 'cancel', loaded: true })).ok).toBe(true);
    a.step();
    expect(a.freight.contract(job.id)).toMatchObject({ status: 'failed', reason: 'lost' });
    a.disconnect('a1');
    a.connect('a1', { name: 'ada', station: 'terra' });
    expect(a.seat('a1')!.driver.st.job).toBeNull();
    expect(a.seat('a1')!.contractId).toBeNull();
    // docked again, they are offered work and may take it
    const d = a.seat('a1')!.driver, dock = a.sim.net.byId.terra;
    Object.assign(d.veh, { seg: dock.arr[0], s: a.sim.dockS.get(dock.arr[0])! - 5, v: 1, pend: null }); d.pstate = 'docking';
    for (let i = 0; i < 600 && d.st.mode !== 'board'; i++) a.step();
    const next = a.seat('a1')!.offered!.find((j) => !j.locked)!;
    expect(a.receive('a1', frame(a, 4, { k: 'accept', job: next.id })).ok).toBe(true);
    a.step();
    expect(a.seat('a1')!.driver.st.job?.id).toBe(next.id);
  });

  it('fails when its clock runs far past the deadline while the driver is away, releasing the goods, and the driver comes back to a board', () => {
    const a = new Authority({ seed: 11, populate: false, graceSeconds: 10 });
    const w = a.connect('a1', { name: 'ada', station: 'terra' });
    const job = (boards(w.snap.ev)[0].jobs as Job[]).find((j) => !j.locked)!;
    const total = units(a), dst0 = a.economy.stock(job.to, 'food');
    expect(a.receive('a1', frame(a, 1, { k: 'accept', job: job.id })).ok).toBe(true);
    a.step();
    const seat = a.seat('a1')!;
    expect(seat.driver.st.job?.id).toBe(job.id);
    a.drainOutcomes();
    a.disconnect('a1');
    run(a, 11);
    expect(a.isQuiet()).toBe(true);
    // the contract clock runs in the quiet world; one long step and short ones end it the same way
    a.quietStep(job.target * 1000);
    expect(seat.driver.st.job).not.toBeNull();
    a.quietStep(job.target * FREIGHT.timeoutFactor * 1000);
    expect(seat.driver.st.job).toBeNull();
    expect(seat.contractId).toBeNull();
    expect(a.freight.contract(job.id)).toMatchObject({ status: 'failed', reason: 'timeout' });
    // the load was aboard (taken at its depot): it is lost, not put back
    expect(a.economy.stock(job.to, 'food').incoming).toBe(dst0.incoming);
    expect(units(a)).toBe(total - job.qty! * K);
    expect(a.drainOutcomes()).toEqual([expect.objectContaining({ t: 'contract', eventId: `contract:${job.id}:failed`, to: 'failed', reason: 'timeout' })]);
    a.wake();
    const back = a.connect('a1', { name: 'ada', station: 'terra' });
    expect(back.snap.me.st.job).toBeNull();
    expect(back.snap.me.st.mode).toBe('drive');
  });

  it('delivered lands its units, pays once and frees the driver for the next board, with every change of money an outcome', () => {
    const a = new Authority({ seed: 11 });
    const net = new LocalNet(a);
    const client = net.connect('a1', 'ada', { rttMs: 50, station: 'terra' });
    const seat = a.seat('a1')!;
    const board = seat.offered!;
    const job = board.find((j) => !j.locked)!;
    const total = units(a), src0 = a.economy.stock('terra', 'food'), dst0 = a.economy.stock(job.to, 'food');
    const money0 = seat.driver.st.money;
    const out: Outcome[] = [];
    drive(net, [client], 900, job.to, () => { out.push(...a.drainOutcomes()); return seat.driver.st.deliveries >= 1; });
    net.run(2, 1 / 60, () => { client.driver.drain(); }); out.push(...a.drainOutcomes());
    expect(seat.driver.st.deliveries).toBe(1);
    const taken = seat.driver.st.job === null ? a.freight.closed().find((c) => c.holder === 'a1')! : null;
    expect(taken).not.toBeNull();
    expect(taken!.status).toBe('delivered');
    // stock: the units left Terra Nova's shelf and are on the destination's
    const left = src0.available - taken!.qty, grown = Math.ceil((a.economy.elapsedMs / 3_600_000) * src0.producePerHour); // it went on making food
    expect(a.economy.stock('terra', 'food').available).toBeGreaterThanOrEqual(left);
    expect(a.economy.stock('terra', 'food').available).toBeLessThanOrEqual(left + grown);
    expect(a.economy.stock('terra', 'food').reserved).toBe(0);
    expect(a.economy.stock(taken!.to, 'food').incoming).toBe(0);
    expect(a.economy.stock(taken!.to, 'food').claimed).toBe(0);
    // demand: the destination used some meanwhile, so what arrived shows against what was consumed
    const consumed = Math.ceil((a.economy.elapsedMs / 3_600_000) * a.economy.stock(taken!.to, 'food').consumePerHour);
    expect(a.economy.stock(taken!.to, 'food').available).toBeGreaterThanOrEqual(dst0.available + taken!.qty - consumed - 1);
    expect(units(a)).toBe(total); // production and consumption aside, nothing was lost or made
    // wallet: pay (and the bonus if in time) once, as one delivery outcome by the contract id
    const delivery = out.filter((o): o is Extract<Outcome, { t: 'money' }> => o.t === 'money' && o.reason === 'delivery');
    expect(delivery).toHaveLength(1);
    expect(delivery[0]).toMatchObject({ eventId: `contract:${taken!.id}:delivered`, contractId: taken!.id });
    expect(delivery[0].amount).toBeGreaterThanOrEqual(taken!.pay);
    expect(delivery[0].amount).toBeLessThanOrEqual(Math.round(taken!.pay * 1.2));
    const sum = out.reduce((n, o) => n + (o.t === 'money' ? o.amount : 0), 0);
    expect(Math.abs(seat.driver.st.money - money0 - sum)).toBeLessThan(1);
    expect(new Set(out.map((o) => o.eventId)).size).toBe(out.length);
    expect(seat.contractId).toBeNull();
    // the next board is open at the destination, with its own loads
    expect(seat.driver.st.mode).toBe('board');
    expect(seat.offered!.every((j) => j.remote || j.from === taken!.to)).toBe(true);
    expect(client.stats.refused).toBe(0);
  }, 180_000);
});

describe('after a restart', () => {
  /** a driver who takes the first open load at Terra Nova; outcomes are "committed" by draining them */
  function hired(a: Authority, key = 'a1') {
    const w = a.connect(key, { name: key, station: 'terra', money: 500 });
    const job = (boards(w.snap.ev)[0].jobs as Job[]).find((j) => !j.locked)!;
    expect(a.receive(key, frame(a, 1, { k: 'accept', job: job.id })).ok).toBe(true);
    a.step();
    return { seat: a.seat(key)!, job };
  }
  const seatsLater = (cp: ReturnType<Authority['checkpoint']>, seats: SeatState[]) => ({ ...cp, seats });

  it('adopts a contract the seat carries but the older checkpoint does not, and carries its units on the books', () => {
    const a = new Authority({ seed: 11, populate: false });
    a.connect('a1', { name: 'a1', station: 'terra', money: 500 });
    const cp0 = a.checkpoint(); // the market before any contract
    const { seat, job } = hired(a);
    const committed = a.drainOutcomes();
    expect(committed[0].t).toBe('accept');
    const seatAtAccept = committed[0].seat!;
    expect(seatAtAccept.contractId).toBe(job.id);
    // the process dies: the seat saved with the accept outcome is newer than the checkpoint
    const b = new Authority({ seed: 11, populate: false });
    b.restore(seatsLater(cp0, [seatAtAccept]), committed[0].tick);
    const sb = b.seat('a1')!;
    expect(sb.contractId).toBe(job.id);
    expect(sb.driver.st.job?.id).toBe(job.id);
    const k = b.freight.contract(job.id)!;
    expect(k).toMatchObject({ id: job.id, holder: 'a1', status: 'loaded', backed: true, qty: job.qty, pay: job.pay });
    expect(b.economy.stock('terra', 'food').available).toBe(a.economy.stock('terra', 'food').available);
    expect(b.economy.stock(job.to, 'food').incoming).toBe(job.qty);
    expect(b.freight.offer(job.id)).toBeNull();
    // restored again from the same point, nothing is taken twice
    const c = new Authority({ seed: 11, populate: false });
    c.restore(seatsLater(cp0, [seatAtAccept]), committed[0].tick);
    expect(c.economy.stock(job.to, 'food').incoming).toBe(job.qty);
    expect(units(c)).toBe(units(b));
  });

  it('lands a delivery the books committed after the checkpoint exactly once, and closes a contract nobody carries without making stock', () => {
    const a = new Authority({ seed: 11, populate: false });
    const { seat, job } = hired(a);
    a.drainOutcomes();
    const cp1 = a.checkpoint(); // the contract loaded, the units on the road
    expect((cp1.systems.freight as { contracts: unknown[] }).contracts).toHaveLength(1);
    const dst1 = a.economy.stock(job.to, 'food');
    // the delivery happens and its outcome is committed with the seat; then the process dies before a checkpoint
    const delivered = { ...a.seatState('a1')!, rev: seat.rev + 1, contractId: null, st: { ...seat.driver.st, job: null, money: seat.driver.st.money + job.pay } } as SeatState;
    const b = new Authority({ seed: 11, populate: false });
    b.restore(seatsLater(cp1, [delivered]), cp1.tick, [{ id: job.id, status: 'delivered' }]);
    expect(b.freight.contract(job.id)).toMatchObject({ status: 'delivered' });
    expect(b.economy.stock(job.to, 'food').incoming).toBe(0);
    expect(b.economy.stock(job.to, 'food').available).toBe(dst1.available + job.qty!);
    expect(b.seat('a1')!.driver.st.job).toBeNull();
    // the same restore again: the same books, nothing landed twice
    const b2 = new Authority({ seed: 11, populate: false });
    b2.restore(seatsLater(b.checkpoint(), [delivered]), cp1.tick, [{ id: job.id, status: 'delivered' }]);
    expect(b2.economy.stock(job.to, 'food').available).toBe(dst1.available + job.qty!);
    expect(b2.freight.active()).toEqual([]);
    // without word from the books, a contract whose seat no longer carries it is closed conservatively: the load aboard is lost
    const c = new Authority({ seed: 11, populate: false });
    c.restore(seatsLater(cp1, [delivered]), cp1.tick);
    expect(c.freight.contract(job.id)).toMatchObject({ status: 'failed', reason: 'orphaned' });
    expect(c.economy.stock(job.to, 'food').available).toBe(dst1.available);
    expect(c.economy.stock(job.to, 'food').incoming).toBe(0);
    expect(units(c)).toBe(units(b) - (job.qty ?? 0) * K);
  });
});
