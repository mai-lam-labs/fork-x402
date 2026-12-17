import type { PaymentRequirements } from "@x402/core/types";
import { getAddress, isAddress, zeroAddress, type Hex } from "viem";
import { getEvmChainId } from "../utils";
import {
  ErrExtra,
  ErrForwarder,
  ErrIntentSalt,
  ErrInvalidNetwork,
  ErrRecipients,
  ErrScheme,
  ErrUnsupportedAssetTransferMethod,
  SplitRequirementsError,
} from "./errors";
import { SPLIT_FORWARDER_ADDRESSES, SPLIT_SCHEME, SPLIT_ASSET_TRANSFER_METHODS } from "./constants";
import type { SplitAssetTransferMethod, SplitTerms } from "./types";

const UINT256_MAX = (1n << 256n) - 1n;
const UINT256_DECIMAL = /^(?:0|[1-9][0-9]{0,77})$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/**
 * Parses a base-unit amount written as a decimal string.
 *
 * @param value - The wire value
 * @param field - Field name used in the error message
 * @returns The amount as a bigint
 */
function parseAmount(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !UINT256_DECIMAL.test(value)) {
    throw new SplitRequirementsError(ErrExtra, `split ${field} must be a uint256 decimal string`);
  }
  const amount = BigInt(value);
  if (amount > UINT256_MAX)
    throw new SplitRequirementsError(ErrExtra, `split ${field} exceeds uint256`);
  return amount;
}

/**
 * Validates and normalizes an address field.
 *
 * @param value - The wire value
 * @param field - Field name used in the error message
 * @param allowZero - Whether the zero address is a valid value for this field
 * @returns The checksummed address
 */
function parseAddress(value: unknown, field: string, allowZero = false): `0x${string}` {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    throw new SplitRequirementsError(ErrRecipients, `split ${field} must be an address`);
  }
  const address = getAddress(value);
  if (address === zeroAddress && !allowZero) {
    throw new SplitRequirementsError(ErrRecipients, `split ${field} must not be the zero address`);
  }
  return address;
}

/**
 * Resolves the forwarder a requirement names.
 *
 * `extra.forwarder` is required and must be a forwarder this implementation trusts. Any other
 * value is rejected, so a requirement cannot point a payer at an unknown contract.
 *
 * @param forwarder - `extra.forwarder` from the requirement
 * @returns The forwarder address
 */
export function resolveSplitForwarder(forwarder: unknown): `0x${string}` {
  if (forwarder === undefined || forwarder === null) {
    throw new SplitRequirementsError(ErrExtra, "split extra.forwarder is required");
  }
  if (typeof forwarder !== "string" || !isAddress(forwarder, { strict: false })) {
    throw new SplitRequirementsError(ErrForwarder, "split extra.forwarder must be an address");
  }
  const requested = getAddress(forwarder);
  const trusted = SPLIT_FORWARDER_ADDRESSES.map(address => getAddress(address));
  if (!trusted.includes(requested)) {
    throw new SplitRequirementsError(
      ErrForwarder,
      `split extra.forwarder ${requested} is not a supported forwarder`,
    );
  }
  return requested;
}

/**
 * Validates a `split` payment requirement and normalizes it.
 *
 * `payTo` is the merchant and receives `amount - extra.feeAmount`. A zero
 * `extra.feeRecipient` is valid and means the fee is paid to whoever submits the settlement.
 * `extra.intentSalt` is the resource server's reference for the purchase: any `bytes32`.
 * Clients run this before signing; facilitators run the same checks before verifying.
 *
 * @param requirements - The payment requirement
 * @returns The validated split terms
 */
export function parseSplitRequirements(requirements: PaymentRequirements): SplitTerms {
  if (requirements.scheme !== SPLIT_SCHEME) {
    throw new SplitRequirementsError(
      ErrScheme,
      `split requirements must use scheme "${SPLIT_SCHEME}"`,
    );
  }
  const extra = requirements.extra ?? {};
  if (typeof extra.name !== "string" || extra.name === "") {
    throw new SplitRequirementsError(ErrExtra, "split extra.name is required");
  }
  if (typeof extra.version !== "string" || extra.version === "") {
    throw new SplitRequirementsError(ErrExtra, "split extra.version is required");
  }
  if (extra.assetTransferMethod === undefined || extra.assetTransferMethod === null) {
    throw new SplitRequirementsError(ErrExtra, "split extra.assetTransferMethod is required");
  }
  if (
    !SPLIT_ASSET_TRANSFER_METHODS.includes(extra.assetTransferMethod as SplitAssetTransferMethod)
  ) {
    throw new SplitRequirementsError(
      ErrUnsupportedAssetTransferMethod,
      `split extra.assetTransferMethod must be "eip3009" or "eip3009-bytes"`,
    );
  }
  if (extra.feeRecipient === undefined || extra.feeRecipient === null) {
    throw new SplitRequirementsError(ErrExtra, "split extra.feeRecipient is required");
  }
  if (typeof extra.feeRecipient !== "string" || !isAddress(extra.feeRecipient, { strict: false })) {
    throw new SplitRequirementsError(ErrExtra, "split extra.feeRecipient must be an address");
  }

  if (extra.intentSalt === undefined || extra.intentSalt === null) {
    throw new SplitRequirementsError(ErrExtra, "split extra.intentSalt is required");
  }
  if (typeof extra.intentSalt !== "string" || !BYTES32.test(extra.intentSalt)) {
    throw new SplitRequirementsError(ErrIntentSalt, "split extra.intentSalt must be a bytes32");
  }

  const forwarder = resolveSplitForwarder(extra.forwarder);
  const asset = parseAddress(requirements.asset, "asset");
  const payTo = parseAddress(requirements.payTo, "payTo");
  const feeRecipient = parseAddress(extra.feeRecipient, "extra.feeRecipient", true);
  const amount = parseAmount(requirements.amount, "amount");
  const feeAmount = parseAmount(extra.feeAmount, "extra.feeAmount");

  if (feeAmount >= amount) {
    throw new SplitRequirementsError(ErrExtra, "split extra.feeAmount must be less than amount");
  }

  let chainId: bigint;
  try {
    chainId = BigInt(getEvmChainId(requirements.network));
  } catch {
    throw new SplitRequirementsError(
      ErrInvalidNetwork,
      `split network ${requirements.network} is not an eip155 network`,
    );
  }

  return {
    asset,
    payTo,
    amount,
    feeRecipient,
    feeAmount,
    chainId,
    forwarder,
    assetTransferMethod: extra.assetTransferMethod as SplitAssetTransferMethod,
    name: extra.name,
    version: extra.version,
    intentSalt: extra.intentSalt.toLowerCase() as Hex,
  };
}
