import {
  type Anchorer,
  decodeAnchor,
  encodeAnchor,
  merkleProof,
  merkleRoot,
  type ProofStep,
} from "@byline/core";
import type { AnchorRecord, Store, StoredEvent } from "./store.ts";

/** The operator account that sends the hosted Byline's anchors, as its docs publish it. */
export const HOSTED_OPERATOR = "4n3gia6rs5pA1siMbCMjt2AcpWibAzLoZwpQQUNzmEqwpb64zc";

/** Posts one batch covering every event since the last anchor. Returns null when there is none. */
export async function anchorPending(
  store: Store,
  anchorer: Anchorer,
): Promise<AnchorRecord | null> {
  const events = store.unanchoredEvents();
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last) return null;
  const payload = {
    root: merkleRoot(events.map((e) => e.hash)),
    fromSeq: first.seq,
    toSeq: last.seq,
    headHash: last.hash,
  };
  const { txHash } = await anchorer.anchor(encodeAnchor(payload));
  return store.recordAnchor({ ...payload, txHash });
}

/** The batch an event was anchored in, with its Merkle proof. */
export type EventAnchor = { batch: AnchorRecord; proof: ProofStep[] };

export function anchorOf(store: Store, e: StoredEvent): EventAnchor | null {
  const batch = store.anchors().find((a) => a.fromSeq <= e.seq && e.seq <= a.toSeq);
  if (!batch) return null;
  const leaves = store.eventRange(batch.fromSeq, batch.toSeq).map((x) => x.hash);
  return { batch, proof: merkleProof(leaves, e.seq - batch.fromSeq) };
}

export type BatchCheck = {
  batch: AnchorRecord;
  ok: boolean;
  /** Why it failed, when it did. */
  problem?: string;
};

/**
 * Reads a batch's RegisterData back from chain and compares it with the local log. It must come
 * from `anchorAccount`, Byline's operator: anyone can register data that looks like an anchor.
 */
export async function checkBatch(
  store: Store,
  anchorer: Pick<Anchorer, "read">,
  batch: AnchorRecord,
  anchorAccount: string | undefined,
): Promise<BatchCheck> {
  const got = await anchorer.read(batch.txHash);
  if (!got) return { batch, ok: false, problem: "transaction not found or not finalized" };
  const onChain = decodeAnchor(got.data);
  if (!onChain) return { batch, ok: false, problem: "transaction data is not a Byline anchor" };
  if (!anchorAccount) {
    return { batch, ok: false, problem: "no operator account known, so anyone could have sent it" };
  }
  if (got.sender !== anchorAccount) {
    return {
      batch,
      ok: false,
      problem: `sent by ${got.sender}, not the operator ${anchorAccount}`,
    };
  }
  const events = store.eventRange(batch.fromSeq, batch.toSeq);
  const local = {
    root: events.length ? merkleRoot(events.map((e) => e.hash)) : "",
    fromSeq: batch.fromSeq,
    toSeq: batch.toSeq,
    headHash: events.at(-1)?.hash ?? "",
  };
  for (const k of ["fromSeq", "toSeq", "root", "headHash"] as const) {
    if (onChain[k] !== local[k]) {
      return { batch, ok: false, problem: `${k} on chain does not match the local log` };
    }
  }
  return { batch, ok: true };
}

/** Anchors on a timer. A failed run is logged and retried on the next tick. */
export function startAnchoring(
  getStore: () => Store,
  anchorer: Anchorer,
  intervalMs: number,
  log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void },
): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const a = await anchorPending(getStore(), anchorer);
      if (a) log.info({ ...a }, "anchored log batch on Concordium");
    } catch (err) {
      log.error({ err }, "anchoring failed, will retry");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
