import Phaser from 'phaser';
import type { SectorMapScene } from './sectormap';
import type { RouteComparison } from './world';
import { FONT, strokeRoute } from './render';
import { dist, ROUTE_POLICIES, type RouteStart, type Station } from './network';
import { cardPlans, followPolicyOf, marginText, POLICY_LABEL, routePlans, waypointPlan, type RoutePlan, type RoutePlans } from './routeplans';

/** the route the sat-nav follows is cyan, as on the rest of the map; the other rows each have their own colour */
const FOLLOWED = 0x3ff0ff;
const OTHERS = [0xffa64d, 0xc79bff, 0x9be564, 0xff7fb0];
const hex = (c: number) => '#' + c.toString(16).padStart(6, '0');
/** contract-clock seconds as m:ss */
export const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(Math.max(0, t) % 60)).padStart(2, '0')}`;

/**
 * The route card on the sector map (#55): for the colony picked on the map, or else the contract's destination, the
 * distinct routes the policies find (fastest, shortest, avoiding congestion, safer), each with its ETA, distance,
 * docking time and margin against the deadline, and each drawn on the map in its row's colour. Tapping a row (or its
 * number key) has the sat-nav follow that row's policy; tapping the chosen row again goes back to the default routing. Planning reads public road state
 * only, and in a shared world the card is worked out on this page without pausing anything.
 */
export class RoutePanel {
  private box: Phaser.GameObjects.Container | null = null;
  private boxArea: { x0: number; y0: number; x1: number; y1: number } | null = null;
  /** what the card shows, worked out when it is built (not on every pan or zoom) */
  private plans: RoutePlans | null = null;
  private target: Station | null = null;
  /** the followed policy the card was built for: in a shared world the authority's answer arrives a moment after a tap */
  private builtPolicy: string | null = null;
  private legacy: RouteComparison | null = null;
  /** the card's rows as built, for the number keys and the evidence harness */
  rows: { plan: RoutePlan; follow: (() => void) | null }[] = [];

  constructor(private map: SectorMapScene) {
    map.layouts.push(() => this.build());
    map.blockers.push((x, y) => !!this.boxArea && x >= this.boxArea.x0 && x <= this.boxArea.x1 && y >= this.boxArea.y0 && y <= this.boxArea.y1);
    map.keys.push((k) => this.key(k));
    map.live.push(() => this.build());
    // in a shared world the authority's answer to a tap arrives a moment later: show it as soon as it does
    map.ticks.push(() => { if (this.box && map.world.routePolicy !== this.builtPolicy) this.build(); });
    // picking or closing a colony on the map changes what the card plans for
    map.inspector.changed.push(() => { if (this.planTarget() !== this.target) this.build(); });
    // every planned route the sat-nav is not following, under the followed one
    map.overlays.unshift((g, _v, px) => {
      const plans = this.plans;
      if (!plans) return;
      const followed = this.followed();
      plans.plans.forEach((p, i) => {
        if (i === followed) return;
        const o = p.option, pts = map.world.net.routePoints(o.route, o.start.seg, o.start.s, Math.max(80, px * 6));
        if (pts.length < 2) return;
        strokeRoute(g, pts, Math.max(80, px * 5), Math.max(45, px * 2.5), this.colour(i), 0.9);
      });
    });
  }

  /** the colony the card plans for: one picked on the map, else the contract's destination */
  private planTarget(): Station | null { return this.map.inspector?.picked?.colony ?? this.map.world.jobStation(); }

  /** where the plans start: the gates the contract comparison may leave by (it starts them 150 m out), else the rig */
  private starts(): RouteStart[] {
    const w = this.map.world, p = w.player;
    const gate = this.legacy?.options.map((o) => o.start) ?? [];
    const station = gate.length && gate.every((g) => g.s === 150) ? w.net.stations.find((st) => gate.every((g) => st.dep.includes(g.seg))) : undefined;
    if (station) return station.dep.map((seg) => ({ seg, s: 150 }));
    // from the road: an exit lane the rig is already in counts, as it does for the sat-nav
    return p?.seg ? [{ seg: p.seg, s: p.s, side: p.lane >= p.seg.lanes ? 1 : p.lane < 0 ? -1 : 0 }] : [];
  }

  /** the row whose policy the sat-nav follows (with or without a waypoint), or -1 for its default routing */
  private chosen(): number {
    const w = this.map.world, pol = w.routePolicy, plans = this.plans;
    if (!plans || !pol || this.target !== w.jobStation()) return -1;
    return plans.plans.findIndex((r) => r.policies.includes(pol));
  }

  /** the row the sat-nav drives: the chosen policy's row, else the row its route matches, or -1 (a waypoint, another colony, or a different route) */
  private followed(): number {
    const w = this.map.world, p = w.player, plans = this.plans;
    if (!plans || w.waypoint || !p?.goal || this.target !== w.jobStation()) return -1;
    const chosen = this.chosen();
    if (chosen >= 0) return chosen;
    const now = p.route.map((t) => t.id).join(',');
    // the sat-nav's remaining route ends each row's route: match the row whose transitions it finishes with
    return plans.plans.findIndex((r) => { const ids = r.option.route.trans.map((t) => t.id).join(','); return ids === now || ids.endsWith(',' + now) || (now === '' && ids === ''); });
  }

  private colour(i: number) { return i === this.followed() ? FOLLOWED : OTHERS[i % OTHERS.length]; }

  /** number keys follow a row while the map is open */
  private key(k: string): boolean {
    const n = Number(k);
    if (!Number.isInteger(n) || n < 1 || n > this.rows.length) return false;
    const r = this.rows[n - 1];
    if (r.follow) r.follow();
    return true;
  }

  /** rebuild the card for the current target and screen size */
  build() {
    this.box?.destroy(true); this.box = null; this.boxArea = null; this.rows = [];
    const map = this.map, w = map.world;
    const target = this.target = this.planTarget();
    this.builtPolicy = w.routePolicy;
    this.legacy = w.routeComparison();
    const job = target && target === w.jobStation() ? this.legacy : null;
    const starts = this.starts();
    // the contract's colony: the sat-nav's own comparison, so a row followed is the route the cab then shows
    const own = job ? w.routePlans() : null;
    const plans = this.plans = own ? cardPlans(own)
      : target && starts.length ? routePlans(w.net, starts, w.net.stationGoals(target), job?.elapsed ?? 0, job?.deadline ?? Infinity) : null;
    if (!plans || !target) return;
    const followedNow = this.followed(), chosenNow = this.chosen();
    // following a waypoint to the contract's colony: that route first, as the followed row
    const p = w.player;
    const via = job && w.waypoint && p?.seg ? waypointPlan(w.net, { seg: p.seg, s: p.s }, p.route, p.goal, job.elapsed, job.deadline) : null;
    // every row of the contract's own colony can be followed, by the most adaptive policy it is best for (a stable id on the wire);
    // tapping the chosen row again hands the route back to the sat-nav's default
    this.rows = plans.plans.map((plan, i) => {
      // which row is chosen is read when tapped: in a shared world the card may still show the choice before the authority's answer
      const by = followPolicyOf(plan.policies);
      const follow = !job || !by ? null : () => {
        w.followPolicy(i === this.chosen() ? null : by);
        this.build(); map.redraw();
      };
      return { plan, follow };
    });
    const viaRow = via ? { plan: via, follow: null } : null;

    const W = map.scale.width, H = map.scale.height, u = map.u, narrow = W < 640;
    const pad = 12 * u, rowH = (narrow ? 50 : 60) * u, gap = 5 * u, headH = 44 * u;
    const cw = narrow ? W - 2 * pad : Math.min(460 * u, W - 2 * pad);
    const foot = this.footText(target, job, plans);
    const footH = foot ? 34 * u : 8 * u;
    const nRows = plans.plans.length + (viaRow ? 1 : 0);
    const ch = headH + nRows * (rowH + gap) + footH;
    const x = pad, y = H - ch - (narrow ? 44 * u : pad);
    const c = this.box = map.add.container(x, y); map.chrome.add(c);
    const res = Math.min(2, window.devicePixelRatio || 1);
    const txt = (tx: number, ty: number, s: string, size: number, color: string, bold = true) =>
      map.add.text(tx, ty, s, { fontFamily: FONT, fontSize: `${Math.round(size * u)}px`, fontStyle: bold ? 'bold' : 'normal', color }).setResolution(res);
    const g = map.add.graphics();
    g.fillStyle(0x000000, 0.3); g.fillRoundedRect(3 * u, 4 * u, cw, ch, 12 * u);
    g.fillStyle(0x111a33, 0.95); g.fillRoundedRect(0, 0, cw, ch, 12 * u);
    g.lineStyle(2 * u, 0x3c5a9a, 1); g.strokeRoundedRect(0, 0, cw, ch, 12 * u);
    c.add(g);
    const back = map.add.zone(cw / 2, ch / 2, cw, ch).setInteractive();
    back.on('pointerdown', (_p: unknown, _x: unknown, _y: unknown, ev: Phaser.Types.Input.EventData) => ev?.stopPropagation?.());
    c.add(back);
    c.add(txt(14 * u, 10 * u, `ROUTES TO ${target.name.toUpperCase()}`, 14, '#ffffff'));
    if (job) c.add(txt(cw - 14 * u, 12 * u, `deadline ${clock(job.deadline)}`, 13, '#ffd23c').setOrigin(1, 0));
    const drawn = viaRow ? [viaRow, ...this.rows] : this.rows;
    drawn.forEach(({ plan, follow }, j) => {
      const isVia = plan === via, i = viaRow ? j - 1 : j;
      const ry = headH + j * (rowH + gap), on = isVia || i === followedNow, col = isVia ? 0xff4fd8 : this.colour(i);
      const rg = map.add.graphics();
      rg.fillStyle(on ? 0x1d3a5c : 0x18234a, 1); rg.fillRoundedRect(8 * u, ry, cw - 16 * u, rowH, 9 * u);
      rg.lineStyle((on ? 2.5 : 1.5) * u, on ? col : 0x2c3f73, 1); rg.strokeRoundedRect(8 * u, ry, cw - 16 * u, rowH, 9 * u);
      rg.fillStyle(col, 1); rg.fillRoundedRect(16 * u, ry + 9 * u, 6 * u, rowH - 18 * u, 3 * u);
      c.add(rg);
      const o = plan.option;
      const when = job ? `ETA ${clock(plan.eta)} · ${marginText(plan.margin)}` : `${clock(plan.time)} drive`;
      const wt = txt(cw - 18 * u, ry + 7 * u, when, narrow ? 12.5 : 13.5, job && plan.margin < 0 ? '#ff9a9a' : '#7ff0c0').setOrigin(1, 0);
      c.add(wt);
      // the merged label when it fits beside the ETA, else the row's own policy and how many more it serves
      const lead = `${follow ? `${i + 1}  ` : ''}${on || (!isVia && i === chosenNow) ? '✓ ' : ''}`, room = cw - 48 * u - wt.width - 12 * u;
      const ht = txt(30 * u, ry + 7 * u, lead + plan.label, narrow ? 13 : 14, hex(col));
      if (ht.width > room && plan.policies.length) ht.setText(lead + POLICY_LABEL[plan.policies[0]] + (plan.policies.length === ROUTE_POLICIES.length ? ' · all agree' : plan.policies.length > 1 ? ` +${plan.policies.length - 1} more` : ''));
      c.add(ht);
      const docks = [...new Set(o.passThrough)].map((st) => { const n = o.passThrough.filter((x) => x === st).length; return n > 1 ? `${st.name} ×${n}` : st.name; });
      const dock = plan.passThroughTime ? ` · docks ${docks.join(', ')} (+${Math.round(plan.passThroughTime)} s)` : '';
      const cams = `${o.cameras.length} camera${o.cameras.length === 1 ? '' : 's'}`;
      const line = narrow ? `${dist(plan.distance)} · ${o.roads.join(' › ')}${dock}` : `${dist(plan.distance)} · ${o.roads.join(' › ')} · ${cams}${dock}`;
      const sub = txt(30 * u, ry + 27 * u, line, narrow ? 11 : 12, '#b4c6ee', false);
      sub.setWordWrapWidth(cw - 50 * u).setMaxLines(narrow ? 1 : 2);
      c.add(sub);
      const zone = map.add.zone(cw / 2, ry + rowH / 2, cw - 16 * u, rowH).setInteractive({ useHandCursor: !!follow });
      zone.on('pointerdown', (_p: unknown, _x: unknown, _y: unknown, ev: Phaser.Types.Input.EventData) => { ev?.stopPropagation?.(); follow?.(); });
      c.add(zone);
    });
    if (foot) {
      const ft = txt(14 * u, ch - footH + 4 * u, foot, 11, '#9fb4e0', false);
      ft.setWordWrapWidth(cw - 28 * u).setMaxLines(2);
      c.add(ft);
    }
    this.boxArea = { x0: x, y0: y, x1: x + cw, y1: y + ch };
  }

  /** the card's foot: why rows merged, then what tapping does here */
  private footText(target: Station, job: RouteComparison | null, plans: RoutePlans): string {
    const w = this.map.world, pol = w.routePolicy;
    const how = !job ? (target === w.jobStation() ? '' : 'Planning only · hold a road on the way to set a waypoint')
      : w.waypoint ? (pol ? `Both waypoint legs follow ${POLICY_LABEL[pol]} · tap ✓ again for the default` : 'Following your waypoint · tap a route to plan both legs its way')
      : pol ? `Following ${POLICY_LABEL[pol]} · tap the ✓ route again for the default sat-nav`
      : 'Tap a route or press its number to follow it';
    return [plans.note, how].filter(Boolean).join(' · ');
  }
}
