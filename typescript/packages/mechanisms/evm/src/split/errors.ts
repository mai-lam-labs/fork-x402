/**
 * Named error reason constants for the split EVM scheme.
 *
 * Every reason this binding defines is namespaced `invalid_split_evm_*`. Standard x402 reasons it
 * also returns keep their canonical names.
 */

export const ErrScheme = "invalid_split_evm_scheme";
export const ErrNetworkMismatch = "invalid_split_evm_network_mismatch";
export const ErrPayloadFormat = "invalid_split_evm_payload_format";
export const ErrExtra = "invalid_split_evm_extra";
export const ErrForwarder = "invalid_split_evm_forwarder";
export const ErrRecipientMismatch = "invalid_split_evm_recipient_mismatch";
export const ErrRecipients = "invalid_split_evm_recipients";
export const ErrAmountMismatch = "invalid_split_evm_amount_mismatch";
export const ErrIntentSalt = "invalid_split_evm_intent_salt";
export const ErrNonceMismatch = "invalid_split_evm_nonce_mismatch";
export const ErrValidAfter = "invalid_split_evm_valid_after";
export const ErrValidBefore = "invalid_split_evm_valid_before";
export const ErrSignature = "invalid_split_evm_signature";
export const ErrUnsupportedAssetTransferMethod =
  "invalid_split_evm_unsupported_asset_transfer_method";
export const ErrFeeNotAccepted = "invalid_split_evm_fee_not_accepted";
export const ErrAuthorizationUsed = "invalid_split_evm_authorization_used";
export const ErrSimulationFailed = "invalid_split_evm_simulation_failed";
export const ErrTransactionReverted = "invalid_split_evm_transaction_reverted";
export const ErrSettlementUnknown = "invalid_split_evm_settlement_unknown";

export const ErrInsufficientFunds = "insufficient_funds";
export const ErrInvalidNetwork = "invalid_network";
export const ErrUnexpectedVerifyError = "unexpected_verify_error";

/** A `split` requirement that fails validation, with the error reason a facilitator reports. */
export class SplitRequirementsError extends Error {
  /**
   * Creates a requirements error.
   *
   * @param reason - The x402 error reason code
   * @param message - Human-readable detail
   */
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "SplitRequirementsError";
  }
}
