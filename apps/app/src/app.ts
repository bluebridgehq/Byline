import {
  BASE_OWNER_PROOF,
  BOUNTY_TOKEN,
  BountyRefused,
  ConcordiumAnchorer,
  ConcordiumBountyClient,
  ConcordiumDepositClient,
  ConcordiumMcpClient,
  ConcordiumReader,
  IdProofService,
  identityProvidersOf,
  loadWalletFile,
  OWNER_PROOF_LABELS,
  parsePresentation,
  SponsorService,
} from "@byline/chain";
import {
  type Anchorer,
  type BountyClient,
  cachedRegistry,
  checkCommit,
  type DepositClient,
  type DepositInfo,
  decide,
  depositSatisfies,
  isGithubMerge,
  MAINNET,
  NetworkRegistry,
  prKey,
  type Registry,
  RegistryClient,
  RegistryUnreachable,
  registryConfigFromEnv,
  type Verdict,
} from "@byline/core";
import type { ApplicationFunctionOptions, Context, Probot } from "probot";
import { anchorOf, startAnchoring } from "./anchoring.ts";
import { cardsHandler } from "./cards.ts";
import { evidencePack } from "./evidence.ts";
import { LiveRunner, liveHandler } from "./live.ts";
import { liveConfigFromEnv, livePorts } from "./live-ports.ts";
import { onboardHandler } from "./onboard.ts";
import { type IdProofs, ownerProofHandler } from "./ownerproof.ts";
import { isExempt, POLICY_FILE, type Policy, parsePolicy } from "./policy.ts";
import { ProofRunner, proofHandler, storeInputs } from "./proofserver.ts";
import { KeyedQueue } from "./queue.ts";
import {
  COMMENT_MARKER,
  checkOutput,
  commentBody,
  conclusionOf,
  type DepositState,
  explorerTx,
  outcomeOf,
  RECHECK_ACTION,
  type Refund,
} from "./report.ts";
import { siteHandler } from "./site.ts";
import { standingHandler } from "./standing.ts";
import { openStore, type Store } from "./store.ts";
import { addVouch, findEntry, isGithubLogin, VOUCH_FILES } from "./vouch.ts";
import { type X402Setup, x402FromEnv, x402Handler } from "./x402.ts";

export const CHECK_NAME = "Verified by Concordium";

type Octokit = Context["octokit"];

/** Enough to act on one PR, whichever webhook it came from. */
type Gh = { octokit: Octokit; owner: string; repo: string; number: number };

type PrInfo = {
  number: number;
  state: string;
  headSha: string;
  author: string;
  association?: string;
  labels: string[];
};

export type AppDeps = {
  registry?: Registry;
  /** Mainnet's registry, read only. null: off. Left out: from the environment, or off when registry is given. */
  mainnet?: Registry | null;
  store?: Store;
  queue?: KeyedQueue;
  /** null: no deposit contract. Left out: built from the environment on first use. */
  deposits?: DepositClient | null;
  /** Left out: Concordium, posting only when OPERATOR_WALLET_EXPORT is set. */
  anchorer?: Anchorer;
  /** null: no bounty account. Left out: built from the environment on first use. */
  bounties?: Bounties | null;
  /** Repos the bounty account pays on, as owner/name. null: every repo. Left out: BOUNTY_REPOS. */
  bountyRepos?: string[] | null;
};

/** Pays bounties in one token. */
export type Bounties = BountyClient & { tokenId: string };

const ccd = (micro: bigint) => `${Number(micro) / 1_000_000} CCD`;

/** Concordium ID proofs for agent owners, anchored by the operator account, if it is set. */
function idProofsFromEnv(env = process.env): IdProofs | null {
  if (!env.OPERATOR_WALLET_EXPORT) return null;
  const service = new IdProofService(loadWalletFile(env.OPERATOR_WALLET_EXPORT));
  return {
    createRequest: (opts) => service.createRequest(opts),
    parsePresentation,
    check: (id, request, presentation, expect) =>
      service.check(
        id,
        request as Parameters<IdProofService["check"]>[1],
        presentation as Parameters<IdProofService["check"]>[2],
        expect,
      ),
    anchorRecord: (record) =>
      service.anchorRecord(record as Parameters<IdProofService["anchorRecord"]>[0]),
  };
}

/** Deposit client from DEPOSIT_CONTRACT, OPERATOR_WALLET_EXPORT and VERDICT_SIGNING_KEY, if all set. */
export function depositClientFromEnv(env: NodeJS.ProcessEnv = process.env): DepositClient | null {
  const { DEPOSIT_CONTRACT, OPERATOR_WALLET_EXPORT, VERDICT_SIGNING_KEY } = env;
  if (!DEPOSIT_CONTRACT || !OPERATOR_WALLET_EXPORT || !VERDICT_SIGNING_KEY) return null;
  const [index, subindex] = DEPOSIT_CONTRACT.split(",").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(subindex)) return null;
  const contract = { index: index as number, subindex: subindex as number };
  const operatorWallet = loadWalletFile(OPERATOR_WALLET_EXPORT);
  const sponsor = env.SPONSOR_WALLET_EXPORT
    ? new SponsorService(loadWalletFile(env.SPONSOR_WALLET_EXPORT), {
        depositContract: contract,
        operatorAccount: operatorWallet.address,
      })
    : undefined;
  return new ConcordiumDepositClient({
    contract,
    operatorWallet,
    verdictSeedHex: VERDICT_SIGNING_KEY,
    sponsor,
  });
}

/**
 * Bounty payer from BOUNTY_WALLET_EXPORT. The fee is sponsored by SPONSOR_WALLET_EXPORT, or by the
 * operator when there is no separate sponsor.
 */
export function bountyClientFromEnv(env: NodeJS.ProcessEnv = process.env): Bounties | null {
  if (!env.BOUNTY_WALLET_EXPORT) return null;
  const payer = loadWalletFile(env.BOUNTY_WALLET_EXPORT);
  const sponsorExport = env.SPONSOR_WALLET_EXPORT ?? env.OPERATOR_WALLET_EXPORT;
  const tokenId = env.BOUNTY_TOKEN || BOUNTY_TOKEN;
  const [index = 0, subindex = 0] = (env.DEPOSIT_CONTRACT ?? "").split(",").map(Number);
  const sponsor = sponsorExport
    ? new SponsorService(loadWalletFile(sponsorExport), {
        depositContract: { index, subindex },
        bountyAccount: payer.address,
        bountyToken: tokenId,
      })
    : undefined;
  return new ConcordiumBountyClient({ payer, tokenId, sponsor });
}

/**
 * BOUNTY_REPOS, comma separated owner/name. A public instance sets it so that a stranger who
 * installs the app cannot pay bounties out of the operator's account.
 */
export function bountyReposFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const repos = (env.BOUNTY_REPOS ?? "")
    .split(",")
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  return repos.length ? repos : null;
}

/**
 * Mainnet's Agent Registry, so agents registered there are recognised. Byline only reads it.
 * Off with MAINNET_READS=off, or when Byline itself already runs on mainnet.
 */
export function mainnetRegistryFromEnv(env: NodeJS.ProcessEnv = process.env): Registry | null {
  const home = registryConfigFromEnv(env);
  if (env.MAINNET_READS === "off" || home.network === "mainnet") return null;
  return new RegistryClient({ ...MAINNET, baseUrl: home.baseUrl, namespace: home.namespace });
}

type JudgeDeps = {
  registry: Registry;
  mainnet?: Registry | null;
  store: Store;
  deposits: DepositClient | null;
};

export function createApp(deps: AppDeps = {}) {
  let registry = deps.registry;
  let mainnet = deps.mainnet !== undefined ? deps.mainnet : deps.registry ? null : undefined;
  let store = deps.store;
  let deposits = deps.deposits;
  let anchorer = deps.anchorer;
  let bounties = deps.bounties;
  const bountyRepos = deps.bountyRepos !== undefined ? deps.bountyRepos : bountyReposFromEnv();

  return (app: Probot, options?: ApplicationFunctionOptions) => {
    const queue =
      deps.queue ?? new KeyedQueue((key, err) => app.log.error({ err, key }, "task failed"));
    const getStore = () => {
      store ??= openStore(
        process.env.DATABASE_PATH ?? "./data/byline.sqlite",
        process.env.SEED_LOG,
      );
      return store;
    };
    const getRegistry = () => {
      registry ??= cachedRegistry(new RegistryClient(registryConfigFromEnv()));
      return registry;
    };
    const getMainnet = () => {
      if (mainnet === undefined) {
        const client = mainnetRegistryFromEnv();
        mainnet = client && cachedRegistry(client);
      }
      return mainnet;
    };
    // Badge reads go to the network that minted the badge.
    const reader = (home: Registry) => new NetworkRegistry(home, getMainnet());
    const getDeposits = () => {
      if (deposits === undefined) deposits = depositClientFromEnv();
      return deposits;
    };
    const getBounties = () => {
      if (bounties === undefined) bounties = bountyClientFromEnv();
      return bounties;
    };
    const operatorExport = process.env.OPERATOR_WALLET_EXPORT;
    // The account that sends the anchors, which every anchor check compares against.
    const operatorAccount = operatorExport ? loadWalletFile(operatorExport).address : undefined;
    const getAnchorer = () => {
      // Without the operator wallet it can still read anchors back for "verify against chain".
      anchorer ??= new ConcordiumAnchorer(operatorExport ? loadWalletFile(operatorExport) : null);
      return anchorer;
    };
    if (!deps.anchorer && operatorExport) {
      const seconds = Number(process.env.ANCHOR_INTERVAL_SEC) || 300;
      startAnchoring(getStore, getAnchorer(), seconds * 1000, app.log);
      app.log.info({ seconds }, "anchoring the log on Concordium");
    }

    /**
     * Claims the delivery, replies to GitHub at once (it gives up after 10s) and runs the work
     * in the PR's queue. A failed run releases the claim so a redelivery can retry it.
     */
    const schedule = (context: Context, gh: Gh, work: () => Promise<void>): boolean => {
      const db = getStore();
      if (!db.claimDelivery(context.id, context.name)) {
        context.log.info({ delivery: context.id }, "duplicate delivery, skipped");
        return false;
      }
      queue.enqueue(prKey(gh.owner, gh.repo, gh.number), async () => {
        try {
          await work();
        } catch (err) {
          db.releaseDelivery(context.id);
          throw err;
        }
      });
      return true;
    };

    // Public standing API. Only a real server has addHandler; tests call the handler directly.
    try {
      options?.addHandler(
        standingHandler(
          getStore,
          () => reader(getRegistry()),
          getAnchorer,
          () => operatorAccount,
        ),
      );
      let x402: Promise<X402Setup | null> | undefined;
      const getX402 = () => {
        x402 ??= x402FromEnv()
          .then((s) => {
            if ("disabled" in s) app.log.info(`x402 standing is off: ${s.disabled}`);
            return "disabled" in s ? null : s;
          })
          .catch((err) => {
            app.log.error({ err }, "x402 setup failed, will retry");
            x402 = undefined;
            return null;
          });
        return x402;
      };
      options?.addHandler(x402Handler(getStore, getX402));
      // Card hosting reads the chain fresh: a cached entry could still hold the old hash.
      const publicUrl = process.env.PUBLIC_URL;
      const fresh = () => new RegistryClient(registryConfigFromEnv());
      options?.addHandler(
        siteHandler(
          getStore,
          () => reader(fresh()),
          publicUrl,
          (a) => identityProvidersOf(a),
        ),
      );
      if (options?.addHandler) {
        const [index = 13265, subindex = 0] = (process.env.DEPOSIT_CONTRACT ?? "13265,0")
          .split(",")
          .map(Number);
        const chain = new ConcordiumReader({ index, subindex });
        const proof = new ProofRunner(
          () => storeInputs(getStore(), publicUrl, operatorAccount),
          () => ({ chain, checkBadge: (b) => reader(fresh()).checkBadge(b) }),
          app.log,
        );
        options.addHandler(proofHandler(getStore, proof, operatorAccount));
        proof.start();
      }
      if (publicUrl) {
        options?.addHandler(cardsHandler(getStore, fresh, publicUrl));
        const mcp = new ConcordiumMcpClient({ network: "testnet" });
        options?.addHandler(
          onboardHandler(() => ({ mcp, registry: fresh(), store: getStore(), publicUrl })),
        );
        let idProofs: IdProofs | null | undefined;
        const getIdProofs = () => {
          if (idProofs === undefined) idProofs = idProofsFromEnv();
          return idProofs;
        };
        options?.addHandler(ownerProofHandler(getStore, fresh, getIdProofs, publicUrl));
      }
      let live: LiveRunner | null | undefined;
      options?.addHandler(
        liveHandler(() => {
          if (live === undefined) live = liveRunnerFromEnv(app, getStore, getDeposits);
          return live;
        }),
      );
    } catch {
      app.log.debug("no HTTP server, standing API not mounted");
    }

    const judgeDeps = () => ({
      registry: getRegistry(),
      mainnet: getMainnet(),
      store: getStore(),
      deposits: getDeposits(),
    });

    app.on(
      ["pull_request.opened", "pull_request.synchronize", "pull_request.reopened"],
      async (context) => {
        const pr = context.payload.pull_request;
        if (isOwnVouchPr(pr, context.payload.repository.full_name)) return;
        const gh = { octokit: context.octokit, ...context.repo(), number: pr.number };
        const info: PrInfo = {
          number: pr.number,
          state: pr.state,
          headSha: pr.head.sha,
          author: pr.user?.login ?? "",
          association: pr.author_association,
          labels: (pr.labels ?? []).map((l) => l.name),
        };
        schedule(context, gh, () =>
          judge(gh, info, () => loadPolicy(context), context.id, judgeDeps()),
        );
      },
    );

    // The deposit is paid on chain, so GitHub sends nothing; this button asks Byline to look again.
    app.on(["check_run.requested_action", "check_run.rerequested"], async (context) => {
      const run = context.payload.check_run;
      if (run.name !== CHECK_NAME) return;
      if (
        context.payload.action === "requested_action" &&
        context.payload.requested_action?.identifier !== RECHECK_ACTION
      ) {
        return;
      }
      const number =
        run.pull_requests[0]?.number ??
        (await openPrWithHead(context.octokit, context.repo(), run.head_sha));
      if (!number) return;
      const gh = { octokit: context.octokit, ...context.repo(), number };
      schedule(context, gh, () => recheck(gh, () => loadPolicy(context), context.id, judgeDeps()));
    });

    app.on("pull_request.closed", async (context) => {
      const pr = context.payload.pull_request;
      const gh = { octokit: context.octokit, ...context.repo(), number: pr.number };
      const merged = pr.merged === true;
      const claimed = schedule(context, gh, () =>
        settleOnClose(gh, merged, pr.user?.login ?? "", getStore(), getDeposits()),
      );
      // Its own task, so a failed Vouch PR never holds up or repeats a refund. It is safe to
      // redo: an existing branch or entry makes it a no op.
      if (claimed && merged) {
        queue.enqueue(prKey(gh.owner, gh.repo, gh.number), () =>
          vouchSync(gh, () => loadPolicy(context), getStore()),
        );
      }
    });

    app.on("issue_comment.created", async (context) => {
      const { issue, comment } = context.payload;
      if (!issue.pull_request || comment.user?.type === "Bot") return;
      const [command, sub, arg] = comment.body.trim().split(/\s+/);
      if (command?.toLowerCase() !== "/byline") return;
      const gh = { octokit: context.octokit, ...context.repo(), number: issue.number };
      const commenter = comment.user?.login ?? "";
      if (sub?.toLowerCase() === "spam") {
        schedule(context, gh, async () => markSpam(gh, commenter, getStore(), getDeposits()));
      } else if (sub?.toLowerCase() === "bounty") {
        schedule(context, gh, async () =>
          payBounty(gh, commenter, arg ?? "", () => loadPolicy(context), {
            store: getStore(),
            registry: getRegistry(),
            bounties: getBounties(),
            bountyRepos,
          }),
        );
      } else if (sub?.toLowerCase() === "recheck") {
        // The button only exists in GitHub's web page, so agents working through the API ask here.
        schedule(context, gh, async () => {
          const author = issue.user?.login ?? "";
          const isAuthor = commenter !== "" && commenter.toLowerCase() === author.toLowerCase();
          if (!isAuthor && !(await canWrite(gh, commenter))) return;
          await recheck(gh, () => loadPolicy(context), context.id, judgeDeps());
        });
      } else if (sub?.toLowerCase() === "report") {
        schedule(context, gh, async () =>
          postReport(gh, commenter, issue.user?.login ?? "", getStore()),
        );
      }
    });
  };
}

export default createApp();

/**
 * GitHub leaves check_run.pull_requests empty when the PR comes from a fork, which is how most
 * agents open PRs, so find the open PR whose head is the checked commit.
 */
async function openPrWithHead(
  octokit: Octokit,
  repo: { owner: string; repo: string },
  headSha: string,
): Promise<number | undefined> {
  const open = await octokit.paginate(octokit.rest.pulls.list, {
    ...repo,
    state: "open",
    per_page: 100,
  });
  return open.find((p) => p.head.sha === headSha)?.number;
}

/** Judges an open PR again, for the Re-check button and `/byline recheck`. */
async function recheck(
  gh: Gh,
  loadPolicyFile: () => Promise<Policy>,
  delivery: string,
  deps: JudgeDeps,
): Promise<void> {
  const { data: pr } = await gh.octokit.rest.pulls.get({
    owner: gh.owner,
    repo: gh.repo,
    pull_number: gh.number,
  });
  if (pr.state !== "open") return;
  const info: PrInfo = {
    number: gh.number,
    state: pr.state,
    headSha: pr.head.sha,
    author: pr.user?.login ?? "",
    association: pr.author_association,
    labels: pr.labels.map((l) => l.name ?? ""),
  };
  await judge(gh, info, loadPolicyFile, delivery, deps);
}

async function loadPolicy(context: Context): Promise<Policy> {
  return parsePolicy(await context.config(POLICY_FILE));
}

/** What the repo asks the owner to prove that none of their proofs for this agent cover. */
function missingOwnerProof(policy: Policy, store: Store, badge: string, owner: string): string[] {
  if (!policy.ownerProof.length) return [];
  const proved = store.ownerProved(badge, owner);
  return policy.ownerProof.map((s) => OWNER_PROOF_LABELS[s]).filter((l) => !proved.has(l));
}

function depositRequired(policy: Policy, store: Store, badge: string): boolean {
  switch (policy.deposit.requiredFor) {
    case "all":
      return true;
    case "new_agents":
      // New until it has a merged PR anywhere; an agent once flagged as spam pays again.
      return !store.agentHas("merged", badge) || store.agentHas("spam", badge);
    case "none":
      return false;
  }
}

async function depositState(
  verdict: Verdict,
  key: string,
  policy: Policy,
  deposits: DepositClient | null,
): Promise<DepositState> {
  if (verdict.kind !== "verified") return { state: "not_required" };
  if (!deposits) return { state: "unconfigured" };
  const token = verdict.agent.tokenId;
  const req = {
    minMicroCcd: policy.deposit.minMicroCcd,
    forfeitTo: policy.maintainerAccount ?? null,
  };
  let info: DepositInfo;
  try {
    info = await deposits.info(key, token);
  } catch {
    return { state: "unreachable" };
  }
  if (depositSatisfies(info, req)) return { state: "held", amountMicroCcd: info.amountMicroCcd };
  let refunded: Refund | undefined;
  if (info.status === "held") {
    // A deposit with the wrong terms blocks a new one, so Byline hands it back to whoever paid.
    const why = heldMismatch(info, req);
    try {
      const { txHash } = await deposits.release(key, token, info.round);
      refunded = { amountMicroCcd: info.amountMicroCcd, txHash, why };
    } catch {
      return {
        state: "blocked",
        why: `A deposit is held for this PR, but it does not count: ${why}. Byline could not refund it just now. Press **Re-check deposit** to try again.`,
      };
    }
  }
  return {
    state: "missing",
    prKey: key,
    minMicroCcd: policy.deposit.minMicroCcd,
    agentToken: token,
    forfeitTo: req.forfeitTo,
    contract: process.env.DEPOSIT_CONTRACT,
    ...(refunded ? { refunded } : {}),
  };
}

/** Why a held deposit does not count. */
function heldMismatch(
  info: DepositInfo,
  req: { minMicroCcd: bigint; forfeitTo: string | null },
): string {
  const named = (a: string | null) => (a ? `\`${a}\`` : "no account");
  const why: string[] = [];
  if (info.amountMicroCcd < req.minMicroCcd) {
    why.push(
      `it is ${ccd(info.amountMicroCcd)}, below this repo's minimum of ${ccd(req.minMicroCcd)}`,
    );
  }
  if (info.forfeitTo !== req.forfeitTo) {
    why.push(
      `a forfeit would pay ${named(info.forfeitTo)}, but this repo's \`maintainer_account\` is ${named(req.forfeitTo)}`,
    );
  }
  return why.join("; ");
}

async function judge(
  gh: Gh,
  pr: PrInfo,
  loadPolicyFile: () => Promise<Policy>,
  delivery: string,
  deps: JudgeDeps,
): Promise<void> {
  const { octokit, owner, repo } = gh;
  const key = prKey(owner, repo, pr.number);
  const commits = await octokit.paginate(octokit.rest.pulls.listCommits, {
    owner,
    repo,
    pull_number: pr.number,
    per_page: 100,
  });
  const signatures = commits.map((c) =>
    isGithubMerge(c)
      ? { sha: c.sha, status: "github_merge" as const }
      : checkCommit(c.sha, c.commit.verification),
  );
  const policy = await loadPolicyFile();
  let verdict = await decide({ commits: signatures, prAuthor: pr.author }, deps.registry, {
    mainnet: deps.mainnet ?? undefined,
  });
  const missing =
    verdict.kind === "verified"
      ? missingOwnerProof(policy, deps.store, verdict.agent.badge, verdict.agent.ownerAccount)
      : [];
  if (verdict.kind === "verified" && !missing.length && policy.ownerProof.includes("business")) {
    const b = deps.store.ownerBusiness(verdict.agent.badge, verdict.agent.ownerAccount);
    if (b)
      verdict = { ...verdict, business: b.country ? `${b.legalName}, ${b.country}` : b.legalName };
  }
  if (verdict.kind === "verified" && missing.length) {
    const site = process.env.PUBLIC_URL;
    const extra = policy.ownerProof.filter((s) => !BASE_OWNER_PROOF.includes(s));
    const need = extra.length ? `&need=${extra.join(",")}` : "";
    verdict = {
      kind: "owner_unproven",
      agent: verdict.agent,
      needs: missing,
      ...(site ? { proveUrl: `${site}/verify?prove=${verdict.agent.badge}${need}` } : {}),
    };
  }
  const outcome = outcomeOf(verdict, isExempt(policy, pr.author, pr.association));

  const deposit: DepositState =
    outcome === "verified" &&
    verdict.kind === "verified" &&
    depositRequired(policy, deps.store, verdict.agent.badge)
      ? verdict.agent.network === "mainnet"
        ? { state: "mainnet" }
        : await depositState(verdict, key, policy, deps.deposits)
      : { state: "not_required" };
  const conclusion = conclusionOf(outcome, deposit);
  const offerRecheck =
    deposit.state === "missing" || deposit.state === "blocked" || deposit.state === "unreachable";

  await octokit.rest.checks.create({
    owner,
    repo,
    name: CHECK_NAME,
    head_sha: pr.headSha,
    status: "completed",
    conclusion,
    output: checkOutput(verdict, outcome, signatures, deposit),
    ...(offerRecheck
      ? {
          actions: [
            {
              label: "Re-check deposit",
              description: "Look for the deposit again",
              identifier: RECHECK_ACTION,
            },
          ],
        }
      : {}),
  });

  const close = outcome === "enforced" && policy.onUnverified === "close" && pr.state === "open";
  if (outcome === "verified") {
    await addLabel(gh, policy.labels.verified);
    await removeLabel(gh, pr, policy.labels.unverified);
    await updateExistingComment(gh, verdict);
  } else if (outcome === "enforced") {
    await addLabel(gh, policy.labels.unverified);
    await removeLabel(gh, pr, policy.labels.verified);
    await upsertComment(gh, commentBody(verdict, close));
    if (close) {
      await octokit.rest.pulls.update({ owner, repo, pull_number: pr.number, state: "closed" });
    }
  }
  // Registry down or an exempt collaborator: the check says why, nothing else changes.

  if (deposit.state === "missing" && deposit.refunded && verdict.kind === "verified") {
    deps.store.appendEvent({
      kind: "released",
      repo: `${owner}/${repo}`,
      pr: pr.number,
      headSha: pr.headSha,
      body: {
        badge: verdict.agent.badge,
        txHash: deposit.refunded.txHash,
        amountMicroCcd: String(deposit.refunded.amountMicroCcd),
        merged: false,
        reason: deposit.refunded.why,
        depositContract: process.env.DEPOSIT_CONTRACT,
      },
    });
  }

  deps.store.appendEvent({
    kind: "verdict",
    repo: `${owner}/${repo}`,
    pr: pr.number,
    headSha: pr.headSha,
    body: {
      verdict,
      outcome,
      author: pr.author,
      closed: close,
      deposit: deposit.state,
      // The proof page checks each deposit in the contract it was made on.
      ...(deposit.state === "held" ? { depositContract: process.env.DEPOSIT_CONTRACT } : {}),
      conclusion,
      delivery,
      commits: signatures,
    },
  });
}

function verifiedBadge(store: Store, repoFull: string, pr: number) {
  const last = store.latestVerdict(repoFull, pr);
  const verdict = last?.body.verdict as Verdict | undefined;
  const agent = verdict?.kind === "verified" ? verdict.agent : undefined;
  return { badge: agent?.badge, login: agent?.githubLogin, headSha: last?.headSha ?? "" };
}

/** The agent whose deposit a PR would hold: the one in its latest verified verdict. */
function agentTokenOf(store: Store, repoFull: string, pr: number): string | undefined {
  const verdicts = store.eventsForPr(repoFull, pr).filter((e) => e.kind === "verdict");
  for (const e of verdicts.reverse()) {
    const verdict = e.body.verdict as Verdict | undefined;
    if (verdict?.kind === "verified") return verdict.agent.tokenId;
  }
  return undefined;
}

/** Any close refunds a held deposit: a declined PR must not lock the agent's CCD for good. */
async function settleOnClose(
  gh: Gh,
  merged: boolean,
  author: string,
  store: Store,
  deposits: DepositClient | null,
): Promise<void> {
  const repoFull = `${gh.owner}/${gh.repo}`;
  const { badge, headSha } = verifiedBadge(store, repoFull, gh.number);
  const base = { repo: repoFull, pr: gh.number, headSha };
  if (merged && badge) store.appendEvent({ ...base, kind: "merged", body: { badge, author } });
  if (!deposits) return;

  const token = agentTokenOf(store, repoFull, gh.number);
  if (!token) return;
  const key = prKey(gh.owner, gh.repo, gh.number);
  const info = await deposits.info(key, token);
  if (info.status !== "held") return;
  const { txHash } = await deposits.release(key, token, info.round);
  store.appendEvent({
    ...base,
    kind: "released",
    body: {
      badge,
      txHash,
      amountMicroCcd: String(info.amountMicroCcd),
      merged,
      depositContract: process.env.DEPOSIT_CONTRACT,
    },
  });
  await comment(
    gh,
    `**Byline:** refunded the ${ccd(info.amountMicroCcd)} deposit to the account that paid it. [Transaction](${explorerTx(txHash)})`,
  );
}

const VOUCH_BRANCH_PREFIX = "byline/vouch-";
const vouchBranch = (login: string) => `${VOUCH_BRANCH_PREFIX}${login.toLowerCase()}`;

/** Byline's own Vouch PR: a bot, from a branch in the repo itself, which only writers can push. */
function isOwnVouchPr(
  pr: {
    user?: { type?: string } | null;
    head: { ref: string; repo?: { full_name: string } | null };
  },
  repoFull: string,
): boolean {
  return (
    pr.user?.type === "Bot" &&
    pr.head.ref.startsWith(VOUCH_BRANCH_PREFIX) &&
    pr.head.repo?.full_name === repoFull
  );
}

/**
 * After a verified agent's PR is merged, opens a PR adding the agent to the repo's Vouch file.
 * It never creates the file, never touches a handle already listed (vouched or denounced), and
 * leaves it alone if its branch exists, so a maintainer who closed the PR is not asked again.
 */
async function vouchSync(
  gh: Gh,
  loadPolicyFile: () => Promise<Policy>,
  store: Store,
): Promise<void> {
  const { octokit, owner, repo, number } = gh;
  const repoFull = `${owner}/${repo}`;
  const { badge, login, headSha } = verifiedBadge(store, repoFull, number);
  if (!badge || !login || !isGithubLogin(login)) return;
  const policy = await loadPolicyFile();
  if (!policy.vouch.enabled) return;

  const { data: repoInfo } = await octokit.rest.repos.get({ owner, repo });
  const base = repoInfo.default_branch;
  let file: { path: string; sha: string; text: string } | undefined;
  for (const path of policy.vouch.file ? [policy.vouch.file] : VOUCH_FILES) {
    const found = await getFile(gh, path, base);
    if (found) {
      file = found;
      break;
    }
  }
  if (!file || findEntry(file.text, login)) return;

  const branch = vouchBranch(login);
  if (await refExists(gh, branch)) return;
  const { data: baseRef } = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${base}` });
  await octokit.rest.git.createRef({
    owner,
    repo,
    ref: `refs/heads/${branch}`,
    sha: baseRef.object.sha,
  });
  await octokit.rest.repos.createOrUpdateFileContents({
    owner,
    repo,
    path: file.path,
    branch,
    sha: file.sha,
    message: `chore: vouch for ${login}, verified via Concordium`,
    content: Buffer.from(
      addVouch(file.text, login, `verified via Concordium agent ${badge}`),
    ).toString("base64"),
  });
  const { data: created } = await octokit.rest.pulls.create({
    owner,
    repo,
    head: branch,
    base,
    title: `Vouch for ${login} (verified via Concordium)`,
    body: [
      `Byline suggests adding \`${login}\` to \`${file.path}\`.`,
      "",
      `Its PR #${number} was merged, and every commit in it was signed by Concordium agent \`${badge}\`, which passed the Verified by Concordium checks. A verified human stands behind the agent.`,
      "",
      "Merge this to vouch for the agent, or close it and Byline will not ask again.",
    ].join("\n"),
  });
  store.appendEvent({
    kind: "vouch_pr",
    repo: repoFull,
    pr: number,
    headSha,
    body: { badge, login, file: file.path, vouchPr: created.number, url: created.html_url },
  });
}

async function getFile(gh: Gh, path: string, ref: string) {
  try {
    const { data } = await gh.octokit.rest.repos.getContent({
      owner: gh.owner,
      repo: gh.repo,
      path,
      ref,
    });
    if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return undefined;
    return { path, sha: data.sha, text: Buffer.from(data.content, "base64").toString("utf8") };
  } catch (err) {
    if ((err as { status?: number }).status === 404) return undefined;
    throw err;
  }
}

async function refExists(gh: Gh, branch: string): Promise<boolean> {
  try {
    await gh.octokit.rest.git.getRef({ owner: gh.owner, repo: gh.repo, ref: `heads/${branch}` });
    return true;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return false;
    throw err;
  }
}

const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/**
 * The live run on the judges page, when LIVE_* is set. The maintainer side acts as the Byline app
 * itself, on PRs the run opened, so a judge can merge or mark spam without a GitHub account.
 */
function liveRunnerFromEnv(
  app: Probot,
  getStore: () => Store,
  getDeposits: () => DepositClient | null,
): LiveRunner | null {
  const config = liveConfigFromEnv();
  if (!config) return null;
  const [owner = "", repo = ""] = config.repo.split("/");
  let installationId: number | undefined;
  const octokit = async () => {
    if (installationId === undefined) {
      const appClient = await app.auth();
      installationId = (await appClient.rest.apps.getRepoInstallation({ owner, repo })).data.id;
    }
    return app.auth(installationId);
  };
  const policy = async (o: Octokit) => {
    const { config: file } = await o.config.get({ owner, repo, path: `.github/${POLICY_FILE}` });
    return parsePolicy(file);
  };
  const ports = livePorts(config, {
    octokit,
    depositMicroCcd: async (o) => (await policy(o)).deposit.minMicroCcd,
    maintainerAccount: async (o) => (await policy(o)).maintainerAccount ?? null,
    markSpam: (o, number) =>
      markSpam(
        { octokit: o, owner, repo, number },
        "a judge, from the live run",
        getStore(),
        getDeposits(),
        true,
      ),
  });
  return new LiveRunner(ports, getStore, {
    runsPerHour: Number(process.env.LIVE_RUNS_PER_HOUR) || 6,
    log: (msg, err) => app.log.error({ err }, msg),
  });
}

async function markSpam(
  gh: Gh,
  commenter: string,
  store: Store,
  deposits: DepositClient | null,
  /** Byline's own live run, where the judge plays the maintainer on a PR the run opened. */
  trusted = false,
): Promise<void> {
  const { octokit, owner, repo, number } = gh;
  // Only people who can push may flag spam; anyone else's command is ignored.
  if (!trusted && !(await canWrite(gh, commenter))) return;

  const repoFull = `${owner}/${repo}`;
  const { badge, headSha } = verifiedBadge(store, repoFull, number);
  const key = prKey(owner, repo, number);
  const lines = [`**Byline:** marked as spam by \`${commenter}\`.`];
  let txHash: string | undefined;
  let amountMicroCcd: string | undefined;

  if (!deposits) {
    lines.push("No deposit contract is configured, so there was no deposit to forfeit.");
  } else {
    const token = agentTokenOf(store, repoFull, number);
    const info = token ? await deposits.info(key, token) : undefined;
    if (!token || !info || info.status !== "held") {
      lines.push("There was no held deposit for this PR.");
    } else if (!info.forfeitTo) {
      lines.push(
        "A deposit is held, but it names no maintainer account to pay, so it stays held until it is refunded.",
      );
    } else {
      txHash = (await deposits.forfeit(key, token, info.round)).txHash;
      amountMicroCcd = String(info.amountMicroCcd);
      lines.push(
        `The ${ccd(info.amountMicroCcd)} deposit was paid to \`${info.forfeitTo}\`, the maintainer account named when it was deposited. [Transaction](${explorerTx(txHash)})`,
      );
    }
  }

  store.appendEvent({
    kind: "spam",
    repo: repoFull,
    pr: number,
    headSha,
    body: {
      badge,
      by: commenter,
      txHash,
      amountMicroCcd,
      ...(txHash ? { depositContract: process.env.DEPOSIT_CONTRACT } : {}),
    },
  });
  const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
  if (pr.state === "open") {
    await octokit.rest.pulls.update({ owner, repo, pull_number: number, state: "closed" });
  }
  await comment(gh, lines.join("\n\n"));
}

const AMOUNT = /^\d+(\.\d{1,6})?$/;

/**
 * `/byline bounty <amount>`: someone who can push pays the verified agent behind a merged PR, in
 * the bounty token, to the wallet on the agent's card. One bounty per PR.
 */
async function payBounty(
  gh: Gh,
  commenter: string,
  amount: string,
  loadPolicyFile: () => Promise<Policy>,
  deps: {
    store: Store;
    registry: Registry;
    bounties: Bounties | null;
    bountyRepos: string[] | null;
  },
): Promise<void> {
  if (!(await canWrite(gh, commenter))) return;
  const say = (text: string) => comment(gh, `**Byline:** ${text}`);
  const policy = await loadPolicyFile();
  const { bounties, store, registry } = deps;
  if (!policy.bounty.enabled) {
    return say(
      "bounties are not turned on for this repo (`bounty.enabled` in `.github/byline.yml`).",
    );
  }
  if (!bounties) return say("this Byline instance has no bounty account set up.");
  if (deps.bountyRepos && !deps.bountyRepos.includes(`${gh.owner}/${gh.repo}`.toLowerCase())) {
    return say(
      "this Byline instance's bounty account only pays on the repos its operator chose, and this is not one of them. To pay bounties here, run Byline with your own bounty account.",
    );
  }
  const token = bounties.tokenId;
  if (!AMOUNT.test(amount) || Number(amount) <= 0) {
    return say("usage: `/byline bounty <amount>`, for example `/byline bounty 5`.");
  }
  if (Number(amount) > policy.bounty.maxAmount) {
    return say(`the largest bounty this repo allows is ${policy.bounty.maxAmount} ${token}.`);
  }

  const { octokit, owner, repo, number } = gh;
  const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
  if (!pr.merged) return say("bounties are paid on merged pull requests only.");
  const repoFull = `${owner}/${repo}`;
  const last = store.latestVerdict(repoFull, number);
  const verdict = last?.body.verdict as Verdict | undefined;
  if (verdict?.kind !== "verified") {
    return say("this pull request was not from a verified agent, so there is no agent to pay.");
  }
  if (store.eventsForPr(repoFull, number).some((e) => e.kind === "bounty")) {
    return say("a bounty was already paid for this pull request.");
  }

  if (verdict.agent.network === "mainnet") {
    return say(
      "this agent is registered on Concordium mainnet. Byline only reads mainnet so far and pays bounties on testnet, so it cannot pay this agent here.",
    );
  }

  // The payout wallet is read live from the agent's card, so the owner can change it.
  const agent = verdict.agent;
  let wallet: string;
  try {
    const record = await registry.agentByKey(agent.pubKeyHex);
    const card = record?.agentUri ? await registry.fetchCard(record.agentUri) : undefined;
    wallet = card?.agentWallet ?? agent.ownerAccount;
  } catch (err) {
    if (!(err instanceof RegistryUnreachable)) throw err;
    return say(
      "could not reach the Concordium registry to find the agent's wallet. Try again in a minute.",
    );
  }

  let txHash: string;
  try {
    txHash = (await bounties.pay(prKey(owner, repo, number), wallet, amount)).txHash;
  } catch (err) {
    if (err instanceof BountyRefused) return say(`no bounty was paid. ${err.message}`);
    throw err;
  }
  store.appendEvent({
    kind: "bounty",
    repo: repoFull,
    pr: number,
    headSha: last?.headSha ?? "",
    body: { badge: agent.badge, amount, token, to: wallet, txHash, by: commenter },
  });
  await say(
    `paid a bounty of ${amount} ${token} to agent \`${agent.badge}\` at \`${wallet}\`, requested by \`${commenter}\`. Byline paid the transaction fee. [Transaction](${explorerTx(txHash)})`,
  );
}

async function canWrite(gh: Gh, login: string): Promise<boolean> {
  const { data: perm } = await gh.octokit.rest.repos.getCollaboratorPermissionLevel({
    owner: gh.owner,
    repo: gh.repo,
    username: login,
  });
  return WRITE_PERMISSIONS.has(perm.role_name ?? perm.permission);
}

/** `/byline report`: the evidence pack for this PR, for its author or anyone who can push. */
async function postReport(gh: Gh, commenter: string, prAuthor: string, store: Store) {
  const isAuthor = commenter.toLowerCase() === prAuthor.toLowerCase() && commenter !== "";
  if (!isAuthor && !(await canWrite(gh, commenter))) return;
  const repoFull = `${gh.owner}/${gh.repo}`;
  const events = store.eventsForPr(repoFull, gh.number);
  await comment(
    gh,
    evidencePack({
      repo: repoFull,
      pr: gh.number,
      events,
      logHead: store.head(),
      brokenAt: store.verifyChain(),
      requestedBy: commenter,
      publicUrl: process.env.PUBLIC_URL || undefined,
      anchors: new Map(
        events.flatMap((e) => {
          const a = anchorOf(store, e);
          return a ? [[e.seq, a] as const] : [];
        }),
      ),
    }),
  );
}

async function comment(gh: Gh, body: string): Promise<void> {
  await gh.octokit.rest.issues.createComment({
    owner: gh.owner,
    repo: gh.repo,
    issue_number: gh.number,
    body,
  });
}

async function addLabel(gh: Gh, label: string): Promise<void> {
  await gh.octokit.rest.issues.addLabels({
    owner: gh.owner,
    repo: gh.repo,
    issue_number: gh.number,
    labels: [label],
  });
}

async function removeLabel(gh: Gh, pr: PrInfo, label: string): Promise<void> {
  if (!pr.labels.includes(label)) return;
  try {
    await gh.octokit.rest.issues.removeLabel({
      owner: gh.owner,
      repo: gh.repo,
      issue_number: gh.number,
      name: label,
    });
  } catch (err) {
    if ((err as { status?: number }).status !== 404) throw err;
  }
}

async function findComment(gh: Gh): Promise<number | undefined> {
  const comments = await gh.octokit.paginate(gh.octokit.rest.issues.listComments, {
    owner: gh.owner,
    repo: gh.repo,
    issue_number: gh.number,
    per_page: 100,
  });
  const found = comments.find((c) => c.user?.type === "Bot" && c.body?.startsWith(COMMENT_MARKER));
  return found ? Number(found.id) : undefined;
}

/** One Byline comment per PR, edited in place on later pushes instead of piling up. */
async function upsertComment(gh: Gh, body: string): Promise<void> {
  const id = await findComment(gh);
  if (id) {
    await gh.octokit.rest.issues.updateComment({
      owner: gh.owner,
      repo: gh.repo,
      comment_id: id,
      body,
    });
  } else {
    await comment(gh, body);
  }
}

/** When a PR becomes verified, fix up an earlier complaint, but never start a new thread. */
async function updateExistingComment(gh: Gh, verdict: Verdict): Promise<void> {
  const id = await findComment(gh);
  if (id) {
    await gh.octokit.rest.issues.updateComment({
      owner: gh.owner,
      repo: gh.repo,
      comment_id: id,
      body: commentBody(verdict, false),
    });
  }
}

export type { Policy };
