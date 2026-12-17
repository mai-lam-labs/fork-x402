import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { InMemoryPendingSettlementStore, PendingSettlementStore } from "@x402/core/facilitator";
import {
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  isAddress,
  keccak256,
  parseEventLogs,
  recoverTypedDataAddress,
  zeroAddress,
  type Hex,
  type PublicClient,
} from "viem";
import { eip3009ABI } from "../../constants";
import {
  waitAndReturnSettleResponse,
  withPendingSettlementStore,
} from "../../shared/settleReceipt";
import type { FacilitatorEvmSigner } from "../../signer";
import { validateEip3009Payload } from "../../types";
import { authorizationUsedOrCanceledErrorAbi, splitForwarderAbi } from "../abi";
import { computeSplitNonce, splitStruct, splitVrsSignature } from "../commitment";
import {
  SPLIT_FORWARDER_ADDRESS,
  SPLIT_FORWARDER_RUNTIME_CODE_HASH,
  SPLIT_SCHEME,
  receiveWithAuthorizationTypes,
} from "../constants";
import * as Errors from "../errors";
import { findSplitFeeSchedule, suggestedSplitFee, type SplitAssetSchedules } from "../fees";
import { parseSplitRequirements } from "../requirements";
import type { SplitCommitment, SplitPayload, SplitAssetTransferMethod, SplitTerms } from "../types";

const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
/** A forwarder's `Settled` log, as a {@link SplitSettledLogReader} returns it. */
export type SplitSettledLog = {
  /** The transaction that emitted the log. */
  transactionHash: `0x${string}`;
  args: {
    nonce: Hex;
    payTo: `0x${string}`;
    feeRecipient: `0x${string}`;
    asset: `0x${string}`;
    from: `0x${string}`;
    amount: bigint;
    feeAmount: bigint;
  };
};

/**
 * Finds the `Settled` logs a forwarder emitted for a nonce. The facilitator uses it when a
 * payment's nonce is already used at settlement, to report a payment that someone else settled.
 */
export interface SplitSettledLogReader {
  /**
   * Returns the `Settled` logs `forwarder` emitted with `nonce` in a block whose timestamp is after
   * `after` and before `before`, in seconds. A conformant forwarder emits at most one.
   */
  settledLogs(args: {
    forwarder: `0x${string}`;
    nonce: Hex;
    after: bigint;
    before: bigint;
  }): Promise<readonly SplitSettledLog[]>;
}

/**
 * A {@link SplitSettledLogReader} over a viem public client.
 *
 * A settlement's block has a timestamp inside the payment's validity window, so the reader turns
 * the window into a block range, using `blockTime` and the timestamps of the latest block and of
 * the block where the range starts. It then asks for the logs in pages of at most `maxBlockRange`
 * blocks, newest first, and stops at the first page that has one.
 *
 * `blockTime` must not be longer than the chain's shortest average time between blocks: a value
 * that is too long gives a range too short, which can miss a log. One that is too short only
 * searches more blocks.
 *
 * @param client - A public client for the facilitator's chain
 * @param options - How the chain's time maps to blocks, and the RPC's limit
 * @param options.blockTime - Seconds between blocks, at most; may be a fraction
 * @param options.maxBlockRange - The most blocks to ask for in one `eth_getLogs` call. The default
 *   of 10 suits free RPC plans; a higher limit, where the RPC allows one, takes fewer calls
 * @returns The log reader
 */
export function splitSettledLogReader(
  client: Pick<PublicClient, "getBlock" | "getLogs">,
  options: { blockTime: number; maxBlockRange?: bigint },
): SplitSettledLogReader {
  const { blockTime } = options;
  if (!(blockTime > 0)) throw new Error("split settled log reader blockTime must be positive");
  const maxBlockRange = options.maxBlockRange ?? 10n;
  if (maxBlockRange < 1n)
    throw new Error("split settled log reader maxBlockRange must be positive");
  // The most blocks whose timestamps fall within a span of `seconds`.
  const blocksWithin = (seconds: bigint): bigint =>
    seconds < 0n ? 1n : BigInt(Math.ceil((Number(seconds) + 1) / blockTime));

  return {
    async settledLogs({ forwarder, nonce, after, before }) {
      // The latest block, read now: an older one would miss a settlement made since.
      const head = await client.getBlock({ blockTag: "latest" });
      if (head.timestamp <= after) return [];
      const back = blocksWithin(head.timestamp - after);
      const fromBlock = head.number > back ? head.number - back : 0n;
      let toBlock = head.number;
      if (head.timestamp >= before) {
        // The window has closed. Bound its end from the block where the range starts, which is
        // no later than `after`.
        const start = await client.getBlock({ blockNumber: fromBlock });
        const end = fromBlock + blocksWithin(before - start.timestamp);
        if (end < toBlock) toBlock = end;
      }

      // Newest first: a payment is usually asked about soon after it settled.
      for (let high = toBlock; high >= fromBlock; high -= maxBlockRange) {
        const low = high - fromBlock >= maxBlockRange ? high - maxBlockRange + 1n : fromBlock;
        const logs = await client.getLogs({
          address: forwarder,
          event: settledEventAbi,
          args: { nonce },
          fromBlock: low,
          toBlock: high,
        });
        if (logs.length > 0) {
          return logs.map(log => ({
            transactionHash: log.transactionHash as `0x${string}`,
            args: log.args as SplitSettledLog["args"],
          }));
        }
      }
      return [];
    },
  };
}

const settledEventAbi = splitForwarderAbi[2];

export interface SplitEvmSchemeConfig {
  /**
   * Where this facilitator wants its fee paid. It is advertised in `/supported`, and a payment
   * naming any other fee recipient is refused.
   *
   * The zero address means whoever submits the settlement: the fee is then paid to the signer
   * that sends the transaction. Anyone may settle such a payment first and collect the fee; the
   * facilitator then reports the payment as settled by that transaction.
   *
   * @default the zero address
   */
  feeRecipient?: `0x${string}`;
  /**
   * The tokens this facilitator settles, per CAIP-2 network, and for each the asset transfer methods
   * it accepts with the fee schedule it suggests. It is advertised in `/supported` as
   * `extra.assets`. An asset or a method that is not listed is not supported and is refused.
   *
   * List `eip3009-bytes` only for a token whose code has been checked to implement the bytes-signature
   * `receiveWithAuthorization` overload.
   */
  assets: Record<string, SplitAssetSchedules>;
  /**
   * Decides whether a payment's fee is worth settling. Called at verification and again at
   * settlement. The forwarder accepts any fee, including zero, so this policy is the only thing
   * that stops an underpaid settlement.
   *
   * @default accepts a fee that is at least what the advertised schedule suggests for the amount
   * the merchant receives
   */
  acceptFee?: (terms: SplitTerms, requirements: PaymentRequirements) => boolean | Promise<boolean>;
  /**
   * Seconds that must remain before `validBefore` for a payment to be accepted.
   *
   * @default 6
   */
  minValiditySeconds?: number;
  /**
   * The furthest `validBefore` may be from now, in seconds, for a payment to be accepted. It also
   * bounds the search for a payment someone else settled: from this long before `validBefore`
   * (or from `validAfter`, if later) until `validBefore`. Clients sign for `maxTimeoutSeconds`, so
   * a requirement with a longer timeout is refused.
   *
   * @default 1200 (20 minutes)
   */
  maxValiditySeconds?: number;
  /**
   * Lets a retried settle for the same payment reconcile against a transaction that was already
   * broadcast instead of verifying and broadcasting again, as the exact scheme's facilitator
   * does. Inject a shared, network-backed store for a multi-instance facilitator.
   *
   * @default a fresh in-memory store
   */
  pendingSettlementStore?: PendingSettlementStore;
  /**
   * Finds the forwarder's `Settled` log for a nonce, so that a payment someone else settled is
   * reported as settled. Use {@link splitSettledLogReader} with a public client for the chain and
   * its block time.
   */
  settledLogs: SplitSettledLogReader;
}

type Checked =
  | { ok: true; payer: `0x${string}`; terms: SplitTerms; fields: SplitCommitment; signature: Hex }
  | { ok: false; payer?: string; reason: string; message?: string };

/**
 * EVM facilitator implementation for the Split payment scheme.
 *
 * It verifies that a payment is exactly the split its requirement describes and settles it by
 * calling the forwarder, which pays the merchant and the fee recipient in one transaction.
 */
export class SplitEvmScheme implements SchemeNetworkFacilitator {
  readonly scheme = SPLIT_SCHEME;
  readonly caipFamily = "eip155:*";
  private readonly feeRecipient: `0x${string}`;
  private readonly minValiditySeconds: number;
  private readonly maxValiditySeconds: number;
  private readonly pendingStore: PendingSettlementStore;

  /**
   * Use {@link SplitEvmScheme.create}, which checks the forwarder before the scheme can be
   * registered.
   *
   * @param signer - The EVM signer for facilitator operations
   * @param config - Fee recipient, supported assets and acceptance policy
   */
  private constructor(
    private readonly signer: FacilitatorEvmSigner,
    private readonly config: SplitEvmSchemeConfig,
  ) {
    const feeRecipient = config.feeRecipient ?? zeroAddress;
    if (!isAddress(feeRecipient, { strict: false })) {
      throw new Error("split facilitator feeRecipient must be an address");
    }
    this.feeRecipient = getAddress(feeRecipient);
    // Fail on a malformed or duplicated entry now instead of when a payment arrives.
    for (const assets of Object.values(config.assets)) {
      for (const [asset, methods] of Object.entries(assets)) {
        for (const method of Object.keys(methods)) {
          findSplitFeeSchedule(assets, asset, method as SplitAssetTransferMethod);
        }
      }
    }
    const minValiditySeconds = config.minValiditySeconds ?? 6;
    if (!Number.isSafeInteger(minValiditySeconds) || minValiditySeconds < 0) {
      throw new Error("split facilitator minValiditySeconds must be a non-negative integer");
    }
    this.minValiditySeconds = minValiditySeconds;
    const maxValiditySeconds = config.maxValiditySeconds ?? 1200;
    if (!Number.isSafeInteger(maxValiditySeconds) || maxValiditySeconds <= minValiditySeconds) {
      throw new Error(
        "split facilitator maxValiditySeconds must be an integer greater than minValiditySeconds",
      );
    }
    this.maxValiditySeconds = maxValiditySeconds;
    this.pendingStore = config.pendingSettlementStore ?? new InMemoryPendingSettlementStore();
  }

  /**
   * Creates a facilitator for the chain the signer is connected to.
   *
   * A facilitator must not advertise the scheme on a chain where its forwarder is not deployed,
   * and everything registered with the x402 facilitator is advertised. This therefore checks the
   * forwarder's runtime code first and fails when it is missing or different.
   *
   * @param signer - The EVM signer for facilitator operations
   * @param config - Fee recipient, supported assets and acceptance policy
   * @returns A facilitator that may be registered for the signer's chain
   */
  static async create(
    signer: FacilitatorEvmSigner,
    config: SplitEvmSchemeConfig,
  ): Promise<SplitEvmScheme> {
    const code = await signer.getCode({ address: SPLIT_FORWARDER_ADDRESS });
    if (!code || keccak256(code) !== SPLIT_FORWARDER_RUNTIME_CODE_HASH) {
      throw new Error(
        `the split forwarder is not deployed at ${SPLIT_FORWARDER_ADDRESS} on the signer's chain, so the scheme must not be advertised there`,
      );
    }
    return new SplitEvmScheme(signer, config);
  }

  /**
   * Returns this facilitator's `/supported` entry for a network: the forwarder it settles
   * through, where it wants its fee paid, and the assets and asset transfer methods it accepts with
   * a suggested fee schedule for each.
   *
   * @param network - The network identifier
   * @returns The advertised forwarder, fee recipient and assets
   */
  getExtra(network: string): Record<string, unknown> | undefined {
    return {
      forwarder: SPLIT_FORWARDER_ADDRESS,
      feeRecipient: this.feeRecipient,
      assets: this.config.assets[network] ?? {},
    };
  }

  /**
   * Returns the facilitator signer addresses for the split scheme.
   *
   * @param _ - The network identifier (unused)
   * @returns Array of facilitator signer addresses
   */
  getSigners(_: string): string[] {
    return [...this.signer.getAddresses()];
  }

  /**
   * Verifies a split payment payload against its requirements.
   *
   * @param payload - The payment payload to verify
   * @param requirements - The payment requirements to verify against
   * @returns Promise resolving to a verification response
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    const checked = await this.check(payload, requirements);
    if (checked.ok) return { isValid: true, payer: checked.payer };
    return {
      isValid: false,
      invalidReason: checked.reason,
      ...(checked.message ? { invalidMessage: checked.message } : {}),
      payer: checked.payer,
    };
  }

  /**
   * Settles a split payment by calling the forwarder.
   *
   * Every verification rule is repeated first, because an authorization can be used, cancelled,
   * expire or lose its balance after `/verify`. Success is reported only when the transaction
   * succeeded and emitted the expected `Settled` event.
   *
   * @param payload - The payment payload to settle
   * @param requirements - The payment requirements
   * @returns Promise resolving to a settlement response
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const network = requirements.network;
    const refused = (failure: Extract<Checked, { ok: false }>): SettleResponse => ({
      success: false,
      errorReason: failure.reason,
      ...(failure.message ? { errorMessage: failure.message } : {}),
      payer: failure.payer,
      transaction: "",
      network,
    });

    // A retry of a payment whose transaction was already broadcast reconciles against that
    // transaction. The payment is parsed first so the receipt can be checked against its terms.
    const parsed = await this.parse(payload, requirements);
    if (!parsed.ok) return refused(parsed);
    const pendingKey = pendingSettlementKey(parsed.fields);
    const broadcast = await this.pendingStore.get(pendingKey);
    if (broadcast) {
      await this.pendingStore.delete(pendingKey);
      const result = await this.awaitSettlement(
        parsed,
        broadcast as `0x${string}`,
        network,
        pendingKey,
      );
      return this.reconcileReverted(parsed, network, result);
    }

    const checked = await this.check(payload, requirements);
    if (!checked.ok) {
      // A used nonce may have paid this split, through someone else's transaction or a request
      // whose response was lost. A settled payment is reported as settled even when it would now
      // fail another rule, such as an expired window.
      if (checked.reason === Errors.ErrAuthorizationUsed) {
        return this.reconcileUsed(parsed, network, refused(checked));
      }
      const used = await this.nonceUsed(parsed);
      if (used === undefined) {
        // Someone may have settled it: the outcome is unknown, not the check's failure.
        return { ...refused(checked), errorReason: Errors.ErrSettlementUnknown };
      }
      return used ? this.reconcileUsed(parsed, network, refused(checked)) : refused(checked);
    }

    const { payer, terms, fields, signature } = checked;
    let tx: `0x${string}`;
    try {
      tx = await this.signer.writeContract({
        address: terms.forwarder,
        ...settleCall(terms, fields, signature),
      });
    } catch (error) {
      return this.reconcileReverted(checked, network, {
        success: false,
        errorReason: Errors.ErrTransactionReverted,
        errorMessage: error instanceof Error ? error.message : String(error),
        payer,
        transaction: "",
        network,
      });
    }
    const result = await this.awaitSettlement(checked, tx, network, pendingKey);
    return this.reconcileReverted(checked, network, result);
  }

  /**
   * Reconciles a settlement that reverted: if the nonce has since been used, the payment may have
   * been settled by another transaction.
   *
   * @param payment - The parsed payment
   * @param network - The network
   * @param result - The facilitator's own result
   * @returns The result to report
   */
  private async reconcileReverted(
    payment: Extract<Checked, { ok: true }>,
    network: Network,
    result: SettleResponse,
  ): Promise<SettleResponse> {
    if (result.success || result.errorReason !== Errors.ErrTransactionReverted) return result;
    const used = await this.nonceUsed(payment);
    if (used === undefined) {
      // Someone else may have settled it: the outcome is unknown, not a revert.
      return { ...result, errorReason: Errors.ErrSettlementUnknown };
    }
    return used ? this.reconcileUsed(payment, network, result) : result;
  }

  /**
   * Reads whether a payment's nonce is used or cancelled.
   *
   * @param payment - The parsed payment
   * @returns Whether it is used, or undefined when it cannot be read
   */
  private async nonceUsed(payment: Extract<Checked, { ok: true }>): Promise<boolean | undefined> {
    try {
      return (await this.signer.readContract({
        address: payment.terms.asset,
        abi: eip3009ABI,
        functionName: "authorizationState",
        args: [payment.payer, computeSplitNonce(payment.fields)],
      })) as boolean;
    } catch {
      return undefined;
    }
  }

  /**
   * Reports a payment whose nonce is used: settled, when the forwarder emitted a `Settled` log for
   * this payment, whoever submitted it; otherwise `invalid_split_evm_authorization_used`, or
   * `invalid_split_evm_settlement_unknown` when the lookup fails.
   *
   * @param payment - The parsed payment
   * @param network - The network
   * @param failure - The failure that led here, whose transaction hash is kept
   * @returns The settlement response
   */
  private async reconcileUsed(
    payment: Extract<Checked, { ok: true }>,
    network: Network,
    failure: SettleResponse,
  ): Promise<SettleResponse> {
    const { payer, terms, fields } = payment;
    const nonce = computeSplitNonce(fields);
    // The token accepts the authorization only inside its validity window, and this facilitator
    // accepts no window longer than maxValiditySeconds.
    const earliest = fields.validBefore - BigInt(this.maxValiditySeconds);
    let logs: readonly SplitSettledLog[];
    try {
      logs = await this.config.settledLogs.settledLogs({
        forwarder: terms.forwarder,
        nonce,
        after: fields.validAfter > earliest ? fields.validAfter : earliest,
        before: fields.validBefore,
      });
    } catch (error) {
      return {
        success: false,
        errorReason: Errors.ErrSettlementUnknown,
        errorMessage: `could not look up the Settled log: ${
          error instanceof Error ? error.message : String(error)
        }`,
        payer,
        transaction: failure.transaction,
        network,
      };
    }
    const settled = logs.find(({ args }) =>
      settledThisPayment(args, payment, address =>
        terms.feeRecipient === zeroAddress ? true : getAddress(address) === terms.feeRecipient,
      ),
    );
    if (settled) {
      return { success: true, payer, transaction: settled.transactionHash, network };
    }
    return {
      success: false,
      errorReason: Errors.ErrAuthorizationUsed,
      payer,
      transaction: failure.transaction,
      network,
    };
  }

  /**
   * Waits for a settlement transaction and requires the forwarder's `Settled` for this payment in
   * its receipt, paying out exactly the committed total with at most the committed fee. A receipt
   * that cannot be fetched is recorded as pending so a retry reconciles against the same
   * transaction.
   *
   * @param payment - The parsed payment
   * @param tx - The broadcast transaction hash
   * @param network - The network the transaction was sent to
   * @param pendingKey - Key under which a pending settlement is stored
   * @returns The settlement response
   */
  private awaitSettlement(
    payment: Extract<Checked, { ok: true }>,
    tx: `0x${string}`,
    network: Network,
    pendingKey: string,
  ): Promise<SettleResponse> {
    const { payer, terms } = payment;
    // With a zero fee recipient the fee is paid to the caller, and `Settled` names that address.
    const paidFeeTo = (address: string): boolean =>
      terms.feeRecipient === zeroAddress
        ? this.signer.getAddresses().some(signer => getAddress(signer) === getAddress(address))
        : getAddress(address) === terms.feeRecipient;
    return withPendingSettlementStore(
      this.pendingStore,
      pendingKey,
      () =>
        waitAndReturnSettleResponse(this.signer, tx, network, payer, {
          failedStatusReason: Errors.ErrTransactionReverted,
          validateReceipt: receipt => {
            const logs = [...(receipt.logs ?? [])];
            const settled = parseEventLogs({ abi: splitForwarderAbi, eventName: "Settled", logs })
              .filter(log => getAddress(log.address) === terms.forwarder)
              .some(({ args }) => settledThisPayment(args, payment, paidFeeTo));
            if (settled) return undefined;
            return {
              success: false,
              errorReason: Errors.ErrTransactionReverted,
              errorMessage: "the transaction did not emit the expected Settled event",
              payer,
              transaction: tx,
              network,
            };
          },
        }),
      Errors.ErrTransactionReverted,
    );
  }

  /**
   * Runs the rules that need neither the clock nor the chain: the payment is well formed, pays
   * the forwarder the exact total, and its nonce and signature commit to this split.
   *
   * @param payment - The payment payload
   * @param requirements - The payment requirements
   * @returns The validated terms, or the first rule that failed
   */
  private async parse(
    payment: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<Checked> {
    const body = payment.payload as Partial<SplitPayload> | undefined;
    const authorization = body?.authorization;
    const claimedPayer = typeof authorization?.from === "string" ? authorization.from : undefined;
    const fail = (reason: string, message?: string): Checked => ({
      ok: false,
      payer: claimedPayer,
      reason,
      message,
    });

    // Rule 1: scheme, network and asset agree.
    if (requirements.scheme !== SPLIT_SCHEME || payment.accepted?.scheme !== SPLIT_SCHEME) {
      return fail(Errors.ErrScheme);
    }
    if (
      payment.accepted.network !== requirements.network ||
      String(payment.accepted.asset).toLowerCase() !== String(requirements.asset).toLowerCase()
    ) {
      return fail(Errors.ErrNetworkMismatch);
    }

    // Rule 2: payload shape. The ERC-3009 fields are validated exactly as the exact scheme
    // validates them.
    const malformed = validateEip3009Payload(body);
    if (malformed || !body?.signature || !authorization) {
      return fail(Errors.ErrPayloadFormat, malformed);
    }
    const payer = getAddress(authorization.from);
    // A signature that is present but not hex is an invalid signature, not a missing field.
    if (!HEX.test(body.signature)) {
      return { ok: false, payer, reason: Errors.ErrSignature, message: "signature must be hex" };
    }
    const signature = body.signature as Hex;

    // Rules 3, 6, 7 (static part) and 8: the requirement itself, including its intent salt.
    let terms: SplitTerms;
    try {
      terms = parseSplitRequirements(requirements);
    } catch (error) {
      if (error instanceof Errors.SplitRequirementsError) return fail(error.reason, error.message);
      throw error;
    }
    if (payer === zeroAddress) return fail(Errors.ErrRecipients, "from is the zero address");
    if (!this.schedule(requirements.network, terms)) {
      return fail(
        Errors.ErrUnsupportedAssetTransferMethod,
        `"${terms.assetTransferMethod}" for ${terms.asset} on ${requirements.network} is not supported`,
      );
    }

    // Rule 5: the authorization pays the forwarder.
    if (getAddress(authorization.to) !== terms.forwarder) {
      return fail(Errors.ErrRecipientMismatch);
    }
    // Rule 7: the authorization is for exactly the total.
    if (BigInt(authorization.value) !== terms.amount) {
      return fail(Errors.ErrAmountMismatch);
    }
    // Rule 9: the nonce is the commitment to this split, with the resource server's intent salt.
    const fields: SplitCommitment = {
      asset: terms.asset,
      from: payer,
      payTo: terms.payTo,
      amount: terms.amount,
      feeRecipient: terms.feeRecipient,
      feeAmount: terms.feeAmount,
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      intentSalt: terms.intentSalt,
      chainId: terms.chainId,
      forwarder: terms.forwarder,
    };
    if (computeSplitNonce(fields) !== authorization.nonce.toLowerCase()) {
      return fail(Errors.ErrNonceMismatch);
    }

    // Rule 10: the shape of the signature. For "eip3009" this also recovers the signer off chain, to
    // reject a bad signature before any chain call. The token remains the authority (rule 14).
    const signatureFailure = await signatureProblem(terms, fields, signature);
    if (signatureFailure) return fail(signatureFailure.reason, signatureFailure.message);

    return { ok: true, payer, terms, fields, signature };
  }

  /**
   * Runs every verification rule of the scheme.
   *
   * @param payment - The payment payload
   * @param requirements - The payment requirements
   * @returns The validated terms, or the first rule that failed
   */
  private async check(
    payment: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<Checked> {
    const parsed = await this.parse(payment, requirements);
    if (!parsed.ok) return parsed;
    const { payer, terms, fields, signature } = parsed;
    const fail = (reason: string, message?: string): Checked => ({
      ok: false,
      payer,
      reason,
      message,
    });

    // Rule 11: the validity window is open and leaves time to settle.
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (fields.validAfter >= now) return fail(Errors.ErrValidAfter);
    if (fields.validBefore <= now + BigInt(this.minValiditySeconds)) {
      return fail(Errors.ErrValidBefore);
    }
    if (fields.validBefore > now + BigInt(this.maxValiditySeconds)) {
      return fail(
        Errors.ErrValidBefore,
        `validBefore is more than ${this.maxValiditySeconds} seconds away`,
      );
    }

    // Rule 13: the fee is one this facilitator accepts.
    if (terms.feeRecipient !== this.feeRecipient) {
      return fail(Errors.ErrFeeNotAccepted, `fee recipient must be ${this.feeRecipient}`);
    }
    const accepted = this.config.acceptFee
      ? await this.config.acceptFee(terms, requirements)
      : this.meetsSchedule(requirements.network, terms);
    if (!accepted) {
      return fail(Errors.ErrFeeNotAccepted, `fee amount ${terms.feeAmount} is not accepted`);
    }

    // Rules 4, 6 and 12: chain state.
    let simulationCaller: `0x${string}`;
    try {
      const forwarderCode = await this.signer.getCode({ address: terms.forwarder });
      if (!forwarderCode || keccak256(forwarderCode) !== SPLIT_FORWARDER_RUNTIME_CODE_HASH) {
        return fail(
          Errors.ErrForwarder,
          `the code at ${terms.forwarder} is not the expected forwarder code`,
        );
      }
      const tokenCode = await this.signer.getCode({ address: terms.asset });
      if (!tokenCode || tokenCode === "0x") {
        return fail(Errors.ErrRecipients, `asset ${terms.asset} has no code`);
      }
      const used = await this.signer.readContract({
        address: terms.asset,
        abi: eip3009ABI,
        functionName: "authorizationState",
        args: [payer, computeSplitNonce(fields)],
      });
      if (used) return fail(Errors.ErrAuthorizationUsed);
      const balance = (await this.signer.readContract({
        address: terms.asset,
        abi: eip3009ABI,
        functionName: "balanceOf",
        args: [payer],
      })) as bigint;
      if (balance < terms.amount) return fail(Errors.ErrInsufficientFunds);
      simulationCaller = this.signer.getAddresses()[0];
    } catch (error) {
      return fail(
        Errors.ErrUnexpectedVerifyError,
        error instanceof Error ? error.message : String(error),
      );
    }

    // Rule 14: the exact settlement call succeeds. The signer interface cannot choose the address
    // a transaction is sent from, so the call is simulated from the first of its addresses.
    try {
      await this.signer.readContract({
        address: terms.forwarder,
        ...settleCall(terms, fields, signature),
        account: simulationCaller,
      });
    } catch (error) {
      // Used or canceled since `authorizationState` was read above.
      if (revertedWith(error, "AuthorizationUsedOrCanceled")) {
        return fail(Errors.ErrAuthorizationUsed);
      }
      return fail(
        Errors.ErrSimulationFailed,
        error instanceof Error ? error.message : String(error),
      );
    }

    return { ok: true, payer, terms, fields, signature };
  }

  /**
   * The schedule this facilitator advertises for a requirement's asset and asset transfer method.
   *
   * @param network - The CAIP-2 network
   * @param terms - The validated split terms
   * @returns The schedule, or undefined when the asset or the method is not supported
   */
  private schedule(network: Network, terms: SplitTerms) {
    return findSplitFeeSchedule(
      this.config.assets[network],
      terms.asset,
      terms.assetTransferMethod,
    );
  }

  /**
   * The default fee policy: the fee is at least what the advertised schedule suggests.
   *
   * @param network - The CAIP-2 network
   * @param terms - The validated split terms
   * @returns True when the fee meets the schedule
   */
  private meetsSchedule(network: Network, terms: SplitTerms): boolean {
    const schedule = this.schedule(network, terms);
    return (
      schedule !== undefined &&
      terms.feeAmount >= suggestedSplitFee(schedule, terms.amount - terms.feeAmount)
    );
  }
}

/**
 * Key under which a broadcast settlement is remembered. The nonce is unique per payer and
 * payment; a signature is not, because a contract wallet may accept the same bytes twice.
 *
 * @param fields - The commitment inputs
 * @returns The store key
 */
function pendingSettlementKey(fields: SplitCommitment): string {
  return ["split", fields.chainId, fields.forwarder, fields.from, computeSplitNonce(fields)]
    .join(":")
    .toLowerCase();
}

/**
 * Whether a `Settled` log's arguments are this payment's: its nonce, merchant, token and payer,
 * exactly the committed total, and at most the committed fee (invariant 4) to the fee recipient.
 *
 * @param args - The log's arguments
 * @param payment - The parsed payment
 * @param paidFeeTo - Whether the fee may have been paid to an address
 * @returns True when the log settled this payment
 */
function settledThisPayment(
  args: SplitSettledLog["args"],
  payment: Extract<Checked, { ok: true }>,
  paidFeeTo: (address: `0x${string}`) => boolean,
): boolean {
  const { payer, terms, fields } = payment;
  return (
    args.nonce.toLowerCase() === computeSplitNonce(fields) &&
    getAddress(args.asset) === terms.asset &&
    getAddress(args.payTo) === terms.payTo &&
    paidFeeTo(args.feeRecipient) &&
    getAddress(args.from) === payer &&
    args.amount === terms.amount &&
    args.feeAmount <= terms.feeAmount
  );
}

/**
 * Builds the forwarder call for a signed split, using only the overload the requirement selected.
 *
 * The overload comes from `assetTransferMethod`, never from signature length: an ERC-1271 signature
 * may itself be 65 bytes long.
 *
 * @param terms - The validated split terms
 * @param fields - The commitment inputs
 * @param signature - The client's signature
 * @returns The ABI, function name and arguments of the call. The ABI carries the selected overload
 *   and the forwarder's error for a used or canceled authorization, so a revert with it decodes.
 */
function settleCall(
  terms: SplitTerms,
  fields: SplitCommitment,
  signature: Hex,
): { abi: readonly unknown[]; functionName: string; args: readonly unknown[] } {
  const split = splitStruct(fields);

  if (terms.assetTransferMethod === "eip3009") {
    // `v`, `r` and `s` are passed as the client sent them.
    const { v, r, s } = splitVrsSignature(signature);
    return {
      abi: [splitForwarderAbi[0], authorizationUsedOrCanceledErrorAbi],
      functionName: "settle",
      args: [split, v, r, s],
    };
  }
  return {
    abi: [splitForwarderAbi[1], authorizationUsedOrCanceledErrorAbi],
    functionName: "settle",
    args: [split, signature],
  };
}

/**
 * Whether a failed contract call reverted with the named error of its ABI.
 *
 * @param error - The error the call threw
 * @param errorName - The error to look for
 * @returns True when the revert data decodes as that error
 */
function revertedWith(error: unknown, errorName: string): boolean {
  if (!(error instanceof BaseError)) return false;
  const revert = error.walk(cause => cause instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError && revert.data?.errorName === errorName;
}

/**
 * Checks the client's signature as far as the selected method allows offchain.
 *
 * An `eip3009` signature must be 65 bytes and an `eip3009-bytes` signature must not be empty. For `eip3009`
 * this also recovers the signer, which the scheme permits but does not require. Which signatures
 * are valid is the token's decision, and the simulation of the settlement call is the
 * authoritative test for both methods.
 *
 * @param terms - The validated split terms
 * @param fields - The commitment inputs
 * @param signature - The client's signature
 * @returns The error reason and a description, or undefined when no problem was found
 */
async function signatureProblem(
  terms: SplitTerms,
  fields: SplitCommitment,
  signature: Hex,
): Promise<{ reason: string; message: string } | undefined> {
  const invalid = (message: string) => ({ reason: Errors.ErrSignature, message });
  if (signature.length <= 2) return invalid("the signature is empty");
  if (terms.assetTransferMethod !== "eip3009") return undefined;

  if (signature.length !== 132) return invalid('"eip3009" requires a 65-byte signature');
  let recovered: `0x${string}`;
  try {
    recovered = await recoverTypedDataAddress({
      domain: {
        name: terms.name,
        version: terms.version,
        chainId: Number(terms.chainId),
        verifyingContract: terms.asset,
      },
      types: receiveWithAuthorizationTypes,
      primaryType: "ReceiveWithAuthorization",
      message: {
        from: fields.from,
        to: fields.forwarder,
        value: fields.amount,
        validAfter: fields.validAfter,
        validBefore: fields.validBefore,
        nonce: computeSplitNonce(fields),
      },
      signature,
    });
  } catch {
    return invalid("the signature is malformed");
  }
  return recovered === fields.from
    ? undefined
    : invalid("the signature does not recover to the payer");
}
