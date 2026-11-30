import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  zeroAddress,
  type Abi,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import {
  SPLIT_FORWARDER_ADDRESS,
  SplitEvmScheme as SplitClient,
  authorizationUsedEventAbi,
  computeSplitNonce,
  receiveWithAuthorizationTypes,
  splitForwarderAbi,
  splitVrsSignature,
  type SplitPayload,
} from "../../../src/split";
import { authorizationUsedOrCanceledErrorAbi } from "../../../src/split/abi";
import { SplitEvmScheme, type SplitEvmSchemeConfig } from "../../../src/split/facilitator";

const artifactPath = resolve(
  process.cwd(),
  "../../../../../../dist/foundry/ERC3009ForwarderSplit.sol/ERC3009ForwarderSplit.json",
);
const payer = privateKeyToAccount(
  "0x00000000000000000000000000000000000000000000000000000000000a11ce",
);
const stranger = privateKeyToAccount(
  "0x00000000000000000000000000000000000000000000000000000000000b0b00",
);

const MERCHANT = "0x2222222222222222222222222222222222222222";
const FEE_RECIPIENT = "0x3333333333333333333333333333333333333333";
const FACILITATOR = "0x5555555555555555555555555555555555555555";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NETWORK = "eip155:8453";
const TX_HASH = `0x${"12".repeat(32)}` as const;

let forwarderCode: Hex;
let forwarderAbi: Abi;

beforeAll(async () => {
  const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
  forwarderCode = artifact.deployedBytecode.object;
  forwarderAbi = artifact.abi;
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Builds a split requirement, optionally overriding `extra` fields.
 *
 * @param extra - `extra` fields to replace
 * @returns A payment requirement
 */
function requirementsWith(extra: Record<string, unknown> = {}): PaymentRequirements {
  return {
    scheme: "split",
    network: NETWORK,
    amount: "110000",
    asset: USDC,
    payTo: MERCHANT,
    maxTimeoutSeconds: 300,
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
 * Has the reference client sign a payment for a requirement.
 *
 * @param requirements - The requirement to pay
 * @param account - The signing account
 * @returns A complete payment payload
 */
async function payment(
  requirements: PaymentRequirements,
  account = payer,
): Promise<PaymentPayload> {
  const result = await new SplitClient(account).createPaymentPayload(2, requirements);
  return { x402Version: 2, accepted: requirements, payload: result.payload } as PaymentPayload;
}

/**
 * Signs a payment for a requirement with a salt of the caller's choosing.
 *
 * @param requirements - The requirement to pay
 * @param intentSalt - The salt to commit to
 * @returns A complete payment payload
 */
async function paymentWithSalt(
  requirements: PaymentRequirements,
  intentSalt: Hex,
): Promise<PaymentPayload> {
  const extra = requirements.extra as { feeRecipient: `0x${string}`; feeAmount: string };
  const validAfter = 0n;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + requirements.maxTimeoutSeconds);
  const value = BigInt(requirements.amount);
  const nonce = computeSplitNonce({
    asset: USDC,
    from: payer.address,
    payTo: MERCHANT,
    amount: value,
    feeRecipient: extra.feeRecipient,
    feeAmount: BigInt(extra.feeAmount),
    validAfter,
    validBefore,
    intentSalt,
    chainId: 8453n,
    forwarder: SPLIT_FORWARDER_ADDRESS,
  });
  const signature = await payer.signTypedData({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
    types: receiveWithAuthorizationTypes,
    primaryType: "ReceiveWithAuthorization",
    message: {
      from: payer.address,
      to: SPLIT_FORWARDER_ADDRESS,
      value,
      validAfter,
      validBefore,
      nonce,
    },
  });
  const payload: SplitPayload = {
    signature,
    authorization: {
      from: payer.address,
      to: SPLIT_FORWARDER_ADDRESS,
      value: value.toString(),
      validAfter: validAfter.toString(),
      validBefore: validBefore.toString(),
      nonce,
      intentSalt,
    },
  };
  return { x402Version: 2, accepted: requirements, payload } as PaymentPayload;
}

/**
 * Returns a copy of a payment with its authorization or signature altered.
 *
 * @param original - The payment to copy
 * @param change - Mutation applied to the copied payload
 * @returns The altered payment
 */
function altered(original: PaymentPayload, change: (body: SplitPayload) => void): PaymentPayload {
  const body = structuredClone(original.payload) as SplitPayload;
  change(body);
  return { ...original, payload: body } as PaymentPayload;
}

/**
 * Builds a facilitator signer whose chain reads succeed unless overridden.
 *
 * @param overrides - Replacement implementations
 * @returns A mocked facilitator signer
 */
function signerWith(overrides: Partial<FacilitatorEvmSigner> = {}): FacilitatorEvmSigner {
  return {
    getAddresses: () => [FACILITATOR],
    getCode: vi.fn(async () => forwarderCode),
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "authorizationState") return false;
      if (functionName === "balanceOf") return 1_000_000n;
      return undefined;
    }),
    verifyTypedData: vi.fn(),
    writeContract: vi.fn(async () => TX_HASH),
    sendTransaction: vi.fn(),
    waitForTransactionReceipt: vi.fn(),
    ...overrides,
  } as unknown as FacilitatorEvmSigner;
}

const LOG_FIELDS = {
  blockNumber: 1n,
  blockHash: TX_HASH,
  transactionHash: TX_HASH,
  transactionIndex: 0,
  logIndex: 0,
  removed: false,
};

/**
 * Builds the `Settled` log the forwarder emits for a payment.
 *
 * @param body - The payment's payload
 * @param paid - What the event reports
 * @param paid.amount - The total the event reports collected and paid out
 * @param paid.feeAmount - The amount the event reports paid as the fee
 * @param paid.feeRecipient - The address the event names as paid the fee
 * @param paid.emitter - The contract that emits the event
 * @returns A log entry
 */
function settledLog(
  body: SplitPayload,
  {
    amount = 110_000n,
    feeAmount = 10_000n,
    feeRecipient = FEE_RECIPIENT,
    emitter = SPLIT_FORWARDER_ADDRESS,
  }: { amount?: bigint; feeAmount?: bigint; feeRecipient?: string; emitter?: string } = {},
) {
  return {
    address: emitter,
    topics: encodeEventTopics({
      abi: splitForwarderAbi,
      eventName: "Settled",
      args: { asset: USDC, payTo: MERCHANT, feeRecipient: feeRecipient as `0x${string}` },
    }),
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
      [body.authorization.from, body.authorization.nonce, amount, feeAmount],
    ),
    ...LOG_FIELDS,
  };
}

/**
 * Builds the ERC-3009 `AuthorizationUsed` log the token emits when it consumes the authorization.
 *
 * @param body - The payment's payload
 * @param used - What the event reports
 * @param used.emitter - The contract that emits the event
 * @param used.nonce - The nonce the event names
 * @returns A log entry
 */
function authorizationUsedLog(
  body: SplitPayload,
  {
    emitter = USDC,
    nonce = body.authorization.nonce,
  }: { emitter?: string; nonce?: `0x${string}` } = {},
) {
  return {
    address: emitter,
    topics: encodeEventTopics({
      abi: authorizationUsedEventAbi,
      eventName: "AuthorizationUsed",
      args: { authorizer: body.authorization.from, nonce },
    }),
    data: "0x" as const,
    ...LOG_FIELDS,
  };
}

/**
 * Builds the `AuthorizationAlreadyUsed` log a token emits when it returns, instead of reverting,
 * on an authorization that was already used. PYUSD, USDP and USDG do this.
 *
 * @param body - The payment's payload
 * @returns A log entry
 */
function authorizationAlreadyUsedLog(body: SplitPayload) {
  return {
    address: USDC,
    topics: encodeEventTopics({
      abi: [
        {
          type: "event",
          name: "AuthorizationAlreadyUsed",
          inputs: [
            { name: "authorizer", type: "address", indexed: true },
            { name: "nonce", type: "bytes32", indexed: true },
          ],
        },
      ],
      eventName: "AuthorizationAlreadyUsed",
      args: { authorizer: body.authorization.from, nonce: body.authorization.nonce },
    }),
    data: "0x" as const,
    ...LOG_FIELDS,
  };
}

/**
 * Builds the error viem throws when a simulated `settle` reverts with an error of the ABI it was
 * given. The error is encoded with that ABI, so it can only be built if the ABI carries it.
 *
 * @param call - The call the facilitator simulated
 * @param call.abi - Its ABI
 * @param call.args - Its arguments
 * @param errorName - The error the forwarder reverts with
 * @returns The thrown error
 */
function settleRevert({ abi, args }: { abi: Abi; args: readonly unknown[] }, errorName: string) {
  const data = encodeErrorResult({ abi, errorName });
  return new ContractFunctionExecutionError(
    new ContractFunctionRevertedError({ abi, data, functionName: "settle" }),
    { abi, args, functionName: "settle" },
  );
}

/**
 * Builds the logs of a successful settlement: the token's `AuthorizationUsed` and the
 * forwarder's `Settled`.
 *
 * @param body - The payment's payload
 * @param paid - What `Settled` reports; see {@link settledLog}
 * @returns The receipt's logs
 */
function paidLogs(body: SplitPayload, paid: Parameters<typeof settledLog>[1] = {}) {
  return [authorizationUsedLog(body), settledLog(body, paid)];
}

const SCHEDULE = { flatFee: "10000" };
const assets = { [NETWORK]: { [USDC]: { eip3009: SCHEDULE, "eip3009-bytes": SCHEDULE } } };
const config: SplitEvmSchemeConfig = { feeRecipient: FEE_RECIPIENT, assets };
/** A facilitator that names no fee recipient, and so is paid as whoever submits. */
const submitterConfig: SplitEvmSchemeConfig = { assets };

describe("split forwarder ABI", () => {
  it("carries only entries of the compiled forwarder's ABI", () => {
    // The compiler adds `internalType`, which carries no meaning for encoding.
    const withoutInternalTypes = (value: unknown): unknown =>
      JSON.parse(
        JSON.stringify(value, (key, field) => (key === "internalType" ? undefined : field)),
      );
    const compiled = withoutInternalTypes(forwarderAbi);
    for (const entry of splitForwarderAbi) {
      expect(compiled).toContainEqual(withoutInternalTypes(entry));
    }
  });
});

describe("split scheme facilitator verification", () => {
  it("accepts a valid payment and simulates the exact settlement call", async () => {
    const requirements = requirementsWith();
    const signer = signerWith();

    const response = await (
      await SplitEvmScheme.create(signer, config)
    ).verify(await payment(requirements), requirements);

    expect(response).toEqual({ isValid: true, payer: payer.address });
    expect(signer.readContract).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: SPLIT_FORWARDER_ADDRESS,
        functionName: "settle",
        account: FACILITATOR,
      }),
    );
  });

  it("advertises its forwarder, its fee recipient and its assets with their schedules", async () => {
    const facilitator = await SplitEvmScheme.create(signerWith(), config);

    expect(facilitator.scheme).toBe("split");
    expect(facilitator.getExtra(NETWORK)).toEqual({
      forwarder: SPLIT_FORWARDER_ADDRESS,
      feeRecipient: FEE_RECIPIENT,
      assets: { [USDC]: { eip3009: SCHEDULE, "eip3009-bytes": SCHEDULE } },
    });
    expect(facilitator.getExtra("eip155:1")).toEqual({
      forwarder: SPLIT_FORWARDER_ADDRESS,
      feeRecipient: FEE_RECIPIENT,
      assets: {},
    });
    expect(facilitator.getSigners(NETWORK)).toEqual([FACILITATOR]);
  });

  it("advertises the zero address when it is paid as whoever submits", async () => {
    const facilitator = await SplitEvmScheme.create(signerWith(), submitterConfig);

    expect(facilitator.getExtra(NETWORK)?.feeRecipient).toBe(zeroAddress);
  });

  it("accepts a zero intentSalt", async () => {
    const requirements = requirementsWith();
    const paid = await paymentWithSalt(requirements, `0x${"00".repeat(32)}`);

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(paid, requirements);

    expect(response).toEqual({ isValid: true, payer: payer.address });
  });

  it("accepts a payment whose fee recipient is also the merchant", async () => {
    const requirements = requirementsWith({ feeRecipient: MERCHANT });

    const response = await (
      await SplitEvmScheme.create(signerWith(), { ...config, feeRecipient: MERCHANT })
    ).verify(await payment(requirements), requirements);

    expect(response.isValid).toBe(true);
  });

  it("leaves a high s and the v byte to the token and simulates them unchanged", async () => {
    const requirements = requirementsWith();
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    let sent: Hex = "0x";
    const paid = altered(await payment(requirements), body => {
      const { v, r, s } = splitVrsSignature(body.signature);
      const highS = (N - BigInt(s)).toString(16).padStart(64, "0");
      // The same signer is recovered from the mirrored signature with the other parity.
      body.signature = `${r}${highS}${(v === 27 ? 28 : 27).toString(16)}`;
      sent = body.signature;
    });
    const signer = signerWith();

    const response = await (await SplitEvmScheme.create(signer, config)).verify(paid, requirements);

    expect(response.isValid).toBe(true);
    const simulated = vi.mocked(signer.readContract).mock.calls.at(-1)![0] as {
      args: unknown[];
    };
    const { v, r, s } = splitVrsSignature(sent);
    expect(simulated.args.slice(1)).toEqual([v, r, s]);
  });

  it.each<[string, string, Partial<PaymentRequirements>]>([
    ["under another scheme", "invalid_split_evm_scheme", { scheme: "exact" }],
    ["for another network", "invalid_split_evm_network_mismatch", { network: "eip155:1" }],
    ["for another asset", "invalid_split_evm_network_mismatch", { asset: MERCHANT }],
  ])("refuses a payment the client accepted %s", async (_name, reason, acceptedChange) => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const copy = { ...paid, accepted: { ...paid.accepted, ...acceptedChange } } as PaymentPayload;

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(copy, requirements);

    expect(response.isValid).toBe(false);
    expect(response.invalidReason).toBe(reason);
  });

  it("refuses a payload without intentSalt", async () => {
    const requirements = requirementsWith();
    const paid = altered(await payment(requirements), body => {
      delete (body.authorization as Partial<SplitPayload["authorization"]>).intentSalt;
    });

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(paid, requirements);

    expect(response.invalidReason).toBe("invalid_split_evm_payload_format");
  });

  it.each<[string, string, (body: SplitPayload) => void]>([
    [
      "an authorization to another address",
      "invalid_split_evm_recipient_mismatch",
      body => (body.authorization.to = MERCHANT),
    ],
    [
      "an authorization for another amount",
      "invalid_split_evm_amount_mismatch",
      body => (body.authorization.value = "110001"),
    ],
    [
      "an intentSalt that is not a bytes32",
      "invalid_split_evm_intent_salt",
      body => (body.authorization.intentSalt = "0x1234"),
    ],
    [
      "another intentSalt than the one committed to",
      "invalid_split_evm_nonce_mismatch",
      body => (body.authorization.intentSalt = `0x${"00".repeat(32)}`),
    ],
    [
      "a nonce that is not the commitment",
      "invalid_split_evm_nonce_mismatch",
      body => (body.authorization.nonce = `0x${"11".repeat(32)}`),
    ],
    [
      "a changed validity window",
      "invalid_split_evm_nonce_mismatch",
      body => (body.authorization.validBefore = "9999999999"),
    ],
    [
      "a signature that is not 65 bytes under vrs",
      "invalid_split_evm_signature",
      body => (body.signature = `${body.signature}00`),
    ],
    ["an empty signature", "invalid_split_evm_signature", body => (body.signature = "0x")],
  ])("refuses %s", async (_name, reason, change) => {
    const requirements = requirementsWith();
    const paid = altered(await payment(requirements), change);

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(paid, requirements);

    expect(response.isValid).toBe(false);
    expect(response.invalidReason).toBe(reason);
  });

  it("refuses a signature from someone other than the payer", async () => {
    const requirements = requirementsWith();
    const theirs = (await payment(requirements, stranger)).payload as SplitPayload;
    const paid = await payment(requirements);
    const forged = altered(paid, body => {
      body.signature = theirs.signature;
    });

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(forged, requirements);

    expect(response.invalidReason).toBe("invalid_split_evm_signature");
  });

  it("refuses requirements changed after the client signed", async () => {
    const paid = await payment(requirementsWith());

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(paid, requirementsWith({ feeAmount: "20000" }));

    expect(response.invalidReason).toBe("invalid_split_evm_nonce_mismatch");
  });

  it("accepts a asset transfer method only for an asset it lists the format for", async () => {
    const requirements = requirementsWith({ assetTransferMethod: "eip3009-bytes" });
    const paid = await payment(requirements);

    const refused = await (
      await SplitEvmScheme.create(signerWith(), {
        ...config,
        assets: { [NETWORK]: { [USDC]: { eip3009: SCHEDULE } } },
      })
    ).verify(paid, requirements);
    const accepted = await (
      await SplitEvmScheme.create(signerWith(), {
        ...config,
        assets: { [NETWORK]: { [USDC.toLowerCase()]: { "eip3009-bytes": SCHEDULE } } },
      })
    ).verify(paid, requirements);

    expect(refused.invalidReason).toBe("invalid_split_evm_unsupported_asset_transfer_method");
    expect(accepted.isValid).toBe(true);
  });

  it.each<[string, SplitEvmSchemeConfig["assets"]]>([
    ["an asset it does not list", { [NETWORK]: {} }],
    ["a network it lists no assets for", { "eip155:1": { [USDC]: { eip3009: SCHEDULE } } }],
  ])("refuses a payment for %s", async (_name, listed) => {
    const requirements = requirementsWith();

    const response = await (
      await SplitEvmScheme.create(signerWith(), { ...config, assets: listed })
    ).verify(await payment(requirements), requirements);

    expect(response.invalidReason).toBe("invalid_split_evm_unsupported_asset_transfer_method");
  });

  it("refuses an authorization that has expired or leaves too little time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const facilitator = await SplitEvmScheme.create(signerWith(), config);

    vi.setSystemTime(new Date("2026-01-01T00:04:50Z"));
    expect((await facilitator.verify(paid, requirements)).isValid).toBe(true);
    vi.setSystemTime(new Date("2026-01-01T00:04:56Z"));
    expect((await facilitator.verify(paid, requirements)).invalidReason).toBe(
      "invalid_split_evm_valid_before",
    );
  });

  it("accepts a fee that meets its schedule and refuses one below it", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const withSchedule = (schedule: Record<string, unknown>) =>
      SplitEvmScheme.create(signerWith(), {
        ...config,
        assets: { [NETWORK]: { [USDC]: { eip3009: schedule } } },
      });

    const exact = await (await withSchedule({ flatFee: "10000" })).verify(paid, requirements);
    const generous = await (await withSchedule({ flatFee: "9999" })).verify(paid, requirements);
    const short = await (await withSchedule({ flatFee: "10001" })).verify(paid, requirements);
    // 100 + ceil(100000 * 99 / 10000) = 1090, raised to the minimum of 10001.
    const belowMinimum = await (
      await withSchedule({ flatFee: "100", bps: 99, minFee: "10001" })
    ).verify(paid, requirements);

    expect(exact.isValid).toBe(true);
    expect(generous.isValid).toBe(true);
    expect(short.invalidReason).toBe("invalid_split_evm_fee_not_accepted");
    expect(belowMinimum.invalidReason).toBe("invalid_split_evm_fee_not_accepted");
  });

  it("lets a configured policy accept a fee its schedule would refuse", async () => {
    const requirements = requirementsWith({ feeAmount: "0" });
    const paid = await payment(requirements);

    const response = await (
      await SplitEvmScheme.create(signerWith(), { ...config, acceptFee: () => true })
    ).verify(paid, requirements);

    expect(response.isValid).toBe(true);
  });

  it("accepts a zero fee recipient only when it is paid as whoever submits", async () => {
    const toSubmitter = requirementsWith({ feeRecipient: zeroAddress });
    const toAddress = requirementsWith();

    const submitter = await SplitEvmScheme.create(signerWith(), submitterConfig);
    const named = await SplitEvmScheme.create(signerWith(), config);

    expect((await submitter.verify(await payment(toSubmitter), toSubmitter)).isValid).toBe(true);
    expect((await submitter.verify(await payment(toAddress), toAddress)).invalidReason).toBe(
      "invalid_split_evm_fee_not_accepted",
    );
    expect((await named.verify(await payment(toSubmitter), toSubmitter)).invalidReason).toBe(
      "invalid_split_evm_fee_not_accepted",
    );
  });

  it("refuses a fee paid to another address or rejected by its policy", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const acceptFee = vi.fn().mockResolvedValue(false);

    const otherRecipient = await (
      await SplitEvmScheme.create(signerWith(), {
        ...config,
        feeRecipient: FACILITATOR,
      })
    ).verify(paid, requirements);
    const tooLow = await (
      await SplitEvmScheme.create(signerWith(), { ...config, acceptFee })
    ).verify(paid, requirements);

    expect(otherRecipient.invalidReason).toBe("invalid_split_evm_fee_not_accepted");
    expect(tooLow.invalidReason).toBe("invalid_split_evm_fee_not_accepted");
    expect(acceptFee).toHaveBeenCalledWith(
      expect.objectContaining({ feeAmount: 10_000n, amount: 110_000n }),
      requirements,
    );
  });

  it.each<[string, string, Partial<FacilitatorEvmSigner>]>([
    [
      "other code at the forwarder address",
      "invalid_split_evm_forwarder",
      { getCode: async () => "0x6000" },
    ],
    [
      "no code at the forwarder address",
      "invalid_split_evm_forwarder",
      { getCode: async () => undefined },
    ],
    [
      "an asset without code",
      "invalid_split_evm_recipients",
      { getCode: async ({ address }) => (address === USDC ? "0x" : forwarderCode) },
    ],
    [
      "a used authorization",
      "invalid_split_evm_authorization_used",
      { readContract: async ({ functionName }) => functionName === "authorizationState" },
    ],
    [
      "an insufficient balance",
      "insufficient_funds",
      { readContract: async ({ functionName }) => (functionName === "balanceOf" ? 1n : false) },
    ],
    [
      "a failing node",
      "unexpected_verify_error",
      {
        getCode: async () => {
          throw new Error("rpc unavailable");
        },
      },
    ],
    [
      "a settlement call the forwarder refuses as used or canceled",
      "invalid_split_evm_authorization_used",
      {
        readContract: async call => {
          const { functionName } = call;
          if (functionName === "settle") {
            throw settleRevert(call as never, "AuthorizationUsedOrCanceled");
          }
          return functionName === "balanceOf" ? 1_000_000n : false;
        },
      },
    ],
    [
      "a settlement call that would revert",
      "invalid_split_evm_simulation_failed",
      {
        readContract: async ({ functionName }) => {
          if (functionName === "settle") throw new Error("execution reverted");
          return functionName === "balanceOf" ? 1_000_000n : false;
        },
      },
    ],
  ])("refuses a payment given %s", async (_name, reason, overrides) => {
    const requirements = requirementsWith();
    // The chain is healthy when the facilitator is created and changes afterwards.
    const signer = signerWith();
    const facilitator = await SplitEvmScheme.create(signer, config);
    Object.assign(signer, overrides);

    const response = await facilitator.verify(await payment(requirements), requirements);

    expect(response.isValid).toBe(false);
    expect(response.invalidReason).toBe(reason);
  });
});

describe("split scheme facilitator creation", () => {
  it.each<[string, Partial<FacilitatorEvmSigner>]>([
    ["has no code at the forwarder address", { getCode: async () => undefined }],
    ["has other code at the forwarder address", { getCode: async () => "0x6000" }],
  ])("cannot be created for a chain that %s", async (_name, overrides) => {
    await expect(SplitEvmScheme.create(signerWith(overrides), config)).rejects.toThrow(
      /must not be advertised/,
    );
  });

  it("accepts a minimum validity of zero", async () => {
    await expect(
      SplitEvmScheme.create(signerWith(), { ...config, minValiditySeconds: 0 }),
    ).resolves.toBeDefined();
  });

  it.each<[string, unknown, RegExp]>([
    ["a malformed fee recipient", { feeRecipient: "0x1234", assets }, /feeRecipient/],
    [
      "an asset listed twice",
      { assets: { [NETWORK]: { [USDC]: { eip3009: {} }, [USDC.toLowerCase()]: { eip3009: {} } } } },
      /more than once/,
    ],
    [
      "a malformed schedule",
      { assets: { [NETWORK]: { [USDC]: { eip3009: { bps: -1 } } } } },
      /bps/,
    ],
    ["a negative minimum validity", { assets, minValiditySeconds: -1 }, /minValiditySeconds/],
    ["a fractional minimum validity", { assets, minValiditySeconds: 1.5 }, /minValiditySeconds/],
    [
      "an infinite minimum validity",
      { assets, minValiditySeconds: Number.POSITIVE_INFINITY },
      /minValiditySeconds/,
    ],
    [
      "a minimum validity that is not a number",
      { assets, minValiditySeconds: Number.NaN },
      /minValiditySeconds/,
    ],
    ["a minimum validity given as text", { assets, minValiditySeconds: "6" }, /minValiditySeconds/],
  ])("cannot be created with %s", async (_name, bad, message) => {
    await expect(SplitEvmScheme.create(signerWith(), bad as SplitEvmSchemeConfig)).rejects.toThrow(
      message,
    );
  });
});

describe("split scheme facilitator settlement", () => {
  it("calls the selected overload and reports success after Settled and AuthorizationUsed", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const signer = signerWith({
      waitForTransactionReceipt: async () => ({
        status: "success",
        logs: paidLogs(paid.payload as SplitPayload) as never,
      }),
    });

    const response = await (await SplitEvmScheme.create(signer, config)).settle(paid, requirements);

    expect(response).toEqual({
      success: true,
      transaction: TX_HASH,
      network: NETWORK,
      payer: payer.address,
    });
    const call = vi.mocked(signer.writeContract).mock.calls[0][0];
    expect(call.address).toBe(SPLIT_FORWARDER_ADDRESS);
    expect(call.abi).toEqual([splitForwarderAbi[0], authorizationUsedOrCanceledErrorAbi]);
    expect(call.args).toHaveLength(4);
  });

  it("passes an opaque signature unchanged to the bytes overload", async () => {
    const requirements = requirementsWith({ assetTransferMethod: "eip3009-bytes" });
    const paid = await payment(requirements);
    const signer = signerWith({
      waitForTransactionReceipt: async () => ({
        status: "success",
        logs: paidLogs(paid.payload as SplitPayload) as never,
      }),
    });

    const response = await (await SplitEvmScheme.create(signer, config)).settle(paid, requirements);

    expect(response.success).toBe(true);
    const call = vi.mocked(signer.writeContract).mock.calls[0][0];
    expect(call.abi).toEqual([splitForwarderAbi[1], authorizationUsedOrCanceledErrorAbi]);
    expect(call.args).toHaveLength(2);
    expect(call.args[1]).toBe((paid.payload as SplitPayload).signature);
  });

  it("with a zero fee recipient, expects Settled to name its own signer as paid", async () => {
    const requirements = requirementsWith({ feeRecipient: zeroAddress });
    const paid = await payment(requirements);
    const body = paid.payload as SplitPayload;
    const receiptNaming = (feeRecipient: string) => async () => ({
      status: "success",
      logs: paidLogs(body, { feeRecipient }) as never,
    });

    const paidToSigner = await (
      await SplitEvmScheme.create(
        signerWith({ waitForTransactionReceipt: receiptNaming(FACILITATOR) }),
        submitterConfig,
      )
    ).settle(paid, requirements);
    const paidToAnother = await (
      await SplitEvmScheme.create(
        signerWith({ waitForTransactionReceipt: receiptNaming(stranger.address) }),
        submitterConfig,
      )
    ).settle(paid, requirements);
    const paidToNobody = await (
      await SplitEvmScheme.create(
        signerWith({ waitForTransactionReceipt: receiptNaming(zeroAddress) }),
        submitterConfig,
      )
    ).settle(paid, requirements);

    expect(paidToSigner.success).toBe(true);
    expect(paidToAnother.errorReason).toBe("invalid_split_evm_transaction_reverted");
    expect(paidToNobody.errorReason).toBe("invalid_split_evm_transaction_reverted");
    // The settlement call still carries the zero address the payer committed to.
    const signer = signerWith({ waitForTransactionReceipt: receiptNaming(FACILITATOR) });
    await (await SplitEvmScheme.create(signer, submitterConfig)).settle(paid, requirements);
    const [split] = vi.mocked(signer.writeContract).mock.calls[0][0].args as [
      { feeRecipient: string },
    ];
    expect(split.feeRecipient).toBe(zeroAddress);
  });

  it("accepts a forwarder that passes part of the fee to the merchant", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const signer = signerWith({
      waitForTransactionReceipt: async () => ({
        status: "success",
        logs: paidLogs(paid.payload as SplitPayload, { feeAmount: 5_000n }) as never,
      }),
    });

    const response = await (await SplitEvmScheme.create(signer, config)).settle(paid, requirements);

    expect(response.success).toBe(true);
  });

  it.each<[string, (body: SplitPayload) => { status: string; logs?: unknown[] }]>([
    ["the transaction reverted", () => ({ status: "reverted", logs: [] })],
    ["no Settled event was emitted", () => ({ status: "success", logs: [] })],
    ["the receipt carries no logs", () => ({ status: "success" })],
    [
      "Settled reports another total",
      body => ({ status: "success", logs: paidLogs(body, { amount: 109_999n }) }),
    ],
    [
      "Settled reports a larger fee than the committed one",
      body => ({ status: "success", logs: paidLogs(body, { feeAmount: 10_001n }) }),
    ],
    [
      "Settled is emitted by another contract",
      body => ({
        status: "success",
        logs: [authorizationUsedLog(body), settledLog(body, { emitter: stranger.address })],
      }),
    ],
    [
      "the token emitted no AuthorizationUsed",
      body => ({ status: "success", logs: [settledLog(body)] }),
    ],
    [
      "AuthorizationUsed is emitted by another contract",
      body => ({
        status: "success",
        logs: [authorizationUsedLog(body, { emitter: stranger.address }), settledLog(body)],
      }),
    ],
    [
      "the token returned on a used authorization instead of reverting",
      body => ({ status: "success", logs: [authorizationAlreadyUsedLog(body), settledLog(body)] }),
    ],
    [
      "AuthorizationUsed names another nonce",
      body => ({
        status: "success",
        logs: [authorizationUsedLog(body, { nonce: `0x${"ab".repeat(32)}` }), settledLog(body)],
      }),
    ],
  ])("reports failure when %s", async (_name, receipt) => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const signer = signerWith({
      waitForTransactionReceipt: async () => receipt(paid.payload as SplitPayload) as never,
    });

    const response = await (await SplitEvmScheme.create(signer, config)).settle(paid, requirements);

    expect(response.success).toBe(false);
    expect(response.errorReason).toBe("invalid_split_evm_transaction_reverted");
    expect(response.transaction).toBe(TX_HASH);
  });

  it("repeats verification and submits nothing when it fails", async () => {
    const requirements = requirementsWith();
    const signer = signerWith({
      readContract: async ({ functionName }) => functionName === "authorizationState",
    });

    const response = await (
      await SplitEvmScheme.create(signer, config)
    ).settle(await payment(requirements), requirements);

    expect(response.success).toBe(false);
    expect(response.errorReason).toBe("invalid_split_evm_authorization_used");
    expect(response.transaction).toBe("");
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("reports a pending settlement when the receipt cannot be fetched", async () => {
    const requirements = requirementsWith();
    const signer = signerWith({
      waitForTransactionReceipt: async () => {
        throw new Error("timeout");
      },
    });

    const response = await (
      await SplitEvmScheme.create(signer, config)
    ).settle(await payment(requirements), requirements);

    expect(response.success).toBe(false);
    expect(response.errorReason).toBe("settlement_pending");
    expect(response.transaction).toBe(TX_HASH);
  });

  it("reconciles a retried settle against the transaction it already broadcast", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const waitForTransactionReceipt = vi
      .fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue({
        status: "success",
        logs: paidLogs(paid.payload as SplitPayload),
      });
    // After the first attempt the authorization is consumed on chain, so a second verification
    // would fail. The retry must not verify or broadcast again.
    const readContract = vi
      .fn()
      .mockImplementation(async ({ functionName }: { functionName: string }) =>
        functionName === "balanceOf" ? 1_000_000n : false,
      );
    const signer = signerWith({ waitForTransactionReceipt, readContract } as never);
    const facilitator = await SplitEvmScheme.create(signer, config);

    const first = await facilitator.settle(paid, requirements);
    const readsAfterFirst = readContract.mock.calls.length;
    const retry = await facilitator.settle(paid, requirements);

    expect(first.errorReason).toBe("settlement_pending");
    expect(retry).toEqual({
      success: true,
      transaction: TX_HASH,
      network: NETWORK,
      payer: payer.address,
    });
    expect(signer.writeContract).toHaveBeenCalledTimes(1);
    expect(readContract.mock.calls.length).toBe(readsAfterFirst);
  });

  it("keys pending settlements by payment, not by signature bytes", async () => {
    const requirements = requirementsWith({ assetTransferMethod: "eip3009-bytes" });
    const sameBytes = `0x${"ab".repeat(65)}` as const;
    const first = altered(await payment(requirements), body => {
      body.signature = sameBytes;
    });
    const second = altered(await payment(requirements), body => {
      body.signature = sameBytes;
    });
    const waitForTransactionReceipt = vi.fn().mockRejectedValue(new Error("timeout"));
    const signer = signerWith({ waitForTransactionReceipt } as never);
    const facilitator = await SplitEvmScheme.create(signer, config);

    await facilitator.settle(first, requirements);
    await facilitator.settle(second, requirements);

    expect(signer.writeContract).toHaveBeenCalledTimes(2);
  });
});
