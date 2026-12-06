import { MockAnchorer } from "@byline/chain";
import { type ProofStep, verifyMerkleProof } from "@byline/core";
import { describe, expect, it } from "vitest";
import { anchorOf, anchorPending } from "../src/anchoring.ts";
import { evidencePack, REPORT_MARKER } from "../src/evidence.ts";
import { eventHash, Store, type StoredEvent } from "../src/store.ts";

const REPO = "bluebridgehq/byline-demo";
const BADGE = "JyP9UUMcDCwgk4fy8a9dH";
const OWNER = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";
const agent = {
  pubKeyHex: "18".repeat(32),
  ownerAccount: OWNER,
  badge: BADGE,
  tokenId: "1567",
  githubLogin: "byline-good-agent",
  checks: {},
};

function seeded() {
  const store = new Store();
  store.appendEvent({
    kind: "verdict",
    repo: REPO,
    pr: 4,
    headSha: "abcdef1234",
    body: {
      verdict: { kind: "verified", agent },
      outcome: "verified",
      conclusion: "success",
      commits: [
        {
          sha: "abcdef1234",
          status: "valid",
          pubKeyHex: "18".repeat(32),
          fingerprint: "SHA256:xyz",
        },
        { sha: "1234567890", status: "unsigned" },
      ],
    },
  });
  store.appendEvent({ kind: "verdict", repo: "other/repo", pr: 4, headSha: "zz", body: {} });
  store.appendEvent({
    kind: "merged",
    repo: REPO,
    pr: 4,
    headSha: "abcdef1234",
    body: { badge: BADGE },
  });
  store.appendEvent({
    kind: "released",
    repo: REPO,
    pr: 4,
    headSha: "abcdef1234",
    body: { badge: BADGE, txHash: "aa".repeat(32), amountMicroCcd: "10000000", merged: true },
  });
  store.appendEvent({
    kind: "vouch_pr",
    repo: REPO,
    pr: 4,
    headSha: "abcdef1234",
    body: { badge: BADGE, vouchPr: 9, file: ".github/VOUCHED.td" },
  });
  return store;
}

const build = (store: Store, over: Partial<Parameters<typeof evidencePack>[0]> = {}) =>
  evidencePack({
    repo: REPO,
    pr: 4,
    events: store.eventsForPr(REPO, 4),
    logHead: store.head(),
    brokenAt: store.verifyChain(),
    requestedBy: "Omoboi-dev",
    ...over,
  });

describe("evidencePack", () => {
  it("lays out the verdict, agent, commits, log and integrity for one PR", () => {
    const store = seeded();
    const text = build(store, { publicUrl: "https://byline.example/" });

    expect(text.startsWith(REPORT_MARKER)).toBe(true);
    expect(text).toContain(`## Byline evidence pack for ${REPO}#4`);
    expect(text).toContain("**Verified agent** (check: success) on head `abcdef1`");
    expect(text).toContain(`https://ccdexplorer.io/testnet/account/${OWNER}`);
    expect(text).toContain(`| Signing key (CIS-8) | \`${"18".repeat(32)}\` |`);
    expect(text).toContain(
      `[https://byline.example/a/${BADGE}](https://byline.example/a/${BADGE})`,
    );
    expect(text).toContain("| `abcdef1` | signed (SSH, Ed25519) | `SHA256:xyz` |");
    expect(text).toContain("| `1234567` | unsigned | |");
    expect(text).toContain(
      `Refunded 10 CCD deposit to the account that paid it ([transaction](https://ccdexplorer.io/testnet/transaction/${"aa".repeat(32)}))`,
    );
    expect(text).toContain("Opened Vouch PR #9 on `.github/VOUCHED.td`");
    expect(text).toContain(`- Log head: seq 5, \`${store.head()?.hash}\``);
    expect(text).toContain("- Chain: intact");
    // Only this PR's rows, and no pings.
    expect(text).not.toContain("other/repo");
    expect(text).not.toMatch(/(^|\s)@\w/);
  });

  it("includes raw rows that recompute to the logged hashes", () => {
    const text = build(seeded());
    const json = /```json\n([\s\S]*?)\n```/.exec(text)?.[1] ?? "";
    const rows = JSON.parse(json) as StoredEvent[];
    expect(rows.map((r) => r.seq)).toEqual([1, 3, 4, 5]);
    for (const { hash, ...rest } of rows) expect(eventHash(rest)).toBe(hash);
  });

  it("links each anchored row to its batch and includes proofs that reach the root", async () => {
    const store = seeded();
    await anchorPending(store, new MockAnchorer());
    store.appendEvent({ kind: "merged", repo: REPO, pr: 4, headSha: "x", body: {} });
    const events = store.eventsForPr(REPO, 4);
    const anchors = new Map(
      events.flatMap((e) => {
        const a = anchorOf(store, e);
        return a ? [[e.seq, a] as const] : [];
      }),
    );
    const text = build(store, { events, anchors });
    const batch = store.anchors()[0];

    expect(text).toContain(
      `| [yes](https://ccdexplorer.io/testnet/transaction/${batch?.txHash}) |`,
    );
    expect(text).toMatch(/\| pending \|$/m);
    expect(text).toContain(`- Anchored on Concordium: seq 1 to 5 in [this transaction]`);
    expect(text).toContain("- 1 newer row waits for the next anchor");

    const proofs = JSON.parse(
      /<summary>Merkle proofs \(JSON\)<\/summary>\n\n```json\n([\s\S]*?)\n```/.exec(text)?.[1] ??
        "[]",
    ) as { hash: string; root: string; proof: ProofStep[] }[];
    expect(proofs).toHaveLength(4);
    for (const p of proofs) expect(verifyMerkleProof(p.hash, p.proof, p.root)).toBe(true);
  });

  it("says when nothing is anchored yet", () => {
    expect(build(seeded())).toContain("- Anchored on Concordium: not yet.");
  });

  it("lists a paid bounty with its transaction", () => {
    const store = seeded();
    store.appendEvent({
      kind: "bounty",
      repo: REPO,
      pr: 4,
      headSha: "abcdef1234",
      body: {
        badge: BADGE,
        amount: "5",
        token: "EUDemo",
        txHash: "cc".repeat(32),
        by: "Omoboi-dev",
      },
    });
    expect(build(store)).toContain(
      `Paid a bounty of 5 \`EUDemo\` to the agent's wallet, requested by \`Omoboi-dev\` ([transaction](https://ccdexplorer.io/testnet/transaction/${"cc".repeat(32)}))`,
    );
  });

  it("says so when the chain is broken", () => {
    expect(build(seeded(), { brokenAt: 3 })).toContain("**broken at seq 3**");
  });

  it("points at the standing path when there is no public URL", () => {
    expect(build(seeded())).toContain(`\`/a/${BADGE}\` on this Byline instance`);
  });

  it("answers plainly for a PR it has never seen", () => {
    const text = build(new Store());
    expect(text).toContain("Byline has no record of this PR yet.");
    expect(text).not.toContain("### Log");
  });

  it("keeps Agent Card values from breaking out of code", () => {
    const store = new Store();
    store.appendEvent({
      kind: "verdict",
      repo: REPO,
      pr: 4,
      headSha: "abc",
      body: {
        verdict: { kind: "verified", agent: { ...agent, githubLogin: "x`\n```\n@everyone" } },
        outcome: "verified",
      },
    });
    const text = build(store);
    expect(text).toContain("| GitHub login on the Agent Card | `x@everyone` |");
    const fences = text.split("\n").filter((l) => l.startsWith("```"));
    expect(fences).toEqual(["```json", "```"]);
  });

  it("drops the oldest raw rows to stay under GitHub's comment limit", () => {
    const store = new Store();
    for (let i = 0; i < 120; i++) {
      store.appendEvent({
        kind: "verdict",
        repo: REPO,
        pr: 4,
        headSha: `sha${i}`,
        body: { outcome: "enforced", padding: "p".repeat(400) },
      });
    }
    const text = build(store);
    expect(text.length).toBeLessThan(65_536);
    expect(text).toMatch(/Showing the last \d+ of 120 events/);
  });
});
