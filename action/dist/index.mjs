// src/main.ts
import { appendFileSync, readFileSync } from "node:fs";

// ../../packages/core/src/anchor.ts
var ANCHOR_PREFIX = "BYLINE1";
var PAYLOAD_LENGTH = ANCHOR_PREFIX.length + 32 + 8 + 8 + 32;

// ../../packages/core/src/registry.ts
import { createHash } from "node:crypto";
var TESTNET = {
  network: "testnet",
  baseUrl: "https://agent-registry-mcp.concordium.com",
  cis8: { index: 12801, subindex: 0 },
  namespace: "byline:git-ssh",
  timeoutMs: 8e3
};
var MAINNET = {
  ...TESTNET,
  network: "mainnet",
  cis8: { index: 10081, subindex: 0 }
};
var AGENT_REGISTRY = {
  testnet: { index: 12802, subindex: 0 },
  mainnet: { index: 10082, subindex: 0 }
};
var BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Check(text2) {
  let n = 0n;
  for (const ch of text2) {
    const d = BASE58.indexOf(ch);
    if (d < 0) return null;
    n = n * 58n + BigInt(d);
  }
  const hex = n.toString(16);
  const body = Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
  const zeros = text2.length - text2.replace(/^1+/, "").length;
  const bytes = Buffer.concat([Buffer.alloc(zeros), n === 0n ? Buffer.alloc(0) : body]);
  if (bytes.length < 5) return null;
  const payload = bytes.subarray(0, -4);
  const sum = createHash("sha256").update(createHash("sha256").update(payload).digest()).digest();
  return sum.subarray(0, 4).equals(bytes.subarray(-4)) ? payload : null;
}
function leb128(bytes, at) {
  let value = 0;
  let shift = 0;
  for (let i = at; i < bytes.length && shift < 53; i++) {
    const b = bytes[i];
    value += (b & 127) * 2 ** shift;
    if (!(b & 128)) return [value, i + 1];
    shift += 7;
  }
  return null;
}
function parseBadge(badge) {
  const raw = base58Check(badge);
  if (raw?.[0] !== 2) return null;
  const index = leb128(raw, 1);
  const subindex = index && leb128(raw, index[1]);
  if (!index || !subindex) return null;
  return {
    index: index[0],
    subindex: subindex[0],
    tokenIdHex: raw.subarray(subindex[1]).toString("hex")
  };
}
function networkOfBadge(badge) {
  const p = parseBadge(badge);
  if (p?.subindex !== 0) return null;
  if (p.index === AGENT_REGISTRY.mainnet.index) return "mainnet";
  if (p.index === AGENT_REGISTRY.testnet.index) return "testnet";
  return null;
}
var RegistryUnreachable = class extends Error {
  constructor(message, retryAfterSec) {
    super(message);
    this.retryAfterSec = retryAfterSec;
  }
  retryAfterSec;
};
var MAX_CARD_BYTES = 64 * 1024;
var BADGE_EXTENSION = "/concordium-badge/v1";
var GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
var RegistryClient = class {
  constructor(cfg = TESTNET) {
    this.cfg = cfg;
    this.fetch = cfg.fetch ?? globalThis.fetch;
  }
  cfg;
  fetch;
  externalKey(pubKeyHex) {
    return {
      namespace: this.cfg.namespace,
      key_type: "ed25519",
      public_key_hex: pubKeyHex.toLowerCase()
    };
  }
  async ownerOfKey(pubKeyHex) {
    const r = await this.tool(
      "owner_of_key",
      { external_key: this.externalKey(pubKeyHex) }
    );
    return r && { owner: r.owner, status: r.status, proofScheme: r.proof_scheme };
  }
  async agentByKey(pubKeyHex) {
    const r = await this.tool("agent_by_external_reference", {
      external_reference: {
        contract_address: this.cfg.cis8,
        kind: "Cis8",
        key: this.externalKey(pubKeyHex)
      }
    });
    return r && {
      tokenAddress: r.token_address,
      tokenId: String(r.token_id),
      ownerAccount: r.owner_account,
      agentUri: r.agent_uri ?? null,
      metadataHashHex: r.metadata_hash_hex?.toLowerCase() ?? null,
      status: r.status
    };
  }
  async checkBadge(badge) {
    const url = `${this.cfg.baseUrl}/v1/check-badge/${encodeURIComponent(badge)}?network=${this.cfg.network}`;
    const res = await this.request(url, { headers: { accept: "application/json" } });
    const body = await res.json();
    const chain = body.on_chain;
    return {
      badgeValid: body.badge_valid === true,
      checks: body.checks ?? {},
      issues: (body.issues ?? []).map((i) => i.message ?? "unknown issue"),
      ...chain?.owner_account && body.token_id !== void 0 ? {
        agent: {
          tokenId: String(body.token_id),
          ownerAccount: chain.owner_account,
          status: chain.status ?? "unknown",
          agentUri: chain.agent_uri ?? null,
          metadataHashHex: chain.metadata_hash_hex?.toLowerCase() ?? null
        }
      } : {}
    };
  }
  async fetchCard(uri) {
    const res = await this.request(uri, {});
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_CARD_BYTES) throw new RegistryUnreachable("Agent Card is too large");
    const sha256Hex = createHash("sha256").update(bytes).digest("hex");
    let card;
    try {
      card = JSON.parse(bytes.toString("utf8"));
    } catch {
      return { sha256Hex };
    }
    return { sha256Hex, ...cardDetails(card) };
  }
  tool(name, args) {
    return callMcpTool(
      {
        url: `${this.cfg.baseUrl}/mcp`,
        network: this.cfg.network,
        timeoutMs: this.cfg.timeoutMs,
        fetch: this.fetch
      },
      name,
      args
    );
  }
  request(url, init) {
    return request(this.fetch, url, init, this.cfg.timeoutMs);
  }
};
async function request(fetchFn, url, init, timeoutMs) {
  let res;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new RegistryUnreachable(`${new URL(url).host}: ${err.message}`);
  }
  if (res.status === 429) {
    const retry = Number(res.headers.get("retry-after"));
    throw new RegistryUnreachable("rate limited", Number.isFinite(retry) ? retry : void 0);
  }
  if (!res.ok) throw new RegistryUnreachable(`${new URL(url).host}: HTTP ${res.status}`);
  return res;
}
var rpcId = 0;
async function callMcpTool(opts, name, args) {
  const res = await request(
    opts.fetch ?? globalThis.fetch,
    opts.url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: { ...args, network: opts.network } }
      })
    },
    opts.timeoutMs
  );
  const msg = parseRpc(await res.text(), res.headers.get("content-type"));
  if (msg.error) throw new RegistryUnreachable(`${name}: ${msg.error.message ?? "rpc error"}`);
  const text2 = msg.result?.content?.[0]?.text;
  if (msg.result?.isError || text2 === void 0) {
    throw new RegistryUnreachable(`${name}: ${text2 ?? "empty result"}`);
  }
  return JSON.parse(text2);
}
function parseRpc(body, contentType) {
  let json = body;
  if (contentType?.includes("text/event-stream")) {
    const data = body.split("\n").filter((l) => l.startsWith("data:")).pop();
    json = data?.slice(5) ?? "";
  }
  try {
    return JSON.parse(json);
  } catch {
    throw new RegistryUnreachable("registry sent a response that is not JSON");
  }
}
function normalizeGithubLogin(raw) {
  const login2 = raw.trim().replace(/^@/, "").replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/\/+$/, "");
  return GITHUB_LOGIN.test(login2) ? login2 : void 0;
}
function githubLoginFromCard(card) {
  const c = card;
  const ext = c?.capabilities?.extensions?.find((e) => e?.uri?.endsWith(BADGE_EXTENSION));
  const raw = ext?.params?.services?.github ?? c?.concordium?.services?.github;
  return typeof raw === "string" ? normalizeGithubLogin(raw) : void 0;
}
var ACCOUNT_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
var text = (v, max) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : void 0;
function cardDetails(card) {
  const c = card;
  const params = c?.capabilities?.extensions?.find(
    (e) => e?.uri?.endsWith(BADGE_EXTENSION)
  )?.params;
  const key = params?.externalReference?.identifier;
  const badge = typeof params?.tokenAddress === "string" ? params.tokenAddress.split(":").at(-1) : "";
  const details = {
    name: text(c?.name, 120),
    description: text(c?.description, 600),
    version: text(c?.version, 40),
    githubLogin: githubLoginFromCard(card),
    agentWallet: agentWalletFromCard(card),
    pubKeyHex: typeof key === "string" && /^[0-9a-f]{64}$/i.test(key) ? key.toLowerCase() : void 0,
    badge: badge && /^[1-9A-HJ-NP-Za-km-z]{10,40}$/.test(badge) ? badge : void 0
  };
  for (const k of Object.keys(details)) {
    if (details[k] === void 0) delete details[k];
  }
  return details;
}
function agentWalletFromCard(card) {
  const c = card;
  const ext = c?.capabilities?.extensions?.find((e) => e?.uri?.endsWith(BADGE_EXTENSION));
  const raw = ext?.params?.agentWallet;
  if (typeof raw !== "string") return void 0;
  const address = raw.split(":").at(-1) ?? "";
  return ACCOUNT_ADDRESS.test(address) ? address : void 0;
}

// ../../packages/core/src/decide.ts
async function decide(input2, registry, opts = {}) {
  const { prAuthor } = input2;
  const commits = input2.commits.filter((c) => c.status !== "github_merge");
  if (commits.length === 0 || commits.some((c) => c.status !== "valid")) {
    return { kind: "unsigned" };
  }
  const keys = [...new Set(commits.map((c) => c.status === "valid" ? c.pubKeyHex : ""))];
  try {
    const verdicts = await Promise.all(
      keys.map((k) => resolveAnywhere(k, prAuthor, registry, opts.mainnet))
    );
    const notVerified = verdicts.find((v) => v.kind !== "verified");
    if (notVerified) return notVerified;
    const agents = verdicts.map((v) => v.agent);
    const first = agents[0];
    if (agents.some((a) => a.badge !== first.badge)) {
      return {
        kind: "badge_invalid",
        agent: first,
        issues: ["commits are signed by more than one agent"]
      };
    }
    return { kind: "verified", agent: first };
  } catch (err) {
    if (err instanceof RegistryUnreachable) return { kind: "registry_unreachable" };
    throw err;
  }
}
async function resolveAnywhere(pubKeyHex, prAuthor, registry, mainnet) {
  const home = await resolveKey(pubKeyHex, prAuthor, registry);
  if (home.kind !== "unknown_key" || !mainnet) return home;
  const there = await resolveKey(pubKeyHex, prAuthor, mainnet);
  if ("agent" in there) there.agent.network = "mainnet";
  return there.kind === "unknown_key" ? home : there;
}
async function resolveKey(pubKeyHex, prAuthor, registry) {
  const [reg, record] = await Promise.all([
    registry.ownerOfKey(pubKeyHex),
    registry.agentByKey(pubKeyHex)
  ]);
  if (!record) return { kind: "unknown_key", pubKeyHex };
  const agent = {
    pubKeyHex,
    ownerAccount: record.ownerAccount,
    badge: record.tokenAddress,
    tokenId: record.tokenId,
    checks: {}
  };
  if (record.status !== "Active" || !reg || reg.status !== "Active") {
    return { kind: "revoked", agent };
  }
  if (reg.owner !== record.ownerAccount) {
    return {
      kind: "badge_invalid",
      agent,
      issues: ["signing key belongs to a different account than the agent"]
    };
  }
  const badge = await registry.checkBadge(record.tokenAddress);
  agent.checks = badge.checks;
  if (!badge.badgeValid) {
    return {
      kind: "badge_invalid",
      agent,
      issues: badge.issues.length ? badge.issues : ["badge is not valid"]
    };
  }
  if (!record.agentUri) {
    return { kind: "badge_invalid", agent, issues: ["agent has no Agent Card URI"] };
  }
  const card = await registry.fetchCard(record.agentUri);
  if (card.sha256Hex !== record.metadataHashHex) {
    return {
      kind: "badge_invalid",
      agent,
      issues: ["Agent Card changed since its hash was pinned on chain"]
    };
  }
  if (!card.githubLogin) {
    return { kind: "badge_invalid", agent, issues: ["Agent Card does not declare a GitHub login"] };
  }
  agent.githubLogin = card.githubLogin;
  if (card.githubLogin.toLowerCase() !== prAuthor.toLowerCase()) {
    return { kind: "author_mismatch", agent, prAuthor };
  }
  return { kind: "verified", agent };
}

// ../../packages/core/src/reason.ts
var REGISTRY_URL = "https://agent-registry-mcp.concordium.com";
var login = (l) => `\`${l.replace(/[`\r\n]/g, "")}\``;
var plainWords = (s) => s.replace(/[^\p{L}\p{N} .,&'()-]/gu, "").slice(0, 120);
function badgeLink(badge) {
  const network = networkOfBadge(badge) ?? "testnet";
  return `[\`${badge}\`](${REGISTRY_URL}/v1/check-badge/${badge}?network=${network})`;
}
function reason(v) {
  switch (v.kind) {
    case "verified":
      return `Signed by Concordium${v.agent.network === "mainnet" ? " mainnet" : ""} agent ${badgeLink(v.agent.badge)} (token ${v.agent.tokenId}). ${v.business ? `A verified business stands behind it: ${plainWords(v.business)}.` : "A verified human stands behind it."}`;
    case "unsigned":
      return "Some commits are not signed with an SSH key, so Byline cannot tell which agent wrote them.";
    case "unknown_key":
      return `The signing key \`${v.pubKeyHex.slice(0, 16)}\u2026\` is not linked to any agent in the Concordium Agent Registry.`;
    case "revoked":
      return `Agent ${badgeLink(v.agent.badge)} or its signing key has been revoked on Concordium.`;
    case "badge_invalid":
      return `Agent ${badgeLink(v.agent.badge)} failed the Verified by Concordium checks: ${v.issues.join("; ")}`;
    case "author_mismatch":
      return `This PR was opened by ${login(v.prAuthor)}, but agent ${badgeLink(v.agent.badge)} belongs to ${login(v.agent.githubLogin ?? "unknown")}.`;
    case "owner_unproven":
      return `Agent ${badgeLink(v.agent.badge)} (token ${v.agent.tokenId}) is registered, but this repo also asks its owner to prove with Concordium ID${v.needs?.length ? `: ${v.needs.join(", ")}. They have not proved ${v.needs.length > 1 ? "these" : "this"} yet` : " that they are 18 or older with a valid ID document, and they have not yet"}.${v.proveUrl ? ` The owner can add the proof in about a minute: ${v.proveUrl}` : ""}`;
    case "registry_unreachable":
      return "Byline could not reach the Concordium registry. It will check again on the next push.";
  }
}
function commitRow(c) {
  const short = `\`${c.sha.slice(0, 7)}\``;
  switch (c.status) {
    case "valid":
      return `| ${short} | signed | \`${c.fingerprint}\` |`;
    case "invalid":
      return `| ${short} | bad signature | ${c.reason} |`;
    case "not_ssh":
      return `| ${short} | not an SSH signature | |`;
    case "unsigned":
      return `| ${short} | unsigned | |`;
    case "github_merge":
      return `| ${short} | merge made by GitHub (Update branch), not counted | |`;
  }
}

// ../../packages/core/src/report.ts
var PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
var SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// ../../packages/core/src/sshsig.ts
import { createHash as createHash2, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
var SshSigError = class extends Error {
};
function reader(buf) {
  let o = 0;
  const need = (n) => {
    if (o + n > buf.length) throw new SshSigError("truncated signature");
  };
  const u32 = () => {
    need(4);
    const v = buf.readUInt32BE(o);
    o += 4;
    return v;
  };
  const str = () => {
    const n = u32();
    need(n);
    const s = buf.subarray(o, o + n);
    o += n;
    return s;
  };
  const raw = (n) => {
    need(n);
    const s = buf.subarray(o, o + n);
    o += n;
    return s;
  };
  return { u32, str, raw };
}
var sshString = (b) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
};
function verifySshSig(armored, message, expectedNs = "git") {
  const b64 = armored.replace(/-----(BEGIN|END) SSH SIGNATURE-----/g, "").replace(/\s+/g, "");
  const r = reader(Buffer.from(b64, "base64"));
  if (r.raw(6).toString() !== "SSHSIG") throw new SshSigError("bad magic");
  if (r.u32() !== 1) throw new SshSigError("unsupported version");
  const pubBlob = r.str();
  const ns = r.str().toString();
  const reserved = r.str();
  const hashAlg = r.str().toString();
  const sigBlob = r.str();
  if (ns !== expectedNs) throw new SshSigError(`unexpected namespace "${ns}"`);
  if (hashAlg !== "sha512" && hashAlg !== "sha256") {
    throw new SshSigError(`unsupported hash "${hashAlg}"`);
  }
  const pk = reader(pubBlob);
  if (pk.str().toString() !== "ssh-ed25519") throw new SshSigError("key is not ssh-ed25519");
  const pub32 = pk.str();
  if (pub32.length !== 32) throw new SshSigError("bad ed25519 key length");
  const sg = reader(sigBlob);
  if (sg.str().toString() !== "ssh-ed25519") throw new SshSigError("signature is not ssh-ed25519");
  const sig64 = sg.str();
  const digest = createHash2(hashAlg).update(message).digest();
  const signed = Buffer.concat([
    Buffer.from("SSHSIG"),
    sshString(Buffer.from(ns)),
    sshString(reserved),
    sshString(Buffer.from(hashAlg)),
    sshString(digest)
  ]);
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: pub32.toString("base64url") },
    format: "jwk"
  });
  return {
    ok: verify(null, signed, key, sig64),
    pubKeyHex: pub32.toString("hex"),
    openssh: `ssh-ed25519 ${pubBlob.toString("base64")}`,
    fingerprint: `SHA256:${createHash2("sha256").update(pubBlob).digest("base64").replace(/=+$/, "")}`
  };
}

// ../../packages/core/src/signatures.ts
function checkCommit(sha, v) {
  if (!v?.signature || !v.payload) return { sha, status: "unsigned" };
  if (!v.signature.includes("BEGIN SSH SIGNATURE")) return { sha, status: "not_ssh" };
  try {
    const res = verifySshSig(v.signature, v.payload);
    if (!res.ok) return { sha, status: "invalid", reason: "signature does not match commit" };
    return { sha, status: "valid", pubKeyHex: res.pubKeyHex, fingerprint: res.fingerprint };
  } catch (err) {
    const reason2 = err instanceof SshSigError ? err.message : "could not parse signature";
    return { sha, status: "invalid", reason: reason2 };
  }
}
function isGithubMerge(c) {
  return (c.parents?.length ?? 0) > 1 && c.committer?.login === "web-flow" && c.commit?.verification?.verified === true;
}

// src/run.ts
var COLLABORATORS = /* @__PURE__ */ new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
var TITLES = {
  verified: "Verified agent",
  exempt: "Not verified (collaborator, not enforced)",
  unreachable: "Could not reach Concordium",
  enforced: "Not a verified agent"
};
async function prCommits(repo, number, inputs) {
  const get = inputs.fetch ?? globalThis.fetch;
  const base = inputs.apiUrl ?? "https://api.github.com";
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const res = await get(
      `${base}/repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          ...inputs.token ? { authorization: `Bearer ${inputs.token}` } : {}
        }
      }
    );
    if (!res.ok) throw new Error(`GitHub answered ${res.status} listing the PR's commits`);
    const batch = await res.json();
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}
async function runCheck(inputs) {
  const event = inputs.event;
  const pr = event.pull_request;
  const repo = event.repository?.full_name;
  if (!pr || !repo) {
    throw new Error("Byline checks pull requests: run it on pull_request events");
  }
  const author = pr.user?.login ?? "";
  const commits = await prCommits(repo, pr.number, inputs);
  const signatures = commits.map(
    (c) => isGithubMerge(c) ? { sha: c.sha, status: "github_merge" } : checkCommit(c.sha, c.commit.verification)
  );
  const registry = inputs.registry ?? new RegistryClient(TESTNET);
  const mainnet = inputs.mainnet === void 0 ? new RegistryClient({ ...MAINNET, baseUrl: TESTNET.baseUrl, namespace: TESTNET.namespace }) : inputs.mainnet;
  const verdict = await decide({ commits: signatures, prAuthor: author }, registry, {
    mainnet: mainnet ?? void 0
  });
  const outcome = verdict.kind === "verified" ? "verified" : verdict.kind === "registry_unreachable" ? "unreachable" : inputs.exemptCollaborators && COLLABORATORS.has(pr.author_association ?? "") ? "exempt" : "enforced";
  const agent = "agent" in verdict ? verdict.agent : void 0;
  return {
    verdict,
    outcome,
    failed: outcome === "enforced" && inputs.onUnverified === "fail",
    title: TITLES[outcome],
    summary: [
      `## Byline: ${TITLES[outcome]}`,
      "",
      reason(verdict),
      "",
      "| Commit | Signature | Key |",
      "|---|---|---|",
      ...signatures.map(commitRow),
      "",
      "Checked by the Byline GitHub Action against the Concordium Agent Registry. Deposits, bounties and owner ID proofs need the Byline GitHub App."
    ].join("\n"),
    outputs: {
      verdict: verdict.kind,
      outcome,
      badge: agent?.badge ?? "",
      token: agent?.tokenId ?? "",
      network: agent ? agent.network ?? "testnet" : ""
    }
  };
}

// src/main.ts
var input = (name) => process.env[`INPUT_${name.toUpperCase()}`]?.trim() ?? "";
var plain = (s) => s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[\r\n]+/g, " ");
async function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH is not set: run this inside GitHub Actions");
  const result = await runCheck({
    event: JSON.parse(readFileSync(eventPath, "utf8")),
    token: input("github-token") || void 0,
    apiUrl: process.env.GITHUB_API_URL,
    onUnverified: input("on-unverified") === "warn" ? "warn" : "fail",
    exemptCollaborators: input("exempt-collaborators") !== "false"
  });
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.summary}
`);
  }
  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(result.outputs).map(([k, v]) => `${k}=${v}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}
`);
  }
  const level = result.failed ? "error" : result.outcome === "verified" ? "notice" : "warning";
  console.log(
    `::${level} title=Byline: ${result.title}::${plain(result.summary.split("\n")[2] ?? "")}`
  );
  if (result.failed) process.exitCode = 1;
}
main().catch((err) => {
  console.log(`::error title=Byline::${plain(err.message ?? String(err))}`);
  process.exitCode = 1;
});
