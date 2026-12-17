import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SchemePaymentRequiredContext,
} from "@x402/core/types";
import { zeroAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { SPLIT_FORWARDER_ADDRESS, parseSplitRequirements } from "../../../src/split";
import { SplitEvmScheme } from "../../../src/split/server";

const MERCHANT = "0x2222222222222222222222222222222222222222";
const FEE_RECIPIENT = "0x3333333333333333333333333333333333333333";
const OWN_FEE_RECIPIENT = "0x6666666666666666666666666666666666666666";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NETWORK = "eip155:8453";

const base: PaymentRequirements = {
  scheme: "split",
  network: NETWORK,
  amount: "100000",
  asset: USDC,
  payTo: MERCHANT,
  maxTimeoutSeconds: 300,
  extra: { name: "USD Coin", version: "2" },
};

/**
 * Builds the facilitator's supported kind for the split scheme.
 *
 * @param extra - The advertisement, or undefined for a facilitator that advertises nothing
 * @returns A supported kind
 */
function kind(extra?: Record<string, unknown>) {
  return { x402Version: 2, scheme: "split", network: NETWORK, extra } as const;
}

const assets = { [USDC]: { eip3009: { flatFee: "10000" }, "eip3009-bytes": { flatFee: "25000" } } };
const advertised = { forwarder: SPLIT_FORWARDER_ADDRESS, feeRecipient: FEE_RECIPIENT, assets };
const INTENT_SALT = `0x${"5a".repeat(32)}` as const;
const BYTES32 = /^0x[0-9a-f]{64}$/;

/**
 * A requirement with an intent salt, as it is once the salt has been issued.
 *
 * @param requirements - The requirement
 * @returns The requirement with `extra.intentSalt`
 */
function issued(requirements: PaymentRequirements): PaymentRequirements {
  return { ...requirements, extra: { ...requirements.extra, intentSalt: INTENT_SALT } };
}

/**
 * The context the core passes to a scheme's enrichPaymentRequiredResponse.
 *
 * @param requirements - The 402's requirements
 * @param paymentPayload - The payment presented with the request, if any
 * @returns The context
 */
function enrichContext(
  requirements: PaymentRequirements[],
  paymentPayload?: PaymentPayload,
): SchemePaymentRequiredContext {
  return {
    requirements,
    paymentPayload,
    resourceInfo: { url: "https://api.example.com/reports/q3" },
    paymentRequiredResponse: { x402Version: 2, accepts: requirements } as PaymentRequired,
    transportContext: { request: { method: "GET" } },
  };
}

describe("split scheme server", () => {
  it("takes the fee from the facilitator's schedule and copies its forwarder and fee recipient", async () => {
    const requirements = await new SplitEvmScheme().enhancePaymentRequirements(
      base,
      kind(advertised),
      [],
    );

    expect(requirements.scheme).toBe("split");
    expect(requirements.payTo).toBe(MERCHANT);
    expect(requirements.amount).toBe("110000");
    expect(requirements.extra).toEqual({
      name: "USD Coin",
      version: "2",
      feeRecipient: FEE_RECIPIENT,
      feeAmount: "10000",
      assetTransferMethod: "eip3009",
      forwarder: SPLIT_FORWARDER_ADDRESS,
    });
    const terms = parseSplitRequirements(issued(requirements));
    expect(terms.amount).toBe(110_000n);
    expect(terms.feeAmount).toBe(10_000n);
  });

  it("finds the asset in the schedule without regard to case", async () => {
    const lowerCase = { [USDC.toLowerCase()]: assets[USDC] };

    const requirements = await new SplitEvmScheme().enhancePaymentRequirements(
      base,
      kind({ ...advertised, assets: lowerCase }),
      [],
    );

    expect(requirements.extra.feeAmount).toBe("10000");
  });

  it("computes a proportional fee on the price the merchant receives", async () => {
    const schedule = { flatFee: "100", bps: 25, minFee: "200", maxFee: "5000" };

    const requirements = await new SplitEvmScheme().enhancePaymentRequirements(
      base,
      kind({ ...advertised, assets: { [USDC]: { eip3009: schedule } } }),
      [],
    );

    // 100 + ceil(100000 * 25 / 10000) = 350
    expect(requirements.extra.feeAmount).toBe("350");
    expect(requirements.amount).toBe("100350");
  });

  it("prices the eip3009-bytes method from its own schedule", async () => {
    const assetTransferMethod = vi.fn().mockReturnValue("eip3009-bytes");

    const requirements = await new SplitEvmScheme({
      assetTransferMethod,
    }).enhancePaymentRequirements(base, kind(advertised), []);

    expect(assetTransferMethod).toHaveBeenCalledWith(USDC, NETWORK);
    expect(requirements.extra.assetTransferMethod).toBe("eip3009-bytes");
    expect(requirements.extra.feeAmount).toBe("25000");
    expect(requirements.amount).toBe("125000");
  });

  it("uses a configured fee in place of the schedule", async () => {
    const requirements = await new SplitEvmScheme({ fee: "2500" }).enhancePaymentRequirements(
      base,
      kind(advertised),
      [],
    );

    expect(requirements.amount).toBe("102500");
    expect(requirements.extra.feeAmount).toBe("2500");
  });

  it("asks an injected fee provider for the fee and tells it what the schedule suggests", async () => {
    const fee = vi.fn().mockResolvedValue(2_500n);
    const server = new SplitEvmScheme({ fee });

    const requirements = await server.enhancePaymentRequirements(base, kind(advertised), []);

    expect(fee).toHaveBeenCalledWith({
      network: NETWORK,
      asset: USDC,
      merchantAmount: 100_000n,
      feeRecipient: FEE_RECIPIENT,
      assetTransferMethod: "eip3009",
      suggestedFee: 10_000n,
      maxTimeoutSeconds: 300,
    });
    expect(requirements.amount).toBe("102500");
    expect(requirements.extra.feeAmount).toBe("2500");
  });

  it("accepts a zero fee", async () => {
    const requirements = await new SplitEvmScheme({ fee: "0" }).enhancePaymentRequirements(
      base,
      kind(advertised),
      [],
    );

    expect(requirements.amount).toBe("100000");
    expect(requirements.extra.feeAmount).toBe("0");
  });

  it("names the zero address when the facilitator advertises no fee recipient", async () => {
    const requirements = await new SplitEvmScheme().enhancePaymentRequirements(
      base,
      kind({ forwarder: SPLIT_FORWARDER_ADDRESS, assets }),
      [],
    );

    expect(requirements.extra.feeRecipient).toBe(zeroAddress);
    expect(parseSplitRequirements(issued(requirements)).feeRecipient).toBe(zeroAddress);
  });

  it("copies a zero fee recipient the facilitator advertises", async () => {
    const requirements = await new SplitEvmScheme().enhancePaymentRequirements(
      base,
      kind({ ...advertised, feeRecipient: zeroAddress }),
      [],
    );

    expect(requirements.extra.feeRecipient).toBe(zeroAddress);
  });

  it("names its own fee recipient when one is configured", async () => {
    const requirements = await new SplitEvmScheme({
      feeRecipient: OWN_FEE_RECIPIENT,
    }).enhancePaymentRequirements(base, kind(advertised), []);

    expect(requirements.extra.feeRecipient).toBe(OWN_FEE_RECIPIENT);
  });

  it("lets the merchant also be the fee recipient", async () => {
    const requirements = await new SplitEvmScheme({
      feeRecipient: MERCHANT,
    }).enhancePaymentRequirements(base, kind(advertised), []);

    expect(requirements.extra.feeRecipient).toBe(MERCHANT);
    expect(requirements.payTo).toBe(MERCHANT);
  });

  it("parses a dollar price into the network's default ERC-3009 asset", async () => {
    const price = await new SplitEvmScheme().parsePrice("$0.10", NETWORK);

    expect(price.amount).toBe("100000");
    expect(price.asset).toBe(USDC);
    expect(price.extra).toEqual({ name: "USD Coin", version: "2" });
  });

  it.each([
    ["advertises nothing", kind(undefined), /forwarder/],
    ["advertises no forwarder", kind({ feeRecipient: FEE_RECIPIENT, assets }), /forwarder/],
    [
      "advertises a forwarder this implementation does not support",
      kind({ ...advertised, forwarder: "0x1111111111111111111111111111111111111111" }),
      /not a supported forwarder/,
    ],
    ["advertises no assets", kind({ ...advertised, assets: undefined }), /does not list/],
    ["does not list the asset", kind({ ...advertised, assets: {} }), /does not list/],
    [
      "lists the asset twice",
      kind({ ...advertised, assets: { ...assets, [USDC.toLowerCase()]: assets[USDC] } }),
      /more than once/,
    ],
    [
      "advertises a malformed fee recipient",
      kind({ ...advertised, feeRecipient: "0x1234" }),
      /feeRecipient must be an address/,
    ],
    [
      "advertises a malformed schedule",
      kind({ ...advertised, assets: { [USDC]: { eip3009: { flatFee: "1e4" } } } }),
      /flatFee/,
    ],
  ])("issues nothing when the facilitator %s", async (_name, supportedKind, message) => {
    await expect(
      new SplitEvmScheme().enhancePaymentRequirements(base, supportedKind, []),
    ).rejects.toThrow(message);
  });

  it("issues nothing for a asset transfer method the facilitator does not list for the asset", async () => {
    const vrsOnly = { [USDC]: { eip3009: { flatFee: "10000" } } };

    await expect(
      new SplitEvmScheme({ assetTransferMethod: "eip3009-bytes" }).enhancePaymentRequirements(
        base,
        kind({ ...advertised, assets: vrsOnly }),
        [],
      ),
    ).rejects.toThrow(/does not list .* "eip3009-bytes"/);
  });

  it("issues nothing for an asset that is not an ERC-3009 token", async () => {
    const permit2Asset = { ...base, extra: { assetTransferMethod: "permit2" } };

    await expect(
      new SplitEvmScheme().enhancePaymentRequirements(permit2Asset, kind(advertised), []),
    ).rejects.toThrow(/not an ERC-3009 token/);
  });

  it.each([
    ["a malformed fee", "1e4", /fee must be a uint256/],
    ["a negative fee", "-1", /fee must be a uint256/],
  ])("issues nothing for %s", async (_name, fee, message) => {
    await expect(
      new SplitEvmScheme({ fee }).enhancePaymentRequirements(base, kind(advertised), []),
    ).rejects.toThrow(message);
  });
});

describe("split scheme server intent salt", () => {
  /**
   * A requirement as the server issues it, before the salt.
   *
   * @returns The requirement
   */
  async function unsalted(): Promise<PaymentRequirements> {
    return new SplitEvmScheme().enhancePaymentRequirements(base, kind(advertised), []);
  }

  it("issues a fresh random salt for each 402", async () => {
    const requirement = await unsalted();
    const server = new SplitEvmScheme();

    const first = await server.enrichPaymentRequiredResponse(enrichContext([requirement]));
    const second = await server.enrichPaymentRequiredResponse(enrichContext([requirement]));

    expect(first![0].extra.intentSalt).toMatch(BYTES32);
    expect(second![0].extra.intentSalt).toMatch(BYTES32);
    expect(first![0].extra.intentSalt).not.toBe(second![0].extra.intentSalt);
    expect(requirement.extra).not.toHaveProperty("intentSalt");
  });

  it("adopts the salt a payment echoes for the same requirement", async () => {
    const requirement = await unsalted();
    const paid = { x402Version: 2, accepted: issued(requirement), payload: {} } as PaymentPayload;

    const enriched = await new SplitEvmScheme().enrichPaymentRequiredResponse(
      enrichContext([requirement], paid),
    );

    expect(enriched![0].extra.intentSalt).toBe(INTENT_SALT);
  });

  it("does not adopt a salt echoed for another requirement", async () => {
    const requirement = await unsalted();
    const other = issued({ ...requirement, amount: "120000" });
    const paid = { x402Version: 2, accepted: other, payload: {} } as PaymentPayload;

    const enriched = await new SplitEvmScheme().enrichPaymentRequiredResponse(
      enrichContext([requirement], paid),
    );

    expect(enriched![0].extra.intentSalt).toMatch(BYTES32);
    expect(enriched![0].extra.intentSalt).not.toBe(INTENT_SALT);
  });

  it("asks a configured provider, with the payment and the transport context", async () => {
    const requirement = await unsalted();
    const paid = { x402Version: 2, accepted: issued(requirement), payload: {} } as PaymentPayload;
    const intentSalt = vi.fn(async () => `0x${"7c".repeat(32)}` as const);

    const enriched = await new SplitEvmScheme({ intentSalt }).enrichPaymentRequiredResponse(
      enrichContext([requirement], paid),
    );

    expect(enriched![0].extra.intentSalt).toBe(`0x${"7c".repeat(32)}`);
    expect(intentSalt).toHaveBeenCalledWith({
      requirement,
      resource: { url: "https://api.example.com/reports/q3" },
      paymentPayload: paid,
      transportContext: { request: { method: "GET" } },
    });
  });

  it("refuses a provider's salt that is not a bytes32", async () => {
    const requirement = await unsalted();

    await expect(
      new SplitEvmScheme({ intentSalt: async () => "0x1234" }).enrichPaymentRequiredResponse(
        enrichContext([requirement]),
      ),
    ).rejects.toThrow(/intentSalt must be a bytes32/);
  });

  it("salts one split entry per call, leaving other schemes alone", async () => {
    const vrs = await unsalted();
    const bytes = await new SplitEvmScheme({
      assetTransferMethod: "eip3009-bytes",
    }).enhancePaymentRequirements(base, kind(advertised), []);
    const exact = { ...base, scheme: "exact", extra: { name: "USD Coin", version: "2" } };
    const server = new SplitEvmScheme();

    const once = await server.enrichPaymentRequiredResponse(enrichContext([exact, vrs, bytes]));
    const twice = await server.enrichPaymentRequiredResponse(enrichContext(once!));
    const thrice = await server.enrichPaymentRequiredResponse(enrichContext(twice!));

    expect(once![0]).toEqual(exact);
    expect(once![1].extra.intentSalt).toMatch(BYTES32);
    expect(once![2].extra).not.toHaveProperty("intentSalt");
    expect(twice![2].extra.intentSalt).toMatch(BYTES32);
    expect(thrice).toBeUndefined();
  });
});
