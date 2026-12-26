/** The speed buttons and Brake on an upright phone (#97): all on screen, finger sized and clear of everything else. */
import { describe, expect, it } from 'vitest';
import { driveBarLayout, uprightPhone } from './drivebar';
import { patrolPhoneLayout, rigArea, TOUCH_MIN, type Rect } from './patrolhud';

const hit = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** the rest of the HUD as ui.ts lays it out on an upright phone */
function hud(W: number, H: number) {
  const u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720))), NR = Math.round(112 * u);
  const bu = Math.max(u, Math.min(1.1, (W - 16) / 330));
  const banner: Rect = { x: (W - 330 * bu) / 2, y: 232 * u, w: 330 * bu, h: 118 * bu };
  const nav: Rect = { x: W - 22 * u - NR * 2, y: H - 22 * u - NR * 2 - 14 * u, w: NR * 2, h: NR * 2 + 14 * u };
  // the two lane buttons with their caption, centred 64 units up, 100 by 84
  const lanes: Rect = { x: 20 * u, y: H - 128 * u, w: 216 * u, h: 106 * u };
  const cards: Rect[] = [banner, { x: 14 * u, y: 14 * u, w: 300 * u, h: 156 * u }, { x: W - 386 * u, y: 14 * u, w: 372 * u, h: 112 * u }];
  const bar = driveBarLayout(W, H, banner.y + banner.h);
  const patrol = patrolPhoneLayout(W, H, { bottom: H - 136 * u - 14, navLeft: nav.x, top: banner.y + banner.h, banner: banner.y, speedRow: bar.row });
  return { bar, patrol, banner, nav, lanes, cards };
}

describe('the speed row on an upright phone', () => {
  it.each([[320, 568], [360, 640], [375, 667], [390, 844], [430, 932]] as [number, number][])('at %i by %i', (W, H) => {
    expect(uprightPhone(W, H)).toBe(true);
    const { bar, patrol, nav, lanes, cards } = hud(W, H);
    const buttons = [...bar.speeds, bar.brake], shown = [...buttons, bar.limit];
    const others = [nav, lanes, patrol.lights, patrol.siren, patrol.more, rigArea(W, H, false), ...cards];
    expect(bar.speeds.length).toBe(5);
    for (const b of buttons) expect(Math.min(b.w, b.h)).toBeGreaterThanOrEqual(TOUCH_MIN);
    for (const b of shown) {
      expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= W && b.y + b.h <= H).toBe(true);
      for (const o of others) expect(hit(b, o), JSON.stringify([b, o])).toBe(false);
      for (const c of shown) if (c !== b) expect(hit(b, c)).toBe(false);
    }
    // the open manoeuvres never lie over Brake or a speed button
    for (const m of patrol.moves) for (const b of buttons) expect(hit(m, b), JSON.stringify([m, b])).toBe(false);
  });

  it('keeps out of the accident framing where the screen has the height for it', () => {
    for (const [W, H] of [[390, 844], [430, 932]]) {
      const { bar } = hud(W, H);
      expect(hit(bar.row, rigArea(W, H, true))).toBe(false);
    }
  });

  it('leaves landscape phones, tablets and desktop as they were', () => {
    for (const [W, H] of [[568, 320], [844, 390], [932, 430], [768, 1024], [1024, 768], [1280, 720]]) expect(uprightPhone(W, H)).toBe(false);
  });
});
