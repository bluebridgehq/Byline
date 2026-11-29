import { callMcpTool, type Network, normalizeGithubLogin } from "@byline/core";

export const DEFAULT_MCP_URL = "https://agent-registry-mcp.concordium.com/mcp";
export const DEFAULT_CIS8_NAMESPACE = "byline:git-ssh";
export const TESTNET_CIS8_CONTRACT = { index: 12801, subindex: 0 } as const;

export type ContractPayload = {
  network: Network;
  contract_address: { index: number; subindex: number };
  receive_name: string;
  parameter_hex: string;
  suggested_energy: number;
  sender?: string;
};

export type Cis8CanonicalResult = {
  network: Network;
  byte_length: number;
  bytes_hex: string;
  contract_address: { index: number; subindex: number };
  genesis_hash: string;
};

export type BuildAgentCardInput = {
  name: string;
  description: string;
  agentUri: string;
  ownerAccount: string;
  agentWallet?: string;
  tokenId?: string | number;
  githubLogin: string;
  namespace?: string;
  pubKeyHex?: string;
  version?: string;
};

export type BuildAgentCardResult = {
  card_json: string;
  sha256_hex: string;
  token_address?: string | null;
};

export type McpClientOptions = {
  url?: string;
  network?: Network;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export class ConcordiumMcpClient {
  readonly url: string;
  readonly network: Network;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(opts: McpClientOptions = {}) {
    this.url = opts.url ?? DEFAULT_MCP_URL;
    this.network = opts.network ?? "testnet";
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetch = opts.fetch ?? globalThis.fetch;
  }

  async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const out = await callMcpTool<T>(
      { url: this.url, network: this.network, timeoutMs: this.timeoutMs, fetch: this.fetch },
      name,
      args,
    );
    if (out === null) throw new Error(`MCP tool ${name} returned null`);
    return out;
  }

  buildCis8CanonicalBytes(params: {
    concordiumAccount: string;
    namespace: string;
    pubKeyHex: string;
    proofScheme?: string;
  }): Promise<Cis8CanonicalResult> {
    return this.callTool<Cis8CanonicalResult>("build_cis8_canonical_bytes", {
      concordium_account: params.concordiumAccount,
      external_namespace: params.namespace,
      external_key_namespace: params.namespace,
      external_key_type: "ed25519",
      external_public_key_hex: params.pubKeyHex.toLowerCase(),
      proof_scheme: params.proofScheme ?? "solana-ed25519",
    });
  }

  buildCis8Register(params: {
    sender: string;
    namespace: string;
    pubKeyHex: string;
    signatureHex: string;
    proofScheme?: string;
    metadata?: { key: string; value: string }[];
  }): Promise<ContractPayload> {
    return this.callTool<ContractPayload>("build_cis8_register", {
      sender: params.sender,
      external_key: {
        namespace: params.namespace,
        key_type: "ed25519",
        public_key_hex: params.pubKeyHex.toLowerCase(),
      },
      proof: {
        scheme: params.proofScheme ?? "solana-ed25519",
        signature_hex: params.signatureHex.toLowerCase(),
      },
      metadata: params.metadata ?? [
        { key: "purpose", value: "byline-git-ssh" },
        { key: "label", value: "byline-agent" },
      ],
    });
  }

  async buildAgentCard(input: BuildAgentCardInput): Promise<BuildAgentCardResult> {
    const github = normalizeGithubLogin(input.githubLogin);
    if (!github) {
      throw new Error(
        `"${input.githubLogin}" is not a GitHub login. Pass the agent's login, e.g. --github byline-good-agent`,
      );
    }
    const args: Record<string, unknown> = {
      name: input.name,
      description: input.description,
      agent_uri: input.agentUri,
      owner_account: input.ownerAccount,
      agent_wallet: input.agentWallet ?? input.ownerAccount,
      token_id: input.tokenId ?? null,
      version: input.version ?? "1.0.0",
      services: { github: `https://github.com/${github}` },
    };
    if (input.pubKeyHex) {
      args.external_reference = {
        kind: "Cis8",
        namespace: input.namespace ?? DEFAULT_CIS8_NAMESPACE,
        identifier: input.pubKeyHex.toLowerCase(),
      };
    }
    const raw = await this.callTool<Record<string, unknown>>("build_agent_card", args);
    const cardJson =
      (raw.card_json as string | undefined) ??
      (raw.agent_card_json as string | undefined) ??
      (typeof raw.card === "string"
        ? raw.card
        : raw.card
          ? JSON.stringify(raw.card, null, 2)
          : undefined);
    const sha256Hex =
      (raw.sha256_hex as string | undefined) ??
      (raw.metadata_hash_hex as string | undefined) ??
      (raw.sha256 as string | undefined);
    if (!cardJson || !sha256Hex) {
      throw new Error(`Unexpected build_agent_card response keys: ${Object.keys(raw).join(", ")}`);
    }
    return {
      card_json: cardJson,
      sha256_hex: sha256Hex.toLowerCase(),
      token_address: (raw.token_address as string | null | undefined) ?? null,
    };
  }

  buildRegisterAgent(params: {
    sender: string;
    agentUri?: string | null;
    metadataHashHex?: string | null;
    cis8Contract?: { index: number; subindex: number };
    namespace: string;
    pubKeyHex: string;
  }): Promise<ContractPayload> {
    return this.callTool<ContractPayload>("build_register", {
      sender: params.sender,
      agent_uri: params.agentUri ?? null,
      metadata_hash_hex: params.metadataHashHex?.toLowerCase() ?? null,
      external_reference: {
        contract_address: params.cis8Contract ?? TESTNET_CIS8_CONTRACT,
        kind: "Cis8",
        key: {
          namespace: params.namespace,
          key_type: "ed25519",
          public_key_hex: params.pubKeyHex.toLowerCase(),
        },
      },
    });
  }

  buildSetAgentUri(params: {
    sender: string;
    tokenId: string | number;
    agentUri?: string | null;
    metadataHashHex?: string | null;
  }): Promise<ContractPayload> {
    return this.callTool<ContractPayload>("build_set_agent_uri", {
      sender: params.sender,
      token_id: String(params.tokenId),
      agent_uri: params.agentUri ?? null,
      metadata_hash_hex: params.metadataHashHex?.toLowerCase() ?? null,
    });
  }
}
