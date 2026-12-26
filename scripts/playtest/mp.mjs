// The real server, started in the script's own process on loopback with a database of its own, the built client, and
// the scenes the officer scripts stage. Nothing listens beyond the game's own port.
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, page, sleep, until, words } from './lib.mjs';

const freePort = () => new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });

export async function mpServer(seed = 11) {
  const esbuild = await import('esbuild'), vite = await import('vite');
  const engine = join(ROOT, 'dist-playtest/engine.mjs'), client = join(ROOT, 'dist-playtest/client');
  await esbuild.build({ entryPoints: [join(ROOT, 'scripts/playtest/engine.mjs')], bundle: true, platform: 'node', format: 'esm', outfile: engine, logLevel: 'warning' });
  await vite.build({ root: ROOT, logLevel: 'error', build: { outDir: client, emptyOutDir: true } });
  const port = await freePort(), url = `http://127.0.0.1:${port}`, invite = randomBytes(18).toString('hex');
  const { startServer } = await import(join(ROOT, 'server/src/net/main.ts'));
  const s = await startServer({ ST_DB_PATH: join(mkdtempSync(join(tmpdir(), 'playtest-')), 'world.db'), ST_INVITE_CODE: invite, ST_ORIGINS: url,
    ST_PORT: String(port), ST_ENGINE: engine, ST_STATIC_DIR: client, ST_WORLD_SEED: String(seed), ST_CONNECTION_TIMEOUT_SECONDS: '600' });
  await until(() => globalThis.playtestAuthority, 60);
  const a = () => globalThis.playtestAuthority, sim = () => a().sim;
  const seat = (name) => a().allSeats().find((x) => x.name === name);
  const ship = (id) => sim().traffic.vs.find((v) => v.id === id && !v.dead);
  const seg = (road) => sim().net.segs.find((g) => g.name === road);

  return {
    url, invite, close: s.close, seat, ship, seg, a, sim,
    /** put a driver's ship on `road` at `s` in `lane` (the lane past the last is the shoulder), clearing the ambient ships round it */
    put(name, road, at, lane, v, { keep = false } = {}) {
      const st = seat(name), d = st.driver, p = d.veh, g = seg(road), here = g.path.at(at, 0);
      if (!keep) for (const o of sim().traffic.vs) if (!o.isPlayer && Math.hypot(o.x - here.x, o.y - here.y) < 6000) o.dead = true;
      Object.assign(p, { seg: g, s: at, lane, lat: g.laneLat(lane), v, pend: null, state: 'drive', emergency: lane < 0 || lane >= g.lanes, across: null, prevSeg: g, prevS: at, enterS: at, route: [], goal: null });
      p.resetTrail(); d.pstate = 'drive'; d.station = null; Object.assign(d.st, { mode: 'drive', braking: v === 0, speedSet: v === 0 ? 0 : 2 }); st.epoch++;
    },
    /** stand a driver at the Police HQ desk */
    toDesk(name) { const d = seat(name).driver; d.hqDesk = true; sim().parkAtHQ(d, sim().net.policeHQs[0]); seat(name).epoch++; },
    /** a van `ahead` of the driver in their lane */
    van(name, ahead, v) {
      const p = seat(name).driver.veh, o = sim().traffic.add('van', p.seg, p.s + ahead, p.lane, v);
      Object.assign(o, { vDes: v, age: 8, alpha: 1, lcCool: 1e9 });
      return o.id;
    },
    /** give ship `id` a driver who stops when told, carrying what the papers say or (`forged`) more than that */
    papers(id, forged) {
      const who = a().crime.identityOf(ship(id));
      Object.assign(who, { guilty: forged, personality: 'experienced', nerve: 0.5, value: forged ? 1200 : 0, hidden: forged ? { label: 'stims ×3', qty: 3 } : null });
      if (forged) who.short = true; else delete who.short;
    },
    /** a ship broken down in the running lane ahead, as a stranded driver would be */
    breakdown(name, ahead) {
      const id = this.van(name, ahead, 0), v = ship(id), inc = sim().inc.create('breakdown', v.seg, [v], false);
      Object.assign(v, { state: 'crashed', hazard: true, smoke: false, crashAng: 0, pend: null, v: 0 });
      return { id, s: v.s, incident: inc.id };
    },
    /** the officer's standing and the ledger lines behind it, as the books have them */
    books(name) {
      const db = s.persistence.store, account = db.get('SELECT id FROM accounts WHERE name = ?', name).id;
      return {
        officer: db.get('SELECT funds, professional_reputation AS reputation, rank FROM officer_careers WHERE account_id = ?', account),
        lines: db.all("SELECT balance, amount, reason FROM ledger_entries WHERE account_id = ? AND career = 'officer' ORDER BY id", account),
      };
    },
  };
}

/** register a driver with the invite and wait for the game */
export async function signUp(browser, server, name, size = 'desktop') {
  const p = await page(browser, size);
  await p.goto(`${server.url}/?mp`);
  await p.fill('input[name=name]', name); await p.fill('input[name=password]', `${server.invite}-pw`); await p.fill('input[name=invite]', server.invite);
  await p.click('button[name=register]');
  await p.waitForFunction(() => !!(window.__game?.scene.getScene('ui')?.sys.isActive() && window.__game.scene.getScene('world')?.mp), null, { timeout: 180000 });
  await sleep(1500); await p.keyboard.press('Enter', { delay: 200 });
  await until(async () => (await words(p)).length > 0, 90);
  return p;
}
