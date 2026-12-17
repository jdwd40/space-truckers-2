/**
 * The Phaser stand-in for headless world tests. Load it from a test file with
 * `vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub)`.
 * Only what the solo adapter touches at module load and in `WorldScene`'s constructor needs to exist; the rules
 * themselves live in `src/sim` and import no Phaser.
 */
export const phaserStub = {
  default: { Events: { EventEmitter: class { emit() {} } }, Scene: class {} },
};
