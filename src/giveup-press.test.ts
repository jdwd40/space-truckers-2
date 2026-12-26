/** When the confirmation for giving up a job takes its answer (#104): by when the press was made, never when it was handled. */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('phaser', async () => {
  const { phaserStub } = await import('./test-phaser');
  return { default: { ...phaserStub.default, Geom: { Rectangle: class { static Contains() { return true; } } } } };
});
vi.mock('./radio', () => ({ radio: {} }));
vi.mock('./audio', () => ({ sfx: { click() {} } }));
import { GIVE_UP_KEY } from './giveup';
import { TAKE_DELAY } from './shadyview';
import { G } from './state';
import { UIScene } from './ui';

/** the question on a page whose frames are drawn when the test says, with its Give up button */
function asked() {
  G.mode = 'drive';
  G.job = { id: 'j', stage: 'deliver' } as unknown as typeof G.job;
  const thing: any = new Proxy({}, { get: (_t, k) => (k === 'height' ? 80 : () => thing) });
  const buttons: (() => void)[] = [], frames: ((at: number) => void)[] = [], given: boolean[] = [], pointer = { downTime: 0 };
  const ui: any = Object.assign(Object.create(UIScene.prototype), {
    u: 1, scale: { width: 1280, height: 720 }, add: { container: () => thing, graphics: () => thing }, root: thing, input: { activePointer: pointer },
    world: { mp: { underworld: null }, sectorOpen: false, pursuits: [], stop: null, giveUpJob: (loaded: boolean) => given.push(loaded) }, modal: null, quoteOpen: false, giveAsk: null,
    txt: () => thing, btn: (_x: number, _y: number, _w: number, _h: number, _l: string, _s: number, run: () => void) => { buttons.push(run); return { c: thing, t: thing }; },
    whenDrawn: (f: (at: number) => void) => frames.push(f),
  });
  ui.askGiveUp();
  const press = (downTime: number) => { pointer.downTime = downTime; buttons[1](); };
  return { ui, press, given, draw: (at: number) => frames.splice(0).forEach((f) => f(at)) };
}

afterEach(() => { G.job = null; });

describe('the answer to giving up', () => {
  it('ignores a press made before the question had been on screen long enough, however late a slow frame handles it', () => {
    const { ui, press, given, draw } = asked();
    press(100); // handled before anything is drawn
    draw(5000); // the first frame took seconds
    vi.spyOn(performance, 'now').mockReturnValue(60_000);
    press(4000); // made before the question could be seen
    press(5000 + TAKE_DELAY - 1);
    expect(given).toEqual([]);
    expect(ui.giveAsk).not.toBeNull();
    press(5000 + TAKE_DELAY);
    expect(given).toEqual([true]);
    expect(ui.giveAsk).toBeNull();
    vi.restoreAllMocks();
  });

  it('is not shut and opened again by a held key', () => {
    const { ui } = asked();
    const before = ui.giveAsk;
    ui.onKey({ key: GIVE_UP_KEY, repeat: true, timeStamp: 1 });
    expect(ui.giveAsk).toBe(before);
  });
});
