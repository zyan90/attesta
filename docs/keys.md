# Signing keys: Turnkey (primary) and AWS KMS (alternate)

All times are UTC. Two Attesta wallets sign transactions in live mode. Neither ever holds customer funds.

| Role | Setting | Signs | Must never be |
|---|---|---|---|
| Executor (stream arbiter) | `EXECUTOR_SIGNER` | `pause(id)` / `resume(id)` on the pinned Bull Streams contract, value 0; empty 0-value self-transfers that fill a nonce gap after a crash | the treasury, a verifier seat, the facilitator |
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
     "policyName": "attesta executor: pause/resume on the pinned Bull Streams contract only",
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
   day-to-day signing. If you upload the Bull Streams ABI to Turnkey, you can also restrict the function
   (`eth.tx.function_name == 'pause' || eth.tx.function_name == 'resume'`); Attesta already checks it.
5. **Repinned Bull contracts.** If the Bull contracts are repinned (a product decision), update the executor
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

## NVIDIA GPU attestation (direct providers)

`GPU_ATTESTATION=nras` makes the API and every verifier seat send a direct provider's raw GPU evidence to
NVIDIA's Remote Attestation Service themselves, and accept the node as hardware attested only when NVIDIA's
ES384-signed answer (keys at `https://nras.attestation.nvidia.com/.well-known/jwks.json`) echoes Attesta's
nonce and every GPU passes. Set it on `attesta`, `attesta-worker` and every verifier seat.

| Setting | Value |
|---|---|
| `GPU_ATTESTATION` | `nras` (`off`: direct providers stay `bonded`, 5% take) |
| `NRAS_GPU_URL` | optional; default `https://nras.attestation.nvidia.com/v3/attest/gpu` |
| `NVIDIA_ATTESTATION_SERVICE_KEY` 🔒 | optional; an NVIDIA attestation service key, sent as a bearer token |

On the provider side, each node's agent (`daemons/provider-agent.ts`) needs `GPU_EVIDENCE_CMD`: a command that
collects NVIDIA GPU evidence for the nonce in `ATTESTA_NONCE` (for example a short script around NVIDIA's
`nv-attestation-sdk`) and prints it as base64. The agent attaches it to every node and job attestation.
Without it the node attests without hardware evidence and the provider stays `bonded` (5%).

Provider side: the GPU host collects evidence with NVIDIA's attestation SDK or `nvattest` for the nonce
Attesta hands out (`attestation_nonce` in the heartbeat, 64 hex characters), and sends it base64-encoded as
the report's `evidence`: the SDK's `get_evidence()` list (`[{ evidence, certificate, arch }]`) or
`{ arch, evidence_list: [{ evidence, certificate }] }`. `arch` must be `HOPPER` (H100, H200).

NVIDIA's tokens name each GPU by `ueid`, not by the `nvidia-smi` UUID, so the first verified evidence pins a
node's ueids; different GPUs, or a later report without evidence, fail attestation.

## RunPod Secure Cloud resale (off by default)

> **Production use needs RunPod's written reseller consent.** Do not set `RUNPOD_ENABLED=true` on a
> service that takes real USDG until Attesta has that consent in writing. Preflight cannot check it and
> always prints a WARN row as a reminder.

`RUNPOD_ENABLED=true` lists RunPod Secure Cloud H100 SXM and H200 capacity as one Attesta-operated provider
(`prv_runpod`, trust class `aggregated`, 5% take), the same way as Akash. Buyers pay USDG through Bull to
Attesta's RunPod settlement wallet; Attesta pays RunPod from its own account. Community Cloud and every
other GPU type are never offered. Each panel seat re-reads the pod from RunPod (running, Secure Cloud,
GPU type and count) before payments resume.

| Setting | Where | Value |
|---|---|---|
| `RUNPOD_ENABLED` | `attesta`, `attesta-worker` | `true` to list RunPod capacity (default `false`) |
| `RUNPOD_API_KEY` 🔒 | `attesta`, `attesta-worker`, every verifier seat | RunPod API key (pods read/write, catalog read). Seats without it vote RunPod pods down |
| `RUNPOD_API_BASE` | same | optional; default `https://api.runpod.io` (REST v2) |
| `RUNPOD_PAYOUT_ADDRESS` | `attesta`, `attesta-worker` | Attesta's RunPod settlement wallet; must differ from the treasury, executor and Akash wallets |
| `RUNPOD_BOND_AGREEMENT_ID` | same | the account-level Bull performance bond posted from that wallet; capacity stays unlisted without it |
| `RUNPOD_AGENT_KEY` 🔒 | same | 0x private key that signs RunPod pod attestations and meters |
| `RUNPOD_PRICE_BUFFER_BPS` | same | on top of RunPod's Secure Cloud price; must be below 500 (default 400) |

## Checks

- `npm run preflight` with the live variables: each signer shows `PASS <address> (turnkey)` or
  `(aws-kms)`. A missing or malformed credential is a FAIL. Preflight never prints the values.
- Tests: `test/vault.test.ts` runs against mocked Turnkey and KMS endpoints. It covers the stamp, the polling,
  the low-s normalization, a refused key and a refused tampered transaction, plus AWS's SigV4 test vector.
