# Signing keys: Turnkey (primary) and AWS KMS (alternate)

All times are UTC. Two Attesta wallets sign transactions in live mode. Neither ever holds customer funds.

| Role | Setting | Signs | Must never be |
|---|---|---|---|
| Executor (stream arbiter) | `EXECUTOR_SIGNER` | `pause(id)` / `resume(id)` on the pinned Timotheia Streams contract, value 0; empty 0-value self-transfers that fill a nonce gap after a crash | the treasury, a verifier seat, the facilitator |
| x402 facilitator (gas only) | `X402_FACILITATOR_SIGNER` | `settle` on the x402 Permit2 proxy `0x402085c248EeA27D92E8b30b2C58ed07f9E20001`, value 0 | the executor, the treasury |

The keys live in a vault, and Attesta only sends it the transaction to sign. Before any vault call, Attesta's
safe-send guard (`restrictSigner`) refuses any other target and any ETH value. The executor also refuses any
calldata other than `pause(<this stream>)` / `resume(<this stream>)`. After the call, Attesta refuses a returned
transaction unless it is exactly the one requested and recovers to the declared address.

In live (http) modes `EXECUTOR_SIGNER=env` / `X402_FACILITATOR_SIGNER=env`, an in-process key, is refused at boot.
The only exception is testnet with `ALLOW_ENV_SIGNER=true`, and preflight flags it.

## Settings

```
EXECUTOR_SIGNER=turnkey:<organizationId>:<0xwalletAccount>
X402_FACILITATOR_SIGNER=turnkey:<organizationId>:<0xwalletAccount>
TURNKEY_API_PUBLIC_KEY=      (sealed)
TURNKEY_API_PRIVATE_KEY=     (sealed)
```

The alternate is AWS KMS:

```
EXECUTOR_SIGNER=aws-kms:<keyId | key ARN | alias/name>:<0xaddress>
AWS_REGION=   AWS_ACCESS_KEY_ID=   AWS_SECRET_ACCESS_KEY=   (sealed)   [AWS_SESSION_TOKEN]   [KMS_ENDPOINT]
```

Set the values in Railway as **sealed** variables on the API and worker services only. Never put them in the
repository, `.env.example` or a chat.

## Turnkey

1. **Organization.** Create the organization and note the organization id. Use one sub-organization per
   environment (staging, production) so keys never cross.
2. **Wallets.** Create one wallet per role: `attesta-executor` and `attesta-facilitator`. Add one Ethereum
   account to each (path `m/44'/60'/0'/0/0`). The account address is the `<0xwalletAccount>` in the setting.
3. **API users.** Create a dedicated, non-root API user per role (`attesta-executor-api`,
   `attesta-facilitator-api`), each with its own API key (P-256). Turnkey shows the public key (66 hex) and the
   private key (64 hex) once. Store them as `TURNKEY_API_PUBLIC_KEY` / `TURNKEY_API_PRIVATE_KEY`, sealed.
4. **Policies.** Turnkey's policy language is documented at docs.turnkey.com/concepts/policies. Allow each API
   user to sign only what its role needs. Write the addresses in lowercase.

   Executor (`attesta-executor-api`):
   ```json
   {
     "policyName": "attesta executor: pause/resume on the pinned Timotheia Streams contract only",
     "effect": "EFFECT_ALLOW",
     "condition": "eth.tx.chain_id == 4663 && eth.tx.value == 0 && (eth.tx.to == '0x80ad26c36aacfc4b846b8b81aa2c7acc762f9e39' || eth.tx.to == '<executor account, for nonce-gap fillers>')"
   }
   ```
   Facilitator (`attesta-facilitator-api`):
   ```json
   {
     "policyName": "attesta facilitator: x402 Permit2 proxy only",
     "effect": "EFFECT_ALLOW",
     "condition": "eth.tx.chain_id == 4663 && eth.tx.value == 0 && eth.tx.to == '0x402085c248eea27d92e8b30b2c58ed07f9e20001'"
   }
   ```
   Scope each policy to its API user (`consensus` in the Turnkey console), and keep the root user out of
   day-to-day signing. If you upload the Timotheia Streams ABI to Turnkey, you can also restrict the function
   (`eth.tx.function_name == 'pause' || eth.tx.function_name == 'resume'`); Attesta already checks it.
5. **Repinned Timotheia contracts.** If the Timotheia contracts are repinned (a product decision), update the executor
   policy's contract address in the same change.

## AWS KMS (alternate)

1. Create an asymmetric key with key spec `ECC_SECG_P256K1`, usage `SIGN_VERIFY`, one per role.
2. Derive its Ethereum address from `GetPublicKey`: the last 20 bytes of the keccak-256 hash of the 64-byte
   uncompressed point. Put that address in the setting.
3. Grant an IAM principal `kms:Sign` on that key only (no `kms:*`, no other keys), and use its credentials.
   KMS cannot restrict the transaction target, so Attesta's own guard and the checks above are the policy.
4. Attesta signs a 32-byte digest (`MessageType: DIGEST`, `ECDSA_SHA_256`), normalizes `s` (low-s), and
   finds the recovery bit by recovering the declared address.

## Rotation (`EXECUTOR_SIGNER_PREV`)

Streams name the executor as arbiter for their whole life, so a rotation keeps the old key signing for the
streams that name it:

1. Create the new wallet (and policy). Leave the old one untouched.
2. Set `EXECUTOR_SIGNER_PREV` to the current value of `EXECUTOR_SIGNER`, and `EXECUTOR_SIGNER` to the new wallet.
   Same vault credentials, or the matching ones.
3. Redeploy the API and worker. New streams name the new executor as arbiter. Streams that name the old one are
   still paused and resumed by it, and preflight shows both.
4. When no open stream names the old executor (all jobs settled, usually within the maximum job length plus
   the funding window), remove `EXECUTOR_SIGNER_PREV`, then disable the old API key and wallet in Turnkey.

For the facilitator, just swap the setting: it is not an arbiter on any stream. Fund the new gas wallet
first, then drain the old one.

## Checks

- `npm run preflight` with the live variables: each signer shows `PASS <address> (turnkey)` or
  `(aws-kms)`. A missing or malformed credential is a FAIL. Preflight never prints the values.
- Tests: `test/vault.test.ts` runs against mocked Turnkey and KMS endpoints. It covers the stamp, the polling,
  the low-s normalization, a refused key and a refused tampered transaction, plus AWS's SigV4 test vector.
