// The solo game: an old save loads and saves again (A4), a rig upgrade is bought and kept (A7), pause (A6),
// running out of fuel and an accident are both recovered from (A8). usage: npm run playtest:solo
import { devServer, launch, page, pressUntil, report, sleep, until, words } from './lib.mjs';

/** a save exactly as the game wrote it before the expansion (commit 538e411): same key, same fields */
const OLD_SAVE = { money: 5200, earned: 7400, deliveries: 12, hints: { start: true, merge: true }, up: { tank: 1, bumper: 0, cab: 2 } };

const r = report('solo'), server = await devServer(), browser = await launch();
try {
  const p = await page(browser, 'desktop', { script: (save) => { if (!sessionStorage.seeded) { localStorage.setItem('spacetrucker-v1', JSON.stringify(save)); sessionStorage.seeded = '1'; } }, arg: OLD_SAVE });
  const state = () => p.evaluate(() => {
    const G = window.G, w = window.__game.scene.getScene('world'), d = w.sim.drivers[0];
    return { money: G.money, earned: G.earned, deliveries: G.deliveries, up: { ...G.up }, fuel: G.fuel, mode: G.mode, paused: G.paused, job: G.job?.cargo ?? null,
      pstate: d.pstate, ship: d.veh.state, v: Math.round(d.veh.v), s: Math.round(d.veh.s), road: d.veh.seg.name };
  });
  const saved = () => p.evaluate(() => JSON.parse(localStorage.getItem('spacetrucker-v1')));
  const boot = async () => {
    await p.waitForFunction(() => window.__game?.scene.getScene('ui')?.sys.isActive(), null, { timeout: 180000 });
    await sleep(2000); await p.keyboard.press('Enter');
    await until(async () => (await state()).mode === 'board', 60);
  };
  await p.goto(server.url); await boot();
  const a = await state();
  r.step('the old save loads', a.money === OLD_SAVE.money && a.earned === OLD_SAVE.earned && a.deliveries === OLD_SAVE.deliveries && a.up.tank === 1 && a.up.cab === 2, a);

  // the garage: the bumper is the one with no level yet
  await pressUntil(p, 'Rig Garage', async () => (await words(p)).some((t) => t.startsWith('Back to the job board')));
  await r.shot(p, '1-garage');
  const before = await state();
  await pressUntil(p, 'Buy ', async () => (await state()).up.bumper > before.up.bumper, 1);
  const after = await state(), kept = await saved();
  r.step('an upgrade is bought, charged and saved', after.up.bumper === before.up.bumper + 1 && after.money < before.money && kept.up.bumper === after.up.bumper && kept.money === after.money, { paid: before.money - after.money, up: after.up });
  await p.reload(); await boot();
  const again = await state();
  r.step('the save loads again with the upgrade', again.money === after.money && again.up.bumper === after.up.bumper && again.deliveries === OLD_SAVE.deliveries, { money: again.money, up: again.up });

  await p.keyboard.press('1');
  await until(async () => (await state()).mode === 'drive', 30);
  const drive = () => until(async () => { const s = await state(); if (s.v > 60) return s; await p.keyboard.press('3'); return null; }, 90, 1500);
  await drive();
  await p.keyboard.press('p'); await sleep(500);
  const held = await state(); await sleep(3000); const still = await state();
  r.step('pause holds the truck', held.paused && still.s === held.s, { at: held.s, later: still.s });
  await p.keyboard.press('p');

  // out of fuel: the tank is emptied by hand; the rescue is the game's own
  await drive();
  await p.evaluate(() => { window.__game.scene.getScene('world').sim.drivers[0].st.fuel = 0.002; });
  const broke = await until(async () => { const s = await state(); return s.ship === 'crashed' && s.fuel === 0 ? s : null; }, 120);
  r.step('an empty tank breaks the truck down', !!broke, broke ?? await state());
  await r.shot(p, '2-out-of-fuel');
  const rescued = await until(async () => { const s = await state(); return s.ship !== 'crashed' && s.fuel > 0.2 ? s : null; }, 600, 2000);
  r.step('the rescue leaves a quarter tank and the truck can go on', !!rescued && !!(await drive()), rescued ?? await state());

  // an accident: a van is stopped just ahead in the truck's own lane
  await p.evaluate(() => {
    const w = window.__game.scene.getScene('world'), v = w.sim.drivers[0].veh;
    const van = w.traffic.add('van', v.seg, v.s + 260, v.lane, 0); van.v = 0; van.vDes = 0; van.lcCool = 1e9; van.age = 8; van.alpha = 1;
  });
  const crashed = await until(async () => { const s = await state(); return s.ship === 'crashed' ? s : null; }, 120);
  r.step('running into a stopped ship is an accident', !!crashed, crashed ?? await state());
  await r.shot(p, '3-accident');
  const cleared = await until(async () => { const s = await state(); return s.ship !== 'crashed' && s.pstate === 'drive' ? s : null; }, 600, 2000);
  r.step('the police clear it and the truck drives on', !!cleared && !!(await drive()), cleared ?? await state());
  r.step('no page errors', !p.errors.length, p.errors);
} catch (e) { r.step('the script ran to the end', false, e.message); }
finally { await browser.close(); await server.close(); r.done(); }
