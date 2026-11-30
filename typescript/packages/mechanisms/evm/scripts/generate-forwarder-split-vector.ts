import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { PaymentRequirements } from "@x402/core/types";
import { getAddress, hashTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  SPLIT_FORWARDER_ADDRESS,
  computeSplitNonce,
  encodeSplitSettlement,
  parseSplitRequirements,
  receiveWithAuthorizationTypes,
  type SplitCommitment,
  type SplitAssetTransferMethod,
} from "../src/split";

const VECTOR_DIRECTORY = "../../../../../../vectors";
const VRS_FILE = "erc3009-forwarder-split.json";
const BYTES_FILE = "erc3009-forwarder-split.bytes.json";
const SUBMITTER_FILE = "erc3009-forwarder-split.submitter.json";
const INVALID_FILE = "erc3009-forwarder-split.invalid.json";

const PRIVATE_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as const;
const OTHER_PRIVATE_KEY =
  "0x00000000000000000000000000000000000000000000000000000000000b0b00" as const;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const MERCHANT = "0x2222222222222222222222222222222222222222";
const FEE_RECIPIENT = "0x3333333333333333333333333333333333333333";
const OTHER_ADDRESS = "0x4444444444444444444444444444444444444444";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
/** A contract wallet. Its signature is whatever bytes it has approved, not an ECDSA signature. */
const CONTRACT_WALLET = getAddress("0x1271127112711271127112711271127112711271");
const OPAQUE_SIGNATURE = `0x${"ab".repeat(65)}` as const;
/** 2^256: one more than the largest uint256, and still 78 decimal digits. */
const UINT256_OVERFLOW = (1n << 256n).toString();
/** The fee the valid vectors pay, and the schedule a facilitator that accepts them publishes. */
const FEE_AMOUNT = "10000";
const SCHEDULE = { flatFee: FEE_AMOUNT };

const VALID_AFTER = 1_700_000_000n;
const VALID_BEFORE = 1_700_003_600n;
const INTENT_SALT = "0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20" as const;

type Signer = (typedData: {
  domain: Record<string, unknown>;
  message: Record<string, unknown>;
}) => Promise<Hex>;

/**
 * Builds one valid vector: a wire requirement and every value derived from it.
 *
 * @param assetTransferMethod - The method the requirement selects
 * @param from - The payer
 * @param sign - Produces the payload's signature for the typed data
 * @param extra - Vector fields that describe how the signature was made
 * @param feeRecipient - The fee recipient the requirement names
 * @returns The vector object
 */
async function buildVector(
  assetTransferMethod: SplitAssetTransferMethod,
  from: `0x${string}`,
  sign: Signer,
  extra: Record<string, unknown>,
  feeRecipient: string = FEE_RECIPIENT,
) {
  const paymentRequirements: PaymentRequirements = {
    scheme: "split",
    network: "eip155:8453",
    amount: "5010000",
    asset: USDC,
    payTo: MERCHANT,
    maxTimeoutSeconds: 3600,
    extra: {
      name: "USD Coin",
      version: "2",
      feeRecipient,
      feeAmount: FEE_AMOUNT,
      assetTransferMethod,
      forwarder: getAddress(SPLIT_FORWARDER_ADDRESS),
    },
  };
  const terms = parseSplitRequirements(paymentRequirements);
  const fields: SplitCommitment = {
    token: terms.token,
    from,
    merchant: terms.merchant,
    merchantValue: terms.merchantValue,
    feeReceiver: terms.feeReceiver,
    feeValue: terms.feeValue,
    validAfter: VALID_AFTER,
    validBefore: VALID_BEFORE,
    intentSalt: INTENT_SALT,
    chainId: terms.chainId,
    forwarder: terms.forwarder,
  };
  const nonce = computeSplitNonce(fields);
  const authorization = {
    from: fields.from,
    to: fields.forwarder,
    value: fields.merchantValue + fields.feeValue,
    validAfter: fields.validAfter,
    validBefore: fields.validBefore,
    nonce,
  };
  const domain = {
    name: terms.name,
    version: terms.version,
    chainId: Number(fields.chainId),
    verifyingContract: fields.token,
  } as const;
  const signature = await sign({ domain, message: authorization });
  const wireAuthorization = {
    ...authorization,
    value: authorization.value.toString(),
    validAfter: authorization.validAfter.toString(),
    validBefore: authorization.validBefore.toString(),
  };

  return {
    scheme: "split",
    canonicalDeployment: false,
    deploymentStatus: "provisional",
    ...extra,
    paymentRequirements,
    commitment: {
      token: fields.token,
      from: fields.from,
      merchant: fields.merchant,
      merchantValue: fields.merchantValue.toString(),
      feeReceiver: fields.feeReceiver,
      feeValue: fields.feeValue.toString(),
      validAfter: fields.validAfter.toString(),
      validBefore: fields.validBefore.toString(),
      intentSalt: fields.intentSalt,
      chainId: fields.chainId.toString(),
      forwarder: fields.forwarder,
    },
    nonce,
    typedData: {
      domain,
      primaryType: "ReceiveWithAuthorization",
      message: wireAuthorization,
      digest: hashTypedData({
        domain,
        types: receiveWithAuthorizationTypes,
        primaryType: "ReceiveWithAuthorization",
        message: authorization,
      }),
      signature,
    },
    assetTransferMethod,
    settlementCalldata: encodeSplitSettlement(fields, signature, assetTransferMethod),
    paymentPayload: {
      x402Version: 2,
      accepted: paymentRequirements,
      payload: {
        authorization: { ...wireAuthorization, intentSalt: fields.intentSalt },
        signature,
      },
    },
  };
}

type Change = { path: string[]; value: unknown } | { path: string[]; remove: true };
type InvalidCase = {
  name: string;
  base: "vrs" | "bytes" | "submitter";
  changes: Change[];
  at?: string;
  facilitator?: Record<string, unknown>;
  invalidReason: string;
};

const requirement = (...path: string[]) => ["paymentRequirements", ...path];
const accepted = (...path: string[]) => ["paymentPayload", "accepted", ...path];
const authorization = (field: string) => ["paymentPayload", "payload", "authorization", field];
const SIGNATURE = ["paymentPayload", "payload", "signature"];

/**
 * Builds the invalid vector: single changes to a valid vector and the reason each is refused.
 *
 * @param vrs - The valid `vrs` vector, whose typed data the alternative signatures cover
 * @returns The invalid vector object
 */
async function buildInvalidVector(vrs: Awaited<ReturnType<typeof buildVector>>) {
  const message = {
    from: vrs.commitment.from,
    to: vrs.commitment.forwarder,
    value: BigInt(vrs.typedData.message.value),
    validAfter: VALID_AFTER,
    validBefore: VALID_BEFORE,
    nonce: vrs.nonce,
  };
  const { domain } = vrs.typedData;
  const otherSigner = await privateKeyToAccount(OTHER_PRIVATE_KEY).signTypedData({
    domain,
    types: receiveWithAuthorizationTypes,
    primaryType: "ReceiveWithAuthorization",
    message,
  });
  // What a client that does not implement the scheme would sign: a plain transfer authorization.
  const transferType = await privateKeyToAccount(PRIVATE_KEY).signTypedData({
    domain,
    types: { TransferWithAuthorization: receiveWithAuthorizationTypes.ReceiveWithAuthorization },
    primaryType: "TransferWithAuthorization",
    message,
  });
  const set = (path: string[], value: unknown): Change => ({ path, value });
  const remove = (path: string[]): Change => ({ path, remove: true });
  const both = (field: string, value: unknown) => [
    set(requirement(field), value),
    set(accepted(field), value),
  ];

  const cases: InvalidCase[] = [
    // Rule 1: scheme, network and asset agree.
    {
      name: "requirement-scheme-exact",
      base: "vrs",
      changes: [set(requirement("scheme"), "exact")],
      invalidReason: "invalid_split_evm_scheme",
    },
    {
      name: "accepted-scheme-exact",
      base: "vrs",
      changes: [set(accepted("scheme"), "exact")],
      invalidReason: "invalid_split_evm_scheme",
    },
    {
      name: "accepted-other-network",
      base: "vrs",
      changes: [set(accepted("network"), "eip155:1")],
      invalidReason: "invalid_split_evm_network_mismatch",
    },
    {
      name: "accepted-other-asset",
      base: "vrs",
      changes: [set(accepted("asset"), OTHER_ADDRESS)],
      invalidReason: "invalid_split_evm_network_mismatch",
    },
    // Rule 2: payload shape.
    {
      name: "payload-missing-intent-salt",
      base: "vrs",
      changes: [remove(authorization("intentSalt"))],
      invalidReason: "invalid_split_evm_payload_format",
    },
    {
      name: "payload-missing-signature",
      base: "vrs",
      changes: [remove(SIGNATURE)],
      invalidReason: "invalid_split_evm_payload_format",
    },
    {
      name: "payload-malformed-nonce",
      base: "vrs",
      changes: [set(authorization("nonce"), "0x1234")],
      invalidReason: "invalid_split_evm_payload_format",
    },
    {
      name: "payload-hexadecimal-value",
      base: "vrs",
      changes: [set(authorization("value"), "0x4c7230")],
      invalidReason: "invalid_split_evm_payload_format",
    },
    {
      name: "payload-valid-before-exceeds-uint256",
      base: "vrs",
      changes: [set(authorization("validBefore"), UINT256_OVERFLOW)],
      invalidReason: "invalid_split_evm_payload_format",
    },
    {
      name: "payload-valid-after-exceeds-uint256",
      base: "vrs",
      changes: [set(authorization("validAfter"), UINT256_OVERFLOW)],
      invalidReason: "invalid_split_evm_payload_format",
    },
    // Rule 3: the requirement's extra fields.
    {
      name: "extra-missing-fee-amount",
      base: "vrs",
      changes: [remove(requirement("extra", "feeAmount"))],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-fee-equals-amount",
      base: "vrs",
      changes: [set(requirement("extra", "feeAmount"), "5010000")],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-hexadecimal-fee",
      base: "vrs",
      changes: [set(requirement("extra", "feeAmount"), "0x2710")],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-missing-asset-transfer-method",
      base: "vrs",
      changes: [remove(requirement("extra", "assetTransferMethod"))],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-unknown-asset-transfer-method",
      base: "vrs",
      changes: [set(requirement("extra", "assetTransferMethod"), "raw")],
      invalidReason: "invalid_split_evm_unsupported_asset_transfer_method",
    },
    {
      name: "extra-missing-fee-recipient",
      base: "vrs",
      changes: [remove(requirement("extra", "feeRecipient"))],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-malformed-fee-recipient",
      base: "vrs",
      changes: [set(requirement("extra", "feeRecipient"), "0x1234")],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-missing-token-name",
      base: "vrs",
      changes: [remove(requirement("extra", "name"))],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-missing-forwarder",
      base: "vrs",
      changes: [remove(requirement("extra", "forwarder"))],
      invalidReason: "invalid_split_evm_extra",
    },
    {
      name: "extra-unsupported-forwarder",
      base: "vrs",
      changes: [set(requirement("extra", "forwarder"), OTHER_ADDRESS)],
      invalidReason: "invalid_split_evm_forwarder",
    },
    {
      name: "network-not-eip155",
      base: "vrs",
      changes: both("network", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"),
      invalidReason: "invalid_network",
    },
    {
      name: "method-not-listed-for-asset",
      base: "bytes",
      changes: [],
      facilitator: { assets: { "eip155:8453": { [USDC]: { eip3009: SCHEDULE } } } },
      invalidReason: "invalid_split_evm_unsupported_asset_transfer_method",
    },
    {
      name: "asset-not-listed",
      base: "vrs",
      changes: [],
      facilitator: { assets: { "eip155:8453": {} } },
      invalidReason: "invalid_split_evm_unsupported_asset_transfer_method",
    },
    // Rule 6: the merchant, the payer and the asset are set.
    {
      name: "pay-to-zero",
      base: "vrs",
      changes: [set(requirement("payTo"), ZERO_ADDRESS)],
      invalidReason: "invalid_split_evm_recipients",
    },
    {
      name: "asset-zero",
      base: "vrs",
      changes: both("asset", ZERO_ADDRESS),
      invalidReason: "invalid_split_evm_recipients",
    },
    {
      name: "payer-zero",
      base: "vrs",
      changes: [set(authorization("from"), ZERO_ADDRESS)],
      invalidReason: "invalid_split_evm_recipients",
    },
    // Rule 5: the authorization pays the forwarder.
    {
      name: "authorization-to-merchant",
      base: "vrs",
      changes: [set(authorization("to"), MERCHANT)],
      invalidReason: "invalid_split_evm_recipient_mismatch",
    },
    // Rule 7: the authorization is for exactly the total.
    {
      name: "authorization-value-differs",
      base: "vrs",
      changes: [set(authorization("value"), "5010001")],
      invalidReason: "invalid_split_evm_amount_mismatch",
    },
    // Rule 8: the salt is a bytes32. Every bytes32 value is valid, so a zero salt is only a
    // different commitment.
    {
      name: "intent-salt-not-bytes32",
      base: "vrs",
      changes: [set(authorization("intentSalt"), "0x1234")],
      invalidReason: "invalid_split_evm_intent_salt",
    },
    // Rule 9: every committed field.
    {
      name: "committed-token",
      base: "vrs",
      changes: both("asset", OTHER_ADDRESS),
      // The facilitator lists the other token, so the payment reaches the commitment check.
      facilitator: {
        assets: {
          "eip155:8453": { [USDC]: { eip3009: SCHEDULE }, [OTHER_ADDRESS]: { eip3009: SCHEDULE } },
        },
      },
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-payer",
      base: "vrs",
      changes: [set(authorization("from"), OTHER_ADDRESS)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-merchant",
      base: "vrs",
      changes: [set(requirement("payTo"), OTHER_ADDRESS)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-merchant-amount",
      base: "vrs",
      changes: [set(requirement("amount"), "5010001"), set(authorization("value"), "5010001")],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-fee-recipient",
      base: "vrs",
      changes: [set(requirement("extra", "feeRecipient"), OTHER_ADDRESS)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-fee-recipient-zero",
      base: "vrs",
      changes: [set(requirement("extra", "feeRecipient"), ZERO_ADDRESS)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-fee-recipient-is-merchant",
      base: "vrs",
      changes: [set(requirement("extra", "feeRecipient"), MERCHANT)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-fee-amount",
      base: "vrs",
      changes: [set(requirement("extra", "feeAmount"), "10001")],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-valid-after",
      base: "vrs",
      changes: [set(authorization("validAfter"), "1700000001")],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-valid-before",
      base: "vrs",
      changes: [set(authorization("validBefore"), "1700003601")],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-intent-salt-zero",
      base: "vrs",
      changes: [set(authorization("intentSalt"), `0x${"00".repeat(32)}`)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-intent-salt",
      base: "vrs",
      changes: [set(authorization("intentSalt"), `0x${"ff".repeat(32)}`)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "committed-chain",
      base: "vrs",
      changes: both("network", "eip155:1"),
      // The facilitator lists the token on the other chain too.
      facilitator: {
        assets: {
          "eip155:8453": { [USDC]: { eip3009: SCHEDULE } },
          "eip155:1": { [USDC]: { eip3009: SCHEDULE } },
        },
      },
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    {
      name: "nonce-not-the-commitment",
      base: "vrs",
      changes: [set(authorization("nonce"), `0x${"11".repeat(32)}`)],
      invalidReason: "invalid_split_evm_nonce_mismatch",
    },
    // Rule 10: the shape of the signature. The two cases signed by the wrong key or over the
    // wrong type are refused by this implementation's optional off-chain recovery; a verifier
    // without one refuses them when it simulates the settlement (rule 14).
    {
      name: "signature-from-another-key",
      base: "vrs",
      changes: [set(SIGNATURE, otherSigner)],
      invalidReason: "invalid_split_evm_signature",
    },
    {
      name: "signature-is-a-transfer-authorization",
      base: "vrs",
      changes: [set(SIGNATURE, transferType)],
      invalidReason: "invalid_split_evm_signature",
    },
    {
      name: "signature-not-hex",
      base: "vrs",
      changes: [set(SIGNATURE, "not-a-signature")],
      invalidReason: "invalid_split_evm_signature",
    },
    {
      name: "signature-66-bytes-under-vrs",
      base: "vrs",
      changes: [set(SIGNATURE, `${vrs.typedData.signature}00`)],
      invalidReason: "invalid_split_evm_signature",
    },
    {
      name: "signature-opaque-65-bytes-under-vrs",
      base: "vrs",
      changes: [set(SIGNATURE, OPAQUE_SIGNATURE)],
      invalidReason: "invalid_split_evm_signature",
    },
    {
      name: "signature-empty",
      base: "bytes",
      changes: [set(SIGNATURE, "0x")],
      invalidReason: "invalid_split_evm_signature",
    },
    // Rule 11: the validity window.
    {
      name: "not-yet-valid",
      base: "vrs",
      changes: [],
      at: VALID_AFTER.toString(),
      invalidReason: "invalid_split_evm_valid_after",
    },
    {
      name: "expired",
      base: "vrs",
      changes: [],
      at: VALID_BEFORE.toString(),
      invalidReason: "invalid_split_evm_valid_before",
    },
    // Rule 13: the fee policy.
    {
      name: "fee-recipient-is-not-the-facilitator",
      base: "vrs",
      changes: [],
      facilitator: { feeRecipient: OTHER_ADDRESS },
      invalidReason: "invalid_split_evm_fee_not_accepted",
    },
    {
      name: "fee-recipient-named-but-facilitator-is-paid-as-submitter",
      base: "vrs",
      changes: [],
      facilitator: { feeRecipient: ZERO_ADDRESS },
      invalidReason: "invalid_split_evm_fee_not_accepted",
    },
    {
      name: "fee-recipient-zero-but-facilitator-names-an-address",
      base: "submitter",
      changes: [],
      invalidReason: "invalid_split_evm_fee_not_accepted",
    },
    {
      name: "fee-below-the-facilitator-schedule",
      base: "vrs",
      changes: [],
      facilitator: { assets: { "eip155:8453": { [USDC]: { eip3009: { flatFee: "10001" } } } } },
      invalidReason: "invalid_split_evm_fee_not_accepted",
    },
  ];

  return {
    description:
      "Payments a split facilitator must refuse. Each case is a valid vector with the listed changes applied.",
    scheme: "split",
    bases: { vrs: VRS_FILE, bytes: BYTES_FILE, submitter: SUBMITTER_FILE },
    howToApply:
      "Load the base vector, then for each change set or remove the value at `path` (a list of object keys from the vector's root). Verify the resulting `paymentPayload` against the resulting `paymentRequirements`.",
    evaluation: {
      time: (VALID_AFTER + 100n).toString(),
      facilitator: {
        feeRecipient: FEE_RECIPIENT,
        assets: { "eip155:8453": { [USDC]: { eip3009: SCHEDULE, "eip3009-bytes": SCHEDULE } } },
      },
      validVectors:
        "Each base vector is accepted unchanged by a facilitator whose fee recipient is the one that vector names. The submitter vector names the zero address, so it is accepted by a facilitator that is paid as whoever submits the settlement.",
      chainState:
        "The forwarder holds the expected code, the asset has code, the authorization is unused and the payer's balance covers the total. Rules that depend on other chain state are not covered by these cases.",
      ruleOrder:
        "`invalidReason` is the first rule that fails when the verification rules of the specification that need neither the clock nor the chain are checked in order, followed by rules 11 and 13. The facilitator accepts a fee that is at least what its schedule suggests. A case's `at` field replaces the default time, and the fields of its `facilitator` replace the same fields of the default facilitator.",
    },
    cases,
  };
}

/**
 * Generates, or with `--check` verifies, the language-neutral vectors for the `split` scheme:
 * a valid `vrs` vector, a valid `bytes` vector, a valid vector with a zero fee recipient, and a
 * set of invalid cases.
 */
async function main(): Promise<void> {
  const root = resolve(process.cwd(), "../../../../../..");
  const check = process.argv.includes("--check");
  const deployment = JSON.parse(
    await readFile(resolve(root, "deployments/erc3009-forwarder-split.json"), "utf8"),
  ) as { deployment: { address: `0x${string}` } };

  const account = privateKeyToAccount(PRIVATE_KEY);
  const vrs = await buildVector(
    "eip3009",
    account.address,
    ({ domain, message }) =>
      account.signTypedData({
        domain,
        types: receiveWithAuthorizationTypes,
        primaryType: "ReceiveWithAuthorization",
        message,
      } as never),
    {
      description:
        "Reference vector for the split scheme with an EOA payer and a v, r, s signature, using the provisional forwarder address.",
      privateKey: PRIVATE_KEY,
    },
  );
  if (vrs.commitment.forwarder !== getAddress(deployment.deployment.address)) {
    throw new Error("the SDK's forwarder address differs from deployments/; run make deployment");
  }
  const bytes = await buildVector("eip3009-bytes", CONTRACT_WALLET, async () => OPAQUE_SIGNATURE, {
    description:
      "Reference vector for the split scheme with a contract-wallet payer and the eip3009-bytes asset transfer method. The signature is 65 opaque bytes that are not an ECDSA signature: it is valid only if the payer's wallet accepts it for the digest, and its length must not select the v, r, s overload.",
  });
  const submitter = await buildVector(
    "eip3009",
    account.address,
    ({ domain, message }) =>
      account.signTypedData({
        domain,
        types: receiveWithAuthorizationTypes,
        primaryType: "ReceiveWithAuthorization",
        message,
      } as never),
    {
      description:
        "Reference vector for the split scheme with a zero fee recipient: the payer commits to the zero address, and the forwarder pays the fee to whoever calls settle. The commitment and the settlement calldata contain the zero address.",
      privateKey: PRIVATE_KEY,
    },
    ZERO_ADDRESS,
  );
  const invalid = await buildInvalidVector(vrs);

  const outputs: [string, unknown][] = [
    [VRS_FILE, vrs],
    [BYTES_FILE, bytes],
    [SUBMITTER_FILE, submitter],
    [INVALID_FILE, invalid],
  ];
  for (const [file, vector] of outputs) {
    const output = resolve(VECTOR_DIRECTORY, file);
    const rendered = `${JSON.stringify(vector, null, 2)}\n`;
    if (check) {
      const existing = await readFile(output, "utf8").catch(() => "");
      if (existing !== rendered) throw new Error(`${output} is stale; run make vectors`);
    } else {
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, rendered);
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
