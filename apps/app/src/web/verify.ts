// The Verify your agent page. Concordium's MCP server builds each transaction on Byline's server;
// the owner's Concordium browser wallet signs it. The agent's key is made and kept in this tab.
import {
  AccountTransactionType,
  CcdAmount,
  ContractAddress,
  Energy,
  ReceiveName,
} from "@concordium/web-sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import { parsePrivateKeyPem, privateKeyPem, publicKeyLine, toHex } from "./openssh.ts";

type WalletTx = {
  contract: { index: number; subindex: number };
  receiveName: string;
  parameterHex: string;
  energy: number;
};

type Status = {
  boundTo: string | null;
  agent: {
    tokenId: string;
    badge: string;
    ownerAccount: string;
    agentUri: string | null;
    metadataHashHex: string | null;
  } | null;
  cardUri: string | null;
  cardHosted: boolean;
  badge: { valid: boolean; issues: string[] } | null;
};

type Wallet = {
  requestAccounts(): Promise<string[]>;
  getSelectedChain?(): Promise<string | undefined>;
  sendTransaction(
    account: string,
    type: AccountTransactionType,
    payload: unknown,
    parameters?: unknown,
    schema?: unknown,
  ): Promise<string>;
  getMostRecentlySelectedAccount?(): Promise<string | undefined>;
  /** Concordium ID proofs (Verify & Access V1). Older wallet versions do not have it. */
  requestVerifiablePresentationV1?(request: unknown): Promise<unknown>;
};

declare global {
  interface Window {
    concordium?: Wallet;
  }
}

const EXPLORER = "https://ccdexplorer.io/testnet/transaction/";

const state = {
  account: "",
  name: "",
  description: "",
  githubLogin: "",
  seed: null as Uint8Array | null,
  pub: null as Uint8Array | null,
  wallet: null as Wallet | null,
  busy: false,
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const pubHex = () => (state.pub ? toHex(state.pub) : "");
// Named after the key itself, so a second agent's key never lands on top of the first one's.
const keyFile = () => `byline_agent_${pubHex().slice(0, 8)}_ed25519`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-6)}`;

function showError(message: string | null) {
  const el = $("error");
  el.textContent = message ?? "";
  el.hidden = !message;
}

const STEPS = ["connect", "describe", "key", "sign", "done"] as const;
type Step = (typeof STEPS)[number];

function go(step: Step) {
  for (const s of STEPS) $(`s-${s}`).hidden = s !== step;
  const at = STEPS.indexOf(step);
  for (const li of document.querySelectorAll<HTMLLIElement>("#steps li")) {
    const i = STEPS.indexOf(li.dataset.step as Step);
    li.classList.toggle("done", i < at || step === "done");
    li.classList.toggle("current", i === at && step !== "done");
  }
  showError(null);
  $(`s-${step}`).querySelector<HTMLElement>("h2")?.focus?.();
}

async function api<T>(path: string, body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Byline answered ${res.status}`);
  return data;
}

const status = () =>
  api<Status>(
    `/api/onboard/status?account=${encodeURIComponent(state.account)}&pubKeyHex=${pubHex()}`,
  );

// Step 1: the wallet.

async function findWallet(): Promise<Wallet | null> {
  if (window.concordium) return window.concordium;
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(window.concordium ?? null), 2500);
    window.addEventListener(
      "concordium#initialized",
      () => {
        clearTimeout(t);
        resolve(window.concordium ?? null);
      },
      { once: true },
    );
  });
}

async function connect() {
  showError(null);
  const wallet = await findWallet();
  if (!wallet) {
    $("no-wallet").hidden = false;
    return;
  }
  try {
    const [account] = await wallet.requestAccounts();
    if (!account) throw new Error("the wallet connected no account");
    state.wallet = wallet;
    state.account = account;
    $("owner").textContent = account;
    $("note-connect").textContent = short(account);
    go("describe");
    $<HTMLInputElement>("name").focus();
  } catch (err) {
    showError(`The wallet did not connect: ${(err as Error).message ?? "request declined"}`);
  }
}

// Step 2: the card's details.

function describe(event: SubmitEvent) {
  event.preventDefault();
  const name = $<HTMLInputElement>("name").value.trim();
  const description = $<HTMLTextAreaElement>("description").value.trim();
  const github = $<HTMLInputElement>("github")
    .value.trim()
    .replace(/^@/, "")
    .replace(/^https?:\/\/github\.com\//i, "");
  if (!name || !description || !github) return showError("Fill in all three fields.");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(github)) {
    return showError(`"${github}" is not a GitHub login.`);
  }
  Object.assign(state, { name, description, githubLogin: github });
  $("band-title").textContent = name;
  $("band-intro").textContent = `Being verified for github.com/${github}`;
  $("note-describe").textContent = `${name}, ${github}`;
  go("key");
}

// Step 3: the agent's key, made and kept in this tab.

function setKey(seed: Uint8Array, pub: Uint8Array, saved: boolean) {
  state.seed = seed;
  state.pub = pub;
  $("key-public").textContent = publicKeyLine(pub, "byline-agent");
  $("key-box").hidden = false;
  $("key-make-row").hidden = true;
  $("key-saved-note").textContent = `Saves ${keyFile()} to your downloads.`;
  if (saved) keySaved("Using the key file you chose.");
}

function keySaved(note: string) {
  $("key-saved-note").textContent = note;
  $<HTMLButtonElement>("key-continue").disabled = false;
  $("key-continue-hint").textContent = "The key is saved.";
  $("note-key").textContent = `${keyFile()} saved`;
  $("key-or").hidden = true;
  $("key-load-row").hidden = true;
}

function makeKey() {
  const seed = ed25519.utils.randomSecretKey();
  setKey(seed, ed25519.getPublicKey(seed), false);
}

function saveKey() {
  if (!state.seed || !state.pub) return;
  const check = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
  const pem = privateKeyPem(state.seed, state.pub, "byline-agent", check);
  const url = URL.createObjectURL(new Blob([pem], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = keyFile();
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  keySaved(`Saved ${keyFile()} to your downloads. Keep it private.`);
}

async function loadKey(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const { seed, pub } = parsePrivateKeyPem(await file.text());
    if (toHex(ed25519.getPublicKey(seed)) !== toHex(pub))
      throw new Error("the key file is damaged");
    setKey(seed, pub, true);
    showError(null);
  } catch (err) {
    showError(`That file is not a usable key: ${(err as Error).message}`);
  }
}

// Step 4: three transactions, each skipped when the chain already has it.

type Row = "bind" | "register" | "pin";

function row(id: Row, mode: "idle" | "active" | "done", text: string, tx?: string) {
  setRow($(`tx-${id}`), mode, text, tx);
}

function setRow(li: HTMLElement, mode: "idle" | "active" | "done", text: string, tx?: string) {
  li.classList.toggle("active", mode === "active");
  li.classList.toggle("done", mode === "done");
  li.querySelector(".tx-link")?.remove();
  const statusEl = li.querySelector<HTMLElement>(".tx-status");
  if (statusEl) {
    statusEl.textContent = text;
    statusEl.hidden = !!tx;
  }
  if (tx) {
    const a = document.createElement("a");
    a.className = "tx-link";
    a.href = `${EXPLORER}${tx}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = `Finalized · ${tx.slice(0, 8)}`;
    li.append(a);
  }
}

/** The bytes go to the wallet as a fixed size byte array, so it signs exactly what was built. */
function byteArraySchema(length: number): string {
  const b = [30, length & 255, (length >>> 8) & 255, (length >>> 16) & 255, (length >>> 24) & 255];
  return btoa(String.fromCharCode(...b));
}

async function send(tx: WalletTx): Promise<string> {
  if (!state.wallet) throw new Error("the wallet is not connected");
  // The wallet only signs for a site it lists as connected to this account. Asking again is silent
  // when it does, and brings back the connect prompt when it has dropped the site.
  const accounts = await state.wallet.requestAccounts();
  if (!accounts.includes(state.account)) {
    throw new Error(
      `the wallet has not connected ${short(state.account)} to this site. Connect it in the wallet`,
    );
  }
  return state.wallet.sendTransaction(
    state.account,
    AccountTransactionType.Update,
    {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(tx.contract.index, tx.contract.subindex),
      receiveName: ReceiveName.fromString(tx.receiveName),
      maxContractExecutionEnergy: Energy.create(tx.energy),
    },
    tx.parameterHex,
    { type: "parameter", value: byteArraySchema(tx.parameterHex.length / 2) },
  );
}

/** Waits until the registry's indexer shows what a finalized transaction did. */
async function until(what: string, ok: (s: Status) => boolean): Promise<Status> {
  for (let i = 0; i < 60; i++) {
    const s = await status();
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`${what} did not show up on chain after three minutes. Check it on CCDExplorer`);
}

const hexBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

async function sign() {
  if (state.busy || !state.seed) return;
  state.busy = true;
  const button = $<HTMLButtonElement>("sign");
  button.disabled = true;
  showError(null);
  const me = { account: state.account, pubKeyHex: pubHex() };
  let current: Row = "bind";
  try {
    let s = await status();
    if (s.boundTo && s.boundTo !== state.account) {
      throw new Error(`this key is bound to another account (${short(s.boundTo)}). Make a new key`);
    }
    if (s.boundTo) {
      row("bind", "done", "Already on chain");
    } else {
      row("bind", "active", "Approve in your wallet");
      const { bytesHex } = await api<{ bytesHex: string }>("/api/onboard/canonical", me);
      const signatureHex = toHex(ed25519.sign(hexBytes(bytesHex), state.seed));
      const tx = await send(await api<WalletTx>("/api/onboard/bind", { ...me, signatureHex }));
      row("bind", "active", "Finalizing on chain");
      s = await until("The key binding", (x) => x.boundTo === state.account);
      row("bind", "done", "", tx);
    }

    current = "register";
    if (s.agent) {
      row("register", "done", `Already token ${s.agent.tokenId}`);
    } else {
      row("register", "active", "Approve in your wallet");
      const tx = await send(await api<WalletTx>("/api/onboard/register", me));
      row("register", "active", "Finalizing on chain");
      s = await until("The registration", (x) => !!x.agent);
      row("register", "done", "", tx);
    }

    current = "pin";
    if (s.cardHosted) {
      row("pin", "done", "Already in place");
    } else {
      row("pin", "active", "Approve in your wallet");
      const card = await api<{ cardJson: string; sha256: string; tx: WalletTx }>(
        "/api/onboard/card",
        { ...me, name: state.name, description: state.description, githubLogin: state.githubLogin },
      );
      const tx = await send(card.tx);
      row("pin", "active", "Finalizing on chain");
      await until(
        "The pinned card",
        (x) => x.agent?.agentUri === x.cardUri && x.agent?.metadataHashHex === card.sha256,
      );
      await api("/api/cards", { pubKeyHex: pubHex(), cardJson: card.cardJson });
      s = await until("The hosted card", (x) => x.cardHosted);
      row("pin", "done", "", tx);
    }
    finish(s);
  } catch (err) {
    row(current, "idle", "Not done");
    const message = (err as Error)?.message ?? String(err);
    showError(`Stopped at this step: ${message}. Press Try again to carry on from here.`);
    button.textContent = "Try again";
  } finally {
    state.busy = false;
    button.disabled = false;
  }
}

// Step 5: done.

function finish(s: Status) {
  if (!s.agent) return;
  const origin = window.location.origin;
  $<HTMLAnchorElement>("standing-link").href = `${origin}/a/${s.agent.badge}`;
  $<HTMLAnchorElement>("card-link").href = `${origin}/a/${s.agent.badge}#card`;
  $("note-sign").textContent = `Token ${s.agent.tokenId}`;
  $("prove-from-done").dataset.badge = s.agent.badge;
  $("band-intro").textContent = `Token ${s.agent.tokenId}, badge ${s.agent.badge}`;
  const file = keyFile();
  $("commands").textContent = [
    `mv -n ~/Downloads/${file} ~/.ssh/ && chmod 600 ~/.ssh/${file}`,
    `ssh-keygen -y -f ~/.ssh/${file} > ~/.ssh/${file}.pub`,
    "git config gpg.format ssh",
    `git config user.signingkey ~/.ssh/${file}.pub`,
    "git config commit.gpgsign true",
  ].join("\n");
  const checks = $("badge-checks");
  checks.replaceChildren();
  const lines = s.badge?.valid
    ? [
        "Key bound to a verified identity",
        "Agent registered and active",
        "Agent Card matches the hash on chain",
      ]
    : [`Badge not valid yet: ${s.badge?.issues.join("; ") || "no reason given"}`];
  for (const text of lines) {
    const li = document.createElement("li");
    const mark = document.createElement("span");
    mark.className = "check";
    mark.textContent = s.badge?.valid ? "✓" : "!";
    li.append(mark, document.createTextNode(text));
    checks.append(li);
  }
  go("done");
}

// Optional: the owner proves with Concordium ID that they are 18 or older with a valid ID,
// plus EU nationality or residence when a repo asks for them.

type OwnerProof = {
  proved: string[];
  business?: { legalName: string; country: string };
  requestTx: string;
  auditTx?: string;
};

const askBoxes = () => [
  ...document.querySelectorAll<HTMLInputElement>('#prove-asks input[name="ask"]'),
];
let proveBadge = "";
let proveOwner = "";
// A repo can ask for a business instead of a person: a company identity proves its legal name.
let proveBusiness = false;

const asked = () =>
  proveBusiness
    ? ["business"]
    : askBoxes()
        .filter((b) => b.checked)
        .map((b) => b.value);

/** The wallet shows the proof as date ranges; this says what they mean, with today's dates. */
function explainRanges(now = new Date()): string {
  if (proveBusiness) {
    return "Your wallet shows the legal name and country as revealed. They are public facts about the company; nothing about you as a person is shared.";
  }
  const day = (d: Date) =>
    d.toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
  const bornBefore = new Date(now);
  bornBefore.setUTCFullYear(bornBefore.getUTCFullYear() - 18);
  bornBefore.setUTCDate(bornBefore.getUTCDate() + 1);
  const eu = asked().length
    ? " Nationality and residence show as one of the EU countries, without saying which."
    : "";
  return `Your wallet shows this as two date ranges: born before ${day(bornBefore)}, and an ID that expires ${day(now)} or later. That is how 18 or older and not expired are proven without showing either date.${eu}`;
}

/** Shows the person or the business version of the proof. */
function setProveMode(business: boolean) {
  proveBusiness = business;
  for (const el of document.querySelectorAll<HTMLElement>(".for-person")) el.hidden = business;
  for (const el of document.querySelectorAll<HTMLElement>(".for-business")) el.hidden = !business;
  $("band-title").textContent = business
    ? "Prove your business stands behind your agent"
    : "Prove you stand behind your agent";
  $("prove-switch").textContent = business
    ? "Proving as a person instead?"
    : "Proving for a business instead?";
  $("prove-explain").textContent = explainRanges();
  if (proveOwner) $("prove-hint").textContent = ownerHint(proveOwner);
}

const ownerHint = (owner: string) =>
  proveBusiness
    ? `Select account ${short(owner)} in your wallet first: it must hold the company identity.`
    : `Select account ${short(owner)} in your wallet first: the proof has to come from it.`;

function showProve(badge: string, label: string, need: string[] = []) {
  proveBadge = badge;
  proveOwner = "";
  for (const b of askBoxes()) b.checked = need.includes(b.value);
  setProveMode(need.includes("business"));
  // With nothing asked, the owner account's identity provider picks the version.
  const asked = need.some((s) => s);
  for (const s of STEPS) $(`s-${s}`).hidden = true;
  $("s-prove").hidden = false;
  $("steps").hidden = true;
  $("prove-rail").hidden = false;
  $("prove-agent").textContent = label;
  $<HTMLAnchorElement>("prove-page").href = `/a/${encodeURIComponent(badge)}`;
  showError(null);
  $("h-prove").focus();
  // Name the agent and its owner, so the right account is picked in the wallet first.
  api<{
    tokenId: string;
    ownerAccount: string;
    ownerIsBusiness?: boolean;
    card: { name?: string } | null;
  }>(`/api/agents/${encodeURIComponent(badge)}/profile`)
    .then((p) => {
      proveOwner = p.ownerAccount;
      $("prove-agent").textContent =
        `${p.card?.name ?? badge}, token ${p.tokenId}, owned by ${short(p.ownerAccount)}`;
      if (!asked && p.ownerIsBusiness && !state.busy) setProveMode(true);
      $("prove-hint").textContent = ownerHint(p.ownerAccount);
    })
    .catch(() => {});
}

/** The account the wallet will prove from: the one selected in it now. */
async function selectedAccount(wallet: Wallet): Promise<string> {
  const selected = await wallet.getMostRecentlySelectedAccount?.().catch(() => undefined);
  if (selected) return selected;
  const [first] = await wallet.requestAccounts();
  return first ?? "";
}

/** The wallet's answer as JSON text, keeping big numbers exact for Byline's parser. */
function presentationText(presentation: unknown): string {
  const raw = (JSON as unknown as { rawJSON?: (s: string) => unknown }).rawJSON;
  return JSON.stringify(presentation, (_, v) =>
    typeof v === "bigint" ? (raw ? raw(v.toString()) : v.toString()) : v,
  );
}

async function prove() {
  if (state.busy || !proveBadge) return;
  showError(null);
  const button = $<HTMLButtonElement>("prove");
  const rows = { request: $("pr-request"), wallet: $("pr-wallet"), check: $("pr-check") };
  try {
    const wallet = state.wallet ?? (await findWallet());
    if (!wallet) {
      showError("No Concordium wallet found in this browser. Install Concordium Wallet for Web.");
      return;
    }
    if (!wallet.requestVerifiablePresentationV1) {
      showError(
        "This wallet version cannot make Concordium ID proofs yet. Update Concordium Wallet for Web.",
      );
      return;
    }
    state.busy = true;
    button.disabled = true;
    $<HTMLFieldSetElement>("prove-asks").disabled = true;
    await wallet.requestAccounts();
    state.wallet = wallet;
    const selected = await selectedAccount(wallet);
    if (proveOwner && selected && selected !== proveOwner) {
      showError(
        `Your wallet has account ${short(selected)} selected, but this agent is owned by ${short(proveOwner)}. Open the wallet from the browser toolbar, switch to ${short(proveOwner)}, then press Make the proof again.`,
      );
      return;
    }

    setRow(rows.request, "active", "Anchoring…");
    const base = `/api/agents/${encodeURIComponent(proveBadge)}/owner-proof`;
    const req = await api<{
      id: string;
      owner: string;
      request: unknown;
      requestTx: string;
      proving: string[];
    }>(`${base}/request`, { statements: asked() });
    setRow(rows.request, "done", "", req.requestTx);

    setRow(rows.wallet, "active", "Approve in wallet");
    $("prove-hint").textContent =
      `Pick account ${short(req.owner)} in the wallet: it owns this agent. It will prove: ${req.proving.join(", ")}.`;
    const presentation = await wallet.requestVerifiablePresentationV1(req.request);
    setRow(rows.wallet, "done", "Proof made");

    setRow(rows.check, "active", "Checking…");
    const proof = await api<OwnerProof>(base, {
      id: req.id,
      presentation: presentationText(presentation),
    });
    setRow(rows.check, "done", "", proof.auditTx ?? proof.requestTx);
    $("prove-hint").textContent = proof.business
      ? `Proved: ${proof.business.legalName}${proof.business.country ? `, ${proof.business.country}` : ""}.`
      : `Proved: ${proof.proved.join(", ")}.`;
    $<HTMLAnchorElement>("prove-audit").href = `${EXPLORER}${proof.auditTx ?? proof.requestTx}`;
    $("prove-done").hidden = false;
    button.hidden = true;
  } catch (err) {
    for (const li of Object.values(rows)) {
      if (li.classList.contains("active")) setRow(li, "idle", "Not done");
    }
    showError(
      `The proof did not go through: ${(err as Error).message ?? "declined in the wallet"}`,
    );
  } finally {
    state.busy = false;
    button.disabled = false;
    $<HTMLFieldSetElement>("prove-asks").disabled = false;
  }
}

async function copyCommands() {
  await navigator.clipboard.writeText($("commands").textContent ?? "");
  $("copy").textContent = "Copied";
}

$("connect").addEventListener("click", connect);
$<HTMLFormElement>("describe").addEventListener("submit", describe);
$("make-key").addEventListener("click", makeKey);
$("save-key").addEventListener("click", saveKey);
$("key-file").addEventListener("change", loadKey);
$("key-continue").addEventListener("click", () => {
  go("sign");
  void sign();
});
$("sign").addEventListener("click", () => void sign());
$("copy").addEventListener("click", () => void copyCommands());
$("prove").addEventListener("click", () => void prove());
$("prove-switch").addEventListener("click", () => {
  if (!state.busy) setProveMode(!proveBusiness);
});
for (const b of askBoxes()) {
  b.addEventListener("change", () => {
    $("prove-explain").textContent = explainRanges();
  });
}
$("prove-from-done").addEventListener("click", () => {
  const badge = $("prove-from-done").dataset.badge ?? "";
  if (badge) showProve(badge, $("band-intro").textContent ?? badge);
});

const query = new URLSearchParams(window.location.search);
const startBadge = query.get("prove");
if (startBadge && /^[1-9A-HJ-NP-Za-km-z]{10,40}$/.test(startBadge)) {
  const need = (query.get("need") ?? "").split(",");
  $("band-intro").textContent = "Your agent is registered. This adds a Concordium ID proof to it.";
  showProve(startBadge, startBadge, need);
} else {
  go("connect");
}
