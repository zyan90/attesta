// Bull event ABIs, pinned. The Bull contracts are NOT verified on an explorer, so nothing here is
// taken from a verified source file. Every signature below is proven, not guessed:
//
//  1. keccak256(signature) equals a PUSH32 topic constant in the deployed bytecode of the pinned
//     contracts (LOCKED.bull.stream / LOCKED.bull.agreement on chain 4663) AND of the superseded ones
//     (LOCKED.bull.previous), read 2026-12-01 UTC: both generations emit identical events.
//  2. Which parameters are indexed comes from the LOGn opcode that consumes that topic in the same
//     bytecode (LOG2 = 1 indexed, ...). This method was checked against real logs for StreamCreated
//     (LOG4), Withdrawn (LOG3) and Cancelled (LOG2) before being used for the others.
//  3. StreamCreated and AgreementCreated also appear verbatim in Bull's SDK
//     (https://www.bull.family/sdk/bull.mjs, sha256 2b6eb705..., 2026-12-01).
//
// Sample logs (chain 4663) confirm the layout of StreamCreated tx 0x37fb3150...37f7 (block 123676710),
// Withdrawn tx 0x86967870...c02a, Cancelled tx 0xc578e1bf...d486, AgreementCreated tx 0x9e2fc9c6...d99d,
// Released tx 0xc610e644...c49d and Refunded tx 0x0b7a4307...7c4b.
// No Paused/Resumed log has ever been emitted on the pinned contract, so their layout rests on (1)+(2).
// Parameter NAMES do not affect decoding; where the meaning is not proven the name says so.
// Not indexed (topic in bytecode, no signature match): 0x0cb7cd0e..., 0x4e45da44... (stream),
// 0x7393c924... (agreement). Streams have no completion event: completion is by time.

export const BullStreamsAbi = [
  {
    type: 'event',
    name: 'StreamCreated', // 0x11329d7d55d43657768c9720255d640f43a18c79f1564b25e33492456fe95cc8
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'payer', type: 'address', indexed: true },
      { name: 'payee', type: 'address', indexed: true },
      { name: 'arbiter', type: 'address', indexed: false },
      { name: 'asset', type: 'address', indexed: false },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'start', type: 'uint64', indexed: false },
      { name: 'end', type: 'uint64', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Paused', // 0x015bfdc20013a1d22bc83b8ec87f9ac8c6feaf9eb110ef1c79b1ab62819ebbb3 (LOG2)
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'unverifiedTimestamp', type: 'uint64', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Resumed', // 0x8ef1f3132864af658a323af09f7c3a288bdd4d7854e8e326e8b908fbc885c5c2 (LOG2)
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'unverifiedTimestamp', type: 'uint64', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Cancelled', // 0x85880e29de5e2bae8d4c8c1ff6f504e15a1ad0b94b8102feb034e4390ce26a75 (LOG2)
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'unverifiedAmountA', type: 'uint256', indexed: false },
      { name: 'unverifiedAmountB', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Withdrawn', // 0xcf7d23a3cbe4e8b36ff82fd1b05b1b17373dc7804b4ebbd6e2356716ef202372 (LOG3)
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'to', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
] as const;

export const BullAgreementsAbi = [
  {
    type: 'event',
    name: 'AgreementCreated', // 0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0 (LOG4)
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'payer', type: 'address', indexed: true },
      { name: 'payee', type: 'address', indexed: true },
      { name: 'asset', type: 'address', indexed: false },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'expiry', type: 'uint64', indexed: false },
      { name: 'termsHash', type: 'bytes32', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Released', // 0x3bfce8de0db7450cc169b94323c210e69a36c6a4a58c9f5d96bec4973adce392 (LOG3)
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'to', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Refunded', // 0x7ca5472b7ea78c2c0141c5a12ee6d170cf4ce8ed06be3d22c8252ddfc7a6a2c4 (LOG3)
    inputs: [
      { name: 'id', type: 'uint256', indexed: true },
      { name: 'to', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
] as const;
