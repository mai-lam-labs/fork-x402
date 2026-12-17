import type {
  AssetAmount,
  MoneyParser,
  Network,
  PaymentFlowConfig,
  PaymentPayload,
  PaymentRequirements,
  Price,
  ResourceInfo,
  SchemeNetworkServer,
  SchemePaymentRequiredContext,
} from "@x402/core/types";
import { getAddress, isAddress, zeroAddress, type Hex } from "viem";
import { ExactEvmScheme as ExactEvmServerScheme } from "../../exact/server/scheme";
import { createNonce } from "../../utils";
import { SPLIT_SCHEME } from "../constants";
import { findSplitFeeSchedule, suggestedSplitFee } from "../fees";
import { parseSplitRequirements, resolveSplitForwarder } from "../requirements";
import type { SplitAssetTransferMethod } from "../types";

const UINT256_DECIMAL = /^(?:0|[1-9][0-9]{0,77})$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
/** Stands in for the intent salt while a requirement is validated before the salt is issued. */
const UNISSUED_SALT = `0x${"00".repeat(32)}` as const;

/** What a fee provider is told about the payment it is pricing. */
export type SplitFeeRequest = {
  network: Network;
  asset: `0x${string}`;
  /** What the merchant receives, in base units of the asset. */
  merchantAmount: bigint;
  /** The fee recipient the requirement will name. Zero means whoever submits the settlement. */
  feeRecipient: `0x${string}`;
  /** The asset transfer method the requirement will name. */
  assetTransferMethod: SplitAssetTransferMethod;
  /** What the facilitator's advertised schedule suggests for this payment. */
  suggestedFee: bigint;
  maxTimeoutSeconds: number;
};

/**
 * Supplies the fee, in base units of the asset, for one payment, in place of the fee the
 * facilitator's schedule suggests: a fixed figure, a table, or a call to a quote service. The
 * figure it returns must still be acceptable to the facilitator when the payment is verified and
 * settled.
 */
export type SplitFeeProvider = (
  request: SplitFeeRequest,
) => string | bigint | Promise<string | bigint>;

/** What an intent salt provider is told about the request it names. */
export type SplitIntentSaltRequest = {
  /** The requirement the salt is for, complete except for the salt. */
  requirement: PaymentRequirements;
  /** The protected resource. */
  resource: ResourceInfo;
  /** The payment presented with the request, when there is one. */
  paymentPayload?: PaymentPayload;
  /** The transport's request context, such as x402's HTTP transport context. */
  transportContext?: unknown;
};

/**
 * Supplies `extra.intentSalt`, the resource server's reference for a purchase, as a `bytes32`.
 * It is called for the 402 and again when the payment is presented, and must return the same
 * salt both times for the payment to match its requirement.
 */
export type SplitIntentSaltProvider = (request: SplitIntentSaltRequest) => Hex | Promise<Hex>;

export interface SplitEvmServerConfig {
  /**
   * The fee in base units of the asset, as a decimal string or a provider. "0" is allowed.
   *
   * @default the fee the facilitator's `/supported` schedule suggests for the price
   */
  fee?: string | SplitFeeProvider;
  /**
   * The fee recipient to name in requirements. The resource server chooses it; one that wants its
   * facilitator to settle uses what the facilitator advertises.
   *
   * @default the facilitator's advertised `feeRecipient`, or the zero address when it advertises
   * none, which pays the fee to whoever submits the settlement
   */
  feeRecipient?: `0x${string}`;
  /**
   * Asset transfer method to request. The facilitator must list the method for the asset. To offer
   * both methods, issue two entries in `accepts`.
   *
   * @default "eip3009"
   */
  assetTransferMethod?:
    | SplitAssetTransferMethod
    | ((asset: `0x${string}`, network: Network) => SplitAssetTransferMethod);
  /**
   * Supplies the intent salt, for a server that binds payments to requests: a server that derives
   * it from its own reference for the purchase, and checks that the salt a payment carries is the
   * one it issued for that request.
   *
   * @default a random salt for each 402; when a payment is presented, the salt it echoes in
   * `accepted.extra.intentSalt`, so payments are not bound to requests
   */
  intentSalt?: SplitIntentSaltProvider;
}

/**
 * EVM server implementation for the Split payment scheme.
 *
 * The configured route price is what the merchant receives. The server adds the fee on top, so
 * the requirement's `amount` is the total the payer authorizes and `payTo` receives
 * `amount - extra.feeAmount`.
 */
export class SplitEvmScheme implements SchemeNetworkServer {
  readonly scheme = SPLIT_SCHEME;
  readonly defaultAssetTransferMethod = "eip3009";
  readonly paymentFlows = {
    eip3009: { supported: ["authorization", "upfront"], default: "authorization" },
    "eip3009-bytes": { supported: ["authorization", "upfront"], default: "authorization" },
  } as const satisfies Record<SplitAssetTransferMethod, PaymentFlowConfig>;
  private readonly pricing = new ExactEvmServerScheme();

  /**
   * Creates a new SplitEvmScheme server instance.
   *
   * @param config - Optional fee source, fee recipient and asset transfer method
   */
  constructor(private readonly config: SplitEvmServerConfig = {}) {}

  /**
   * Registers a custom money parser for converting prices to asset amounts.
   *
   * @param parser - The money parser function to register
   * @returns This instance for chaining
   */
  registerMoneyParser(parser: MoneyParser): SplitEvmScheme {
    this.pricing.registerMoneyParser(parser);
    return this;
  }

  /**
   * Decimals for a known default asset, or undefined.
   *
   * @param asset - Asset address or symbol
   * @param network - Target network
   * @returns Decimals when the asset is a known default; otherwise undefined
   */
  getAssetDecimals(asset: string, network: Network): number | undefined {
    return this.pricing.getAssetDecimals(asset, network);
  }

  /**
   * Parses the merchant's price into an asset amount for the given network.
   *
   * @param price - The price to parse (string, number, or AssetAmount)
   * @param network - The target network
   * @returns Promise resolving to an asset amount
   */
  parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    return this.pricing.parsePrice(price, network);
  }

  /**
   * Turns the merchant's terms into a `split` requirement.
   *
   * The forwarder is copied from the facilitator's `/supported` entry. The fee recipient and the
   * fee come from it too unless this server is configured with its own. No requirement is issued
   * for an asset or a asset transfer method the facilitator does not list.
   *
   * @param paymentRequirements - The base requirements: merchant price, asset and `payTo`
   * @param supportedKind - The facilitator's supported kind for this scheme and network
   * @param supportedKind.x402Version - The x402 version
   * @param supportedKind.scheme - The payment scheme
   * @param supportedKind.network - The network identifier in CAIP-2 format
   * @param supportedKind.extra - The facilitator's advertisement
   * @param extensionKeys - Extension keys supported by the facilitator (unused)
   * @returns Payment requirements ready to be sent to clients
   */
  async enhancePaymentRequirements(
    paymentRequirements: PaymentRequirements,
    supportedKind: {
      x402Version: number;
      scheme: string;
      network: Network;
      extra?: Record<string, unknown>;
    },
    extensionKeys: string[],
  ): Promise<PaymentRequirements> {
    void extensionKeys;
    const advertised = supportedKind.extra ?? {};
    if (advertised.forwarder === undefined || advertised.forwarder === null) {
      throw new Error("the facilitator does not advertise a split forwarder");
    }
    const forwarder = resolveSplitForwarder(advertised.forwarder);

    const named = this.config.feeRecipient ?? advertised.feeRecipient ?? zeroAddress;
    if (typeof named !== "string" || !isAddress(named, { strict: false })) {
      throw new Error("the split feeRecipient must be an address");
    }
    const feeRecipient = getAddress(named);

    // The method the asset's own configuration names, such as "permit2" for a default asset
    // without ERC-3009. It is replaced below by the method this requirement selects.
    const { assetTransferMethod: assetMethod, ...extra } = paymentRequirements.extra ?? {};
    if (assetMethod !== undefined && assetMethod !== "eip3009") {
      throw new Error(
        `asset ${paymentRequirements.asset} is not an ERC-3009 token and cannot be used with split`,
      );
    }
    if (!UINT256_DECIMAL.test(paymentRequirements.amount)) {
      throw new Error("split merchant amount must be a uint256 decimal string");
    }
    const asset = getAddress(paymentRequirements.asset);
    const merchantAmount = BigInt(paymentRequirements.amount);
    if (merchantAmount === 0n) throw new Error("split merchant amount must be greater than zero");

    const assetTransferMethod =
      typeof this.config.assetTransferMethod === "function"
        ? this.config.assetTransferMethod(asset, paymentRequirements.network)
        : (this.config.assetTransferMethod ?? "eip3009");

    // An asset or a method the facilitator does not list is not supported.
    const schedule = findSplitFeeSchedule(advertised.assets, asset, assetTransferMethod);
    if (!schedule) {
      throw new Error(
        `the facilitator does not list ${asset} with asset transfer method "${assetTransferMethod}" for split`,
      );
    }
    const suggestedFee = suggestedSplitFee(schedule, merchantAmount);

    const quoted =
      typeof this.config.fee === "function"
        ? await this.config.fee({
            network: paymentRequirements.network,
            asset,
            merchantAmount,
            feeRecipient,
            assetTransferMethod,
            suggestedFee,
            maxTimeoutSeconds: paymentRequirements.maxTimeoutSeconds,
          })
        : (this.config.fee ?? suggestedFee);
    const feeAmount = quoted.toString();
    if (!UINT256_DECIMAL.test(feeAmount)) {
      throw new Error("split fee must be a uint256 decimal string");
    }

    const requirements: PaymentRequirements = {
      ...paymentRequirements,
      scheme: SPLIT_SCHEME,
      amount: (merchantAmount + BigInt(feeAmount)).toString(),
      extra: {
        ...extra,
        feeRecipient,
        feeAmount,
        assetTransferMethod,
        forwarder,
      },
    };
    // Refuse to issue a requirement a client or facilitator would reject. The intent salt is
    // issued per request, by enrichPaymentRequiredResponse.
    parseSplitRequirements({
      ...requirements,
      extra: { ...requirements.extra, intentSalt: UNISSUED_SALT },
    });
    return requirements;
  }

  /**
   * Adds `extra.intentSalt` to a `split` requirement, for each 402 and for each paid request.
   *
   * The core calls this once for each entry in `accepts` that this scheme serves, in order, so
   * each call issues the salt of the first `split` entry still without one.
   *
   * @param context - The requirements, the resource, and the payment and transport context
   * @returns The requirements with the salt added, or undefined when there is nothing to add
   */
  async enrichPaymentRequiredResponse(
    context: SchemePaymentRequiredContext,
  ): Promise<PaymentRequirements[] | void> {
    const index = context.requirements.findIndex(
      requirement =>
        requirement.scheme === SPLIT_SCHEME && requirement.extra?.intentSalt === undefined,
    );
    if (index === -1) return undefined;
    const requirement = context.requirements[index];
    const paymentPayload = context.paymentPayload as PaymentPayload | undefined;

    const intentSalt = this.config.intentSalt
      ? await this.config.intentSalt({
          requirement,
          resource: context.resourceInfo,
          paymentPayload,
          transportContext: context.transportContext,
        })
      : (echoedSalt(requirement, paymentPayload) ?? createNonce());
    if (typeof intentSalt !== "string" || !BYTES32.test(intentSalt)) {
      throw new Error("split intentSalt must be a bytes32");
    }

    const requirements = [...context.requirements];
    requirements[index] = { ...requirement, extra: { ...requirement.extra, intentSalt } };
    return requirements;
  }
}

/**
 * The salt a payment echoes for a requirement, when it was made for that requirement.
 *
 * @param requirement - The requirement being served
 * @param paymentPayload - The payment presented with the request, if any
 * @returns The echoed `bytes32`, or undefined
 */
function echoedSalt(
  requirement: PaymentRequirements,
  paymentPayload: PaymentPayload | undefined,
): Hex | undefined {
  const accepted = paymentPayload?.accepted;
  if (
    !accepted ||
    accepted.scheme !== SPLIT_SCHEME ||
    accepted.network !== requirement.network ||
    accepted.amount !== requirement.amount ||
    String(accepted.asset).toLowerCase() !== String(requirement.asset).toLowerCase() ||
    String(accepted.payTo).toLowerCase() !== String(requirement.payTo).toLowerCase()
  ) {
    return undefined;
  }
  const salt = accepted.extra?.intentSalt;
  return typeof salt === "string" && BYTES32.test(salt) ? (salt as Hex) : undefined;
}
