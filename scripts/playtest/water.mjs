// Trade on the real server with two browsers and the AI traffic and hauliers (C1, C2): a world left quiet for 14
// hours runs short; a desktop and a phone driver see the same water load; one takes it, the other's board drops it;
// the delivery raises the stock and later loads are priced afresh. The last stretch is placed, not driven.
// usage: npm run playtest:water
import { launch, report, sleep, until, words } from './lib.mjs';
import { mpServer, signUp } from './mp.mjs';

const r = report('water'), server = await mpServer(), browser = await launch();
try {
  server.a().quietStep(14 * 3600_000);
  const ada = await signUp(browser, server, 'ada'), bob = await signUp(browser, server, 'bob', 'phone');
  const S = (p) => p.evaluate(() => {
    const w = window.__game.scene.getScene('world'), ui = window.__game.scene.getScene('ui'), d = w.mp.driver;
    return { station: d.station?.id ?? null, money: d.st.money, job: d.st.job && { id: d.st.job.id, to: d.st.job.to, cargo: d.st.job.cargo, pay: d.st.job.pay },
      rows: ui.board?.jobs.filter((j) => !j.locked).map((j) => ({ id: j.id, to: j.to, cargo: j.cargo, pay: j.pay })) ?? null };
  });
  const market = (station) => ada.evaluate((station) => {
    const m = window.__game.scene.getScene('world').mp.market;
    return { water: m.stocks.find((s) => s.station === station && s.commodity === 'water')?.available, pays: m.offers.filter((o) => o.to === station && o.commodity === 'water').map((o) => o.pay).sort() };
  }, station);
  const first = await until(async () => { const a = await S(ada), b = await S(bob); const job = a.rows?.find((x) => /water/i.test(x.cargo) && b.rows?.some((y) => y.id === x.id)); return job && { job, n: a.rows.indexOf(job) + 1 }; }, 120, 1000);
  if (!r.step('both drivers see the same water load', !!first, first?.job ?? { ada: (await S(ada)).rows, bob: (await S(bob)).rows })) throw new Error('no water load on both boards');
  const before = await market(first.job.to);
  r.note('market before', before);
  await r.shot(ada, '1-board'); await r.shot(bob, '1-board-phone');
  const taken = await until(async () => { const s = await S(ada); if (s.job) return s; const i = s.rows?.findIndex((x) => x.id === first.job.id) ?? -1; if (i >= 0) await ada.keyboard.press(String(i + 1), { delay: 150 }); await sleep(2000); return null; }, 60);
  r.step('one driver takes it', taken?.job.id === first.job.id, taken?.job);
  const gone = await until(async () => { const s = await S(bob); return s.rows && !s.rows.some((x) => x.id === first.job.id) ? s : null; }, 60, 1000);
  r.step('it leaves the other driver\'s open board', !!gone && !gone.job, gone?.rows);

  // the run itself is not driven: ada is put just short of the destination's dock
  const [seg, dock] = [...server.sim().dockS].find(([g]) => g.arrStation?.id === first.job.to);
  server.put('ada', seg.name, dock - 700, seg.lanes - 1, 100);
  const done = await until(async () => { const s = await S(ada); if (!s.job && s.station === first.job.to) return s; await ada.keyboard.press('3'); return null; }, 240, 2000);
  r.step('delivered and paid', !!done && done.money > taken.money, done && { paid: done.money - taken.money, quoted: taken.job.pay });
  await sleep(3000);
  r.note('delivery box', await words(ada)); await r.shot(ada, '2-delivered');
  const after = await market(first.job.to);
  r.step('the destination\'s water stock rose', after.water > before.water, { before: before.water, after: after.water });
  r.note('water offers to the destination, pay before and after', { before: before.pays, after: after.pays });
  r.step('no page errors', !ada.errors.length && !bob.errors.length, [...ada.errors, ...bob.errors]);
} catch (e) { r.step('the script ran to the end', false, e.message); }
finally { await browser.close(); await server.close(); r.done(); process.exit(); }
