import { clamp, type Pt } from './geom';

export interface CameraInput {
  width: number; height: number; speed: number; heading: number;
  front: Pt; rigCenter: Pt; rigLength: number; currentZoom: number; overview: number;
  scenePoints?: Pt[];
  /**
   * The road across the rig to keep in view while driving, measured to the rig's right (negative to its left): the
   * carriageway's edges, widened towards an exit the route takes. Pass it eased with `easeRoadSpan` so a section
   * boundary or taper never jumps the view.
   */
  roadSpan?: RoadSpan;
}

/** lateral extent of the road to frame, relative to the rig: left <= 0 <= right */
export interface RoadSpan { left: number; right: number }

/** never zoom out further than this share of the driving zoom to fit a wide road: ships must stay readable */
export const ROAD_FIT_FLOOR = 0.78;
/** share of the screen width the framed road may use, leaving the HUD columns either side */
const ROAD_FIT_SHARE = 0.86;

/** Frame-rate-independent easing of the framed road, so lane drops, tapers and joins slide rather than jump. */
export function easeRoadSpan(current: RoadSpan | null, target: RoadSpan, dt: number): RoadSpan {
  if (!current) return { ...target };
  const k = 1 - Math.exp(-Math.max(0, dt) * 1.8);
  return { left: current.left + (target.left - current.left) * k, right: current.right + (target.right - current.right) * k };
}

/**
 * The lateral offset (to the rig's right) and zoom that keep the framed road on screen: the zoom eases out only as far as
 * ROAD_FIT_FLOOR allows, then the view slides sideways just enough to show the side the road extends to, keeping the
 * rig itself well inside the frame.
 */
export function fitRoadSpan(width: number, zoom: number, span: RoadSpan): { zoom: number; shift: number } {
  const left = Math.min(0, span.left), right = Math.max(0, span.right);
  const fitZoom = Math.max(zoom * ROAD_FIT_FLOOR, Math.min(zoom, width * ROAD_FIT_SHARE / Math.max(1, right - left)));
  const half = width * ROAD_FIT_SHARE / 2 / fitZoom;
  // the smallest slide that shows both edges, or the side with more road when they cannot both fit
  let shift = 0;
  if (right - left <= half * 2) shift = right > half ? right - half : left < -half ? left + half : 0;
  else shift = right + left > 0 ? right - half : left + half;
  const keep = width * 0.3 / fitZoom; // the rig never leaves the middle 60% of the screen
  return { zoom: fitZoom, shift: clamp(shift, -keep, keep) };
}

/** Frame-rate-independent easing; dt=0 keeps an interrupted transition frozen while paused. */
export function advanceCameraOverview(current: number, active: boolean, dt: number): number {
  const target = active ? 1 : 0;
  return current + (target - current) * (1 - Math.exp(-Math.max(0, dt) * (active ? 2.2 : 1.6)));
}

/** Main-camera targets only: screen-space HUD/minimap cameras are deliberately unaffected. */
export function calculateCameraTargets(input: CameraInput): { x: number; y: number; zoom: number } {
  const { width, height, speed, heading, front, rigCenter, rigLength, currentZoom, scenePoints } = input;
  const base = clamp(Math.min(width, height) / 720, 0.5, 1.6);
  const drivingZoom = base * (1.1 - 0.3 * clamp(speed / 345, 0, 1));
  const blend = clamp(input.overview, 0, 1), ch = Math.cos(heading), sh = Math.sin(heading);
  // Keep the rig at the centre, rather than centring the longer asymmetric cone/queue envelope.
  // Fit that envelope symmetrically around the rig with space for the unscaled HUD at the edges.
  let across = scenePoints?.length ? 1 : 320;
  let along = scenePoints?.length ? rigLength / 2 : rigLength / 2 + 850;
  for (const point of scenePoints ?? []) {
    const dx = point.x - rigCenter.x, dy = point.y - rigCenter.y;
    across = Math.max(across, Math.abs(-sh * dx + ch * dy));
    along = Math.max(along, Math.abs(ch * dx + sh * dy));
  }
  const overviewZoom = Math.min(drivingZoom * 0.72, width * 0.35 / across, height * 0.3 / along);
  const ahead = height * 0.2 / currentZoom;
  // driving on a wide road: ease the zoom out a little and slide sideways so both edges and the exit side stay in view
  const road = input.roadSpan ? fitRoadSpan(width, drivingZoom, input.roadSpan) : { zoom: drivingZoom, shift: 0 };
  const sx = -sh * road.shift, sy = ch * road.shift;
  return {
    x: (front.x + ch * ahead + sx) * (1 - blend) + rigCenter.x * blend,
    y: (front.y + sh * ahead + sy) * (1 - blend) + rigCenter.y * blend,
    zoom: road.zoom + (overviewZoom - road.zoom) * blend,
  };
}
