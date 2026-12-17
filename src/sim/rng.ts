/**
 * A seeded random source for the simulation (mulberry32). Every random choice the rules make draws from one of these,
 * so two worlds built from the same seed and fed the same inputs make the same choices, in Node or in the browser.
 */
export class Rng {
  private a: number;
  constructor(seed = 1) { this.a = seed >>> 0; }
  /** uniform in [0, 1), like Math.random */
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** uniform in [a, b) */
  rand(a: number, b: number): number { return a + (b - a) * this.next(); }
  /** an integer in [0, n) */
  int(n: number): number { return Math.floor(this.next() * n); }
  /** true with probability p */
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(arr: readonly T[]): T { return arr[Math.floor(this.next() * arr.length)]; }
  /** a shuffled copy (Fisher-Yates) */
  shuffle<T>(arr: readonly T[]): T[] {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) { const j = this.int(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
    return out;
  }
  /** a fresh source seeded from this one, for a part of the world that should not shift everything else's draws */
  fork(): Rng { return new Rng(Math.floor(this.next() * 4294967296)); }
}

/** what the rules draw their randomness from: an `Rng`, or `unseeded` where reproducibility does not matter */
export type RandomSource = Pick<Rng, 'next' | 'rand' | 'int' | 'chance' | 'pick' | 'shuffle'>;

/** the unseeded source: what the game used before seeding, kept for callers outside the simulation */
export const unseeded: RandomSource = {
  next: () => Math.random(),
  rand: (a, b) => a + (b - a) * Math.random(),
  int: (n) => Math.floor(Math.random() * n),
  chance: (p) => Math.random() < p,
  pick: (arr) => arr[Math.floor(Math.random() * arr.length)],
  shuffle: (arr) => { const out = arr.slice(); for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; } return out; },
};
