import { boardLayout } from './boardlayout';
import { CARD_EXTRA, MARK, REVIEW, TAKE_DELAY, cardLine, listLayout, mayTake, reviewLayout, reviewLines, riskText, sourceText, standingLine, standingNews, stripText } from './shadyview';
import { giveBarred, GIVE_UP_KEY, GIVE_YES_KEY, giveRow, giveTextWidth, giveUpBox, giveUpLines } from './giveup';
import type { UnderworldRec } from './multiplayer/protocol';
import { backupButton, backupLine } from './sim/backup';
import { ANSWER_MS, CHECK_KEY, INTEL_KEY, NEWS_MS, answerLines, descText } from './intelview';
import { END_GUARD_MS, FOLLOW_KEY, NEXT_SHIP_KEY, PLACE_KEYS, SHIP_CHOICES, STOP_KEY, choiceGrid, openStop, placeFace, shipChoiceLayout, shipName, stopCard, stopCardLayout, type ShipChoice, cardWords } from './stopview';
import { INSPECT_CHOICES, INSPECT_KEY, arrestAsk, arrestCost, choiceFace, choiceLive, driverCard, pagesOf, recordCard, recordLayout, takeOverCard, type InspectChoice } from './inspectview';
import type { OfficerInspection } from './sim/inspection';
import { SURRENDER_KEY, endedFor, endedStrip, ownPursuit, ownWarning, pursuitStrip, suspectCard, wantedList, warningCard, chaseCard, pursuitNear, type PursuitCard } from './pursuitview';
import { SUPPORT_KEY, SUPPORT_W, blockPassed, supportFace } from './supportview';
import { SUPPORT_DOS, type PursuitView, type SupportDo } from './sim/pursuit';
import { ASSIST_KEY, CALL_KEY, CALL_NEWS_MS, HANDBACK_KEY, canAssist, mineStrip, newsStrip, sceneCard, waitingStrip, type SceneButton } from './callview';
import { LOOKUP, type Registration } from './sim/sightings';
import { driveBarLayout, uprightPhone, type DriveBar } from './drivebar';
import Phaser from 'phaser';
import { DUTY_KEY, dutyCard, dutyCardBox, dutyLayout, dutySheet, deskButtons, overCard, OVER_MS, type SheetButton } from './dutyview';
import { CAREER_KEY, careerBlocks, careerLayout, lockedRow, lockSize, paginate, shortLock, type CareerButton, type Tone } from './careerview';
import type { DutyStatement } from './sim/duty';
import { boardStillWanted } from './boardgate';
import { dockStockLine, emptyBoardText, landedLine } from './marketview';
import type { Landed, MarketWire } from './market';
import { WorldScene, type RepairQuote } from './world';
import { G, SPEEDS, CLASSES, RANKS, Job, bus, rankOf, money, distTxt, save, toast, UP, UPGRADES, nextUpgrade, PAX_MAX, PAX_PAY } from './state';
import { Station } from './network';
import { clamp } from './geom';
import { sfx } from './audio';
import { ZoneDef } from './zones';
import { radio } from './radio';
import { FONT } from './render';
import { fleetVehicle, type HQDesk } from './sim/fleet';
import { satNavGuidance, InsteadCache, type SatNavGuidance, type GuidanceTone } from './guidance';
import type { Trans } from './network';
import { PATROL_MOVES, type PatrolMove } from './sim/patrol';
import { TOUCH_MIN, MOVE_KEY, MOVE_LABEL, LIGHTS_KEY, SIREN_KEY, PATROL_HELP, moveDimmed, patrolCompact, BACKUP_KEY, BACKUP_TONE, askBackup, backupFace, patrolKey, patrolPhoneLayout, patrolStatus, toggle, type Rect, type PatrolAction, type ToggleWait } from './patrolhud';

const PANEL = 0x111a33, EDGE = 0x3c5a9a, CYAN = 0x5ad8ff;
/** sat-nav title colour and side bar by urgency (#54) */
const TONE_TITLE: Record<GuidanceTone, string> = { calm: '#ffffff', prepare: '#ffffff', urgent: '#ffe27a', missed: '#ffb4a0' };
const TONE_EDGE: Record<GuidanceTone, number> = { calm: CYAN, prepare: CYAN, urgent: 0xffd24a, missed: 0xff7a5a };

/** ms a job board's rows are on screen before its number keys answer */
const BOARD_KEY_DELAY = 600;

type Btn = { c: Phaser.GameObjects.Container; g: Phaser.GameObjects.Graphics; t: Phaser.GameObjects.Text; w: number; h: number; draw: (fill: number, stroke: number, alpha?: number) => void };

/** a button on the card in the sat-nav banner's place */
interface CardAct { label: string; live: boolean; run: () => void }

export class UIScene extends Phaser.Scene {
  world!: WorldScene;
  u = 1;
  root!: Phaser.GameObjects.Container;
  speedBtns: Btn[] = [];
  brakeBtn!: Btn;
  laneBtns: Btn[] = [];
  /** patrol controls (#61): shown only on a shift in a department car */
  patrolC!: Phaser.GameObjects.Container; patrolT!: Phaser.GameObjects.Text; patrolU = 1;
  patrolBtns: { lights?: Btn; siren?: Btn; /** on a phone: opens and closes the manoeuvres */ more?: Btn; backup?: Btn; check?: Btn; /** desktop: orders or ends a stop */ stop?: Btn; /** the choices for the ship ahead (#66) */ ship?: Partial<Record<ShipChoice, Btn>>; /** the choices at a stopped vehicle (#67) */ inspect?: Partial<Record<InspectChoice, Btn>>; moves: Partial<Record<PatrolMove, Btn>> } = { moves: {} };
  /** on a phone, whether the manoeuvres are open */
  patrolOpen = false;
  /** the backup status line (#62): its text and, on a phone, the chip behind it */
  backupT!: Phaser.GameObjects.Text; backupG: Phaser.GameObjects.Graphics | null = null; backupR: Rect = { x: 0, y: 0, w: 0, h: 0 };
  patrolWait: ToggleWait | null = null;
  /** when the last two patrol controls were asked, and the toast last shown: a refusal toast goes once the state moves on */
  patrolAsked: [number, number] = [-1, -1]; toastAt = -1; patrolSeen = '';
  limitG!: Phaser.GameObjects.Graphics; limitT!: Phaser.GameObjects.Text;
  speedT!: Phaser.GameObjects.Text;
  moneyT!: Phaser.GameObjects.Text; rankT!: Phaser.GameObjects.Text; rankBar!: Phaser.GameObjects.Graphics;
  /** giving a job up (#104): the card's row and its press area, and the confirmation while it is open */
  private giveT!: Phaser.GameObjects.Text; private giveZ!: Phaser.GameObjects.Zone;
  private giveAsk: { key: string; /** when it was first drawn (browser time) */ shown: number | null; box: Phaser.GameObjects.Container } | null = null;
  jobT!: Phaser.GameObjects.Text; jobSub!: Phaser.GameObjects.Text; jobG!: Phaser.GameObjects.Graphics;
  paxG!: Phaser.GameObjects.Graphics; paxT!: Phaser.GameObjects.Text; paxSub!: Phaser.GameObjects.Text;
  fuelBar!: Phaser.GameObjects.Graphics; fuelT!: Phaser.GameObjects.Text;
  navG!: Phaser.GameObjects.Graphics; navTitle!: Phaser.GameObjects.Text; navSub!: Phaser.GameObjects.Text; navDist!: Phaser.GameObjects.Text;
  navOverlay!: Phaser.GameObjects.Image; navRing!: Phaser.GameObjects.Graphics;
  warnBox!: Phaser.GameObjects.Container; warnT!: Phaser.GameObjects.Text;
  toastBox!: Phaser.GameObjects.Container; toastT!: Phaser.GameObjects.Text; toastG!: Phaser.GameObjects.Graphics; toastTimer = 0;
  hintBox!: Phaser.GameObjects.Container; hintT!: Phaser.GameObjects.Text; hintG!: Phaser.GameObjects.Graphics; hintTimer = 0;
  muteBtn!: Btn;
  mapBtn!: Btn;
  modal: Phaser.GameObjects.Container | null = null;
  /** the repair bay quote on screen, if any: it is answered with its buttons, Enter (authorise) or Esc (decline) */
  quoteOpen = false;
  /** the job board on screen, if any: its rows, since when they have been these, and the market it was drawn with (#58) */
  board: { jobs: Job[]; rows: string; since: number; market: MarketWire | null } | null = null;
  /** the Police HQ desk on screen, if any (#60): its buttons, 1–4, Enter, A/D and Esc answer it */
  hqDesk: HQDesk | null = null;
  /** the duty statement on screen, if any (#72): the shifts it can show, which one and which page, and the HQ desk it lies over */
  sheet: { list: DutyStatement[] | null; at: number; page: number; desk: HQDesk | null; seen: string } | null = null;
  /** the career page of the HQ desk, if open (#73): the desk it goes back to, and which page */
  career: { desk: HQDesk; page: number; pages: number } | null = null;
  /** the promotion already announced on this visit */
  private promoSeen = '';
  /** the shift last seen under way, and one that has ended and whose statement has not been shown yet */
  private shiftSeen: number | null = null; private shiftOver = false;
  /** a shift just ended, told on the job card: since when (browser time) */
  private over: { at: number } | null = null;
  /** the job card is showing duty pay, or that a shift is over */
  private cardOnDuty = false;
  navC = { x: 0, y: 0, R: 100 };
  banner = { x: 0, y: 0, w: 0, h: 0 };
  /** the sat-nav banner's own scale: larger than the rest of the HUD on a narrow portrait screen, where it would be unreadable (#54) */
  bu = 1;
  last: Record<string, string> = {};
  pendingBoard: { st: Station; jobs: Job[]; summary: any; illegal: Job[] } | null = null;
  /** the illegal work page that is open (#63): the list, or the review of one offer */
  shady: { job: Job | null; since: number; /** when it was first drawn (browser time) */ shown: number | null } | null = null;
  private standingSeen: UnderworldRec | null = null;
  /** the job board opened by Back from the illegal pages, and when it was first drawn: a second tap on Back must not choose from it */
  private returned: { shown: number | null } | null = null;
  // "Entering <zone>" title card: shown when driving, queued otherwise, never repeated for the same zone within 60 s
  zoneCard!: Phaser.GameObjects.Container; zoneName!: Phaser.GameObjects.Text; zoneTag!: Phaser.GameObjects.Text;
  // the card runs on the wall clock (not frame deltas, which Phaser smooths and clamps): zoneCardAt is when it opened,
  // pushed forward while the game is paused so the card freezes with everything else
  zoneCardAt = -1; zoneCardZone: ZoneDef | null = null; pendingZone: ZoneDef | null = null; zoneShownAt: Record<string, number> = {};
  wallLast = 0;
  // trucker radio panel under the fuel gauge
  radioG!: Phaser.GameObjects.Graphics; radioT!: Phaser.GameObjects.Text; radioHint!: Phaser.GameObjects.Text; radioCap!: Phaser.GameObjects.Text; radioVol!: Phaser.GameObjects.Graphics;

  constructor() { super('ui'); }

  create() {
    // the HUD renders after (above) the world scene whatever depth a world object has; make that explicit
    this.scene.bringToTop();
    this.world = this.scene.get('world') as unknown as WorldScene;
    radio.world = this.world;
    // dev only: poke the radio from the console, e.g. `__radio.next()`
    if (import.meta.env.DEV) (window as any).__radio = radio;
    this.build();
    this.scale.on('resize', () => this.time.delayedCall(30, () => this.build()));
    bus.on('toast', (m: string, c: string, d: number) => this.showToast(m, c, d));
    bus.on('hint', (m: string) => this.showHint(m));
    bus.on('hintHide', () => { if (this.hintTimer > 0.5) this.hintTimer = 0.5; });
    bus.on('repairQuote', (q: RepairQuote) => this.openQuote(q));
    bus.on('hqDesk', (d: HQDesk) => this.openHQ(d));
    bus.on('board', (st: Station, jobs: Job[], summary: any, illegal: Job[] = []) => { this.pendingBoard = { st, jobs, summary, illegal }; 
      // in real time: the game's clock counts a slow frame as a short one, and the driver would wait at a bare dock
      window.setTimeout(() => this.openBoard(), summary ? 900 : 200); });
    bus.on('zone', (z: ZoneDef) => { this.pendingZone = z; });
    // the sector map covers the whole screen: hide the HUD under it and bring it back as it was
    bus.on('sectormap', (open: boolean) => this.root.setVisible(!open));
    bus.on('lookup', (reg: Registration | null) => { if (!reg) this.showToast('No answer: that ship is out of reach now', '#ffd27a', 3000); });
    bus.on('police', (reason: string, fine: number) => this.showToast(fine > 0 ? `🚓 Pulled over: ${reason} — fined ${money(fine)}` : `🚓 Pulled over: ${reason} — just a warning this time!`, '#ffb4b4', 5000));
    // a tap on a ship on the road picks it, for an officer
    this.input.on('pointerdown', (p: Phaser.Input.Pointer, over: unknown[]) => { if (!over.length && !this.modal && !this.world.sectorOpen && this.world.chooseShipAt(p.x, p.y, TOUCH_MIN / 2)) { sfx.click(); this.askPlaces(); } });
    const kb = this.input.keyboard!;
    kb.on('keydown', (e: KeyboardEvent) => this.onKey(e));
    this.showTitle();
  }

  private onKey(e: KeyboardEvent) {
    // (on the road the statement takes only its closing keys: the rest still drive)
    if (this.sheet && this.sheetKey(e.key.toLowerCase())) return;
    if (this.career) { this.careerKey(e.key.toLowerCase()); return; }
    if (this.hqDesk) {
      const d = this.hqDesk, k = e.key.toLowerCase();
      const takeable = (i: number) => d.role === 'trucker' && !d.blockers.length && d.fleet[i] && !d.fleet[i].locked;
      if (k >= '1' && k <= '9') { const i = Number(k) - 1; if (takeable(i)) this.answerHQ({ duty: 'start', vehicle: d.fleet[i].id }); else if (d.fleet[i]) this.showToast(d.fleet[i].locked ? `${d.fleet[i].name} is locked: ${d.fleet[i].locked}` : d.blockers[0] ?? '', '#ffd27a', 3500); }
      else if (e.key === 'Enter' || e.key === ' ') {
        if (d.blockers.length) this.showToast(d.blockers[0], '#ffd27a', 3500);
        else if (d.role === 'officer') this.answerHQ({ duty: 'end' });
        else { const i = d.fleet.findIndex((f) => !f.locked); if (i >= 0) this.answerHQ({ duty: 'start', vehicle: d.fleet[i].id }); }
      }
      else if (k === 'escape' || k === 'backspace') this.answerHQ({ duty: 'leave' });
      else if (k === CAREER_KEY) this.openCareer(d);
      else if (k === 'a' || k === 'arrowleft') bus.emit('lane', -1);
      else if (k === 'd' || k === 'arrowright') bus.emit('lane', 1);
      return;
    }
    if (this.quoteOpen) {
      if (e.key === 'Enter' || e.key === ' ') this.answerQuote(true);
      else if (e.key === 'Escape' || e.key === 'Backspace') this.answerQuote(false);
      return;
    }
    const k = e.key.toLowerCase();
    if (k === DUTY_KEY && this.over) { this.openSheet(); return; }
    // the sector map takes the keys while it is open: M, Esc or P close it, everything else waits
    if (this.world.sectorOpen) {
      if (k === 'm' || k === 'escape' || k === 'p') this.world.closeSectorMap();
      else this.world.sectorMap?.keys.some((f) => f(k));
      return;
    }
    if (this.shady) { this.shadyKey(k, e.timeStamp); return; }
    // the question about giving up a job takes its own keys; driving keys still drive
    // a key held down must not open and shut the question over and over
    if (e.repeat && k === GIVE_UP_KEY) return;
    if (this.giveAsk) {
      if (k === GIVE_YES_KEY) { this.giveUp(e.timeStamp); return; }
      if (k === 'n' || k === 'escape' || k === 'backspace' || k === 'enter' || k === GIVE_UP_KEY) { this.closeGiveUp(); return; }
    }
    if (k === GIVE_UP_KEY && this.mayGiveUp()) { this.askGiveUp(); return; }
    if (this.arrestQ) {
      if (k === 'enter') { this.arrest(e.timeStamp); return; }
      if (k === 'escape' || k === 'backspace' || k === 'n') { this.closeArrest(); return; }
    }
    // (Esc shuts the open choices before it pauses)
    if (k === 'escape' && (this.shipOpen || this.checksOpen)) { this.shipOpen = this.checksOpen = false; return; }
    if (k === 'escape' || k === 'p') { this.togglePause(); return; }
    if (this.board) { this.boardKey(k); return; }
    if (this.modal && !this.sheet) {
      if ((e.key === 'Enter' || e.key === ' ') && G.mode === 'title') this.startGame();
      return;
    }
    // on a patrol shift: L lights, H siren, 6 to 0 the manoeuvres (#61)
    if (this.world.onPatrol) {
      const a = patrolKey(k, this.world, this.patrolWait, this.time.now);
      if (a) { this.patrol(a); return; }
      if (k === LIGHTS_KEY || k === SIREN_KEY) return;
      if (this.inspectKey(k, e.repeat) || this.shipKey(k, e.repeat) || this.callKey(k, e.repeat) || this.supportKey(k, e.repeat)) return;
      if (k === CHECK_KEY) { if (!e.repeat) this.checkShip(); return; }
      if (k === INTEL_KEY) { this.openIntel(true); return; }
      if (k === DUTY_KEY) { if (!e.repeat) this.openSheet(); return; }
    }
    if (k === SURRENDER_KEY && this.suspect) { if (!e.repeat) this.surrender(); return; }
    if (k >= '1' && k <= '5') bus.emit('speed', Number(k));
    else if (k === 'b' || k === ' ') bus.emit('brake');
    else if (k === 'a' || k === 'arrowleft') bus.emit('lane', -1);
    else if (k === 'd' || k === 'arrowright') bus.emit('lane', 1);
    else if (k === 'w' || k === 'arrowup') bus.emit('speed', clamp(G.speedSet + 1, 1, 5));
    else if (k === 's' || k === 'arrowdown') { if (G.speedSet <= 1) bus.emit('brake'); else bus.emit('speed', G.speedSet - 1); }
    else if (k === 'm') this.openSectorMap();
    else if (k === 'n') this.toggleMute();
    else if (k === 'e') bus.emit('act');
    // radio: R / Q change station (E is taken by favours), - and + volume, V DJ voice
    else if (k === 'r') { sfx.init(); radio.start(); radio.next(); }
    else if (k === 'q') { sfx.init(); radio.start(); radio.prev(); }
    else if (k === '-' || k === '_') radio.setVolume(radio.volume - 1);
    else if (k === '=' || k === '+') radio.setVolume(radio.volume + 1);
    else if (k === 'v') { radio.toggleVoice(); toast(radio.voiceOn ? 'DJ voice on' : 'DJ voice off', '#9fe9ff', 1500); }
  }
  /** the sector map opens over the drive only (not the title, job board, garage or pause menu) */
  private openSectorMap() { if (!this.modal && this.world.openSectorMap()) sfx.click(); }
  private toggleMute() { G.muted = !G.muted; sfx.setMuted(G.muted); this.last.mute = ''; if (G.muted) radio.cancelSpeech(); }
  // ------------------------------------------------------------------ giving up a job (#104)
  /** why the job cannot be given up now, in the job card's words; null when it can */
  private get giveBar() { return giveBarred(!!this.suspect, openStop(this.world.stop)); }
  private mayGiveUp(): boolean { return !!this.world.mp && !!G.job && !this.giveBar && G.mode === 'drive' && !this.modal && !this.quoteOpen && !this.world.sectorOpen; }
  private askGiveUp() {
    const job = G.job;
    if (this.giveAsk || !job || !this.mayGiveUp()) return;
    sfx.click();
    const keys = !patrolCompact(this.scale.width, this.scale.height);
    const box = this.question(['Give up this job?', ...giveUpLines(job, this.world.mp!.underworld?.standing ?? 0)],
      keys ? 'Keep job  (Esc)' : 'Keep job', () => this.closeGiveUp(), keys ? `Give up  (${GIVE_YES_KEY.toUpperCase()})` : 'Give up', (t) => this.giveUp(t));
    const ask = this.giveAsk = { key: `${job.id}:${job.stage}`, shown: null as number | null, box };
    this.whenDrawn((at) => { ask.shown = at; });
  }
  /** a question over the cards, clear of the road: `keep` changes nothing, `yes` is told when it was pressed */
  private question(lines: string[], keep: string, onKeep: () => void, yes: string, onYes: (pressed: number) => void): Phaser.GameObjects.Container {
    const W = this.scale.width, H = this.scale.height, u = this.u, box = this.add.container(0, 0);
    const words = this.txt(0, 0, lines.join('\n'), 14, '#ffffff', false)
      .setFontSize(Math.max(12, Math.round(15 * u))).setLineSpacing(3).setWordWrapWidth(giveTextWidth(W, H, u));
    const l = giveUpBox(W, H, u, words.height);
    const bg = this.add.graphics();
    bg.fillStyle(PANEL, 0.98); bg.fillRoundedRect(l.panel.x, l.panel.y, l.panel.w, l.panel.h, 12);
    bg.lineStyle(2, 0xff6b6b, 1); bg.strokeRoundedRect(l.panel.x, l.panel.y, l.panel.w, l.panel.h, 12);
    // presses on the panel stop here: nothing under it is meant
    bg.setInteractive(new Phaser.Geom.Rectangle(l.panel.x, l.panel.y, l.panel.w, l.panel.h), Phaser.Geom.Rectangle.Contains);
    box.add([bg, words.setPosition(l.text.x, l.text.y)]);
    const add = (q: Rect, label: string, run: (t: number) => void, fill: number, stroke: number) => {
      const b = this.btn(q.x + q.w / 2, q.y + q.h / 2, q.w, q.h, label, 15, () => run(this.input.activePointer.downTime), fill, stroke);
      b.t.setFontSize(14); box.add(b.c);
    };
    add(l.keep, keep, () => onKeep(), 0x1f8a5a, 0x7ff0c0);
    add(l.give, yes, onYes, 0x5a1f28, 0xff6b6b);
    this.root.add(box);
    return box;
  }
  private closeGiveUp() { this.giveAsk?.box.destroy(true); this.giveAsk = null; }
  /** `pressed`: when the finger or key went down. Taken only once the question has been on screen long enough to read */
  private giveUp(pressed: number) {
    const job = G.job;
    if (!this.giveAsk || !job || !mayTake(this.giveAsk.shown, pressed)) return;
    sfx.click();
    this.closeGiveUp();
    this.world.giveUpJob(job.stage !== 'pickup');
  }

  // ------------------------------------------------------------------ duty pay (#72)
  /** the job card's place while on duty: the shift's pay, and whether time is counting */
  private drawDutyCard() {
    const u = this.u, short = patrolCompact(this.scale.width, this.scale.height), box = dutyCardBox(this.scale.width, u, short), s = this.world.statement, card = this.over && s ? overCard(s, short, box.narrow) : dutyCard(s, short, box.narrow);
    this.cardOnDuty = true;
    const key = `duty:${card.title}:${card.sub}`;
    if (this.last.job === key) return;
    this.last.job = key;
    const { x, y, w, h } = box, edge = card.paused ? 0xffb04a : CYAN;
    this.jobG.clear();
    this.jobG.fillStyle(0x000000, 0.25); this.jobG.fillRoundedRect(x + 3 * u, y + 4 * u, w, h, 12 * u);
    this.jobG.fillStyle(PANEL, 0.88); this.jobG.fillRoundedRect(x, y, w, h, 12 * u);
    this.jobG.lineStyle(2 * u, edge, 0.9); this.jobG.strokeRoundedRect(x, y, w, h, 12 * u);
    this.giveT.setVisible(false);
    this.giveZ.input!.enabled = !!this.world.statement;
    this.giveZ.setSize(w, Math.max(TOUCH_MIN, h)); this.giveZ.input!.hitArea.setSize(w, Math.max(TOUCH_MIN, h));
    const pad = short ? 6 : 16 * u;
    const fit = (t: Phaser.GameObjects.Text) => t.setScale(Math.min(1, (w - pad - 4) / Math.max(1, t.width)));
    fit(this.jobT.setPosition(x + pad, y + (short ? (box.narrow ? 1 : 4) : 10 * u)).setFontSize(short ? 13 : Math.round(17 * u)).setScale(1).setText(card.title));
    fit(this.jobSub.setPosition(x + pad, y + (short ? (box.narrow ? 16 : 22) : 34 * u)).setFontSize(short ? (box.narrow ? 10 : 11) : Math.round(14 * u)).setLineSpacing(short ? 0 : 4 * u).setScale(1).setColor(card.paused ? '#ffd27a' : '#bcd2ff').setText(card.sub));
  }
  /** the job card's text goes back to where and how the HUD built it */
  private restoreJobCard() {
    const u = this.u;
    this.jobT.setPosition(30 * u, 104 * u).setFontSize(Math.round(17 * u)).setScale(1);
    this.jobSub.setPosition(30 * u, 128 * u).setFontSize(Math.round(14 * u)).setLineSpacing(4 * u).setColor('#bcd2ff').setScale(1);
  }
  /** parked at Police HQ */
  private parkedAtDesk(): boolean { return this.world.pstate === 'hq'; }
  /**
   * A shift that ends while it is being watched: the truck leaves HQ at once, so the job card says so and offers the
   * statement. It opens by itself only over the HQ desk, where the truck is parked.
   */
  private watchShift() {
    const w = this.world, s = w.statement;
    if (s && s.endedMs === null) { this.shiftSeen = s.startedMs; this.over = null; }
    // (the statement can say the shift is over before the page hears that the duty and the parking are)
    else if (s && s.startedMs === this.shiftSeen) { this.shiftSeen = null; this.shiftOver = true; this.over = { at: performance.now() }; this.last.job = ''; }
    if (this.over && (G.job || performance.now() - this.over.at > OVER_MS)) this.over = null;
    if (!this.over) this.shiftOver = false;
    if (!w.duty && !this.over && this.cardOnDuty) { this.cardOnDuty = false; this.last.job = ''; this.giveZ.input!.enabled = false; this.restoreJobCard(); }
    const open = this.sheet;
    // one opened on the running shift follows it
    if (open && !open.list && s && open.seen !== JSON.stringify(s)) this.drawSheet();
    // the desk on screen is the proof of a parked truck: it is closed by the answer that ends a shift
    if (this.shiftOver && s && this.hqDesk && !this.quoteOpen && !w.sectorOpen && !G.paused) { this.shiftOver = false; this.openSheet(); }
  }
  /** the statement of the shift under way or just over; given `list`, the HQ desk's past shifts instead */
  openSheet(list: DutyStatement[] | null = null) {
    if (!(list?.length || this.world.statement) || this.quoteOpen || this.world.sectorOpen || G.paused || (this.modal && !this.hqDesk && !this.sheet)) return;
    const desk = this.hqDesk ?? this.sheet?.desk ?? null;
    sfx.click();
    this.closeGiveUp();
    this.sheet = { list, at: 0, page: 0, desk, seen: '' };
    if (!list) this.over = null;
    this.hqDesk = null;
    this.drawSheet();
  }
  private drawSheet() {
    const open = this.sheet!, s = open.list ? open.list[open.at] : this.world.statement!;
    const c = this.dim();
    this.sheet = open; // (dim closed the statement drawn before)
    // on the road nothing behind it is shut off: what can still be seen can still be pressed
    const moving = !this.parkedAtDesk() && !open.desk;
    if (moving) (c.list[0] as Phaser.GameObjects.Graphics).disableInteractive().setAlpha(0.5);
    open.seen = open.list ? '' : JSON.stringify(s);
    const sheet = dutySheet(s, open.list ? open.at : 0), W = this.scale.width, H = this.scale.height;
    const l = dutyLayout(W, H, sheet.rows.length, open.list?.length ?? 1, sheet.foot.length);
    open.page = clamp(open.page, 0, l.pages - 1);
    const text = (x: number, y: number, str: string, color = '#ffffff', bold = false, origin: [number, number] = [0, 0], size = l.font) => { const t = this.txt(x, y, str, 14, color, bold, origin).setFontSize(size); c.add(t); return t; };
    const back = this.panel(l.panel.x, l.panel.y, l.panel.w, l.panel.h, 0.98);
    // (a press on the statement is never a press on what is under it)
    if (moving) back.setInteractive(new Phaser.Geom.Rectangle(l.panel.x, l.panel.y, l.panel.w, l.panel.h), Phaser.Geom.Rectangle.Contains);
    c.add(back);
    text(l.title.x, l.title.y, sheet.title, '#ffffff', true, [0, 0], l.font + 4);
    if (l.pages > 1) text(l.title.x + l.list.w, l.title.y + 4, `Page ${open.page + 1} of ${l.pages}`, '#8fa6d8', false, [1, 0]);
    sheet.head.forEach((r, i) => {
      const q = l.head[i], total = i === 2;
      text(q.x, q.y, r.text, total ? '#ffe27a' : '#cfe0ff', total);
      text(q.x + q.w, q.y, r.rep ? `${r.rep} · ${r.pay}` : r.pay, total ? '#ffe27a' : '#ffffff', true, [1, 0]);
    });
    const line = this.add.graphics(); line.lineStyle(1, EDGE, 0.8); line.lineBetween(l.list.x, l.list.y - 4, l.list.x + l.list.w, l.list.y - 4); c.add(line);
    sheet.rows.slice(open.page * l.perPage, (open.page + 1) * l.perPage).forEach((r, i) => {
      const y = l.list.y + i * l.rowH, right = l.list.x + l.list.w;
      text(l.list.x, y, r.text, '#cfe0ff').setWordWrapWidth(l.list.w - 7 * l.font).setLineSpacing(0).setMaxLines(2);
      text(right, y, r.pay, r.pay.startsWith('−') ? '#ffb4a0' : '#b8ffd8', true, [1, 0]);
      text(right, y + l.font + 4, r.rep, '#8fa6d8', false, [1, 0]);
    });
    sheet.foot.forEach((f, i) => { const t = text(l.foot.x, l.foot.y + i * (l.font + 5), f, '#9fe9ff'); t.setScale(Math.min(1, l.foot.w / Math.max(1, t.width))); });
    const label: Record<SheetButton, string> = { older: '◀ Older shift', newer: 'Newer shift ▶', prev: '▲ Earlier', next: '▼ Later', close: patrolCompact(W, H) ? 'Close' : 'Close  (Esc)' };
    for (const [k, q] of Object.entries(l.buttons) as [SheetButton, Rect][]) {
      const b = this.btn(q.x + q.w / 2, q.y + q.h / 2, q.w, q.h, label[k], 14, () => this.sheetPress(k), k === 'close' ? 0x1f8a5a : 0x1c2a52, k === 'close' ? 0x7ff0c0 : EDGE);
      b.t.setFontSize(l.font); c.add(b.c);
    }
  }
  /** whether the statement took the key */
  private sheetKey(k: string): boolean {
    const closing = k === 'escape' || k === 'enter' || k === 'backspace' || k === DUTY_KEY;
    if (closing) { this.sheetPress('close'); return true; }
    // on the road the arrows are lanes and speeds, and every other key is the drive's too
    if (!this.parkedAtDesk() && !this.sheet!.desk) return false;
    const press: Record<string, SheetButton> = { arrowleft: 'older', arrowright: 'newer', arrowup: 'prev', arrowdown: 'next' };
    if (press[k]) this.sheetPress(press[k]);
    return true;
  }
  private sheetPress(k: SheetButton) {
    const open = this.sheet;
    if (!open) return;
    sfx.click();
    if (k === 'close') { this.closeModal(); if (open.desk) this.openHQ(open.desk); return; }
    if (k === 'prev') open.page--;
    else if (k === 'next') open.page++;
    else if (open.list) { open.at = clamp(open.at + (k === 'older' ? 1 : -1), 0, open.list.length - 1); open.page = 0; }
    this.drawSheet();
  }

  // ------------------------------------------------------------------ pause
  /** freeze gameplay (the world scene skips its update while G.paused) and show the pause menu; call again to resume */
  togglePause() {
    if (G.paused) { G.paused = false; this.closeModal(); sfx.click(); return; }
    if (G.mode !== 'drive' || this.modal) return; // nothing to pause on the title, job board or garage
    G.paused = true; sfx.click();
    const W = this.scale.width, H = this.scale.height, u = this.u;
    const c = this.dim();
    const t1 = this.txt(W / 2, H * 0.36, 'PAUSED', 64, '#ffffff', true, [0.5, 0.5]);
    t1.setStroke('#1c2a52', 10 * u).setShadow(0, 6 * u, '#000000', 12 * u, true, true);
    c.add(t1);
    c.add(this.txt(W / 2, H * 0.36 + 54 * u, 'Traffic, fuel, timers and rescue crews are all on hold.', 18, '#9fe9ff', false, [0.5, 0.5]));
    const b = this.btn(W / 2, H * 0.36 + 130 * u, 280 * u, 62 * u, 'Resume', 24, () => this.togglePause(), 0x1f8a5a, 0x7ff0c0);
    c.add(b.c);
    c.add(this.txt(W / 2, H * 0.36 + 190 * u, 'Esc or P to resume', 15, '#8fa6d8', false, [0.5, 0.5]));
    c.add(this.txt(W / 2, H * 0.36 + 214 * u, 'M sector map · R / Q radio station · − / + volume · V DJ voice · N mute', 13, '#8fa6d8', false, [0.5, 0.5]));
    if (this.world.onPatrol) c.add(this.txt(W / 2, H * 0.36 + 236 * u, PATROL_HELP, 13, '#9fe9ff', false, [0.5, 0.5]).setWordWrapWidth(W - 40 * u).setAlign('center'));
  }

  // ------------------------------------------------------------------ helpers
  private txt(x: number, y: number, s: string, size: number, color = '#ffffff', bold = true, origin: [number, number] = [0, 0]) {
    return this.add.text(x, y, s, { fontFamily: FONT, fontSize: `${Math.round(size * this.u)}px`, fontStyle: bold ? 'bold' : 'normal', color }).setOrigin(origin[0], origin[1]).setResolution(Math.min(2, window.devicePixelRatio || 1));
  }
  private panel(x: number, y: number, w: number, h: number, alpha = 0.88) {
    const g = this.add.graphics();
    g.fillStyle(0x000000, 0.25); g.fillRoundedRect(x + 3 * this.u, y + 4 * this.u, w, h, 12 * this.u);
    g.fillStyle(PANEL, alpha); g.fillRoundedRect(x, y, w, h, 12 * this.u);
    g.lineStyle(2 * this.u, EDGE, 0.9); g.strokeRoundedRect(x, y, w, h, 12 * this.u);
    return g;
  }
  private btn(x: number, y: number, w: number, h: number, label: string, size: number, onClick: () => void, fill = 0x1c2a52, stroke = EDGE): Btn {
    const u = this.u;
    const c = this.add.container(x, y);
    const g = this.add.graphics();
    const draw = (f: number, s: number, a = 0.95) => { g.clear(); g.fillStyle(0x000000, 0.3); g.fillRoundedRect(-w / 2 + 2 * u, -h / 2 + 3 * u, w, h, 10 * u); g.fillStyle(f, a); g.fillRoundedRect(-w / 2, -h / 2, w, h, 10 * u); g.lineStyle(2 * u, s, 1); g.strokeRoundedRect(-w / 2, -h / 2, w, h, 10 * u); };
    draw(fill, stroke);
    const t = this.txt(0, 0, label, size, '#ffffff', true, [0.5, 0.5]);
    c.add([g, t]);
    c.setInteractive(new Phaser.Geom.Rectangle(-w / 2, -h / 2, w, h), Phaser.Geom.Rectangle.Contains);
    c.on('pointerdown', (_p: unknown, _x: unknown, _y: unknown, ev: Phaser.Types.Input.EventData) => { ev?.stopPropagation?.(); sfx.init(); onClick(); c.setScale(0.94); this.time.delayedCall(90, () => c.setScale(1)); });
    return { c, g, t, w, h, draw };
  }

  // ------------------------------------------------------------------ HUD
  build() {
    const W = this.scale.width, H = this.scale.height;
    this.u = clamp(Math.min(W / 1280, H / 720), 0.55, 1.6);
    const u = this.u;
    if (this.root) this.root.destroy(true);
    this.root = this.add.container(0, 0);
    if (this.world.sectorOpen) this.root.setVisible(false);
    this.last = {};
    const R = this.root;
    // money & rank
    R.add(this.panel(14 * u, 14 * u, 300 * u, 74 * u));
    this.moneyT = this.txt(30 * u, 22 * u, '', 30, '#ffe27a'); R.add(this.moneyT);
    this.rankT = this.txt(30 * u, 58 * u, '', 14, '#bcd2ff', false); R.add(this.rankT);
    this.rankBar = this.add.graphics(); R.add(this.rankBar);
    // job card
    this.jobG = this.add.graphics(); R.add(this.jobG);
    this.jobT = this.txt(30 * u, 104 * u, '', 17, '#ffffff'); R.add(this.jobT);
    this.jobSub = this.txt(30 * u, 128 * u, '', 14, '#bcd2ff', false); this.jobSub.setLineSpacing(4 * u); R.add(this.jobSub);
    this.giveAsk = null; this.arrestQ = null;
    // in multiplayer the whole job card opens the question; nothing is given up without the answer
    this.giveT = this.txt(30 * u, 0, '', 14, '#ffb4a0').setFontSize(Math.max(11, Math.round(14 * u))).setVisible(false); R.add(this.giveT);
    this.giveZ = this.add.zone(14 * u, 94 * u, 300 * u, 104 * u).setOrigin(0).setInteractive(); this.giveZ.input!.enabled = false;
    // on duty the card shows the pay, and opens the statement
    this.giveZ.on('pointerdown', (_p: unknown, _x: unknown, _y: unknown, ev: Phaser.Types.Input.EventData) => { ev?.stopPropagation?.(); sfx.init(); if (this.world.onPatrol || this.over) this.openSheet(); else this.askGiveUp(); });
    R.add(this.giveZ);
    this.paxG = this.add.graphics(); R.add(this.paxG);
    this.paxT = this.txt(30 * u, 0, '', 15, '#ffffff'); R.add(this.paxT);
    this.paxSub = this.txt(30 * u, 0, '', 13, '#bcd2ff', false); R.add(this.paxSub);
    // fuel
    R.add(this.panel(W - 264 * u, 14 * u, 250 * u, 58 * u));
    const fg = this.add.graphics(); R.add(fg);
    this.drawFuelIcon(fg, W - 240 * u, 43 * u);
    this.fuelBar = this.add.graphics(); R.add(this.fuelBar);
    this.fuelT = this.txt(W - 26 * u, 22 * u, '', 13, '#bcd2ff', true, [1, 0]); R.add(this.fuelT);
    this.muteBtn = this.btn(W - 300 * u, 43 * u, 52 * u, 52 * u, '♪', 22, () => this.toggleMute()); R.add(this.muteBtn.c);
    const pb = this.btn(W - 360 * u, 43 * u, 52 * u, 52 * u, 'II', 20, () => this.togglePause()); R.add(pb.c);
    // sector map, under pause and mute (clear of the speed bar and sat-nav on a narrow portrait screen too)
    this.mapBtn = this.btn(W - 330 * u, 99 * u, 112 * u, 40 * u, 'MAP  (M)', 15, () => this.openSectorMap(), 0x1c2a52, CYAN); R.add(this.mapBtn.c);
    // trucker radio
    this.radioG = this.add.graphics(); R.add(this.radioG);
    this.drawRadioPanel(0);
    R.add(this.txt(W - 250 * u, 90 * u, '📻', 15, '#ffffff', false));
    this.radioT = this.txt(W - 222 * u, 88 * u, '', 13, '#ffe27a'); R.add(this.radioT);
    this.radioVol = this.add.graphics(); R.add(this.radioVol);
    this.radioHint = this.txt(W - 222 * u, 108 * u, 'R station · −/+ vol · V voice', 10, '#8fa6d8', false); R.add(this.radioHint);
    this.radioCap = this.txt(W - 250 * u, 128 * u, '', 12, '#e6eeff', false); this.radioCap.setWordWrapWidth(230 * u).setLineSpacing(2 * u); this.radioCap.setVisible(false); R.add(this.radioCap);
    const rz = this.add.zone(W - 264 * u, 80 * u, 250 * u, 46 * u).setOrigin(0).setInteractive();
    rz.on('pointerdown', (_p: unknown, _x: unknown, _y: unknown, ev: Phaser.Types.Input.EventData) => { ev?.stopPropagation?.(); sfx.init(); radio.start(); radio.next(); });
    R.add(rz);
    const bar = uprightPhone(W, H) ? driveBarLayout(W, H) : null;
    // lane buttons
    this.laneBtns = [];
    const ly = H - 64 * u;
    for (const d of [-1, 1]) {
      const q = bar?.lanes[d < 0 ? 0 : 1];
      const b = this.btn(q ? q.x + q.w / 2 : (d < 0 ? 70 : 186) * u, q ? q.y + q.h / 2 : ly, q ? q.w : 100 * u, q ? q.h : 84 * u, '', 34, () => bus.emit('lane', d));
      const ag = this.add.graphics();
      ag.fillStyle(0xffffff, 1);
      ag.fillTriangle(d * 20 * u, 0, -d * 12 * u, -20 * u, -d * 12 * u, 20 * u);
      ag.fillStyle(CYAN, 0.9); ag.fillRect(d < 0 ? 8 * u : -22 * u, -5 * u, 14 * u, 10 * u);
      b.c.add(ag);
      R.add(b.c); this.laneBtns.push(b);
    }
    // an upright phone has no keys to name and no room for the caption: the patrol buttons stand there
    if (!bar) R.add(this.txt(128 * u, ly - 58 * u, 'CHANGE LANE  (A / D)', 11, '#bcd2ff', true, [0.5, 0.5]));
    // sat-nav
    const NR = bar ? bar.nav.R : Math.round(112 * u);
    this.navC = bar ? bar.nav : { x: W - 22 * u - NR, y: H - 22 * u - NR, R: NR };
    this.world.setNavRect(this.navC.x - NR, this.navC.y - NR, NR * 2);
    const key = 'navhole' + NR;
    if (!this.textures.exists(key)) {
      const tex = this.textures.createCanvas(key, NR * 2 + 4, NR * 2 + 4)!;
      const ctx = tex.getContext();
      ctx.fillStyle = '#0a1030'; ctx.fillRect(0, 0, NR * 2 + 4, NR * 2 + 4);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath(); ctx.arc(NR + 2, NR + 2, NR - 2, 0, Math.PI * 2); ctx.fill();
      tex.refresh();
    }
    this.navRing = this.add.graphics(); R.add(this.navRing);
    this.navRing.lineStyle(7 * u, 0x1c2a52, 1); this.navRing.strokeCircle(this.navC.x, this.navC.y, NR);
    this.navRing.lineStyle(2 * u, CYAN, 0.9); this.navRing.strokeCircle(this.navC.x, this.navC.y, NR + 3 * u);
    this.navRing.fillStyle(0x1c2a52, 1); this.navRing.fillRoundedRect(this.navC.x - 36 * u, this.navC.y - NR - 12 * u, 72 * u, 20 * u, 8 * u);
    R.add(this.txt(this.navC.x, this.navC.y - NR - 2 * u, 'SAT-NAV', 11, '#9fe9ff', true, [0.5, 0.5]));
    // nav banner
    // On a narrow portrait screen the HUD scale bottoms out and the banner text would be a few pixels high: give the banner
    // the screen's width and move it up under the job card, clear of the rig (which sits low on the screen) and the controls.
    const portrait = W < H * 0.8;
    const bu = this.bu = portrait ? Math.max(u, Math.min(1.1, (W - 16) / 330)) : u;
    const bW = 330 * bu, bH = 118 * bu;
    this.banner = portrait ? { x: (W - bW) / 2, y: 232 * u, w: bW, h: bH } : { x: W - 14 * u - bW, y: this.navC.y - NR - 26 * u - bH, w: bW, h: bH };
    R.add(this.panel(this.banner.x, this.banner.y, bW, bH, 0.94));
    this.navG = this.add.graphics(); R.add(this.navG);
    const btxt = (x: number, y: number, size: number, color: string, bold = true, origin: [number, number] = [0, 0]) => this.txt(x, y, '', size, color, bold, origin).setFontSize(Math.round(size * bu));
    this.navTitle = btxt(this.banner.x + 92 * bu, this.banner.y + 12 * bu, 18, '#ffffff'); R.add(this.navTitle);
    this.navSub = btxt(this.banner.x + 92 * bu, this.banner.y + 38 * bu, 13, '#9fe9ff', false); R.add(this.navSub);
    this.navDist = btxt(this.banner.x + 44 * bu, this.banner.y + 90 * bu, 15, '#ffe27a', true, [0.5, 0.5]); R.add(this.navDist);
    this.buildDriveBar(bar);
    this.buildPatrol(bar ? bar.patrolBottom : ly - 72 * u);
    // warning chip
    // on an upright phone the bottom is all controls: the chip goes under the sat-nav banner
    this.warnBox = this.add.container(W / 2, bar ? this.banner.y + this.banner.h + 22 : H - 136 * u);
    const wg = this.add.graphics();
    wg.fillStyle(0x6a1820, 0.95); wg.fillRoundedRect(-200 * u, -18 * u, 400 * u, 36 * u, 18 * u);
    wg.lineStyle(2 * u, 0xff6b6b, 1); wg.strokeRoundedRect(-200 * u, -18 * u, 400 * u, 36 * u, 18 * u);
    this.warnT = this.txt(0, 0, '', 16, '#ffffff', true, [0.5, 0.5]);
    this.warnBox.add([wg, this.warnT]); this.warnBox.setVisible(false); R.add(this.warnBox);
    this.warnBox.setInteractive(new Phaser.Geom.Rectangle(-200 * u, -18 * u, 400 * u, 36 * u), Phaser.Geom.Rectangle.Contains);
    this.warnBox.on('pointerdown', () => { if (this.last.warn && this.last.warn.startsWith('🔋')) bus.emit('act'); });
    // toast
    this.toastBox = this.add.container(W / 2, 30 * u);
    this.toastG = this.add.graphics();
    this.toastT = this.txt(0, 0, '', 18, '#ffffff', true, [0.5, 0.5]);
    this.toastBox.add([this.toastG, this.toastT]); this.toastBox.setVisible(false); R.add(this.toastBox);
    // hint
    this.hintBox = this.add.container(W / 2, H * 0.25);
    this.hintG = this.add.graphics();
    this.hintT = this.txt(0, 0, '', 16, '#ffffff', false, [0.5, 0.5]);
    this.hintT.setWordWrapWidth(470 * u).setAlign('center').setLineSpacing(4 * u);
    this.hintBox.add([this.hintG, this.hintT]); this.hintBox.setVisible(false); R.add(this.hintBox);
    // zone title card, under the toast
    this.zoneCard = this.add.container(W / 2, 96 * u);
    const zg = this.add.graphics();
    zg.fillStyle(0x0b1230, 0.3); zg.fillRoundedRect(-170 * u, -22 * u, 340 * u, 92 * u, 14 * u);
    const zl = this.txt(0, -12 * u, 'ENTERING', 12, '#9fe9ff', true, [0.5, 0.5]); zl.setLetterSpacing(3 * u);
    this.zoneName = this.txt(0, 14 * u, '', 30, '#ffffff', true, [0.5, 0.5]);
    this.zoneName.setStroke('#1c2a52', 6 * u).setShadow(0, 4 * u, '#000000', 8 * u, true, true);
    this.zoneTag = this.txt(0, 48 * u, '', 14, '#bcd2ff', false, [0.5, 0.5]);
    this.zoneCard.add([zg, zl, this.zoneName, this.zoneTag]); this.zoneCard.setVisible(false).setAlpha(0); R.add(this.zoneCard);
    if (this.zoneCardAt >= 0 && this.zoneCardZone) { this.zoneName.setText(this.zoneCardZone.name); this.zoneTag.setText(this.zoneCardZone.tagline); this.zoneCard.setVisible(true); }
    if (this.modal) this.children.bringToTop(this.modal);
  }

  /** The speed buttons, Brake and the limit sign: along the bottom, or in their own row on an upright phone (#97). */
  private buildDriveBar(bar: DriveBar | null) {
    const W = this.scale.width, H = this.scale.height, u = this.u, R = this.root;
    if (bar) {
      const lx = bar.limit.x + bar.limit.w / 2, ly = bar.limit.y + bar.limit.h / 2, r = bar.limit.w / 2;
      this.limitG = this.add.graphics(); R.add(this.limitG);
      this.limitG.fillStyle(0xffffff, 1); this.limitG.fillCircle(lx, ly, r);
      this.limitG.lineStyle(3, 0xd83a32, 1); this.limitG.strokeCircle(lx, ly, r - 2);
      this.limitT = this.txt(lx, ly + 1, '5', 13, '#1a1d26', true, [0.5, 0.5]).setFontSize(13); R.add(this.limitT);
      const at = (q: Rect, label: string, px: number, run: () => void, fill?: number, stroke?: number) => {
        const b = this.btn(q.x + q.w / 2, q.y + q.h / 2, q.w, q.h, label, px, run, fill, stroke);
        b.t.setFontSize(px); R.add(b.c); return b;
      };
      this.speedBtns = bar.speeds.map((q, i) => at(q, String(i + 1), 20, () => bus.emit('speed', i + 1)));
      this.brakeBtn = at(bar.brake, 'BRAKE', 14, () => bus.emit('brake'), 0x5a1f28, 0xff6b6b);
      const t = bar.readout;
      this.speedT = this.txt(t.x + t.w / 2, t.y + t.h / 2, '', 9, '#dfe9ff', true, [0.5, 0.5]).setFontSize(9).setAlign('center').setLineSpacing(-1); R.add(this.speedT);
      return;
    }
    const by = H - 52 * u;
    const bw = 62 * u, bh = 58 * u, gap = 8 * u;
    const totalW = 64 * u + 5 * (bw + gap) + 92 * u;
    let x = W / 2 - totalW / 2 - 60 * u;
    if (x < 290 * u) x = 290 * u;
    this.limitG = this.add.graphics(); R.add(this.limitG);
    const lx = x + 28 * u;
    this.limitG.fillStyle(0x000000, 0.3); this.limitG.fillCircle(lx + 2 * u, by + 3 * u, 28 * u);
    this.limitG.fillStyle(0xffffff, 1); this.limitG.fillCircle(lx, by, 28 * u);
    this.limitG.lineStyle(6 * u, 0xd83a32, 1); this.limitG.strokeCircle(lx, by, 23 * u);
    this.limitT = this.txt(lx, by + 1 * u, '5', 24, '#1a1d26', true, [0.5, 0.5]); R.add(this.limitT);
    R.add(this.txt(lx, by + 31 * u, 'LIMIT', 10, '#bcd2ff', true, [0.5, 0]));
    x += 64 * u;
    this.speedBtns = [];
    for (let k = 1; k <= 5; k++) {
      const b = this.btn(x + bw / 2, by, bw, bh, String(k), 26, () => bus.emit('speed', k));
      R.add(b.c); this.speedBtns.push(b);
      x += bw + gap;
    }
    this.brakeBtn = this.btn(x + 44 * u, by, 88 * u, bh, 'BRAKE', 17, () => bus.emit('brake'), 0x5a1f28, 0xff6b6b);
    R.add(this.brakeBtn.c);
    R.add(this.txt(x + 44 * u, by + 31 * u, 'B', 10, '#ffb4b4', true, [0.5, 0]));
    this.speedT = this.txt(W / 2 - 60 * u, by - 46 * u, '', 15, '#dfe9ff', true, [0.5, 0.5]);
    this.speedT.setX(x - (5 * (bw + gap)) / 2);
    R.add(this.speedT);
  }

  /**
   * The patrol panel (#61), above the lane buttons: lights and siren toggles, the manoeuvres, and a state line. Bigger on a
   * narrow portrait screen, where the HUD scale bottoms out, so every button stays a finger's size.
   */
  private buildPatrol(bottom: number) {
    const W = this.scale.width, H = this.scale.height, u = this.u;
    const pu = this.patrolU = W < H * 0.8 ? Math.max(u, 0.85) : u;
    const pad = 8 * pu, pw = 236 * pu, x0 = 20 * u, rowH = 46 * pu, gap = 6 * pu, headH = 26 * pu;
    const lineH = 34 * pu, ph = pad * 2 + headH + rowH + 8 * pu + 3 * rowH + 2 * gap + 2 * (gap + rowH) + lineH, y0 = bottom - ph;
    const c = this.patrolC = this.add.container(0, 0);
    const phone = patrolCompact(W, H);
    if (!phone) c.add(this.panel(x0, y0, pw, ph, 0.92));
    // a label wider than its button wraps onto a second line, and only then shrinks to fit (keeping a margin)
    const fit = (b: Btn, size: number) => {
      b.t.setFontSize(Math.round(size * pu)).setAlign('center').setLineSpacing(1 * pu).setWordWrapWidth(b.w - 10 * pu);
      for (let f = Math.round(size * pu); (b.t.width > b.w - 10 * pu || b.t.height > b.h - 6 * pu) && f > 9; f--) b.t.setFontSize(f - 1);
      return b;
    };
    if (phone) {
      // no panel on a phone: the buttons alone, clear of the car and the road beside it, and each says its own state
      const portrait = W < H, room = { bottom: bottom - (portrait && !uprightPhone(W, H) ? 14 : 0), navLeft: this.navC.x - this.navC.R, top: portrait ? this.banner.y + this.banner.h : 170 * u, banner: this.banner.y }, L = patrolPhoneLayout(W, H, room), S = shipChoiceLayout(W, H, room), cells = choiceGrid(W, H, room);
      const at = (q: Rect, label: string, size: number, run: () => void) => {
        const b = this.btn(q.x + q.w / 2, q.y + q.h / 2, q.w, q.h, label, size, run);
        b.t.setAlign('center').setWordWrapWidth(q.w - 8);
        for (let px = size; px >= 9; px--) { b.t.setFontSize(px); if (b.t.width <= q.w - 8 && b.t.height <= q.h - 6) break; }
        c.add(b.c); return b;
      };
      this.patrolT = this.txt(0, 0, '', 12).setVisible(false); c.add(this.patrolT);
      // upright, the choices for a ship ahead take the sat-nav banner's place
      this.shipG = this.add.graphics().setVisible(false); c.add(this.shipG);
      if (portrait) { const x = S.check.x - 4, b = { ...this.banner, x, w: S.follow.x + S.follow.w + 4 - x }; this.shipG.fillStyle(PANEL, 1); this.shipG.fillRoundedRect(b.x, b.y, b.w, b.h, 12); this.shipG.lineStyle(2, CYAN, 1); this.shipG.strokeRoundedRect(b.x, b.y, b.w, b.h, 12); }
      this.backupR = L.status;
      this.backupG = this.add.graphics(); c.add(this.backupG);
      this.backupT = this.txt(L.status.x + 6, L.status.y + L.status.h / 2, '', 11, '#ffffff', true, [0, 0.5]).setFontSize(11).setWordWrapWidth(L.status.w - 12); c.add(this.backupT);
      this.stripZone(c, L.status.x, L.status.y, L.status.w, L.status.h);
      this.patrolBtns = {
        backup: at(L.backup, backupFace(this.world.backup), 12, () => this.patrolBackup()),
        lights: at(L.lights, 'LIGHTS\nOFF', 12, () => this.patrolToggle('lights')),
        siren: at(L.siren, 'SIREN\nOFF', 12, () => this.patrolToggle('siren')),
        more: at(L.more, 'MOVES\n•••', 12, () => { sfx.click(); if (this.shipOpen || this.checksOpen) this.shipOpen = this.checksOpen = false; else this.patrolOpen = !this.patrolOpen; }),
        check: at(L.check, 'Ship ahead', 13, () => { this.patrolOpen = false; if (openStop(this.world.stop)) this.checkShip(); else this.openShip(); }),
        ship: Object.fromEntries(SHIP_CHOICES.map((k) => [k, at(S[k], k === 'nearest' ? 'Nearest place' : k === 'follow' ? 'Follow me' : k === 'check' ? 'Check plate' : k === 'next' ? 'Next ship' : 'No other\nplace', 12, () => this.shipChoice(k))])),
        inspect: Object.fromEntries(INSPECT_CHOICES.map((k, i) => [k, at(cells[i], k === 'cargo' ? 'Cargo\nafter papers' : 'Deep scan\nneeds a unit', 12, () => this.inspectChoice(k))])),
        moves: Object.fromEntries(PATROL_MOVES.map((m, i) => [m, at(L.moves[i], MOVE_LABEL[m], 13, () => { this.patrolOpen = false; this.patrol({ k: 'move', m }); })])),
      };
      c.setVisible(false); this.root.add(c);
      return;
    }
    c.add(this.txt(x0 + pad, y0 + pad + 2 * pu, '🚓 PATROL', 13, '#ffffff').setFontSize(Math.round(13 * pu)));
    this.patrolT = this.txt(x0 + pw - pad, y0 + pad + 3 * pu, '', 12, '#bcd2ff', true, [1, 0]).setFontSize(Math.round(12 * pu)); c.add(this.patrolT);
    let y = y0 + pad + headH;
    const half = (pw - pad * 2 - gap) / 2, cx = (i: number) => x0 + pad + half / 2 + i * (half + gap);
    this.patrolBtns = {
      lights: fit(this.btn(cx(0), y + rowH / 2, half, rowH, '', 13, () => this.patrolToggle('lights')), 13),
      siren: fit(this.btn(cx(1), y + rowH / 2, half, rowH, '', 13, () => this.patrolToggle('siren')), 13),
      moves: {},
    };
    c.add([this.patrolBtns.lights!.c, this.patrolBtns.siren!.c]);
    y += rowH + 8 * pu;
    PATROL_MOVES.forEach((m, i) => {
      const last = i === PATROL_MOVES.length - 1, col = i % 2, row = Math.floor(i / 2);
      const bw = last ? pw - pad * 2 : half, bx = last ? x0 + pw / 2 : cx(col), by = y + row * (rowH + gap) + rowH / 2;
      const b = fit(this.btn(bx, by, bw, rowH, `${MOVE_LABEL[m]}  ${MOVE_KEY[m]}`, 12, () => this.patrol({ k: 'move', m })), 12);
      this.patrolBtns.moves[m] = b; c.add(b.c);
    });
    const cy = y + 3 * (rowH + gap), by = cy + rowH + gap;
    this.patrolBtns.check = fit(this.btn(cx(0), cy + rowH / 2, half, rowH, '', 12, () => this.checkShip()), 12); c.add(this.patrolBtns.check.c);
    this.patrolBtns.stop = fit(this.btn(cx(1), cy + rowH / 2, half, rowH, '', 12, () => this.stopPress()), 12); c.add(this.patrolBtns.stop.c);
    // the choices for a stop open over the manoeuvres
    const labels: [ShipChoice, string][] = [['nearest', `Nearest  ${STOP_KEY.toUpperCase()}`], ['follow', `Follow me  ${FOLLOW_KEY.toUpperCase()}`], ['place0', ''], ['place1', ''], ['place2', ''], ['next', `Next ship  ${NEXT_SHIP_KEY.toUpperCase()}`]];
    this.patrolBtns.ship = Object.fromEntries(labels.map(([k, l], i) => { const b = fit(this.btn(cx(i % 2), y + Math.floor(i / 2) * (rowH + gap) + rowH / 2, half, rowH, l, 12, () => this.shipChoice(k), 0x1d3a5c, CYAN), 12); c.add(b.c); return [k, b]; }));
    // and those at a stopped vehicle (#67): its release is the button under them, and the record is on its card
    const at = INSPECT_CHOICES.filter((k) => k !== 'release' && k !== 'back');
    this.patrolBtns.inspect = Object.fromEntries(at.map((k, i) => { const b = fit(this.btn(cx(i % 2), y + Math.floor(i / 2) * (rowH + gap) + rowH / 2, half, rowH, k === 'deep' ? 'Deep scan\nneeds a unit  F' : 'Cargo\nafter papers  X', 12, () => this.inspectChoice(k), 0x1d3a5c, CYAN), 12); c.add(b.c); return [k, b]; }));
    this.patrolBtns.backup = fit(this.btn(x0 + pw / 2, by + rowH / 2, pw - pad * 2, rowH, '', 13, () => this.patrolBackup()), 13); c.add(this.patrolBtns.backup.c);
    this.backupG = null;
    this.backupT = this.txt(x0 + pw / 2, by + rowH + lineH / 2, '', 12, '#ffffff', true, [0.5, 0.5]).setFontSize(Math.round(12 * pu)).setAlign('center').setWordWrapWidth(pw - pad * 2); c.add(this.backupT);
    this.stripZone(c, x0 + pad, by + rowH, pw - pad * 2, lineH);
    c.setVisible(false); this.root.add(c);
  }
  private patrolToggle(k: 'lights' | 'siren') { const a = toggle(k, this.world, this.patrolWait, this.time.now); if (a) this.patrol(a); }
  private patrolBackup() { const a = askBackup(this.world.backup, this.patrolWait, this.time.now); if (a) this.patrol(a); }
  /** ask the authority; a toggle then waits for its answer (the confirmed state changing, or a refusal toast) */
  private patrol(a: PatrolAction) {
    sfx.click();
    this.patrolAsked = [this.patrolAsked[1], this.time.now];
    if (a.k !== 'move') this.patrolWait = { k: a.k, was: a.k === 'lights' ? this.world.beacons : a.k === 'siren' ? this.world.siren : !!this.world.backup, at: this.time.now };
    this.world.patrolControl(a);
  }
  // ------------------------------------------------------------------ traffic stops (#66)
  /** the choices for the ship ahead are open: where to order it, and on a phone the plate check */
  private shipOpen = false;
  private shipG: Phaser.GameObjects.Graphics | null = null;
  private stopAt = -Infinity; private placesAt = -Infinity; private placesFor = -1;
  private openShip() { sfx.click(); this.patrolOpen = false; this.shipOpen = true; this.placesFor = -1; this.askPlaces(); }
  /** where the ship ahead could stop: asked when the choices open, for another ship, and again as it drives on */
  private askPlaces() {
    const v = this.shipOpen ? this.world.checkTarget : null, now = performance.now();
    // (an ask that got no answer is made again sooner)
    if (!v || (v.id === this.placesFor && now - this.placesAt < (this.world.stopPlaces?.ship === v.id ? 3000 : 1200)) || now - this.placesAt < 400) return;
    this.placesFor = v.id; this.placesAt = now;
    this.world.stopControl({ k: 'stopPlaces', ship: v.id });
  }
  /** the stop button and its key: open the choices, or end the stop there is */
  private stopPress() {
    if (this.world.onPatrol && !openStop(this.world.stop) && ownWarning(this.world.pursuits)) { this.callOff(); return; }
    if (!openStop(this.world.stop)) { if (this.shipOpen) this.shipOpen = false; else this.openShip(); return; }
    if (performance.now() - this.stopAt < END_GUARD_MS) return;
    sfx.click(); this.world.stopControl({ k: 'stopEnd' });
  }
  private shipChoice(k: ShipChoice) {
    const w = this.world, v = w.checkTarget;
    if (k === 'check') { this.shipOpen = false; this.checkShip(); return; }
    if (k === 'next') { sfx.click(); if (!w.nextShip()) this.showToast('No other ship ahead', '#ffd27a', 2000); this.askPlaces(); return; }
    if (!v) { this.showToast('No ship close enough ahead on this road', '#ffd27a', 2500); return; }
    const place = k.startsWith('place') ? Number(k[5]) : undefined;
    if (place !== undefined && !(w.stopPlaces?.ship === v.id && w.stopPlaces.places[place])) return;
    // said here, so that the choices stay open while the officer puts the lights on
    if (!w.beacons) { this.showToast('Put your lights on first', '#ffb4a0', 2500); return; }
    sfx.click(); this.shipOpen = false; this.stopAt = performance.now();
    w.stopControl(place === undefined ? { k: 'stop', ship: v.id, dir: k as 'nearest' | 'follow' } : { k: 'stop', ship: v.id, dir: 'place', place });
  }
  /** the keys of a stop; true when the key was one of them */
  private shipKey(k: string, repeat: boolean): boolean {
    const p = (PLACE_KEYS as readonly string[]).indexOf(k), open = this.shipOpen;
    if (k !== STOP_KEY && k !== NEXT_SHIP_KEY && !(open && (k === FOLLOW_KEY || p >= 0))) return false;
    if (repeat) return true;
    if (k === NEXT_SHIP_KEY) this.shipChoice('next');
    else if (k === FOLLOW_KEY) this.shipChoice('follow');
    else if (p >= 0) this.shipChoice(`place${p}` as ShipChoice);
    else if (open) this.shipChoice('nearest');
    else this.stopPress();
    return true;
  }
  // ---- at a stopped vehicle: checks (#67) and arrest (#68)
  /** the officer's choices at a stopped vehicle are open; they open by themselves once, when the officer is beside it */
  private checksOpen = false;
  private checksFor = -1;
  private page = 0;
  /** the inspection this officer runs, while the vehicle stands */
  private get inspecting(): OfficerInspection | null {
    const s = this.world.stop, i = this.world.inspect;
    return this.world.onPatrol && s?.state === 'stopped' && i?.role === 'officer' && i.stop === s.id ? i : null;
  }
  private inspectChoice(k: InspectChoice) {
    const v = this.inspecting, w = this.world, upright = this.scale.width < this.scale.height;
    if (!v) return;
    if (k === 'release') { this.stopPress(); return; }
    if (k === 'back') { sfx.click(); this.checksOpen = !this.checksOpen; this.patrolOpen = false; return; }
    if (k === 'handOver') { sfx.click(); w.inspectControl({ k, on: !v.handingOver }); return; }
    if (k === 'arrest') { this.askArrest(v); return; }
    if (!choiceLive(k, v)) { if (v.blocked) this.showToast(`${v.blocked[0].toUpperCase()}${v.blocked.slice(1)}`, '#ffd27a', 2500); return; }
    // upright, the record has the choices' place, and the check runs there
    sfx.click(); this.page = 0; if (upright && this.patrolBtns.more) this.checksOpen = false;
    w.inspectControl({ k: 'check', check: k });
  }
  /** the keys at a stopped vehicle, and to take a stop over; true when the key was one of them */
  private inspectKey(k: string, repeat: boolean): boolean {
    const c = INSPECT_CHOICES.find((x) => INSPECT_KEY[x] === k);
    if (!c) return false;
    if (this.inspecting) { if (!repeat) this.inspectChoice(c); return true; }
    if (c !== 'handOver' || !this.world.takeOver || openStop(this.world.stop)) return false;
    if (!repeat) this.takeStop();
    return true;
  }
  private takeStop() { const t = this.world.takeOver; if (t) { sfx.click(); this.world.inspectControl({ k: 'takeOver', ship: t.ship }); } }
  private beforeArrest: { stop: number; money: number } | null = null;
  private arrestQ: { key: string; shown: number | null; box: Phaser.GameObjects.Container } | null = null;
  private askArrest(v: OfficerInspection) {
    if (this.arrestQ) return;
    if (v.blocked) { this.showToast(`${v.blocked[0].toUpperCase()}${v.blocked.slice(1)}`, '#ffd27a', 2500); return; }
    sfx.click();
    const keys = !patrolCompact(this.scale.width, this.scale.height);
    const q = this.arrestQ = { key: `${v.stop}:${v.discrepancies.join()}`, shown: null as number | null, box: this.question(arrestAsk(v), keys ? 'Do not  (Esc)' : 'Do not', () => this.closeArrest(), keys ? 'Arrest  (Enter)' : 'Arrest', (t) => this.arrest(t)) };
    this.whenDrawn((at) => { q.shown = at; });
  }
  private closeArrest() { this.arrestQ?.box.destroy(true); this.arrestQ = null; }
  private arrest(pressed: number) {
    if (!this.arrestQ || !mayTake(this.arrestQ.shown, pressed)) return;
    this.closeArrest(); sfx.click(); this.world.inspectControl({ k: 'arrest' });
  }
  private stopC: Phaser.GameObjects.Container | null = null; private stopState = '';
  /** what the card on screen looks like but for its numbers, and what shows those */
  private stopFace: { shape: string; words: Phaser.GameObjects.Text[]; labels: Phaser.GameObjects.Text[]; bar: (part: number | null) => void } | null = null;
  /** the guidance card, over the sat-nav banner while there is a stop to show, for the officer and the driver alike */
  private drawStop() {
    const w = this.world, W = this.scale.width, H = this.scale.height, over = W < H && !!this.patrolBtns.more;
    // (the choices for the next stop take the place of a card about the last one; upright, those at a stopped vehicle do too)
    const s = G.mode === 'drive' ? w.stop : null, v = (this.shipOpen && !openStop(s)) || (this.checksOpen && over) ? null : s;
    const mine = v && this.inspecting, theirs = v?.state === 'stopped' && w.inspect?.role === 'driver' && w.inspect.stop === v.id ? w.inspect : null;
    const take = !openStop(s) && !this.shipOpen && G.mode === 'drive' ? w.takeOver : null;
    // what the driver had before an arrest, to say on the depot's board what it cost
    if (s?.role === 'driver' && s.state === 'stopped') this.beforeArrest = { stop: s.id, money: G.money };
    const stop = take ? takeOverCard(take) : mine ? recordCard(mine, w.mp!.you.name, (id) => w.net.byId[id]?.name ?? id) : theirs ? driverCard(theirs) : v && stopCard(v);
    // with no stop to show, an officer at the scene of their call has its card there (#71)
    const own = !take && !s && !this.shipOpen && G.mode === 'drive' ? this.ownCall : null, scene = own && sceneCard(own.c, own.m), chase = this.pursuitCard(), card = chase && !(openStop(s) && ownPursuit(w.pursuits)?.state !== 'ended') ? chase : stop ?? scene;
    const wasScene = this.sceneShown, wasChase = this.chaseShown;
    this.sceneShown = !!scene && card === scene;
    this.chaseShown = !!chase?.asks && card === chase;
    // where one of these cards takes the other's place, a press meant for the old one's button does nothing
    if ((wasScene && this.chaseShown) || (wasChase && this.sceneShown)) this.askAt = this.sceneAt = performance.now();
    this.hearPursuit();
    // a pursuit's card and the one at the scene of a call are laid out alike: what to do, a measure, and up to two buttons
    const letters = !this.patrolBtns.more, plain = chase && card === chase ? { bar: chase.bar, acts: this.chaseActs(chase, letters) } : scene && card === scene ? { bar: scene.bar, acts: this.sceneActs(scene.buttons, letters) } : null;
    const faces = plain?.acts.map((a) => [a.label, a.live]), said = card && { ...card, asks: undefined, faces };
    const key = card ? `${JSON.stringify(said)}:${this.page}:${this.checksOpen}` : '';
    if (this.last.stop === key && (!key || this.stopC?.active)) return;
    const was = this.stopState, now = s ? `${s.id}:${s.state}` : '';
    if (now && now !== was) { if (s!.role === 'driver' && s!.state === 'ordered') sfx.warn(); else sfx.click(); }
    this.last.stop = key; this.stopState = now;
    // while only its numbers count, a card keeps its buttons: one made afresh cannot be pressed until the next frame
    const gauge = plain?.bar ?? null;
    const shape = card && !mine ? JSON.stringify({ ...said, bar: gauge !== null }).replace(/\d/g, '0') : '';
    if (shape && shape === this.stopFace?.shape && this.stopC?.active) { this.stopFace.words.forEach((x, i) => x.setText(cardWords(card!)[i])); plain?.acts.forEach((a, i) => this.stopFace!.labels[i]?.setText(a.label)); this.stopFace.bar(gauge); return; }
    this.stopC?.destroy(true); this.stopC = null; this.stopFace = null;
    if (!card) return;
    const b = this.banner, c = this.stopC = this.add.container(0, 0), size = Math.max(11, Math.round(13 * this.bu)), g = this.add.graphics(), keys = !this.patrolBtns.more;
    c.add(g);
    const words = cardWords(card).map((x, i, all) => this.txt(0, 0, x, 13, i === 0 ? '#ffffff' : i === all.length - 1 && card.clock ? '#ffe27a' : x.startsWith('EVIDENCE') ? '#ffd27a' : '#cfe6ff', i === 0 || (i === all.length - 1 && !!card.clock) || x.startsWith('EVIDENCE')).setFontSize(i === 0 ? size + 3 : size).setLineSpacing(1));
    let shown = words, box: Rect, at: { x: number; y: number }, buttons: { q: Rect; label: string; run: () => void; end: boolean; dim?: boolean }[] = [];
    if (plain) {
      const l = recordLayout(W, H, this.u, b, plain.acts.length, card === chase && chase?.asks ? SUPPORT_W : undefined), high = () => words.reduce((h, x) => h + x.setWordWrapWidth(l.width).height + 3, plain.bar === null ? -3 : 6);
      for (let px = size; high() > l.room && px > 10;) { px--; for (const x of words) x.setFontSize(px); }
      box = l.box(high()); at = { x: box.x + 8, y: box.y + 8 };
      buttons = l.buttons(box).map((q, i) => {
        const { label, run, live } = plain.acts[i];
        return { q, label, run, end: false, dim: !live };
      });
    } else if (mine) {
      // the record can be longer than its place: it turns a page at a time
      const measure = (n: number) => { const l = recordLayout(W, H, this.u, b, n), hs = words.map((x) => x.setWordWrapWidth(l.width).height); return { l, hs, pages: pagesOf(hs.slice(1), l.room - hs[0] - 3) }; };
      let m = measure(1); if (m.pages.length > 1) m = measure(2);
      const n = m.pages.length, page = this.page % n;
      shown = [words[0], ...m.pages[page].map((i) => words[i + 1])];
      for (const x of words) if (!shown.includes(x)) x.destroy();
      box = m.l.box(shown.reduce((h, x) => h + x.height + 3, -3)); at = { x: box.x + 8, y: box.y + 8 };
      const face = [{ label: `${this.checksOpen ? 'Close' : 'Checks'}${keys ? `  ${INSPECT_KEY.back.toUpperCase()}` : ''}`, run: () => this.inspectChoice('back') }, { label: `More ${page + 1}/${n}`, run: () => { sfx.click(); this.page = (page + 1) % n; } }];
      buttons = m.l.buttons(box).map((q, i) => ({ q, ...face[i], end: false }));
    } else {
      const l = stopCardLayout(W, H, b, (width) => words.reduce((h, x) => h + x.setWordWrapWidth(width).height + 3, -3), !!stop!.button);
      box = l.box; at = l.text;
      if (l.button) buttons = [{ q: l.button, label: take && keys ? `${stop!.button}  ${INSPECT_KEY.handOver.toUpperCase()}` : stop!.button!, run: () => (take ? this.takeStop() : this.stopPress()), end: !take }];
    }
    g.fillStyle(PANEL, 1); g.fillRoundedRect(box.x, box.y, box.w, box.h, 12);
    g.lineStyle(3, card.tone, 1); g.strokeRoundedRect(box.x, box.y, box.w, box.h, 12);
    let y = at.y;
    for (const x of shown) { x.setPosition(at.x, y); y += x.height + 3; c.add(x); }
    const bw = words[0].active ? words[0].style.wordWrapWidth! : 0, barG = this.add.graphics(), barY = y + 1; c.add(barG);
    const bar = (part: number | null) => { // (the number is in the words too)
      barG.clear(); if (part === null) return;
      barG.fillStyle(0x2a3456, 1); barG.fillRect(at.x, barY, bw, 5); barG.fillStyle(0xffffff, 1); barG.fillRect(at.x, barY, bw * part, 5);
    };
    bar(gauge);
    const labels: Phaser.GameObjects.Text[] = [];
    this.stopFace = shape ? { shape, words, labels, bar } : null;
    for (const o of buttons) { const q = o.q, e = this.btn(q.x + q.w / 2, q.y + q.h / 2, q.w, q.h, o.label, 12, o.run, ...(o.end ? [0x5a1f28, 0xff6b6b] : o.dim ? [0x161c30, 0x2a3456] : [])); if (o.dim) e.t.setColor('#8fa6d8'); e.t.setFontSize(12).setAlign('center').setWordWrapWidth(q.w - 6); labels.push(e.t); c.add(e.c); }
    this.root.add(c);
    if (this.arrestQ) this.root.bringToTop(this.arrestQ.box);
  }

  // ------------------------------------------------------------------ pursuits (#69)
  /** this driver's own pursuit, while the police are after them */
  private get suspect() { const v = ownPursuit(this.world.pursuits); return v && v.state !== 'ended' ? v : null; }
  private get resting() { return this.world.player.v <= 3; }
  private giveUpAt = -Infinity;
  private surrender() {
    if (!this.suspect || performance.now() - this.giveUpAt < 1500) return;
    if (!this.resting) { this.showToast('Stop first, then give yourself up', '#ffd27a', 2500); return; }
    sfx.click(); this.giveUpAt = performance.now(); this.world.surrender();
  }
  /** the officer calls off the warning they gave */
  private callOff() {
    if (performance.now() - this.stopAt < END_GUARD_MS) return;
    sfx.click(); this.stopAt = performance.now(); this.world.stopControl({ k: 'stopEnd' });
  }
  /** the pursuit's card, when there is one for this driver to act on or to be told of */
  private pursuitCard() {
    const w = this.world, own = ownPursuit(w.pursuits), warned = w.onPatrol && !openStop(w.stop) ? ownWarning(w.pursuits) : null;
    if (G.mode !== 'drive') return null;
    if (own) return suspectCard(own, w.player, this.resting, this.wentBy(own));
    if (!w.onPatrol || openStop(w.stop) || this.shipOpen) return null;
    const near = this.pursued;
    return warned ? warningCard(warned) : near ? chaseCard(near) : null;
  }
  /** the pursuit this officer is on, whose support they can ask for (#70) */
  private get pursued() { return this.world.onPatrol ? pursuitNear(this.world.pursuits, this.world.player, !!this.ownCall) : null; }
  private by = { key: '', passed: false };
  /** the suspect has passed the roadblock set for them, so it is no longer on their way */
  private wentBy(v: PursuitView): boolean {
    const b = v.support?.roadblock, p = this.world.player, key = b ? `${v.id}:${b.x}:${b.y}` : '';
    if (key !== this.by.key) this.by = { key, passed: false };
    if (!b) return false;
    const q = p.seg.path.at(p.s), r = p.seg.path.at(p.s + 10);
    return (this.by.passed = blockPassed(this.by.passed, b, p, { x: r.x - q.x, y: r.y - q.y }));
  }
  private askAt = -Infinity; private chaseShown = false;
  private askSupport(what: SupportDo) {
    const v = this.pursued;
    if (!v || performance.now() - this.askAt < 700) return;
    sfx.click(); this.askAt = performance.now(); this.world.askSupport(what, v);
  }
  /** the keys for support, while its card is up; true when the key was one of them */
  private supportKey(k: string, repeat: boolean): boolean {
    const what = SUPPORT_DOS.find((x) => SUPPORT_KEY[x] === k);
    if (!what || !this.chaseShown) return false;
    if (!repeat) this.askSupport(what);
    return true;
  }
  private chaseActs(c: PursuitCard, letters: boolean): CardAct[] {
    const on = (label: string, k: string) => (letters ? `${label}  ${k.toUpperCase()}` : label);
    if (c.asks) return c.asks.away ? [] : SUPPORT_DOS.map((x) => { const f = supportFace(x, c.asks!.support), [name, how] = f.label.split('\n'); return { label: `${on(name, SUPPORT_KEY[x])}\n${how}`, live: f.live, run: () => this.askSupport(x) }; });
    return c.button === 'surrender' ? [{ label: on('Give yourself up', SURRENDER_KEY), live: c.live, run: () => this.surrender() }] : c.button === 'callOff' ? [{ label: on('Call off', STOP_KEY), live: c.live, run: () => this.callOff() }] : [];
  }
  private pursuitSeen = '';
  /** a sound when a warning is given to this driver, and each time their wanted level rises */
  private hearPursuit() {
    const v = this.suspect, key = v ? `${v.id}:${v.state}:${v.level}` : '';
    if (key && key !== this.pursuitSeen) sfx.warn();
    this.pursuitSeen = key;
  }

  // ------------------------------------------------------------------ dispatch calls (#71)
  /** this officer's own call, with what the list says of it */
  private get ownCall() { const r = this.world.dispatch, m = r?.mine, c = m && r!.calls.find((x) => x.id === m.id); return c ? { c, m: m! } : null; }
  /** the card of the officer's call has the sat-nav banner's place now */
  private sceneShown = false;
  private sceneAt = -Infinity;
  private sceneActs(buttons: SceneButton[], letters: boolean): CardAct[] {
    return buttons.map((b) => ({ label: `${b === 'assist' ? 'Arrange recovery' : 'Hand back'}${letters ? `  ${(b === 'assist' ? ASSIST_KEY : HANDBACK_KEY).toUpperCase()}` : ''}`, live: true, run: () => this.scenePress(b) }));
  }
  private scenePress(b: SceneButton) {
    const own = this.ownCall;
    // (a second press must not reach the button that has taken this one's place)
    if (!own || performance.now() - this.sceneAt < 700) return;
    if (b === 'assist' && !canAssist(own.c, own.m)) { this.showToast(own.m.step, '#ffd27a', 3000); return; }
    sfx.click(); this.sceneAt = performance.now();
    this.world.callControl({ k: 'call', do: b });
  }
  /** the keys of a call; true when the key was one of them */
  private callKey(k: string, repeat: boolean): boolean {
    if (k === CALL_KEY) { if (!repeat) this.openCalls(); return true; }
    if (!this.sceneShown || (k !== HANDBACK_KEY && !(k === ASSIST_KEY && this.ownCall?.c.type === 'stranded' && this.ownCall.m.stage === 'act'))) return false;
    if (!repeat) this.scenePress(k === HANDBACK_KEY ? 'handback' : 'assist');
    return true;
  }
  /** the map, on the officer's own call, or the one just told, or the list */
  private openCalls(id = this.ownCall?.c.id ?? null, wanted?: number) {
    const w = this.world;
    if (this.modal || !w.openSectorMap()) return;
    if (wanted !== undefined) w.sectorMap?.calls.pursuit(wanted); else if (id === null) w.sectorMap?.calls.list(); else w.sectorMap?.calls.show(id);
  }
  private callsSeen: Set<number> | null = null; private callNews: { id: number; at: number } | null = null;
  /** the most urgent call that has come in since the last look, for a moment; not the ones there were when the shift began */
  private newCall(now: number) {
    const rec = this.world.dispatch;
    if (!rec) { this.callsSeen = null; this.callNews = null; return null; }
    const fresh = this.callsSeen ? rec.calls.filter((c) => !this.callsSeen!.has(c.id)) : [];
    this.callsSeen = new Set(rec.calls.map((c) => c.id));
    if (fresh.length) this.callNews = { id: fresh[0].id, at: now };
    return this.callNews && !rec.mine && now - this.callNews.at < CALL_NEWS_MS ? rec.calls.find((c) => c.id === this.callNews!.id) ?? null : null;
  }

  // ------------------------------------------------------------------ registration checks and sightings (#65)
  /** when the last check was asked (browser time): the authority takes one every two seconds */
  private checkAt = -Infinity;
  private checkWait() { return performance.now() - this.checkAt < LOOKUP.everyMs + 200; }
  private checkShip() {
    if (this.checkWait()) return;
    const w = this.world, v = w.checkTarget;
    sfx.click();
    if (!v) { this.showToast('No ship close enough ahead on this road', '#ffd27a', 2500); return; }
    if (!w.checkable) { this.showToast(`Only cargo ships have a registration to check: this is a ${shipName(v)}`, '#ffd27a', 3000); return; }
    this.checkAt = performance.now();
    w.checked = null; // the last ship's answer must not stand beside this one while it is asked, or if there is none
    w.intelControl({ k: 'lookup', ship: v.id });
  }
  /** the map, on the last answer while it shows, or else on the sightings */
  private openIntel(key = false) {
    const w = this.world, now = this.strip(), strip = key && typeof now?.open === 'object' ? null : now;
    if (strip?.open === 'ship') { this.openShip(); return; }
    if (typeof strip?.open === 'object') { this.openCalls(strip.open.call, strip.open.wanted); return; }
    if (this.modal || !w.openSectorMap()) return;
    if (strip?.open === 'answer') w.sectorMap?.intel.compare(); else if (strip) w.sectorMap?.intel.show(strip.open as number); else w.sectorMap?.intel.next();
  }
  private sightingsSeen = new Set<number>(); private news: { id: number; at: number } | null = null;
  /** what stands in the status line's place for a moment: the answer to a check, or a new sighting; tapped, it opens on the map */
  private strip(): { ways: string[]; open: 'answer' | 'ship' | number | { call: number | null; wanted?: number }; tone: number } | null {
    const w = this.world, now = performance.now(), list = (w.onPatrol && w.mp?.intel?.sightings) || [];
    const call = this.newCall(now), own = this.ownCall;
    if (!w.onPatrol) { this.sightingsSeen.clear(); this.news = null; return null; }
    for (const s of list) if (!this.sightingsSeen.has(s.id)) { this.sightingsSeen.add(s.id); if (!this.news || s.id > this.news.id) this.news = { id: s.id, at: now }; }
    const more = this.patrolBtns.more ? ' ▸' : `  (${INTEL_KEY.toUpperCase()})`;
    if (w.checked && now - w.checked.at < ANSWER_MS) { const a = answerLines(w.checked.reg, list); return { ways: a.ship.map((x) => `${x}\n${a.fit}${more}`), open: 'answer', tone: 0xffffff }; }
    const jump = this.patrolBtns.more ? ' ▸' : `  (${CALL_KEY.toUpperCase()})`, told = (text: string, id: number | null) => ({ ways: [text.replace('\n', `${jump}\n`)], open: { call: id }, tone: CYAN });
    const wanted = wantedList(w.pursuits)[0], over = endedFor(w.pursuits);
    if (over) return { ways: [endedStrip(over)], open: { call: null }, tone: over.end === 'escaped' || over.end === 'gone' ? 0xffb04a : 0x4fd68a };
    if (call) return told(newsStrip(call, w.callDistance(call)), call.id);
    const s = this.news && now - this.news.at < NEWS_MS ? list.find((x) => x.id === this.news!.id) : null;
    if (!s && own && !this.sceneShown) return told(mineStrip(own.c, own.m, w.callDistance(own.c)), own.c.id);
    if (!s && wanted) {
      const p = w.player, d = wanted.area ? Math.hypot(wanted.area.x - p.x, wanted.area.y - p.y) : 0;
      return { ...told(pursuitStrip(wanted, d), null), open: { call: null, wanted: wanted.id }, tone: 0xffb04a };
    }
    if (!s) {
      // on a phone, with nothing else to say there: the ship ahead, a tap away from its choices
      const v = this.patrolBtns.more && !w.backup && !openStop(w.stop) && !this.shipOpen ? w.checkTarget : null;
      if (v) return { ways: [`Ship ahead: ${shipName(v)} ▸\nCheck it or order a stop`], open: 'ship', tone: EDGE };
      const n = own || w.backup ? 0 : w.dispatch?.calls.length ?? 0;
      return n ? told(waitingStrip(n), null) : null;
    }
    const d = { ...s.desc, trailers: null };
    return { ways: [`New sighting ${s.id}${more}\n${descText(d)}`, `New sighting ${s.id}${more}\n${descText({ ...d, colour: null })}`], open: s.id, tone: 0xffc23c };
  }
  private stripZ: Phaser.GameObjects.Zone | null = null;
  /** the status line's press area, a finger high; live only while it has something to open */
  private stripZone(c: Phaser.GameObjects.Container, x: number, y: number, w: number, h: number) {
    const zh = Math.max(TOUCH_MIN, h);
    const z = this.stripZ = this.add.zone(x, y - (zh - h) / 2, w, zh).setOrigin(0).setInteractive();
    z.on('pointerdown', (_p: unknown, _x: unknown, _y: unknown, ev: Phaser.Types.Input.EventData) => { ev?.stopPropagation?.(); this.openIntel(); });
    z.input!.enabled = false; c.add(z);
  }

  /** the patrol panel follows the duty and the authority's lights and siren */
  private updatePatrol() {
    const w = this.world, on = w.onPatrol, lit = on && w.beacons, siren = on && w.siren, rec = on ? w.backup : null;
    const wait = this.patrolWait && (this.patrolWait.was === (this.patrolWait.k === 'lights' ? lit : this.patrolWait.k === 'siren' ? siren : !!rec)) && this.time.now - this.patrolWait.at < 1500 ? this.patrolWait.k : '';
    // the confirmed lights or siren moved on: a refusal of an earlier ask no longer describes the car, so it fades now
    const seen = `${lit}:${siren}:${rec?.state ?? ''}`;
    if (seen !== this.patrolSeen) {
      if (this.patrolSeen && this.toastTimer > 0.4 && this.toastAt >= this.patrolAsked[0] && this.toastAt < this.patrolAsked[1]) this.toastTimer = 0.4;
      this.patrolSeen = seen;
    }
    // the manoeuvres close with the shift, and in an accident, where the camera brings the car up the screen
    if (!on || w.player.state === 'crashed') this.patrolOpen = this.shipOpen = false;
    if (openStop(w.stop)) this.shipOpen = false;
    const insp = this.inspecting;
    if (!insp) this.checksOpen = false;
    else if (!insp.blocked && this.checksFor !== insp.stop) { this.checksFor = insp.stop; this.checksOpen = true; this.patrolOpen = false; this.page = 0; }
    // the question goes with the stop, and is asked afresh when what it rests on changes
    if (this.arrestQ && this.arrestQ.key !== `${insp?.stop}:${insp?.discrepancies.join()}`) { this.closeArrest(); if (insp) this.askArrest(insp); }
    if (this.patrolOpen) this.checksOpen = false;
    this.askPlaces();
    const strip = this.strip(), check = !on ? '' : this.checkWait() ? 'wait' : w.checkable ? 'ready' : w.checkTarget ? 'other' : 'none';
    const ends = on && openStop(w.stop) ? (w.stop!.state === 'stopped' ? 'Release' : 'Cancel stop') : '';
    const known = !!w.checkTarget && w.stopPlaces?.ship === w.checkTarget.id || !w.checkTarget, places = this.shipOpen && known && w.checkTarget ? w.stopPlaces!.places : [];
    const key = `${on}:${lit}:${siren}:${wait}:${this.patrolOpen}:${rec?.state}:${backupLine(rec)}:${strip?.ways[0]}:${check}:${ends}:${this.shipOpen}:${known}:${places.map((p) => placeFace(p)).join()}:${this.checksOpen}:${insp ? INSPECT_CHOICES.map((k) => choiceFace(k, insp) + choiceLive(k, insp)).join() : ''}`;
    if (this.last.patrol === key) return;
    this.last.patrol = key;
    this.patrolC.setVisible(on);
    if (this.patrolOpen || this.shipOpen || this.checksOpen) this.root.bringToTop(this.patrolC); // over a hint, while open
    if (this.arrestQ) this.root.bringToTop(this.arrestQ.box); // and the question over them
    if (!on) return;
    this.patrolT.setText(patrolStatus(lit, siren)).setColor(lit ? '#9fe9ff' : '#bcd2ff');
    const { lights, siren: sb, more, moves } = this.patrolBtns;
    // a phone has no keys to name
    const says = (what: string, state: string, key: string) => more ? `${what}\n${state}` : `${what} ${state}\n${key}`;
    lights!.t.setText(says('LIGHTS', wait === 'lights' ? '…' : lit ? 'ON' : 'OFF', 'L'));
    lights!.draw(lit ? 0x1d3fb8 : 0x1c2a52, lit ? 0xff5566 : EDGE);
    sb!.t.setText(says('SIREN', wait === 'siren' ? '…' : siren ? 'ON' : 'OFF', 'H'));
    sb!.draw(siren ? 0xb8282f : 0x1c2a52, siren ? 0xffffff : EDGE);
    for (const m of PATROL_MOVES) {
      const b = moves[m]!, dim = moveDimmed(m, lit);
      b.c.setVisible(more ? this.patrolOpen : !this.shipOpen && !this.checksOpen);
      b.draw(dim ? 0x161c30 : 0x1c2a52, dim ? 0x2a3456 : EDGE);
      b.t.setColor(dim ? '#8fa6d8' : '#ffffff');
    }
    this.drawBackup(rec, wait === 'backup', !!more, strip);
    const cb = this.patrolBtns.check!, ready = check === 'ready';
    const lamp = (b: Btn, live: boolean) => { b.t.setColor(live ? '#ffffff' : '#8fa6d8'); b.draw(live ? 0x1c2a52 : 0x161c30, live ? 0xffffff : 0x2a3456); };
    cb.t.setText(more ? (ends ? 'Check plate' : 'Ship ahead') : `${check === 'wait' ? 'Checking …' : 'Check plate'}  ${CHECK_KEY.toUpperCase()}`);
    lamp(cb, more ? check !== 'none' : ready);
    if (more) cb.c.setVisible(this.patrolOpen);
    const stop = this.patrolBtns.stop, ahead = !!w.checkTarget;
    if (stop) { stop.t.setText(`${ends || (this.shipOpen ? 'Close' : 'Order a stop')}  ${ends || !this.shipOpen ? STOP_KEY.toUpperCase() : 'Esc'}`); lamp(stop, !!ends || ahead || this.shipOpen); }
    for (const k of SHIP_CHOICES) {
      const b = this.patrolBtns.ship?.[k];
      if (!b) continue;
      b.c.setVisible(this.shipOpen);
      const i = k.startsWith('place') ? Number(k[5]) : -1;
      if (i >= 0) b.t.setText(`${placeFace(places[i], known)}${more || !places[i] ? '' : `  ${PLACE_KEYS[i].toUpperCase()}`}`);
      lamp(b, i >= 0 ? !!places[i] : k === 'check' ? ready : ahead);
    }
    for (const k of INSPECT_CHOICES) {
      const b = this.patrolBtns.inspect?.[k];
      if (!b) continue;
      b.c.setVisible(this.checksOpen);
      if (insp) { b.t.setText(`${choiceFace(k, insp)}${more ? '' : `  ${INSPECT_KEY[k].toUpperCase()}`}`); lamp(b, choiceLive(k, insp)); }
    }
    const opened = this.patrolOpen || this.shipOpen || this.checksOpen;
    if (more) this.shipG?.setVisible(this.shipOpen || this.checksOpen);
    more?.t.setText(opened ? 'CLOSE\n✕' : 'MOVES\n•••');
    more?.draw(opened ? 0x1d3a5c : 0x1c2a52, opened ? CYAN : EDGE);
  }

  /** the backup button says what it will do now, and the line under it (on a phone, under the job card) where the call is */
  private drawBackup(rec: WorldScene['backup'], waiting: boolean, phone: boolean, strip: ReturnType<UIScene['strip']>) {
    const b = this.patrolBtns.backup!, line = strip?.ways[0] ?? backupLine(rec), tone = rec ? BACKUP_TONE[rec.state] : EDGE;
    b.t.setText(phone ? (waiting ? 'BACKUP\n…' : backupFace(rec)) : `${waiting ? 'Backup …' : backupButton(rec).label}  ${BACKUP_KEY.toUpperCase()}`);
    if (phone) for (let px = 12; px >= 9; px--) { b.t.setFontSize(px); if (b.t.width <= b.w - 6) break; }
    b.draw(rec ? 0x1d3a5c : 0x1c2a52, tone);
    const size = phone ? 11 : Math.round(12 * this.patrolU), t = this.backupT, room = this.stripZ!.width - (phone ? 12 : 0);
    t.setWordWrapWidth(strip ? 0 : room).setFontSize(size).setText(line);
    // two lines, said shorter and then printed smaller until they fit
    if (strip) for (let px = size, i = 0; t.width > room && (i < strip.ways.length - 1 || px > 9);) { if (i < strip.ways.length - 1) t.setText(strip.ways[++i]); else t.setFontSize(--px); }
    this.stripZ!.input!.enabled = !!strip && !(phone && (this.patrolOpen || this.shipOpen || this.checksOpen));
    const g = this.backupG, r = this.backupR;
    if (!g) return;
    g.clear(); this.backupT.setVisible(!!line && !this.patrolOpen && !this.shipOpen && !this.checksOpen);
    if (!line || this.patrolOpen || this.shipOpen || this.checksOpen) return;
    g.fillStyle(PANEL, 0.94); g.fillRoundedRect(r.x, r.y, r.w, r.h, 8);
    g.lineStyle(2, strip?.tone ?? tone, 1); g.strokeRoundedRect(r.x, r.y, r.w, r.h, 8);
  }

  /** the radio panel grows downwards while a caption is showing */
  private drawRadioPanel(extra: number) {
    const u = this.u, W = this.scale.width, g = this.radioG; g.clear();
    const x = W - 264 * u, y = 80 * u, w = 250 * u, h = 46 * u + extra;
    g.fillStyle(0x000000, 0.25); g.fillRoundedRect(x + 3 * u, y + 4 * u, w, h, 12 * u);
    g.fillStyle(PANEL, 0.88); g.fillRoundedRect(x, y, w, h, 12 * u);
    g.lineStyle(2 * u, EDGE, 0.9); g.strokeRoundedRect(x, y, w, h, 12 * u);
  }
  private drawFuelIcon(g: Phaser.GameObjects.Graphics, x: number, y: number) {
    const u = this.u;
    g.fillStyle(0x5ad8ff, 1); g.fillRoundedRect(x - 9 * u, y - 13 * u, 15 * u, 26 * u, 3 * u);
    g.fillStyle(PANEL, 1); g.fillRect(x - 6 * u, y - 10 * u, 9 * u, 7 * u);
    g.lineStyle(3 * u, 0x5ad8ff, 1); g.lineBetween(x + 6 * u, y - 6 * u, x + 12 * u, y - 2 * u); g.lineBetween(x + 12 * u, y - 2 * u, x + 12 * u, y + 9 * u);
  }

  /** where the sat-nav goes if an exit is missed: the route on from just past it, refreshed while the warning shows */
  private insteadOf = new InsteadCache();
  /** the lane guidance for the next exit, from the route the simulation is following (advisory only, #54) */
  private exitGuidance(nav: NonNullable<WorldScene['nav']>): SatNavGuidance | null {
    const w = this.world, p = w.player;
    if (G.mode !== 'drive' || !(typeof nav.arrow === 'number' && nav.arrow !== 0) && nav.arrow !== 'U') return null;
    const t = w.traffic, net = w.net;
    return satNavGuidance({
      seg: p.seg, s: p.s, lane: p.pend ?? p.lane, speed: p.v, bComf: p.bComf, route: p.route,
      destination: w.jobStation()?.name ?? '',
      open: (seg, l, s) => !t.laneClosed(seg, l, s) && !t.deadLane(seg, l, s) && !t.dropping(seg, l, s),
      exitSpeed: (exit) => SPEEDS[exit.to.limit] ?? SPEEDS[3],
      instead: (exit) => {
        const goals = w.driver.goals();
        const key = `${w.waypoint ? 'wp' : ''}|${goals.map((g) => `${g.seg.id}:${Math.round(g.s)}`).join()}`;
        return this.insteadOf.get(exit, key, this.time.now, () => {
          const r = w.waypoint ? null : net.route(exit.from, exit.fromS + 2, goals, 0, true);
          const via = r?.trans.find((x) => x.type === 'exit');
          return via ? `new route via ${via.label}` : 'the sat-nav reroutes from here';
        });
      },
    });
  }

  private drawNavArrow(g: Phaser.GameObjects.Graphics, x: number, y: number, size: number, arrow: number | 'U' | 'dock' | 'fuel' | 'warn') {
    const u = this.bu; // drawn on the sat-nav banner, at its scale
    g.fillStyle(arrow === 'warn' ? 0xd88a1a : 0x1f7a4c, 1); g.fillRoundedRect(x - size / 2, y - size / 2, size, size, 10 * u);
    g.lineStyle(size * 0.13, 0xffffff, 1); g.fillStyle(0xffffff, 1);
    if (arrow === 'U') {
      const r = size * 0.2;
      g.beginPath(); g.arc(x, y - size * 0.06, r, 0, Math.PI, true); g.strokePath();
      g.lineBetween(x + r, y - size * 0.06, x + r, y + size * 0.3);
      g.fillTriangle(x - r - size * 0.13, y, x - r + size * 0.13, y, x - r, y + size * 0.22);
      return;
    }
    if (arrow === 'warn') {
      g.fillStyle(0xd88a1a, 1); g.fillRoundedRect(x - size / 2, y - size / 2, size, size, 10 * u);
      g.fillStyle(0xffffff, 1); g.fillTriangle(x, y - size * 0.3, x - size * 0.3, y + size * 0.24, x + size * 0.3, y + size * 0.24);
      g.fillStyle(0xd88a1a, 1); g.fillRect(x - size * 0.03, y - size * 0.14, size * 0.06, size * 0.2); g.fillCircle(x, y + size * 0.13, size * 0.04);
      return;
    }
    if (arrow === 'dock') {
      g.lineStyle(size * 0.08, 0xffffff, 1); g.strokeCircle(x, y, size * 0.26); g.fillCircle(x, y, size * 0.1);
      return;
    }
    if (arrow === 'fuel') {
      g.fillRoundedRect(x - size * 0.2, y - size * 0.26, size * 0.3, size * 0.52, 3 * u);
      g.fillStyle(0x1f7a4c, 1); g.fillRect(x - size * 0.14, y - size * 0.2, size * 0.18, size * 0.14);
      g.lineStyle(size * 0.06, 0xffffff, 1); g.lineBetween(x + size * 0.12, y - size * 0.12, x + size * 0.24, y - size * 0.04); g.lineBetween(x + size * 0.24, y - size * 0.04, x + size * 0.24, y + size * 0.2);
      return;
    }
    const a = (arrow * Math.PI) / 180;
    // bent arrow: straight stem then turn
    const sx = x - (arrow > 0 ? size * 0.1 : arrow < 0 ? -size * 0.1 : 0);
    g.lineBetween(sx, y + size * 0.32, sx, y + (arrow === 0 ? -size * 0.1 : 0));
    const dx = Math.sin(a), dy = -Math.cos(a);
    const ex = sx + dx * size * 0.22, ey = y + dy * size * 0.22 + (arrow === 0 ? -size * 0.05 : 0);
    if (arrow !== 0) g.lineBetween(sx, y, ex, ey);
    const px = -dy, py = dx, hl = size * 0.2;
    const tx = ex + dx * hl * 0.8, ty = ey + dy * hl * 0.8;
    g.fillTriangle(tx, ty, ex - dx * hl * 0.3 + px * hl, ey - dy * hl * 0.3 + py * hl, ex - dx * hl * 0.3 - px * hl, ey - dy * hl * 0.3 - py * hl);
  }

  private showToast(msg: string, color = '#ffffff', dur = 3200) {
    if (!this.toastT) return;
    const u = this.u;
    // a message wider than the screen goes on to a second line
    this.toastT.setWordWrapWidth(this.scale.width - 40 * u - 16).setAlign('center').setText(msg).setColor(color);
    const w = this.toastT.width + 40 * u, h = Math.max(40 * u, this.toastT.height + 16 * u);
    this.toastG.clear();
    this.toastG.fillStyle(0x0b1230, 0.92); this.toastG.fillRoundedRect(-w / 2, -h / 2, w, h, 20 * u);
    this.toastG.lineStyle(2 * u, CYAN, 0.8); this.toastG.strokeRoundedRect(-w / 2, -h / 2, w, h, 20 * u);
    this.toastBox.setVisible(true).setAlpha(1);
    this.toastBox.y = 10 * u + h / 2;
    this.toastBox.x = this.scale.width / 2;
    this.toastTimer = dur / 1000; this.toastAt = this.time.now;
  }
  private showHint(msg: string) {
    if (!this.hintT) return;
    const u = this.u;
    this.hintT.setText(msg);
    const w = Math.max(this.hintT.width, 300 * u) + 44 * u, h = this.hintT.height + 34 * u;
    this.hintG.clear();
    this.hintG.fillStyle(0x0b1230, 0.94); this.hintG.fillRoundedRect(-w / 2, -h / 2, w, h, 14 * u);
    this.hintG.lineStyle(2.5 * u, 0xffd23c, 0.9); this.hintG.strokeRoundedRect(-w / 2, -h / 2, w, h, 14 * u);
    this.hintBox.setVisible(true).setAlpha(1);
    this.hintTimer = 7.5;
  }

  private showZoneCard(z: ZoneDef) {
    this.zoneCardZone = z; this.zoneCardAt = performance.now();
    this.zoneShownAt[z.id] = this.time.now;
    this.zoneName.setText(z.name); this.zoneTag.setText(z.tagline);
    this.zoneCard.setVisible(true).setAlpha(0);
  }
  private updateZoneCard() {
    const now = performance.now(), wallDt = this.wallLast ? now - this.wallLast : 0;
    this.wallLast = now;
    if (this.pendingZone && G.mode === 'drive' && !this.modal && !G.paused) {
      const z = this.pendingZone; this.pendingZone = null;
      const last = this.zoneShownAt[z.id];
      if (last === undefined || this.time.now - last > 60000) this.showZoneCard(z);
    }
    if (this.zoneCardAt < 0) return;
    if (G.paused) { this.zoneCardAt += wallDt; return; }
    // fade in 0.8 s, hold 2.6 s, fade out 1.2 s, in real seconds
    const t = (now - this.zoneCardAt) / 1000;
    const a = t < 0.8 ? t / 0.8 : t < 3.4 ? 1 : Math.max(0, 1 - (t - 3.4) / 1.2);
    this.zoneCard.setAlpha(a);
    if (t >= 4.6) { this.zoneCardAt = -1; this.zoneCard.setVisible(false); }
  }

  override update(_t: number, dms: number) {
    const dt = dms / 1000;
    const u = this.u, W = this.scale.width;
    const w = this.world;
    if (!w.player) return;
    this.updateZoneCard();
    radio.update(dt);
    // stock and shortages on an open board are the authority's latest (#58)
    if (this.board && this.world.mp && this.board.market !== this.world.mp.market) this.openBoard();
    // underworld standing went up, and perhaps someone new will deal (#63)
    const uw = this.world.mp?.underworld ?? null;
    if (uw !== this.standingSeen) {
      const news = standingNews(this.standingSeen, uw, (id) => this.world.net.byId[id].name);
      this.standingSeen = uw;
      if (news) this.showToast(news, '#ffd27a', 5000);
    }
    // radio panel: station, volume ticks and the DJ / CB caption
    const rdk = `${radio.station}:${radio.volume}`;
    if (this.last.radio !== rdk) {
      this.last.radio = rdk;
      this.radioT.setText(radio.stationName()).setColor(radio.station ? '#ffe27a' : '#7f8aa8');
      if (this.radioT.width > 112 * u) this.radioT.setScale((112 * u) / this.radioT.width); else this.radioT.setScale(1);
      const g = this.radioVol; g.clear();
      for (let i = 0; i < 10; i++) { g.fillStyle(i < radio.volume ? 0x5ad8ff : 0x223058, 1); g.fillRoundedRect(W - 102 * u + i * 8 * u, 92 * u, 5 * u, 10 * u, 2 * u); }
    }
    const cap = radio.caption;
    const ck = cap ? `${cap.who}:${cap.call}:${cap.text}` : '';
    if (this.last.cap !== ck) {
      this.last.cap = ck;
      if (cap) {
        this.radioCap.setText(cap.who === 'cb' ? `${cap.call}: ${cap.text}` : cap.text).setColor(cap.who === 'cb' ? '#9fe9ff' : '#e6eeff').setVisible(true).setAlpha(1);
        this.drawRadioPanel(this.radioCap.height + 12 * u);
      } else { this.radioCap.setVisible(false); this.drawRadioPanel(0); }
    }
    if (cap) this.radioCap.setAlpha(cap.t > cap.dur ? Math.max(0, 1 - (cap.t - cap.dur) / 0.5) : 1);
    const set = (k: string, v: string, t: Phaser.GameObjects.Text) => { if (this.last[k] !== v) { this.last[k] = v; t.setText(v); } };
    set('money', money(G.money), this.moneyT);
    const rank = rankOf(G.earned);
    const nextAt = RANKS[rank + 1]?.at;
    // on a police shift the line says so instead of the trucker's rank (#60)
    const duty = w.duty;
    set('rank', duty ? `🚓 On duty · ${fleetVehicle(duty)?.name ?? duty}` : `${RANKS[rank].name} · ${G.deliveries} deliveries` + (nextAt ? `` : ' · max rank'), this.rankT);
    const rk = `${rank}:${Math.round(G.earned)}`;
    if (this.last.rk !== rk) {
      this.last.rk = rk;
      this.rankBar.clear();
      const frac = nextAt ? (G.earned - RANKS[rank].at) / (nextAt - RANKS[rank].at) : 1;
      this.rankBar.fillStyle(0x223058, 1); this.rankBar.fillRoundedRect(200 * u, 64 * u, 100 * u, 8 * u, 4 * u);
      this.rankBar.fillStyle(0xffd23c, 1); this.rankBar.fillRoundedRect(200 * u, 64 * u, Math.max(6, 100 * frac) * u, 8 * u, 4 * u);
    }
    // job card
    const job = G.job;
    const fav = w.favours ? w.favours.hud() : '';
    const jkey = (job ? `${job.id}:${job.stage}:${Math.floor(job.elapsed)}:${Math.round(w.remain / 100)}` : 'none') + '|' + fav + '|' + (this.giveBar ?? '');
    this.watchShift();
    if ((duty || this.over) && w.mp) this.drawDutyCard();
    else if (this.last.job !== jkey) {
      this.last.job = jkey;
      this.jobG.clear();
      // an illegal load says so, and what its papers say (#63); a favour then takes the bonus line's place
      const shady = job?.illegal, give = job && w.mp ? giveRow(u) : 0, h = (job ? 104 : 54) * u + (shady ? CARD_EXTRA * u : fav ? 22 * u : 0) + give;
      this.giveT.setVisible(!!give);
      const bar = this.giveBar;
      this.giveZ.input!.enabled = !!give && !bar;
      if (give) {
        this.giveT.setColor(bar ? '#a9bbe6' : '#ffb4a0').setText(bar ?? (patrolCompact(this.scale.width, this.scale.height) ? '✕ Tap to give up' : `✕ Give up job  (${GIVE_UP_KEY.toUpperCase()})`));
        this.giveT.setY(94 * u + h - give);
        this.giveZ.setSize(300 * u, h); this.giveZ.input!.hitArea.setSize(300 * u, h);
      }
      this.jobG.fillStyle(0x000000, 0.25); this.jobG.fillRoundedRect(17 * u, 98 * u, 300 * u, h, 12 * u);
      this.jobG.fillStyle(PANEL, 0.88); this.jobG.fillRoundedRect(14 * u, 94 * u, 300 * u, h, 12 * u);
      this.jobG.lineStyle(2 * u, job ? 0xffd23c : EDGE, 0.9); this.jobG.strokeRoundedRect(14 * u, 94 * u, 300 * u, h, 12 * u);
      if (job) {
        const dest = w.net.byId[job.stage === 'pickup' ? job.from : job.to].name;
        this.jobT.setText(`${shady ? '⚠ ' : ''}${job.stage === 'pickup' ? 'Collect: ' : ''}${job.cargo}`);
        this.jobT.setScale(Math.min(1, (272 * u) / this.jobT.width));
        const left = Math.max(0, job.target - job.elapsed);
        const bonus = left > 0 ? `On-time bonus: ${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')}` : 'Bonus time passed — no rush';
        this.jobSub.setText(`${job.stage === 'pickup' ? 'Pick up at' : 'Deliver to'} ${dest}\nPays ${money(job.pay)} · ${distTxt(w.remain)} to go\n${shady && fav ? fav : bonus}` + (shady ? `\n${cardLine(shady)}` : fav ? `\n${fav}` : ''));
      } else {
        this.jobT.setText(G.mode === 'title' ? 'Welcome, hauler' : 'No job right now').setScale(1);
        this.jobSub.setText('Dock at a station to pick one' + (fav ? `\n${fav}` : ''));
      }
    }
    // passengers card, tucked under the job card (a patrol car takes none)
    const pk = `${duty ? 'd' : ''}${this.over ? 'o' : ''}${G.pax}:${job ? 1 : 0}${w.mp ? 'm' : ''}${job?.illegal ? 'i' : ''}:${G.mode}:${w.pstate}:${G.pax > 0 ? w.nextStationName() : ''}`;
    if (this.last.pax !== pk) {
      this.last.pax = pk;
      this.paxG.clear();
      const show = G.mode === 'drive' && !duty && !(this.over && !G.pax) && (G.pax > 0 || w.pstate === 'parked');
      this.paxT.setVisible(show); this.paxSub.setVisible(show);
      if (show) {
        const y = (94 + (job ? 104 : 54) + (job?.illegal ? CARD_EXTRA : 0) + 8) * u + (job && w.mp ? giveRow(u) : 0), h = 56 * u;
        this.paxG.fillStyle(0x000000, 0.25); this.paxG.fillRoundedRect(17 * u, y + 4 * u, 300 * u, h, 12 * u);
        this.paxG.fillStyle(PANEL, 0.88); this.paxG.fillRoundedRect(14 * u, y, 300 * u, h, 12 * u);
        this.paxG.lineStyle(2 * u, G.pax > 0 ? 0x7ff0c0 : EDGE, 0.9); this.paxG.strokeRoundedRect(14 * u, y, 300 * u, h, 12 * u);
        this.paxG.fillStyle(0x7ff0c0, 1);
        for (let i = 0; i < PAX_MAX; i++) { this.paxG.fillStyle(i < G.pax ? 0x7ff0c0 : 0x223058, 1); this.paxG.fillCircle((262 + i * 18) * u, y + 18 * u, 6 * u); }
        this.paxT.setPosition(30 * u, y + 9 * u).setText(G.pax > 0 ? `Passengers ${G.pax}/${PAX_MAX}` : 'No passengers aboard');
        this.paxSub.setPosition(30 * u, y + 31 * u).setText(G.pax > 0 ? `Drop at next station: ${w.nextStationName()} · ${money(G.pax * PAX_PAY)} on arrival` : `Hitch-hikers at lay-bys pay ${money(PAX_PAY)} each`);
      }
    }
    // the question about giving up follows the job: gone with it, and asked afresh if the load goes aboard
    if (this.giveAsk) {
      if (!job || !this.mayGiveUp()) this.closeGiveUp();
      else if (this.giveAsk.key !== `${job.id}:${job.stage}`) { this.closeGiveUp(); this.askGiveUp(); }
    }
    // fuel
    const fk = Math.round(G.fuel * 200) + (w.pstate === 'fuel' ? 'f' : '');
    if (this.last.fuel !== fk) {
      this.last.fuel = fk;
      const g = this.fuelBar; g.clear();
      const x = W - 222 * u, y = 46 * u, bw = 196 * u, bh = 14 * u;
      g.fillStyle(0x223058, 1); g.fillRoundedRect(x, y - bh / 2, bw, bh, 7 * u);
      const col = G.fuel < 0.15 ? 0xff5a4a : G.fuel < 0.3 ? 0xffb03c : 0x4fe08a;
      g.fillStyle(col, 1); g.fillRoundedRect(x, y - bh / 2, Math.max(8 * u, bw * G.fuel), bh, 7 * u);
      this.fuelT.setText(w.pstate === 'fuel' ? `REFUELLING ${Math.round(G.fuel * 100)}%` : G.fuel <= 0 ? 'EMPTY — RESERVE' : `FUEL ${Math.round(G.fuel * 100)}%${G.fuel < 0.3 ? ' — LOW' : ''}`);
      this.fuelT.setColor(G.fuel < 0.3 ? '#ffb03c' : '#bcd2ff');
    }
    // speed buttons
    const lim = w.limit;
    const sk = `${G.speedSet}:${G.braking}:${lim}:${G.mode}:${w.pstate}`;
    if (this.last.speed !== sk) {
      this.last.speed = sk;
      this.speedBtns.forEach((b, i) => {
        const k = i + 1;
        const active = G.speedSet === k && !G.braking;
        const over = k > lim;
        b.draw(active ? (over ? 0xb8542a : 0x1f8a5a) : over ? 0x3a2a35 : 0x1c2a52, active ? 0xffffff : over ? 0xb8542a : EDGE);
      });
      this.brakeBtn.draw(G.braking ? 0xd83a32 : 0x5a1f28, G.braking ? 0xffffff : 0xff6b6b);
      this.limitT.setText(String(lim));
    }
    const p = w.player;
    const sp = `${Math.round(p.v * 4.5)} km/h` + (G.braking ? (w.autoHold ? ' · waiting for green' : ' · braking') : G.speedSet ? ` · cruise ${G.speedSet}` : '');
    // between an upright phone's controls there is only room for it on two lines (#97)
    set('sp', uprightPhone(this.scale.width, this.scale.height) ? sp.replace(' · ', '\n') : sp, this.speedT);
    this.updatePatrol();
    this.drawStop();
    // mute
    const mk = G.muted ? 'm' : 'u';
    if (this.last.mute !== mk) { this.last.mute = mk; this.muteBtn.t.setText(G.muted ? '✕' : '♪'); }
    // nav banner
    const base = w.nav;
    const guide = base ? this.exitGuidance(base) : null;
    const nav = base && guide ? { ...base, title: guide.title, sub: guide.sub, lanes: guide.lanes, aux: guide.aux, dist: guide.d, arrow: guide.arrow } : base;
    const tone: GuidanceTone = guide?.tone ?? 'calm';
    if (nav) {
      const nk = `${nav.title}|${nav.sub}|${Math.round(nav.dist / 50)}|${nav.lanes?.join()}|${nav.aux}|${p.pend ?? p.lane}|${String(nav.arrow)}|${tone}`;
      if (this.last.nav !== nk) {
        this.last.nav = nk;
        const b = this.banner, u = this.bu;
        // both lines shrink to fit the banner rather than run off its right edge
        const fit = (t: Phaser.GameObjects.Text, s: string) => {
          t.setScale(1).setText(s);
          if (t.width > b.w - 104 * u) t.setScale((b.w - 104 * u) / t.width);
        };
        fit(this.navTitle, nav.title);
        fit(this.navSub, nav.sub);
        // the banner gets louder as the decision point nears; all colours keep 4.5:1 or better on the dark panel
        this.navTitle.setColor(TONE_TITLE[tone]);
        this.navSub.setColor(tone === 'missed' ? '#ffd0c4' : '#9fe9ff');
        this.navDist.setText(nav.dist > 0 ? distTxt(nav.dist) : '');
        const g = this.navG; g.clear();
        if (tone !== 'calm') { g.fillStyle(TONE_EDGE[tone], 1); g.fillRoundedRect(b.x + 3 * u, b.y + 3 * u, 5 * u, b.h - 6 * u, 2 * u); }
        this.drawNavArrow(g, b.x + 44 * u, b.y + 44 * u, 62 * u, nav.arrow);
        if (nav.lanes) {
          const n = nav.lanes.length;
          const slots: { i: number; ok: boolean; aux: boolean }[] = nav.lanes.map((ok, i) => ({ i, ok, aux: false }));
          if (nav.aux < 0) slots.unshift({ i: -1, ok: true, aux: true });
          if (nav.aux > 0) slots.push({ i: n, ok: true, aux: true });
          // ten running lanes and an exit lane still fit: the arrows narrow rather than run off the banner
          const room = b.w - 104 * u, gap = (slots.length > 7 ? 3 : 5) * u;
          const lw = Math.min(26 * u, (room - gap * (slots.length - 1)) / slots.length), lh = 34 * u;
          const tw = slots.length * (lw + gap) - gap;
          let x = b.x + 92 * u + (b.w - 104 * u - tw) / 2;
          const y = b.y + 62 * u;
          const mineLane = p.pend ?? p.lane;
          for (const sl of slots) {
            const mine = sl.i === mineLane;
            g.fillStyle(sl.ok ? (sl.aux ? 0x1f7a4c : 0x1e5a8a) : 0x232a40, 1); g.fillRoundedRect(x, y, lw, lh, 5 * u);
            g.lineStyle(2 * u, sl.ok ? 0x7ff0c0 : 0x3a4560, 1); g.strokeRoundedRect(x, y, lw, lh, 5 * u);
            g.lineStyle(3 * u, sl.ok ? 0xffffff : 0x4a5370, 1);
            const cx = x + lw / 2;
            const k = Math.min(1, lw / (26 * u));
            if (sl.aux) { g.lineBetween(cx - (nav.aux > 0 ? 4 : -4) * k * u, y + lh - 7 * u, cx + (nav.aux > 0 ? 5 : -5) * k * u, y + 9 * u); g.fillStyle(0xffffff, 1); g.fillTriangle(cx + (nav.aux > 0 ? 8 : -8) * k * u, y + 5 * u, cx, y + 9 * u, cx + (nav.aux > 0 ? 7 : -7) * k * u, y + 14 * u); }
            else { g.lineBetween(cx, y + lh - 7 * u, cx, y + 11 * u); g.fillStyle(sl.ok ? 0xffffff : 0x4a5370, 1); g.fillTriangle(cx, y + 5 * u, cx - 5 * k * u, y + 12 * u, cx + 5 * k * u, y + 12 * u); }
            if (mine) { g.fillStyle(0xff5a3c, 1); g.fillTriangle(cx, y + lh + 3 * u, cx - 6 * u, y + lh + 11 * u, cx + 6 * u, y + lh + 11 * u); }
            x += lw + gap;
          }
        }
      }
    }
    // warnings
    let warn = '';
    if (p.state === 'crashed') { const ci = w.inc.list.find((i) => i.cas.includes(p)); warn = ci ? `${ci.kind === 'breakdown' ? '⛽' : '💥'} ${w.inc.status(ci)}` : '💥 Crash!'; }
    else if (w.pstate === 'pulled') warn = p.v > 3 ? '🚓 Police: pulling over…' : `🚓 Stopped by police — back on the road in ${Math.ceil(w.holdT)}s`;
    else if (w.hazardMsg) warn = w.hazardMsg;
    else if (w.redAhead) warn = '🚦 Red light ahead — press B to stop';
    else if (w.overT > 0.5) warn = `Over the limit (${lim}) — ease off!`;
    else if (G.mode === 'drive' && G.braking && G.speedSet === 0 && w.pstate === 'drive' && p.v < 2) warn = 'Pick a speed (1–5) to pull away';
    else if (w.pstate === 'parked') warn = 'Resting in the lay-by — pick a speed to pull out';
    if (this.last.warn !== warn) {
      this.last.warn = warn;
      this.warnBox.setVisible(!!warn);
      this.warnT.setText(warn);
      const wg = this.warnBox.list[0] as Phaser.GameObjects.Graphics;
      const ww = Math.max(300 * u, this.warnT.width + 40 * u);
      const good = warn.startsWith('Pick') || warn.startsWith('Resting') || warn.startsWith('🔋');
      wg.clear(); wg.fillStyle(good ? 0x14503a : 0x6a1820, 0.95); wg.fillRoundedRect(-ww / 2, -18 * u, ww, 36 * u, 18 * u);
      wg.lineStyle(2 * u, good ? 0x7ff0c0 : 0xff6b6b, 1); wg.strokeRoundedRect(-ww / 2, -18 * u, ww, 36 * u, 18 * u);
    }
    if (this.warnBox.visible) this.warnBox.setAlpha(0.75 + 0.25 * Math.sin(this.time.now / 160));
    // toasts & hints
    if (this.toastTimer > 0) { this.toastTimer -= dt; if (this.toastTimer < 0.4) this.toastBox.setAlpha(Math.max(0, this.toastTimer / 0.4)); if (this.toastTimer <= 0) this.toastBox.setVisible(false); }
    if (this.hintTimer > 0) { this.hintTimer -= dt; if (this.hintTimer < 0.5) this.hintBox.setAlpha(Math.max(0, this.hintTimer / 0.5)); if (this.hintTimer <= 0) this.hintBox.setVisible(false); }
  }

  // ------------------------------------------------------------------ modals
  private closeModal() { this.board = null; this.shady = null; this.sheet = null; this.career = null; if (this.modal) { this.modal.destroy(true); this.modal = null; } }
  private dim(): Phaser.GameObjects.Container {
    this.closeModal();
    const W = this.scale.width, H = this.scale.height;
    const c = this.add.container(0, 0).setDepth(100);
    const bg = this.add.graphics(); bg.fillStyle(0x050817, 0.62); bg.fillRect(0, 0, W, H);
    bg.setInteractive(new Phaser.Geom.Rectangle(0, 0, W, H), Phaser.Geom.Rectangle.Contains);
    c.add(bg);
    this.modal = c;
    return c;
  }
  showTitle() {
    const W = this.scale.width, H = this.scale.height, u = this.u;
    const c = this.dim();
    const t1 = this.txt(W / 2, H * 0.22, 'SPACE TRUCKER', 72, '#ffffff', true, [0.5, 0.5]);
    t1.setStroke('#1c2a52', 10 * u).setShadow(0, 6 * u, '#000000', 12 * u, true, true);
    c.add(t1);
    c.add(this.txt(W / 2, H * 0.22 + 56 * u, 'Freelance hauling on the interstellar highways', 20, '#9fe9ff', false, [0.5, 0.5]));
    const lines = [
      ['1 – 5', 'Pick your cruise speed (click or keys)'],
      ['B', 'Brake — stops at red lights, resumes on green'],
      ['A / D', 'Change lane — move into exit lanes to leave'],
      ['Sat-nav', 'Shows your next exit and the lane to be in'],
    ];
    const px = W / 2 - 250 * u;
    c.add(this.panel(px - 20 * u, H * 0.4 - 18 * u, 540 * u, 172 * u, 0.9));
    lines.forEach(([k, d], i) => {
      c.add(this.txt(px, H * 0.4 + i * 38 * u, k, 18, '#ffe27a'));
      c.add(this.txt(px + 150 * u, H * 0.4 + i * 38 * u + 2 * u, d, 16, '#e6eeff', false));
    });
    const b = this.btn(W / 2, H * 0.4 + 230 * u, 300 * u, 66 * u, 'Start your shift', 24, () => this.startGame(), 0x1f8a5a, 0x7ff0c0);
    c.add(b.c);
    this.tweens.add({ targets: b.c, scale: 1.05, yoyo: true, repeat: -1, duration: 800, ease: 'Sine.inOut' });
    c.add(this.txt(W / 2, H - 30 * u, 'No crashes, no fail state — just the open road. Police fines and fuel keep you honest.', 14, '#8fa6d8', false, [0.5, 0.5]));
  }
  private startGame() {
    sfx.init(); sfx.setMuted(G.muted); sfx.click();
    radio.start();
    this.closeModal();
    this.world.openFirstBoard();
  }
  openBoard() {
    const pb = this.pendingBoard; if (!pb) return;
    // the player chose from the board already open while this one waited its turn: they are driving, not at a board (#57)
    if (!boardStillWanted(this.world.mp?.boardGate() ?? null)) return;
    // docked with the sector map open (a shared drive goes on under it): the board takes over, and its keys with it
    if (this.world.sectorOpen) this.world.closeSectorMap();
    // an illegal work page is open: the news is for that page (#63)
    if (this.shady && this.refreshShady()) return;
    // the board after an arrest says what it cost, where a delivery says what it paid
    const s = this.world.stop, had = this.beforeArrest;
    if (!pb.summary && s?.state === 'arrested' && s.role === 'driver' && had?.stop === s.id) { pb.summary = { arrested: arrestCost(money(Math.max(0, had.money - G.money))) }; this.beforeArrest = null; }
    const { st, jobs, summary } = pb, market = this.world.mp?.market ?? null, online = !!this.world.mp;
    const W = this.scale.width, H = this.scale.height;
    const stock = dockStockLine(market, st.id), landed = summary?.landed ? landedLine(summary.landed as Landed, (id) => this.world.net.byId[id].name) : null;
    const strip = this.hasShady() ? stripText(pb.illegal, this.world.mp?.underworld?.standing ?? 0, money, W >= 640) : null;
    const layout = boardLayout(W, H, this.u, { jobs: jobs.length, stock: !!stock, delivered: summary ? (landed || summary.arrested ? 2 : 1) : 0, shady: !!strip });
    const { narrow, u } = layout, k = u / this.u;
    const txt = (x: number, y: number, s: string, size: number, color?: string, bold?: boolean, origin?: [number, number]) => this.txt(x, y, s, size * k, color, bold, origin);
    const btn = (x: number, y: number, w: number, h: number, label: string, size: number, run: () => void, fill?: number, stroke?: number) => this.btn(x, y, w, h, label, size * k, run, fill, stroke);
    const nameOf = (id: string) => this.world.net.byId[id].name;
    const was = this.board, c = this.dim();
    const pw = Math.min(W - (narrow ? 16 : 40) * u, 720 * u), pad = (narrow ? 12 : 20) * u, wrap = (t: Phaser.GameObjects.Text, w: number) => t.setWordWrapWidth(w);
    const rh = layout.rowH * u, headH = layout.headH * u, footH = layout.footH * u;
    const stockT = stock ? wrap(txt(0, 0, stock, 13, '#cfe0ff', false), pw - 2 * pad) : null;
    const stockH = stockT ? stockT.height + 10 * u : 0, sumH = layout.sumH * u;
    const ph = headH + stockH + (summary ? sumH + 12 * u : 0) + Math.max(jobs.length * rh, 90 * u) + footH;
    const x0 = W / 2 - pw / 2, y0 = Math.max(6 * u, H / 2 - ph / 2);
    c.add(this.panel(x0, y0, pw, ph, 0.97));
    const hdr = this.add.graphics(), hx = x0 + (narrow ? 30 : 42) * u, tx = x0 + (narrow ? 58 : 74) * u;
    hdr.fillStyle(st.color, 1); hdr.fillCircle(hx, y0 + 42 * u, 20 * u);
    hdr.fillStyle(PANEL, 1); hdr.fillCircle(hx, y0 + 42 * u, 9 * u);
    c.add(hdr);
    const title = txt(tx, y0 + 20 * u, narrow ? st.name : `${st.name} — Job Board`, 24);
    if (tx + title.width > x0 + pw - pad) title.setScale((x0 + pw - pad - tx) / title.width);
    c.add(title);
    c.add(txt(tx, y0 + 50 * u, `${narrow ? '' : `${st.kind} · You have `}${money(G.money)} · Rank: ${RANKS[rankOf(G.earned)].name}`, 14, '#9fe9ff', false));
    const afford = UPGRADES.some((d) => { const n = nextUpgrade(d); return !!n && n.price <= G.money; });
    const bx = narrow ? x0 + pw / 2 : x0 + pw - 100 * u, by = y0 + (narrow ? 98 : 40) * u, bw = narrow ? pw - 2 * pad : 160 * u;
    // the garage spends solo savings; a shared drive's money is the server's and it sells no upgrades yet (#48)
    if (!online) {
      const gb = btn(bx, by, bw, 44 * u, afford ? 'Rig Garage ★' : 'Rig Garage', 18, () => { pb.summary = null; this.openGarage(); }, afford ? 0x8a6a1f : 0x1c2a52, afford ? 0xffe27a : EDGE);
      c.add(gb.c);
      if (afford) this.tweens.add({ targets: gb.c, scale: 1.06, yoyo: true, repeat: -1, duration: 700, ease: 'Sine.inOut' });
    } else if (this.world.hasHQ) {
      // online, the career changes only at the Police HQ desk (#60): leave for it with no contract
      c.add(btn(bx, by, bw, 44 * u, narrow ? 'Police HQ ▸' : 'Police HQ (H) ▸', 18, () => { if (this.boardReady()) this.boardToHQ(); }, 0x1c2a52, 0x7fb4ff).c);
    }
    let y = y0 + headH;
    if (stockT) { stockT.setPosition(x0 + pad, y); c.add(stockT); y += stockH; }
    if (summary) {
      const sg = this.add.graphics();
      const arrested: [string, string] | undefined = summary.arrested;
      sg.fillStyle(arrested ? 0x5a1f28 : 0x14503a, 1); sg.fillRoundedRect(x0 + pad, y, pw - 2 * pad, sumH, 10 * u);
      c.add(sg);
      const s = arrested ? arrested[0] : `Delivered ${summary.cargo}: +${money(summary.pay)}` + (summary.bonus ? `  (+${money(summary.bonus)} on-time bonus!)` : '') + (summary.rankUp ? `   ★ Promoted to ${summary.rankUp}!` : '');
      const second = arrested ? arrested[1] : landed;
      const rows = second ? [txt(x0 + pw / 2, y + 19 * u, s, 16, arrested ? '#ffffff' : '#b8ffd8', true, [0.5, 0.5]), txt(x0 + pw / 2, y + 42 * u, second, 13, arrested ? '#ffe3e3' : '#e6fff2', false, [0.5, 0.5])] : [txt(x0 + pw / 2, y + 20 * u, s, 16, '#b8ffd8', true, [0.5, 0.5])];
      for (const t of rows) { if (t.width > pw - 3 * pad) t.setScale((pw - 3 * pad) / t.width); c.add(t); }
      y += sumH + 12 * u;
    }
    if (!jobs.length) c.add(wrap(txt(W / 2, y + 40 * u, emptyBoardText(market, st.id), 16, '#cfe0ff', false, [0.5, 0.5]).setAlign('center'), pw - 3 * pad));
    jobs.forEach((job, i) => {
      const g = this.add.graphics(), dim = !!job.locked, dst = this.world.net.byId[job.to], cls = CLASSES[job.cls];
      g.fillStyle(dim ? 0x1a2036 : 0x1c2a52, 1); g.fillRoundedRect(x0 + pad, y, pw - 2 * pad, rh - 10 * u, 10 * u);
      g.lineStyle(2 * u, dim ? 0x2a3350 : EDGE, 1); g.strokeRoundedRect(x0 + pad, y, pw - 2 * pad, rh - 10 * u, 10 * u);
      const dx = x0 + pad + (narrow ? 20 : 30) * u, lx = dx + (narrow ? 20 : 22) * u, right = x0 + pw - pad;
      g.fillStyle(dst.color, 1); g.fillCircle(dx, y + (narrow ? 22 : 30) * u, (narrow ? 9 : 12) * u);
      c.add(g);
      // locked rows stay readable: the text says why, the shade only repeats it
      c.add(txt(lx, y + 12 * u, job.cargo, 19, dim ? '#a9b4d0' : '#ffffff'));
      const route = job.remote ? `Collect at ${nameOf(job.from)} → deliver to ${dst.name}` : `${online ? 'Loads here → ' : 'To '}${dst.name}`;
      const detail = `${cls.name} · ${distTxt(job.dist)} · bonus if under ${Math.ceil(job.target / 60)} min`;
      const short = Math.max(0, RANKS[cls.rank].at - G.earned), why = `Needs rank\n${RANKS[cls.rank].name}\n${money(short)} to go`;
      const run = () => { if (this.boardReady()) this.takeJob(job); };
      if (narrow) {
        c.add(txt(right - 12 * u, y + 12 * u, money(job.pay), 20, dim ? '#a9b4d0' : '#ffe27a', true, [1, 0]));
        const w = right - lx - 128 * u;
        const rt = wrap(txt(lx, y + 40 * u, route, 13, dim ? '#a9b4d0' : '#9fe9ff', false), w); c.add(rt);
        c.add(wrap(txt(lx, rt.y + rt.height + 3 * u, detail, 12, '#a9bce6', false), w));
        if (dim) c.add(txt(right - 62 * u, y + 74 * u, why, 12, '#d2daf0', true, [0.5, 0.5]).setAlign('center'));
        else c.add(btn(right - 62 * u, y + 76 * u, 104 * u, 50 * u, 'Accept', 18, run, 0x1f8a5a, 0x7ff0c0).c);
      } else {
        c.add(txt(lx, y + 40 * u, route, 14, dim ? '#a9b4d0' : '#9fe9ff', false));
        c.add(txt(lx, y + 62 * u, detail, 13, '#a9bce6', false));
        c.add(txt(x0 + pw - 190 * u, y + 26 * u, money(job.pay), 24, dim ? '#a9b4d0' : '#ffe27a', true, [1, 0.5]));
        if (dim) c.add(txt(x0 + pw - 100 * u, y + 44 * u, why, 13, '#d2daf0', true, [0.5, 0.5]).setAlign('center'));
        else c.add(btn(x0 + pw - 100 * u, y + 44 * u, 130 * u, 50 * u, `Accept (${i + 1})`, 18, run, 0x1f8a5a, 0x7ff0c0).c);
      }
      y += rh;
    });
    const foot = online ? 'Bigger hauls unlock as you earn. The board updates as loads are taken.' : 'Bigger hauls unlock as you earn. Spend your earnings in the Rig Garage.';
    if (strip) {
      const sb = btn(W / 2, y0 + ph - 33 * u, pw - 2 * pad, 46 * u, strip, 15, () => { sfx.click(); this.openShady(); }, pb.illegal.length ? 0x4a3208 : 0x1c2a52, pb.illegal.length ? 0xffb347 : EDGE);
      if (sb.t.width > sb.w - 16 * u) sb.t.setScale((sb.w - 16 * u) / sb.t.width);
      c.add(sb.c);
    }
    const footT = txt(W / 2, y0 + ph - 22 * u, foot, narrow ? 11 : 13, '#a9bce6', false, [0.5, 0.5]);
    if (footT.width > pw - 2 * pad) footT.setScale((pw - 2 * pad) / footT.width);
    if (strip) footT.destroy(); else c.add(footT);
    // the number keys take a row only once it has been on screen for a moment: 1 to 5 set the speed on the road, and a
    // refresh can put another load under the same number
    const rows = jobs.map((x) => `${x.id}:${x.pay}`).join('|');
    this.board = { jobs, rows, since: was?.rows === rows ? was.since : this.time.now, market };
    save();
  }
  private takeJob(job: Job) { this.closeModal(); sfx.coin(); G.mode = 'drive'; bus.emit('accept', job); }
  private boardToHQ() { this.closeModal(); sfx.click(); G.mode = 'drive'; this.world.departForHQ(); }
  /** a key on the open job board: 1 to 3 accept a row, H leaves for Police HQ (online) */
  private boardKey(k: string) {
    const b = this.board!;
    if (this.time.now - b.since < BOARD_KEY_DELAY) return;
    if (k === 'h' && this.world.mp && this.world.hasHQ) { this.boardToHQ(); return; }
    if (k === 'i' && this.hasShady() && (this.pendingBoard?.illegal.length || this.world.mp?.underworld?.standing)) { sfx.click(); this.openShady(); return; }
    const job = b.jobs[Number(k) - 1];
    if (!job) return;
    if (job.locked) this.showToast(`${job.cargo} needs rank ${RANKS[CLASSES[job.cls].rank].name}`, '#ffd27a', 2500); else this.takeJob(job);
  }

  // ------------------------------------------------------------------ illegal work (#63)
  /** illegal work is for truckers in a shared drive: never on a police shift */
  private hasShady(): boolean { const mp = this.world.mp; return !!mp && !mp.driver.duty; }
  /** a board arrived while an illegal page is open: true when that page has dealt with it */
  private refreshShady(): boolean {
    const pb = this.pendingBoard!, open = this.shady!.job;
    if (open) {
      const now = pb.illegal.find((j) => j.id === open.id);
      if (now && now.pay === open.pay && !now.locked === !open.locked) return true;
      this.showToast('That offer has gone', '#ffd27a', 3000);
    }
    if (!pb.illegal.length && !this.world.mp?.underworld?.standing) { this.closeModal(); return false; }
    this.openShady();
    return true;
  }
  /** a page of its own look: a striped bar across the top, the warning sign and the word */
  private shadyPage(l: { u: number; w: number; h: number; pad: number }, title: string, sub: string) {
    const W = this.scale.width, H = this.scale.height, { u } = l, k = u / this.u, c = this.dim();
    const pw = l.w * u, ph = l.h * u, x0 = W / 2 - pw / 2, y0 = H / 2 - ph / 2, pad = l.pad * u;
    c.add(this.panel(x0, y0, pw, ph, 0.98));
    const g = this.add.graphics(), sw = 14 * u, sh = 10 * u, y = y0 + 8 * u;
    for (let x = x0 + pad, i = 0; x < x0 + pw - pad - 1; x += sw, i++) { g.fillStyle(i % 2 ? 0x1a1405 : 0xffb347, 1); g.fillRect(x, y, Math.min(sw, x0 + pw - pad - x), sh); }
    c.add(g);
    const t = this.txt(x0 + pad, y0 + 26 * u, title, 22 * k, '#ffd27a');
    if (t.width > pw - 2 * pad) t.setScale((pw - 2 * pad) / t.width);
    c.add(t);
    const s = this.txt(x0 + pad, y0 + 56 * u, sub, 13 * k, '#cfe0ff', false).setWordWrapWidth(pw - 2 * pad);
    if (s.height > 44 * u) s.setScale((44 * u) / s.height);
    c.add(s);
    return { c, x0, y0, pw, ph, pad, u, k };
  }
  private openShady() {
    const pb = this.pendingBoard; if (!pb || !this.hasShady()) return;
    const offers = pb.illegal, nameOf = (id: string) => this.world.net.byId[id].name;
    const l = listLayout(this.scale.width, this.scale.height, this.u, offers.length);
    const { c, x0, y0, pw, ph, pad, u, k } = this.shadyPage(l, `⚠ Illegal work — ${pb.st.name}`, standingLine(this.world.mp!.underworld, nameOf));
    let y = y0 + l.headH * u;
    if (!offers.length) c.add(this.txt(x0 + pw / 2, y + 40 * u, 'No illegal work here just now.', 16 * k, '#cfe0ff', false, [0.5, 0.5]));
    offers.forEach((job, i) => {
      const x = job.illegal!, right = x0 + pw - pad, lx = x0 + pad + 14 * u, bw = 112 * u, w = right - lx - bw - 24 * u, g = this.add.graphics();
      // tall rows: the pay stands over the button; wide ones have no height for that, and it stands beside it
      const payX = l.narrow ? right - 12 * u : right - bw - 28 * u;
      g.fillStyle(0x2b2110, 1); g.fillRoundedRect(x0 + pad, y, pw - 2 * pad, l.rowH * u - 10 * u, 10 * u);
      g.lineStyle(2 * u, 0xffb347, 1); g.strokeRoundedRect(x0 + pad, y, pw - 2 * pad, l.rowH * u - 10 * u, 10 * u);
      c.add(g);
      const name = this.txt(lx, y + 10 * u, `${MARK} · ${job.cargo}`, 17 * k, '#ffe2b0');
      const nameW = payX - lx - 92 * u;
      if (name.width > nameW) name.setScale(nameW / name.width);
      c.add(name);
      c.add(this.txt(payX, y + 10 * u, money(job.pay), 20 * k, '#ffe27a', true, [1, 0]));
      const a = this.txt(lx, y + 36 * u, `${sourceText(x)} · ${riskText(x)}`, 13 * k, '#ffd27a', false).setWordWrapWidth(w);
      const route = job.remote ? `Collect at ${nameOf(job.from)} → ${nameOf(job.to)}` : `Loads here → ${nameOf(job.to)}`;
      c.add([a, this.txt(lx, a.y + a.height + 3 * u, `${route} · ${distTxt(job.dist)}`, 13 * k, '#cfe0ff', false).setWordWrapWidth(w)]);
      const bx = right - 12 * u - bw / 2, by = y + (l.narrow ? l.rowH - 42 : (l.rowH - 10) / 2) * u;
      if (job.locked) c.add(this.txt(bx, by, `Needs rank\n${RANKS[CLASSES[job.cls].rank].name}`, 12 * k, '#d2daf0', true, [0.5, 0.5]).setAlign('center'));
      else c.add(this.btn(bx, by, bw, 46 * u, this.scale.width >= 640 ? `Review (${i + 1})` : 'Review', 16 * k, () => { sfx.click(); this.openReview(job); }, 0x4a3208, 0xffb347).c);
      y += l.rowH * u;
    });
    c.add(this.btn(x0 + pw / 2, y0 + ph - 38 * u, Math.min(300 * u, pw - 2 * pad), 48 * u, 'Back to the job board', 17 * k, () => this.shadyBack(), 0x1c2a52, EDGE).c);
    this.shady = { job: null, since: this.time.now, shown: null };
  }
  /** everything about one offer, and the only place it can be taken from */
  private openReview(job: Job) {
    const pb = this.pendingBoard; if (!pb || !job.illegal) return;
    const nameOf = (id: string) => this.world.net.byId[id].name;
    const lines = reviewLines(job, job.illegal, { from: nameOf(job.from), to: nameOf(job.to), run: `${distTxt(job.dist)}, bonus if under ${Math.ceil(job.target / 60)} min`, pay: money(job.pay) });
    const l = reviewLayout(this.scale.width, this.scale.height, this.u, lines);
    const { c, x0, y0, pw, ph, pad, u, k } = this.shadyPage(l, `${MARK} JOB — ${job.cargo}`, 'Check the terms. Nothing is agreed until you take it.');
    let y = y0 + l.headH * u;
    for (const [label, text] of lines) {
      const t = this.txt(x0 + pad + REVIEW.label * u, y, text, REVIEW.size * k, label === 'Pay' ? '#ffe27a' : '#ffffff', label === 'Pay').setWordWrapWidth(pw - 2 * pad - REVIEW.label * u);
      c.add([this.txt(x0 + pad, y, label, REVIEW.size * k, '#ffd27a'), t]);
      y += Math.max(REVIEW.line * u, t.height) + REVIEW.gap * u;
    }
    const bw = (pw - 2 * pad - 12 * u) / 2, by = y0 + ph - 38 * u, keys = this.scale.width >= 640;
    const take = this.btn(x0 + pad + bw / 2, by, bw, 50 * u, `Take illegal job${keys ? ' (T)' : ''}`, 16 * k, () => this.takeShady(this.input.activePointer.downTime), 0x7a3b10, 0xffb347);
    take.c.setAlpha(0.45);
    c.add([take.c, this.btn(x0 + pw - pad - bw / 2, by, bw, 50 * u, `Back${keys ? ' (Esc)' : ''}`, 16 * k, () => this.shadyBack(), 0x1c2a52, EDGE).c]);
    const page = this.shady = { job, since: this.time.now, shown: null as number | null };
    this.whenDrawn((at) => {
      page.shown = at;
      window.setTimeout(() => { if (this.shady === page && take.c.active) take.c.setAlpha(1); }, TAKE_DELAY);
    });
  }
  /** at the end of the second frame from now, in browser time: by then the first one has reached the screen */
  private whenDrawn(f: (at: number) => void) {
    const drawn = Phaser.Core.Events.POST_RENDER;
    this.game.events.once(drawn, () => this.game.events.once(drawn, () => f(performance.now())));
  }
  /** whether a press on the job board counts: not in the first moment after Back brought it up */
  private boardReady(): boolean { return !this.returned || mayTake(this.returned.shown, this.input.activePointer.downTime); }
  /** `pressed`: when the finger or key went down, in browser time */
  private takeShady(pressed: number) { const s = this.shady; if (s?.job && mayTake(s.shown, pressed)) this.takeJob(s.job); }
  /** from the review to the list, and from the list to the job board */
  private shadyBack() { sfx.click(); if (this.shady?.job) this.openShady(); else { this.closeModal(); const r = this.returned = { shown: null as number | null }; this.openBoard(); this.whenDrawn((at) => { r.shown = at; }); } }
  private shadyKey(k: string, pressed: number) {
    const s = this.shady!;
    if (k === 'escape' || k === 'backspace') { this.shadyBack(); return; }
    if (s.job) { if (k === 't') this.takeShady(pressed); return; }
    const job = this.time.now - s.since < BOARD_KEY_DELAY ? undefined : this.pendingBoard?.illegal[Number(k) - 1];
    if (job?.locked) this.showToast(`${job.cargo} needs rank ${RANKS[CLASSES[job.cls].rank].name}`, '#ffd27a', 2500);
    else if (job) { sfx.click(); this.openReview(job); }
  }

  // ------------------------------------------------------------------ repair bay
  private answerQuote(authorise: boolean) {
    this.quoteOpen = false; this.closeModal(); sfx.click();
    bus.emit('repairReply', authorise);
  }
  openQuote(q: RepairQuote) {
    const W = this.scale.width, H = this.scale.height, u = this.u;
    const c = this.dim();
    this.quoteOpen = true;
    const pw = Math.min(W - 40 * u, 520 * u), ph = 300 * u;
    const x0 = W / 2 - pw / 2, y0 = H / 2 - ph / 2;
    c.add(this.panel(x0, y0, pw, ph, 0.97));
    c.add(this.txt(x0 + 28 * u, y0 + 20 * u, `${q.facility} — Repair bay`, 24));
    c.add(this.txt(x0 + 28 * u, y0 + 54 * u, 'Quote before any work', 14, '#9fe9ff', false));
    const g = this.add.graphics();
    g.fillStyle(0x14503a, 1); g.fillRoundedRect(x0 + 20 * u, y0 + 90 * u, pw - 40 * u, 70 * u, 10 * u);
    c.add(g);
    c.add(this.txt(x0 + pw / 2, y0 + 112 * u, q.text, 22, '#b8ffd8', true, [0.5, 0.5]));
    c.add(this.txt(x0 + pw / 2, y0 + 142 * u, `Total ${money(q.total)}`, 15, '#cfe0ff', false, [0.5, 0.5]));
    const bw = Math.min(190 * u, (pw - 60 * u) / 2);
    const ok = this.btn(x0 + pw / 2 - bw / 2 - 10 * u, y0 + 210 * u, bw, 52 * u, 'Authorise', 19, () => this.answerQuote(true), 0x1f8a5a, 0x7ff0c0);
    const no = this.btn(x0 + pw / 2 + bw / 2 + 10 * u, y0 + 210 * u, bw, 52 * u, 'Decline', 19, () => this.answerQuote(false), 0x1c2a52, EDGE);
    c.add(ok.c); c.add(no.c);
    c.add(this.txt(W / 2, y0 + ph - 22 * u, 'Enter to authorise · Esc to decline', 13, '#8fa6d8', false, [0.5, 0.5]));
  }

  // ------------------------------------------------------------------ Police HQ desk (#60)
  private answerHQ(r: { duty: 'start'; vehicle: string } | { duty: 'end' } | { duty: 'leave' }) {
    this.hqDesk = null; this.closeModal(); sfx.click();
    bus.emit('hqReply', r);
  }
  /**
   * The duty desk at Police HQ: a trucker picks a department vehicle to start a shift (locked ones say why), an officer
   * ends theirs and gets the truck back; either picks the way out and drives on. Every choice is a button for touch.
   */
  openHQ(d: HQDesk) {
    const W = this.scale.width, H = this.scale.height, u = this.u;
    const c = this.dim();
    this.hqDesk = d;
    const pw = Math.min(W - 24 * u, 600 * u), rowH = 60 * u;
    const officer = d.role === 'officer';
    // the wrapped lines are measured first, so a narrow (portrait) screen gets the height they need
    const wrap = pw - 48 * u;
    const blockT = d.blockers.length ? this.txt(0, 0, d.blockers.join(' · '), 14, '#ffd27a', false).setWordWrapWidth(wrap) : null;
    const introT = this.txt(0, 0, officer ? 'End the shift here: the patrol car goes back and your truck is restored as you left it.' : 'Start a shift: the department issues the vehicle; your truck stays parked here.', officer ? 15 : 14, '#cfe0ff', false).setWordWrapWidth(wrap);
    const blockH = blockT ? blockT.height + 10 * u : 0, introH = introT.height + 10 * u;
    const ph = Math.min(H - 24 * u, 80 * u + blockH + introH + (officer ? 74 * u : d.fleet.length * rowH) + 104 * u);
    const x0 = W / 2 - pw / 2, y0 = Math.max(12 * u, H / 2 - ph / 2);
    c.add(this.panel(x0, y0, pw, ph, 0.97));
    c.add(this.txt(x0 + 24 * u, y0 + 18 * u, `${d.hq} — Duty desk`, 24));
    const standing = `Officer career: ${d.rank} · reputation ${d.reputation}`;
    c.add(this.txt(x0 + 24 * u, y0 + 52 * u, officer ? `On duty in the ${fleetVehicle(d.duty ?? '')?.name ?? d.duty} · ${standing}` : `Trucker · ${standing}`, 14, '#9fe9ff', false));
    let y = y0 + 80 * u;
    if (blockT) { c.add(blockT.setPosition(x0 + 24 * u, y)); y += blockH; }
    c.add(introT.setPosition(x0 + 24 * u, y)); y += introH;
    if (officer) {
      const end = this.btn(W / 2, y + 30 * u, Math.min(300 * u, pw - 48 * u), 52 * u, 'End shift', 19, () => d.blockers.length ? this.showToast(d.blockers[0], '#ffd27a', 3500) : this.answerHQ({ duty: 'end' }), d.blockers.length ? 0x2a2f45 : 0x1f8a5a, d.blockers.length ? EDGE : 0x7ff0c0);
      c.add(end.c);
      y += 74 * u;
    } else {
      d.fleet.forEach((f, i) => {
        const g = this.add.graphics();
        g.fillStyle(f.locked ? 0x1a2038 : 0x14503a, 1); g.fillRoundedRect(x0 + 16 * u, y, pw - 32 * u, rowH - 8 * u, 8 * u);
        c.add(g);
        const name = this.txt(x0 + 28 * u, y + 8 * u, `${i + 1}  ${f.name}`, 17, f.locked ? '#8fa6d8' : '#ffffff'); c.add(name);
        const line = this.txt(x0 + 28 * u, y + 30 * u, f.locked ? `Locked: ${f.locked}` : f.role, 12, f.locked ? '#ffd27a' : '#b8ffd8', false).setWordWrapWidth(pw - 190 * u); c.add(line);
        if (f.locked) {
          // a reason the row cannot hold is cut to a few words; the Career page and the refusal say all of it
          const fullH = line.height, size = lockSize(u), room = pw - 56 * u;
          if (30 * u + fullH > rowH - 8 * u) { line.setFontSize(size).setWordWrapWidth(null).setText(shortLock(f.locked)); line.setScale(Math.min(1, room / Math.max(1, line.width))); }
          const at = lockedRow(y, rowH - 8 * u, u, name.height, fullH, line.height);
          name.setY(at.nameY); line.setY(at.lineY);
        }
        if (!f.locked) {
          const ok = !d.blockers.length;
          const b = this.btn(x0 + pw - 84 * u, y + (rowH - 8 * u) / 2, 120 * u, 40 * u, 'Take', 17, () => ok ? this.answerHQ({ duty: 'start', vehicle: f.id }) : this.showToast(d.blockers[0], '#ffd27a', 3500), ok ? 0x1f8a5a : 0x2a2f45, ok ? 0x7ff0c0 : EDGE);
          c.add(b.c);
        }
        y += rowH;
      });
    }
    // the way out, and driving on
    const hq = this.world.sim.net.policeHQs.find((h) => h.name === d.hq) ?? this.world.sim.net.policeHQs[0];
    const bw = Math.min(180 * u, (pw - 64 * u) / 3), by = y0 + ph - 62 * u;
    if (hq) {
      c.add(this.btn(x0 + 24 * u + bw / 2, by, bw, 46 * u, `◀ ${hq.waysOut[0]}`, 13, () => bus.emit('lane', -1)).c);
      c.add(this.btn(x0 + pw - 24 * u - bw / 2, by, bw, 46 * u, `${hq.waysOut[1]} ▶`, 13, () => bus.emit('lane', 1)).c);
    }
    c.add(this.btn(W / 2, by, bw, 46 * u, 'Drive on', 16, () => this.answerHQ({ duty: 'leave' })).c);
    // under the desk: the career page, which has the room the desk does not, and the past shifts
    const past = d.statements, under = deskButtons(W, H, y0 + ph, past?.length ? 2 : 1);
    const low = (i: number, label: string, run: () => void) => { const q = under[i]; c.add(this.btn(q.x + q.w / 2, q.y + q.h / 2, q.w, q.h, label, 16, run).c); };
    low(0, 'Career ▸', () => this.openCareer(d));
    if (past?.length) low(1, 'Past shifts ▸', () => this.openSheet(past));
    c.add(this.txt(W / 2, y0 + ph - 22 * u, officer ? 'Enter: end shift · C: career · A/D: way out · Esc: drive on' : '1–4: take · Enter: first available · C: career · A/D: way out · Esc: drive on', 12, '#8fa6d8', false, [0.5, 0.5]));
    const promoted = d.career.promoted?.join() ?? '';
    const news = !!promoted && promoted !== this.promoSeen;
    this.promoSeen = promoted;
    if (news) this.openCareer(d);
  }

  // ------------------------------------------------------------------ officer career (#73)
  private openCareer(desk: HQDesk, page = 0) {
    const W = this.scale.width, H = this.scale.height, l = careerLayout(W, H);
    sfx.click();
    const c = this.dim();
    this.hqDesk = null;
    c.add(this.panel(l.panel.x, l.panel.y, l.panel.w, l.panel.h, 0.98));
    const text = (str: string, color: string, size: number, bold: boolean) => { const t = this.txt(0, 0, str, 14, color, bold).setFontSize(size); c.add(t); return t; };
    text('Officer career', '#ffffff', l.font + 4, true).setPosition(l.title.x, l.title.y);
    const colour: Record<Tone, string> = { good: '#7ff0c0', head: '#ffffff', plain: '#cfe0ff', open: '#ffffff', locked: '#8fa6d8', met: '#b8ffd8', missing: '#ffd27a' };
    // every block is made and measured, then only this page's are shown
    const made = careerBlocks(desk.career, desk.fleet, desk.reputation).map((b) => {
      const mark = b.mark ? text(b.mark, colour[b.tone], l.font, true).setOrigin(1, 0) : null;
      const t = text(b.text, colour[b.tone], b.tone === 'good' ? l.font + 4 : l.font, b.tone !== 'met' && b.tone !== 'missing' && b.tone !== 'plain').setWordWrapWidth(l.body.w - (mark ? mark.width + 8 : 0));
      const more = b.more ? text(b.more, b.tone === 'locked' ? '#ffd27a' : '#cfe0ff', l.font, false).setWordWrapWidth(l.body.w) : null;
      return { t, mark, more, h: t.height + (more ? more.height + 2 : 0) };
    });
    const pages = paginate(made.map((m) => m.h), l.body.h, 8);
    page = clamp(page, 0, pages.length - 1);
    let y = l.body.y;
    made.forEach((m, i) => {
      const on = pages[page].includes(i);
      for (const t of [m.t, m.mark, m.more]) t?.setVisible(on);
      if (!on) return;
      m.t.setPosition(l.body.x, y); m.mark?.setPosition(l.body.x + l.body.w, y); m.more?.setPosition(l.body.x, y + m.t.height + 2);
      y += m.h + 8;
    });
    this.career = { desk, page, pages: pages.length };
    if (pages.length > 1) text(`Page ${page + 1} of ${pages.length}`, '#8fa6d8', l.font, false).setOrigin(1, 0).setPosition(l.body.x + l.body.w, l.title.y + 4);
    const label: Record<CareerButton, string> = { prev: '▲ Back', next: 'More ▼', back: 'Desk' };
    for (const k of ['prev', 'next', 'back'] as const) {
      if (k !== 'back' && pages.length < 2) continue;
      const q = l.buttons[k], off = (k === 'prev' && !page) || (k === 'next' && page === pages.length - 1);
      const b = this.btn(q.x + q.w / 2, q.y + q.h / 2, q.w, q.h, label[k], 14, () => this.careerPress(k), k === 'back' ? 0x1f8a5a : off ? 0x2a2f45 : 0x1c2a52, k === 'back' ? 0x7ff0c0 : EDGE);
      b.t.setFontSize(l.font + 1); c.add(b.c);
    }
  }
  private careerKey(k: string) {
    if (k === 'arrowup' || k === 'arrowleft') this.careerPress('prev');
    else if (k === 'arrowdown' || k === 'arrowright') this.careerPress('next');
    else if (k === 'escape' || k === 'backspace' || k === 'enter' || k === CAREER_KEY) this.careerPress('back');
  }
  private careerPress(k: CareerButton) {
    const open = this.career;
    if (!open) return;
    if (k === 'back') { sfx.click(); this.closeModal(); this.openHQ(open.desk); return; }
    const page = clamp(open.page + (k === 'next' ? 1 : -1), 0, open.pages - 1);
    if (page !== open.page) this.openCareer(open.desk, page);
  }

  // ------------------------------------------------------------------ rig garage
  openGarage() {
    if (this.world.mp) return;
    const pb = this.pendingBoard; if (!pb) return;
    const W = this.scale.width, H = this.scale.height, u = this.u;
    const c = this.dim();
    const pw = Math.min(W - 40 * u, 720 * u), ph = 470 * u;
    const x0 = W / 2 - pw / 2, y0 = H / 2 - ph / 2;
    c.add(this.panel(x0, y0, pw, ph, 0.97));
    c.add(this.txt(x0 + 28 * u, y0 + 18 * u, 'Rig Garage', 26));
    c.add(this.txt(x0 + 28 * u, y0 + 52 * u, `You have ${money(G.money)} — upgrades are yours for good`, 14, '#9fe9ff', false));
    let y = y0 + 88 * u;
    for (const d of UPGRADES) {
      const rh = 100 * u, lvl = UP[d.id], nx = nextUpgrade(d);
      const g = this.add.graphics();
      g.fillStyle(0x1c2a52, 1); g.fillRoundedRect(x0 + 20 * u, y, pw - 40 * u, rh - 10 * u, 10 * u);
      g.lineStyle(2 * u, EDGE, 1); g.strokeRoundedRect(x0 + 20 * u, y, pw - 40 * u, rh - 10 * u, 10 * u);
      g.fillStyle(d.color, 1); g.fillCircle(x0 + 50 * u, y + 40 * u, 16 * u);
      g.fillStyle(PANEL, 1); g.fillCircle(x0 + 50 * u, y + 40 * u, 7 * u);
      for (let i = 0; i < 3; i++) {
        g.fillStyle(i < lvl ? d.color : 0x2a3556, 1); g.fillRoundedRect(x0 + 82 * u + i * 32 * u, y + 38 * u, 26 * u, 8 * u, 4 * u);
      }
      c.add(g);
      c.add(this.txt(x0 + 82 * u, y + 8 * u, d.name, 19));
      c.add(this.txt(x0 + 82 * u + 3 * 32 * u + 6 * u, y + 34 * u, lvl >= 3 ? 'MAX' : `Level ${lvl}/3`, 13, '#8fa6d8', true));
      const info = this.txt(x0 + 82 * u, y + 52 * u, nx ? `Next: ${nx.text}` : `Fully upgraded: ${d.now[3]}`, 13, nx ? '#cfe0ff' : '#b8ffd8', false);
      info.setWordWrapWidth(pw - 290 * u);
      c.add(info);
      if (nx) {
        const ok = G.money >= nx.price;
        const b = this.btn(x0 + pw - 100 * u, y + 40 * u, 140 * u, 52 * u, `Buy ${money(nx.price)}`, 17, () => {
          if (G.money < nx.price) { sfx.warn(); toast('Not enough credits yet — deliver a few more loads', '#ffd27a', 2200); return; }
          G.money -= nx.price; UP[d.id]++; save(); sfx.coin(); sfx.chime();
          this.world.applyUpgrades();
          (window as any).Tesana?.track?.('upgrade', { id: d.id, level: UP[d.id] });
          this.openGarage();
        }, ok ? 0x1f8a5a : 0x2a3350, ok ? 0x7ff0c0 : 0x3c4a70);
        c.add(b.c);
      } else {
        c.add(this.txt(x0 + pw - 100 * u, y + 40 * u, 'Maxed out', 18, '#7ff0c0', true, [0.5, 0.5]));
      }
      y += rh;
    }
    const back = this.btn(W / 2, y0 + ph - 38 * u, 260 * u, 48 * u, 'Back to the job board', 18, () => { sfx.click(); this.openBoard(); }, 0x1c2a52, EDGE);
    c.add(back.c);
  }
}
