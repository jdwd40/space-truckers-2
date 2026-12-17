import { defineConfig } from "vitest/config";

// Server tests need Node 26 (node:sqlite, crypto.argon2). They run with
// `npm run test:server`; the game's `npm test` excludes server/.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
  },
});
