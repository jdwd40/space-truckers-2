import Phaser from 'phaser';
import { WorldScene } from './world';
import { UIScene } from './ui';
import { SectorMapScene } from './sectormap';
import { G, load, setSaving } from './state';
import { mpRequested, startSession } from './multiplayer/session';

// `?mp` joins the shared world served by the multiplayer authority (#48); without it the game is solo, as before
if (mpRequested()) {
  setSaving(false);
  startSession().then(boot);
} else {
  load();
  boot();
}

/** start the game: Phaser, the world, the sector map and the HUD */
function boot() {
  const game = new Phaser.Game({
    type: Phaser.WEBGL,
    parent: 'game',
    backgroundColor: '#070b1c',
    scale: { mode: Phaser.Scale.RESIZE, width: window.innerWidth, height: window.innerHeight },
    render: { antialias: true, powerPreference: 'high-performance' },
    // the sector map draws above the world and below the HUD
    scene: [WorldScene, SectorMapScene, UIScene],
    fps: { target: 60 },
  });
  (window as any).__game = game;
  // dev only: poke the game state from the console, e.g. `G.fuel = 0.001` to test the out-of-fuel rescue
  if (import.meta.env.DEV) (window as any).G = G;
}
