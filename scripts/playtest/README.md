# Playtest scripts

Headless browser runs for the acceptance checks of #75. Run one at a time: each takes minutes and a few CPU cores.

Once, after `npm ci`: `npx playwright-core install chromium-headless-shell` (or set `CHROMIUM` to a browser).

| Command | Checks | What it does | State |
| --- | --- | --- | --- |
| `npm run playtest:solo` | A4, A6, A7, A8 | old save loads and saves, upgrade, pause, out of fuel, accident | old save, upgrade, reload, pause and empty-tank breakdown passed; rescue and accident not run |
| `npm run playtest:shift` | D1 to D7 | one duty shift: forged manifest, release, wrongful arrest, assist, books against the ledger | partly run: forged manifest, arrest, release and ledger passed. Known fault: the wrongful-arrest step asks for the cargo check without the papers check first |
| `npm run playtest:lanes` (`-- portrait`) | B2 to B5 | loaded truck across ten lanes, missed and blocked exits | never run |
| `npm run playtest:water` | C1, C2 | two drivers and the AI: a shortage, one load, delivery, new stock and pay | never run |

Not written yet: pursuits and camera reacquisition (D10 to D14), simultaneous claims (D8), roadworks (A9).

Each run prints PASS or FAIL per step and leaves `result.json` and pictures in `playtest-out/<name>/`.

`solo` and `lanes` use a Vite development server. `shift` and `water` build the client into `dist-playtest/` and start
the real server inside the script, on loopback, with a new database. To stage scenes they bundle `engine.mjs`, which
keeps a handle on the running authority; the shipped engine bundle has no such thing.
