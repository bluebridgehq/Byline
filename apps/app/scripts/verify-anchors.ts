// Checks every anchored batch against Concordium: reads each RegisterData transaction back,
// recomputes the Merkle root from the local log, and re-hashes the whole chain.
// Every anchor must come from the operator account: anyone can register look-alike data.
// Usage: pnpm verify:anchors                (reads DATABASE_PATH, default ./data/byline.sqlite)
//        pnpm verify:anchors --log <file>   (an exported log; needs no app and no keys)
//        --anchor-account <address>         (the operator; default OPERATOR_WALLET_EXPORT's
//                                            account, else the hosted Byline's operator)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConcordiumAnchorer, loadWalletFile } from "@byline/chain";
import { checkBatch, HOSTED_OPERATOR } from "../src/anchoring.ts";
import { explorerTx } from "../src/report.ts";
import { type LogExport, Store } from "../src/store.ts";

const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const logFile = flag("--log");
const operatorExport = process.env.OPERATOR_WALLET_EXPORT;
const [anchorAccount, accountSource] = flag("--anchor-account")
  ? [flag("--anchor-account"), "--anchor-account"]
  : operatorExport
    ? [loadWalletFile(operatorExport).address, "OPERATOR_WALLET_EXPORT"]
    : [HOSTED_OPERATOR, "the hosted Byline's operator"];
const store = new Store(
  logFile ? ":memory:" : (process.env.DATABASE_PATH ?? "./data/byline.sqlite"),
);
if (logFile) {
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), logFile);
  store.importLog(JSON.parse(readFileSync(path, "utf8")) as LogExport);
  console.log(`Checking the exported log in ${logFile}`);
}
const anchorer = new ConcordiumAnchorer(null);
console.log(`Anchors must come from ${anchorAccount} (${accountSource})`);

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
  const c = await checkBatch(store, anchorer, batch, anchorAccount);
  failed ||= !c.ok;
  console.log(
    `${c.ok ? "ok  " : "FAIL"} seq ${batch.fromSeq} to ${batch.toSeq}  root ${batch.root}  ${explorerTx(batch.txHash)}${c.problem ? `  (${c.problem})` : ""}`,
  );
}
const waiting = store.unanchoredEvents().length;
if (waiting) console.log(`${waiting} newer events wait for the next batch.`);
store.close();
process.exit(failed ? 1 : 0);
