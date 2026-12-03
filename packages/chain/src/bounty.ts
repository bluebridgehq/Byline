import type { BountyClient, TxResult } from "@byline/core";
import {
  AccountAddress,
  buildAccountSigner,
  Transaction,
  TransactionExpiry,
} from "@concordium/web-sdk";
import type { ConcordiumGRPCNodeClient } from "@concordium/web-sdk/nodejs";
import {
  CborAccountAddress,
  CborMemo,
  createTokenUpdatePayload,
  Token,
  TokenAmount,
  TokenId,
  TokenOperationType,
  type TokenTransfer,
} from "@concordium/web-sdk/plt";
import { createGrpcClient, jsonSafe } from "./deposit.ts";
import type { SponsorService } from "./sponsor.ts";
import type { GrpcConfig, LoadedWallet } from "./submit.ts";

export const BOUNTY_TOKEN = "EUDemo";

/** A payment the token itself would refuse: off the allow list, too little balance, paused. */
export class BountyRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BountyRefused";
  }
}

function refusal(err: unknown, payer: string, agentWallet: string, tokenId: string): Error {
  if (err instanceof Token.NotAllowedError) {
    const who = String((err as { accountAddress?: unknown }).accountAddress ?? "");
    const side =
      who === payer
        ? "The bounty account"
        : who === agentWallet
          ? "The agent's wallet"
          : "An account";
    return new BountyRefused(`${side} is not on the ${tokenId} allow list.`);
  }
  if (err instanceof Token.InsufficientFundsError) {
    return new BountyRefused(`The bounty account does not hold enough ${tokenId}.`);
  }
  if (err instanceof Token.PausedError) return new BountyRefused(`${tokenId} is paused.`);
  if (err instanceof Token.InvalidTokenAmountError) {
    return new BountyRefused(`That amount does not fit ${tokenId}'s decimals.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

export type BountyClientOptions = {
  /** The account bounties are paid from. */
  payer: LoadedWallet;
  /** Pays the transaction fee, so the payer spends only the bounty itself. */
  sponsor?: SponsorService;
  tokenId?: string;
  grpc?: GrpcConfig;
};

/**
 * Pays bounties as a protocol level token (EUDemo by default). The transfer carries the PR key as
 * its memo, so the payment points back at the pull request on chain.
 */
export class ConcordiumBountyClient implements BountyClient {
  private readonly client: ConcordiumGRPCNodeClient;
  readonly tokenId: string;

  constructor(private readonly opts: BountyClientOptions) {
    this.client = createGrpcClient(opts.grpc);
    this.tokenId = opts.tokenId ?? BOUNTY_TOKEN;
  }

  get payerAddress(): string {
    return this.opts.payer.address;
  }

  /** Throws a readable error when the payer is short or either side is off the allow list. */
  private async prepare(prKey: string, agentWallet: string, amount: string) {
    try {
      return await this.build(prKey, agentWallet, amount);
    } catch (err) {
      throw refusal(err, this.opts.payer.address, agentWallet, this.tokenId);
    }
  }

  private async build(prKey: string, agentWallet: string, amount: string) {
    const token = await Token.fromId(this.client, TokenId.fromString(this.tokenId));
    const sender = AccountAddress.fromBase58(this.opts.payer.address);
    const transfer: TokenTransfer = {
      recipient: CborAccountAddress.fromAccountAddress(AccountAddress.fromBase58(agentWallet)),
      amount: TokenAmount.fromDecimal(amount, token.info.state.decimals),
      memo: CborMemo.fromString(prKey),
    };
    await Token.validateTransfer(token, sender, transfer);
    return {
      sender,
      payload: createTokenUpdatePayload(token.info.id, {
        [TokenOperationType.Transfer]: transfer,
      }),
    };
  }

  async pay(prKey: string, agentWallet: string, amount: string): Promise<TxResult> {
    const { sender, payload } = await this.prepare(prKey, agentWallet, amount);
    const { nonce } = await this.client.getNextAccountNonce(sender);
    const signer = buildAccountSigner(this.opts.payer.exportData);

    if (this.opts.sponsor) {
      const signable = Transaction.tokenUpdate(payload)
        .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(5) })
        .addSponsor(AccountAddress.fromBase58(this.opts.sponsor.sponsorAddress))
        .build();
      const halfSigned = await Transaction.sign(signable, signer);
      const res = await this.opts.sponsor.sponsorAndSubmit(Transaction.toJSON(halfSigned));
      return { txHash: res.txHash };
    }

    const tx = Transaction.tokenUpdate(payload)
      .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(10) })
      .build();
    const signed = await Transaction.sign(tx, signer);
    const hash = await this.client.sendTransaction(Transaction.finalize(signed));
    const final = await this.client.waitForTransactionFinalization(hash);
    const summary = final.summary as { rejectReason?: unknown };
    if (summary.rejectReason) {
      throw new Error(`Bounty ${hash.toString()} rejected: ${jsonSafe(summary.rejectReason)}`);
    }
    return { txHash: hash.toString() };
  }
}
