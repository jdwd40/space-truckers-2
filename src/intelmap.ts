import type Phaser from 'phaser';
import type { SectorMapScene } from './sectormap';
import type { Picked } from './mapinspect';
import { FONT } from './render';
import { sfx } from './audio';
import { MARKER_PX, NEXT_SIGHTING_KEY, markerAt, markers, matches, shipCard, sightingCard } from './intelview';
import { SIGHTING, freshness, type Sighting } from './sim/sightings';

/**
 * An on-duty officer's sightings on the sector map (#65): numbered markers, a card for each (go there, pin, dismiss), and
 * the card that compares the last ship checked with them. Off duty there are no sightings, and nothing here shows.
 */
export class IntelMap {
  /** the sighting on the card, or the one the checked ship is beside */
  private on: number | null = null;
  private numbers: Phaser.GameObjects.Text[] = [];
  /** a layer of its own, over the road names */
  private g: Phaser.GameObjects.Graphics;

  constructor(private map: SectorMapScene) {
    this.g = map.add.graphics(); map.mapLayer.add(this.g);
    map.overlays.push((_g, _v, px) => this.draw(this.g.clear(), px));
    map.inspector.pickers.push((at) => {
      const v = map.view, m = v && markerAt(markers(this.list, 1 / v.zoom), at.x, at.y, 1 / v.zoom);
      return m ? this.sighting(m.s.id) : null;
    });
    map.keys.push((k) => { if (k !== NEXT_SIGHTING_KEY || !this.list.length) return false; this.next(); return true; });
  }

  get list(): readonly Sighting[] { const w = this.map.world; return (w.onPatrol && w.mp?.intel?.sightings) || []; }
  private get now() { return (this.map.world.mp?.serverTick ?? 0) * 20; }
  private find(id: number | null) { return this.list.find((s) => s.id === id) ?? null; }

  /** the next sighting's card, in the order they are listed: pinned first, then the newest */
  next() {
    const l = this.list;
    if (!l.length) return;
    const showing = this.map.inspector.picked?.custom ? l.findIndex((s) => s.id === this.on) : -1;
    this.show(l[(showing + 1) % l.length].id);
  }
  /** a sighting's card, with the map moved to it */
  show(id: number) {
    const s = this.find(id), v = this.map.view;
    if (!s) return;
    if (v) { v.cx = s.x; v.cy = s.y; }
    this.map.inspector.pick(this.sighting(id));
    sfx.click();
  }
  /** the last ship checked, beside the sighting it fits best */
  compare(id: number | null = null) {
    const c = this.map.world.checked;
    if (!c) return;
    this.on = id ?? matches(c.reg, this.list)[0]?.id ?? this.list[0]?.id ?? null;
    const at = { x: this.map.world.player.x, y: this.map.world.player.y };
    this.map.inspector.pick({ at, info: null, custom: () => {
      const l = this.list, s = this.find(this.on) ?? l[0] ?? null, i = s ? l.indexOf(s) : -1;
      return { ...shipCard(c.reg, s, this.now), actions: [
        ...(l.length > 1 ? [{ label: 'Next sighting', run: () => { this.compare(l[(i + 1) % l.length].id); return false; } }] : []),
        ...(s ? [{ label: `Show sighting ${s.id}`, run: () => { this.show(s.id); return false; } }] : []),
      ] };
    } });
  }

  private sighting(id: number): Picked {
    this.on = id;
    const w = this.map.world, s0 = this.find(id)!;
    return { at: { x: s0.x, y: s0.y }, info: null, custom: () => {
      const s = this.find(id);
      if (!s || freshness(s, this.now) === 'gone') return null;
      return { ...sightingCard(s, this.now, (st) => w.net.byId[st]?.name ?? st), actions: [
        { label: 'Go there', run: () => { if (this.map.view) this.map.placeWaypoint({ x: s.x, y: s.y }, this.map.view); return false; } },
        { label: s.pinned ? 'Unpin' : 'Pin', run: () => { w.intelControl({ k: 'pin', id, on: !s.pinned }); return false; } },
        { label: 'Dismiss', run: () => { w.intelControl({ k: 'dismiss', id }); } },
        ...(w.checked ? [{ label: 'Compare', run: () => { this.compare(id); return false; } }] : []),
      ] };
    } };
  }

  private draw(g: Phaser.GameObjects.Graphics, px: number) {
    const now = this.now, ms = markers(this.list.filter((s) => freshness(s, now) !== 'gone'), px), r = MARKER_PX * px;
    const picked = this.map.inspector.picked?.custom ? this.on : null;
    ms.forEach(({ s, x, y }, i) => {
      const fresh = freshness(s, now) === 'fresh', tone = fresh ? 0xffc23c : 0xb9c3dc;
      // a report's place is rounded: the ring is how far off it may be
      if (s.source === 'report') { g.lineStyle(1.5 * px, tone, 0.8); dashes(g, s.x, s.y, SIGHTING.roundTo / 2, 24); }
      if (x !== s.x) { g.lineStyle(2 * px, tone, 1); g.lineBetween(s.x, s.y, x, y); }
      // which way it was heading
      const c = Math.cos(s.h), n = Math.sin(s.h), tip = r * 1.95, b = r * 1.1, w = r * 0.7;
      g.fillStyle(tone, 1); g.fillTriangle(x + c * tip, y + n * tip, x + c * b - n * w, y + n * b + c * w, x + c * b + n * w, y + n * b - c * w);
      // a camera's record is square and a report round; a fresh one has a whole edge and an old one a broken one
      g.fillStyle(0x0a1128, 1);
      if (s.source === 'camera') g.fillRect(x - r, y - r, 2 * r, 2 * r); else g.fillCircle(x, y, r);
      g.lineStyle(2.5 * px, tone, 1);
      if (s.source === 'camera') { if (fresh) g.strokeRect(x - r, y - r, 2 * r, 2 * r); else corners(g, x, y, r); }
      else if (fresh) g.strokeCircle(x, y, r); else dashes(g, x, y, r, 8);
      if (s.id === picked) { g.lineStyle(3 * px, 0xffffff, 1); g.strokeCircle(x, y, r * 2.2); }
      const t = (this.numbers[i] ??= this.text());
      t.setText(`${s.pinned ? '★' : ''}${s.id}`).setPosition(x, y).setScale(px * Math.min(1, (MARKER_PX * 2 - 4) / t.width)).setVisible(true);
    });
    for (let i = ms.length; i < this.numbers.length; i++) this.numbers[i].setVisible(false);
  }
  private text() {
    const t = this.map.add.text(0, 0, '', { fontFamily: FONT, fontSize: '14px', fontStyle: 'bold', color: '#ffffff' }).setOrigin(0.5).setResolution(2);
    this.map.mapLayer.add(t); return t;
  }
}

function dashes(g: Phaser.GameObjects.Graphics, x: number, y: number, r: number, n: number) {
  for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; g.beginPath(); g.arc(x, y, r, a, a + Math.PI / n); g.strokePath(); }
}
/** a square with its sides broken in the middle */
function corners(g: Phaser.GameObjects.Graphics, x: number, y: number, r: number) {
  const k = r * 0.6;
  for (const a of [-1, 1]) for (const b of [-1, 1]) { g.lineBetween(x + a * r, y + b * r, x + a * (r - k), y + b * r); g.lineBetween(x + a * r, y + b * r, x + a * r, y + b * (r - k)); }
}
