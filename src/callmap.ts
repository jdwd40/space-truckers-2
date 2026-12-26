import type Phaser from 'phaser';
import type { SectorMapScene } from './sectormap';
import type { Picked } from './mapinspect';
import { FONT } from './render';
import { sfx } from './audio';
import { ACCEPT_KEY, CALL_KEY, HANDBACK_KEY, TAG, callCard, callList, callTags, tagAt } from './callview';
import type { CallView, DispatchRec } from './sim/dispatch';
import { pursuitCard, pursuitRow, wantedList } from './pursuitview';
import { supportFace } from './supportview';
import type { PursuitView } from './sim/pursuit';

/**
 * Dispatch calls on the sector map (#71): the list, most urgent first, a card for each with what can be done about it,
 * and a tag at each place. Only an officer on duty is sent any.
 */
export class CallMap {
  /** what the card shows: the list, or one call */
  private on: 'list' | number | null = null;
  private words: Phaser.GameObjects.Text[] = [];
  private g: Phaser.GameObjects.Graphics;

  constructor(private map: SectorMapScene) {
    this.g = map.add.graphics(); map.mapLayer.add(this.g);
    map.overlays.push((_g, _v, px) => this.draw(this.g.clear(), px));
    map.inspector.pickers.push((at) => {
      const px = map.view && 1 / map.view.zoom, t = px && tagAt(callTags(this.rec?.calls ?? [], px), at.x, at.y, px);
      return t ? this.card(t.c.id) : null;
    });
    map.keys.push((k) => this.key(k));
  }

  get rec(): DispatchRec | null { const w = this.map.world; return w.onPatrol ? w.mp?.dispatch ?? null : null; }
  private get me() { return this.map.world.mp?.you.name ?? ''; }
  /** wanted ships, for an officer (#69) */
  get wanted(): PursuitView[] { return this.map.world.onPatrol ? wantedList(this.map.world.pursuits) : []; }
  private away(v: PursuitView) { const p = this.map.world.player; return v.area ? Math.hypot(v.area.x - p.x, v.area.y - p.y) : 0; }
  private rows() { return callList(this.rec!, this.me, (c) => this.map.world.callDistance(c), this.wanted.map((v) => ({ id: v.id, label: pursuitRow(v, this.away(v)) }))); }
  private open1(r: { id: number; wanted?: true }) { if (r.wanted) this.pursuit(r.id); else this.show(r.id); }
  /** a wanted ship's card, with the map moved to where it was last seen */
  pursuit(id: number) {
    const find = () => this.wanted.find((v) => v.id === id), v0 = find(), view = this.map.view;
    if (!v0?.area) { this.list(); return; }
    if (view) { view.cx = v0.area.x; view.cy = v0.area.y; }
    this.on = null; sfx.click();
    this.map.inspector.pick(this.mine = { at: { x: v0.area.x, y: v0.area.y }, info: null, custom: () => {
      const v = find();
      return v ? { ...pursuitCard(v, this.away(v)), actions: [
        { label: 'Go there', run: () => { if (v.area && this.map.view) this.map.placeWaypoint({ x: v.area.x, y: v.area.y }, this.map.view); return false; } },
        { label: supportFace('roadblock', v.support).label.replace('\n', ': '), run: () => { const p = find(); if (p) this.map.world.askSupport('roadblock', p); return false; } },
        { label: 'All calls', run: () => { this.list(); return false; } },
      ] } : null;
    } });
  }
  private find(id: number): CallView | null { return this.rec?.calls.find((c) => c.id === id) ?? null; }
  /** what this has on the card now, or null when the card is something else's */
  private get open() { return this.map.inspector.picked?.custom && this.map.inspector.picked === this.mine ? this.on : null; }
  private mine: Picked | null = null;

  private key(k: string): boolean {
    const rec = this.rec;
    if (!rec) return false;
    if (k === CALL_KEY) { this.list(); return true; }
    const on = this.open;
    if (on === 'list' && k >= '1' && k <= '9') { const r = this.rows().rows[Number(k) - 1]; if (r) this.open1(r); return true; }
    if (typeof on !== 'number') return false;
    if (k === ACCEPT_KEY && !rec.mine && this.find(on)) { this.accept(on); return true; }
    if (k === HANDBACK_KEY && rec.mine?.id === on) { this.handBack(); return true; }
    return false;
  }
  /** accepted, the officer has somewhere to be: the map closes, and the road shows the call or why it was refused */
  private accept(id: number) { sfx.click(); this.map.world.callControl({ k: 'call', do: 'accept', id }); this.map.world.closeSectorMap(); }
  private handBack() { sfx.click(); this.map.world.callControl({ k: 'call', do: 'handback' }); }

  /** the list of calls */
  list() {
    const p = this.map.world.player;
    this.on = 'list'; sfx.click();
    this.map.inspector.pick(this.mine = { at: { x: p.x, y: p.y }, info: null, custom: () => {
      const rec = this.rec;
      if (!rec) return null;
      const l = this.rows();
      return { title: l.title, sub: l.sub, lines: [], actions: l.rows.map((r) => ({ label: r.label, wide: true, run: () => { this.open1(r); return false; } })) };
    } });
  }
  /** one call's card, with the map moved to it */
  show(id: number) {
    const c = this.find(id), v = this.map.view;
    if (!c) { this.list(); return; }
    if (v) { v.cx = c.x; v.cy = c.y; }
    sfx.click();
    this.map.inspector.pick(this.card(id));
  }
  private card(id: number): Picked {
    const c0 = this.find(id)!, keys = this.map.scale.width >= 640 && this.map.scale.height >= 500;
    this.on = id;
    return this.mine = { at: { x: c0.x, y: c0.y }, info: null, custom: () => {
      const c = this.find(id), rec = this.rec;
      if (!c || !rec) return null;
      return { ...callCard(c, rec.mine, this.me, this.map.world.callDistance(c)), actions: [
        ...(!rec.mine ? [{ label: `Accept${keys ? '  (Enter)' : ''}`, run: () => { this.accept(id); } }] : []),
        ...(rec.mine?.id === id ? [{ label: `Hand back${keys ? `  (${HANDBACK_KEY.toUpperCase()})` : ''}`, run: () => { this.handBack(); return false; } }] : []),
        { label: `All calls${keys ? `  (${CALL_KEY.toUpperCase()})` : ''}`, run: () => { this.list(); return false; } },
      ] };
    } };
  }

  private draw(g: Phaser.GameObjects.Graphics, px: number) {
    const rec = this.rec, tags = callTags(rec?.calls ?? [], px), w = TAG.w * px, h = TAG.h * px, on = this.open;
    tags.forEach(({ c, x, y }, i) => {
      const own = rec!.mine?.id === c.id;
      // a stem from the place to its tag, and a tag with the priority written on it; the officer's own is filled and starred
      g.lineStyle(4 * px, 0x0a1128, 1); g.lineBetween(c.x, c.y, x, y - h / 2);
      g.lineStyle(2 * px, 0x5ad8ff, 1); g.lineBetween(c.x, c.y, x, y - h / 2);
      g.fillStyle(0x5ad8ff, 1); g.fillCircle(c.x, c.y, 4 * px);
      g.fillStyle(own ? 0x5ad8ff : 0x0a1128, 1); g.fillRoundedRect(x - w / 2, y - h / 2, w, h, 5 * px);
      g.lineStyle(2.5 * px, own ? 0xffffff : 0x5ad8ff, 1); g.strokeRoundedRect(x - w / 2, y - h / 2, w, h, 5 * px);
      if (on === c.id) { g.lineStyle(3 * px, 0xffffff, 1); g.strokeRoundedRect(x - w / 2 - 5 * px, y - h / 2 - 5 * px, w + 10 * px, h + 10 * px, 8 * px); }
      const t = (this.words[i] ??= this.text());
      t.setText(`${own ? '★' : ''}P${c.priority}`).setColor(own ? '#0a1128' : '#ffffff').setPosition(x, y).setScale(px).setVisible(true);
    });
    for (let i = tags.length; i < this.words.length; i++) this.words[i].setVisible(false);
  }
  private text() {
    const t = this.map.add.text(0, 0, '', { fontFamily: FONT, fontSize: '14px', fontStyle: 'bold', color: '#ffffff' }).setOrigin(0.5).setResolution(2);
    this.map.mapLayer.add(t); return t;
  }
}
