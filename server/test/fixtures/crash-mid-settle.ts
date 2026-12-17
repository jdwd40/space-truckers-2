// Run directly by Node 26 (type stripping): opens the database, performs
// every write of a settlement, then kills its own process before COMMIT.
// Usage: node crash-mid-settle.ts <config-json> <settlement-json>
import { openPersistence } from "../../src/index.ts";

const [configJson, requestJson] = process.argv.slice(2);
const p = await openPersistence(JSON.parse(configJson!), {
  settlementHooks: {
    beforeCommit: () => {
      process.stdout.write("writes done, killing before commit\n");
      process.kill(process.pid, "SIGKILL");
    },
  },
});
p.settlement.settle(JSON.parse(requestJson!));
process.stdout.write("unreachable: settlement committed\n");
