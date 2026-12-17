import { getAddress, isAddress } from "viem";
import { SPLIT_ASSET_TRANSFER_METHODS } from "./constants";
import type { SplitAssetTransferMethod } from "./types";

const UINT256_MAX = (1n << 256n) - 1n;
const UINT256_DECIMAL = /^(?:0|[1-9][0-9]{0,77})$/;

/**
 * A suggested fee schedule, as a facilitator publishes it in `/supported` for one asset and one
 * asset transfer method. The field names follow the fee-disclosure proposal in x402 issue #1016.
 */
export type SplitFeeSchedule = {
  /** A fixed fee in base units of the asset, as a decimal string. Absent means "0". */
  flatFee?: string;
  /** A fee in hundredths of a percent of the price. Absent means 0. */
  bps?: number;
  /** The least the fee can be, in base units of the asset. Absent means "0". */
  minFee?: string;
  /** The most the fee can be, in base units of the asset. Absent means no limit. */
  maxFee?: string;
};

/** The schedules a facilitator publishes for one network: token address, then method. */
export type SplitAssetSchedules = Record<
  string,
  Partial<Record<SplitAssetTransferMethod, SplitFeeSchedule>>
>;

/**
 * Reads one amount of a schedule.
 *
 * @param value - The wire value
 * @param field - Field name used in the error message
 * @returns The amount, or undefined when the field is absent
 */
function scheduleAmount(value: unknown, field: string): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !UINT256_DECIMAL.test(value) || BigInt(value) > UINT256_MAX) {
    throw new Error(`split fee schedule ${field} must be a uint256 decimal string`);
  }
  return BigInt(value);
}

/**
 * Computes the fee a schedule suggests for a price.
 *
 * The price is what `payTo` is to receive. The result is
 * `min(maxFee, max(minFee, flatFee + ceil(price * bps / 10000)))`, in exact integer arithmetic.
 *
 * @param schedule - The schedule for the asset and asset transfer method
 * @param price - What the merchant receives, in base units of the asset
 * @returns The suggested fee in base units of the asset
 */
export function suggestedSplitFee(schedule: SplitFeeSchedule, price: bigint): bigint {
  const flatFee = scheduleAmount(schedule.flatFee, "flatFee") ?? 0n;
  const minFee = scheduleAmount(schedule.minFee, "minFee") ?? 0n;
  const maxFee = scheduleAmount(schedule.maxFee, "maxFee");
  const bps = schedule.bps ?? 0;
  if (!Number.isSafeInteger(bps) || bps < 0) {
    throw new Error("split fee schedule bps must be a non-negative integer");
  }

  const proportional = (price * BigInt(bps) + 9999n) / 10000n;
  let fee = flatFee + proportional;
  if (fee < minFee) fee = minFee;
  if (maxFee !== undefined && fee > maxFee) fee = maxFee;
  return fee;
}

/**
 * Finds the schedule a facilitator publishes for an asset and a asset transfer method.
 *
 * Keys of `assets` are token addresses compared without regard to case. An asset or a method that
 * is not listed is not supported, and this returns undefined for it.
 *
 * @param assets - `extra.assets` of the facilitator's `/supported` entry
 * @param asset - The token address
 * @param assetTransferMethod - The asset transfer method
 * @returns The schedule, or undefined when the asset or the method is not listed
 */
export function findSplitFeeSchedule(
  assets: unknown,
  asset: string,
  assetTransferMethod: SplitAssetTransferMethod,
): SplitFeeSchedule | undefined {
  if (assets === undefined || assets === null) return undefined;
  if (typeof assets !== "object" || Array.isArray(assets)) {
    throw new Error("split extra.assets must be an object keyed by token address");
  }
  const wanted = getAddress(asset);
  let methods: unknown;
  let found = false;
  for (const [key, value] of Object.entries(assets as Record<string, unknown>)) {
    if (!isAddress(key, { strict: false })) {
      throw new Error(`split extra.assets key ${key} is not an address`);
    }
    if (getAddress(key) !== wanted) continue;
    if (found) throw new Error(`split extra.assets lists ${wanted} more than once`);
    found = true;
    methods = value;
  }
  if (!found) return undefined;
  if (typeof methods !== "object" || methods === null || Array.isArray(methods)) {
    throw new Error(`split extra.assets entry for ${wanted} must be an object`);
  }
  if (!SPLIT_ASSET_TRANSFER_METHODS.includes(assetTransferMethod)) return undefined;
  const schedule = (methods as Record<string, unknown>)[assetTransferMethod];
  if (schedule === undefined) return undefined;
  if (typeof schedule !== "object" || schedule === null || Array.isArray(schedule)) {
    throw new Error(`split fee schedule for ${wanted} ${assetTransferMethod} must be an object`);
  }
  // Fail on a malformed schedule here instead of when a fee is computed from it.
  suggestedSplitFee(schedule as SplitFeeSchedule, 0n);
  return schedule as SplitFeeSchedule;
}
