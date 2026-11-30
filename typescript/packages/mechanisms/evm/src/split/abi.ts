/** Fields of the forwarder's `Split` struct: the terms of one payment, in commitment order. */
const splitComponents = [
  { name: "token", type: "address" },
  { name: "from", type: "address" },
  { name: "merchant", type: "address" },
  { name: "merchantValue", type: "uint256" },
  { name: "feeReceiver", type: "address" },
  { name: "feeValue", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "intentSalt", type: "bytes32" },
] as const;

const splitInput = { name: "split", type: "tuple", components: splitComponents } as const;

/**
 * ABI of the split forwarder: both `settle` overloads and the `Settled` event.
 *
 * `settle` takes the payment terms as one struct. Every field is a static type, so the struct is
 * encoded as its nine fields in order, exactly as nine separate arguments would be.
 */
export const splitForwarderAbi = [
  {
    type: "function",
    name: "settle",
    stateMutability: "nonpayable",
    inputs: [
      splitInput,
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "settle",
    stateMutability: "nonpayable",
    inputs: [splitInput, { name: "signature", type: "bytes" }],
    outputs: [],
  },
  {
    type: "event",
    name: "Settled",
    anonymous: false,
    inputs: [
      { name: "token", type: "address", indexed: true },
      { name: "merchant", type: "address", indexed: true },
      { name: "feeReceiver", type: "address", indexed: true },
      { name: "from", type: "address", indexed: false },
      { name: "nonce", type: "bytes32", indexed: false },
      { name: "merchantValue", type: "uint256", indexed: false },
      { name: "feeValue", type: "uint256", indexed: false },
    ],
  },
] as const;

/** The ERC-3009 event a token emits when it consumes an authorization. */
export const authorizationUsedEventAbi = [
  {
    type: "event",
    name: "AuthorizationUsed",
    anonymous: false,
    inputs: [
      { name: "authorizer", type: "address", indexed: true },
      { name: "nonce", type: "bytes32", indexed: true },
    ],
  },
] as const;
