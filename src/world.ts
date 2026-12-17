import Phaser from 'phaser';
import { Network, Seg, Trans, Services, Station, Stop, LW, Route, Layby, Road, Goal, PASS_THROUGH_DWELL, type RouteOption } from './network';
import { Traffic, Veh, PlayerCtl, HITCH } from './traffic';
import { Cullable, DEPTH, BAKE, strokeRoute, markRouteEnd, drawWorld, drawStation, edgeS, makeTextures, planetTex, trailerTex, STRUCT_VARIANTS, STRUCT_SIZE } from './render';
import { Baker } from './bake';
import { GlowLayer, makeGlowTextures } from './glow';
import { angDiff, clamp, pick, rand, Pt } from './geom';
import { G, SPEEDS, CLASSES, Job, bus, toast, hint, rankOf, RANKS, save, FUEL_PRICE, money, tankMult, cabSpeed, cabAccel, PAX_MAX, PAX_PAY } from './state';
import { sfx } from './audio';
import { Incidents, Incident } from './incidents';
import { Roadworks } from './roadworks';
import { Outposts } from './outposts';
import { Landmarks } from './scenery';
import { Favours } from './favours';
import { ZoneDef, ZoneId, ZONE_BY_ID, ZoneLook, zoneAt, lookOf, lerpLook } from './zones';
import { SetPieces, PieceKind } from './setpieces';
import { calculateHandling, calculateServiceBrake } from './handling';
import { advanceCameraOverview, calculateCameraTargets } from './camera';
import { SectorView } from './sectorview';
import type { SectorMapScene } from './sectormap';

export const STATION_R = 1250;
/**
 * How a contract deadline follows from the legal travel time of its fastest route (seconds at the posted limit):
 * (legal time + `startStop` per leg) × `slack` + `grace`.
 */
export interface DeadlineRule { slack: number; startStop: number; grace: number }
/** Most contracts: a generous margin over the legal time, as when routing first went by time (#21). */
export const DEADLINE: DeadlineRule = { slack: 1.25, startStop: 0, grace: 45 };
/**
 * A direct contract between the two stations of a corridor (`Network.corridors`): 1.15 times the time a loaded rig takes
 * to drive the fast road at the posted limit, which is its legal time plus START_STOP_TIME for pulling away from the gate
 * and slowing into the dock, plus INCIDENT_ALLOWANCE for the breakdowns, accidents and roadworks a run meets ahead
 * (ADR 0001). A legal clear-road run on the fast road beats it comfortably.
 */
export const START_STOP_TIME = 7;
/** seconds a corridor deadline allows for incidents and roadworks ahead: rendered legal Polar runs took 159–190 s */
export const INCIDENT_ALLOWANCE = 40;
export const CORRIDOR_DEADLINE: DeadlineRule = { slack: 1.15, startStop: START_STOP_TIME, grace: INCIDENT_ALLOWANCE };
const CARGO: Record<string, string[]> = {
  terra: ['Hydroponic greens', 'Fresh spring water', 'Medical kits', 'Colonist luggage', 'Fizzy drinks', 'Seed vaults'],
  kestrel: ['Starship parts', 'Robot spares', 'Data cores', 'Mail sacks', 'Solar sails'],
  jove: ['Helium-3 tanks', 'Fuel cells', 'Gas canisters', 'Coolant drums'],
  vesta: ['Iron ore', 'Ice blocks', 'Rare crystals', 'Mining drills', 'Nickel ingots'],
  harbor: ['Shipping containers', 'Trade goods', 'Souvenir crates', 'Spice barrels', 'Luxury furniture'],
  glacier: ['Frozen water cores', 'Cryo samples', 'Crystal ice', 'Coolant gel', 'Deep-freeze rations'],
  ember: ['Refined fuel', 'Smelted alloy', 'Plasma canisters', 'Slag bricks', 'Reactor rods'],
  aurum: ['Gold bullion', 'Gold concentrate', 'Refined gold bars', 'Assay samples'],
};
const TRAILER_FOR: Record<string, number> = { terra: 0, kestrel: 1, jove: 2, vesta: 4, harbor: 5, glacier: 7, ember: 6, aurum: 3 };

/** a route on the comparison card: its arrival on the contract clock (`eta`), and the roads avoided to keep to it */
export interface ComparedRoute extends RouteOption { eta: number; avoid: ReadonlySet<string> }
/** the fastest route against the best alternative for the contract, with its deadline; `picked` is -1 when none is picked */
export interface RouteComparison { deadline: number; elapsed: number; picked: number; options: ComparedRoute[] }
/** what a repair bay quotes before any work; in milestone 1 there is never damage, so it is always empty */
export interface RepairQuote { facility: string; bayId: string; text: string; items: { what: string; cost: number }[]; total: number }
export interface NavInfo { title: string; sub: string; dist: number; arrow: number | 'U' | 'dock' | 'fuel' | 'warn'; lanes: boolean[] | null; aux: number; remain: number }

interface Vis { keys: string[]; units: Phaser.GameObjects.Image[]; shadows: Phaser.GameObjects.Image[] }
type Unit = { im: Phaser.GameObjects.Image; sh: Phaser.GameObjects.Image };
/** the traffic simulation steps at this fixed rate */
const STEP = 1 / 50;
/** ambient high-altitude ship; `a` is its target alpha (0 while it is over a road or station) */
interface Flyer { img: Phaser.GameObjects.Image; sh: Phaser.GameObjects.Image; x: number; y: number; h: number; v: number; a: number }
/** one drifting puff of zone fog */
interface Fog { img: Phaser.GameObjects.Image; vx: number; vy: number; spin: number; k: number }

export class WorldScene extends Phaser.Scene implements PlayerCtl {
  net!: Network;
  traffic!: Traffic;
  player!: Veh;
  layer!: Phaser.GameObjects.Layer;
  mapLayer!: Phaser.GameObjects.Layer;
  culls: Cullable[] = [];
  baker!: Baker;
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
  pending: { t: number; fn: () => void }[] = [];
  flyers: Flyer[] = [];
  /** cab / trailer images by texture, waiting to be reused: a ship only owns images while it is near the view */
  vehPool = new Map<string, Unit[]>();
  /** simulation time owed to the traffic step loop */
  acc = 0;
  camH = 0; zoomCur = 0.9; miniZoom = 0.05;
  cameraOverview = 0;
  private incidentCameraPoints: Pt[] = [];
  /** world-space direction of one screen-space unit to the right and down, from the camera rotation: shadows fall that way */
  shX = { x: 1, y: 0 }; shY = { x: 0, y: 1 };
  dockS = new Map<Seg, number>();
  pstate: 'drive' | 'docking' | 'docked' | 'pulled' | 'park' | 'parked' | 'fuel' | 'repair' = 'drive';
  station: Station | null = null;
  fuelTarget: Services | null = null;
  /** the Fuel & Repair facility whose repair bay the driver chose at its fork */
  repairTarget: Services | null = null;
  /** the way out of Police HQ's turning loop the driver picked, overriding the route's */
  hqOut: Trans | null = null;
  /** the repair quote on screen while the rig stands in a repair bay */
  quote: RepairQuote | null = null;
  /** the rig has been quoted in the bay it is in, and may drive out */
  bayDone = false;
  holdT = 0; overT = 0; policeCool = 8; overWarnT = 0; autoHold = false; leavingLayby = false; laybySlot: { s: number; occ: unknown } | null = null;
  escort: { img: Phaser.GameObjects.Image; sh: Phaser.GameObjects.Image; s: number; seg: Seg; lat: number; v: number; t: number } | null = null;
  redAhead = false; limit = 5; blink = 0; routeRedraw = 0; remain = 0; nav: NavInfo | null = null;
  routeDiverted = false;
  private navigationT = 0;
  /** The fastest legal route between each pair of stations, keyed `from>to` by station ID: its legal time in seconds and its physical distance. */
  legalRoutes: Record<string, { time: number; distance: number }> = {};
  fuelSpend = 0; lastLowWarn = -99; clk = 0;
  inc!: Incidents; works!: Roadworks; incG: Phaser.GameObjects.Graphics[] = []; hazardMsg = ''; squeezeOffer: { dir: number; t: number } | null = null;
  armed: import('./network').Aux | null = null;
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
  /**
   * The waypoint set on the sector map: the place on the road it marks, and every carriageway section it can be reached on.
   * The route passes it before going on to the goal, and it clears when the rig reaches it. It is never saved.
   */
  waypoint: { x: number; y: number; via: Goal[] } | null = null;
  /** the route the player picked from the route comparison: the sat-nav keeps off `avoid` until arrival or cancellation */
  routeChoice: { name: string; avoid: ReadonlySet<string> } | null = null;

  constructor() { super('world'); }

  create() {
    makeTextures(this);
    makeGlowTextures(this);
    this.net = new Network();
    // before drawWorld, which bakes the warning signs along with the rest
    this.works = new Roadworks(this.net);
    this.works.place();
    this.layer = this.add.layer();
    this.mapLayer = this.add.layer();
    this.cameras.main.setBackgroundColor(0x0a1030);
    this.minicam = this.cameras.add(0, 0, 10, 10).setBackgroundColor(0x0c1534);
    (this.layer as any).cameraFilter |= this.minicam.id;
    (this.mapLayer as any).cameraFilter |= this.cameras.main.id;

    this.buildScenery();
    this.baker = new Baker(this, this.layer);
    this.culls = drawWorld(this, this.net, this.layer, this.baker);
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
      for (const seg of st.arr) this.dockS.set(seg, edgeS(seg, st, STATION_R, true) - 70);
    }
    this.decoG = this.add.graphics().setDepth(DEPTH.station + 0.3); this.layer.add(this.decoG);
    this.buildDeckLayers();
    this.fxTop = this.add.graphics().setDepth(DEPTH.fxTop).setBlendMode(Phaser.BlendModes.ADD); this.layer.add(this.fxTop);
    this.glowTop = new GlowLayer(this, this.layer, DEPTH.fxTop);
    this.guide = this.add.graphics(); this.layer.add(this.guide);
    this.sigG = this.add.graphics().setDepth(DEPTH.sign + 0.2); this.layer.add(this.sigG);

    this.traffic = new Traffic(this.net, this);
    // ships get their images lazily, the first frame they come near the view (see updateVisuals)
    this.traffic.onRemove = (v) => this.removeVis(v);
    // dock gates: arrivals queue just short of the hangar door, departures at a barrier just outside it
    for (const st of this.net.stations) {
      for (const seg of st.arr) this.traffic.addGate(seg, edgeS(seg, st, STATION_R, true) - 20);
      for (const seg of st.dep) this.traffic.addGate(seg, edgeS(seg, st, STATION_R, false) + 170);
    }
    this.favours = new Favours(this.net, this.traffic, this);
    bus.on('act', () => this.favours.act());
    bus.on('repairReply', (authorise: boolean) => this.answerQuote(authorise));
    this.inc = new Incidents(this.net, this.traffic, {
      playerCrashed: (inc, atFault, other, fee) => this.onPlayerCrashed(inc, atFault, other, fee),
      playerReleased: (inc) => this.onPlayerReleased(inc),
      bump: (fee, atFault, _o, saved) => this.onBump(fee, atFault, saved),
    });

    // the player's rig starts at Terra Nova's departure gate
    const terra = this.net.byId.terra;
    const seg = terra.dep[0];
    this.player = this.traffic.add('player', seg, 140, seg.lanes - 1, 0);
    this.player.v = 0;
    this.station = terra;
    this.traffic.player = this.player;
    this.baseAMax = this.player.aMax;
    this.applyUpgrades();
    this.refreshPlayerVis();
    this.traffic.view = { x: this.player.x, y: this.player.y, r: 1600 };
    this.traffic.populate();
    this.computeCosts();
    this.buildMap();
    this.camH = this.player.h;
    this.pstate = 'docked';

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
    const g = this.routeG; g.clear();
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
    const keys: string[] = [];
    if (v.type === 'mite') keys.push('mite' + v.variant);
    else if (v.type === 'pod') keys.push('pod' + v.variant);
    else if (v.type === 'sport') keys.push('sport' + v.variant);
    else if (v.type === 'taxi') keys.push('taxi');
    else if (v.type === 'bus') keys.push('bus' + (v.variant % 3));
    else if (v.type === 'tow') keys.push('tow');
    else if (v.type === 'van') keys.push('van' + v.variant);
    else if (v.type === 'police') keys.push('police');
    else if (v.type === 'player') keys.push('cab_player');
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
  refreshPlayerVis() {
    const p = this.player;
    const tr = G.job && G.job.stage === 'deliver' ? CLASSES[G.job.cls].trailers : [];
    p.setTrailers(tr);
    this.applyUpgrades();
    if (!p.gfx) this.addVis(p); else this.buildUnits(p);
  }

  // ----------------------------------------------------------- player control API
  setSpeed(k: number) {
    if (G.mode !== 'drive') return;
    if (this.player.state === 'crashed') { toast('Hold tight — the crew is on its way', '#ffd27a', 1500); return; }
    if (G.speedSet === 0) bus.emit('hintHide');
    G.speedSet = k;
    if (G.braking) { G.braking = false; this.autoHold = false; }
    if (this.pstate === 'parked') { this.pstate = 'drive'; this.leavingLayby = true; if (this.laybySlot) this.laybySlot.occ = null; this.laybySlot = null; toast('Pulling out of the lay-by'); }
    sfx.click();
  }
  toggleBrake() {
    if (G.mode !== 'drive' || this.player.state === 'crashed') return;
    G.braking = !G.braking;
    if (!G.braking) { this.autoHold = false; if (G.speedSet === 0) G.speedSet = 2; }
    sfx.click();
  }
  laneChange(d: number) {
    if (G.mode !== 'drive' || this.pstate === 'pulled' || this.pstate === 'fuel' || this.pstate === 'docked' || this.pstate === 'repair' || this.player.state === 'crashed') return;
    const p = this.player, seg = p.seg, n = seg.lanes;
    const fork = seg.endT?.to.svc;
    if (fork?.bay && fork.exit.to === seg && p.s < seg.len - 8) { this.chooseBay(fork, d > 0); return; }
    if (seg.hq && seg === seg.hq.loop && p.s < seg.len - 8) { this.chooseHQExit(d); return; }
    if (seg.kind !== 'motorway') { toast('Stay on the slip road for now', '#ffd27a', 1600); return; }
    const base = p.pend ?? p.lane;
    const tgt = base + d;
    if (tgt >= 0 && tgt < n) {
      if (this.traffic.laneClosed(seg, tgt, p.s) && tgt !== this.traffic.stepOut(seg, base, p.s)) { toast('That lane is coned off ahead', '#ffd27a', 1500); sfx.warn(); return; }
      const so = this.squeezeOffer;
      if (so && so.dir === d && this.clk - so.t < 4 && p.pend === null) { p.squeeze = true; this.squeezeOffer = null; toast('Squeezing in — watch the other ships!', '#ffb4a0', 1500); }
      this.traffic.ask(p, tgt, true); p.state = 'drive'; sfx.whoosh(); return;
    }
    if (tgt === n || tgt === -1) {
      const side = tgt < 0 ? -1 : 1;
      const z = seg.auxAt(p.s + 40, side) || seg.auxAt(p.s, side);
      if (z && (z.type === 'exit' || z.type === 'layby') && p.s < z.s1 - 40) { this.traffic.ask(p, tgt, true); sfx.whoosh(); return; }
      // the nearest exit or lay-by coming up on that side (a carriageway can have two close together, as on Kestrel Link)
      const soon = seg.aux.filter((a) => a.side === side && (a.type === 'exit' || a.type === 'layby') && a.s0 > p.s && a.s0 - p.s < 1100)
        .sort((a, b) => a.s0 - b.s0)[0];
      if (soon) { this.armed = soon; toast('Exit lane coming up — your rig will move over when it opens', '#9fe9ff', 2200); sfx.click(); }
      else toast(side > 0 ? 'No lane to the right here' : 'No lane to the left here', '#ffd27a', 1400);
    }
  }

  // PlayerCtl
  desired(v: Veh): number {
    if (v.state === 'crashed') return 0;
    if (this.pstate === 'docked' || this.pstate === 'fuel' || this.pstate === 'pulled' || this.pstate === 'parked' || this.pstate === 'repair') return 0;
    if (G.braking) return 0;
    const cab = cabSpeed();
    let vd = SPEEDS[G.speedSet] * cab;
    const seg = v.seg;
    if (seg.kind !== 'motorway') vd = Math.min(vd, SPEEDS[seg.limit] * cab);
    if (G.fuel <= 0) vd = Math.min(vd, SPEEDS[1]);
    if (this.pstate === 'docking') vd = Math.min(vd, 170);
    if (this.pstate === 'park') vd = Math.min(vd, 150);
    return vd;
  }
  extraGap(v: Veh): number {
    if (this.pstate === 'docking') { const d = this.dockS.get(v.seg); if (d !== undefined) return d - v.s; }
    if (this.pstate === 'park') { const z = v.seg.auxAt(v.s, 1); if (this.laybySlot) return this.laybySlot.s - v.s; if (z) return z.s1 - 20 - v.s; }
    if (v.seg.bay && !this.bayDone) return v.seg.bay.stopS - v.s;
    return Infinity;
  }
  obeySignal(_v: Veh, _st: Stop, state: 'G' | 'A' | 'R'): boolean { return (G.braking || this.autoHold) && state !== 'G'; }
  brakeMin(v: Veh): number | null {
    if (v.state === 'crashed') return v.v > 0 ? -430 : null;
    if (!G.braking) return null;
    for (const st of v.seg.stops) { const d = st.s - v.s; if (d > -1 && d < 1000 && st.sig.state(st.group) !== 'G') return calculateServiceBrake(v.v, v, d); }
    return calculateServiceBrake(v.v, v);
  }
  onTrans(v: Veh, t: Trans) {
    // an exit off the last stretch before a gate (Police HQ, off Kestrel Link southbound) leaves the dock behind
    if (t.type === 'exit' && this.pstate === 'docking' && this.dockS.has(t.from)) this.pstate = 'drive';
    if (t.type === 'exit') {
      this.favours.onExit(t);
      if (t.svc?.bay) toast(`Pulling into ${t.svc.name} — press D for the repair bay, A for the pumps`, '#9fe9ff', 3200);
      else if (t.svc) toast(`Pulling into ${t.svc.name}`, '#9fe9ff');
      else if (t.to.hq) toast(`Pulling into ${t.to.hq.name} — press A for ${t.to.hq.waysOut[0]} or D for ${t.to.hq.waysOut[1]} at the loop`, '#9fe9ff', 3200);
      else if (t.kind === 'uturn') toast('Turning back', '#9fe9ff');
      else toast(`Exit towards ${t.label}`, '#9fe9ff');
    } else if (t.type === 'merge') {
      hint('merge', 'Merging: your rig slides into traffic by itself when there is a gap — just keep your speed.');
    }
    if (t.from.bay) { this.bayDone = false; this.repairTarget = null; }
    if (t.from === this.hqOut?.from) this.hqOut = null;
    if (v.route[0] !== t) this.computeRoute(false);
  }
  /** in Police HQ's turning loop: leave by the way out on the left (d < 0) or the right */
  chooseHQExit(d: number) {
    const loop = this.player.seg, end = loop.path.at(loop.len);
    const side = (t: Trans) => { const q = t.to.path.at(Math.min(200, t.to.len)); return -Math.sin(end.h) * (q.x - end.x) + Math.cos(end.h) * (q.y - end.y); };
    const ways = loop.outs.filter((t) => t.type === 'end').sort((a, b) => side(a) - side(b));
    const pick = d < 0 ? ways[0] : ways[ways.length - 1];
    if (!pick || pick === this.hqOut) return;
    this.hqOut = pick;
    toast(`Leaving towards ${pick.label}`, '#9fe9ff', 1800);
    sfx.click();
    this.computeRoute(false);
  }
  /** at a Fuel & Repair fork: head for the repair bay, or back to the pumps */
  chooseBay(sv: Services, bay: boolean) {
    if ((this.repairTarget === sv) === bay) return;
    this.repairTarget = bay ? sv : null;
    toast(bay ? `Heading for the ${sv.name} repair bay` : `Heading for the ${sv.name} pumps`, '#9fe9ff', 1800);
    sfx.click();
    this.computeRoute(false);
  }
  /** the rig has pulled up in a repair bay: show the quote. Vehicle condition arrives later, so there is never damage. */
  private openQuote(sv: Services) {
    this.pstate = 'repair'; G.braking = false;
    this.quote = { facility: sv.name, bayId: sv.bay!.id, text: 'No damage to repair', items: [], total: 0 };
    bus.emit('repairQuote', this.quote);
  }
  /** answer the repair quote (authorise or decline) and drive on */
  answerQuote(authorise: boolean) {
    if (this.pstate !== 'repair') return;
    this.pstate = 'drive'; this.bayDone = true; this.repairTarget = null; this.quote = null;
    if (G.speedSet === 0) G.speedSet = 2;
    toast(authorise ? 'Nothing needed doing — no charge. Merging back onto the road.' : 'Quote declined. Merging back onto the road.', '#7ff0c0', 3000);
    sfx.click();
    this.computeRoute(false);
  }
  onBlocked(kind: 'busy' | 'nolane' = 'nolane', dir = 0) {
    if (kind === 'busy' && dir !== 0) {
      this.squeezeOffer = { dir, t: this.clk };
      toast('Lane not clear — press again to squeeze in (risky!)', '#ffd27a', 2400);
    } else toast('Lane not clear — try again in a moment', '#ffd27a', 1500);
    sfx.warn();
  }

  // ----------------------------------------------------------- crashes and bumps
  private onPlayerCrashed(inc: Incident, atFault: boolean, _other: Veh | null, fee: number) {
    const p = this.player;
    G.money = Math.max(0, G.money - fee); G.fines += fee; save();
    G.braking = true; G.speedSet = 0; this.autoHold = false; this.armed = null;
    if (G.job) G.job.delayed = true;
    sfx.crash(); this.cameras.main.shake(420, 0.008);
    const who = inc.waitFor ? 'The crew will finish at the scene ahead, then come to you' : 'Police and a repair truck are coming';
    toast(atFault ? `💥 Accident! ${money(fee)} paid. ${who} — your delivery clock is paused.` : `💥 Accident — not your fault! ${who} — your delivery clock is paused.`, '#ffb4b4', 6000);
    hint('crash', 'After a crash, both ships wait for police and a repair truck. Your delivery clock stops while you wait, and you get a little extra time when you set off.');
    if (inc.waitFor || _other && (_other.state === 'crashed' || _other.state === 'broken')) hint('wreck', 'You hit a vehicle that was already stopped. Watch the sat-nav for coned-off lanes and move over early — the police deal with one scene at a time.');
    (window as any).Tesana?.gameplay?.death?.({ levelId: G.job ? G.job.id : 'free-roam', x: p.x, y: p.y, name: 'accident' });
  }
  private onPlayerReleased(inc: Incident) {
    G.braking = false; if (G.speedSet === 0) G.speedSet = 3;
    if (G.job) { G.job.target += 25; }
    if (inc.kind === 'breakdown') {
      // the rescue truck leaves exactly a quarter of a tank, whatever its size
      G.fuel = 0.25;
      save();
      this.computeRoute(false);
      toast(G.job ? `Rescued — the truck left you a quarter tank (${Math.round(G.fuel * 100)}%). Delivery clock was paused and you get +0:25 extra time.` : `Rescued — the truck left you a quarter tank (${Math.round(G.fuel * 100)}%). Find a fuel stop soon!`, '#7ff0c0', 5500);
      (window as any).Tesana?.track?.('fuel_rescue', {});
    } else toast(G.job ? 'All fixed — back on the road! Your delivery clock was paused and you get +0:25 extra time.' : 'All fixed — back on the road!', '#7ff0c0', 5000);
    sfx.chime();
  }
  // ----------------------------------------------------------- running out of fuel
  /** the tank just hit zero: strand the rig now if we can, otherwise limp on reserve until a running lane allows it */
  private onFuelOut() {
    sfx.warn();
    if (this.strand()) return;
    toast('Out of fuel! Limping on reserve — you will break down on the motorway', '#ff8a7a', 5000);
  }
  /** breakdown for an empty tank; Incidents refuses duplicates and off-motorway spots, so this is safe to call every frame */
  private strand(): boolean {
    // not while docking, parking, refuelling or pulled over by police: those flows own the rig until they finish
    if (this.pstate !== 'drive') return false;
    const inc = this.inc.playerBreakdown();
    if (!inc) return false;
    const p = this.player;
    G.braking = true; G.speedSet = 0; this.autoHold = false; this.armed = null; this.squeezeOffer = null;
    if (G.job) G.job.delayed = true;
    toast('⛽ Out of fuel! Police and a rescue truck are coming — your delivery clock is paused.', '#ffb4b4', 6000);
    hint('fuelout', 'An empty tank is a breakdown: wait for the police and the rescue truck. They leave you a quarter of a tank — head for the nearest fuel stop.');
    (window as any).Tesana?.track?.('fuel_out', { x: p.x, y: p.y });
    return true;
  }
  baseAMax = 0;
  /** Recompute from the unmodified cab, never from an already load-scaled limit. */
  applyUpgrades() {
    if (this.baseAMax <= 0) return;
    const payload = G.job?.stage === 'deliver' ? CLASSES[G.job.cls].payloadTonnes : 0;
    Object.assign(this.player, calculateHandling(this.baseAMax, cabAccel(), payload));
  }
  private onBump(fee: number, atFault: boolean, saved = false) {
    G.money = Math.max(0, G.money - fee); G.fines += fee; save();
    sfx.bump(); this.cameras.main.shake(160, 0.004);
    if (saved) toast(atFault ? `Your sturdy bumpers took a big hit — no accident! ${money(fee)} repair fee` : 'Your sturdy bumpers took a big hit — no accident, and no charge', '#9fe9ff', 3600);
    else toast(atFault ? `Bump! Small scrape — ${money(fee)} repair fee` : 'Bump! The other ship cut in — no charge', '#ffd27a', 3200);
    (window as any).Tesana?.track?.('bump', { fee, atFault });
  }
  onRouteNeeded(_v: Veh) { this.computeRoute(false); }

  // ----------------------------------------------------------- jobs & routing
  goals() {
    if (this.repairTarget?.bay) return [{ seg: this.repairTarget.bay.seg, s: this.repairTarget.bay.stopS }];
    if (this.fuelTarget) return [{ seg: this.fuelTarget.seg, s: this.fuelTarget.pumpS }];
    const st = this.jobStation();
    return st ? this.net.stationGoals(st) : [];
  }
  computeRoute(announce: boolean) {
    const p = this.player;
    const goals = this.goals();
    if (!G.job) this.dropRouteChoice();
    // a fuel or repair detour goes straight there; the waypoint waits until it is done
    const wp = this.fuelTarget || this.repairTarget?.bay ? null : this.waypoint;
    // a way out of Police HQ the driver picked leads the route, which carries on to the goal from there
    const out = this.hqOut?.from === p.seg ? this.hqOut : null;
    if (out) {
      const on = goals.length ? this.net.route(out.to, out.toS, goals, 0, true) : null;
      p.route = [out, ...(on?.trans ?? [])]; p.goal = on?.goal ?? null; this.routeDiverted = false; this.drawRoute(); return;
    }
    if (!goals.length && !wp) { p.route = []; p.goal = null; this.routeDiverted = false; this.drawRoute(); return; }
    const side = p.lane >= p.seg.lanes ? 1 : p.lane < 0 ? -1 : 0;
    // an unreachable waypoint (say, behind a closure) is kept, and the route goes straight to the goal until it is reachable
    const rv = wp && this.net.routeVia(p.seg, p.s, wp.via, goals, side, true);
    // the pin sits on the carriageway the route passes it on
    if (wp && rv) { const q = rv.via.seg.path.at(rv.via.s); wp.x = q.x; wp.y = q.y; }
    // a picked route only steers the way to the contract's station, not a detour to fuel or repair (and a waypoint replaces it)
    const avoid = !wp && this.jobBound() ? this.routeChoice?.avoid : undefined;
    let r: Route | null = rv || (avoid ? this.net.route(p.seg, p.s, goals, side, true, avoid) : null);
    if (avoid && !r) { this.dropRouteChoice(); toast('Picked route is no longer possible — back to the fastest route', '#ffd27a', 3000); }
    if (!r && goals.length) r = this.net.route(p.seg, p.s, goals, side, true);
    this.routeDiverted = r?.diverted ?? false;
    p.route = r ? r.trans : [];
    p.goal = r ? r.goal : null;
    if (!r && this.repairTarget) { this.repairTarget = null; this.computeRoute(announce); return; }
    if (!r && this.fuelTarget) { this.fuelTarget = null; this.computeRoute(announce); return; }
    if (announce) toast('Route updated', '#9fe9ff', 1400);
    this.drawRoute();
  }
  /**
   * Set (or move) the waypoint to the road nearest the map point (x, y), within `radius` world units, and reroute through
   * it. Returns false, keeping any waypoint already set, when there is no road there.
   */
  setWaypoint(x: number, y: number, radius = 400): boolean {
    const via = this.net.waypointGoals(x, y, radius);
    if (!via.length) return false;
    const q = via[0].seg.path.at(via[0].s);
    // the last choice wins: a waypoint replaces a route picked from the comparison
    this.waypoint = { x: q.x, y: q.y, via }; this.dropRouteChoice();
    this.reroute();
    return true;
  }
  clearWaypoint() {
    if (!this.waypoint) return;
    this.waypoint = null;
    this.reroute();
  }
  /** route again; a rig still waiting at a station gate is first moved to the departure the new route leaves by */
  private reroute() {
    const gate = this.atGate(), st = this.jobStation();
    if (gate && st) this.depart(gate, st.id, !G.braking);
    else this.computeRoute(false);
  }
  /**
   * The rig has driven over the waypoint (on any carriageway it can be reached on) since the last frame: the stretch of
   * that carriageway it covered this frame reaches the waypoint. Joining the carriageway, or leaving it, is judged by where
   * it joined or left (the transition's position), so an exit taken before the waypoint keeps it, as does joining beyond
   * it. A waypoint up to 200 m behind where the rig is, or joined, counts as reached.
   */
  private reachedWaypoint(prevS: number, prevSeg: Seg): boolean {
    const p = this.player;
    return !!this.waypoint?.via.some((g) => {
      if (p.seg === g.seg) {
        // the stretch covered on this carriageway this frame starts where the frame began, or where the rig joined it
        const from = prevSeg === g.seg ? prevS : p.prevSeg === prevSeg ? p.enterS : p.s;
        return p.s >= g.s - 30 && from < g.s + 200;
      }
      // left the carriageway this frame: reached only if it drove on to (or past) the waypoint before the transition
      return prevSeg === g.seg && p.prevSeg === g.seg && prevS < g.s && p.prevS >= g.s - 30;
    });
  }
  /** whether the sat-nav is leading to the contract's next station (not a fuel stop or repair bay) */
  private jobBound() { return !!G.job && !this.fuelTarget && !this.repairTarget?.bay; }
  /** the station the contract needs next */
  jobStation(): Station | null { return G.job ? this.net.byId[G.job.stage === 'pickup' ? G.job.from : G.job.to] : null; }
  /** the rig is still waiting at a station gate it has just been put on, so a comparison may leave by any departure */
  private atGate(): Station | null {
    const p = this.player, st = p.seg.depStation;
    return st && this.pstate === 'drive' && p.s <= 160 && Math.abs(p.v) < 1 ? st : null;
  }

  /**
   * Route comparison for the contract: the fastest legal route to its next station and the fastest that avoids that
   * route's main road, each with its legal arrival against the deadline (`eta` and `deadline` are contract-clock
   * seconds). From a station gate the routes may leave by any departure. Null without a contract.
   */
  routeComparison(): RouteComparison | null {
    const job = G.job, st = this.jobStation();
    if (!job || !st || G.mode !== 'drive' || !this.player) return null;
    const p = this.player, gate = this.atGate();
    const starts = gate ? gate.dep.map((seg) => ({ seg, s: 150 })) : [{ seg: p.seg, s: p.s }];
    const found = this.net.compareRoutes(starts, this.net.stationGoals(st));
    const options = found.map((o, i) => {
      // keep to this route by avoiding the roads only the other one drives
      const other = found[1 - i], avoid = new Set(other ? other.roads.filter((rd) => !o.roads.includes(rd)) : []);
      return { ...o, eta: job.elapsed + o.route.cost + START_STOP_TIME, avoid };
    });
    return { deadline: job.target, elapsed: job.elapsed, picked: this.pickedOption(options), options };
  }
  /**
   * Which compared option the picked route is: the one with its name, or, once the roads it was told apart by are behind
   * the rig (past a pass-through station the remaining route is named afresh), the first option that keeps off every road
   * the choice avoids. -1 with no choice, or when no option keeps to it.
   */
  private pickedOption(options: ComparedRoute[]): number {
    const choice = this.routeChoice;
    if (!choice) return -1;
    const byName = options.findIndex((o) => o.name === choice.name);
    return byName >= 0 ? byName : options.findIndex((o) => o.roads.every((rd) => !choice.avoid.has(rd)));
  }
  /** follow option i of the route comparison until arrival, completion or cancellation */
  pickRoute(i: number) {
    const o = this.routeComparison()?.options[i];
    if (!o) return;
    this.routeChoice = { name: o.name, avoid: o.avoid }; this.waypoint = null;
    this.leaveGateBy(o.start.seg);
    this.computeRoute(false);
  }
  /**
   * Forget a route picked from the comparison, without rerouting. Every way a choice ends goes through here: a new
   * contract or stage, delivery, a waypoint, a cancelled choice, or a picked route that is no longer possible.
   */
  private dropRouteChoice() { this.routeChoice = null; }
  /** cancel a picked route: the sat-nav goes back to the fastest route */
  clearRouteChoice() {
    if (!this.routeChoice) return;
    this.dropRouteChoice();
    this.reroute();
  }
  /** still at the gate: move the rig to the departure a picked route leaves by */
  private leaveGateBy(seg: Seg) {
    const gate = this.atGate(), st = this.jobStation();
    if (gate && st && seg !== this.player.seg && gate.dep.includes(seg)) this.depart({ ...gate, dep: [seg] }, st.id, !G.braking);
  }

  /** Reconsider congestion at most every five seconds, never while committed to a slip lane. */
  private refreshNavigation(dt: number) {
    this.navigationT -= dt;
    if (this.navigationT > 0 || this.pstate !== 'drive' || this.player.state === 'crashed') return;
    this.navigationT = 5;
    const p = this.player, next = p.route.find((t) => t.type === 'exit');
    if (p.pend !== null || this.armed || p.lane < 0 || p.lane >= p.seg.lanes) return;
    if (this.routeDiverted && next?.from === p.seg && next.fromS - p.s < 1800) return;
    const wasDiverted = this.routeDiverted;
    this.computeRoute(false);
    if (this.routeDiverted && !wasDiverted) toast('Traffic ahead — sat-nav has found a diversion', '#9fe9ff', 3500);
  }
  private computeCosts() {
    for (const a of this.net.stations) for (const b of this.net.stations) {
      if (a === b) continue;
      let best = { time: Infinity, distance: Infinity };
      for (const seg of a.dep) { const r = this.net.route(seg, 100, this.net.stationGoals(b)); if (r && r.cost < best.time) best = { time: r.cost, distance: r.distance }; }
      this.legalRoutes[a.id + '>' + b.id] = best;
    }
  }
  makeJobs(st: Station): Job[] {
    const rank = rankOf(G.earned);
    const first = G.deliveries === 0;
    let others: Station[] = Phaser.Utils.Array.Shuffle(this.net.stations.filter((o) => o !== st));
    if (first) others = others.sort((a, b) => (this.legalRoutes[st.id + '>' + a.id]?.time ?? 0) - (this.legalRoutes[st.id + '>' + b.id]?.time ?? 0));
    const jobs: Job[] = [];
    for (let i = 0; i < 3; i++) {
      const remote = !first && i === 2 && Math.random() < 0.65;
      let from = st, to = others[i % others.length];
      if (remote) { from = others[0]; to = pick(this.net.stations.filter((o) => o !== from)); }
      let cls = first ? 0 : Math.min(3, Math.floor(Math.random() * (rank + 2)));
      if (i === 0) cls = Math.min(cls, rank);
      const trip = this.legalRoutes[from.id + '>' + to.id], leg = remote ? this.legalRoutes[st.id + '>' + from.id] : { time: 0, distance: 0 };
      const dist = trip.distance + leg.distance;
      const rule = !remote && this.net.corridor(from.id, to.id) ? CORRIDOR_DEADLINE : DEADLINE;
      const target = (trip.time + leg.time + rule.startStop * (remote ? 2 : 1)) * rule.slack + rule.grace;
      const pay = Math.round(((80 + (dist / 1000) * 15) * CLASSES[cls].mult * (remote ? 1.2 : 1)) / 5) * 5;
      jobs.push({
        id: `${from.id}-${to.id}`, cargo: pick(CARGO[from.id]), from: from.id, to: to.id, cls, pay, dist,
        stage: from === st ? 'deliver' : 'pickup', target, elapsed: 0,
        locked: CLASSES[cls].rank > rank, remote,
      });
    }
    return jobs;
  }
  acceptJob(job: Job) {
    G.job = job;
    this.dropRouteChoice();
    G.mode = 'drive';
    const tesana = (window as any).Tesana;
    tesana?.gameplay?.levelStart({ levelId: job.id, levelIndex: G.deliveries });
    this.refreshPlayerVis();
    const target = job.stage === 'pickup' ? job.from : job.to;
    this.depart(this.station!, target);
    if (job.stage === 'pickup') toast(`Head to ${this.net.byId[job.from].name} to collect the load`, '#9fe9ff', 4000);
    else toast(`Loaded ${job.cargo} — deliver to ${this.net.byId[job.to].name}`, '#9fe9ff', 4000);
    hint('start', 'Pick a speed (1–5) at the bottom of the screen, or press a number key, to pull away.');
  }
  depart(st: Station, targetId: string, auto = false) {
    const goals = this.net.stationGoals(this.net.byId[targetId]);
    // with a waypoint set, leave by the gate that is fastest through it (if any gate reaches it); otherwise keep to a picked route
    const via = this.waypoint?.via, choice = via ? undefined : this.routeChoice?.avoid;
    const cost = (seg: Seg, thru: boolean, avoid?: ReadonlySet<string>) => (thru ? this.net.routeVia(seg, 150, via!, goals) : this.net.route(seg, 150, goals, 0, false, avoid))?.cost ?? Infinity;
    /** the cheapest departure, and its cost (the first departure, at Infinity, when none reaches the goal) */
    const cheapest = (thru: boolean, avoid?: ReadonlySet<string>) => {
      let best = st.dep[0], bc = Infinity;
      for (const seg of st.dep) { const c = cost(seg, thru, avoid); if (c < bc) { bc = c; best = seg; } }
      return { best, bc };
    };
    const thru = !!via && st.dep.some((seg) => cost(seg, true) < Infinity);
    const picked = cheapest(thru, choice);
    // a picked route that cannot leave from here gives way to the fastest departure
    const best = choice && picked.bc === Infinity ? cheapest(false).best : picked.best;
    const p = this.player;
    // only remove ships the rig would be dropped onto; the rest of the dock traffic stays and the player joins the queue
    const lane = best.lanes - 1, lat = best.laneLat(lane);
    for (const v of this.traffic.vs) if (!v.isPlayer && v.seg === best && Math.abs(v.lat - lat) < LW * 0.9 && v.s > 150 - p.totLen - 30 && v.s - v.totLen < 150 + 30) v.dead = true;
    p.seg = best; p.s = 150; p.lane = best.lanes - 1; p.lat = best.laneLat(p.lane); p.v = 0; p.pend = null; p.sig = 0; p.state = 'drive';
    p.resetTrail(); p.prevSeg = best; p.prevS = 150; p.enterS = 150;
    this.pstate = 'drive';
    G.braking = !auto; G.speedSet = auto ? 3 : 0; this.autoHold = false;
    this.camH = best.path.at(150).h;
    this.station = null;
    this.computeRoute(false);
  }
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
  /** called when the rig has come to rest in a lay-by; returns true if anyone got on */
  private boardPassengers(lb: Layby): boolean {
    const seats = PAX_MAX - G.pax;
    if (lb.waiting <= 0) { if (G.pax > 0) toast(`Nobody waiting here. ${G.pax} aboard for ${this.nextStationName()}.`, '#9fe9ff', 3500); return false; }
    if (seats <= 0) { toast(`Cab is full — ${PAX_MAX} passengers aboard. Drop them at ${this.nextStationName()} first.`, '#ffd27a', 4000); return false; }
    const n = Math.min(seats, lb.waiting);
    lb.waiting -= n; G.pax += n; if (!G.paxFrom) G.paxFrom = lb.name;
    if (lb.waiting === 0) lb.refillT = 120 + Math.random() * 120;
    this.drawPax(lb);
    sfx.chime();
    toast(`${n} passenger${n > 1 ? 's' : ''} climbed aboard (${G.pax}/${PAX_MAX}). They want the next station: ${this.nextStationName()}. ${money(PAX_PAY)} each on arrival.`, '#7ff0c0', 5000);
    hint('pax', `Hitch-hikers wait at lay-bys. Pull in, let them board, and every one of them pays ${money(PAX_PAY)} when you dock at the next station. Up to ${PAX_MAX} per trip.`);
    return true;
  }
  /** pay out everyone aboard; runs once per docking */
  private dropPassengers(st: Station) {
    const n = G.pax; if (n <= 0) return;
    const fare = n * PAX_PAY;
    G.pax = 0; G.paxFrom = '';
    G.money += fare; G.earned += fare; save();
    sfx.coin();
    toast(`${n} passenger${n > 1 ? 's' : ''} dropped off at ${st.name} — fares paid: +${money(fare)}`, '#7ff0c0', 5000);
  }
  /** the station the rig will reach next, following the planned route or the road straight ahead */
  nextStationName(): string {
    const p = this.player;
    let seg: Seg | null = p.seg;
    for (let i = 0; i < 24 && seg; i++) {
      if (seg.arrStation) return seg.arrStation.name;
      const cur: Seg = seg;
      const t: Trans | null = p.route.find((r) => r.from === cur) ?? cur.endT;
      seg = t ? t.to : null;
    }
    return 'the next station';
  }
  private onDocked() {
    const st = this.net.stations.find((s) => s.arr.includes(this.player.seg))!;
    this.station = st;
    this.pstate = 'docked';
    this.favours.onDocked(st);
    G.braking = true; G.speedSet = 0;
    sfx.dock();
    this.dropPassengers(st);
    const job = G.job;
    const tesana = (window as any).Tesana;
    if (job && job.stage === 'deliver' && job.to === st.id) {
      const bonus = job.elapsed <= job.target ? Math.round(job.pay * 0.2) : 0;
      const total = job.pay + bonus;
      const oldRank = rankOf(G.earned);
      G.money += total; G.earned += total; G.deliveries++;
      tesana?.gameplay?.levelComplete({ levelId: job.id });
      G.job = null;
      this.dropRouteChoice();
      this.fuelTarget = null;
      this.computeRoute(false);
      this.refreshPlayerVis();
      sfx.chime(); setTimeout(() => sfx.coin(), 450);
      const newRank = rankOf(G.earned);
      save();
      G.mode = 'board';
      bus.emit('board', st, this.makeJobs(st), { cargo: job.cargo, pay: job.pay, bonus, rankUp: newRank > oldRank ? RANKS[newRank].name : null });
      return;
    }
    if (job && job.stage === 'pickup' && job.from === st.id) {
      job.stage = 'deliver';
      this.dropRouteChoice();
      tesana?.gameplay?.checkpoint({ levelId: job.id, name: 'pickup' });
      this.refreshPlayerVis();
      toast(`Loaded ${job.cargo}! Now deliver to ${this.net.byId[job.to].name}`, '#7ff0c0', 4500);
      sfx.coin();
      this.after(1.8, () => this.depart(st, job.to, true));
      return;
    }
    if (job) {
      const tgt = job.stage === 'pickup' ? job.from : job.to;
      toast(`Passing through ${st.name} — waiting for dock clearance, then on to ${this.net.byId[tgt].name}`, '#9fe9ff', 3500);
      this.after(PASS_THROUGH_DWELL, () => this.depart(st, tgt, true));
      return;
    }
    G.mode = 'board';
    bus.emit('board', st, this.makeJobs(st), null);
  }
  openFirstBoard() {
    G.mode = 'board';
    bus.emit('board', this.station!, this.makeJobs(this.station!), null);
  }

  // ----------------------------------------------------------- police
  private pullOver(reason: 'speed' | 'red') {
    const p = this.player;
    const rank = rankOf(G.earned);
    const warning = !G.warned;
    G.warned = true;
    const fine = warning ? 0 : reason === 'red' ? 150 + rank * 25 : 100 + rank * 25;
    G.money = Math.max(0, G.money - fine); G.fines += fine;
    save();
    this.pstate = 'pulled';
    this.holdT = warning ? 4 : 7;
    this.policeCool = 30;
    p.state = 'held';
    if (p.lane < p.seg.lanes && p.lane >= 0) this.traffic.ask(p, p.seg.lanes, true);
    sfx.siren();
    (window as any).Tesana?.track?.('police_stop', { reason, fine });
    bus.emit('police', reason === 'red' ? 'Ran a red light' : 'Speeding', fine);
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
  /** run fn after sec seconds of gameplay time (frozen while paused, unlike setTimeout) */
  after(sec: number, fn: () => void) { this.pending.push({ t: sec, fn }); }

  override update(_t: number, dms: number) {
    if (G.paused) return;
    const dt = Math.min(0.05, dms / 1000);
    for (const q of this.pending) q.t -= dt;
    const due = this.pending.filter((q) => q.t <= 0);
    if (due.length) { this.pending = this.pending.filter((q) => q.t > 0); for (const q of due) q.fn(); }
    this.clk += dt;
    this.blink += dt;
    this.upcomingT -= dt;
    const p = this.player;
    const prevS = p.s, prevSeg = p.seg;
    const cam = this.cameras.main;
    this.traffic.view = { x: cam.midPoint.x, y: cam.midPoint.y, r: Math.hypot(cam.width, cam.height) / 2 / this.zoomCur + 150 };
    // fixed 50 Hz traffic steps, at most two per frame, so a slow frame cannot double the simulation cost; the rest
    // of the time is carried over (capped at one step, so a long stall never turns into a burst). A frame that
    // owes less than a step still simulates what it owes, so the rig never stands still for a frame at 60 fps.
    this.acc += dt;
    let n = 0;
    while (this.acc >= STEP && n < 2) { this.traffic.update(STEP); this.acc -= STEP; n++; }
    if (n === 0 && this.acc > 0) { this.traffic.update(this.acc); this.acc = 0; }
    if (this.acc > STEP) this.acc = STEP;
    if (G.job && G.mode === 'drive' && p.state !== 'crashed') G.job.elapsed += dt;
    for (const lb of this.net.laybys) if (lb.refillT > 0) { lb.refillT -= dt; if (lb.refillT <= 0) { lb.waiting = 1 + Math.floor(Math.random() * 3); this.drawPax(lb); } }
    this.inc.update(dt, G.mode === 'drive' && this.pstate !== 'docked');
    this.playerLogic(dt, prevS, prevSeg);
    this.updateCamera(dt);
    this.updateZone(dt);
    this.setPieces.update(dt, cam.midPoint.x, cam.midPoint.y, Math.hypot(cam.width, cam.height) / 2 / this.zoomCur, this.zone.id, G.mode === 'drive');
    this.updateVisuals(dt);
    const viewR = Math.hypot(cam.width, cam.height) / 2 / this.zoomCur;
    this.inc.draw(this.incG, this.glow, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    this.works.draw(this.incG, this.glow, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    this.decoG.clear(); this.landG.clear();
    this.outposts.update(this.decoG, this.fxTop, this.glowTop, this.net, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    this.landmarks.update(this.landG, this.fxTop, this.glowTop, this.clk, cam.midPoint.x, cam.midPoint.y, viewR);
    this.favours.update(dt, G.mode === 'drive' && this.pstate !== 'docked' && p.state !== 'crashed');
    this.favours.draw(this.fxTop, this.glowTop, this.clk);
    this.updateEscort(dt);
    // everything that draws glows has run: park the images that went unused this frame
    for (const gl of this.glow) gl.end();
    this.glowTop.end();
    this.drawGuide();
    this.drawSignals();
    this.updateMap(dt);
    sfx.engine(p.v, p.braking);
    sfx.tick(dt, p.sig !== 0 && G.mode === 'drive');
  }

  private playerLogic(dt: number, prevS: number, prevSeg: Seg) {
    const p = this.player, seg = p.seg;
    if (G.mode !== 'drive') return;
    if (this.reachedWaypoint(prevS, prevSeg)) {
      this.clearWaypoint();
      toast('Waypoint reached', '#9fe9ff', 1800);
      sfx.chime();
    }
    this.refreshNavigation(dt);
    // fuel use
    const ds = p.seg === prevSeg ? Math.max(0, p.s - prevS) : p.v * dt;
    if (G.fuel > 0) {
      G.fuel = Math.max(0, G.fuel - (ds / 95000) * (1 + 0.12 * p.trailers.length) / tankMult());
      if (G.fuel <= 0) this.onFuelOut();
    }
    // a tank that ran dry off the motorway (slip road, services, lay-by) strands the rig as soon as it is back in a running lane
    if (G.fuel <= 0 && this.pstate === 'drive' && p.state !== 'crashed' && !this.inc.playerIncident()) this.strand();
    if (G.fuel < 0.3 && !this.fuelTarget && !seg.svc && seg.kind !== 'services' && !(seg.kind === 'ramp' && seg.endT?.to.svc) && this.clk - this.lastLowWarn > 6) {
      this.lastLowWarn = this.clk;
      let best: Services | null = null, bc = Infinity;
      const side = p.lane >= seg.lanes ? 1 : p.lane < 0 ? -1 : 0;
      const after = G.job ? this.net.stationGoals(this.net.byId[G.job.stage === 'pickup' ? G.job.from : G.job.to]) : null;
      for (const sv of this.net.services) {
        const r = this.net.route(seg, p.s, [{ seg: sv.seg, s: sv.pumpS }], side);
        if (!r) continue;
        let c = r.cost * 1.5;
        if (after) { const r2 = this.net.route(sv.seg, sv.pumpS, after); c += r2 ? r2.cost : 1e6; }
        if (c < bc) { bc = c; best = sv; }
      }
      if (best) {
        this.fuelTarget = best;
        this.computeRoute(false);
        toast(`Fuel getting low — sat-nav is guiding you to ${best.name}`, '#9fe9ff', 4500);
        hint('fuel', 'Low fuel: follow the blue fuel signs. Move into the exit lane when the sat-nav says, and your rig will pull up at a free pump by itself.');
        sfx.warn();
      }
    }
    // services: refuel at the pump
    if (seg.svc && p.pump >= 0 && !p.pumpDone && p.v < 3 && p.s > seg.svc.pumpS - 20 && this.pstate === 'drive') {
      this.pstate = 'fuel'; this.fuelSpend = 0;
      toast('Refuelling…', '#9fe9ff', 2000);
    }
    if (this.pstate === 'fuel') {
      const add = Math.min(1 - G.fuel, dt * 0.2);
      G.fuel += add;
      const cost = add * 100 * FUEL_PRICE * tankMult();
      this.fuelSpend += cost;
      G.money = Math.max(0, G.money - cost);
      if (Math.random() < dt * 4) sfx.fuel();
      if (G.fuel >= 0.999) {
        G.fuel = 1; p.pumpDone = true; this.pstate = 'drive';
        toast(`Tank full — paid ${money(this.fuelSpend)}. Off you go!`, '#7ff0c0', 3500);
        sfx.coin();
        (window as any).Tesana?.gameplay?.checkpoint({ levelId: G.job ? G.job.id : 'free-roam', name: 'fuel' });
        this.fuelTarget = null;
        save();
        this.computeRoute(false);
      }
    }
    // repair bay: pull up for a quote
    if (seg.bay && !this.bayDone && this.pstate === 'drive' && p.v < 3 && p.s > seg.bay.stopS - 20) this.openQuote(seg.bay.facility);
    // docking
    const dS = this.dockS.get(seg);
    if (dS !== undefined && this.pstate === 'drive' && p.s > dS - 1300) {
      this.pstate = 'docking';
      toast(`Docking at ${seg.arrStation!.name}…`, '#9fe9ff', 2500);
    }
    if (this.pstate === 'docking' && dS !== undefined && p.v < 4 && p.s > dS - 40 && p.state !== 'crashed') this.onDocked();
    // armed exit: move over as soon as the exit lane opens
    if (this.armed) {
      const a = this.armed, n = seg.lanes;
      const edge = a.side > 0 ? n - 1 : 0;
      if (!seg.aux.includes(a) || p.s > a.s1 - 60) this.armed = null;
      else if (p.pend === null && p.s >= a.s0 + 5) {
        if (p.lane === edge) { this.traffic.ask(p, a.side > 0 ? n : -1, true); this.armed = null; }
        else if (p.lane >= 0 && p.lane < n) this.traffic.ask(p, p.lane + a.side, true);
      }
    }
    // lay-by & merging back
    if (seg.kind === 'motorway' && (p.lane >= seg.lanes || p.lane < 0) && Math.abs(p.lat - p.targetLat()) < 2) {
      const side = p.lane < 0 ? -1 : 1;
      const z = seg.auxAt(p.s, side);
      if (z && z.type === 'layby' && this.pstate === 'drive' && !this.leavingLayby) {
        this.pstate = 'park';
        this.laybySlot = z.slots!.find((sl) => !sl.occ && sl.s > p.s + 40) ?? null;
        if (this.laybySlot) this.laybySlot.occ = p;
        toast('Pulling into the lay-by', '#9fe9ff', 1800);
        // a slip road can join the last stretch before a gate (Kestrel Link), so a rig already slowing to dock still merges
      } else if ((this.pstate === 'drive' || this.pstate === 'docking') && !(z && z.type === 'exit') && p.pend === null) {
        this.traffic.ask(p, side > 0 ? seg.lanes - 1 : 0, true);
        if (Math.random() < 0.02) hint('auto-merge', 'Your rig merges back into traffic automatically when a gap opens.');
      }
    } else if (p.lane < seg.lanes && p.lane >= 0) this.leavingLayby = false;
    if (this.pstate === 'park' && p.v < 3 && this.extraGap(p) < 30) {
      this.pstate = 'parked'; G.braking = true; G.speedSet = 0;
      const lb = this.net.laybys.find((l) => l.seg === seg && p.s >= l.aux.s0 - 20 && p.s <= l.aux.s1 + 20);
      if (!lb || !this.boardPassengers(lb)) toast('Taking a break. Pick a speed when you are ready to pull out.', '#9fe9ff', 4000);
    }
    // police hold
    if (this.pstate === 'pulled') {
      if (p.v < 3) this.holdT -= dt;
      if (this.holdT <= 0) {
        this.pstate = 'drive'; p.state = 'drive';
        if (G.speedSet === 0) G.speedSet = 3;
        G.braking = false;
        toast('Drive safely! Merging back into traffic.', '#7ff0c0', 3000);
      }
    }
    this.policeCool -= dt;
    // speed enforcement
    this.limit = seg.limitAt(p.s);
    const over = seg.kind === 'motorway' && p.v > SPEEDS[this.limit] * cabSpeed() + 24 && p.lane < seg.lanes && p.lane >= 0;
    this.overT = over ? this.overT + dt : 0;
    this.overWarnT -= dt;
    if (over && this.overWarnT <= 0 && this.overT > 0.8) {
      this.overWarnT = 25;
      toast(`Speed limit here is ${this.limit} — police patrol these roads`, '#ffd27a', 3200);
    }
    if (this.policeCool <= 0 && this.pstate === 'drive' && over) {
      const nearCam = this.net.cameras.some((c) => c.seg === seg && Math.abs(c.s - p.s) < 260);
      const nearCop = this.traffic.vs.some((o) => o.type === 'police' && Math.hypot(o.x - p.x, o.y - p.y) < 650);
      if ((nearCam && this.overT > 0.3) || (nearCop && this.overT > 1.2)) this.pullOver('speed');
    }
    // red lights
    this.redAhead = false;
    for (const st of seg.stops) {
      const state = st.sig.state(st.group);
      if (seg === prevSeg && prevS < st.s && p.s >= st.s && state === 'R' && this.pstate === 'drive' && this.policeCool <= 0) this.pullOver('red');
      const d = st.s - p.s;
      if (d > 0 && d < 850 && state !== 'G' && !G.braking) this.redAhead = true;
      if (this.autoHold && state === 'G' && d > -5 && d < 1000) {
        this.autoHold = false; G.braking = false; if (G.speedSet === 0) G.speedSet = 3;
        toast('Green light — off you go', '#7ff0c0', 1600);
      }
      if (G.braking && !this.autoHold && d > 0 && d < 1000 && state !== 'G') this.autoHold = true;
    }
    if (this.redAhead) hint('red', 'Traffic lights ahead! Press B (or the brake button) and your rig stops at the line, then sets off again on green.');
    // incident awareness
    this.hazardMsg = '';
    if (seg.kind === 'motorway' && p.state !== 'crashed') {
      const hz = this.inc.hazardAhead(seg, p.s);
      if (hz?.inc.kind === 'roadworks') {
        const site = hz.inc;
        if (p.lane >= 0 && p.lane < seg.lanes && this.inc.laneBlockedAhead(seg, p.lane, p.s, 2200)) this.hazardMsg = `🚧 Your lane closes ahead — press ${site.dir < 0 ? 'A to move left' : 'D to move right'}`;
        else this.hazardMsg = `🚧 Roadworks — ${site.sign}`;
        hint('roadworks', 'Roadworks ahead: barriers close some lanes. The sat-nav and the road markings show which stay open. Move over early; if your lane is still shut at the barrier your rig stops there until you change lane.');
      } else if (hz) {
        const what = hz.inc.kind === 'accident' ? 'Accident' : 'Breakdown';
        if (p.lane >= 0 && p.lane < seg.lanes && this.inc.laneBlockedAhead(seg, p.lane, p.s, 2000)) this.hazardMsg = `⚠ ${what} ahead — press A or D to move over`;
        else if (this.inc.inSlowZone(seg, p.s)) this.hazardMsg = '👮 Police are directing traffic — keep it slow';
        else if (hz.d < 1800) this.hazardMsg = `⚠ ${what} ahead — a lane is coned off`;
        if (hz.d < 2200) hint('incident', 'Police have coned off a lane ahead. Watch the sat-nav — it shows which lanes are open. Press A or D to change lane; your rig slows down past the scene.');
      } else if (this.traffic.dropping(seg, p.lane, p.s) && p.pend === null) {
        this.hazardMsg = '⚠ Lane ends ahead — press A to move left';
        hint('lanedrop', 'The road narrows ahead and your lane ends. Press A to move left; if you leave it late your rig slides across by itself at the taper.');
      }
    }
    if (!this.hazardMsg) this.hazardMsg = this.favours.prompt();
    // nav info
    this.routeRedraw -= dt;
    if (this.routeRedraw <= 0) { this.routeRedraw = 1; this.drawRoute(); }
    this.nav = this.computeNav();
  }

  private computeNav(): NavInfo {
    const p = this.player, seg = p.seg;
    const lanesAll: boolean[] | null = seg.kind === 'motorway' ? Array.from({ length: seg.lanes }, (_, i) => !this.traffic.dropping(seg, i, p.s) && !this.traffic.deadLane(seg, i, p.s) && !this.traffic.laneClosed(seg, i, p.s)) : null;
    if (!p.goal) return { title: 'Free roam', sub: 'Dock at any station for new jobs', dist: 0, arrow: 0, lanes: lanesAll, aux: 0, remain: 0 };
    if (this.pstate === 'fuel') return { title: 'Refuelling', sub: 'Filling the tank…', dist: 0, arrow: 'fuel', lanes: null, aux: 0, remain: 0 };
    if (this.pstate === 'repair') return { title: 'Repair bay', sub: 'Read the quote', dist: 0, arrow: 'fuel', lanes: null, aux: 0, remain: 0 };
    if (seg.bay && !this.bayDone) return { title: 'Repair bay', sub: 'Pull up for a quote', dist: Math.max(0, seg.bay.stopS - p.s), arrow: 'fuel', lanes: null, aux: 0, remain: 0 };
    let d = 0, ss = p.s, next: Trans | null = null, total = 0;
    for (const t of p.route) {
      const leg = t.fromS - ss;
      if (!next) d += leg;
      total += leg;
      if (!next && (t.type === 'exit' || t.kind === 'dock')) next = t;
      ss = t.toS;
    }
    total += p.goal.s - ss;
    this.remain = total;
    const destName = this.fuelTarget ? this.fuelTarget.name : G.job ? this.net.byId[G.job.stage === 'pickup' ? G.job.from : G.job.to].name : '';
    const hz = seg.kind === 'motorway' && p.state !== 'crashed' ? this.inc.hazardAhead(seg, p.s) : null;
    if (hz && hz.d < 2200 && (!next || d > hz.d + 500)) {
      const open = Array.from({ length: seg.lanes }, (_, i) => !hz.lanes.includes(i));
      if (hz.inc.kind === 'roadworks') return { title: 'Roadworks ahead', sub: hz.inc.sign, dist: hz.d, arrow: 'warn', lanes: open, aux: 0, remain: total };
      return { title: hz.inc.kind === 'accident' ? 'Accident ahead' : 'Breakdown ahead', sub: 'Police cordon — use an open lane', dist: hz.d, arrow: 'warn', lanes: open, aux: 0, remain: total };
    }
    if (!next) {
      if (seg.kind === 'ramp' && seg.endT?.type === 'merge') return { title: `Merge onto ${seg.endT.to.name}`, sub: 'Your rig finds a gap by itself', dist: seg.len - p.s, arrow: 0, lanes: null, aux: 0, remain: total };
      if (seg.svc || (seg.kind === 'ramp' && seg.endT?.to.svc)) {
        const sub = seg.svc ? 'Queue if the pumps are busy' : seg.endT!.to.svc!.bay ? 'Fuel stop · press D for the repair bay' : 'Fuel stop';
        return { title: 'Pull up at a free pump', sub, dist: total, arrow: 'fuel', lanes: null, aux: 0, remain: total };
      }
      return { title: this.fuelTarget ? destName : `Dock at ${destName}`, sub: 'Stay on this road', dist: total, arrow: 'dock', lanes: lanesAll, aux: 0, remain: total };
    }
    if (next.kind === 'dock') return { title: `Dock at ${next.label}`, sub: 'Change roads here — your rig carries on by itself', dist: d, arrow: 'dock', lanes: lanesAll, aux: 0, remain: total };
    const side = next.side;
    let title = '';
    if (next.svc) title = `Fuel stop: ${next.svc.name}`;
    else if (next.kind === 'uturn') title = `Turn back to ${next.label}`;
    else title = `${next.label}`;
    const sub = next.kind === 'uturn' ? 'Exit right, loop over the road' : `${this.routeDiverted ? 'Diversion · ' : ''}Exit ${side > 0 ? 'right' : 'left'}`;
    let lanes = lanesAll, aux = 0;
    if (next.from === seg && lanes) {
      if (d < 3200) lanes = lanes.map((_, i) => (side > 0 ? i === seg.lanes - 1 : i === 0));
      if (p.s > next.aux!.s0 - 250) aux = side;
    }
    if (seg.kind === 'ramp' && next.from !== seg) return { title: `Merge, then ${sub.toLowerCase()}`, sub: title, dist: d, arrow: 0, lanes: null, aux: 0, remain: total };
    return { title, sub, dist: d, arrow: next.kind === 'uturn' ? 'U' : side > 0 ? 45 : -45, lanes, aux, remain: total };
  }

  private updateCamera(dt: number) {
    const cam = this.cameras.main, p = this.player;
    const ph = p.seg.path.at(p.s).h;
    this.camH += angDiff(this.camH, ph) * Math.min(1, dt * 2.2);
    const incident = this.inc.playerIncident();
    // playerIncident() includes the seven-second clear phase: restore as soon as the rig is released.
    const overviewActive = p.state === 'crashed' && incident?.phase !== 'clear';
    this.cameraOverview = advanceCameraOverview(this.cameraOverview, overviewActive, dt);
    if (overviewActive && incident) {
      // Casualties can coast into the next section before stopping. Each s is local to its own segment,
      // so build the envelope in world space without borrowing incident.front/rear (measured from incident.seg).
      const casualties = [p, ...incident.cas.filter((v) => !v.dead && v !== p)];
      this.incidentCameraPoints = [];
      for (const v of casualties) {
        const halfWidth = v.seg.lanes * LW / 2 + LW;
        this.incidentCameraPoints.push({ x: v.x, y: v.y }, v.back(v.totLen));
        // Crews park up to 110 ahead; cones start 430 behind. Include another 420 for the forming queue.
        for (const s of [v.s + 170, v.s - v.totLen - 850]) for (const lat of [-halfWidth, halfWidth])
          this.incidentCameraPoints.push(v.seg.path.at(s, lat));
      }
    } else if (this.cameraOverview < 0.001) this.incidentCameraPoints = [];
    const input = { width: cam.width, height: cam.height, speed: p.v, heading: this.camH, front: p,
      rigCenter: p.back(p.totLen / 2), rigLength: p.totLen, currentZoom: this.zoomCur,
      overview: this.cameraOverview, scenePoints: this.incidentCameraPoints };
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
    const units: { x: number; y: number; a: number; L: number }[] = [{ x: (fr.x + cr.x) / 2, y: (fr.y + cr.y) / 2, a: ang, L: v.cab }];
    let d = v.cab + HITCH;
    for (const t of v.trailers) {
      const F = v.back(d), R = v.back(d + t);
      units.push({ x: (F.x + R.x) / 2, y: (F.y + R.y) / 2, a: Math.atan2(F.y - R.y, F.x - R.x), L: t });
      d += t + HITCH;
    }
    let lvl = 0, back = 0;
    units.forEach((u, i) => {
      const im = vis.units[i], sh = vis.shadows[i];
      const dk = deck(back + u.L / 2);
      back += u.L + HITCH;
      lvl = dk.lvl;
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
  private updateVisuals(dt: number) {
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
      const vis = v.gfx as Vis;
      const { units, lvl } = this.placeVis(v, vis);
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
      if (v.type === 'police') {
        const b = Math.floor(this.clk * 5 + v.id) % 2;
        gl.dot(c0.x, c0.y, v.siren ? 5 : 6, b ? 0xff3344 : 0x3366ff, v.siren ? 0.9 : 0.45);
        if (v.siren) gl.soft(c0.x, c0.y, 18, b ? 0xff3344 : 0x3366ff, 0.35);
      } else if (v.siren || v.type === 'tow') {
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
    const t = p.route.find((x) => x.type === 'exit');
    if (t) {
      const q = t.from.path.at(t.fromS);
      this.mapMarker.lineStyle(70, 0xffffff, 0.6 + 0.4 * Math.sin(this.clk * 6));
      this.mapMarker.strokeCircle(q.x, q.y, 260);
    }
  }
}
