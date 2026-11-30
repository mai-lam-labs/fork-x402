/** Scheme identifier carried in `PaymentRequirements.scheme`. */
export const SPLIT_SCHEME = "split";

/**
 * The forwarder reference implementation, as built by this repository. It is deployed through the
 * deterministic deployment proxy, so its address is the same on every chain that carries the
 * proxy. Provisional until the scheme is finalized.
 */
export const SPLIT_FORWARDER_ADDRESS = "0x9Bb85A0bD4f3a6662ffC9CBBf16d57b3F293DC04" as const;

/**
 * keccak256 of the reference forwarder's runtime code. A facilitator compares the code at the
 * forwarder address with this hash before it advertises or uses a network.
 */
export const SPLIT_FORWARDER_RUNTIME_CODE_HASH =
  "0xc3887501072fae957977447590d88413d600b86d1c5fd9d4147352eef98b1a90" as const;

/**
 * The forwarders this implementation trusts and supports. A requirement naming an address is not
 * a reason to trust it, so `extra.forwarder` must name one of these.
 */
export const SPLIT_FORWARDER_ADDRESSES: readonly `0x${string}`[] = [SPLIT_FORWARDER_ADDRESS];

/** Asset transfer methods a requirement may select. */
export const SPLIT_ASSET_TRANSFER_METHODS = ["eip3009", "eip3009-bytes"] as const;

/** EIP-712 domain name of the commitment. Fixed by the scheme, the same for every forwarder. */
export const SPLIT_COMMITMENT_DOMAIN_NAME = "ERC3009ForwarderSplit";

/** EIP-712 domain version of the commitment. */
export const SPLIT_COMMITMENT_DOMAIN_VERSION = "1";

/**
 * EIP-712 type of the commitment: the forwarder's `Split` struct. The authorization nonce is the
 * EIP-712 hash of a `Split` under the commitment domain.
 */
export const splitTypes = {
  Split: [
    { name: "asset", type: "address" },
    { name: "from", type: "address" },
    { name: "payTo", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "feeRecipient", type: "address" },
    { name: "feeAmount", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "intentSalt", type: "bytes32" },
  ],
} as const;

/** EIP-712 type of the ERC-3009 authorization the client signs. */
export const receiveWithAuthorizationTypes = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;
