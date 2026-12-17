import { describe, expect, it } from "vitest";
import { findSplitFeeSchedule, suggestedSplitFee } from "../../../src/split";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER = "0x4444444444444444444444444444444444444444";

describe("split suggested fee", () => {
  it.each([
    ["an empty schedule suggests no fee", {}, 100_000n, 0n],
    ["a flat fee does not depend on the price", { flatFee: "10000" }, 1n, 10_000n],
    ["basis points are taken of the price", { bps: 25 }, 100_000n, 250n],
    ["a fraction of a base unit rounds up", { bps: 25 }, 100_001n, 251n],
    ["one base unit at one basis point rounds up to one", { bps: 1 }, 1n, 1n],
    ["the flat fee and the proportional fee add", { flatFee: "100", bps: 25 }, 100_000n, 350n],
    ["the minimum applies when the fee is lower", { bps: 25, minFee: "500" }, 100_000n, 500n],
    [
      "the minimum does not apply when the fee is higher",
      { bps: 25, minFee: "100" },
      100_000n,
      250n,
    ],
    ["the maximum applies when the fee is higher", { bps: 25, maxFee: "200" }, 100_000n, 200n],
    [
      "the maximum does not apply when the fee is lower",
      { bps: 25, maxFee: "300" },
      100_000n,
      250n,
    ],
    ["the maximum is applied after the minimum", { minFee: "500", maxFee: "200" }, 100_000n, 200n],
    ["a zero maximum means no fee", { flatFee: "10000", maxFee: "0" }, 100_000n, 0n],
  ])("%s", (_name, schedule, price, fee) => {
    expect(suggestedSplitFee(schedule, price)).toBe(fee);
  });

  it("is exact for amounts beyond what a floating-point number holds", () => {
    const price = 10n ** 30n + 1n;

    expect(suggestedSplitFee({ bps: 1 }, price)).toBe(10n ** 26n + 1n);
  });

  it.each([
    ["a negative bps", { bps: -1 }, /bps/],
    ["a fractional bps", { bps: 2.5 }, /bps/],
    ["a bps given as a string", { bps: "25" as unknown as number }, /bps/],
    ["a hexadecimal flat fee", { flatFee: "0x10" }, /flatFee/],
    ["a numeric flat fee", { flatFee: 10 as unknown as string }, /flatFee/],
    ["a negative minimum", { minFee: "-1" }, /minFee/],
    ["a maximum beyond uint256", { maxFee: (1n << 256n).toString() }, /maxFee/],
  ])("refuses %s", (_name, schedule, message) => {
    expect(() => suggestedSplitFee(schedule, 100_000n)).toThrow(message);
  });
});

describe("split fee schedule lookup", () => {
  const assets = {
    [USDC]: { eip3009: { flatFee: "10000" }, "eip3009-bytes": { flatFee: "25000" } },
  };

  it("finds the schedule of a listed asset and format", () => {
    expect(findSplitFeeSchedule(assets, USDC, "eip3009")).toEqual({ flatFee: "10000" });
    expect(findSplitFeeSchedule(assets, USDC, "eip3009-bytes")).toEqual({ flatFee: "25000" });
  });

  it("compares token addresses without regard to case", () => {
    expect(findSplitFeeSchedule(assets, USDC.toLowerCase(), "eip3009")).toEqual({
      flatFee: "10000",
    });
    expect(findSplitFeeSchedule({ [USDC.toLowerCase()]: assets[USDC] }, USDC, "eip3009")).toEqual({
      flatFee: "10000",
    });
  });

  it("treats an asset or a format that is not listed as not supported", () => {
    expect(findSplitFeeSchedule(undefined, USDC, "eip3009")).toBeUndefined();
    expect(findSplitFeeSchedule({}, USDC, "eip3009")).toBeUndefined();
    expect(findSplitFeeSchedule(assets, OTHER, "eip3009")).toBeUndefined();
    expect(
      findSplitFeeSchedule({ [USDC]: { eip3009: {} } }, USDC, "eip3009-bytes"),
    ).toBeUndefined();
  });

  it("reads an empty schedule as a listed format with no fee", () => {
    const schedule = findSplitFeeSchedule({ [USDC]: { eip3009: {} } }, USDC, "eip3009");

    expect(schedule).toEqual({});
    expect(suggestedSplitFee(schedule!, 100_000n)).toBe(0n);
  });

  it.each([
    [
      "the same address listed twice",
      { [USDC]: assets[USDC], [USDC.toLowerCase()]: assets[USDC] },
      /more than once/,
    ],
    ["a key that is not an address", { usdc: assets[USDC] }, /not an address/],
    ["an asset entry that is not an object", { [USDC]: "eip3009" }, /must be an object/],
    ["a schedule that is not an object", { [USDC]: { eip3009: "10000" } }, /must be an object/],
    ["a malformed schedule", { [USDC]: { eip3009: { bps: -1 } } }, /bps/],
    ["a list in place of the table", [assets], /keyed by token address/],
  ])("refuses %s", (_name, table, message) => {
    expect(() => findSplitFeeSchedule(table, USDC, "eip3009")).toThrow(message);
  });
});
