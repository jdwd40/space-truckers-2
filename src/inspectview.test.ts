import { describe, expect, it } from 'vitest';
import { INSPECT_CHOICES, INSPECT_KEY, arrestAsk, arrestCost, choiceFace, choiceLive, driverCard, pagesOf, recordCard, takeOverCard } from './inspectview';
import type { DriverInspection, OfficerInspection } from './sim/inspection';

const off = (o: Partial<OfficerInspection> = {}): OfficerInspection => ({ stop: 3, role: 'officer', running: null, done: [], registration: null, declared: null, discrepancies: [], grounds: false, can: ['papers', 'scan'], blocked: null, stopsBefore: 0, handingOver: false, ...o });
const papers = { check: 'papers' as const, code: 'in-order' as const, text: 'Papers in order', by: 'ada' }, clear = { check: 'cargo' as const, code: 'matches' as const, text: 'Cargo matches the papers', by: 'ada' };
const other = { check: 'cargo' as const, code: 'other' as const, text: 'Not on the papers: Blank permits ×3', by: 'ada' };
const declared = { cargo: 'Food ×4', to: 'aurum' }, registration = { plate: 'SR2 48T', kind: 'rig' as const, colour: 'red', trailers: 1, keeper: 'bob', offences: [{ atMs: 0, road: 'M1', speed: 200, limit: 150 }] };
const say = (v: OfficerInspection) => recordCard(v, 'ada', (id) => ({ aurum: 'Aurum' })[id] ?? id);

describe("the officer's choices at a stopped vehicle", () => {
  it('each have a key of their own, none of them a speed or driving key', () => {
    const keys = INSPECT_CHOICES.map((k) => INSPECT_KEY[k]);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) expect('12345abdwsklhcimpqrenuv '.includes(k)).toBe(false);
  });
  it('say why a check cannot be made', () => {
    expect(choiceFace('cargo', off())).toBe('Cargo\nafter papers'); expect(choiceFace('deep', off())).toBe('Deep scan\nneeds a unit');
    expect(choiceFace('papers', off({ done: [papers] }))).toBe('Papers\ndone'); expect(choiceFace('scan', off({ running: { check: 'scan', leftS: 4, paused: null }, can: [] }))).toBe('Scan\nunder way');
    // a better scanner at the vehicle takes the plain scan's place, and one check runs at a time
    expect(choiceFace('scan', off({ can: ['papers', 'deep'] }))).toBe('Scan\nuse deep');
    expect(choiceFace('scan', off({ can: ['papers'], done: [{ check: 'deep', code: 'clear', text: 'No hidden compartment', by: 'ada' }] }))).toBe('Scan\ncovered');
    expect(choiceFace('scan', off({ can: [], running: { check: 'papers', leftS: 4, paused: null } }))).toBe('Scan\nwait');
    // every check that is dimmed beside the vehicle gives a reason
    for (const v of [off(), off({ can: ['papers', 'deep'] }), off({ can: [], running: { check: 'scan', leftS: 1, paused: null } }), off({ can: ['cargo'], done: [papers, { check: 'deep', code: 'clear', text: '', by: 'ada' }] })])
      for (const k of ['papers', 'cargo', 'scan', 'deep'] as const) if (!choiceLive(k, v)) expect(choiceFace(k, v), k).not.toMatch(/check$/);
    expect([choiceLive('papers', off()), choiceLive('cargo', off()), choiceLive('deep', off({ can: ['deep'] }))]).toEqual([true, false, true]);
  });
  it('offer release at every stage, and arrest whenever the officer is beside the vehicle, evidence or not', () => {
    for (const v of [off(), off({ blocked: 'park nearer the vehicle', can: [] }), off({ running: { check: 'papers', leftS: 1, paused: null }, can: [] }), off({ grounds: true })]) expect(choiceLive('release', v)).toBe(true);
    expect([choiceLive('arrest', off()), choiceLive('arrest', off({ grounds: true })), choiceLive('arrest', off({ blocked: 'x' }))]).toEqual([true, true, false]);
    // the button itself does not tell the two apart
    expect(choiceFace('arrest', off())).toBe(choiceFace('arrest', off({ grounds: true })));
  });
});

describe("the officer's record", () => {
  it('shows the time left of a check, or why it stands still', () => {
    expect(say(off({ running: { check: 'papers', leftS: 4, paused: null } })).title).toBe('Papers: 4 s left');
    const p = say(off({ running: { check: 'papers', leftS: 4, paused: 'park nearer the vehicle' } }));
    expect(p.title).toBe('Papers: paused'); expect(p.lines[0]).toBe('Waiting: park nearer the vehicle');
  });
  it('puts what is declared beside what was found, and background apart from both', () => {
    const l = say(off({ done: [papers, clear], declared, registration, stopsBefore: 2 })).lines;
    expect(l).toEqual(['Declared: Food ×4 for Aurum', 'Found: Papers in order', 'Found: Cargo matches the papers', 'No finding supports an arrest', 'Registered: SR2 48T, red rig, bob', 'Background, not evidence: stopped twice in the last half hour; caught speeding once']);
  });
  it('marks evidence with a word, not by colour alone, and names the other officer who found it', () => {
    const c = say(off({ done: [papers, { ...other, by: 'cy' }], declared, discrepancies: [other.text], grounds: true }));
    expect(c.title).toBe('Evidence found'); expect(c.lines).toContain('EVIDENCE: Not on the papers: Blank permits ×3 (cy)'); expect(c.lines).toContain('This evidence supports an arrest');
  });
  it('never hints that a clear check may have missed something', () => {
    const v = off({ done: [papers, clear, { check: 'scan', code: 'clear', text: 'Nothing unusual', by: 'ada' }], declared, registration });
    expect(JSON.stringify([say(v), arrestAsk(v), driverCard({ stop: 3, role: 'driver', running: null, done: [{ check: 'scan', clear: true }] })])).not.toMatch(/so far|yet|may be|might|hidden|missed|suspect|guilt/i);
  });
});

it('the question before an arrest says what it rests on, and what it costs without evidence', () => {
  expect(arrestAsk(off({ grounds: true, discrepancies: [other.text] }))).toEqual(['Arrest this driver?', 'Evidence: Not on the papers: Blank permits ×3.', 'The illegal load is confiscated.']);
  const no = arrestAsk(off()).join(' ');
  // and what one cost its driver, on the board they come back to
  expect(arrestCost('¢250')).toEqual(['Arrested: fined ¢250, back at the depot', 'Load confiscated · contract unpaid · reputation −10']);
  expect(no).toContain('without evidence'); expect(no).toContain('wrongful arrest'); expect(no).toContain('lose 5 professional reputation and up to ¢150 of your pay');
});

it('the driver sees the check under way and only whether each finished one was clear', () => {
  const v: DriverInspection = { stop: 3, role: 'driver', running: { check: 'cargo', leftS: 9, paused: null }, done: [{ check: 'papers', clear: true }] };
  expect(driverCard(v)).toMatchObject({ title: 'Cargo: 9 s left', lines: ['The officer is checking your ship. Wait here', 'Papers: clear'], button: null });
  expect(driverCard({ ...v, running: { check: 'cargo', leftS: 9, paused: 'the officer is away' } }).lines[0]).toBe('Waiting: the officer is away');
  expect(driverCard({ ...v, running: null, done: [] }).lines).toEqual(['Wait here for the officer']);
  expect(takeOverCard({ ship: 4, by: 'cy' })).toMatchObject({ button: 'Take over', lines: ['Held by cy. Finished checks come with it'] });
});

it('a long record turns its pages without losing or repeating a line', () => {
  const p = pagesOf([15, 15, 30, 15, 40, 15], 50);
  expect(p.flat()).toEqual([0, 1, 2, 3, 4, 5]); expect(p).toEqual([[0, 1], [2, 3], [4], [5]]);
  expect(pagesOf([90], 50)).toEqual([[0]]); expect(pagesOf([], 50)).toEqual([[]]);
});
