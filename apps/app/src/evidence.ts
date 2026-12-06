import type { CommitSignature, Verdict } from "@byline/core";
import type { EventAnchor } from "./anchoring.ts";
import { badgeLink, explorerAccount, explorerTx, type Outcome, reason, TITLES } from "./report.ts";
import type { StoredEvent } from "./store.ts";

// The `/byline report` evidence pack: everything Byline recorded about one PR, with the raw log
// rows so anyone can recompute the hashes themselves.

export const REPORT_MARKER = "<!-- byline:report -->";

// GitHub rejects comments over 65,536 characters.
const MAX_COMMENT = 60_000;

export type ReportInput = {
  repo: string;
  pr: number;
  /** This PR's events, oldest first. */
  events: StoredEvent[];
  logHead?: { seq: number; hash: string };
  /** Seq of the first event whose hash no longer matches, or null when the chain is intact. */
  brokenAt: number | null;
  requestedBy: string;
  /** Where this Byline instance is reachable, for links to the standing page. */
  publicUrl?: string;
  /** Anchored events by seq, with their Merkle proofs. */
  anchors?: Map<number, EventAnchor>;
};

type VerdictBody = {
  verdict?: Verdict;
  outcome?: Outcome;
  conclusion?: string;
  commits?: CommitSignature[];
};
type Body = {
  txHash?: string;
  amountMicroCcd?: string;
  by?: string;
  merged?: boolean;
  vouchPr?: number;
  file?: string;
};

const ccd = (micro?: string) => (micro ? `${Number(micro) / 1_000_000} CCD` : "the");
const tx = (hash?: string) => (hash ? ` ([transaction](${explorerTx(hash)}))` : "");
// Values from Agent Cards and other outside sources go in code spans, so they cannot add markup.
const code = (v: string) => `\`${v.replace(/[`\r\n|]/g, "")}\``;
const short = (hex: string, n = 12) => `\`${hex.slice(0, n)}…\``;
const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

function describe(e: StoredEvent): string {
  const b = e.body as Body & VerdictBody;
  switch (e.kind) {
    case "verdict":
      return `Checked head ${short(e.headSha, 7)}: ${b.outcome ? TITLES[b.outcome].toLowerCase() : "checked"}${b.conclusion ? ` (${b.conclusion})` : ""}`;
    case "merged":
      return "Merged by a maintainer";
    case "released":
      return `Refunded ${ccd(b.amountMicroCcd)} deposit to the account that paid it${tx(b.txHash)}`;
    case "spam":
      return `Flagged as spam by ${code(b.by ?? "a maintainer")}${b.txHash ? `, ${ccd(b.amountMicroCcd)} deposit forfeited${tx(b.txHash)}` : ""}`;
    case "bounty": {
      const bb = e.body as { amount?: string; token?: string; by?: string };
      return `Paid a bounty of ${bb.amount ?? "?"} ${code(bb.token ?? "")} to the agent's wallet, requested by ${code(bb.by ?? "a maintainer")}${tx(b.txHash)}`;
    }
    case "vouch_pr":
      return `Opened Vouch PR #${b.vouchPr} on ${code(b.file ?? "VOUCHED.td")}`;
    default:
      return e.kind;
  }
}

function commitRow(c: CommitSignature): string {
  const sha = `\`${c.sha.slice(0, 7)}\``;
  if (c.status === "valid") return `| ${sha} | signed (SSH, Ed25519) | \`${c.fingerprint}\` |`;
  if (c.status === "invalid") return `| ${sha} | bad signature | ${c.reason} |`;
  if (c.status === "github_merge") return `| ${sha} | merge made by GitHub, not counted | |`;
  return `| ${sha} | ${c.status === "not_ssh" ? "not an SSH signature" : "unsigned"} | |`;
}

const fence = (rows: unknown) => JSON.stringify(rows, null, 2).replaceAll("`", "\\u0060");

function proofBlock(events: StoredEvent[], anchors: Map<number, EventAnchor>): string[] {
  const proofs = events.flatMap((e) => {
    const a = anchors.get(e.seq);
    return a
      ? [{ seq: e.seq, hash: e.hash, txHash: a.batch.txHash, root: a.batch.root, proof: a.proof }]
      : [];
  });
  if (!proofs.length) return [];
  return [
    "<details><summary>Merkle proofs (JSON)</summary>",
    "",
    "```json",
    fence(proofs),
    "```",
    "</details>",
  ];
}

function rawBlock(events: StoredEvent[], budget: number): string[] {
  let shown = events;
  // Escaping backticks keeps the JSON the same once parsed, but a value cannot close the fence.
  const toJson = fence;
  let json = toJson(shown);
  while (json.length > budget && shown.length > 1) {
    shown = shown.slice(1);
    json = toJson(shown);
  }
  if (json.length > budget) return [];
  const note =
    shown.length < events.length
      ? `Showing the last ${shown.length} of ${events.length} events.\n\n`
      : "";
  return [
    "<details><summary>Raw log rows (JSON)</summary>",
    "",
    `${note}\`\`\`json`,
    json,
    "```",
    "</details>",
  ];
}

function anchorLines(events: StoredEvent[], anchors: Map<number, EventAnchor>): string[] {
  const batches = new Map<string, EventAnchor["batch"]>();
  for (const e of events) {
    const a = anchors.get(e.seq);
    if (a) batches.set(a.batch.txHash, a.batch);
  }
  if (!batches.size) {
    return [
      "- Anchored on Concordium: not yet. Byline posts the log's Merkle root every few minutes.",
    ];
  }
  const pending = events.filter((e) => !anchors.has(e.seq)).length;
  return [
    ...[...batches.values()].map(
      (b) =>
        `- Anchored on Concordium: seq ${b.fromSeq} to ${b.toSeq} in [this transaction](${explorerTx(b.txHash)}), Merkle root \`${b.root}\``,
    ),
    ...(pending
      ? [`- ${pending} newer ${pending === 1 ? "row waits" : "rows wait"} for the next anchor`]
      : []),
  ];
}

export function evidencePack(input: ReportInput): string {
  const { repo, pr, events, logHead, brokenAt } = input;
  const anchors = input.anchors ?? new Map<number, EventAnchor>();
  const head = [
    REPORT_MARKER,
    `## Byline evidence pack for ${repo}#${pr}`,
    "",
    `Requested by ${code(input.requestedBy)}. Built from Byline's hash-chained log${logHead ? ` at seq ${logHead.seq}` : ""}.`,
  ];
  const lastVerdict = events.filter((e) => e.kind === "verdict").at(-1);
  if (!lastVerdict) {
    return [...head, "", "Byline has no record of this PR yet."].join("\n");
  }

  const vb = lastVerdict.body as VerdictBody;
  const out = [...head, "", "### Verdict", ""];
  out.push(
    `**${vb.outcome ? TITLES[vb.outcome] : "Checked"}**${vb.conclusion ? ` (check: ${vb.conclusion})` : ""} on head \`${lastVerdict.headSha.slice(0, 7)}\`, ${utc(lastVerdict.at)}.`,
  );
  if (vb.verdict) out.push("", reason(vb.verdict));

  if (vb.verdict?.kind === "verified" || vb.verdict?.kind === "revoked") {
    const a = vb.verdict.agent;
    const standing = input.publicUrl
      ? `[${input.publicUrl.replace(/\/$/, "")}/a/${a.badge}](${input.publicUrl.replace(/\/$/, "")}/a/${a.badge})`
      : `\`/a/${a.badge}\` on this Byline instance`;
    out.push(
      "",
      "### Agent",
      "",
      "| | |",
      "|---|---|",
      `| Badge (CIS-8004) | ${badgeLink(a.badge)} |`,
      `| Token | ${a.tokenId} |`,
      `| Owner account | [\`${a.ownerAccount}\`](${explorerAccount(a.ownerAccount)}) |`,
      ...(a.pubKeyHex ? [`| Signing key (CIS-8) | \`${a.pubKeyHex}\` |`] : []),
      ...(a.githubLogin ? [`| GitHub login on the Agent Card | ${code(a.githubLogin)} |`] : []),
      `| Standing | ${standing} |`,
    );
  }

  out.push("", "### Commits", "");
  if (vb.commits?.length) {
    out.push("| Commit | Signature | Key |", "|---|---|---|", ...vb.commits.map(commitRow));
  } else {
    out.push("Commit details were not recorded for this verdict.");
  }

  out.push(
    "",
    "### Log",
    "",
    "| Seq | When | What happened | Hash | Anchored |",
    "|---|---|---|---|---|",
    ...events.map(
      (e) =>
        `| ${e.seq} | ${utc(e.at)} | ${describe(e)} | ${short(e.hash)} | ${anchors.has(e.seq) ? `[yes](${explorerTx(anchors.get(e.seq)?.batch.txHash ?? "")})` : "pending"} |`,
    ),
    "",
    "### Integrity",
    "",
    logHead ? `- Log head: seq ${logHead.seq}, \`${logHead.hash}\`` : "- Log head: empty",
    brokenAt === null
      ? "- Chain: intact, every hash recomputed just now"
      : `- Chain: **broken at seq ${brokenAt}**, a row was changed after it was written`,
    ...anchorLines(events, anchors),
    "- To check a row yourself: its `hash` is the SHA-256 of `JSON.stringify([seq, at, kind, repo, pr, headSha, body, prevHash])`, and `prevHash` is the hash of the row before it.",
  );
  if (anchors.size) {
    out.push(
      "- To check an anchor: start from SHA-256(`0x00` + the row's hash), then for each proof step take SHA-256(`0x01` + left + right). The result must equal the root in the transaction's registered data, which is `BYLINE1`, the root, the first and last seq (8 bytes each, big endian) and the log head hash.",
    );
  }

  const text = [out.join("\n"), proofBlock(events, anchors).join("\n")]
    .filter(Boolean)
    .join("\n\n");
  const raw = rawBlock(events, MAX_COMMENT - text.length - 2);
  return raw.length ? `${text}\n\n${raw.join("\n")}` : text;
}
