import Phaser from 'phaser';
import { Network, Seg, Trans, Services, Station, LW, Layby, Road, Goal, type RoutePolicy } from './network';
import { Traffic, Veh, HITCH } from './traffic';
import { easeGantry, gantryAlpha, gantryGap } from './gantry';
import { Cullable, GantryItem, DEPTH, BAKE, strokeRoute, markRouteEnd, drawWorld, drawStation, edgeS, makeTextures, planetTex, trailerTex, STRUCT_VARIANTS, STRUCT_SIZE, drawSearchArea } from './render';
import { Baker } from './bake';
import { GlowLayer, makeGlowTextures } from './glow';
import { angDiff, clamp, pick, rand, Pt } from './geom';
import { G, Job, bus, toast, hint, save } from './state';
import { sfx } from './audio';
import { Incidents } from './incidents';
import { Roadworks } from './roadworks';
import { Outposts } from './outposts';
import { Landmarks } from './scenery';
import { Favours } from './favours';
import { ZoneDef, ZoneId, ZONE_BY_ID, ZoneLook, zoneAt, lookOf, lerpLook } from './zones';
import { SetPieces, PieceKind } from './setpieces';
import { advanceCameraOverview, calculateCameraTargets, easeRoadSpan, type RoadSpan } from './camera';
import { nextCarriagewayExit } from './guidance';
import { SectorView } from './sectorview';
import type { SectorMapScene } from './sectormap';
import { Sim, Driver, STEP, type SimEvent, type DriveState, type NavInfo, type RepairQuote, type RouteComparison, type RoutePlans } from './sim/sim';
import { cameraLine, type Registration } from './sim/sightings';
import { serviceLine } from './callview';
import type { CallView } from './sim/dispatch';
import type { PursuitView, SupportDo } from './sim/pursuit';
import { supportRefusal } from './supportview';
import { blockWord, drawBlockMark, drawRoadblock } from './roadblock';
import { navWords, partDone } from './callview';
import { canCheck, openStop, shipChosen, shipsAhead } from './stopview';
import type { StopDir, StopPlaceView } from './sim/stop';
import type { CheckKind } from './sim/inspection';
import { STATION_R } from './sim/dock';
import { mpSession, createClient } from './multiplayer/session';
import type { NetClient } from './multiplayer/client';
import { PATROL_LAMP, patrolLampLit, roofLamp, sirenLevel, type PatrolMove } from './sim/patrol';

// the rules behind these moved to the simulation; the names stay for the code that imports them from here
export { STATION_R } from './sim/dock';
export { DEADLINE, START_STOP_TIME, INCIDENT_ALLOWANCE, CORRIDOR_DEADLINE, type DeadlineRule, type ComparedRoute, type RouteComparison, type RepairQuote, type NavInfo } from './sim/sim';
const TRAILER_FOR: Record<string, number> = { terra: 0, kestrel: 1, jove: 2, vesta: 4, harbor: 5, glacier: 7, ember: 6, aurum: 3 };

interface Vis { keys: string[]; units: Phaser.GameObjects.Image[]; shadows: Phaser.GameObjects.Image[]; livery?: Veh['livery'] }
type Unit = { im: Phaser.GameObjects.Image; sh: Phaser.GameObjects.Image };
/** ambient high-altitude ship; `a` is its target alpha (0 while it is over a road or station) */
interface Flyer { img: Phaser.GameObjects.Image; sh: Phaser.GameObjects.Image; x: number; y: number; h: number; v: number; a: number }
/** one drifting puff of zone fog */
interface Fog { img: Phaser.GameObjects.Image; vx: number; vy: number; spin: number; k: number }

/**
 * The solo game's world: one `Sim` with one driver whose state is the global `G`, drawn and heard through Phaser. The
 * rules live in the simulation; this scene feeds it the frame time and the camera's view, turns its events into toasts,
 * sounds, HUD messages and camera shakes, and keeps everything that is only presentation: camera, scenery, zones, set
 * pieces, the sector map, favours and the police escort sprite. Its fields and methods delegate to the driver so the
 * HUD, map and tests keep their view of "the world".
 */
export class WorldScene extends Phaser.Scene {
  sim!: Sim;
  driver!: Driver;
  get net(): Network { return this.sim.net; }
  get traffic(): Traffic { return this.sim.traffic; }
  get inc(): Incidents { return this.sim.inc; }
  get works(): Roadworks { return this.sim.works; }
  get player(): Veh { return this.driver.veh; }
  get dockS() { return this.sim.dockS; }
  get legalRoutes() { return this.sim.legalRoutes; }
  get clk() { return this.sim.clk; }
  layer!: Phaser.GameObjects.Layer;
  mapLayer!: Phaser.GameObjects.Layer;
  culls: Cullable[] = [];
  baker!: Baker;
  /** overhead signs, faded while the player's rig is under them (#90) */
  private gantries: GantryItem[] = [];
  fx: Phaser.GameObjects.Graphics[] = [];
  fxTop!: Phaser.GameObjects.Graphics;
  /** pooled glow images beside each fx layer: lights and halos go here, the fx Graphics keep only lines */
  glow: GlowLayer[] = [];
  glowTop!: GlowLayer;
  guide!: Phaser.GameObjects.Graphics;
  sigG!: Phaser.GameObjects.Graphics;
  routeG!: Phaser.GameObjects.Graphics;
  mapArrow!: Phaser.GameObjects.Image;
  mapMarker!: Phaser.GameObjects.Graphics;
  mapLabels: Phaser.GameObjects.Text[] = [];
  minicam!: Phaser.Cameras.Scene2D.Camera;
  stars!: Phaser.GameObjects.TileSprite;
  rocks: Phaser.GameObjects.Image[] = [];
  paxG = new Map<Layby, Phaser.GameObjects.Graphics>();
  /** gameplay-clock timers: they only tick while the game is not paused */
  get pending() { return this.driver.pending; }
  set pending(q: { t: number; fn: () => void }[]) { this.driver.pending = q; }
  flyers: Flyer[] = [];
  /** cab / trailer images by texture, waiting to be reused: a ship only owns images while it is near the view */
  vehPool = new Map<string, Unit[]>();
  /** simulation time owed to the traffic step loop */
  acc = 0;
  /** the shared drive's client when the page was opened with `?mp` (#48); null in solo */
  mp: NetClient | null = null;
  camH = 0; zoomCur = 0.9; miniZoom = 0.05;
  cameraOverview = 0;
  /** the road across the rig the driving camera keeps in view, eased (#54) */
  private cameraRoad: RoadSpan | null = null;
  /** world-space direction of one screen-space unit to the right and down, from the camera rotation: shadows fall that way */
  shX = { x: 1, y: 0 }; shY = { x: 0, y: 1 };
  // the driver's state, read here by the HUD, the map, favours and the tests
  get pstate(): DriveState { return this.driver.pstate; }
  set pstate(v: DriveState) { this.driver.pstate = v; }
  get station(): Station | null { return this.driver.station; }
  set station(v: Station | null) { this.driver.station = v; }
  get fuelTarget(): Services | null { return this.driver.fuelTarget; }
  set fuelTarget(v: Services | null) { this.driver.fuelTarget = v; }
  get repairTarget(): Services | null { return this.driver.repairTarget; }
  get hqOut(): Trans | null { return this.driver.hqOut; }
  /** the department vehicle of the police shift under way, if any (#60) */
  get duty(): string | null { return this.driver.duty?.vehicle ?? null; }
  /** whether this drive has a Police HQ desk to change career at (online, #60) */
  get hasHQ(): boolean { return !!this.mp && this.sim.net.policeHQs.length > 0; }
  get quote(): RepairQuote | null { return this.driver.quote; }
  get bayDone() { return this.driver.bayDone; }
  get holdT() { return this.driver.holdT; }
  get overT() { return this.driver.overT; }
  get policeCool() { return this.driver.policeCool; }
  set policeCool(v: number) { this.driver.policeCool = v; }
  get autoHold() { return this.driver.autoHold; }
  get laybySlot() { return this.driver.laybySlot; }
  get redAhead() { return this.driver.redAhead; }
  get limit() { return this.driver.limit; }
  get remain() { return this.driver.remain; }
  get nav(): NavInfo | null { const n = this.driver.nav; return n && navWords(n, this.onPatrol, this.wayToCall); }
  /** what kind of call the sat-nav leads to, or null: an officer may set another waypoint while on a call */
  private get wayToCall() { const c = this.callWay, w = this.waypoint; return c && w && Math.hypot(w.x - c.x, w.y - c.y) < 400 ? c.type : null; }
  get routeDiverted() { return this.driver.routeDiverted; }
  get armed() { return this.driver.armed; }
  set armed(v) { this.driver.armed = v; }
  get squeezeOffer() { return this.driver.squeezeOffer; }
  /** what the HUD warns about: the road ahead first, then any favour on offer */
  get hazardMsg(): string { return this.driver.hazardMsg || this.favours?.prompt() || ''; }
  get waypoint() { return this.driver.waypoint; }
  set waypoint(v) { this.driver.waypoint = v; }
  get routeChoice() { return this.driver.routeChoice; }
  get baseAMax() { return this.driver.baseAMax; }
  set baseAMax(v: number) { this.driver.baseAMax = v; }
  escort: { img: Phaser.GameObjects.Image; sh: Phaser.GameObjects.Image; s: number; seg: Seg; lat: number; v: number; t: number } | null = null;
  blink = 0; routeRedraw = 0;
  incG: Phaser.GameObjects.Graphics[] = [];
  outposts!: Outposts; decoG!: Phaser.GameObjects.Graphics;
  landmarks!: Landmarks; landG!: Phaser.GameObjects.Graphics; favours!: Favours;
  // zones: the region the rig is in, the look on screen right now and the crossfade from the previous one
  zone: ZoneDef = ZONE_BY_ID.open;
  zoneBlend = 1; zoneFrom: ZoneLook = lookOf(ZONE_BY_ID.open); zoneCur: ZoneLook = lookOf(ZONE_BY_ID.open);
  zoneCand: ZoneDef | null = null; zoneCandT = 0; ambientT = 0;
  wash!: Phaser.GameObjects.Image; washBase = 1;
  fog: Fog[] = [];
  giant!: Phaser.GameObjects.Image; giantA = 0; gx = 0; gy = 0;
  upcomingT = 0; upcomingCache: { zone: ZoneDef; dist: number } | null = null;
  setPieces!: SetPieces;
  /** the sector map: whether it is open, where it is looking (kept for the session) and the scene that draws it */
  sectorOpen = false;
  sectorView: SectorView | null = null;
  sectorMap: SectorMapScene | null = null;

  constructor() { super('world'); }

  create() {
    makeTextures(this);
    makeGlowTextures(this);
    // the simulation places its roadworks before drawWorld, which bakes the warning signs along with the rest
    // in a shared drive the world is the authority's: its client builds the roads and roadworks from the welcome
    if (mpSession()) { this.mp = createClient(G); this.attach(this.mp.sim); }
    else this.attach(new Sim({ seed: Math.floor(Math.random() * 4294967296) }));
    this.layer = this.add.layer();
    this.mapLayer = this.add.layer();
    this.cameras.main.setBackgroundColor(0x0a1030);
    this.minicam = this.cameras.add(0, 0, 10, 10).setBackgroundColor(0x0c1534);
    (this.layer as any).cameraFilter |= this.minicam.id;
    (this.mapLayer as any).cameraFilter |= this.cameras.main.id;

    this.buildScenery();
    this.baker = new Baker(this, this.layer);
    this.gantries = [];
    this.culls = drawWorld(this, this.net, this.layer, this.baker, this.gantries);
    for (const lb of this.net.laybys) {
      const g = this.add.graphics().setDepth(DEPTH.veh(0) + 0.2); this.layer.add(g); this.paxG.set(lb, g);
      this.culls.push({ obj: g, x0: lb.x - 500, y0: lb.y - 500, x1: lb.x + 500, y1: lb.y + 500 });
      this.drawPax(lb);
    }
    this.landmarks = new Landmarks(this, this.net, this.layer);
    this.culls.push(...this.landmarks.culls);
    this.landG = this.add.graphics().setDepth(3.5); this.layer.add(this.landG);
    this.outposts = new Outposts(this.net, STATION_R);
    for (const st of this.net.stations) {
      const extras: Phaser.GameObjects.GameObject[] = [];
      const g = drawStation(this, st, STATION_R, this.outposts, extras);
      // a station is thousands of draw commands: bake it into one texture now and cull it like everything else
      const pad = STATION_R + 500;
      const bb = { x0: st.x - STATION_R - 400, y0: st.y - STATION_R - 400, x1: st.x + STATION_R + 400, y1: st.y + STATION_R + 400 };
      this.culls.push({ obj: this.baker.add(g, { x0: -pad, y0: -pad, x1: pad, y1: pad }, BAKE.station, false), ...bb });
      for (const e of extras) { this.layer.add(e); this.culls.push({ obj: e as unknown as Cullable['obj'], ...bb }); }
    }
    this.decoG = this.add.graphics().setDepth(DEPTH.station + 0.3); this.layer.add(this.decoG);
    this.buildDeckLayers();
    this.fxTop = this.add.graphics().setDepth(DEPTH.fxTop).setBlendMode(Phaser.BlendModes.ADD); this.layer.add(this.fxTop);
    this.glowTop = new GlowLayer(this, this.layer, DEPTH.fxTop);
    this.guide = this.add.graphics(); this.layer.add(this.guide);
    this.checkG = this.add.graphics().setDepth(DEPTH.fxTop); this.layer.add(this.checkG);
    this.sigG = this.add.graphics().setDepth(DEPTH.sign + 0.2); this.layer.add(this.sigG);

    // ships get their images lazily, the first frame they come near the view (see updateVisuals)
    this.traffic.onRemove = (v) => this.removeVis(v);
    this.favours = new Favours(this.net, this.traffic, this);
    bus.on('act', () => this.favours.act());
    bus.on('repairReply', (authorise: boolean) => this.answerQuote(authorise));
    // the Police HQ desk (#60): a shift in a department vehicle, its end, or driving on
    bus.on('hqReply', (r: { duty: 'start'; vehicle: string } | { duty: 'end' } | { duty: 'leave' }) => this.answerHQ(r));

    // the player's rig starts at Terra Nova's departure gate; traffic is kept alive around the camera, not the rig
    this.attachDriver(this.mp ? this.mp.driver : this.sim.addDriver('solo', G, this.net.byId.terra));
    this.driver.followView = false;
    this.refreshPlayerVis();
    this.driver.view.x = this.player.x; this.driver.view.y = this.player.y; this.driver.view.r = 1600;
    // a shared drive's other ships all come from the authority
    if (!this.mp) this.traffic.populate();
    this.buildMap();
    this.camH = this.player.h;

    bus.on('speed', (k: number) => this.setSpeed(k));
    bus.on('brake', () => this.toggleBrake());
    bus.on('lane', (d: number) => this.laneChange(d));
    bus.on('accept', (job: Job) => this.acceptJob(job));
    this.scale.on('resize', () => this.layoutStars());
    this.layoutStars();
    this.sectorMap = this.scene.get('sector') as SectorMapScene;
    this.sectorMap.attach(this);
    this.scene.launch('sector');
    this.scene.launch('ui');
    // dev only: force a zone from the console, e.g. `__zone('nebula')`
    if (import.meta.env.DEV) (window as any).__zone = (id: ZoneId) => { const z = ZONE_BY_ID[id]; if (z) this.switchZone(z); };
    // dev only: bring a set piece in right away, e.g. `__setpiece('whale')`
    if (import.meta.env.DEV) (window as any).__bake = this.baker;
    if (import.meta.env.DEV) (window as any).__setpiece = (k: PieceKind) => { const cam = this.cameras.main; this.setPieces.spawn(k, cam.midPoint.x, cam.midPoint.y, Math.hypot(cam.width, cam.height) / 2 / this.zoomCur); };
  }

  // ----------------------------------------------------------- scenery
  private buildScenery() {
    const diag = 2600;
    this.stars = this.add.tileSprite(0, 0, diag, diag, 'stars').setScrollFactor(0).setDepth(0);
    this.layer.add(this.stars);
    // zone wash: a screen-covering tinted square just above the stars (the star texture is opaque, so the camera
    // background colour never shows; this is how the sky changes colour)
    if (!this.textures.exists('white4')) { const g = this.make.graphics({ x: 0, y: 0 }, false); g.fillStyle(0xffffff, 1); g.fillRect(0, 0, 4, 4); g.generateTexture('white4', 4, 4); g.destroy(); }
    this.wash = this.add.image(0, 0, 'white4').setScrollFactor(0).setDepth(0.2).setAlpha(0).setOrigin(0.5);
    this.layer.add(this.wash);
    const neb = [[0x6a3cc9, -8000, -6000], [0x1d6fb8, 6000, -3000], [0xb04aa8, -4000, 7000], [0x2a8f9e, 9000, 8000], [0x5a3cc9, -14000, 9000], [0x3a5fd0, 3000, 12000], [0x7a3cb9, 12000, -11000], [0x2e6fb0, -12000, -11000], [0x9a3c99, 0, -4000], [0x2a7fae, -6000, 2000], [0x6a3cc9, 16000, 6000], [0x3a4fd0, -18000, -3000]];
    for (const [c, x, y] of neb) {
      const im = this.add.image(x, y, 'nebula').setTint(c).setScale(rand(30, 48)).setAlpha(0.55).setBlendMode(Phaser.BlendModes.ADD).setDepth(0.5).setRotation(rand(0, 6));
      this.layer.add(im);
    }
    const planet = (key: string, kind: 'terra' | 'jove' | 'violet' | 'red' | 'moon' | 'ice' | 'ember', x: number, y: number, r: number) => {
      planetTex(this, key, kind);
      const im = this.add.image(x, y, key).setScale(r / 500).setDepth(1);
      this.layer.add(im);
      return im;
    };
    // jove rings behind the planet
    const ring = this.add.graphics().setDepth(0.9);
    ring.setPosition(20400, -3000); ring.setRotation(-0.35);
    ring.lineStyle(380, 0xc79a6a, 0.35); ring.strokeEllipse(0, 0, 10400, 2600);
    ring.lineStyle(160, 0xe8c79a, 0.45); ring.strokeEllipse(0, 0, 9000, 2200);
    this.layer.add(ring);
    planet('pl_terra', 'terra', -19900, 1300, 3300);
    planet('pl_jove', 'jove', 20400, -3000, 3500);
    planet('pl_violet', 'violet', -9800, 10200, 3000);
    planet('pl_red', 'red', 9800, -9600, 1400);
    planet('pl_moon', 'moon', -13500, -4200, 520);
    planet('pl_moon2', 'moon', 13200, -6800, 650);
    planet('pl_moon3', 'moon', -2600, -17400, 900);
    planet('pl_ice', 'ice', 21800, -17500, 2600);
    planet('pl_ember', 'ember', -21500, 17800, 2800);
    // zone fog: a small pool of soft puffs kept around the camera, hidden while the zone has no fog
    for (let i = 0; i < 6; i++) {
      const img = this.add.image(1e9, 1e9, 'nebula').setDepth(0.6).setBlendMode(Phaser.BlendModes.ADD).setScale(rand(14, 22)).setRotation(rand(0, 6)).setVisible(false);
      this.layer.add(img);
      const a = rand(0, Math.PI * 2), v = rand(8, 20);
      this.fog.push({ img, vx: Math.cos(a) * v, vy: Math.sin(a) * v, spin: rand(-0.01, 0.01), k: rand(0.6, 1) });
    }
    // gas giant close-up for the Jove approach: a huge planet limb that fills one side of the sky
    this.giant = this.add.image(0, 0, 'pl_jove').setDepth(0.65).setAlpha(0).setVisible(false);
    this.layer.add(this.giant);
    // asteroid fields away from roads
    const occ = new Set<string>();
    const C = 250;
    for (const seg of this.net.segs) for (let s = 0; s < seg.len; s += 80) {
      const p = seg.path.at(s);
      const cx = Math.floor(p.x / C), cy = Math.floor(p.y / C);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) occ.add(`${cx + i},${cy + j}`);
    }
    const free = (x: number, y: number) => !occ.has(`${Math.floor(x / C)},${Math.floor(y / C)}`) && !this.net.stations.some((st) => Math.hypot(st.x - x, st.y - y) < STATION_R + 150);
    const addRock = (x: number, y: number, sc: number) => {
      if (!free(x, y)) return;
      const im = this.add.image(x, y, 'rock' + Math.floor(Math.random() * 6)).setScale(sc).setRotation(rand(0, 6)).setDepth(2);
      (im as any).spin = rand(-0.3, 0.3);
      this.layer.add(im); this.rocks.push(im);
    };
    for (let i = 0; i < 260; i++) { const a = rand(0, Math.PI * 2), r = rand(1000, 4200); addRock(this.net.byId.vesta.x + Math.cos(a) * r, this.net.byId.vesta.y + Math.sin(a) * r, rand(0.6, 2.6)); }
    const ore = this.net.roads.find((r) => r.name === 'Ore Road')!.c;
    for (let i = 0; i < 260; i++) { const p = ore.at(rand(0, ore.len)); const side = Math.random() < 0.5 ? -1 : 1; const d = rand(350, 2200) * side; addRock(p.x - Math.sin(p.h) * d, p.y + Math.cos(p.h) * d, rand(0.5, 2.2)); }
    for (let i = 0; i < 120; i++) addRock(rand(-20000, 20000), rand(-18000, 18000), rand(0.5, 1.6));
    // roadside structures: mining stations, ship repair shops and living quarters.
    // They hug the roadside just outside the sign band (side signs reach ~380 px from the road centreline)
    // so they stay inside the camera's view, and are spaced so the roadside stays readable and varied.
    const placed: { x: number; y: number; r: number }[] = [];
    const SIGN_BAND = 400;
    const clear = (rd: Road, x: number, y: number, half: number) => {
      for (const o of placed) if (Math.hypot(o.x - x, o.y - y) < o.r + half + 200) return false;
      if (this.net.stations.some((st) => Math.hypot(st.x - x, st.y - y) < STATION_R + half + 100)) return false;
      for (const seg of this.net.segs) {
        if (rd.f.includes(seg) || rd.r.includes(seg)) continue;
        const bb = seg.path; if (x < bb.minX - half - 300 || x > bb.maxX + half + 300 || y < bb.minY - half - 300 || y > bb.maxY + half + 300) continue;
        if (seg.path.nearest(x, y).d < half + (seg.kind === 'motorway' ? 260 : 180)) return false;
      }
      return true;
    };
    const industrial = new Set(['Ore Road', 'Slag Highway', 'Cinder Road', 'Ice Road']);
    const quiet = new Set(['Aurora Way', 'Frost Line', 'Harbor Run']);
    for (const rd of this.net.roads) {
      // weight the mix by road character: mining belts along the outer ore/slag roads, homes near the hubs
      const w = industrial.has(rd.name) ? { mine: 0.55, repair: 0.25, hab: 0.2 } : quiet.has(rd.name) ? { mine: 0.2, repair: 0.25, hab: 0.55 } : { mine: 0.3, repair: 0.35, hab: 0.35 };
      let last = '';
      for (let s = 600; s < rd.c.len - 500; s += rand(500, 1100)) {
        const q = rd.c.at(s);
        let kind = Math.random() < w.mine ? 'mine' : Math.random() < w.repair / (w.repair + w.hab) ? 'repair' : 'hab';
        if (kind === last && Math.random() < 0.7) kind = kind === 'hab' ? 'repair' : 'hab';
        const scale = rand(0.8, 1.1), half = (STRUCT_SIZE[kind] / 2) * scale * 0.95;
        const side = Math.random() < 0.5 ? -1 : 1, d = (SIGN_BAND + half + rand(0, 140)) * side;
        const x = q.x - Math.sin(q.h) * d, y = q.y + Math.cos(q.h) * d;
        if (!clear(rd, x, y, half)) continue;
        const key = 'st_' + kind + Math.floor(Math.random() * STRUCT_VARIANTS);
        // face the road, with a little jitter so rows never line up perfectly
        const rot = q.h + (side > 0 ? -Math.PI / 2 : Math.PI / 2) + rand(-0.3, 0.3) + (Math.random() < 0.25 ? Math.PI : 0);
        const im = this.add.image(x, y, key).setRotation(rot).setDepth(3.2).setScale(scale);
        (im as any).spin = 0;
        this.layer.add(im); this.rocks.push(im);
        placed.push({ x, y, r: half });
        last = kind;
        // mining stations get a scatter of spoil rock on their far side; habitats sometimes a garden platform
        if (kind === 'mine' && Math.random() < 0.6) for (let i = 0; i < 5; i++) { const a = rand(0, Math.PI * 2), r = rand(half + 40, half + 200); const rx = x + Math.cos(a) * r, ry = y + Math.sin(a) * r; if (Math.abs(rd.c.nearest(rx, ry).d) > SIGN_BAND - 60) addRock(rx, ry, rand(0.4, 1)); }
        if (kind === 'hab' && Math.random() < 0.4) { const a = q.h + (side > 0 ? Math.PI / 2 : -Math.PI / 2) + rand(-0.5, 0.5), r = half + 120; const gx = x + Math.cos(a) * r, gy = y + Math.sin(a) * r; if (clear(rd, gx, gy, 70)) { const gi = this.add.image(gx, gy, 'd_garden').setRotation(rand(0, 6)).setDepth(3).setScale(0.7); (gi as any).spin = 0; this.layer.add(gi); this.rocks.push(gi); placed.push({ x: gx, y: gy, r: 70 }); } }
      }
    }
    // roadside decor: satellites, buoys, little garden platforms, parked freighters
    const kinds = ['d_sat', 'd_buoy', 'd_dome', 'd_freighter', 'd_garden', 'd_buoy'];
    for (const rd of this.net.roads) {
      for (let s = 400; s < rd.c.len; s += rand(500, 1100)) {
        const q = rd.c.at(s);
        const side = Math.random() < 0.5 ? -1 : 1, d = rand(330, 1100) * side;
        const x = q.x - Math.sin(q.h) * d, y = q.y + Math.cos(q.h) * d;
        if (!free(x, y) || placed.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + 160)) continue;
        const k = pick(kinds);
        const im = this.add.image(x, y, k).setRotation(rand(0, 6)).setDepth(3).setScale(k === 'd_freighter' ? rand(0.9, 1.4) : rand(0.6, 1.1));
        (im as any).spin = k === 'd_sat' || k === 'd_buoy' ? rand(-0.15, 0.15) : 0;
        this.layer.add(im); this.rocks.push(im);
        placed.push({ x, y, r: 90 });
      }
    }
    // ambient flyers off the highway
    for (let i = 0; i < 12; i++) {
      const key = Math.random() < 0.6 ? 'mite' + Math.floor(Math.random() * 6) : 'van' + Math.floor(Math.random() * 6);
      const img = this.add.image(0, 0, key).setScale(0.65).setDepth(16.5);
      const sh = this.add.image(0, 0, key).setScale(0.65).setDepth(16.4).setTint(0x000000).setAlpha(0.25);
      this.layer.add(sh); this.layer.add(img);
      this.flyers.push({ img, sh, x: 1e9, y: 1e9, h: 0, v: rand(160, 320), a: 0 });
    }
    this.setPieces = new SetPieces(this, this.layer);
  }
  private layoutStars() {
    const d = Math.hypot(this.scale.width, this.scale.height) + 40;
    this.stars.setSize(d, d);
    this.stars.setPosition(this.scale.width / 2, this.scale.height / 2);
    this.stars.setOrigin(0.5);
    this.washBase = d / 4;
    this.wash.setPosition(this.scale.width / 2, this.scale.height / 2).setScale(this.washBase / this.zoomCur);
  }

  // ----------------------------------------------------------- sat-nav map
  private buildMap() {
    // bake the static map once into a texture (drawn every frame by the sat-nav camera)
    // the extent comes from the roads themselves (the same bounds the sector map uses); the scale stays 0.06 unless the
    // network grows past what one texture can hold
    const B = this.net.bounds();
    const S = Math.min(0.06, 4096 / Math.max(B.w, B.h)), X0 = B.x0, Y0 = B.y0, TW = Math.ceil(B.w * S), TH = Math.ceil(B.h * S);
    const g = this.make.graphics({ x: 0, y: 0 }, false);
    const T = (pts: Pt[]) => pts.map((q) => ({ x: (q.x - X0) * S, y: (q.y - Y0) * S }));
    for (const pass of [0, 1]) for (const seg of this.net.segs) {
      const w = seg.kind === 'motorway' ? 150 : seg.kind === 'avenue' ? 90 : 70;
      if (pass === 0) g.lineStyle((w + 60) * S, 0x0a1128, 1); else g.lineStyle(w * S, seg.kind === 'avenue' ? 0x3d4870 : 0x6576a8, 1);
      g.strokePoints(T(seg.path.pts(0, seg.len, 0, 80)) as Phaser.Types.Math.Vector2Like[], false, false);
    }
    for (const sv of this.net.services) { const q = T([sv])[0]; g.fillStyle(0x2f7de1, 1); g.fillCircle(q.x, q.y, 260 * S); g.fillStyle(0xffffff, 1); g.fillCircle(q.x, q.y, 110 * S); }
    for (const st of this.net.stations) { const q = T([st])[0]; g.fillStyle(st.color, 1); g.fillCircle(q.x, q.y, 900 * S); g.fillStyle(0x0c1534, 1); g.fillCircle(q.x, q.y, 500 * S); }
    const rt = this.add.renderTexture(X0, Y0, TW, TH).setOrigin(0, 0);
    rt.draw(g); g.destroy();
    rt.setScale(1 / S);
    this.mapLayer.add(rt);
    for (const st of this.net.stations) {
      const t = this.add.text(st.x, st.y, st.name, { fontFamily: '"Trebuchet MS", Arial', fontSize: '48px', fontStyle: 'bold', color: '#ffffff', stroke: '#0c1534', strokeThickness: 10 }).setOrigin(0.5);
      this.mapLayer.add(t); this.mapLabels.push(t);
    }
    this.routeG = this.add.graphics(); this.mapLayer.add(this.routeG);
    this.mapMarker = this.add.graphics(); this.mapLayer.add(this.mapMarker);
    this.mapArrow = this.add.image(0, 0, 'navarrow'); this.mapLayer.add(this.mapArrow);
  }
  // ----------------------------------------------------------- sector map
  /**
   * Open the full-screen sector map. In solo it pauses the simulation and camera exactly like the pause menu (the
   * world skips its update while G.paused). It only opens while driving and not already paused, so closing it never
   * resumes a pause menu or job board. Returns whether it opened.
   */
  openSectorMap(): boolean {
    if (this.sectorOpen || G.paused || G.mode !== 'drive') return false;
    const w = this.scale.width, h = this.scale.height, top = this.sectorMap?.insetTop ?? 0;
    if (!this.sectorView) { this.sectorView = new SectorView(this.net.bounds()); this.sectorView.fit(w, h, top); }
    else this.sectorView.resize(w, h, top);
    this.sectorOpen = true; G.paused = true;
    this.sectorMap?.show(this.sectorView);
    bus.emit('sectormap', true);
    return true;
  }
  closeSectorMap() {
    if (!this.sectorOpen) return;
    this.sectorOpen = false; G.paused = false;
    this.sectorMap?.hide();
    bus.emit('sectormap', false);
  }
  toggleSectorMap() { if (this.sectorOpen) this.closeSectorMap(); else this.openSectorMap(); }
  navMaskG: Phaser.GameObjects.Graphics | null = null;
  setNavRect(x: number, y: number, size: number) {
    this.minicam.setViewport(Math.round(x), Math.round(y), Math.round(size), Math.round(size));
    // the HUD rebuilds on every resize: drop the previous mask and its graphics before making new ones
    if (this.navMaskG) { this.minicam.clearMask(true); this.navMaskG.destroy(); }
    const mg = this.navMaskG = this.make.graphics({ x: 0, y: 0 }, false);
    mg.fillStyle(0xffffff, 1); mg.fillCircle(x + size / 2, y + size / 2, size / 2 - 1);
    this.minicam.setMask(mg.createGeometryMask(), true);
    this.miniZoom = size / 4200;
    this.minicam.setZoom(this.miniZoom);
  }
  private drawRoute() {
    const g = this.routeG; if (!g) return; g.clear();
    this.mapMarker.clear();
    const p = this.player;
    if (!p.goal) return;
    const pts = this.net.routePoints({ trans: p.route, goal: p.goal }, p.seg, p.s, 260);
    if (pts.length < 2) return;
    strokeRoute(g, pts, 150, 100, 0x3ff0ff);
    markRouteEnd(g, pts[pts.length - 1], 320, 140);
  }

  // ----------------------------------------------------------- zones
  /** start the crossfade into z from whatever is on screen right now (so a switch mid-fade stays smooth) */
  private switchZone(z: ZoneDef) {
    if (z === this.zone) return;
    this.zoneFrom = { ...this.zoneCur };
    this.zone = z; this.zoneBlend = 0; this.zoneCand = null; this.zoneCandT = 0;
    this.upcomingT = 0;
    if (z.id === 'giant') {
      // park the planet about 1.1 view radii to one side; it drifts only a little (parallax 0.1) as the rig drives
      const cam = this.cameras.main, cx = cam.midPoint.x, cy = cam.midPoint.y;
      const viewR = Math.hypot(cam.width, cam.height) / 2 / this.zoomCur;
      const a = rand(0, Math.PI * 2);
      this.gx = cx * 0.1 + Math.cos(a) * viewR * 1.1; this.gy = cy * 0.1 + Math.sin(a) * viewR * 1.1;
      this.giant.setScale((viewR * 0.9) / 500).setRotation(rand(0, 6));
    }
    bus.emit('zone', z);
  }
  private updateZone(dt: number) {
    const p = this.player, cam = this.cameras.main;
    // hysteresis: a candidate has to stay different for 2.5 s before we switch, so a border never flickers
    const cand = zoneAt(p.x, p.y);
    if (cand !== this.zone) {
      if (cand === this.zoneCand) this.zoneCandT += dt; else { this.zoneCand = cand; this.zoneCandT = 0; }
      if (this.zoneCandT >= 2.5) this.switchZone(cand);
    } else { this.zoneCand = null; this.zoneCandT = 0; }
    // 6 s crossfade, eased
    this.zoneBlend = Math.min(1, this.zoneBlend + dt / 6);
    const b = this.zoneBlend, t = b * b * (3 - 2 * b);
    const cur = this.zoneCur = lerpLook(this.zoneFrom, lookOf(this.zone), t);
    this.wash.setTint(cur.wash).setAlpha(cur.washAlpha);
    this.stars.setTint(cur.starTint);
    // fog puffs drift around the camera and are recycled to the far side of the view when they fall behind
    const cx = cam.midPoint.x, cy = cam.midPoint.y;
    const viewR = Math.hypot(cam.width, cam.height) / 2 / this.zoomCur;
    if (cur.fogAlpha < 0.003) { for (const f of this.fog) if (f.img.visible) f.img.setVisible(false); }
    else for (const f of this.fog) {
      const im = f.img;
      if (!im.visible) { im.setVisible(true); im.x = 1e9; }
      if (Math.hypot(im.x - cx, im.y - cy) > viewR + 1500) {
        const a = rand(0, Math.PI * 2), d = viewR * rand(0.2, 1.2);
        im.setPosition(cx + Math.cos(a) * d, cy + Math.sin(a) * d);
      }
      im.x += f.vx * dt; im.y += f.vy * dt; im.rotation += f.spin * dt;
      im.setTint(cur.fog).setAlpha(cur.fogAlpha * f.k);
    }
    // the Jove close-up fades with the blend while the zone is 'giant' and away again afterwards
    const ga = this.zone.id === 'giant' ? t : 0;
    this.giantA += (ga - this.giantA) * Math.min(1, dt / 2);
    if (this.giantA < 0.005 && this.zone.id !== 'giant') { if (this.giant.visible) this.giant.setVisible(false).setAlpha(0); }
    else this.giant.setVisible(true).setAlpha(this.giantA).setPosition(this.gx + cx * 0.9, this.gy + cy * 0.9);
    // ambient pad, at most twice a second
    this.ambientT -= dt;
    if (this.ambientT <= 0) { this.ambientT = 0.5; sfx.setAmbient(cur.padCutoff, cur.padGain); }
  }
  /** the next different zone along the route (or straight ahead), within 12 km; cached for 3 s */
  upcomingZone(): { zone: ZoneDef; dist: number } | null {
    if (this.upcomingT > 0) return this.upcomingCache;
    this.upcomingT = 3;
    const p = this.player;
    const pts: Pt[] = p.goal ? this.net.routePoints({ trans: p.route, goal: p.goal }, p.seg, p.s, 400) : [];
    if (!pts.length) for (let s = p.s; s < p.seg.len; s += 400) pts.push(p.seg.path.at(s));
    let d = 0, lx = p.x, ly = p.y;
    this.upcomingCache = null;
    for (const q of pts) {
      d += Math.hypot(q.x - lx, q.y - ly); lx = q.x; ly = q.y;
      if (d > 12000) break;
      const z = zoneAt(q.x, q.y);
      if (z !== this.zone) { this.upcomingCache = { zone: z, dist: d }; break; }
    }
    return this.upcomingCache;
  }

  // ----------------------------------------------------------- vehicle visuals
  private addVis(v: Veh) {
    const vis: Vis = { keys: [], units: [], shadows: [] };
    v.gfx = vis;
    this.buildUnits(v);
  }
  /** take a cab or trailer image pair for texture k from the pool, or make one */
  private acquireUnit(k: string): Unit {
    const u = this.vehPool.get(k)?.pop();
    if (u) { u.im.setVisible(true); u.sh.setVisible(true); return u; }
    const sh = this.add.image(0, 0, k).setScale(0.5).setTint(0x000000).setAlpha(0.3);
    const im = this.add.image(0, 0, k).setScale(0.5);
    this.layer.add(sh); this.layer.add(im);
    return { im, sh };
  }
  private releaseUnits(vis: Vis) {
    vis.keys.forEach((k, i) => {
      const im = vis.units[i], sh = vis.shadows[i];
      im.setVisible(false); sh.setVisible(false);
      let pool = this.vehPool.get(k);
      if (!pool) { pool = []; this.vehPool.set(k, pool); }
      pool.push({ im, sh });
    });
    vis.keys = []; vis.units = []; vis.shadows = [];
  }
  private buildUnits(v: Veh) {
    const vis = v.gfx as Vis;
    this.releaseUnits(vis);
    vis.livery = v.livery;
    const keys: string[] = [];
    if (v.type === 'mite') keys.push('mite' + v.variant);
    else if (v.type === 'pod') keys.push('pod' + v.variant);
    else if (v.type === 'sport') keys.push('sport' + v.variant);
    else if (v.type === 'taxi') keys.push('taxi');
    else if (v.type === 'bus') keys.push('bus' + (v.variant % 3));
    else if (v.type === 'tow') keys.push('tow');
    else if (v.type === 'van') keys.push('van' + v.variant);
    else if (v.type === 'police') keys.push('police');
    else if (v.type === 'player') keys.push(v.livery === 'patrol' ? 'police' : 'cab_player');
    else if (v.type === 'shuttle') keys.push('shuttle' + (v.variant % 3));
    else if (v.type === 'tanker') keys.push('cab_tank');
    else if (v.type === 'long' || v.type === 'train') keys.push('cabh' + v.variant);
    else keys.push('cab' + v.variant);
    const style = v.type === 'player' ? (G.job ? TRAILER_FOR[G.job.from] ?? 0 : 0) : v.type === 'tanker' ? 6 : [0, 1, 2, 3, 4, 5, 7][(v.variant + v.id) % 7];
    for (const t of v.trailers) keys.push(trailerTex(this, t, v.type === 'player' && G.job ? (G.job.cls === 3 ? 5 : style) : style));
    for (const k of keys) {
      const u = this.acquireUnit(k);
      vis.keys.push(k); vis.shadows.push(u.sh); vis.units.push(u.im);
    }
    // put the new images where the ship is right away: left at the origin they showed there for a frame
    this.placeVis(v, vis);
  }
  private removeVis(v: Veh) {
    const vis = v.gfx as Vis | null;
    if (!vis) return;
    this.releaseUnits(vis);
    v.gfx = null;
  }
  /** the rig's images follow its trailers (the driver sets those with the load) */
  refreshPlayerVis() {
    const p = this.player;
    if (!p.gfx) this.addVis(p); else this.buildUnits(p);
  }

  // ----------------------------------------------------------- the simulation
  /** use a simulation built elsewhere (the tests build one without drawing anything) */
  attach(sim: Sim) { this.sim = sim; }
  /** take a driver of the attached simulation as the solo player */
  attachDriver(d: Driver) { this.driver = d; }
  /** turn the driver's events into what the player sees and hears */
  private handle(e: SimEvent) {
    switch (e.kind) {
      case 'toast': toast(e.msg, e.color, e.dur); break;
      case 'hint': hint(e.key, e.msg); break;
      case 'hintHide': bus.emit('hintHide'); break;
      case 'sfx': sfx[e.name]?.(); break;
      case 'shake': this.cameras?.main?.shake(e.dur, e.amount); break;
      // a shared drive's first board waits behind the title screen until the player starts (openFirstBoard)
      case 'board': if (!(this.mp && G.mode === 'title')) bus.emit('board', e.station, e.jobs, e.result, e.illegal); break;
      case 'police': bus.emit('police', e.reason, e.fine); this.showEscort(); break;
      case 'lookup': this.checked = e.reg ? { ship: e.ship, reg: e.reg, at: performance.now() } : this.checked; bus.emit('lookup', e.reg); break;
      case 'stopPlaces': this.stopPlaces = { ship: e.ship, places: e.places }; break;
      case 'service': toast(serviceLine(e.type, e.tookS), '#b8ffd8', 6000); sfx.chime(); break;
      case 'camera': toast(cameraLine(e), '#ffd27a', 5000); break;
      case 'repairQuote': bus.emit('repairQuote', e.quote); break;
      // like the board, the desk waits behind the title screen, so a key pressed there never answers it (openFirstBoard)
      case 'hqDesk': if (e.desk && !(this.mp && G.mode === 'title')) bus.emit('hqDesk', e.desk); break;
      case 'save': save(); break;
      case 'track': this.telemetry(e.name, e.data); break;
      case 'docked': this.favours?.onDocked(e.station); break;
      case 'trans': if (e.trans.type === 'exit') this.favours?.onExit(e.trans); break;
      case 'depart': this.camH = e.seg.path.at(150).h; break;
      case 'rigChanged': this.refreshPlayerVis(); break;
      case 'routeChanged': this.drawRoute(); break;
      case 'paxChanged': this.drawPax(e.layby); break;
    }
  }
  private telemetry(name: string, data: Record<string, unknown>) {
    const t = (window as any).Tesana;
    if (name === 'levelStart') t?.gameplay?.levelStart(data);
    else if (name === 'levelComplete') t?.gameplay?.levelComplete(data);
    else if (name === 'checkpoint') t?.gameplay?.checkpoint(data);
    else if (name === 'death') t?.gameplay?.death?.(data);
    else t?.track?.(name, data);
  }
  /** apply what the driver's events ask for, the world's too */
  drainEvents() {
    for (const e of this.driver.drain()) this.handle(e);
    for (const e of this.sim.events.splice(0)) this.handle(e);
  }

  // the driver's controls and queries, for the HUD, the map and the tests
  setSpeed(k: number) { if (this.mp) this.mp.control({ k: 'speed', n: k }); else this.driver.setSpeed(k); this.drainEvents(); }
  toggleBrake() { if (this.mp) this.mp.control({ k: 'brake' }); else this.driver.toggleBrake(); this.drainEvents(); }
  laneChange(d: number) { if (this.mp) this.mp.control({ k: 'lane', d: d > 0 ? 1 : -1 }); else this.driver.laneChange(d); this.drainEvents(); }
  /** give the current job up (#104): multiplayer only, `loaded` being what the confirmation was about */
  giveUpJob(loaded: boolean) { this.mp?.control({ k: 'cancel', loaded }); }
  acceptJob(job: Job) { if (this.mp) this.mp.control({ k: 'accept', job: job.id, ...(job.illegal && { illegal: true as const }) }); else this.driver.acceptJob(job); this.drainEvents(); }
  depart(st: Station, targetId: string, auto = false) { this.driver.depart(st, targetId, auto); this.drainEvents(); }
  makeJobs(st: Station): Job[] { return this.driver.makeJobs(st); }
  computeRoute(announce: boolean) { this.driver.computeRoute(announce); this.drainEvents(); }
  setWaypoint(x: number, y: number, radius = 400): boolean {
    if (this.mp) { this.mp.control({ k: 'waypoint', x: Math.round(x), y: Math.round(y) }); return true; }
    const ok = this.driver.setWaypoint(x, y, radius); this.drainEvents(); return ok;
  }
  clearWaypoint() { if (this.mp) this.mp.control({ k: 'unwaypoint' }); else this.driver.clearWaypoint(); this.drainEvents(); }
  routeComparison(): RouteComparison | null { return this.driver.routeComparison(); }
  pickRoute(i: number) { this.driver.pickRoute(i); this.drainEvents(); }
  clearRouteChoice() { this.driver.clearRouteChoice(); this.drainEvents(); }
  /** follow a route policy from the sector map (#55), or null for the sat-nav's default routing; in a shared world the authority applies it */
  followPolicy(p: RoutePolicy | null) {
    if (this.mp) this.mp.control(p ? { k: 'policy', p } : { k: 'unpolicy' }); else this.driver.setRoutePolicy(p);
    this.drainEvents();
  }
  /** the route policy the sat-nav follows (in a shared world, as the authority last reported it), null for the default */
  get routePolicy(): RoutePolicy | null { return this.driver.routePolicy; }
  /** the policy comparison the sat-nav makes for the contract (#55), or null without one */
  routePlans(): RoutePlans | null { return this.driver.routePlans(); }
  jobStation(): Station | null { return this.driver.jobStation(); }
  answerQuote(authorise: boolean) { if (this.mp) this.mp.control({ k: 'quote', ok: authorise }); else this.driver.answerQuote(authorise); this.drainEvents(); }
  chooseHQExit(d: number) { this.driver.chooseHQExit(d); this.drainEvents(); }
  /** the HQ desk's answer: only online careers have one, so it always goes to the authority */
  /** from the job board, online: leave with no contract for the Police HQ desk (#60) */
  departForHQ() { if (this.mp) this.mp.control({ k: 'toHQ' }); }
  answerHQ(r: { duty: 'start'; vehicle: string } | { duty: 'end' } | { duty: 'leave' }) {
    if (!this.mp) return;
    if (r.duty === 'start') this.mp.control({ k: 'duty', on: true, fleet: r.vehicle });
    else if (r.duty === 'end') this.mp.control({ k: 'duty', on: false });
    else this.mp.control({ k: 'leaveHQ' });
    this.drainEvents();
  }
  /**
   * On a police shift, in a department car, on the road (#61): the officer-only controls apply. Online only, as shifts are.
   * The lights and siren read here are the authority's confirmed state (the client copies them from its own record).
   */
  get onPatrol(): boolean { return !!this.mp && !!this.driver.duty && this.driver.veh.livery === 'patrol' && G.mode === 'drive'; }
  get beacons(): boolean { return this.driver.veh.beacons; }
  get siren(): boolean { return this.driver.veh.siren; }
  /** the backup this officer has asked for (#62), as the authority last reported it */
  get backup() { return this.mp?.backup ?? null; }
  /** the duty statement (#72), of the shift under way or the one just finished */
  get statement() { return this.mp?.statement ?? null; }
  /** ask the authority to switch the lights or siren, or for a patrol manoeuvre: it answers with the new state or a refusal */
  patrolControl(a: { k: 'lights'; on: boolean } | { k: 'siren'; on: boolean } | { k: 'backup'; on: boolean } | { k: 'move'; m: PatrolMove }) {
    if (!this.onPatrol || !this.mp) return;
    this.mp.control(a); this.drainEvents();
  }
  /** the last ship this officer checked (#65), and when the answer came (browser time) */
  checked: { ship: number; reg: Registration; at: number } | null = null;
  /** the ship a check would ask about now: bracketed on the road, so the officer knows which it is */
  get checkTarget(): Veh | null {
    if (!this.onPatrol) return null;
    const s = this.stop;
    // with a stop open there is only the one vehicle
    if (openStop(s)) return this.traffic.vs.find((v) => v.id === s!.ship && !v.dead) ?? null;
    return shipChosen(this.player, this.traffic.vs, this.chosen);
  }
  /** whether that ship can be looked up: cargo ships and drivers' rigs can */
  get checkable(): boolean { const v = this.checkTarget; return !!v && canCheck(v); }
  /** the traffic stop this driver is party to (#66), from either side; null with none */
  get stop() { return this.mp?.stop ?? null; }
  /** the pursuits this driver is shown (#69): their own as the suspect, or for an officer those that are on */
  get pursuits(): readonly PursuitView[] { return this.mp?.pursuit ?? []; }
  /** the roadblocks of the pursuits this driver is shown (#70), on their way or up */
  get roadblocksShown(): { x: number; y: number; up: boolean }[] { return this.pursuits.flatMap((v) => (v.state === 'wanted' && v.support?.roadblock ? [{ x: v.support.roadblock.x, y: v.support.roadblock.y, up: v.support.roadblock.inS <= 0 }] : [])); }
  private blockWords: Phaser.GameObjects.Text[] = [];
  /** the barriers standing on this client's road, for everyone on it */
  private drawRoadblocks(cx: number, cy: number, r: number) {
    let n = 0;
    for (const b of this.mp?.roadblocks ?? []) {
      const at = b.seg.path.at(b.s0);
      if (Math.hypot(at.x - cx, at.y - cy) > r + 2000) continue;
      const g = this.incG[b.seg.level], q = blockWord(b);
      drawRoadblock(g, this.glow[b.seg.level], b, this.clk);
      let t = this.blockWords[n];
      if (!t) { t = this.blockWords[n] = this.add.text(0, 0, 'POLICE', { fontFamily: '"Trebuchet MS", Arial', fontSize: '40px', fontStyle: 'bold', color: '#ffffff' }).setOrigin(0.5); this.layer.add(t); }
      t.setVisible(true).setPosition(q.x, q.y).setRotation(q.rot).setScale(q.w / t.width).setDepth(g.depth + 0.01); n++;
    }
    for (const t of this.blockWords.slice(n)) t.setVisible(false);
  }
  /** the officer asks for support on a pursuit, or is told why it cannot be had */
  askSupport(what: SupportDo, v: PursuitView) {
    const no = supportRefusal(what, v);
    if (no) { toast(no, '#ffd27a', 4000); return; }
    this.mp?.control({ k: 'support', do: what, id: v.id }); this.drainEvents();
  }
  /** the suspect gives themselves up */
  surrender() { this.mp?.control({ k: 'surrender' }); this.drainEvents(); }
  /** the inspection at that stop (#67), as this party may see it; null with none */
  get inspect() { return this.mp?.inspect ?? null; }
  /** a stop beside this officer that they may take over (#67) */
  get takeOver() { return this.onPatrol ? this.mp?.takeOver ?? null : null; }
  /** run a check, hand a stop over, take one over, or arrest its driver (#67, #68) */
  inspectControl(a: { k: 'check'; check: CheckKind } | { k: 'handOver'; on: boolean } | { k: 'takeOver'; ship: number } | { k: 'arrest' }) {
    if (!this.onPatrol || !this.mp) return;
    this.mp.control(a); this.drainEvents();
  }
  /** the ship the officer picked themselves; it stands while that ship is still ahead */
  private chosen: number | null = null;
  /** the safe places last offered for a ship */
  stopPlaces: { ship: number; places: StopPlaceView[] } | null = null;
  /** go on to the next ship ahead; false when there is no other */
  nextShip(): boolean {
    const list = shipsAhead(this.player, this.traffic.vs), i = list.findIndex((v) => v.id === this.checkTarget?.id);
    if (!this.onPatrol || openStop(this.stop) || list.length < 2) return false;
    this.chosen = list[(i + 1) % list.length].id;
    return true;
  }
  /** pick the ship under a tap on the road, `reach` screen pixels around it */
  chooseShipAt(x: number, y: number, reach: number): boolean {
    if (!this.onPatrol || openStop(this.stop)) return false;
    const cam = this.cameras.main, at = cam.getWorldPoint(x, y);
    const near = shipsAhead(this.player, this.traffic.vs).map((v) => ({ v, d: Math.hypot(v.x - Math.cos(v.h) * v.totLen / 2 - at.x, v.y - Math.sin(v.h) * v.totLen / 2 - at.y) - v.totLen / 2 }))
      .filter((o) => o.d * cam.zoom < reach).sort((a, b) => a.d - b.d)[0];
    if (!near) return false;
    this.chosen = near.v.id;
    return true;
  }
  /** order the ship to stop, ask where it could, or end the stop (#66) */
  stopControl(a: { k: 'stop'; ship: number; dir: StopDir; place?: number } | { k: 'stopPlaces'; ship: number } | { k: 'stopEnd' }) {
    if (!this.onPatrol || !this.mp) return;
    this.mp.control(a); this.drainEvents();
  }
  /** the dispatch calls this officer is shown, and their own (#71); null off duty */
  get dispatch() { return this.onPatrol ? this.mp?.dispatch ?? null : null; }
  /** accept a call, hand it back, or arrange recovery at it */
  callControl(a: { k: 'call'; do: 'accept'; id: number } | { k: 'call'; do: 'handback' | 'assist' }) {
    if (!this.onPatrol || !this.mp) return;
    // once their part is done a call handed back is credit lost, and it cannot be taken again: that takes a second press
    if (a.do === 'handback' && partDone(this.dispatch) && this.clk - this.handBackAt > 4) { this.handBackAt = this.clk; toast('Your part is done: press again to hand it back without credit', '#ffd27a', 4000); return; }
    this.handBackAt = -Infinity;
    this.mp.control(a); this.drainEvents();
  }
  private handBackAt = -Infinity;
  private callAway = new Map<number, { at: number; d: number | null }>();
  /** how far a call is by road, on its own carriageway; worked out afresh every two seconds */
  callDistance(c: CallView): number | null {
    const now = performance.now(), had = this.callAway.get(c.id), p = this.player;
    if (had && now - had.at < 2000) return had.d;
    if (this.callAway.size > 60) this.callAway.clear();
    const goals = this.net.waypointGoals(c.x, c.y), own = goals.filter((g) => this.net.describeCarriageway(g.seg).carriageway === c.road);
    const d = this.net.route(p.seg, p.s, own.length ? own : goals)?.distance ?? null;
    this.callAway.set(c.id, { at: now, d });
    return d;
  }
  private callWay: { id: number; type: CallView['type']; x: number; y: number } | null = null;
  /** the sat-nav goes to an accepted call, once; a waypoint the officer sets instead stands. It goes with the call */
  private followCall() {
    const rec = this.dispatch, m = rec?.mine, c = m && rec!.calls.find((x) => x.id === m.id), was = this.callWay, wp = this.waypoint, first = !this.callsSeen;
    if (rec) this.callsSeen = true;
    if (was && was.id !== m?.id) { this.callWay = null; if (wp && Math.hypot(wp.x - was.x, wp.y - was.y) < 400) this.clearWaypoint(); }
    if (!c || this.callWay) return;
    this.callWay = { id: c.id, type: c.type, x: c.x, y: c.y };
    // (a page opened afresh during a call leaves a waypoint that is already there: it may be the officer's own)
    if (m!.stage === 'travel' && !(first && wp)) this.setWaypoint(c.x, c.y);
  }
  private callsSeen = false;
  /** ask for a ship's registration, or keep or drop a sighting (#65) */
  intelControl(a: { k: 'lookup'; ship: number } | { k: 'pin'; id: number; on: boolean } | { k: 'dismiss'; id: number }) {
    if (!this.onPatrol || !this.mp) return;
    this.mp.control(a); this.drainEvents();
  }
  private drawCheckTarget() {
    const g = this.checkG;
    if (!g) return;
    g.clear();
    if (!this.onPatrol) { this.checked = null; this.chosen = null; this.stopPlaces = null; }
    this.followCall();
    // a driver told to stop sees the same corners round the patrol car
    const st = this.stop, v = this.onPatrol ? this.checkTarget : openStop(st) ? this.traffic.vs.find((o) => o.id === st!.ship && !o.dead) : null;
    // and an officer the same round a wanted ship in sight, twice over (#69)
    const wanted = this.onPatrol ? this.pursuits.filter((q) => q.state === 'wanted' && q.ship !== null).map((q) => this.traffic.vs.find((o) => o.id === q.ship && !o.dead)) : [];
    if (v) this.corners(g, v, 0);
    for (const o of wanted) if (o) { this.corners(g, o, 0); this.corners(g, o, 9); }
  }
  /** four corners round the cab, white on a dark edge so they read on any road; `out` stands them further off */
  private corners(g: Phaser.GameObjects.Graphics, v: Veh, out: number) {
    if (v.alpha < 0.3) return;
    const L = 46 + out, W = v.w / 2 + 7 + out, k = 11, c = Math.cos(v.h), s = Math.sin(v.h);
    const at = (a: number, b: number) => ({ x: v.x + a * c - b * s, y: v.y + a * s + b * c });
    for (const [w, col] of [[5, 0x0a1128], [2.5, 0xffffff]]) {
      g.lineStyle(w, col, 0.95);
      for (const a of [8 + out, -L]) for (const b of [W, -W]) g.strokePoints([at(a - Math.sign(a) * k, b), at(a, b), at(a, b - Math.sign(b) * k)]);
    }
  }
  chooseBay(sv: Services, bay: boolean) { this.driver.chooseBay(sv, bay); this.drainEvents(); }
  openFirstBoard() {
    if (this.mp) { const board = this.mp.start(), desk = this.mp.heldDesk(); if (board) this.handle(board); if (desk) this.handle(desk); this.drainEvents(); return; }
    this.driver.openFirstBoard(); this.drainEvents();
  }
  nextStationName(): string { return this.driver.nextStationName(); }
  applyUpgrades() { this.driver.applyUpgrades(); }
  brakeMin(v: Veh): number | null { return this.driver.brakeMin(v); }
  desired(v: Veh): number { return this.driver.desired(v); }
  extraGap(v: Veh): number { return this.driver.extraGap(v); }
  /** run fn after sec seconds of gameplay time (frozen while paused, unlike setTimeout) */
  after(sec: number, fn: () => void) { this.driver.after(sec, fn); }

  // ----------------------------------------------------------- passengers
  /** little figures waiting beside the lay-by slots */
  private drawPax(lb: Layby) {
    const g = this.paxG.get(lb); if (!g) return;
    g.clear();
    const seg = lb.seg, lat = seg.laneLat(seg.lanes) + LW / 2 + 22;
    for (let i = 0; i < lb.waiting; i++) {
      const q = seg.path.at(lb.aux.s0 + 150 + i * 46, lat + (i % 2) * 10);
      g.fillStyle(0x000000, 0.3); g.fillCircle(q.x + 3, q.y + 4, 7);
      g.fillStyle([0xffb03c, 0x7ff0c0, 0xf15bb5, 0x8e8ff0][i % 4], 1); g.fillCircle(q.x, q.y, 7);
      g.fillStyle(0xffe9c4, 1); g.fillCircle(q.x, q.y, 3.5);
    }
    if (lb.waiting > 0) { const q = seg.path.at(lb.aux.s0 + 150 + lb.waiting * 23 - 23, lat + 34); g.fillStyle(0x1f5fb8, 1); g.fillRoundedRect(q.x - 14, q.y - 8, 28, 16, 4); g.fillStyle(0xffffff, 1); g.fillCircle(q.x - 5, q.y - 1, 2.5); g.fillCircle(q.x + 5, q.y - 1, 2.5); g.fillRect(q.x - 7, q.y + 2, 14, 3); }
  }
  // ----------------------------------------------------------- police escort (the sprite; the stop itself is the driver's)
  private showEscort() {
    if (!this.add) return;
    const p = this.player;
    const img = this.add.image(0, 0, 'police').setScale(0.5);
    const sh = this.add.image(0, 0, 'police').setScale(0.5).setTint(0).setAlpha(0.3);
    this.layer.add(sh); this.layer.add(img);
    if (this.escort) { this.escort.img.destroy(); this.escort.sh.destroy(); }
    this.escort = { img, sh, seg: p.seg, s: p.s - p.totLen - 160, lat: p.seg.laneLat(p.seg.lanes), v: p.v, t: 0 };
  }
  private updateEscort(dt: number) {
    const e = this.escort; if (!e) return;
    const p = this.player;
    e.t += dt;
    if (this.pstate === 'pulled' && e.seg === p.seg) {
      const target = p.s - p.totLen - 40;
      e.v = clamp((target - e.s) * 2 + p.v, 0, 520);
    } else { e.v = Math.min(480, e.v + 220 * dt); }
    e.s += e.v * dt;
    if (e.s > e.seg.len - 10) e.s = e.seg.len - 10;
    const q = e.seg.path.at(e.s, e.lat);
    // assigning a depth re-sorts the whole layer even when it is unchanged, so only set it when it moves
    e.img.setPosition(q.x, q.y).setRotation(q.h);
    if (e.img.depth !== DEPTH.veh(0) + 0.1) e.img.setDepth(DEPTH.veh(0) + 0.1);
    e.sh.setPosition(q.x + 5, q.y + 7).setRotation(q.h);
    if (e.sh.depth !== DEPTH.veh(0)) e.sh.setDepth(DEPTH.veh(0));
    const blink = Math.floor(this.clk * 6) % 2;
    const ox = -Math.sin(q.h) * 6, oy = Math.cos(q.h) * 6;
    const lx = q.x + (blink ? ox : -ox), ly = q.y + (blink ? oy : -oy);
    this.glowTop.soft(lx, ly, 14, blink ? 0xff3344 : 0x3366ff, 0.8);
    this.glowTop.dot(lx, ly, 4, 0xffffff, 0.9);
    if (this.pstate !== 'pulled' && e.t > 0) {
      const a = Math.max(0, e.img.alpha - dt * 0.4);
      e.img.setAlpha(a); e.sh.setAlpha(a * 0.3);
      if (a <= 0) { e.img.destroy(); e.sh.destroy(); this.escort = null; }
    }
  }

  // ----------------------------------------------------------- main loop
  /** a frame's worth of simulation: fixed steps owed for `dt` seconds, then the events applied to the presentation */
  advance(dt: number) {
    if (this.mp) {
      // the client keeps its own clock against the authority's: it takes the whole frame and steps the world itself
      this.sim.step(dt);
      this.drainEvents();
      return;
    }
    this.acc += dt;
    let n = 0;
    while (this.acc >= STEP && n < 2) { this.sim.step(STEP); this.acc -= STEP; n++; }
    if (n === 0 && this.acc > 0) { this.sim.step(this.acc); this.acc = 0; }
    if (this.acc > STEP) this.acc = STEP;
    this.drainEvents();
  }

  override update(_t: number, dms: number) {
    // a frame in a shared drive covers the wall-clock time it took, however slow, or the page would fall behind the world
    const dt = this.mp ? this.mp.frameDt() : Math.min(0.05, dms / 1000);
    // a shared world never pauses: behind the pause menu or the sector map the rig drives on, and the page keeps up
    if (G.paused) { sfx.patrolSiren(0); if (this.mp) this.advance(dt); return; }
    this.blink += dt;
    this.upcomingT -= dt;
    const p = this.player;
    const cam = this.cameras.main;
    // traffic is kept alive around what is on screen
    const vw = this.driver.view;
    vw.x = cam.midPoint.x; vw.y = cam.midPoint.y; vw.r = Math.hypot(cam.width, cam.height) / 2 / this.zoomCur + 150;
    // fixed 50 Hz simulation steps, at most two per frame, so a slow frame cannot double the simulation cost; the rest
    // of the time is carried over (capped at one step, so a long stall never turns into a burst). A frame that
    // owes less than a step still simulates what it owes, so the rig never stands still for a frame at 60 fps.
    this.advance(dt);
    this.routeRedraw -= dt;
    if (this.routeRedraw <= 0) { this.routeRedraw = 1; this.drawRoute(); }
    this.updateCamera(dt);
    this.updateZone(dt);
    this.setPieces.update(dt, cam.midPoint.x, cam.midPoint.y, Math.hypot(cam.width, cam.height) / 2 / this.zoomCur, this.zone.id, G.mode === 'drive');
    this.updateVisuals(dt);
    const viewR = Math.hypot(cam.width, cam.height) / 2 / this.zoomCur;
    this.inc.draw(this.incG, this.glow, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    this.works.draw(this.incG, this.glow, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    this.drawRoadblocks(cam.midPoint.x, cam.midPoint.y, viewR);
    this.decoG.clear(); this.landG.clear();
    this.outposts.update(this.decoG, this.fxTop, this.glowTop, this.net, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    this.landmarks.update(this.landG, this.fxTop, this.glowTop, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    // favours are a solo pastime for now: they spawn ships of their own
    if (!this.mp) {
      this.favours.update(dt, G.mode === 'drive' && this.pstate !== 'docked' && p.state !== 'crashed');
      this.favours.draw(this.fxTop, this.glowTop, this.clk);
    }
    this.updateEscort(dt);
    // everything that draws glows has run: park the images that went unused this frame
    for (const gl of this.glow) gl.end();
    this.glowTop.end();
    this.drawGuide();
    this.drawSignals();
    this.updateMap(dt);
    sfx.engine(p.v, p.braking);
    sfx.tick(dt, p.sig !== 0 && G.mode === 'drive');
    // patrol sirens the authority has switched on: the officer's own, and other officers' within earshot (#61)
    sfx.patrolSiren(G.mode === 'drive' ? sirenLevel(p, this.traffic.vs) : 0);
  }

  private updateCamera(dt: number) {
    const cam = this.cameras.main, p = this.player;
    const ph = p.seg.path.at(p.s).h;
    this.camH += angDiff(this.camH, ph) * Math.min(1, dt * 2.2);
    const incident = this.inc.playerIncident();
    // playerIncident() includes the seven-second clear phase: restore as soon as the rig is released.
    const overviewActive = p.state === 'crashed' && incident?.phase !== 'clear';
    this.cameraOverview = advanceCameraOverview(this.cameraOverview, overviewActive, dt);
    // frame the whole carriageway, plus the exit lane on the side the route leaves by once it is near (#54)
    const span = { left: -p.seg.innerHalf - p.lat, right: p.seg.outerHalf - p.lat };
    const exit = G.mode === 'drive' ? nextCarriagewayExit(p.seg, p.s, p.route) : null;
    if (exit && exit.d < 4500) { if (exit.exit.side > 0) span.right += LW * 1.5; else span.left -= LW * 1.5; }
    this.cameraRoad = easeRoadSpan(this.cameraRoad, span, dt);
    const input = { width: cam.width, height: cam.height, speed: p.v, heading: this.camH, front: p,
      rigCenter: p.back(p.totLen / 2), rigLength: p.totLen, currentZoom: this.zoomCur,
      overview: this.cameraOverview, roadSpan: this.cameraRoad };
    const tz = calculateCameraTargets(input).zoom;
    this.zoomCur += (tz - this.zoomCur) * Math.min(1, dt * 1.2);
    const target = calculateCameraTargets({ ...input, currentZoom: this.zoomCur });
    cam.setZoom(this.zoomCur);
    cam.setRotation(-Math.PI / 2 - this.camH);
    // screen = R(rotation) * world, so a screen-space offset is R(-rotation) in the world
    const cr = -Math.PI / 2 - this.camH, cc = Math.cos(cr), cs = Math.sin(cr);
    this.shX = { x: cc, y: -cs }; this.shY = { x: cs, y: cc };
    cam.centerOn(target.x, target.y);
    // stars
    this.stars.setScale(1 / this.zoomCur);
    this.stars.tilePositionX = cam.scrollX * 0.08 * this.zoomCur;
    this.stars.tilePositionY = cam.scrollY * 0.08 * this.zoomCur;
    this.stars.tileScaleX = this.stars.tileScaleY = 1;
    this.wash.setScale(this.washBase / this.zoomCur);
    // culling
    const cx = cam.midPoint.x, cy = cam.midPoint.y;
    const r = Math.hypot(cam.width, cam.height) / 2 / this.zoomCur + 80;
    for (const c of this.culls) {
      const dx = Math.max(c.x0 - cx, 0, cx - c.x1), dy = Math.max(c.y0 - cy, 0, cy - c.y1);
      c.obj.setVisible(dx * dx + dy * dy < r * r);
    }
    // baked scenery textures are dropped again once they are a few screens away
    this.baker.sweep(dt, cx, cy, r * 2.5 + 1500);
    if (Math.floor(this.clk * 10) % 5 === 0) for (const rk of this.rocks) rk.setVisible(Math.abs(rk.x - cx) < r + 200 && Math.abs(rk.y - cy) < r + 200);
    for (const rk of this.rocks) if (rk.visible) rk.rotation += (rk as any).spin * dt;
    // flyers: ambient ships high above the scene. They fade out well before any road or station, checked every frame,
    // so they are never taken for ghost traffic crossing the carriageway.
    for (const f of this.flyers) {
      if (Math.hypot(f.x - cx, f.y - cy) > r + 900) {
        const a = rand(0, Math.PI * 2);
        f.x = cx + Math.cos(a) * (r + 700); f.y = cy + Math.sin(a) * (r + 700);
        f.h = a + Math.PI + rand(-0.6, 0.6); f.v = rand(150, 320);
      }
      f.x += Math.cos(f.h) * f.v * dt; f.y += Math.sin(f.h) * f.v * dt;
      let near = this.net.stations.some((st) => Math.hypot(st.x - f.x, st.y - f.y) < STATION_R + 300);
      if (!near) for (const rd of this.net.roads) { if (f.x < rd.c.minX - 400 || f.x > rd.c.maxX + 400 || f.y < rd.c.minY - 400 || f.y > rd.c.maxY + 400) continue; if (rd.c.nearest(f.x, f.y).d < 380) { near = true; break; } }
      f.a = near ? 0 : 1;
      const al = f.img.alpha + Math.sign(f.a - f.img.alpha) * Math.min(Math.abs(f.a - f.img.alpha), dt * 6);
      f.img.setPosition(f.x, f.y).setRotation(f.h).setAlpha(al);
      const ox = 60, oy = 80;
      f.sh.setPosition(f.x + ox * this.shX.x + oy * this.shY.x, f.y + ox * this.shX.y + oy * this.shY.y).setRotation(f.h).setAlpha(0.25 * al);
    }
  }

  /** per-deck effect and incident layers, one set for every deck the network actually has: a road above its layers would cover its own ships' lights and closures */
  private buildDeckLayers() {
    const decks = 1 + Math.max(...this.net.segs.map((seg) => seg.level));
    for (let l = 0; l < decks; l++) {
      const g = this.add.graphics().setDepth(DEPTH.veh(l) + 0.4).setBlendMode(Phaser.BlendModes.ADD);
      this.fx.push(g); this.layer.add(g);
      this.glow.push(new GlowLayer(this, this.layer, DEPTH.veh(l) + 0.4));
      const ig = this.add.graphics().setDepth(DEPTH.veh(l) + 0.25);
      this.incG.push(ig); this.layer.add(ig);
    }
  }

  /** put a ship's cab and trailer images where the ship is, at the depth of the deck it is on */
  private placeVis(v: Veh, vis: Vis) {
    // each unit is drawn at the depth of the deck it is actually on: a unit further back than the nose has come along
    // this segment is still on the previous one. The shadow offset follows the height, easing in along a flyover's ramp.
    const deck = (dBehind: number): { lvl: number; k: number } => {
      let seg = v.seg, s = v.s - dBehind;
      if (s < v.enterS && v.prevSeg) { seg = v.prevSeg; s = v.prevS + (s - v.enterS); }
      const lvl = seg.level;
      const k = lvl > 0 && seg.kind === 'ramp' ? clamp(Math.min(s, seg.len - s) / 300, 0, 1) : 1;
      return { lvl, k };
    };
    // cab
    const fr = { x: v.x, y: v.y };
    const cr = v.back(v.cab);
    let ang = Math.atan2(fr.y - cr.y, fr.x - cr.x);
    if (v.v < 1 && v.age < 0.3) ang = v.h;
    ang += v.crashAng;
    const units: { x: number; y: number; a: number; L: number; lvl: number }[] = [{ x: (fr.x + cr.x) / 2, y: (fr.y + cr.y) / 2, a: ang, L: v.cab, lvl: 0 }];
    let d = v.cab + HITCH;
    for (const t of v.trailers) {
      const F = v.back(d), R = v.back(d + t);
      units.push({ x: (F.x + R.x) / 2, y: (F.y + R.y) / 2, a: Math.atan2(F.y - R.y, F.x - R.x), L: t, lvl: 0 });
      d += t + HITCH;
    }
    let lvl = 0, back = 0;
    units.forEach((u, i) => {
      const im = vis.units[i], sh = vis.shadows[i];
      const dk = deck(back + u.L / 2);
      back += u.L + HITCH;
      lvl = u.lvl = dk.lvl;
      if (!im) return;
      const depth = DEPTH.veh(dk.lvl);
      // the shadow falls down and to the right on screen whichever way the camera is turned
      const ox = 5 + dk.lvl * 7 * dk.k, oy = ox * 1.3;
      // setDepth queues a full layer sort even for the same value, so it is only called when the deck changes
      im.setPosition(u.x, u.y).setRotation(u.a).setAlpha(v.alpha);
      if (im.depth !== depth) im.setDepth(depth);
      sh.setPosition(u.x + ox * this.shX.x + oy * this.shY.x, u.y + ox * this.shX.y + oy * this.shY.y).setRotation(u.a).setAlpha(0.3 * v.alpha);
      if (sh.depth !== depth - 0.05) sh.setDepth(depth - 0.05);
    });
    return { units, lvl };
  }
  private checkG: Phaser.GameObjects.Graphics | null = null;
  private updateVisuals(dt: number) {
    this.drawCheckTarget();
    const cam = this.cameras.main;
    const cx = cam.midPoint.x, cy = cam.midPoint.y;
    const r = Math.hypot(cam.width, cam.height) / 2 / this.zoomCur + 150;
    for (const g of this.fx) g.clear();
    this.fxTop.clear();
    const blinkOn = this.blink % 0.76 < 0.4;
    for (const v of this.traffic.vs) {
      // a ship owns images only while it is near the view (the whole rig counts, so a long one is not cut off while
      // its trailers are still on screen); the rest live in the pool and the layer stays small
      const near = Math.abs(v.x - cx) < r + v.totLen + 300 && Math.abs(v.y - cy) < r + v.totLen + 300;
      if (!near) { if (v.gfx && !v.isPlayer) this.removeVis(v); continue; }
      if (!v.gfx) this.addVis(v);
      // a driver who started or ended a police shift: the same ship, now drawn as the patrol car or the truck (#60)
      else if (v.isPlayer && (v.gfx as Vis).livery !== v.livery) this.buildUnits(v);
      const vis = v.gfx as Vis;
      const { units, lvl } = this.placeVis(v, vis);
      if (v.isPlayer && v === this.player) for (const s of this.gantries) s.obj.setAlpha(easeGantry(s.obj.alpha, gantryAlpha(gantryGap(s.at, units)), dt));
      if (v.alpha < 0.05) continue;
      // lights: lamps and halos are pooled images (gl), only the exhaust streak and the player ring stay as lines (g)
      const g = this.fx[lvl], gl = this.glow[lvl];
      const last = units[units.length - 1];
      const ca = Math.cos(last.a), sa = Math.sin(last.a);
      const rx = last.x - ca * last.L / 2, ry = last.y - sa * last.L / 2;
      const hw = v.w / 2 - 1.5;
      const thr = v.v > 20 ? Math.min(1, v.v / 300) : 0.2;
      gl.soft(rx - ca * 5, ry - sa * 5, 7, 0x4fb8ff, 0.35 * thr * v.alpha);
      if (v.v > 60) { g.lineStyle(4, 0x4fb8ff, 0.18 * v.alpha); g.lineBetween(rx - ca * 4, ry - sa * 4, rx - ca * (10 + v.v * 0.05), ry - sa * (10 + v.v * 0.05)); }
      const nx = -sa, ny = ca;
      if (v.braking) {
        gl.dot(rx + nx * hw, ry + ny * hw, 2.4, 0xff2a2a, 0.9 * v.alpha); gl.dot(rx - nx * hw, ry - ny * hw, 2.4, 0xff2a2a, 0.9 * v.alpha);
        gl.soft(rx + nx * hw - ca * 2, ry + ny * hw - sa * 2, 7, 0xff2a2a, 0.3 * v.alpha); gl.soft(rx - nx * hw - ca * 2, ry - ny * hw - sa * 2, 7, 0xff2a2a, 0.3 * v.alpha);
      }
      const c0 = units[0];
      const fa = Math.cos(c0.a), fs = Math.sin(c0.a);
      const fx = c0.x + fa * c0.L / 2, fy = c0.y + fs * c0.L / 2;
      const fnx = -fs, fny = fa;
      gl.dot(fx + fnx * (hw - 1), fy + fny * (hw - 1), 1.8, 0xfff6d8, 0.55 * v.alpha); gl.dot(fx - fnx * (hw - 1), fy - fny * (hw - 1), 1.8, 0xfff6d8, 0.55 * v.alpha);
      if (v.sig !== 0 && blinkOn) {
        const sd = v.sig;
        gl.dot(fx + fnx * hw * sd, fy + fny * hw * sd, 2.6, 0xffa51f, v.alpha); gl.dot(rx + nx * hw * sd, ry + ny * hw * sd, 2.6, 0xffa51f, v.alpha);
        gl.soft(fx + fnx * hw * sd, fy + fny * hw * sd, 8, 0xffa51f, 0.35 * v.alpha); gl.soft(rx + nx * hw * sd, ry + ny * hw * sd, 8, 0xffa51f, 0.35 * v.alpha);
      }
      // the roof lamp: a patrol AI ship's always, an officer's car's while its emergency lights are on (#61)
      const lamp = roofLamp(v);
      if (lamp?.kind === 'police' && v.type !== 'police') {
        // an officer's car: a red and a blue lamp side by side on the roof, flashing in turn, each throwing its colour
        // onto the road; brighter and wider with the siren (never faster: `PATROL_LAMP_SWITCH_HZ`), and plain to see at driving zoom
        const b = patrolLampLit(this.clk, v.id), off = hw * 0.6;
        const glow = lamp.strong ? PATROL_LAMP.sirenGlow : PATROL_LAMP.glow;
        for (const side of [-1, 1]) {
          const on = (side > 0 ? 1 : 0) === b, col = side < 0 ? 0xff1a2e : 0x2a66ff;
          const lx = c0.x + fnx * off * side, ly = c0.y + fny * off * side;
          // the colour thrown on the road, out to the lamp's own side; the lamp that is off keeps a faint wash
          const gx = lx + fnx * glow * 0.45 * side, gy = ly + fny * glow * 0.45 * side;
          gl.soft(gx, gy, glow, col, (on ? (lamp.strong ? 1 : 0.85) : 0.18) * v.alpha);
          if (on) { gl.soft(gx, gy, glow * 0.6, col, 0.9 * v.alpha); gl.soft(lx, ly, glow * 0.3, 0xffffff, 0.55 * v.alpha); }
          gl.dot(lx, ly, PATROL_LAMP.r, on ? col : 0x1a1f33, (on ? 1 : 0.85) * v.alpha);
          if (on) gl.dot(lx, ly, PATROL_LAMP.r * 0.5, 0xffffff, 0.95 * v.alpha);
        }
      } else if (lamp?.kind === 'police') {
        const b = Math.floor(this.clk * 5 + v.id) % 2;
        gl.dot(c0.x, c0.y, v.siren ? 5 : 6, b ? 0xff3344 : 0x3366ff, v.siren ? 0.9 : 0.45);
        if (v.siren) gl.soft(c0.x, c0.y, 18, b ? 0xff3344 : 0x3366ff, 0.35);
      } else if (lamp) {
        if (blinkOn) { gl.dot(c0.x, c0.y, 4, 0xffb020, 0.85); gl.soft(c0.x, c0.y, 14, 0xffb020, 0.3); }
      }
      if (v.hazard && blinkOn) {
        for (const sd of [-1, 1]) {
          gl.dot(fx + fnx * hw * sd, fy + fny * hw * sd, 2.8, 0xffa51f, v.alpha); gl.dot(rx + nx * hw * sd, ry + ny * hw * sd, 2.8, 0xffa51f, v.alpha);
          gl.soft(fx + fnx * hw * sd, fy + fny * hw * sd, 9, 0xffa51f, 0.35 * v.alpha); gl.soft(rx + nx * hw * sd, ry + ny * hw * sd, 9, 0xffa51f, 0.35 * v.alpha);
        }
      }
      if (v.isPlayer) {
        g.lineStyle(2, 0x5ad8ff, 0.35 + 0.15 * Math.sin(this.clk * 4));
        g.strokeCircle(c0.x, c0.y, 24);
      }
    }
    for (const f of this.flyers) {
      // a faded-out flyer (over a road or station) draws nothing: its trail used to show as a ghost streak
      if (f.img.alpha < 0.02) continue;
      const ca = Math.cos(f.h), sa = Math.sin(f.h);
      this.glowTop.soft(f.x - ca * 9, f.y - sa * 9, 6, 0x4fb8ff, 0.4 * f.img.alpha);
      this.fxTop.lineStyle(4, 0x4fb8ff, 0.15 * f.img.alpha); this.fxTop.lineBetween(f.x - ca * 9, f.y - sa * 9, f.x - ca * 40, f.y - sa * 40);
    }
  }

  private drawGuide() {
    const g = this.guide; g.clear();
    const p = this.player, seg = p.seg;
    if (!p.goal || G.mode !== 'drive') return;
    const gd = DEPTH.road(seg.level) + 0.5;
    if (g.depth !== gd) g.setDepth(gd);
    const pulse = 0.55 + 0.3 * Math.sin(this.clk * 5);
    const chev = (x: number, y: number, h: number, col: number, a: number) => {
      const c = Math.cos(h), s = Math.sin(h), nx = -s, ny = c;
      g.lineStyle(4, col, a);
      g.beginPath(); g.moveTo(x - c * 6 + nx * 8, y - s * 6 + ny * 8); g.lineTo(x + c * 4, y + s * 4); g.lineTo(x - c * 6 - nx * 8, y - s * 6 - ny * 8); g.strokePath();
    };
    const t = p.route[0];
    const phase = (this.clk * 120) % 60;
    if (seg.kind === 'motorway' && t && t.from === seg && t.type === 'exit' && t.fromS - p.s < 3000) {
      const n = seg.lanes;
      const edge = t.side > 0 ? n - 1 : 0, auxL = t.side > 0 ? n : -1;
      const a = t.aux!;
      for (let s = p.s + 70 - phase; s < t.fromS; s += 60) {
        if (s < p.s + 40) continue;
        const inZone = s >= a.s0 + 60;
        const lat = inZone ? seg.laneLat(auxL) : seg.laneLat(edge);
        const q = seg.path.at(s, lat);
        chev(q.x, q.y, q.h + (inZone ? 0 : 0), 0x5ad8ff, pulse);
      }
      const ex = seg.path.at(a.s0 + 30, (seg.laneLat(edge) + seg.laneLat(auxL)) / 2);
      if (a.s0 > p.s) { chev(ex.x, ex.y, ex.h + t.side * 0.7, 0xffffff, pulse); }
    } else if (seg.kind !== 'motorway' || !t) {
      const end = t && t.from === seg ? t.fromS : p.goal.seg === seg ? p.goal.s : seg.len;
      for (let s = p.s + 70 - phase; s < Math.min(end, p.s + 900); s += 60) {
        if (s < p.s + 40) continue;
        const q = seg.path.at(s, seg.kind === 'motorway' ? p.lat : 0);
        chev(q.x, q.y, q.h, 0x5ad8ff, pulse * 0.8);
      }
    }
  }

  private drawSignals() {
    const g = this.sigG; g.clear();
    const cam = this.cameras.main;
    for (const c of this.net.crossings) {
      if (Math.hypot(c.x - cam.midPoint.x, c.y - cam.midPoint.y) > 2500) continue;
      for (const l of c.lights) {
        const seg = l.seg;
        const half = (seg.lanes * seg.laneW) / 2 + (seg.shoulder ? LW : 0) + 16;
        const q = seg.path.at(l.s, half);
        const st = c.sig.state(l.group);
        const col = st === 'G' ? 0x3ee07a : st === 'A' ? 0xffc83c : 0xff4b3e;
        g.fillStyle(0x0d1018, 1); g.fillCircle(q.x, q.y, 9);
        g.fillStyle(col, 1); g.fillCircle(q.x, q.y, 6);
        g.fillStyle(col, 0.25); g.fillCircle(q.x, q.y, 16);
        // overhead lamp over the lanes too
        const o = seg.path.at(l.s, 0);
        g.fillStyle(col, 0.18); g.fillCircle(o.x, o.y, 12);
      }
    }
  }

  private updateMap(_dt: number) {
    const p = this.player;
    const mc = this.minicam;
    mc.setRotation(-Math.PI / 2 - this.camH);
    const ahead = 900;
    mc.centerOn(p.x + Math.cos(this.camH) * ahead, p.y + Math.sin(this.camH) * ahead);
    this.mapArrow.setPosition(p.x, p.y).setRotation(p.h).setScale(26 / 68 / this.miniZoom);
    for (const t of this.mapLabels) t.setRotation(Math.PI / 2 + this.camH).setScale(15 / 48 / this.miniZoom);
    this.mapMarker.clear();
    for (const inc of this.inc.list) {
      if (inc.phase === 'stopping') continue;
      const at = this.net.place(inc.seg, inc.front), q = at.seg.path.at(at.s);
      const pulse = 0.55 + 0.45 * Math.sin(this.clk * 6);
      this.mapMarker.fillStyle(0xff4b3e, 0.9); this.mapMarker.fillCircle(q.x, q.y, 190);
      this.mapMarker.lineStyle(60, 0xffffff, pulse); this.mapMarker.strokeCircle(q.x, q.y, 260);
    }
    for (const site of this.works.sites) {
      const q = site.seg.path.at(site.s0);
      this.mapMarker.fillStyle(0xffb020, 0.9); this.mapMarker.fillCircle(q.x, q.y, 170);
    }
    for (const v of this.pursuits) if (v.area && v.state === 'wanted') drawSearchArea(this.mapMarker, v.area, 90, 200);
    for (const b of this.roadblocksShown) drawBlockMark(this.mapMarker, b.x, b.y, 230, b.up);
    const t = p.route.find((x) => x.type === 'exit');
    if (t) {
      const q = t.from.path.at(t.fromS);
      this.mapMarker.lineStyle(70, 0xffffff, 0.6 + 0.4 * Math.sin(this.clk * 6));
      this.mapMarker.strokeCircle(q.x, q.y, 260);
    }
  }
}
