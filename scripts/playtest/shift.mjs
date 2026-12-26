// One whole duty shift on the real server, by the officer's own keys: start at the HQ desk (D1), a forged manifest
// found and arrested (D4, D5), a clean ship released (D3), a clean one wrongly arrested (D6), a stranded ship
// assisted (D2), the shift ended (D7). Ends by printing pay and reputation beside the ledger lines.
// usage: npm run playtest:shift
import { launch, report, sleep, until, words } from './lib.mjs';
import { mpServer, signUp } from './mp.mjs';

const ROAD = 'Polar Express F';
const r = report('shift'), server = await mpServer(), browser = await launch();
try {
  const p = await signUp(browser, server, 'officer');
  const S = () => p.evaluate(() => {
    const w = window.__game.scene.getScene('world'), ui = window.__game.scene.getScene('ui'), d = w.mp.driver;
    return { patrol: w.onPatrol, lit: !!d.veh.beacons, v: Math.round(d.veh.v), target: w.checkTarget?.id ?? null, stop: w.stop?.state ?? null, insp: w.inspect && { role: w.inspect.role, blocked: !!w.inspect.blocked, done: w.inspect.done.map((x) => `${x.check}: ${x.text}`) },
      calls: w.dispatch?.calls.map((c) => ({ id: c.id, type: c.type })) ?? [], mine: w.dispatch?.mine && { stage: w.dispatch.mine.stage, step: w.dispatch.mine.step }, asking: !!ui.arrestQ, toast: ui.toastBox.visible ? ui.toastT.text : '' };
  });
  const toasts = [];
  /** wait for `f(state)`, doing `act(state)` while it does not hold */
  const wait = async (what, f, secs = 90, act) => {
    const got = await until(async () => { const s = await S(); if (s.toast && toasts.at(-1) !== s.toast) toasts.push(s.toast); if (f(s)) return s; if (act) await act(s); return null; }, secs, 700);
    if (!got) throw new Error(`${what} not reached: ${JSON.stringify(await S())}`);
    return got;
  };
  const key = async (k) => { await p.keyboard.press(k, { delay: 150 }); await sleep(1200); };
  const world = (f, ...args) => p.evaluate(([f, args]) => { window.__game.scene.getScene('world')[f](...args); }, [f, args]);

  // the desk: leave the job board, stand at HQ, take the patrol car
  await wait('board shut', () => true); await key('Escape');
  server.toDesk('officer');
  await until(async () => (await words(p)).some((t) => t.includes('Duty desk')), 60);
  await r.shot(p, '1-desk');
  await wait('on patrol', (s) => s.patrol, 60, () => key('1'));
  r.step('the shift starts at the HQ desk', true);
  const start = server.books('officer');
  r.note('standing at the start', start.officer);

  /** put a van ahead, order it to stop, and pull up beside it */
  const stopVan = async (at, forged) => {
    server.put('officer', ROAD, at, 1, 150);
    const id = server.van('officer', 340, 150); server.papers(id, forged);
    await wait('lights', (s) => s.lit, 40, () => key('l'));
    await wait('order given', (s) => ['ordered', 'complying', 'stopped'].includes(s.stop), 180, async (s) => {
      if (s.target !== id) { const van = server.ship(id); if (s.target !== null) await world('nextShip'); else if (van) server.put('officer', ROAD, van.s - 260, van.lane, 150, { keep: true }); }
      else await key('o');
    });
    await wait('van stopped', (s) => s.stop === 'stopped', 180, async (s) => { const van = server.ship(id), me = server.seat('officer').driver.veh; if (van && van.s - me.s < 150 && s.v > 0) await world('toggleBrake'); });
    const van = server.ship(id), me = server.seat('officer').driver.veh;
    server.put('officer', ROAD, van.s - Math.max(van.totLen, me.totLen) - 20, van.seg.lanes, 0, { keep: true });
    await wait('beside it', (s) => s.insp?.role === 'officer' && !s.insp.blocked, 60);
    return id;
  };
  const check = async (name, k) => (await wait(`${name} check`, (s) => s.insp?.done.some((d) => d.startsWith(`${name}:`)), 120, (s) => key(k))).insp.done.at(-1);
  const arrest = async () => wait('arrest', (s) => !s.insp || s.stop === 'arrested', 90, async (s) => { if (s.asking) await key('Enter'); else await key('y'); });
  const ledger = () => server.books('officer');
  /** one case, with what it did to the books; a failure is reported and the shift goes on */
  const step = async (what, f) => {
    const before = ledger().lines.length;
    try { const detail = await f(); await sleep(3000); r.step(what, true, { ...detail, ledger: ledger().lines.slice(before) }); }
    catch (e) { r.step(what, false, e.message); await r.shot(p, `failed-${what.slice(0, 20).replace(/\W+/g, '-')}`); }
  };

  await step('a forged manifest is found and its driver arrested', async () => {
    await stopVan(3000, true);
    const papers = await check('papers', 'z'), cargo = await check('cargo', 'x');
    if (!/More aboard/.test(cargo)) throw new Error(cargo);
    await r.shot(p, '2-forged');
    await arrest();
    return { papers, cargo };
  });
  await step('a clean ship is inspected and released', async () => {
    await stopVan(8000, false);
    const papers = await check('papers', 'z'), cargo = await check('cargo', 'x');
    await wait('released', (s) => !s.insp && s.stop !== 'stopped', 90, () => key('o'));
    return { papers, cargo, toast: toasts.at(-1) };
  });
  await step('arresting a clean driver is a wrongful arrest, and costs', async () => {
    await stopVan(13000, false);
    await check('cargo', 'x');
    await arrest();
    const said = await wait('told', (s) => /Wrongful/.test(s.toast) || toasts.some((t) => /Wrongful/.test(t)), 40);
    return { toast: toasts.find((t) => /Wrongful/.test(t)) ?? said.toast };
  });
  await step('a stranded ship is called in and assisted', async () => {
    server.put('officer', ROAD, 18000, 1, 0);
    const wreck = server.breakdown('officer', 500);
    const call = (await wait('call', (s) => s.calls.some((c) => c.type === 'stranded'), 90)).calls.find((c) => c.type === 'stranded');
    await world('callControl', { k: 'call', do: 'accept', id: call.id });
    server.put('officer', ROAD, wreck.s - 160, server.seg(ROAD).lanes, 0, { keep: true });
    await wait('lights', (s) => s.lit, 40, () => key('l'));
    await wait('recovery arranged', (s) => s.mine?.stage === 'hold' || toasts.some((t) => /Service recorded/.test(t)), 120, async (s) => { if (s.mine?.stage === 'act') await key('g'); });
    await r.shot(p, '3-assist');
    await wait('service recorded', (s) => toasts.some((t) => /Service recorded/.test(t)), 300);
    return { toast: toasts.find((t) => /Service recorded/.test(t)) };
  });
  await step('the shift ends at the desk', async () => {
    server.toDesk('officer');
    await until(async () => (await words(p)).some((t) => t === 'End shift'), 60);
    await wait('off duty', (s) => !s.patrol, 90, () => key('Enter'));
    await r.shot(p, '4-ended');
    return {};
  });

  const end = server.books('officer');
  const sum = (b) => end.lines.filter((l) => l.balance === b).reduce((n, l) => n + l.amount, 0);
  r.note('standing at the end', end.officer);
  r.note('ledger lines', end.lines);
  r.step('funds and reputation match the ledger', end.officer.funds === sum('funds') && end.officer.reputation === sum('professional_reputation'),
    { funds: end.officer.funds, fundsLines: sum('funds'), reputation: end.officer.reputation, reputationLines: sum('professional_reputation') });
  r.step('no page errors', !p.errors.length, p.errors);
} catch (e) { r.step('the script ran to the end', false, e.message); }
finally { await browser.close(); await server.close(); r.done(); process.exit(); }
