// Shared by the playtest scripts: a headless browser, the servers, taps by label and a pass/fail report.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

export const ROOT = resolve(import.meta.dirname, '../..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const SIZES = { desktop: { width: 1280, height: 720 }, phone: { width: 390, height: 844 }, small: { width: 320, height: 568 }, landscape: { width: 844, height: 390 } };

/** the headless browser: CHROMIUM if set, else the newest headless shell that `playwright-core install` left behind */
function executable() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache/ms-playwright');
  const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort() : [];
  for (const d of dirs.reverse()) {
    const bin = join(cache, d, 'chrome-headless-shell-linux64/chrome-headless-shell');
    if (existsSync(bin)) return bin;
  }
  return undefined;
}
export const launch = () => chromium.launch({ headless: true, executablePath: executable(), args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-timer-throttling'] });

/** one run's steps, pictures and verdict, kept in playtest-out/<name> */
export function report(name) {
  const dir = join(ROOT, 'playtest-out', name); mkdirSync(dir, { recursive: true });
  const steps = [];
  const write = () => writeFileSync(join(dir, 'result.json'), JSON.stringify(steps, null, 1));
  return {
    dir,
    step(what, pass, detail) { steps.push({ what, pass: !!pass, detail }); console.log(pass ? 'PASS' : 'FAIL', what, detail === undefined ? '' : JSON.stringify(detail)); write(); return !!pass; },
    note(what, detail) { steps.push({ what, detail }); console.log('note', what, JSON.stringify(detail)); write(); },
    shot: (page, tag) => page.screenshot({ path: join(dir, `${tag}.png`), timeout: 120000 }).catch((e) => console.log('no picture', tag, e.message)),
    done() { const failed = steps.filter((s) => s.pass === false).length; console.log(`${name}: ${failed ? `${failed} step(s) FAILED` : 'all steps passed'} (${dir})`); process.exitCode = failed ? 1 : 0; },
  };
}

/** wait until `f()` is truthy and hand it back, or null after `secs` */
export async function until(f, secs = 60, every = 300) {
  const t0 = Date.now();
  for (;;) { const v = await f(); if (v) return v; if (Date.now() - t0 > secs * 1000) return null; await sleep(every); }
}

/** the solo game on a Vite development server (its `window.G` and `window.__game` are what the scripts read) */
export async function devServer() {
  const { createServer } = await import('vite');
  const server = await createServer({ root: ROOT, logLevel: 'error', server: { host: '127.0.0.1', port: 0, open: false, hmr: false } });
  await server.listen();
  return { url: server.resolvedUrls.local[0], close: () => server.close() };
}

/** a page of its own, at a named size; `touch` follows the size */
export async function page(browser, size = 'desktop', init) {
  const touch = size !== 'desktop';
  const context = await browser.newContext({ viewport: SIZES[size], ...(touch ? { hasTouch: true, isMobile: true } : {}) });
  if (init) await context.addInitScript(init.script, init.arg);
  const p = await context.newPage();
  p.touch = touch; p.errors = [];
  p.setDefaultNavigationTimeout(180000);
  p.on('pageerror', (e) => p.errors.push(e.message));
  return p;
}

/** where the button (or text) starting with `label` is on screen, in the open box or anywhere on the HUD */
export const find = (p, label, nth = 0) => p.evaluate(([label, nth]) => {
  const game = window.__game, ui = game.scene.getScene('ui'), hits = [];
  const walk = (list) => { for (const o of list) { if (!o.visible) continue; if (o.type === 'Text' && o.text.startsWith(label)) hits.push(o); if (o.list) walk(o.list); } };
  walk(ui.modal ? ui.modal.list : ui.children.list);
  const t = hits[nth]; if (!t) return null;
  const m = (t.parentContainer ?? t).getWorldTransformMatrix(), r = game.canvas.getBoundingClientRect(), k = r.width / game.scale.width;
  return { x: r.left + m.tx * k, y: r.top + m.ty * k };
}, [label, nth]);

/** tap or click a button by its label; false if it is not there */
export async function press(p, label, nth = 0) {
  const at = await find(p, label, nth); if (!at) return false;
  if (p.touch) await p.touchscreen.tap(at.x, at.y); else await p.mouse.click(at.x, at.y, { delay: 100 });
  await sleep(1200);
  return true;
}
/** press it, and again if nothing came of it: a slow frame can miss a tap. Throws if `took()` never holds. */
export async function pressUntil(p, label, took, nth = 0, tries = 8) {
  for (let i = 0; i < tries; i++) {
    if (await took()) return;
    await press(p, label, nth); await sleep(1500);
  }
  if (!(await took())) throw new Error(`pressing "${label}" did nothing`);
}
/** every visible word in the open box */
export const words = (p) => p.evaluate(() => {
  const out = [], walk = (list) => { for (const o of list) { if (!o.visible) continue; if (o.type === 'Text') out.push(o.text); if (o.list) walk(o.list); } };
  const ui = window.__game.scene.getScene('ui'); if (ui.modal) walk(ui.modal.list); return out;
});
