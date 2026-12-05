import {
  createGrpcClient,
  type LoadedWallet,
  loadWalletFile,
  parseOpenSshEd25519PrivateKey,
  submitDeposit,
} from "@byline/chain";
import { signSshSig } from "@byline/core";
import { AccountAddress } from "@concordium/web-sdk";
import { ProbotOctokit } from "probot";
import type { LivePorts, OpenedPr } from "./live.ts";

type Octokit = InstanceType<typeof ProbotOctokit>;

/** What the maintainer side needs from the app: its own GitHub access and the spam command. */
export type MaintainerSide = {
  /** The Byline app's installation client for the demo repo. */
  octokit: () => Promise<Octokit>;
  markSpam: (octokit: Octokit, pr: number) => Promise<void>;
  depositMicroCcd: (octokit: Octokit) => Promise<bigint>;
  /** The demo repo's `maintainer_account`, which the deposit names as its forfeit recipient. */
  maintainerAccount: (octokit: Octokit) => Promise<string | null>;
};

export type LiveConfig = {
  repo: string;
  badge: string;
  /** CIS-8004 token id of the demo agent, named in its deposits. */
  registryToken: string;
  /** GitHub token of the demo agent's account. */
  agentToken: string;
  /** OpenSSH private key text of the agent's signing key. */
  agentSshKey: string;
  ownerWallet: LoadedWallet;
  contract: { index: number; subindex: number };
};

/**
 * LIVE_AGENT_TOKEN, LIVE_AGENT_SSH_KEY and LIVE_OWNER_WALLET_EXPORT turn live runs on. The key may
 * be given as text or base64, since some hosts keep variables on one line.
 */
export function liveConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LiveConfig | null {
  const { LIVE_AGENT_TOKEN, LIVE_AGENT_SSH_KEY, LIVE_OWNER_WALLET_EXPORT, DEPOSIT_CONTRACT } = env;
  if (!LIVE_AGENT_TOKEN || !LIVE_AGENT_SSH_KEY || !LIVE_OWNER_WALLET_EXPORT || !DEPOSIT_CONTRACT) {
    return null;
  }
  const [index, subindex] = DEPOSIT_CONTRACT.split(",").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(subindex)) return null;
  const key = LIVE_AGENT_SSH_KEY.includes("BEGIN OPENSSH")
    ? LIVE_AGENT_SSH_KEY
    : Buffer.from(LIVE_AGENT_SSH_KEY, "base64").toString("utf8");
  return {
    repo: env.LIVE_REPO || "bluebridgehq/byline-demo",
    badge: env.LIVE_AGENT_BADGE || "JyP9VxpeoFM1HvSeQCfY9",
    registryToken: env.LIVE_AGENT_REGISTRY_TOKEN || "1646",
    agentToken: LIVE_AGENT_TOKEN.trim(),
    agentSshKey: key,
    ownerWallet: loadWalletFile(LIVE_OWNER_WALLET_EXPORT),
    contract: { index: index as number, subindex: subindex as number },
  };
}

export function livePorts(config: LiveConfig, maintainer: MaintainerSide): LivePorts {
  const [owner = "", repo = ""] = config.repo.split("/");
  const agent = new ProbotOctokit({ auth: { token: config.agentToken } });
  const key = parseOpenSshEd25519PrivateKey(config.agentSshKey);
  let me: { login: string; id: string } | undefined;
  const whoAmI = async () => {
    if (!me) {
      const { data } = await agent.rest.users.getAuthenticated();
      me = { login: data.login, id: String(data.id) };
    }
    return me;
  };
  const fork = async () => ({ owner: (await whoAmI()).login, repo });

  return {
    repo: config.repo,
    badge: config.badge,

    async openPr(opts): Promise<OpenedPr> {
      const user = await whoAmI();
      const target = await fork();
      const { data: ref } = await agent.rest.git.getRef({ owner, repo, ref: "heads/main" });
      const parent = ref.object.sha;
      const { data: base } = await agent.rest.git.getCommit({ owner, repo, commit_sha: parent });
      const { data: tree } = await agent.rest.git.createTree({
        ...target,
        base_tree: base.tree.sha,
        tree: [{ path: opts.file, mode: "100644", type: "blob", content: opts.content }],
      });
      const email = `${user.id}+${user.login}@users.noreply.github.com`;
      const secs = Math.floor(Date.now() / 1000);
      const who = { name: user.login, email, date: new Date(secs * 1000).toISOString() };
      const message = `${opts.title}\n`;
      // The exact commit object git would sign, so GitHub and Byline both verify the signature.
      const person = `${user.login} <${email}> ${secs} +0000`;
      const payload = `tree ${tree.sha}\nparent ${parent}\nauthor ${person}\ncommitter ${person}\n\n${message}`;
      const { data: commit } = await agent.rest.git.createCommit({
        ...target,
        message,
        tree: tree.sha,
        parents: [parent],
        author: who,
        committer: who,
        ...(opts.sign ? { signature: signSshSig(payload, key.seed, key.publicKey) } : {}),
      });
      await agent.rest.git.createRef({
        ...target,
        ref: `refs/heads/${opts.branch}`,
        sha: commit.sha,
      });
      const { data: pr } = await agent.rest.pulls.create({
        owner,
        repo,
        head: `${user.login}:${opts.branch}`,
        base: "main",
        title: opts.title,
        body: opts.body,
      });
      return { number: pr.number, url: pr.html_url, sha: commit.sha, branch: opts.branch };
    },

    async agentComment(pr, body) {
      await agent.rest.issues.createComment({ owner, repo, issue_number: pr, body });
    },

    async deleteBranch(branch) {
      await agent.rest.git.deleteRef({ ...(await fork()), ref: `heads/${branch}` });
    },

    payDeposit: async (prKey, microCcd) =>
      submitDeposit({
        contract: config.contract,
        agentWallet: config.ownerWallet,
        prKey,
        agentToken: config.registryToken,
        forfeitTo: await maintainer.maintainerAccount(await maintainer.octokit()),
        amountCcd: Number(microCcd) / 1_000_000,
      }),

    async ownerBalanceMicroCcd() {
      const info = await createGrpcClient().getAccountInfo(
        AccountAddress.fromBase58(config.ownerWallet.address),
      );
      return info.accountAmount.microCcdAmount;
    },

    async depositMicroCcd() {
      return maintainer.depositMicroCcd(await maintainer.octokit());
    },

    async merge(pr) {
      const octokit = await maintainer.octokit();
      await octokit.rest.pulls.merge({ owner, repo, pull_number: pr, merge_method: "squash" });
    },

    async markSpam(pr) {
      await maintainer.markSpam(await maintainer.octokit(), pr);
    },

    async close(pr) {
      const octokit = await maintainer.octokit();
      await octokit.rest.pulls.update({ owner, repo, pull_number: pr, state: "closed" });
    },
  };
}
