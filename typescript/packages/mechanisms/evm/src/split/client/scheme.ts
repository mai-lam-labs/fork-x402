import type {
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
import { findDefaultAsset } from "../../defaultAssets";
import type { ClientEvmSigner } from "../../signer";
import { SPLIT_SCHEME } from "../constants";
import { createSplitPayload } from "./payload";

/**
 * EVM client implementation for the Split payment scheme.
 *
 * A `split` payment divides one authorization between the merchant (`payTo`) and one fee
 * recipient in a single transaction. The scheme is separate from `exact`: a client that has not
 * registered it never signs a `split` requirement.
 */
export class SplitEvmScheme implements SchemeNetworkClient {
  readonly scheme = SPLIT_SCHEME;
  findDefaultAsset = findDefaultAsset;

  /**
   * Creates a new SplitEvmScheme instance.
   *
   * @param signer - The EVM signer for client operations
   */
  constructor(private readonly signer: ClientEvmSigner) {}

  /**
   * Creates a payment payload for the Split scheme.
   *
   * @param x402Version - The x402 protocol version
   * @param paymentRequirements - The payment requirements
   * @returns Promise resolving to a payment payload result
   */
  async createPaymentPayload(
    x402Version: number,
    paymentRequirements: PaymentRequirements,
  ): Promise<PaymentPayloadResult> {
    return createSplitPayload(this.signer, x402Version, paymentRequirements);
  }
}
