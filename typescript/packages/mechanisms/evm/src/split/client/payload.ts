import type { PaymentPayloadResult, PaymentRequirements } from "@x402/core/types";
import { getAddress } from "viem";
import type { ClientEvmSigner } from "../../signer";
import { createNonce } from "../../utils";
import { computeSplitNonce } from "../commitment";
import { receiveWithAuthorizationTypes } from "../constants";
import { parseSplitRequirements } from "../requirements";
import type { SplitPayload } from "../types";

/**
 * Creates the payment payload for a `split` requirement.
 *
 * The client signs one ERC-3009 `ReceiveWithAuthorization` to the forwarder for the total
 * amount. The authorization nonce is the commitment to the split, which the client computes
 * itself, so the signature fixes the merchant, the fee recipient and both amounts. A zero fee
 * recipient commits to paying the fee to whoever submits the settlement. Only the forwarder can
 * execute a
 * `ReceiveWithAuthorization`, so the signature cannot be used as a plain transfer.
 *
 * @param signer - The EVM signer for client operations
 * @param x402Version - The x402 protocol version
 * @param requirements - The `split` payment requirement
 * @returns Promise resolving to a payment payload result
 */
export async function createSplitPayload(
  signer: ClientEvmSigner,
  x402Version: number,
  requirements: PaymentRequirements,
): Promise<PaymentPayloadResult> {
  const terms = parseSplitRequirements(requirements);
  const from = getAddress(signer.address);

  const intentSalt = createNonce();
  const validAfter = 0n;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + requirements.maxTimeoutSeconds);
  const value = terms.merchantValue + terms.feeValue;
  const nonce = computeSplitNonce({
    token: terms.token,
    from,
    merchant: terms.merchant,
    merchantValue: terms.merchantValue,
    feeReceiver: terms.feeReceiver,
    feeValue: terms.feeValue,
    validAfter,
    validBefore,
    intentSalt,
    chainId: terms.chainId,
    forwarder: terms.forwarder,
  });

  const signature = await signer.signTypedData({
    domain: {
      name: terms.name,
      version: terms.version,
      chainId: Number(terms.chainId),
      verifyingContract: terms.token,
    },
    types: receiveWithAuthorizationTypes,
    primaryType: "ReceiveWithAuthorization",
    message: { from, to: terms.forwarder, value, validAfter, validBefore, nonce },
  });
  if (terms.assetTransferMethod === "eip3009" && signature.length !== 132) {
    throw new Error(
      'split assetTransferMethod "eip3009" requires a 65-byte signature; this signer cannot pay this requirement',
    );
  }

  const payload: SplitPayload = {
    signature,
    authorization: {
      from,
      to: terms.forwarder,
      value: value.toString(),
      validAfter: validAfter.toString(),
      validBefore: validBefore.toString(),
      nonce,
      intentSalt,
    },
  };
  return { x402Version, payload };
}
