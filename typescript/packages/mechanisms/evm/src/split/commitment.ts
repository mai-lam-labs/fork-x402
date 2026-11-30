import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, type Hex } from "viem";
import { splitForwarderAbi } from "./abi";
import type { SplitCommitment, SplitAssetTransferMethod } from "./types";

/**
 * Derives the ERC-3009 authorization nonce exactly as the split forwarder does.
 *
 * The nonce commits to the token, both recipients, both amounts, the validity window, the salt,
 * the chain and the forwarder, so a signature over it fixes the whole split.
 *
 * @param fields - The commitment inputs
 * @returns The nonce the client signs and the forwarder recomputes
 */
export function computeSplitNonce(fields: SplitCommitment): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [
        getAddress(fields.token),
        getAddress(fields.from),
        getAddress(fields.merchant),
        fields.merchantValue,
        getAddress(fields.feeReceiver),
        fields.feeValue,
        fields.validAfter,
        fields.validBefore,
        fields.intentSalt,
        fields.chainId,
        getAddress(fields.forwarder),
      ],
    ),
  );
}

/**
 * Builds the forwarder's `Split` struct, the first argument of `settle`, from the commitment
 * inputs. The chain and the forwarder are not part of it: the forwarder adds its own.
 *
 * @param fields - The commitment inputs
 * @returns The payment terms as the forwarder takes them
 */
export function splitStruct(fields: SplitCommitment) {
  return {
    token: getAddress(fields.token),
    from: getAddress(fields.from),
    merchant: getAddress(fields.merchant),
    merchantValue: fields.merchantValue,
    feeReceiver: getAddress(fields.feeReceiver),
    feeValue: fields.feeValue,
    validAfter: fields.validAfter,
    validBefore: fields.validBefore,
    intentSalt: fields.intentSalt,
  } as const;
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
