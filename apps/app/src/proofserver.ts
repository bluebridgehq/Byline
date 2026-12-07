import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  listedBadges,
  type ProofDeps,
  type ProofInputs,
  type ProofResult,
  runProof,
} from "./proof.ts";
import { pageCsp } from "./site.ts";
import type { Store } from "./store.ts";
import { themed } from "./theme.js";

export const PROOF_INTERVAL_MS = 6 * 60 * 60_000;
export const RECHECK_COOLDOWN_MS = 5 * 60_000;
const BOOT_DELAY_MS = 15_000;

/**
 * The log as anyone may download it: events, anchors, owner proof records and the account that
 * sends the anchors.
 */
export function publicLog(store: Store, anchorAccount?: string) {
  return {
    ...store.exportLog(),
    ownerProofs: store.ownerProofs(),
    ...(anchorAccount ? { anchorAccount } : {}),
  };
}

/** What the checks read from this app's own store. */
export function storeInputs(
  store: Store,
  publicUrl: string | undefined,
  anchorAccount?: string,
): ProofInputs {
  return {
    log: publicLog(store),
    badges: listedBadges(store),
    ...(publicUrl ? { publicUrl } : {}),
    ...(anchorAccount ? { anchorAccount } : {}),
    cardBytes: async (tokenId) => {
      const card = store.card(tokenId);
      return card ? Buffer.from(card.body, "utf8") : null;
    },
    source: publicUrl ?? "this app",
  };
}

/**
 * Runs the proof in the background: soon after boot, every six hours, and when someone asks,
 * at most once every five minutes. Webhooks never wait on it.
 */
export class ProofRunner {
  private latest: ProofResult | null = null;
  private running: Promise<ProofResult> | null = null;
  private lastStart = 0;

  constructor(
    private readonly inputs: () => ProofInputs,
    private readonly deps: () => ProofDeps,
    private readonly log: { error: (o: object, m: string) => void } = console,
    private readonly clock = () => Date.now(),
  ) {}

  get result(): ProofResult | null {
    return this.latest;
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  /** When a visitor may ask for the next run. */
  get nextRecheckAt(): number {
    return this.lastStart + RECHECK_COOLDOWN_MS;
  }

  run(): Promise<ProofResult> {
    if (this.running) return this.running;
    this.lastStart = this.clock();
    const run = (async () => runProof(this.inputs(), this.deps()))();
    this.running = run;
    run
      .then((r) => {
        this.latest = r;
      })
      .catch((err) => this.log.error({ err }, "proof run failed"))
      .finally(() => {
        this.running = null;
      });
    return run;
  }

  /** A visitor's recheck. False when one ran too recently. */
  recheck(): boolean {
    if (this.running) return true;
    if (this.clock() < this.nextRecheckAt) return false;
    this.run().catch(() => {});
    return true;
  }

  start(intervalMs = PROOF_INTERVAL_MS, bootDelayMs = BOOT_DELAY_MS): () => void {
    const tick = () => {
      this.run().catch(() => {});
    };
    const boot = setTimeout(tick, bootDelayMs);
    const timer = setInterval(tick, intervalMs);
    boot.unref();
    timer.unref();
    return () => {
      clearTimeout(boot);
      clearInterval(timer);
    };
  }
}

const PAGE = themed(readFileSync(new URL("./web/proof.html", import.meta.url), "utf8"));

function send(res: ServerResponse, status: number, body: unknown): true {
  res
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
  return true;
}

/**
 * GET  /proof              the live proof page
 * GET  /api/proof          the latest result
 * POST /api/proof/recheck  runs the checks again, at most once every five minutes
 * GET  /api/log            the whole verdict log, its anchors and owner proofs
 */
export function proofHandler(getStore: () => Store, runner: ProofRunner, anchorAccount?: string) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = new URL(req.url ?? "/", "http://byline").pathname.replace(/\/$/, "") || "/";
    if (req.method === "GET" && path === "/proof") {
      const nonce = randomBytes(16).toString("base64");
      res
        .writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": pageCsp(nonce),
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
        })
        .end(PAGE.replaceAll("__NONCE__", nonce));
      return true;
    }
    if (req.method === "GET" && path === "/api/proof") {
      const status = {
        running: runner.isRunning,
        nextRecheckAt: new Date(runner.nextRecheckAt).toISOString(),
      };
      const result = runner.result;
      return result
        ? send(res, 200, { ...result, ...status })
        : send(res, 202, { pending: true, ...status });
    }
    if (req.method === "POST" && path === "/api/proof/recheck") {
      const started = runner.recheck();
      return send(res, started ? 202 : 429, {
        started,
        nextRecheckAt: new Date(runner.nextRecheckAt).toISOString(),
      });
    }
    if (req.method === "GET" && path === "/api/log")
      return send(res, 200, publicLog(getStore(), anchorAccount));
    return false;
  };
}
