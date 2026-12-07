// Concordium ID proofs (Verify & Access V1) for agent owners: Byline anchors a request, the owner's
// wallet answers with a zero knowledge proof from the identity behind their account, and Byline
// checks it against the chain and anchors an audit record. Nothing about the person is revealed.
import {
  AccountAddress,
  buildAccountSigner,
  CredentialRegistrationId,
  IdentityProviderDID,
  VerifiablePresentationV1,
  VerificationAuditRecordV1,
  VerificationRequestV1,
} from "@concordium/web-sdk";
import type { ConcordiumGRPCNodeClient } from "@concordium/web-sdk/nodejs";
import JSONBig from "json-bigint";
import { createGrpcClient } from "./deposit.ts";
import type { GrpcConfig, LoadedWallet } from "./submit.ts";

/** What an owner can prove, in the words the agent page shows. */
export const OWNER_PROOF_LABELS = {
  adult: "18 or older",
  id_valid: "ID document not expired",
  eu_nationality: "Nationality in the EU",
  eu_residence: "Resident in the EU",
  business: "A verified business",
} as const;

export type OwnerProofStatement = keyof typeof OWNER_PROOF_LABELS;

/** Every owner proof includes these, so any two proofs can be compared. */
export const BASE_OWNER_PROOF: readonly OwnerProofStatement[] = ["adult", "id_valid"];

/** Identity providers that issue company identities on testnet: Test IDP (Business) and Global FinReg. */
export const BUSINESS_IDPS: readonly number[] = [2, 4];

/** Testnet providers that issue only company identities, so any account they issued is a business's. */
export const BUSINESS_ONLY_IDPS: readonly number[] = [2];

/**
 * The identity providers behind an account's credentials. Public on chain: it says what kind of
 * identity the account has, nothing about who is behind it.
 */
export async function identityProvidersOf(
  account: string,
  client: Pick<ConcordiumGRPCNodeClient, "getAccountInfo"> = createGrpcClient(),
): Promise<number[]> {
  const info = await client.getAccountInfo(AccountAddress.fromBase58(account));
  return Object.values(info.accountCredentials).map((c) => c.value.contents.ipIdentity);
}

/** True when every credential on the account comes from a business only provider. */
export const isBusinessAccount = (idps: readonly number[]) =>
  idps.length > 0 && idps.every((i) => BUSINESS_ONLY_IDPS.includes(i));

/** What a business proof reveals: public facts about the company, never about a person. */
export const BUSINESS_ATTRIBUTES = ["legalName", "legalCountry"] as const;

export const isOwnerProofStatement = (s: unknown): s is OwnerProofStatement =>
  typeof s === "string" && Object.hasOwn(OWNER_PROOF_LABELS, s);

const JB = JSONBig({ useNativeBigInt: true });

export type OwnerProofRequest = {
  /** The request as the wallet takes it (plain JSON, no bigints). */
  json: unknown;
  txHash: string;
  /** Kept on the server to check the answer against. */
  request: VerificationRequestV1.Type;
};

export type CheckedOwnerProof = {
  /** The account whose credential made the proof. */
  account: string;
  /** Attribute values the proof revealed, such as a company's legal name. */
  revealed: Record<string, string>;
  credId: string;
  issuer: string;
  record: VerificationAuditRecordV1.Type;
};

const yyyymmdd = (d: Date) => d.toISOString().slice(0, 10).replaceAll("-", "");

/** Reads a presentation the browser sent as JSON text, keeping big numbers exact. */
export function parsePresentation(text: string): VerifiablePresentationV1.Type {
  return VerifiablePresentationV1.fromJSON(JB.parse(text));
}

/** The given context values of a presentation, by label. */
function givenContext(p: VerifiablePresentationV1.Type): Record<string, string> {
  const json = JSON.parse(JB.stringify(p.toJSON())) as {
    presentationContext?: { given?: { label: string; context: string }[] };
  };
  return Object.fromEntries(
    (json.presentationContext?.given ?? []).map((g) => [g.label, g.context]),
  );
}

export class IdProofService {
  private readonly client: ConcordiumGRPCNodeClient;

  constructor(
    private readonly wallet: LoadedWallet | null,
    grpc: GrpcConfig = {},
    /** Testnet identity providers whose identities count. */
    private readonly idps: number[] = [0, 1, 2, 3, 4],
  ) {
    this.client = createGrpcClient(grpc);
  }

  private sender() {
    if (!this.wallet) throw new Error("no operator wallet, so Byline cannot anchor proof requests");
    return {
      sender: AccountAddress.fromBase58(this.wallet.address),
      signer: buildAccountSigner(this.wallet.exportData),
    };
  }

  /** Anchors a request for the given statements and waits until the wallet can find it. */
  async createRequest(opts: {
    nonce: Uint8Array;
    connectionId: string;
    resourceId: string;
    contextString: string;
    statements?: readonly OwnerProofStatement[];
    now?: Date;
  }): Promise<OwnerProofRequest> {
    const context = VerificationRequestV1.createSimpleContext(
      opts.nonce,
      opts.connectionId,
      opts.resourceId,
      opts.contextString,
    );
    const today = yyyymmdd(opts.now ?? new Date());
    const statements = opts.statements ?? BASE_OWNER_PROOF;
    const claims = VerificationRequestV1.claimsBuilder()
      .addAccountClaims(
        (statements.includes("business") ? BUSINESS_IDPS : this.idps).map(
          (i) => new IdentityProviderDID("Testnet", i),
        ),
        (b) => {
          for (const s of statements) {
            if (s === "adult") b.addMinimumAge(18);
            else if (s === "id_valid") b.addRange("idDocExpiresAt", today, "99991231");
            else if (s === "eu_nationality") b.addEUNationality();
            else if (s === "eu_residence") b.addEUResidency();
            else for (const a of BUSINESS_ATTRIBUTES) b.revealAttribute(a);
          }
        },
      )
      .getClaims();
    const request = await VerificationRequestV1.createAndAnchor(
      this.client,
      this.sender(),
      context,
      claims,
      { byline: "owner-proof" },
    );
    await this.client.waitForTransactionFinalization(request.transactionRef);
    return {
      json: JSON.parse(JB.stringify(request.toJSON())),
      txHash: request.transactionRef.toString(),
      request,
    };
  }

  /**
   * Checks the presentation against the anchored request and the chain: the context matches, the
   * zero knowledge proofs hold, the credential is active and the statements are the ones asked.
   */
  async check(
    id: string,
    request: VerificationRequestV1.Type,
    presentation: VerifiablePresentationV1.Type,
    expect: { resourceId: string; connectionId: string },
  ): Promise<CheckedOwnerProof> {
    const given = givenContext(presentation);
    if (given.ResourceID !== expect.resourceId || given.ConnectionID !== expect.connectionId) {
      throw new Error("the proof was made for a different request");
    }
    const json = JSON.parse(JB.stringify(presentation.toJSON())) as {
      verifiableCredential?: {
        type: string[];
        issuer: string;
        credentialSubject: {
          id: string;
          statement?: { type: string; attributeTag?: string; attributeValue?: unknown }[];
        };
      }[];
    };
    const creds = json.verifiableCredential ?? [];
    const cred = creds[0];
    if (creds.length !== 1 || !cred?.type.includes("ConcordiumAccountBasedCredential")) {
      throw new Error("the proof has to come from one account credential");
    }
    const checked = await VerificationAuditRecordV1.createChecked(
      id,
      request,
      presentation,
      this.client,
      "Testnet",
    );
    if (checked.type !== "success") throw checked.error;

    const credId = cred.credentialSubject.id.slice(cred.credentialSubject.id.lastIndexOf(":") + 1);
    const info = await this.client.getAccountInfo(CredentialRegistrationId.fromHexString(credId));
    const revealed: Record<string, string> = {};
    for (const st of cred.credentialSubject.statement ?? []) {
      if (st.type === "AttributeValue" && st.attributeTag) {
        revealed[st.attributeTag] = String(st.attributeValue ?? "");
      }
    }
    return {
      account: info.accountAddress.address,
      revealed,
      credId,
      issuer: cred.issuer,
      record: checked.result,
    };
  }

  /** Puts the audit record's hash on chain, so the check itself is on the record. */
  async anchorRecord(record: VerificationAuditRecordV1.Type): Promise<string> {
    const hash = await VerificationAuditRecordV1.registerAnchor(
      record,
      this.client,
      this.sender(),
      {
        byline: "owner-proof",
      },
    );
    await this.client.waitForTransactionFinalization(hash);
    return hash.toString();
  }
}
