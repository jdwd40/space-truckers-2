// Builds the authority engine bundle once before the server tests: the same
// file `npm run server:engine` makes and the server loads at run time.
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export default function setup(): void {
  const root = join(import.meta.dirname, "../..");
  execFileSync("npm", ["run", "-s", "server:engine"], { cwd: root, stdio: "inherit" });
}
