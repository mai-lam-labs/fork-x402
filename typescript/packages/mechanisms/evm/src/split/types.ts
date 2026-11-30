import type { Hex } from "viem";
import type { SPLIT_ASSET_TRANSFER_METHODS } from "./constants";

/** How the facilitator passes the client's signature to the token through the forwarder. */
export type SplitAssetTransferMethod = (typeof SPLIT_ASSET_TRANSFER_METHODS)[number];

/** Scheme-specific fields of `PaymentRequirements.extra` for the `split` scheme. */
export type SplitExtra = {
  /** ERC-712 domain name of the token. */
  name: string;
  /** ERC-712 domain version of the token. */
  version: string;
  /** Recipient of the fee. The zero address means whoever submits the settlement. */
  feeRecipient: `0x${string}`;
  /** Fee in base units of the asset, as a decimal string. May be "0". */
  feeAmount: string;
  /** Forwarder and token entry point the facilitator must use. */
  assetTransferMethod: SplitAssetTransferMethod;
  /** The forwarder the client signs to and the facilitator settles through. */
  forwarder: `0x${string}`;
};

/** A `split` requirement after validation, in the terms the forwarder uses. */
export type SplitTerms = {
  token: `0x${string}`;
  merchant: `0x${string}`;
  merchantValue: bigint;
  /** The zero address when the fee is paid to whoever submits the settlement. */
  feeReceiver: `0x${string}`;
  feeValue: bigint;
  chainId: bigint;
  forwarder: `0x${string}`;
  assetTransferMethod: SplitAssetTransferMethod;
  name: string;
  version: string;
};

/** Every input of the forwarder's nonce commitment. */
export type SplitCommitment = {
  token: `0x${string}`;
  from: `0x${string}`;
  merchant: `0x${string}`;
  merchantValue: bigint;
  feeReceiver: `0x${string}`;
  feeValue: bigint;
  validAfter: bigint;
  validBefore: bigint;
  intentSalt: Hex;
  chainId: bigint;
  forwarder: `0x${string}`;
};

/** `PaymentPayload.payload` for the `split` scheme. */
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
    /** A `bytes32` chosen by the client that enters the commitment. Every value is valid. */
    intentSalt: Hex;
  };
};
