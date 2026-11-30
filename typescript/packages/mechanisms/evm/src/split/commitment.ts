import { encodeFunctionData, getAddress, hashTypedData, type Hex } from "viem";
import { splitForwarderAbi } from "./abi";
import {
  SPLIT_COMMITMENT_DOMAIN_NAME,
  SPLIT_COMMITMENT_DOMAIN_VERSION,
  splitTypes,
} from "./constants";
import type { SplitCommitment, SplitAssetTransferMethod } from "./types";

/**
 * Builds the forwarder's `Split` struct, the first argument of `settle`, from the commitment
 * inputs. The chain and the forwarder are not part of it: they are the EIP-712 domain.
 *
 * @param fields - The commitment inputs
 * @returns The payment terms as the forwarder takes them
 */
export function splitStruct(fields: SplitCommitment) {
  return {
    asset: getAddress(fields.asset),
    from: getAddress(fields.from),
    payTo: getAddress(fields.payTo),
    amount: fields.amount,
    feeRecipient: getAddress(fields.feeRecipient),
    feeAmount: fields.feeAmount,
    validAfter: fields.validAfter,
    validBefore: fields.validBefore,
    intentSalt: fields.intentSalt,
  } as const;
}

/**
 * The commitment as EIP-712 typed data: a `Split` message under the domain
 * `ERC3009ForwarderSplit`, version `1`, the chain and the forwarder.
 *
 * @param fields - The commitment inputs
 * @returns Typed data whose EIP-712 hash is the authorization nonce
 */
export function splitTypedData(fields: SplitCommitment) {
  return {
    domain: {
      name: SPLIT_COMMITMENT_DOMAIN_NAME,
      version: SPLIT_COMMITMENT_DOMAIN_VERSION,
      chainId: fields.chainId,
      verifyingContract: getAddress(fields.forwarder),
    },
    types: splitTypes,
    primaryType: "Split",
    message: splitStruct(fields),
  } as const;
}

/**
 * Derives the ERC-3009 authorization nonce exactly as the split forwarder does: the EIP-712 hash
 * of the `Split`.
 *
 * The nonce commits to the asset, both recipients, the total and the fee, the validity window,
 * the salt, the chain and the forwarder, so a signature over it fixes the whole split.
 *
 * @param fields - The commitment inputs
 * @returns The nonce the client signs and the forwarder recomputes
 */
export function computeSplitNonce(fields: SplitCommitment): Hex {
  return hashTypedData(splitTypedData(fields));
}

/**
 * Splits a 65-byte `eip3009` signature into the three values the forwarder takes.
 *
 * The bytes are `r` (32), `s` (32) and `v` (1), and each is passed on unchanged. Which values
 * are acceptable is the token's decision.
 *
 * @param signature - The client's 65-byte signature
 * @returns `v`, `r` and `s` as they appear in the signature
 */
export function splitVrsSignature(signature: Hex): { v: number; r: Hex; s: Hex } {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error('split assetTransferMethod "eip3009" requires a 65-byte signature');
  }
  return {
    r: `0x${signature.slice(2, 66)}`,
    s: `0x${signature.slice(66, 130)}`,
    v: Number.parseInt(signature.slice(130, 132), 16),
  };
}

/**
 * Encodes the forwarder `settle` call for a signed split.
 *
 * The overload is chosen by the requirement's `assetTransferMethod`, never by signature length: an
 * ERC-1271 signature may itself be 65 bytes long.
 *
 * @param fields - The commitment inputs
 * @param signature - The client's signature
 * @param assetTransferMethod - The method the requirement selected
 * @returns Calldata for the forwarder
 */
export function encodeSplitSettlement(
  fields: SplitCommitment,
  signature: Hex,
  assetTransferMethod: SplitAssetTransferMethod,
): Hex {
  const split = splitStruct(fields);

  if (assetTransferMethod === "eip3009") {
    const { v, r, s } = splitVrsSignature(signature);
    return encodeFunctionData({
      abi: splitForwarderAbi,
      functionName: "settle",
      args: [split, v, r, s],
    });
  }

  if (signature.length <= 2) throw new Error("split signature must not be empty");
  return encodeFunctionData({
    abi: splitForwarderAbi,
    functionName: "settle",
    args: [split, signature],
  });
}
