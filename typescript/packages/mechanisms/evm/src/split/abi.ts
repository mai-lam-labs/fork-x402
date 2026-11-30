import { splitTypes } from "./constants";

/**
 * The forwarder's `Split` struct: the terms of one payment. Its ABI components are the fields of
 * the EIP-712 `Split` type, in the same order.
 */
const splitInput = { name: "split", type: "tuple", components: splitTypes.Split } as const;

/**
 * The error the reference forwarder reverts with when the token reports the authorization as
 * already used or canceled.
 */
export const authorizationUsedOrCanceledErrorAbi = {
  type: "error",
  name: "AuthorizationUsedOrCanceled",
  inputs: [],
} as const;

/**
 * ABI of the split forwarder: both `settle` overloads, the `Settled` event, and the error the
 * reference forwarder reverts with for an authorization already used or canceled.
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
      { name: "asset", type: "address", indexed: true },
      { name: "payTo", type: "address", indexed: true },
      { name: "feeRecipient", type: "address", indexed: true },
      { name: "from", type: "address", indexed: false },
      { name: "nonce", type: "bytes32", indexed: false },
      { name: "amount", type: "uint256", indexed: false },
      { name: "feeAmount", type: "uint256", indexed: false },
    ],
  },
  authorizationUsedOrCanceledErrorAbi,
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
