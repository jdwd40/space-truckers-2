/**
 * Some of what the authority tells a driver is sent once, in the snapshot after it changed, and not again. A slow page
 * takes in several snapshots in one frame and lays out only the newest world, so the client must keep those parts from
 * every snapshot, in `NetClient.absorb` (#71: an officer was left looking at a call that had long been over).
 */
import { describe, expect, it } from 'vitest';
import { Authority } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import type { SelfRec, ServerMsg, Snap } from './protocol';

/** the parts of `me` a snapshot may leave out */
type MayBeAbsent = { [K in keyof SelfRec]-?: Record<string, never> extends Pick<SelfRec, K> ? K : never }[keyof SelfRec];
/** `every`: in each snapshot while there is any, so its absence says there is none. `once`: only after a change */
interface Once { sent: unknown; kept: (c: NetClient) => unknown }
/**
 * Every one of them must be here: a new one does not compile until it is, as `every`, or with something the authority
 * could send, unlike anything the client has by itself, and where the client keeps it.
 */
const PARTS: Record<Exclude<MayBeAbsent, 'goal'>, 'every' | Once> = {
  backup: 'every', stop: 'every', takeOver: 'every',
  underworld: { sent: { standing: 7, contacts: [] }, kept: (c) => c.underworld },
  intel: { sent: { sightings: [{ id: 99 }] }, kept: (c) => c.intel },
  inspect: { sent: { stop: 3, role: 'driver', running: null, done: [] }, kept: (c) => c.inspect },
  dispatch: { sent: { calls: [{ id: 99 }], mine: null }, kept: (c) => c.dispatch },
  statement: { sent: { startedMs: 5, endedMs: null }, kept: (c) => c.statement },
  pursuit: { sent: [{ id: 99 }], kept: (c) => c.pursuit },
  route: { sent: [], kept: (c) => c.driver.veh.route },
};

/** an officer's client, and the last snapshot it was sent, with nothing in it that is sent once */
function page() {
  const a = new Authority({ seed: 11, roadworks: false, hauliers: 0, patrols: 0, speeders: 0 }), net = new LocalNet(a);
  const c = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
  a.seat('a1')!.driver.startDuty('patrol');
  let last: Snap | null = null;
  net.tap = (_k, raw) => { const m = JSON.parse(raw) as ServerMsg; if (m.t === 'snap') last = m; };
  net.run(1);
  const plain = structuredClone(last!) as Snap;
  for (const k of Object.keys(PARTS)) if (PARTS[k as keyof typeof PARTS] !== 'every') delete (plain.me as unknown as Record<string, unknown>)[k];
  delete plain.me.goal; delete plain.market; plain.ev = [];
  /** two snapshots in one frame, `extra` only in the older */
  const both = (extra: Partial<SelfRec>, rest: Partial<Snap> = {}, routeV = plain.me.routeV) => {
    const at = (n: number, more: Partial<SelfRec>, top: Partial<Snap>): Snap => ({ ...structuredClone(plain), tick: plain.tick + n, me: { ...structuredClone(plain.me), routeV, ...more }, ...top });
    c.receive(at(1, extra, rest)); c.receive(at(2, {}, {})); c.step(1 / 60);
  };
  return { c, plain, both };
}

describe('two snapshots in one frame', () => {
  for (const [k, part] of Object.entries(PARTS)) {
    if (part === 'every') continue;
    it(`keeps ${k} from the older one`, () => {
      const { c, plain, both } = page();
      if (k === 'route') c.driver.veh.route = [{} as never];
      expect(part.kept(c)).not.toEqual(part.sent);
      if (k === 'route') { both({ route: [], goal: null }, {}, plain.me.routeV + 1); } else both({ [k]: part.sent });
      expect(part.kept(c)).toEqual(part.sent);
    });
  }
  it('keeps the market and the events of the older one, such as a desk with the career on it', () => {
    const { c, both } = page(), market = { marker: 1 } as unknown as Snap['market'];
    both({}, { market, ev: [{ kind: 'toast', msg: 'hello' }] });
    expect(c.market).toEqual(market);
    expect(c.driver.events.some((e) => e.kind === 'toast' && e.msg === 'hello')).toBe(true);
  });
  it('takes the end of the calls and of an inspection from the older one too', () => {
    const { c, both } = page();
    both({ dispatch: { calls: [], mine: null }, inspect: { stop: 3, role: 'driver', running: null, done: [] } });
    both({ dispatch: null, inspect: null });
    expect([c.dispatch, c.inspect]).toEqual([null, null]);
  });
});
