/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');

/** bundle one of the simulation's entries for Node and return the module graph that went in, with the code */
async function bundle(entry: string) {
  const result = await build({ entryPoints: [join(root, entry)], bundle: true, platform: 'node', format: 'esm', write: false, metafile: true, logLevel: 'silent' });
  return { inputs: Object.keys(result.metafile!.inputs), code: result.outputFiles![0].text };
}

describe('the headless simulation needs no browser', () => {
  it('pulls in no Phaser, no scene, no DOM state and no audio', async () => {
    const { inputs, code } = await bundle('src/sim/index.ts');
    expect(inputs.length).toBeGreaterThan(5);
    const forbidden = inputs.filter((f) => /phaser|src\/world\.ts|src\/state\.ts|src\/render\.ts|src\/ui\.ts|src\/sfx|src\/radio|src\/favours|src\/sectormap|src\/routepanel|src\/main\.ts/.test(f));
    expect(forbidden).toEqual([]);
    expect(code).not.toMatch(/\bwindow\.|\bdocument\.|localStorage|AudioContext|requestAnimationFrame/);
  }, 30_000);

  it('runs two drivers on different roads in plain Node, with no stubs and no globals', async () => {
    const { code } = await bundle('src/sim/headless.ts');
    const dir = mkdtempSync(join(tmpdir(), 'st2-headless-'));
    const file = join(dir, 'headless.mjs');
    writeFileSync(file, code);
    const out = JSON.parse(execFileSync(process.execPath, [file, '40', '7', '2'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } }));
    expect(out.drivers).toHaveLength(2);
    expect(out.ticks).toBe(2000);
    expect(out.ships).toBeGreaterThan(50);
    expect(out.drivers.map((d: { job: string | null }) => d.job).every(Boolean)).toBe(true);
    expect(out.counts.depart).toBe(2);
    expect(Number.isFinite(out.tickMeanMs)).toBe(true);
  }, 60_000);
});
