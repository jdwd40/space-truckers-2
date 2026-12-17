// Run directly by Node 26 (type stripping). Opens the database, settles one
// event and kills its own process with SIGKILL, either after every write
// but before COMMIT, or straight after COMMIT (leaving committed frames in
// the WAL that no clean close has checkpointed).
// Usage: node crash-mid-settle.ts <before-commit|after-commit> <config-json> <settlement-json>
import { openPersistence } from "../../src/index.ts";

const [mode, configJson, requestJson] = process.argv.slice(2);
const kill = (what: string) => {
  process.stdout.write(`${what}, killing\n`);
  process.kill(process.pid, "SIGKILL");
};
const p = await openPersistence(JSON.parse(configJson!), {
  settlementHooks: mode === "before-commit" ? { beforeCommit: () => kill("writes done") } : {},
});
p.settlement.settle(JSON.parse(requestJson!));
if (mode === "after-commit") kill("committed");
process.stdout.write("unreachable: process survived\n");
