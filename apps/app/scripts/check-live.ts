// Rechecks Byline's public claims against Concordium testnet, reading the log from any Byline
// app over HTTP. Needs no keys. Exits 1 if any claim fails or could not be checked.
// Usage: pnpm check:live [--url <byline url>] [--anchor-account <address>] [--out <file.json>]
// The anchor account defaults to the hosted operator for the hosted app. For another Byline, pin
// it with --anchor-account; otherwise the app's own word for it is used, which proves less.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ConcordiumReader } from "@byline/chain";
import { RegistryClient, registryConfigFromEnv } from "@byline/core";
import { HOSTED_OPERATOR } from "../src/anchoring.ts";
import { type ProofResult, runProof } from "../src/proof.ts";
import type { LogExport, OwnerProofRecord } from "../src/store.ts";

export const HOSTED_URL = "https://byline-production-7e5da53f.up.railway.app";

const flag = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const base = (flag("--url") ?? HOSTED_URL).replace(/\/$/, "");
const out = resolve(process.env.INIT_CWD ?? process.cwd(), flag("--out") ?? "proof-result.json");

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${base}${path} answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

const log = await getJson<LogExport & { ownerProofs?: OwnerProofRecord[]; anchorAccount?: string }>(
  "/api/log",
);
const { agents } = await getJson<{ agents: { badge: string }[] }>("/api/agents");
const [index = 13265, subindex = 0] = (process.env.DEPOSIT_CONTRACT ?? "13265,0")
  .split(",")
  .map(Number);
const registry = new RegistryClient(registryConfigFromEnv());

const pinned = flag("--anchor-account") ?? (base === HOSTED_URL ? HOSTED_OPERATOR : undefined);
const anchorAccount = pinned ?? log.anchorAccount;

console.log(`Checking ${base} against Concordium testnet`);
console.log(
  anchorAccount
    ? `Anchors must come from ${anchorAccount}${pinned ? "" : ", as the app itself says (pin it with --anchor-account)"}`
    : "No anchor account known: pass --anchor-account, or every anchor fails",
);
console.log(
  `Read ${log.events.length} events, ${log.anchors.length} anchors, ${agents.length} agents\n`,
);

const result: ProofResult = await runProof(
  {
    log,
    badges: agents.map((a) => a.badge),
    publicUrl: base,
    ...(anchorAccount ? { anchorAccount } : {}),
    // The card exactly as Byline serves it to anyone, not as its store holds it.
    cardBytes: async (tokenId) => {
      const res = await fetch(`${base}/cards/${tokenId}.json`, {
        signal: AbortSignal.timeout(20_000),
      });
      return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    },
    source: base,
  },
  { chain: new ConcordiumReader({ index, subindex }), checkBadge: (b) => registry.checkBadge(b) },
);

const mark = { pass: "PASS", fail: "FAIL", unchecked: "SKIP" } as const;
for (const c of result.claims) {
  console.log(`${mark[c.status]}  ${c.title}  (${c.summary})`);
  if (c.problem) console.log(`      ${c.problem}`);
  for (const e of c.evidence.filter((x) => !x.ok)) {
    console.log(`      ${e.label}: ${e.note ?? ""}${e.url ? `  ${e.url}` : ""}`);
  }
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
console.log(`\n${result.passed} of ${result.total} claims pass. Full result in ${out}`);
process.exit(result.ok ? 0 : 1);
