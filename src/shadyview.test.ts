/** The illegal work screens (#63): what they say, what they never hint at, and that every button stays on screen. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({ default: { Events: { EventEmitter: class { emit() {} } }, Scene: class {} } }));

import { boardLayout, boardUnits } from './boardlayout';
import { MARK, TAKE_DELAY, cardLine, linesOf, listLayout, mayTake, papersText, reviewLayout, reviewLines, REVIEW, standingLine, standingNews, stripText } from './shadyview';
import { refusedJob } from './boardgate';
import { UNDERWORLD, type IllicitView } from './underworld';
import { WorldScene } from './world';
import type { Job } from './sim/rules';
import { Authority } from './multiplayer/authority';
import { LocalNet } from './multiplayer/link';

const money = (n: number) => `¢${n}`, nameOf = (id: string) => `<${id}>`;
const illicit = (o: Partial<IllicitView> = {}): IllicitView => ({
  source: 'market', goods: 'contraband', risk: 2, contact: null, truth: { label: 'Cloned drive parts', qty: 14 }, declared: { label: 'Water', qty: 14 },
  manifest: 'forged', compartment: false, gain: 4, lose: 5, cancel: 1, ...o,
});
const job = (x: IllicitView, o: Partial<Job> = {}) => ({ id: 'c_1', from: 'glacier', to: 'harbor', cargo: `${x.truth.label} ×${x.truth.qty}`, pay: 1890, dist: 48200, target: 600, cls: 1, illegal: x, ...o }) as unknown as Job;
const sizes: [number, number][] = [[568, 320], [600, 400], [667, 375], [844, 390], [320, 568], [375, 553], [390, 844], [430, 932], [1280, 720], [1920, 1080]];
const hud = (W: number, H: number) => Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720)));

describe('the words for illegal work', () => {
  it('marks it in words on the board, and shows no button to a driver with nothing to see', () => {
    expect(stripText([job(illicit())], 0, money, false)).toBe('⚠ ILLEGAL work here: 1 · up to ¢1890 ▸');
    expect(stripText([], 12, money, true)).toBe('Underworld standing 12 (I) ▸');
    expect(stripText([], 0, money, true)).toBeNull();
    expect(MARK).toContain('ILLEGAL');
  });

  it('gives risk, pay, true load, papers and conditions before anything is agreed', () => {
    const x = illicit({ source: 'contact', risk: 3, contactName: 'Moth', compartment: true, gain: 7, lose: 8 });
    const all = reviewLines(job(x, { remote: true } as Partial<Job>), x, { from: 'A', to: 'B', run: '48 km', pay: '¢1890' }).map((l) => l.join(': ')).join('\n');
    for (const s of ['¢1890', 'high risk (3 of 3)', 'Contact: Moth', 'Cloned drive parts ×14, in a hidden compartment', 'Forged: they say Water ×14', 'Collect at A, deliver to B', 'Standing +7', 'standing −8']) expect(all).toContain(s);
    expect(all).not.toMatch(/given up/i); // nothing in the game gives a job up yet
    expect(papersText(illicit({ manifest: 'short', declared: { label: 'Ore', qty: 3 } }))).toBe('They admit to only Ore ×3');
    expect(cardLine(x)).toBe('Illegal · papers say Water ×14');
  });

  it('names the contacts met, and says nothing of any other', () => {
    const [moth, ...others] = UNDERWORLD.contacts;
    const rec = (standing: number, met: readonly { id: string; name: string; station: string }[]) => ({ standing, contacts: met.map(({ id, name, station }) => ({ id, name, station })) });
    const none = standingLine(rec(9, []), nameOf);
    expect(none).toBe('Underworld standing 9');
    expect(standingLine(null, nameOf)).toBe('Underworld standing 0');
    const one = standingLine(rec(12, [moth]), nameOf);
    expect(one).toBe('Underworld standing 12 · Contacts: Moth (<vesta>)');
    const news = standingNews(rec(9, []), rec(13, [moth]), nameOf)!;
    expect(news).toBe('Underworld standing 13 (+4) · Moth at <vesta> will deal with you now');
    for (const s of [one, news]) for (const c of others) expect(s).not.toContain(c.name);
    // joining, or losing standing, is no news of a new contact
    expect(standingNews(null, rec(13, [moth]), nameOf)).toBeNull();
    expect(standingNews(rec(13, [moth]), rec(8, []), nameOf)).toBeNull();
  });
});

describe('the pages on every screen', () => {
  it.each(sizes)('at %i by %i the board with its button, the list and the review all fit', (W, H) => {
    for (const delivered of [0, 1, 2] as const) {
      const c = { jobs: 3, stock: true, delivered, shady: true }, l = boardLayout(W, H, hud(W, H), c);
      expect(boardUnits(l, c) * l.u).toBeLessThanOrEqual(H - 12 + 0.01);
      expect(l.u).toBeGreaterThan(0.5);
    }
    for (const n of [0, 1, 2, 3, 4]) {
      const l = listLayout(W, H, hud(W, H), n);
      expect(l.h * l.u).toBeLessThanOrEqual(H - 12 + 0.01);
      expect(l.w * l.u).toBeLessThanOrEqual(W);
      expect(l.headH + n * l.rowH + l.footH).toBeLessThanOrEqual(l.h);
    }
    const x = illicit({ source: 'contact', contactName: 'The Ferryman', compartment: true, risk: 3 });
    const lines = reviewLines(job(x, { remote: true } as Partial<Job>), x, { from: 'Glacier Outpost', to: 'Kestrel Station', run: '48.2 km, bonus if under 12 min', pay: '¢1,890' }), r = reviewLayout(W, H, hud(W, H), lines);
    expect(r.h * r.u).toBeLessThanOrEqual(H - 12 + 0.01);
    expect(r.u).toBeGreaterThan(0.5);
    const body = lines.reduce((n, [, s]) => n + linesOf(s, r.w - 2 * r.pad - REVIEW.label) * REVIEW.line + REVIEW.gap, 0);
    expect(r.headH + body + r.footH).toBeLessThanOrEqual(r.h + 0.01);
  });
});

describe('taking one', () => {
  it('needs a press made after the review has been on screen for a moment, however slow the frames', () => {
    expect(mayTake(null, 99_999)).toBe(false);
    expect(mayTake(5000, 4900)).toBe(false); // down before the page was drawn, though handled after it
    expect(mayTake(5000, 5000 + TAKE_DELAY - 1)).toBe(false);
    expect(mayTake(5000, 5000 + TAKE_DELAY)).toBe(true);
  });

  it('gives a plain reason for any refusal of a job', () => {
    expect(refusedJob('illegal', 'that job is not on offer here')).toBe('That job has just gone. Here is what is left.');
    for (const code of ['stale', 'rate', 'bad-request']) { expect(refusedJob(code, 'input too old')).toMatch(/did not get through. Please choose again/); expect(refusedJob(code, 'input too old')).not.toContain('too old'); }
  });

  it.each([['illegal', true], ['legal', false]] as const)('says why when the %s job has just gone, and brings the board back without it', (_, illegal) => {
    const net = new LocalNet(new Authority({ seed: 11, populate: false }));
    const ada = net.connect('a1', 'ada', { rttMs: 60, station: 'harbor' }), bob = net.connect('a2', 'bob', { rttMs: 60, station: 'harbor' });
    net.run(1);
    const rows = (c: typeof ada) => (illegal ? c.lastBoard!.illegal! : c.lastBoard!.jobs), id = rows(ada).find((j) => !j.locked)!.id;
    const ask = { k: 'accept' as const, job: id, ...(illegal && { illegal: true as const }) };
    ada.driver.drain();
    bob.control(ask); net.run(0.02); ada.driver.st.mode = 'drive'; ada.control(ask); net.run(1);
    const ev = ada.driver.drain();
    expect(bob.driver.st.job?.id).toBeTruthy();
    expect(ada.driver.st.job).toBeNull();
    expect(ev.filter((e) => e.kind === 'toast').map((e) => (e as { msg: string }).msg)).toContain('That job has just gone. Here is what is left.'); // traffic may add a message of its own
    expect(ev.some((e) => e.kind === 'board')).toBe(true);
    expect((ada.lastBoard!.illegal ?? []).concat(ada.lastBoard!.jobs).some((j) => j.id === id)).toBe(false);
  });

  it('keeps a change of standing that came in a snapshot the page skipped over', () => {
    const authority = new Authority({ seed: 11, populate: false }), net = new LocalNet(authority);
    const ada = net.connect('a1', 'ada', { rttMs: 20, station: 'harbor' });
    net.run(1);
    expect(ada.underworld?.standing).toBe(0);
    // sent once, in the first snapshot after the change; the page then stands still while many more arrive
    authority.seat('a1')!.standing = 12;
    net.run(1, 1);
    expect(ada.underworld).toEqual({ standing: 12, contacts: [{ id: 'moth', name: 'Moth', station: 'vesta' }] });
  });

  it('sends illegal: true for an illegal job only, and the authority gives it to its driver', () => {
    const s = new WorldScene(), sent: unknown[] = [];
    Object.defineProperty(s, 'mp', { value: { control: (a: unknown) => sent.push(a) }, writable: true, configurable: true });
    Object.defineProperty(s, 'drainEvents', { value: () => {} });
    s.acceptJob(job(illicit())); s.acceptJob({ ...job(illicit()), illegal: undefined } as Job);
    expect(sent).toEqual([{ k: 'accept', job: 'c_1', illegal: true }, { k: 'accept', job: 'c_1' }]);

    const net = new LocalNet(new Authority({ seed: 11, populate: false })), ada = net.connect('a1', 'ada', { rttMs: 20, station: 'harbor' });
    net.run(1);
    const offer = ada.lastBoard!.illegal!.find((j) => !j.locked)!;
    ada.control({ k: 'accept', job: offer.id, illegal: true });
    net.run(1);
    expect(ada.driver.st.job?.illegal?.truth).toEqual(offer.illegal!.truth);
  });
});
