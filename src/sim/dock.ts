import type { Seg, Station } from '../network';

/** the drawn radius of a station: docks, gates and the rig's stopping point are measured from its edge */
export const STATION_R = 1250;
/** a rig this near its stopping point is on the docking approach: it can no longer be ordered to stop (#68) */
export const DOCK_APPROACH = 1300;

/**
 * Where a station's arrival (`isArr`) or departure carriageway crosses the edge of the station: the distance along the
 * carriageway at which the road leaves the station's drawn disc (85% of `R0`).
 */
export function edgeS(seg: Seg, st: Station, R0: number, isArr: boolean): number {
  const R = R0 * 0.85;
  if (isArr) { for (let s = seg.len; s > 0; s -= 10) { const p = seg.path.at(s); if (Math.hypot(p.x - st.x, p.y - st.y) > R) return s; } return seg.len - 200; }
  for (let s = 0; s < seg.len; s += 10) { const p = seg.path.at(s); if (Math.hypot(p.x - st.x, p.y - st.y) > R) return s; }
  return 200;
}
