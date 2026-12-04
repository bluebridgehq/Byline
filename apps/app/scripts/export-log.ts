// Writes the verdict log and its anchors to a JSON file, so anyone can check them against
// Concordium without the app or any keys: pnpm verify:anchors --log <file>.
// Usage: pnpm export:log <out.json>   (reads DATABASE_PATH, default ./data/byline.sqlite)
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Store } from "../src/store.ts";

const out = process.argv[2];
if (!out) {
  console.error("Usage: pnpm export:log <out.json>");
  process.exit(1);
}
const store = new Store(process.env.DATABASE_PATH ?? "./data/byline.sqlite");
const log = store.exportLog();
store.close();
const path = resolve(process.env.INIT_CWD ?? process.cwd(), out);
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, `${JSON.stringify(log, null, 2)}\n`);
console.log(`Wrote ${log.events.length} events and ${log.anchors.length} anchor batches to ${out}`);
