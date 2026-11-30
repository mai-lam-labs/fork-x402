import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { toFunctionSelector, zeroAddress, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import {
  computeSplitNonce,
  encodeSplitSettlement,
  parseSplitRequirements,
  type SplitCommitment,
} from "../../../src/split";
import { SplitEvmScheme, type SplitEvmSchemeConfig } from "../../../src/split/facilitator";

const root = resolve(process.cwd(), "../../../../../..");
const load = (path: string) => JSON.parse(readFileSync(resolve(root, path), "utf8"));

type Change = { path: string[]; value?: unknown; remove?: true };
type Vector = {
  paymentRequirements: PaymentRequirements;
  paymentPayload: PaymentPayload;
  commitment: Record<string, string>;
  nonce: Hex;
  typedData: { signature: Hex };
  assetTransferMethod: "eip3009" | "eip3009-bytes";
  settlementCalldata: Hex;
};

const invalid = load("vectors/erc3009-forwarder-split.invalid.json") as {
  bases: Record<string, string>;
  evaluation: { time: string; facilitator: SplitEvmSchemeConfig };
  cases: {
    name: string;
    base: string;
    changes: Change[];
    at?: string;
    facilitator?: Partial<SplitEvmSchemeConfig>;
    invalidReason: string;
  }[];
};
const bases: Record<string, Vector> = Object.fromEntries(
  Object.entries(invalid.bases).map(([name, file]) => [name, load(`vectors/${file}`)]),
);
const forwarderCode: Hex = load("dist/foundry/ERC3009ForwarderSplit.sol/ERC3009ForwarderSplit.json")
  .deployedBytecode.object;

/** A chain in the state the invalid vector assumes: everything the payment needs is in place. */
const signer = {
  getAddresses: () => ["0x5555555555555555555555555555555555555555"],
  getCode: async () => forwarderCode,
  readContract: async ({ functionName }: { functionName: string }) =>
    functionName === "balanceOf" ? 10n ** 12n : false,
} as unknown as FacilitatorEvmSigner;

/**
 * Applies a vector's changes to a copy of its base.
 *
 * @param base - The valid vector
 * @param changes - Values to set or remove, each addressed by a list of object keys
 * @returns The changed vector
 */
function apply(base: Vector, changes: Change[]): Vector {
  const copy = structuredClone(base) as unknown as Record<string, unknown>;
  for (const change of changes) {
    const parent = change.path
      .slice(0, -1)
      .reduce((node, key) => node[key] as Record<string, unknown>, copy);
    const key = change.path[change.path.length - 1];
    if (change.remove) delete parent[key];
    else parent[key] = change.value;
  }
  return copy as unknown as Vector;
}

/**
 * Verifies a vector with the facilitator at a fixed time.
 *
 * @param vector - The vector to verify
 * @param at - Unix time at which it is evaluated
 * @param facilitator - Facilitator settings that replace the vector file's defaults
 * @returns The facilitator's response
 */
async function verify(vector: Vector, at: string, facilitator: Partial<SplitEvmSchemeConfig> = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(Number(at) * 1000);
  const scheme = await SplitEvmScheme.create(signer, {
    ...invalid.evaluation.facilitator,
    ...facilitator,
  });
  return scheme.verify(vector.paymentPayload, vector.paymentRequirements);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("split scheme valid vectors", () => {
  it.each(Object.entries(bases))("the %s vector is accepted unchanged", async (_name, vector) => {
    // A valid vector is accepted by a facilitator that is paid where the vector says.
    const response = await verify(vector, invalid.evaluation.time, {
      feeRecipient: vector.paymentRequirements.extra.feeRecipient as `0x${string}`,
    });

    expect(response.isValid).toBe(true);
  });

  it("the bytes vector passes its 65-byte signature unchanged to the bytes overload", () => {
    const vector = bases.bytes;
    const terms = parseSplitRequirements(vector.paymentRequirements);
    const raw = vector.commitment;
    const fields: SplitCommitment = {
      token: terms.token,
      from: raw.from as `0x${string}`,
      merchant: terms.merchant,
      merchantValue: terms.merchantValue,
      feeReceiver: terms.feeReceiver,
      feeValue: terms.feeValue,
      validAfter: BigInt(raw.validAfter),
      validBefore: BigInt(raw.validBefore),
      intentSalt: raw.intentSalt as Hex,
      chainId: terms.chainId,
      forwarder: terms.forwarder,
    };
    const signature = vector.typedData.signature;

    expect(vector.assetTransferMethod).toBe("eip3009-bytes");
    expect((signature.length - 2) / 2).toBe(65);
    expect(computeSplitNonce(fields)).toBe(vector.nonce);
    const calldata = encodeSplitSettlement(fields, signature, "eip3009-bytes");
    expect(calldata).toBe(vector.settlementCalldata);
    expect(calldata.slice(0, 10)).toBe(
      toFunctionSelector(
        "settle((address,address,address,uint256,address,uint256,uint256,uint256,bytes32),bytes)",
      ),
    );
    expect(calldata).toContain(signature.slice(2));
  });
});

describe("split scheme zero fee recipient vector", () => {
  it("commits to the zero address and encodes it in the settlement call", () => {
    const vector = bases.submitter;
    const terms = parseSplitRequirements(vector.paymentRequirements);
    const raw = vector.commitment;
    const fields: SplitCommitment = {
      token: terms.token,
      from: raw.from as `0x${string}`,
      merchant: terms.merchant,
      merchantValue: terms.merchantValue,
      feeReceiver: terms.feeReceiver,
      feeValue: terms.feeValue,
      validAfter: BigInt(raw.validAfter),
      validBefore: BigInt(raw.validBefore),
      intentSalt: raw.intentSalt as Hex,
      chainId: terms.chainId,
      forwarder: terms.forwarder,
    };

    expect(terms.feeReceiver).toBe(zeroAddress);
    expect(computeSplitNonce(fields)).toBe(vector.nonce);
    expect(vector.nonce).not.toBe(bases.vrs.nonce);
    expect(encodeSplitSettlement(fields, vector.typedData.signature, "eip3009")).toBe(
      vector.settlementCalldata,
    );
  });
});

describe("split scheme invalid vectors", () => {
  it("has a unique name for every case", () => {
    const names = invalid.cases.map(entry => entry.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(invalid.cases)("$name is refused with $invalidReason", async entry => {
    const vector = apply(bases[entry.base], entry.changes);

    const response = await verify(vector, entry.at ?? invalid.evaluation.time, entry.facilitator);

    expect(response.isValid).toBe(false);
    expect(response.invalidReason).toBe(entry.invalidReason);
  });
});
