import type { Hex } from "viem";
import type { SPLIT_ASSET_TRANSFER_METHODS } from "./constants";

/** How the facilitator passes the client's signature to the token through the forwarder. */
export type SplitAssetTransferMethod = (typeof SPLIT_ASSET_TRANSFER_METHODS)[number];

/** Scheme-specific fields of `PaymentRequirements.extra` for the `split` scheme. */
export type SplitExtra = {
  /** EIP-712 domain name of the token. */
  name: string;
  /** EIP-712 domain version of the token. */
  version: string;
  /** Recipient of the fee. The zero address means whoever submits the settlement. */
  feeRecipient: `0x${string}`;
  /** Fee in base units of the asset, as a decimal string. May be "0". */
  feeAmount: string;
  /** Forwarder and token entry point the facilitator must use. */
  assetTransferMethod: SplitAssetTransferMethod;
  /** The forwarder the client signs to and the facilitator settles through. */
  forwarder: `0x${string}`;
  /**
   * The resource server's reference for the purchase, a `bytes32`. It enters the commitment, and
   * the client signs with it as given. The scheme gives it no meaning.
   */
  intentSalt: Hex;
};

/** A `split` requirement after validation. The names are those of the wire and the forwarder. */
export type SplitTerms = {
  asset: `0x${string}`;
  /** The merchant, paid `amount - feeAmount`. */
  payTo: `0x${string}`;
  /** The total the payer authorizes. */
  amount: bigint;
  /** The zero address when the fee is paid to whoever submits the settlement. */
  feeRecipient: `0x${string}`;
  feeAmount: bigint;
  chainId: bigint;
  forwarder: `0x${string}`;
  assetTransferMethod: SplitAssetTransferMethod;
  name: string;
  version: string;
  /** The resource server's reference for the purchase. */
  intentSalt: Hex;
};

/**
 * Every input of the forwarder's nonce commitment: the fields of its `Split` struct, and the
 * chain and forwarder of the EIP-712 domain.
 */
export type SplitCommitment = {
  asset: `0x${string}`;
  from: `0x${string}`;
  payTo: `0x${string}`;
  amount: bigint;
  feeRecipient: `0x${string}`;
  feeAmount: bigint;
  validAfter: bigint;
  validBefore: bigint;
  intentSalt: Hex;
  chainId: bigint;
  forwarder: `0x${string}`;
};

/**
 * `PaymentPayload.payload` for the `split` scheme. The authorization has exactly the fields of the
 * exact scheme's ERC-3009 authorization; the intent salt comes from the requirement.
 */
export type SplitPayload = {
  signature: Hex;
  authorization: {
    from: `0x${string}`;
    /** The forwarder. */
    to: `0x${string}`;
    value: string;
    validAfter: string;
    validBefore: string;
    /** The commitment derived from the split; never trusted, always recomputed. */
    nonce: Hex;
  };
};
