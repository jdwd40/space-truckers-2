/** Dispatch calls on the officer's screens (#71): the wording of the list, the cards and the lines, the keys, and where the map's tags go. */
import { describe, expect, it } from 'vitest';
import { ACCEPT_KEY, ASSIST_KEY, CALL_KEY, HANDBACK_KEY, LIST_MAX, TAG, callCard, callList, callTags, canAssist, mineStrip, newsStrip, sceneCard, serviceLine, tagAt, waitingStrip, navWords } from './callview';
import { BACKUP_KEY, LIGHTS_KEY, MOVE_KEY, PATROL_HELP, SIREN_KEY } from './patrolhud';
import { CHECK_KEY, INTEL_KEY, NEXT_SIGHTING_KEY } from './intelview';
import { NEXT_SHIP_KEY, STOP_KEY } from './stopview';
import { Network } from './network';
import type { CallMine, CallView } from './sim/dispatch';

const call = (o: Partial<CallView> = {}): CallView => ({ id: 1, type: 'collision', priority: 1, x: 0, y: 0, road: 'Polar Express', towards: 'Glacier Outpost', state: 'open', responders: [], ...o });
const mine = (o: Partial<CallMine> = {}): CallMine => ({ id: 1, stage: 'travel', lead: true, step: 'Drive to the scene', progress: 0, leftS: 95, ...o });

describe('the list', () => {
  const calls = [call({ responders: [{ kind: 'unit', name: 'u3' }] }), call({ id: 2, type: 'stranded', priority: 2, road: 'Comet Way', responders: [{ kind: 'officer', name: 'ada' }] }), call({ id: 3, type: 'traffic', priority: 3 })];
  it('gives each call its priority, distance, road and responders, in the order sent, and says which is yours', () => {
    const l = callList({ calls, mine: mine({ id: 2 }) }, 'ada', (c) => (c.id === 3 ? null : c.id * 4200));
    expect(l.title).toBe('Dispatch calls: 3');
    expect(l.rows).toEqual([
      { id: 1, label: 'P1 Collision · 4.2\u00a0km\nPolar Express · Unit 3' },
      { id: 2, label: 'P2 Stranded ship (yours) · 8.4\u00a0km\nComet Way · you' },
      { id: 3, label: 'P3 Queue · no way there\nPolar Express · nobody yet' },
    ]);
  });
  it('says when there are none, and how many are left out', () => {
    expect(callList({ calls: [], mine: null }, 'ada', () => 0)).toMatchObject({ title: 'No dispatch calls', rows: [] });
    const l = callList({ calls: Array.from({ length: LIST_MAX + 2 }, (_, i) => call({ id: i })), mine: null }, 'ada', () => 0);
    expect(l.rows).toHaveLength(LIST_MAX);
    expect(l.sub).toContain('2 more');
  });
});

describe('a call', () => {
  it('has a card with where it is, how far, who responds and what is to be done', () => {
    expect(callCard(call(), null, 'ada', 4200)).toEqual({ title: 'P1 Collision', sub: 'Polar Express towards Glacier Outpost', lines: ['4.2\u00a0km by road', 'Responding: nobody yet', 'To do: stand behind the wreck with lights on to secure it'] });
    const own = callCard(call({ responders: [{ kind: 'officer', name: 'ada' }, { kind: 'unit', name: 'Unit 3' }] }), mine({ lead: false }), 'ada', 900);
    expect(own.title).toBe('P1 Collision: your call');
    expect(own.lines).toEqual(['900\u00a0m by road', 'Responding: you, Unit 3', 'Drive to the scene · 95 s left', 'A patrol unit is coming too: you join it']);
    expect(callCard(call(), mine({ id: 9 }), 'ada', 900).lines).toContain('You are on another call');
  });
  it('has two lines on the driving screen', () => {
    expect(mineStrip(call(), mine(), 4200)).toBe('Collision · 4.2\u00a0km · 95 s\nDrive to the scene');
    expect(mineStrip(call(), mine({ stage: 'act', step: 'Secure the scene: put your lights on', leftS: 40 }), 100)).toBe('Collision · 40 s\nSecure the scene');
    expect(newsStrip(call(), 4200)).toBe('New call: P1 Collision\n4.2\u00a0km · Polar Express');
    expect([waitingStrip(1), waitingStrip(2)]).toEqual(['1 dispatch call open\nNone is yours', '2 dispatch calls open\nNone is yours']);
  });
  it('has a card at the scene, with the step, the progress in words and the time left', () => {
    expect(sceneCard(call(), mine())).toBeNull();
    expect(sceneCard(call(), mine({ stage: 'act', step: 'Secure the scene: put your lights on', leftS: 40 }))).toMatchObject({ title: 'Secure the scene', lines: ['Put your lights on'], clock: '40 s left', bar: null, buttons: ['handback'] });
    expect(sceneCard(call(), mine({ stage: 'act', step: 'Securing the scene: hold here', progress: 0.5, leftS: 38 }))).toMatchObject({ title: 'Securing the scene', lines: ['Hold here'], clock: '50% secured · 38 s left', bar: 0.5 });
    expect(sceneCard(call(), mine({ stage: 'hold', step: 'Scene secured. Stay until the lanes reopen', progress: 1, leftS: 0 }))).toMatchObject({ title: 'Scene secured', lines: ['Stay until the lanes reopen'], clock: '', bar: null });
    const queue = call({ type: 'traffic', priority: 3 }), hold = 'Hold behind the queue with your lights on until it clears';
    expect(sceneCard(queue, mine({ stage: 'hold', step: hold, progress: 0.4, leftS: 0 }))).toMatchObject({ title: 'Manage the queue', lines: [hold], clock: '40% of the time that counts', bar: 0.4 });
    expect(sceneCard(queue, mine({ stage: 'hold', step: hold, progress: 1, leftS: 0 }))).toMatchObject({ clock: 'Long enough to count', bar: null });
  });
  it('offers recovery at a stranded ship only, and only once nothing is missing', () => {
    const ship = call({ type: 'stranded', priority: 2 }), act = (step: string) => mine({ stage: 'act', step });
    expect(sceneCard(ship, act('Arrange recovery now'))!.buttons).toEqual(['assist', 'handback']);
    expect([canAssist(ship, act('Arrange recovery now')), canAssist(ship, act('Arrange recovery: put your lights on')), canAssist(call(), act('Arrange recovery now'))]).toEqual([true, false, false]);
    expect(sceneCard(ship, mine({ stage: 'hold', step: 'Recovery is on its way. Stay until the ship is moved', progress: 1, leftS: 0 }))!.buttons).toEqual(['handback']);
  });
  it('says when a service is recorded', () => {
    expect([serviceLine('collision', 200), serviceLine('stranded', 60), serviceLine('traffic', 45)]).toEqual(['Service recorded: collision cleared in 3 min 20 s', 'Service recorded: stranded ship recovered in 1 min', 'Service recorded: queue cleared in 45 s']);
  });
});

describe('keys and tags', () => {
  it('takes no key the officer already has', () => {
    const taken = [...'12345abdwsmenrqv -=+_p', LIGHTS_KEY, SIREN_KEY, BACKUP_KEY, ...Object.values(MOVE_KEY), CHECK_KEY, INTEL_KEY, STOP_KEY, NEXT_SHIP_KEY, 'u'];
    for (const k of [CALL_KEY, ASSIST_KEY, HANDBACK_KEY]) expect(taken).not.toContain(k);
    for (const k of [CALL_KEY, HANDBACK_KEY, ACCEPT_KEY]) expect([NEXT_SIGHTING_KEY, 'c', 'm', 'p', 'escape']).not.toContain(k);
    expect(PATROL_HELP).toContain('J dispatch calls');
  });
  it('hangs the tags under their places without overlap, and picks the one tapped', () => {
    const px = 20, tags = callTags([call(), call({ id: 2, x: 100 }), call({ id: 3, x: 5000 })], px);
    for (const t of tags) { expect(t.y).toBeGreaterThan(t.c.y); for (const o of tags) if (o !== t) expect(Math.abs(o.x - t.x) >= TAG.w * px || Math.abs(o.y - t.y) >= TAG.h * px).toBe(true); }
    for (const t of tags) expect(tagAt(tags, t.x, t.y, px)?.c.id).toBe(t.c.id);
    expect(tagAt(tags, 2500, 0, px)).toBeNull();
  });
  it('finds a place on its own carriageway, so the way there is to the right side of the road', () => {
    const net = new Network();
    for (const road of net.roads.filter((r) => r.f.length)) for (const seg of [road.f[0], road.r?.[0]]) {
      if (!seg) continue;
      const p = seg.path.at(seg.len / 2), goals = net.waypointGoals(p.x, p.y), name = net.describeCarriageway(seg).carriageway;
      expect(goals.length && net.describeCarriageway(goals[0].seg).carriageway, road.name).toBe(name);
      // (another road crossing there is fine; the opposite carriageway is not)
      expect(goals.filter((g) => g.seg.road === seg.road && net.describeCarriageway(g.seg).carriageway !== name).map((g) => net.describeCarriageway(g.seg).carriageway), road.name).toEqual([]);
    }
  });
});

describe('the sat-nav', () => {
  const nav = (title: string) => ({ title, sub: 's', dist: 5 });
  it('names the way to a call or a waypoint, never a dock without a name', () => {
    expect(navWords(nav('Dock at '), true, 'stranded')).toEqual({ title: 'Stranded ship', sub: 'Stop behind it', dist: 5 });
    expect(navWords(nav('Dock at '), false, null).title).toBe('Your waypoint');
    expect(navWords(nav('Dock at Vesta Colony'), false, null).title).toBe('Dock at Vesta Colony');
  });
  it('offers an officer calls, not jobs', () => {
    expect(navWords(nav('Free roam'), true, null).sub).not.toMatch(/job/);
    expect(navWords(nav('Free roam'), false, null).title).toBe('Free roam');
  });
});
