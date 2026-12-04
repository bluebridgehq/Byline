// Checks every anchored batch against Concordium: reads each RegisterData transaction back,
// recomputes the Merkle root from the local log, and re-hashes the whole chain.
// Usage: pnpm verify:anchors                (reads DATABASE_PATH, default ./data/byline.sqlite)
//        pnpm verify:anchors --log <file>   (an exported log; needs no app and no keys)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConcordiumAnchorer } from "@byline/chain";
import { checkBatch } from "../src/anchoring.ts";
import { explorerTx } from "../src/report.ts";
import { type LogExport, Store } from "../src/store.ts";

const logFlag = process.argv.indexOf("--log");
const logFile = logFlag >= 0 ? process.argv[logFlag + 1] : undefined;
const store = new Store(
  logFile ? ":memory:" : (process.env.DATABASE_PATH ?? "./data/byline.sqlite"),
);
if (logFile) {
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), logFile);
  store.importLog(JSON.parse(readFileSync(path, "utf8")) as LogExport);
  console.log(`Checking the exported log in ${logFile}`);
}
const anchorer = new ConcordiumAnchorer(null);

const brokenAt = store.verifyChain();
const head = store.head();
console.log(
  brokenAt === null
    ? `Log: ${head?.seq ?? 0} events, chain intact, head ${head?.hash ?? "none"}`
    : `Log: BROKEN at seq ${brokenAt}`,
);

const anchors = store.anchors();
if (anchors.length === 0) console.log("No batches anchored yet.");
let failed = brokenAt !== null;
for (const batch of anchors) {
  const c = await checkBatch(store, anchorer, batch);
  failed ||= !c.ok;
  console.log(
    `${c.ok ? "ok  " : "FAIL"} seq ${batch.fromSeq} to ${batch.toSeq}  root ${batch.root}  ${explorerTx(batch.txHash)}${c.problem ? `  (${c.problem})` : ""}`,
  );
}
const waiting = store.unanchoredEvents().length;
if (waiting) console.log(`${waiting} newer events wait for the next batch.`);
store.close();
process.exit(failed ? 1 : 0);
