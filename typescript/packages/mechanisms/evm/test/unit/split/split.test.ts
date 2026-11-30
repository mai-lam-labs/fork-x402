import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { x402Client } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";
import {
  decodeFunctionData,
  recoverTypedDataAddress,
  toFunctionSelector,
  zeroAddress,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExactEvmScheme } from "../../../src/exact/client/scheme";
import type { ClientEvmSigner } from "../../../src/signer";
import {
  SPLIT_FORWARDER_ADDRESS,
  SplitEvmScheme,
  computeSplitNonce,
  encodeSplitSettlement,
  parseSplitRequirements,
  receiveWithAuthorizationTypes,
  splitForwarderAbi,
  type SplitCommitment,
  type SplitPayload,
} from "../../../src/split";

const vectorPath = resolve(process.cwd(), "../../../../../../vectors/erc3009-forwarder-split.json");
const account = privateKeyToAccount(
  "0x00000000000000000000000000000000000000000000000000000000000a11ce",
);

const MERCHANT = "0x2222222222222222222222222222222222222222";
const FEE_RECIPIENT = "0x3333333333333333333333333333333333333333";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/**
 * Builds a valid split requirement, optionally overriding top-level or `extra` fields.
 *
 * @param overrides - Top-level fields to replace
 * @param extra - `extra` fields to replace
 * @returns A payment requirement
 */
function splitRequirements(
  overrides: Partial<PaymentRequirements> = {},
  extra: Record<string, unknown> = {},
): PaymentRequirements {
  return {
    scheme: "split",
    network: "eip155:8453",
    amount: "110000",
    asset: USDC,
    payTo: MERCHANT,
    maxTimeoutSeconds: 300,
    ...overrides,
    extra: {
      name: "USD Coin",
      version: "2",
      feeRecipient: FEE_RECIPIENT,
      feeAmount: "10000",
      assetTransferMethod: "eip3009",
      forwarder: SPLIT_FORWARDER_ADDRESS,
      ...extra,
    },
  };
}

/**
 * Recovers the signer of a split payload's authorization under a given ERC-712 primary type.
 *
 * @param payload - The split payload
 * @param primaryType - The ERC-3009 type to interpret the signature as
 * @returns The recovered address
 */
function recoverAs(payload: SplitPayload, primaryType: string): Promise<`0x${string}`> {
  return recoverTypedDataAddress({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
    types: { [primaryType]: receiveWithAuthorizationTypes.ReceiveWithAuthorization },
    primaryType,
    message: {
      from: payload.authorization.from,
      to: payload.authorization.to,
      value: BigInt(payload.authorization.value),
      validAfter: BigInt(payload.authorization.validAfter),
      validBefore: BigInt(payload.authorization.validBefore),
      nonce: payload.authorization.nonce,
    },
    signature: payload.signature,
  } as never);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("split scheme vector", () => {
  it("derives the commitment, nonce, signature and calldata from the wire requirement", async () => {
    const vector = JSON.parse(await readFile(vectorPath, "utf8"));
    const terms = parseSplitRequirements(vector.paymentRequirements);
    const authorization = vector.paymentPayload.payload.authorization;
    const fields: SplitCommitment = {
      token: terms.token,
      from: authorization.from,
      merchant: terms.merchant,
      merchantValue: terms.merchantValue,
      feeReceiver: terms.feeReceiver,
      feeValue: terms.feeValue,
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      intentSalt: authorization.intentSalt,
      chainId: terms.chainId,
      forwarder: terms.forwarder,
    };

    expect(vector.paymentRequirements.scheme).toBe("split");
    expect(vector.paymentPayload.accepted).toEqual(vector.paymentRequirements);
    expect({
      ...fields,
      merchantValue: fields.merchantValue.toString(),
      feeValue: fields.feeValue.toString(),
      validAfter: fields.validAfter.toString(),
      validBefore: fields.validBefore.toString(),
      chainId: fields.chainId.toString(),
    }).toEqual(vector.commitment);
    expect(authorization.to).toBe(terms.forwarder);
    expect(authorization.value).toBe(vector.paymentRequirements.amount);
    expect(computeSplitNonce(fields)).toBe(vector.nonce);
    expect(authorization.nonce).toBe(vector.nonce);
    expect(await recoverAs(vector.paymentPayload.payload, "ReceiveWithAuthorization")).toBe(
      authorization.from,
    );
    expect(
      encodeSplitSettlement(fields, vector.typedData.signature, vector.assetTransferMethod),
    ).toBe(vector.settlementCalldata);
  });

  it("selects the settle overload from assetTransferMethod, not from signature length", async () => {
    const vector = JSON.parse(await readFile(vectorPath, "utf8"));
    const raw = vector.commitment;
    const fields: SplitCommitment = {
      ...raw,
      merchantValue: BigInt(raw.merchantValue),
      feeValue: BigInt(raw.feeValue),
      validAfter: BigInt(raw.validAfter),
      validBefore: BigInt(raw.validBefore),
      chainId: BigInt(raw.chainId),
    };
    const signature: Hex = vector.typedData.signature;
    const shared = "(address,address,address,uint256,address,uint256,uint256,uint256,bytes32)";

    expect(encodeSplitSettlement(fields, signature, "eip3009").slice(0, 10)).toBe(
      toFunctionSelector(`settle(${shared},uint8,bytes32,bytes32)`),
    );
    expect(encodeSplitSettlement(fields, signature, "eip3009-bytes").slice(0, 10)).toBe(
      toFunctionSelector(`settle(${shared},bytes)`),
    );
    expect(() => encodeSplitSettlement(fields, `${signature}00`, "eip3009")).toThrow(/65-byte/);
    expect(() => encodeSplitSettlement(fields, "0x", "eip3009-bytes")).toThrow(/empty/);
  });

  it.each(["00", "01", "1b", "1c", "25", "ff"])(
    "passes r, s and a v byte of 0x%s to the forwarder unchanged",
    async v => {
      const vector = JSON.parse(await readFile(vectorPath, "utf8"));
      const raw = vector.commitment;
      const fields: SplitCommitment = {
        ...raw,
        merchantValue: BigInt(raw.merchantValue),
        feeValue: BigInt(raw.feeValue),
        validAfter: BigInt(raw.validAfter),
        validBefore: BigInt(raw.validBefore),
        chainId: BigInt(raw.chainId),
      };
      // A high s and an unusual v are passed on as they are; the token decides what it accepts.
      const r = "11".repeat(32);
      const s = "ff".repeat(32);
      const signature = `0x${r}${s}${v}` as Hex;

      const { args } = decodeFunctionData({
        abi: splitForwarderAbi,
        data: encodeSplitSettlement(fields, signature, "eip3009"),
      });

      expect(args.slice(1)).toEqual([Number.parseInt(v, 16), `0x${r}`, `0x${s}`]);
    },
  );
});

describe("split scheme client", () => {
  it("signs a ReceiveWithAuthorization to the forwarder for the total", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const requirements = splitRequirements();

    const result = await new SplitEvmScheme(account).createPaymentPayload(2, requirements);
    const payload = result.payload as SplitPayload;
    const { authorization } = payload;

    expect(authorization.from).toBe(account.address);
    expect(authorization.to).toBe(SPLIT_FORWARDER_ADDRESS);
    expect(authorization.value).toBe("110000");
    expect(authorization.validAfter).toBe("0");
    expect(authorization.validBefore).toBe(String(Date.parse("2026-01-01T00:00:00Z") / 1000 + 300));
    expect(authorization.intentSalt).toMatch(/^0x[0-9a-f]{64}$/);
    expect(authorization.nonce).toBe(
      computeSplitNonce({
        token: USDC,
        from: account.address,
        merchant: MERCHANT,
        merchantValue: 100_000n,
        feeReceiver: FEE_RECIPIENT,
        feeValue: 10_000n,
        validAfter: 0n,
        validBefore: BigInt(authorization.validBefore),
        intentSalt: authorization.intentSalt,
        chainId: 8453n,
        forwarder: SPLIT_FORWARDER_ADDRESS,
      }),
    );
    expect(await recoverAs(payload, "ReceiveWithAuthorization")).toBe(account.address);
    expect(await recoverAs(payload, "TransferWithAuthorization")).not.toBe(account.address);
  });

  it("accepts a zero fee and pays the whole amount to payTo", () => {
    const terms = parseSplitRequirements(splitRequirements({}, { feeAmount: "0" }));
    expect(terms.feeValue).toBe(0n);
    expect(terms.merchantValue).toBe(110_000n);
  });

  it("commits to the zero address when the fee is paid to whoever settles", async () => {
    const requirements = splitRequirements({}, { feeRecipient: zeroAddress });

    const result = await new SplitEvmScheme(account).createPaymentPayload(2, requirements);
    const { authorization } = result.payload as SplitPayload;

    expect(authorization.to).toBe(SPLIT_FORWARDER_ADDRESS);
    expect(authorization.nonce).toBe(
      computeSplitNonce({
        token: USDC,
        from: account.address,
        merchant: MERCHANT,
        merchantValue: 100_000n,
        feeReceiver: zeroAddress,
        feeValue: 10_000n,
        validAfter: 0n,
        validBefore: BigInt(authorization.validBefore),
        intentSalt: authorization.intentSalt,
        chainId: 8453n,
        forwarder: SPLIT_FORWARDER_ADDRESS,
      }),
    );
    expect(await recoverAs(result.payload as SplitPayload, "ReceiveWithAuthorization")).toBe(
      account.address,
    );
  });

  it("accepts the merchant as the fee recipient", () => {
    const terms = parseSplitRequirements(splitRequirements({}, { feeRecipient: MERCHANT }));

    expect(terms.merchant).toBe(MERCHANT);
    expect(terms.feeReceiver).toBe(MERCHANT);
  });

  it("requires extra.forwarder and accepts only a forwarder it supports", () => {
    expect(() => parseSplitRequirements(splitRequirements({}, { forwarder: undefined }))).toThrow(
      /extra\.forwarder is required/,
    );
    const supported = splitRequirements({}, { forwarder: SPLIT_FORWARDER_ADDRESS.toLowerCase() });
    expect(parseSplitRequirements(supported).forwarder).toBe(SPLIT_FORWARDER_ADDRESS);
    expect(() =>
      parseSplitRequirements(
        splitRequirements({}, { forwarder: "0x1111111111111111111111111111111111111111" }),
      ),
    ).toThrow(/not a supported forwarder/);
  });

  it.each([
    ["an exact requirement", splitRequirements({ scheme: "exact" }), /scheme "split"/],
    ["a missing token name", splitRequirements({}, { name: undefined }), /extra.name/],
    ["a missing token version", splitRequirements({}, { version: "" }), /extra.version/],
    [
      "a missing asset transfer method",
      splitRequirements({}, { assetTransferMethod: undefined }),
      /required/,
    ],
    [
      "an unknown asset transfer method",
      splitRequirements({}, { assetTransferMethod: "raw" }),
      /eip3009/,
    ],
    ["a fee equal to the amount", splitRequirements({}, { feeAmount: "110000" }), /less than/],
    ["a fee above the amount", splitRequirements({}, { feeAmount: "110001" }), /less than/],
    ["a hexadecimal amount", splitRequirements({ amount: "0x1adb0" }), /decimal string/],
    ["a negative fee", splitRequirements({}, { feeAmount: "-1" }), /decimal string/],
    ["a numeric fee", splitRequirements({}, { feeAmount: 10000 }), /decimal string/],
    ["a missing fee", splitRequirements({}, { feeAmount: undefined }), /decimal string/],
    ["a missing fee recipient", splitRequirements({}, { feeRecipient: undefined }), /required/],
    ["a malformed fee recipient", splitRequirements({}, { feeRecipient: "0x1234" }), /address/],
    ["a zero payTo", splitRequirements({ payTo: zeroAddress }), /zero address/],
    ["a zero asset", splitRequirements({ asset: zeroAddress }), /zero address/],
    ["a malformed payTo", splitRequirements({ payTo: "0x1234" }), /address/],
    [
      "a forwarder it does not support",
      splitRequirements({}, { forwarder: "0x1111111111111111111111111111111111111111" }),
      /not a supported forwarder/,
    ],
  ])("refuses to sign %s", async (_name, requirements, message) => {
    const signTypedData = vi.fn();
    const signer: ClientEvmSigner = { address: account.address, signTypedData };

    await expect(new SplitEvmScheme(signer).createPaymentPayload(2, requirements)).rejects.toThrow(
      message,
    );
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("requires a 65-byte signature for vrs and passes any signature for bytes", async () => {
    const contractWalletSignature = `0x${"ab".repeat(96)}` as const;
    const signer: ClientEvmSigner = {
      address: account.address,
      signTypedData: vi.fn().mockResolvedValue(contractWalletSignature),
    };
    const scheme = new SplitEvmScheme(signer);

    await expect(scheme.createPaymentPayload(2, splitRequirements())).rejects.toThrow(/65-byte/);
    const result = await scheme.createPaymentPayload(
      2,
      splitRequirements({}, { assetTransferMethod: "eip3009-bytes" }),
    );
    expect((result.payload as SplitPayload).signature).toBe(contractWalletSignature);
  });
});

describe("split scheme selection", () => {
  const paymentRequired = {
    x402Version: 2,
    resource: { url: "https://merchant.example/resource" },
    accepts: [splitRequirements()],
  };

  it("is not signed by a client that registered only the exact scheme", async () => {
    const signTypedData = vi.fn();
    const signer: ClientEvmSigner = { address: account.address, signTypedData };
    const client = new x402Client().register("eip155:*", new ExactEvmScheme(signer));

    await expect(client.createPaymentPayload(paymentRequired as never)).rejects.toThrow(
      /No network\/scheme registered/,
    );
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("is signed by a client that registered the split scheme", async () => {
    const client = new x402Client()
      .register("eip155:*", new ExactEvmScheme(account))
      .register("eip155:*", new SplitEvmScheme(account));

    const payment = await client.createPaymentPayload(paymentRequired as never);

    expect(payment.accepted.scheme).toBe("split");
    expect((payment.payload as SplitPayload).authorization.to).toBe(SPLIT_FORWARDER_ADDRESS);
  });
});
