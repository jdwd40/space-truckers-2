import { describe, expect, it } from 'vitest';
import * as camera from './camera';

const base = { width: 1280, height: 720, speed: 0, heading: 0, front: { x: 1000, y: 500 }, rigCenter: { x: 933, y: 500 }, rigLength: 134, currentZoom: 1, overview: 1 };

describe('accident camera targets', () => {
  it('blends in, holds, freezes when paused and smoothly restores independently of frame rate', () => {
    const first = camera.advanceCameraOverview(0, true, 1 / 60);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(0.1);
    let sixtyHz = 0, twentyHz = 0;
    for (let i = 0; i < 180; i++) sixtyHz = camera.advanceCameraOverview(sixtyHz, true, 1 / 60);
    for (let i = 0; i < 60; i++) twentyHz = camera.advanceCameraOverview(twentyHz, true, 0.05);
    expect(sixtyHz).toBeCloseTo(twentyHz, 12);
    expect(sixtyHz).toBeGreaterThan(0.99);
    expect(camera.advanceCameraOverview(sixtyHz, true, 0)).toBe(sixtyHz);
    expect(camera.advanceCameraOverview(1, true, 1)).toBe(1);
    const released = camera.advanceCameraOverview(sixtyHz, false, 1 / 60);
    expect(released).toBeGreaterThan(0.9);
    expect(released).toBeLessThan(sixtyHz);
    expect(camera.advanceCameraOverview(released, false, 6)).toBeLessThan(0.001);
    const partial = camera.calculateCameraTargets({ ...base, overview: first });
    const driving = camera.calculateCameraTargets({ ...base, overview: 0 });
    expect(partial.x).toBeLessThan(driving.x);
    expect(partial.x).toBeGreaterThan(base.rigCenter.x);
    expect(driving.x).toBe(base.front.x + base.height * 0.2 / base.currentZoom);
  });
  it.each([[1280, 720], [390, 844], [667, 375]])('centres the whole rig and fits crews, cones and an upstream queue at %sx%s', (width, height) => {
    for (const heading of [0, Math.PI / 2, 2.4]) {
      const along = (d: number, side = 0) => ({ x: base.rigCenter.x + Math.cos(heading) * d - Math.sin(heading) * side, y: base.rigCenter.y + Math.sin(heading) * d + Math.cos(heading) * side });
      const scenePoints = [along(237), along(-1050), along(0, 320), along(0, -320)];
      const result = camera.calculateCameraTargets({ ...base, width, height, heading, scenePoints });
      expect(result.x).toBe(base.rigCenter.x);
      expect(result.y).toBe(base.rigCenter.y);
      const driving = camera.calculateCameraTargets({ ...base, width, height, heading, overview: 0 });
      expect(result.zoom).toBeLessThan(driving.zoom);
      const rotation = -Math.PI / 2 - heading;
      for (const p of scenePoints) {
        const dx = p.x - result.x, dy = p.y - result.y;
        const screenX = width / 2 + (Math.cos(rotation) * dx - Math.sin(rotation) * dy) * result.zoom;
        const screenY = height / 2 + (Math.sin(rotation) * dx + Math.cos(rotation) * dy) * result.zoom;
        // Leave the existing screen-space HUD readable and reserve edges for controls.
        expect(screenX).toBeGreaterThanOrEqual(width * 0.15 - 1e-6);
        expect(screenX).toBeLessThanOrEqual(width * 0.85 + 1e-6);
        expect(screenY).toBeGreaterThanOrEqual(height * 0.2 - 1e-6);
        expect(screenY).toBeLessThanOrEqual(height * 0.8 + 1e-6);
      }
    }
  });
});

describe('driving camera on wide, tapering and narrow roads (#54)', () => {
  // a ten-lane carriageway with its emergency lane and shoulder: 320 of lanes, 32 either side, and an exit lane to the right
  const tenLanes = (lat: number) => ({ left: -192 - lat, right: 192 - lat + 48 });
  it.each([[1280, 720], [390, 844], [844, 390]])('keeps the whole carriageway or the exit side in view at %sx%s without losing the rig', (width, height) => {
    for (const speed of [0, 150, 345]) for (const lat of [-144, 0, 144]) {
      const span = tenLanes(lat);
      const driving = camera.calculateCameraTargets({ ...base, width, height, speed, overview: 0 });
      const t = camera.calculateCameraTargets({ ...base, width, height, speed, overview: 0, roadSpan: span });
      expect(t.zoom).toBeLessThanOrEqual(driving.zoom);
      expect(t.zoom).toBeGreaterThanOrEqual(driving.zoom * camera.ROAD_FIT_FLOOR - 1e-9);
      const { shift } = camera.fitRoadSpan(width, driving.zoom, span);
      // heading 0: the rig's right is screen right; the rig stays in the middle 60%
      const rigX = width / 2 - shift * t.zoom;
      expect(rigX).toBeGreaterThanOrEqual(width * 0.2 - 1e-6);
      expect(rigX).toBeLessThanOrEqual(width * 0.8 + 1e-6);
      // the exit side is always on screen; both edges whenever the floor zoom allows
      const right = rigX + span.right * t.zoom, left = rigX + span.left * t.zoom;
      if ((span.right - span.left) * t.zoom <= width * 0.86 + 1e-6) {
        expect(left).toBeGreaterThanOrEqual(width * 0.07 - 1e-6);
        expect(right).toBeLessThanOrEqual(width * 0.93 + 1e-6);
      } else expect(Math.min(right, width) - Math.max(left, 0)).toBeGreaterThan(width * 0.8);
    }
  });

  it('eases a taper or section boundary instead of jumping, the same at any frame rate', () => {
    const from = tenLanes(0), to = { left: -60, right: 60 };
    let a: camera.RoadSpan | null = from, b: camera.RoadSpan | null = from, worst = 0;
    for (let i = 0; i < 120; i++) {
      const next = camera.easeRoadSpan(a, to, 1 / 60);
      worst = Math.max(worst, Math.abs(next.right - a!.right));
      a = next;
    }
    for (let i = 0; i < 40; i++) b = camera.easeRoadSpan(b, to, 0.05);
    expect(a!.right).toBeCloseTo(b!.right, 9);
    expect(worst).toBeLessThan(6); // a few world units a frame, never the 120-unit step
    expect(camera.easeRoadSpan(null, to, 1 / 60)).toEqual(to);
    expect(camera.easeRoadSpan(from, to, 0)).toEqual(from);
  });

  it('leaves the accident overview exactly as it was', () => {
    const scenePoints = [{ x: 1200, y: 500 }, { x: 0, y: 500 }, { x: 933, y: 820 }, { x: 933, y: 180 }];
    const plain = camera.calculateCameraTargets({ ...base, scenePoints });
    const withRoad = camera.calculateCameraTargets({ ...base, scenePoints, roadSpan: tenLanes(144) });
    expect(withRoad).toEqual(plain);
  });
});
