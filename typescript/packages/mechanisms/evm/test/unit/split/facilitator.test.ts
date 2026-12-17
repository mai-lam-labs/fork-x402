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
  splitForwarderAbi,
  splitVrsSignature,
  type SplitPayload,
} from "../../../src/split";
import { authorizationUsedOrCanceledErrorAbi } from "../../../src/split/abi";
import {
  SplitEvmScheme,
  splitSettledLogReader,
  type SplitEvmSchemeConfig,
  type SplitSettledLog,
  type SplitSettledLogReader,
} from "../../../src/split/facilitator";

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
/** Someone else's settlement transaction. */
const OTHER_TX_HASH = `0x${"34".repeat(32)}` as const;
const INTENT_SALT = `0x${"5a".repeat(32)}` as const;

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
      intentSalt: INTENT_SALT,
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
      args: {
        nonce: body.authorization.nonce,
        payTo: MERCHANT,
        feeRecipient: feeRecipient as `0x${string}`,
      },
    }),
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
      [USDC, body.authorization.from, amount, feeAmount],
    ),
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
 * Builds the logs of a successful settlement: the forwarder's `Settled`.
 *
 * @param body - The payment's payload
 * @param paid - What `Settled` reports; see {@link settledLog}
 * @returns The receipt's logs
 */
function paidLogs(body: SplitPayload, paid: Parameters<typeof settledLog>[1] = {}) {
  return [settledLog(body, paid)];
}

/**
 * Builds the `Settled` log a log reader returns for a payment someone else settled.
 *
 * @param body - The payment's payload
 * @param paid - What the log reports
 * @param paid.amount - The total it reports collected and paid out
 * @param paid.feeRecipient - The address it names as paid the fee
 * @returns The log
 */
function foundLog(
  body: SplitPayload,
  {
    amount = 110_000n,
    feeRecipient = FEE_RECIPIENT,
  }: { amount?: bigint; feeRecipient?: `0x${string}` } = {},
): SplitSettledLog {
  return {
    transactionHash: OTHER_TX_HASH,
    args: {
      nonce: body.authorization.nonce,
      payTo: MERCHANT,
      feeRecipient,
      asset: USDC,
      from: body.authorization.from,
      amount,
      feeAmount: 10_000n,
    },
  };
}

/**
 * A log reader that finds the given logs for any nonce.
 *
 * @param logs - The logs it returns
 * @returns The reader, with its lookup mocked
 */
function readerFinding(logs: readonly SplitSettledLog[] = []) {
  return { settledLogs: vi.fn(async () => logs) } satisfies SplitSettledLogReader;
}

const SCHEDULE = { flatFee: "10000" };
const assets = { [NETWORK]: { [USDC]: { eip3009: SCHEDULE, "eip3009-bytes": SCHEDULE } } };
const config: SplitEvmSchemeConfig = {
  feeRecipient: FEE_RECIPIENT,
  assets,
  settledLogs: readerFinding(),
};
/** A facilitator that names no fee recipient, and so is paid as whoever submits. */
const submitterConfig: SplitEvmSchemeConfig = { assets, settledLogs: readerFinding() };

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
    const requirements = requirementsWith({ intentSalt: `0x${"00".repeat(32)}` });
    const paid = await payment(requirements);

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

  it.each<[string, string, unknown]>([
    ["without an intentSalt", "invalid_split_evm_extra", undefined],
    ["with an intentSalt that is not a bytes32", "invalid_split_evm_intent_salt", "0x1234"],
  ])("refuses a requirement %s", async (_name, reason, intentSalt) => {
    const paid = await payment(requirementsWith());
    const requirements = requirementsWith();
    if (intentSalt === undefined) delete requirements.extra!.intentSalt;
    else requirements.extra!.intentSalt = intentSalt;

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(paid, requirements);

    expect(response.invalidReason).toBe(reason);
  });

  it("refuses a payment signed over another intentSalt than the requirement's", async () => {
    const paid = await payment(requirementsWith());

    const response = await (
      await SplitEvmScheme.create(signerWith(), config)
    ).verify(paid, requirementsWith({ intentSalt: `0x${"00".repeat(32)}` }));

    expect(response.invalidReason).toBe("invalid_split_evm_nonce_mismatch");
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

  it("refuses an authorization valid for longer than it accepts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const facilitator = await SplitEvmScheme.create(signerWith(), {
      ...config,
      maxValiditySeconds: 299,
    });

    expect(await facilitator.verify(paid, requirements)).toMatchObject({
      isValid: false,
      invalidReason: "invalid_split_evm_valid_before",
      invalidMessage: "validBefore is more than 299 seconds away",
    });
    vi.setSystemTime(new Date("2026-01-01T00:00:01Z"));
    expect((await facilitator.verify(paid, requirements)).isValid).toBe(true);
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
  it("calls the selected overload and reports success after Settled", async () => {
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
        logs: [settledLog(body, { emitter: stranger.address })],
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
    // Two purchases, each with the fresh intent salt of its own 402.
    const requirements = requirementsWith({ assetTransferMethod: "eip3009-bytes" });
    const other = requirementsWith({
      assetTransferMethod: "eip3009-bytes",
      intentSalt: `0x${"6b".repeat(32)}`,
    });
    const sameBytes = `0x${"ab".repeat(65)}` as const;
    const first = altered(await payment(requirements), body => {
      body.signature = sameBytes;
    });
    const second = altered(await payment(other), body => {
      body.signature = sameBytes;
    });
    const waitForTransactionReceipt = vi.fn().mockRejectedValue(new Error("timeout"));
    const signer = signerWith({ waitForTransactionReceipt } as never);
    const facilitator = await SplitEvmScheme.create(signer, config);

    await facilitator.settle(first, requirements);
    await facilitator.settle(second, other);

    expect(signer.writeContract).toHaveBeenCalledTimes(2);
  });
});

describe("split scheme facilitator settlement of a used nonce", () => {
  /**
   * A signer whose token reports the authorization unused until `usedAfter` reads of
   * `authorizationState`, then used.
   *
   * @param usedAfter - How many reads report it unused
   * @param overrides - Further replacements
   * @returns The signer
   */
  function signerUsedAfter(usedAfter: number, overrides: Partial<FacilitatorEvmSigner> = {}) {
    let reads = 0;
    return signerWith({
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === "authorizationState") return reads++ >= usedAfter;
        if (functionName === "balanceOf") return 1_000_000n;
        return undefined;
      }),
      ...overrides,
    } as never);
  }

  it("reports a payment someone else settled first as settled, with their transaction", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const reader = readerFinding([foundLog(paid.payload as SplitPayload)]);
    const signer = signerUsedAfter(0);

    const response = await (
      await SplitEvmScheme.create(signer, { ...config, settledLogs: reader })
    ).settle(paid, requirements);

    expect(response).toEqual({
      success: true,
      payer: payer.address,
      transaction: OTHER_TX_HASH,
      network: NETWORK,
    });
    const { nonce, validBefore } = (paid.payload as SplitPayload).authorization;
    expect(reader.settledLogs).toHaveBeenCalledWith({
      forwarder: SPLIT_FORWARDER_ADDRESS,
      nonce,
      after: BigInt(validBefore) - 1200n,
      before: BigInt(validBefore),
    });
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("gives the same answer every time it is asked", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const facilitator = await SplitEvmScheme.create(signerUsedAfter(0), {
      ...config,
      settledLogs: readerFinding([foundLog(paid.payload as SplitPayload)]),
    });

    const first = await facilitator.settle(paid, requirements);
    const second = await facilitator.settle(paid, requirements);

    expect(first.success).toBe(true);
    expect(second).toEqual(first);
  });

  it("accepts the settler's own address as fee recipient when the fee recipient is zero", async () => {
    const requirements = requirementsWith({ feeRecipient: zeroAddress });
    const paid = await payment(requirements);
    const log = foundLog(paid.payload as SplitPayload, { feeRecipient: stranger.address });

    const response = await (
      await SplitEvmScheme.create(signerUsedAfter(0), {
        ...submitterConfig,
        settledLogs: readerFinding([log]),
      })
    ).settle(paid, requirements);

    expect(response).toMatchObject({ success: true, transaction: OTHER_TX_HASH });
  });

  it.each<[string, (body: SplitPayload) => SplitSettledLog[]]>([
    ["there is no Settled log", () => []],
    ["the Settled log reports another total", body => [foundLog(body, { amount: 109_999n })]],
    [
      "the Settled log pays the fee to another address",
      body => [foundLog(body, { feeRecipient: stranger.address })],
    ],
  ])("reports the authorization used when %s", async (_name, logs) => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);

    const response = await (
      await SplitEvmScheme.create(signerUsedAfter(0), {
        ...config,
        settledLogs: readerFinding(logs(paid.payload as SplitPayload)),
      })
    ).settle(paid, requirements);

    expect(response).toEqual({
      success: false,
      errorReason: "invalid_split_evm_authorization_used",
      payer: payer.address,
      transaction: "",
      network: NETWORK,
    });
  });

  it("reports the outcome unknown when a check fails and the nonce cannot be read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const reader = readerFinding([foundLog(paid.payload as SplitPayload)]);
    const signer = signerWith({
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === "authorizationState") throw new Error("rpc unavailable");
        return undefined;
      }),
    } as never);
    const facilitator = await SplitEvmScheme.create(signer, { ...config, settledLogs: reader });

    vi.setSystemTime(new Date("2026-01-01T01:00:00Z"));
    expect(await facilitator.settle(paid, requirements)).toMatchObject({
      success: false,
      errorReason: "invalid_split_evm_settlement_unknown",
    });
    expect(reader.settledLogs).not.toHaveBeenCalled();
  });

  it("reports a settled payment as settled after its window has closed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const reader = readerFinding([foundLog(paid.payload as SplitPayload)]);
    const settled = await SplitEvmScheme.create(signerUsedAfter(0), {
      ...config,
      settledLogs: reader,
    });
    const unsettled = await SplitEvmScheme.create(signerWith(), { ...config, settledLogs: reader });

    vi.setSystemTime(new Date("2026-01-01T01:00:00Z"));
    expect(await settled.settle(paid, requirements)).toMatchObject({
      success: true,
      transaction: OTHER_TX_HASH,
    });
    expect(await unsettled.settle(paid, requirements)).toMatchObject({
      success: false,
      errorReason: "invalid_split_evm_valid_before",
    });
    expect(reader.settledLogs).toHaveBeenCalledTimes(1);
  });

  it("reports someone else's settlement when its own transaction reverts", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    // Verification reads the authorization unused; it is used by the time the receipt reverts.
    const signer = signerUsedAfter(1, {
      waitForTransactionReceipt: async () => ({ status: "reverted", logs: [] }) as never,
    });

    const response = await (
      await SplitEvmScheme.create(signer, {
        ...config,
        settledLogs: readerFinding([foundLog(paid.payload as SplitPayload)]),
      })
    ).settle(paid, requirements);

    expect(signer.writeContract).toHaveBeenCalledTimes(1);
    expect(response).toMatchObject({ success: true, transaction: OTHER_TX_HASH });
  });

  it("keeps its own failure when the transaction reverts and the nonce is unused", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const reader = readerFinding([foundLog(paid.payload as SplitPayload)]);
    const signer = signerWith({
      waitForTransactionReceipt: async () => ({ status: "reverted", logs: [] }) as never,
    });

    const response = await (
      await SplitEvmScheme.create(signer, { ...config, settledLogs: reader })
    ).settle(paid, requirements);

    expect(response.errorReason).toBe("invalid_split_evm_transaction_reverted");
    expect(reader.settledLogs).not.toHaveBeenCalled();
  });

  it("reports the outcome unknown when the Settled log cannot be looked up", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const reader = {
      settledLogs: vi.fn(async () => {
        throw new Error("block range too large");
      }),
    } satisfies SplitSettledLogReader;

    const response = await (
      await SplitEvmScheme.create(signerUsedAfter(0), { ...config, settledLogs: reader })
    ).settle(paid, requirements);

    expect(response).toMatchObject({
      success: false,
      errorReason: "invalid_split_evm_settlement_unknown",
      errorMessage: "could not look up the Settled log: block range too large",
    });
  });

  it("reports the outcome unknown when its transaction reverts and the nonce cannot be read", async () => {
    const requirements = requirementsWith();
    const paid = await payment(requirements);
    const reader = readerFinding([foundLog(paid.payload as SplitPayload)]);
    let reads = 0;
    const signer = signerWith({
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === "authorizationState") {
          if (reads++ === 0) return false;
          throw new Error("rpc unavailable");
        }
        if (functionName === "balanceOf") return 1_000_000n;
        return undefined;
      }),
      waitForTransactionReceipt: async () => ({ status: "reverted", logs: [] }) as never,
    } as never);

    const response = await (
      await SplitEvmScheme.create(signer, { ...config, settledLogs: reader })
    ).settle(paid, requirements);

    expect(response.errorReason).toBe("invalid_split_evm_settlement_unknown");
    expect(reader.settledLogs).not.toHaveBeenCalled();
  });
});

describe("splitSettledLogReader", () => {
  const nonce = `0x${"9c".repeat(32)}` as const;
  const forwarder = SPLIT_FORWARDER_ADDRESS;

  /**
   * A client whose latest block is `head` and whose other blocks have the timestamp `start`.
   *
   * @param head - The latest block
   * @param head.number - Its number
   * @param head.timestamp - Its timestamp
   * @param start - The timestamp of any other block
   * @param logs - What every `getLogs` call returns
   * @returns The client, with its calls mocked
   */
  function clientWith(
    head: { number: bigint; timestamp: bigint },
    start = 0n,
    logs: unknown[] = [],
  ) {
    return {
      getBlock: vi.fn(async (args: { blockTag?: string; blockNumber?: bigint }) =>
        args.blockTag === "latest" ? head : { number: args.blockNumber, timestamp: start },
      ),
      getLogs: vi.fn(async () => logs),
    };
  }

  /**
   * The block ranges a client was asked for, in order.
   *
   * @param client - The client
   * @returns Each call's first and last block
   */
  function ranges(client: ReturnType<typeof clientWith>) {
    return client.getLogs.mock.calls.map(([args]) => {
      const { fromBlock, toBlock } = args as unknown as { fromBlock: bigint; toBlock: bigint };
      return [fromBlock, toBlock];
    });
  }

  it("searches the open window back from the latest block, a page at a time", async () => {
    const client = clientWith({ number: 50_000n, timestamp: 1_000_000n });

    const logs = await splitSettledLogReader(client as never, {
      blockTime: 2,
      maxBlockRange: 1_000n,
    }).settledLogs({ forwarder, nonce, after: 996_400n, before: 1_000_300n });

    expect(logs).toEqual([]);
    // 3,600 seconds at two seconds a block, and one more: 1,801 blocks back.
    expect(ranges(client)).toEqual([
      [49_001n, 50_000n],
      [48_199n, 49_000n],
    ]);
    expect(client.getLogs).toHaveBeenCalledWith(
      expect.objectContaining({ address: forwarder, event: splitForwarderAbi[2], args: { nonce } }),
    );
    expect(client.getBlock).toHaveBeenCalledTimes(1);
  });

  it("ends a closed window where its last block can be, from the block where it starts", async () => {
    const client = clientWith({ number: 60_000n, timestamp: 1_010_300n }, 996_390n);

    await splitSettledLogReader(client as never, {
      blockTime: 2,
      maxBlockRange: 1_000n,
    }).settledLogs({ forwarder, nonce, after: 996_400n, before: 1_000_300n });

    // Back 6,951 blocks to 53,049, at 996,390; 3,910 seconds later is at most 1,956 blocks on.
    expect(client.getBlock).toHaveBeenCalledWith({ blockNumber: 53_049n });
    expect(ranges(client)).toEqual([
      [54_006n, 55_005n],
      [53_049n, 54_005n],
    ]);
  });

  it("stops at the first page with a log", async () => {
    const log = { transactionHash: OTHER_TX_HASH, args: { nonce } };
    const client = clientWith({ number: 50_000n, timestamp: 1_000_000n }, 0n, [log]);

    const logs = await splitSettledLogReader(client as never, {
      blockTime: 2,
      maxBlockRange: 1_000n,
    }).settledLogs({ forwarder, nonce, after: 996_400n, before: 1_000_300n });

    expect(logs).toEqual([log]);
    expect(client.getLogs).toHaveBeenCalledTimes(1);
  });

  it("asks for 10 blocks at a time by default", async () => {
    const client = clientWith({ number: 50_000n, timestamp: 1_000_000n });

    await splitSettledLogReader(client as never, { blockTime: 12 }).settledLogs({
      forwarder,
      nonce,
      after: 999_800n,
      before: 1_000_300n,
    });

    // 200 seconds at twelve seconds a block, and one more: 17 blocks back.
    expect(ranges(client)).toEqual([
      [49_991n, 50_000n],
      [49_983n, 49_990n],
    ]);
  });

  it("asks for nothing before the window opens", async () => {
    const client = clientWith({ number: 50_000n, timestamp: 1_000_000n });

    const logs = await splitSettledLogReader(client as never, { blockTime: 2 }).settledLogs({
      forwarder,
      nonce,
      after: 1_000_000n,
      before: 1_000_300n,
    });

    expect(logs).toEqual([]);
    expect(client.getLogs).not.toHaveBeenCalled();
  });
});
