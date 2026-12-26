// The wide-road trials (B2 to B5): a loaded truck in the far lane follows the sat-nav to an exit, a turn missed and
// rerouted, and a blocked exit, eastbound and westbound. usage: npm run playtest:lanes [-- portrait]  (DIRS=E or W)
// The truck is placed by hand and frames are stepped by hand: software rendering is too slow for real time.
import { devServer, launch, report } from './lib.mjs';
const mode = process.argv[2] === 'portrait' ? 'portrait' : 'desktop';
const r = report(`lanes-${mode}`), server = await devServer(), url = server.url, shots = `${r.dir}/`;
const b = await launch();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (k, v) => r.note(k, v);
const view = mode === 'portrait' ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 } : { viewport: { width: 1280, height: 720 } };
const profile = JSON.stringify({ money: 9000, earned: 90000, deliveries: 30, hints: Object.fromEntries(['start','merge','roadworks','incident','lanedrop','auto-merge','fuel','crash','pax'].map((k) => [k, true])), up: { tank: 2, bumper: 1, cab: 0 } });

async function open() {
  const ctx = await b.newContext(view);
  const p = await ctx.newPage(); p.errs = [];
  p.on('pageerror', (e) => p.errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && p.errs.push(m.text()));
  await ctx.addInitScript((pr) => { if (!sessionStorage.x) { localStorage.setItem('spacetrucker-v1', pr); sessionStorage.x = 1; } }, profile);
  p.setDefaultNavigationTimeout(180000); await p.goto(url);
  await p.waitForFunction(() => window.__game?.scene.getScene('ui')?.sys.isActive(), null, { timeout: 180000 });
  await sleep(2000);
  return p;
}
/** put a class-3 (heaviest) loaded rig `d` before the trunk's first stack exit, approach section if needed, in `lane` */
const setup = (p, o) => p.evaluate((o) => {
  const g = window.__game.scene.getScene('world'), G = window.G, net = g.net;
  const M1 = net.roads.find((r) => r.name === 'M1'), trunk = (o.dir === 'E' ? M1.f : M1.r)[1];
  const exits = trunk.outs.filter((t) => t.type === 'exit' && t.kind === 'jct' && !t.label.includes('Bypass')).sort((a, b) => b.fromS - a.fromS);
  G.mode = 'drive'; g.driver.st.mode = 'drive'; G.fuel = 1;
  let found = null, exit = null, at = null;
  for (const ex of exits) {
    // place the rig o.d before the diverge, back on the approach section if the trunk is shorter than that
    at = o.d <= ex.fromS ? { seg: trunk, s: ex.fromS - o.d } : { seg: trunk.prev, s: trunk.prev.len - (o.d - ex.fromS) };
    for (const st of net.stations) {
      G.job = { id: 'hp54', cargo: 'Reactor cores', from: 'terra', to: st.id, cls: 3, pay: 1000, dist: 1, stage: 'deliver', target: 9999, elapsed: 0, locked: false, remote: false };
      const p = g.player; p.seg = at.seg; p.s = at.s; p.lane = o.lane; p.lat = at.seg.laneLat(o.lane); p.pend = null;
      g.computeRoute(false);
      if (p.route.includes(ex)) { found = st; exit = ex; break; }
    }
    if (found) break;
  }
  if (!found) return { error: 'no station routes via a stack exit' };
  // these trials are about the exit: clear random roadworks and incidents off M1 so nothing else stops the rig
  for (const sg of [...M1.f, ...M1.r]) sg.blocks = [];
  if (o.block) {
    const edge = exit.side > 0 ? trunk.lanes - 1 : 0;
    trunk.blocks.push({ lane: edge, s0: exit.aux.s0 - 1800, s1: exit.aux.s1 + 50, inc: null });
  }
  g.driver.refreshRig();
  const p = g.player;
  p.seg = at.seg; p.s = at.s; p.lane = o.lane; p.lat = at.seg.laneLat(o.lane); p.v = o.v; p.pend = null; p.sig = 0; p.state = 'drive';
  p.resetTrail(); p.prevSeg = null; p.prevS = 0; p.enterS = at.s;
  g.driver.pstate = 'drive'; g.driver.station = null; g.policeCool = 1e9; /* no speed traps in these trials */ g.driver.st.braking = false; g.driver.st.speedSet = 5;
  p.v = Math.min(o.v, g.driver.desired(p)); // enter at the rig's own cruise speed
  g.computeRoute(false);
  window.__hp54 = { exit, trunk };
  return { v: Math.round(p.v), to: found.name, exit: exit.label, exitTo: exit.to.name, side: exit.side, seg: at.seg.name + '/' + at.seg.lanes, d: o.d, lane: o.lane, bComf: +p.bComf.toFixed(1), trailers: p.trailers.length, route: p.route.map((t) => t.label + ':' + t.type) };
}, o);
/** sim frames by hand (software GL is too slow for real time); stops early on a condition */
const pump = (p, secs, until = 'false') => p.evaluate(([secs, until]) => {
  const g = window.__game.scene.getScene('world'), done = new Function('g', 'H', 'return ' + until);
  let i = 0, t = performance.now();
  for (; i < secs * 30; i++) { t += 33.4; g.update(t, 33.4); window.__game.scene.getScene('ui').update(t, 33.4); if (done(g, window.__hp54)) break; }
  return Math.round(i / 3) / 10;
}, [secs, until]);
const state = (p) => p.evaluate(() => {
  const g = window.__game.scene.getScene('world'), ui = window.__game.scene.getScene('ui'), p = g.player, H = window.__hp54;
  const edge = H.exit.side > 0 ? H.exit.from.lanes - 1 : 0, inAux = p.seg === H.exit.from && p.s >= H.exit.aux.s0 + 5 && p.s < H.exit.fromS - 60;
  const d = p.seg === H.exit.from ? H.exit.fromS - p.s : p.seg === H.trunk.prev ? H.trunk.prev.len - p.s + H.exit.fromS : null;
  return { seg: p.seg.name + '/' + p.seg.kind, ps: g.pstate, lane: p.lane, pend: p.pend, v: Math.round(p.v), d: d === null ? null : Math.round(d), title: ui.navTitle.text, sub: ui.navSub.text, dist: ui.navDist.text, zoom: +g.zoomCur.toFixed(3), next: p.route.find((t) => t.type === 'exit')?.label ?? null, armed: g.armed ? Math.round(g.armed.s0) : null, s: Math.round(p.s), toEdge: p.seg === H.exit.from || p.seg === H.trunk.prev ? Math.abs(edge - (p.pend ?? p.lane)) : null, inAux };
});
const shot = async (p, name) => { await sleep(700); await p.screenshot({ path: `${shots}${mode}-${name}.png` }); return `${mode}-${name}.png`; };
/** move one lane towards the exit with the real control: D on the keyboard, the lane arrow on a touch screen */
/** take the first job on the board with a real click or tap, so no modal is left over the road */
async function accept(p) {
  let at = null;
  for (let k = 0; k < 20 && !at; k++) {
  if (k < 3) await p.keyboard.press('Enter');
  else await p.evaluate(() => { const ui = window.__game.scene.getScene('ui'); if (window.G.mode === 'title') ui.startGame(); });
  await sleep(1500);
  at = await p.evaluate(() => { const all = []; const walk = (l) => l.forEach((o) => { all.push(o); if (o.list) walk(o.list); }); walk(window.__game.scene.getScene('ui').children.list);
    const t = all.find((o) => o.type === 'Text' && o.visible && o.text === 'Accept'); if (!t) return null; const m = t.getWorldTransformMatrix(); return { x: m.tx, y: m.ty }; });
  }
  if (!at) throw new Error('no Accept button');
  if (mode === 'portrait') await p.touchscreen.tap(at.x, at.y); else await p.mouse.click(at.x, at.y);
  let closed = await p.waitForFunction(() => !window.__game.scene.getScene('ui').modal, null, { timeout: 8000, polling: 100 }).then(() => true, () => false);
  if (!closed) {
    // the real click was not handled by software GL's slow frame loop: fire the button's own handler
    acceptFallback++;
    await p.evaluate(() => { const all = []; const walk = (l) => l.forEach((o) => { all.push(o); if (o.list) walk(o.list); }); walk(window.__game.scene.getScene('ui').children.list);
      const t = all.find((o) => o.type === 'Text' && o.visible && o.text === 'Accept'); t.parentContainer.emit('pointerdown', null, 0, 0, {}); });
    closed = await p.waitForFunction(() => !window.__game.scene.getScene('ui').modal, null, { timeout: 8000, polling: 100 }).then(() => true, () => false);
  }
  if (!closed) throw new Error('modal still open after Accept');
  await sleep(500);
}
let fallbacks = 0, presses = 0, acceptFallback = 0;
async function move(p, side) {
  const before = await p.evaluate(() => { const v = window.__game.scene.getScene('world').player; return v.pend ?? v.lane; });
  presses++;
  if (mode === 'portrait') {
    const at = await p.evaluate((i) => { const b = window.__game.scene.getScene('ui').laneBtns[i].c, m = b.getWorldTransformMatrix(); return { x: m.tx, y: m.ty }; }, side > 0 ? 1 : 0);
    await p.touchscreen.tap(at.x, at.y);
  } else await p.keyboard.press(side > 0 ? 'd' : 'a');
  // software GL handles real input on its slow frame loop: give it a moment, then use the same handler directly if it was not seen
  const seen = await p.waitForFunction((b) => { const v = window.__game.scene.getScene('world').player; return (v.pend ?? v.lane) !== b; }, before, { timeout: 1500, polling: 50 }).then(() => true, () => false);
  if (!seen) { fallbacks++; await p.evaluate((d) => window.__game.scene.getScene('world').laneChange(d), side); }
}
const phaseOf = (s) => /Too late|No open way/.test(s.title) ? 'missed' : /now|Exit (right|left) —/.test(s.title) ? 'urgent' : /Get in|Start moving/.test(s.sub) ? 'prepare' : 'early';

for (const dir of (process.env.DIRS ?? 'E,W').split(',')) {
  // 1. loaded truck, far lane (nine changes from the edge lane), full speed, 16 km out: follow the guidance
  let p = await open();
  await accept(p);
  log(`${dir} far-lane setup`, await setup(p, { dir, d: 13000, lane: 0, v: 345 }));
  await pump(p, 1);
  let s = await state(p); log(`${dir} early`, s); log('shot', await shot(p, `${dir}-1-early`));
  let side = (await p.evaluate(() => window.__hp54.exit.side));
  const seen = new Set(['early']);
  for (let k = 0; k < 160; k++) {
    s = await state(p); const ph = phaseOf(s);
    const key = ph + (s.sub.startsWith('Not this') ? '-notthis' : '');
    if (!seen.has(key)) { seen.add(key); seen.add(ph); log(`${dir} ${key}`, s); log('shot', await shot(p, `${dir}-2-${key}`)); }
    if (s.seg.endsWith('ramp')) break;
    // follow the banner: cross towards the exit, then step into the exit lane only once alongside the right one
    if (process.env.TRACE && (ph === 'urgent' || s.toEdge <= 1)) log('  step', { ph, lane: s.lane, pend: s.pend, s: s.s, d: s.d, armed: s.armed, seg: s.seg, sub: s.sub.slice(0, 40) });
    if ((ph === 'prepare' || ph === 'urgent') && (s.toEdge > 0 || s.inAux)) await move(p, side);
    if (process.env.TRACE && s.d !== null && s.d < 2200) {
      for (let j = 0; j < (s.toEdge === 0 ? 2 : 7); j++) { await pump(p, 0.3, 'g.player.seg.kind === "ramp"'); const t = await state(p); log('    fine', { lane: t.lane, pend: t.pend, s: t.s, armed: t.armed, seg: t.seg, ps: t.ps, v: t.v }); if (t.seg.endsWith('ramp')) break; }
    } else await pump(p, s.toEdge === 0 ? 0.6 : 2.2, 'g.player.seg.kind === "ramp"');
  }
  s = await state(p); r.step(`${dir}: from the far lane the guidance leads onto the exit`, s.seg.endsWith('ramp'), s); log('shot', await shot(p, `${dir}-3-taken`));
  log('input', { presses, fallbacks }); presses = fallbacks = 0;
  log('errors', p.errs); await p.context().close();

  // 2. missed turn: far lane, too close to cross safely; stay in lane, then check the new route
  p = await open(); await accept(p);
  log(`${dir} missed setup`, await setup(p, { dir, d: 2900, lane: 0, v: 345 }));
  await pump(p, 0.5); s = await state(p); log(`${dir} too-late`, s); log('shot', await shot(p, `${dir}-4-too-late`));
  await pump(p, 30, 'g.player.s > window.__hp54.exit.fromS + 400 && g.player.seg === window.__hp54.exit.from');
  s = await state(p); r.step(`${dir}: a missed turn is rerouted`, !s.seg.endsWith('ramp') && /new route|Too late/.test(`${s.title} ${s.sub}`) || (!!s.next && !s.seg.endsWith('ramp')), s); log('shot', await shot(p, `${dir}-5-rerouted`));
  log('errors', p.errs); await p.context().close();

  // 3. blocked exit: the edge lane closed over the last stretch and the exit lane
  p = await open(); await accept(p);
  log(`${dir} blocked setup`, await setup(p, { dir, d: 7000, lane: 4, v: 280, block: true }));
  await pump(p, 0.5); s = await state(p); r.step(`${dir}: a blocked exit is told, with another way`, /No open way/.test(s.title), s); log('shot', await shot(p, `${dir}-6-blocked`));
  log('errors', p.errs); await p.context().close();
}
r.note('accept fallbacks', acceptFallback);
await b.close(); await server.close(); r.done();
