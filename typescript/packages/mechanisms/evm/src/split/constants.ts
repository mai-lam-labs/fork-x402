/** Scheme identifier carried in `PaymentRequirements.scheme`. */
export const SPLIT_SCHEME = "split";

/**
 * The forwarder reference implementation, as built by this repository. It is deployed through the
 * deterministic deployment proxy, so its address is the same on every chain that carries the
 * proxy. Provisional until the scheme is finalized.
 */
export const SPLIT_FORWARDER_ADDRESS = "0x8C3a926407dE14E179b435B4C07e8f4f8c064Bf5" as const;

/**
 * keccak256 of the reference forwarder's runtime code. A facilitator compares the code at the
 * forwarder address with this hash before it advertises or uses a network.
 */
export const SPLIT_FORWARDER_RUNTIME_CODE_HASH =
  "0x0dfe566a1957c1b60ea9da8d852f6385183be9fe1ab3f7db78f503b7248cbd0d" as const;

/**
 * The forwarders this implementation trusts and supports. A requirement naming an address is not
 * a reason to trust it, so `extra.forwarder` must name one of these.
 */
export const SPLIT_FORWARDER_ADDRESSES: readonly `0x${string}`[] = [SPLIT_FORWARDER_ADDRESS];

/** Asset transfer methods a requirement may select. */
export const SPLIT_ASSET_TRANSFER_METHODS = ["eip3009", "eip3009-bytes"] as const;

/** ERC-712 type of the ERC-3009 authorization the client signs. */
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
