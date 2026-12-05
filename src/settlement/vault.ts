// Key-vault signers behind the RemoteSigner port: the private key never enters this process.
//
//   TurnkeySigner  (primary)    Turnkey API, ACTIVITY_TYPE_SIGN_TRANSACTION_V2, API-key "X-Stamp" auth
//   KmsSigner      (alternate)  AWS KMS, an ECC_SECG_P256K1 key, Sign with MessageType DIGEST (SigV4 auth)
//
// Wire details are taken from the vendors' own sources (2026-12-01 UTC), not guessed:
//   Turnkey: tkhq/sdk packages/api-key-stamper (stamp = base64url JSON {publicKey, scheme
//     "SIGNATURE_SCHEME_TK_API_P256", signature = P-256/SHA-256 DER hex over the request body}),
//     packages/http public_api.swagger.json (POST /public/v1/submit/sign_transaction, parameters
//     {signWith, unsignedTransaction, type "TRANSACTION_TYPE_ETHEREUM"}, activity.result
//     .signTransactionResult.signedTransaction, POST /public/v1/query/get_activity) and packages/viem
//     (unsignedTransaction = the serialized unsigned tx WITHOUT 0x; the signed tx comes back without 0x).
//   AWS KMS: API_Sign / API_GetPublicKey (KeyId, Message base64, MessageType DIGEST, SigningAlgorithm
//     ECDSA_SHA_256, Signature = base64 DER), X-Amz-Target TrentService.<Action>,
//     Content-Type application/x-amz-json-1.1, SigV4 (AWS4-HMAC-SHA256).
//
// Whatever a vault returns is checked before it is used: the signed transaction must be exactly the one
// requested (to, data, value, nonce, gas, fees, chain) and must recover to the declared address. The
// safe-send policy (restrictSigner) still runs before any vault call.
import { createHash, createHmac, createPrivateKey, createSign, ECDH } from 'node:crypto';
import { keccak256, parseTransaction, recoverAddress, recoverTransactionAddress, serializeTransaction, type Hex, type TransactionSerializableEIP1559 } from 'viem';
import { sameAddr } from '../lib/util.ts';
import type { RemoteSigner, TxRequest } from './signerPort.ts';

const ADDR = /^0x[0-9a-fA-F]{40}$/;

function unsignedOf(tx: TxRequest): TransactionSerializableEIP1559 {
  return { type: 'eip1559', chainId: tx.chainId, to: tx.to as Hex, data: tx.data as Hex, value: tx.value, nonce: tx.nonce, gas: tx.gas, maxFeePerGas: tx.fees.maxFeePerGas, maxPriorityFeePerGas: tx.fees.maxPriorityFeePerGas };
}

/** The vault must return exactly the requested transaction, signed by the declared address. */
async function checkSigned(kind: string, signed: string, tx: TxRequest, address: string): Promise<string> {
  let p: ReturnType<typeof parseTransaction>;
  try {
    p = parseTransaction(signed as Hex);
  } catch {
    throw new Error(`${kind}: the vault returned something that is not a signed transaction`);
  }
  // viem's parseTransaction leaves zero-valued numeric fields out (undefined, not 0n): read them as zero
  const same =
    p.type === 'eip1559' &&
    p.chainId === tx.chainId &&
    sameAddr(p.to ?? '', tx.to) &&
    String(p.data ?? '0x').toLowerCase() === String(tx.data || '0x').toLowerCase() &&
    (p.value ?? 0n) === tx.value &&
    (p.nonce ?? 0) === tx.nonce &&
    (p.gas ?? 0n) === tx.gas &&
    (p.maxFeePerGas ?? 0n) === tx.fees.maxFeePerGas &&
    (p.maxPriorityFeePerGas ?? 0n) === tx.fees.maxPriorityFeePerGas;
  if (!same) throw new Error(`${kind}: the vault signed a different transaction than requested; refused`);
  const from = await recoverTransactionAddress({ serializedTransaction: signed as any });
  if (!sameAddr(from, address)) throw new Error(`${kind}: the vault key signs as ${from}, not the declared ${address}; refused`);
  return signed;
}

// ------------------------------------------------------------------ Turnkey

export interface TurnkeyCredentials {
  /** compressed P-256 public key, hex (66 chars) */
  apiPublicKey: string;
  /** P-256 private key, hex (64 chars) */
  apiPrivateKey: string;
  /** default https://api.turnkey.com */
  baseUrl?: string;
}

export function checkTurnkeyCredentials(c: Partial<TurnkeyCredentials>): string | null {
  if (!c.apiPublicKey || !/^(02|03)[0-9a-fA-F]{64}$/.test(c.apiPublicKey)) return 'TURNKEY_API_PUBLIC_KEY must be a compressed P-256 public key (66 hex characters)';
  if (!c.apiPrivateKey || !/^[0-9a-fA-F]{64}$/.test(c.apiPrivateKey)) return 'TURNKEY_API_PRIVATE_KEY must be a P-256 private key (64 hex characters)';
  if (c.baseUrl && !/^https?:\/\/\S+$/.test(c.baseUrl)) return 'TURNKEY_API_BASE must be an http(s) URL';
  return null;
}

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** Turnkey API-key stamp over the exact request body (same construction as @turnkey/api-key-stamper). */
export function turnkeyStamp(body: string, apiPublicKey: string, apiPrivateKey: string): string {
  const uncompressed = ECDH.convertKey(apiPublicKey, 'prime256v1', 'hex', 'hex', 'uncompressed') as string;
  const jwk = { kty: 'EC', crv: 'P-256', d: Buffer.from(apiPrivateKey, 'hex').toString('base64url'), x: Buffer.from(uncompressed.slice(2, 66), 'hex').toString('base64url'), y: Buffer.from(uncompressed.slice(66), 'hex').toString('base64url') };
  const key = createPrivateKey({ key: jwk, format: 'jwk' });
  const signer = createSign('SHA256');
  signer.update(Buffer.from(body));
  signer.end();
  const signature = signer.sign(key, 'hex'); // DER
  return b64url(JSON.stringify({ publicKey: apiPublicKey, scheme: 'SIGNATURE_SCHEME_TK_API_P256', signature }));
}

const TK_DONE = 'ACTIVITY_STATUS_COMPLETED';
const TK_WAIT = new Set(['ACTIVITY_STATUS_CREATED', 'ACTIVITY_STATUS_PENDING']);

export class TurnkeySigner implements RemoteSigner {
  readonly kind = 'turnkey' as const;
  readonly address: string;
  readonly organizationId: string;
  #creds: TurnkeyCredentials;
  #fetch: typeof fetch;
  #pollMs: number;
  #deadlineMs: number;
  constructor(organizationId: string, address: string, creds: TurnkeyCredentials, opts: { fetch?: typeof fetch; pollMs?: number; deadlineMs?: number } = {}) {
    if (!organizationId) throw new Error('turnkey signer: organization id is required');
    if (!ADDR.test(address)) throw new Error('turnkey signer: the wallet account must be a 0x address');
    const bad = checkTurnkeyCredentials(creds);
    if (bad) throw new Error(bad);
    this.organizationId = organizationId;
    this.address = address;
    this.#creds = creds;
    this.#fetch = opts.fetch ?? fetch;
    this.#pollMs = opts.pollMs ?? 300;
    // pauses must land within 15 s: a vault that has not signed in 6 s is treated as failed
    this.#deadlineMs = opts.deadlineMs ?? 6_000;
  }

  private async post(path: string, payload: unknown): Promise<any> {
    const body = JSON.stringify(payload);
    const res = await this.#fetch((this.#creds.baseUrl ?? 'https://api.turnkey.com').replace(/\/$/, '') + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Stamp': turnkeyStamp(body, this.#creds.apiPublicKey, this.#creds.apiPrivateKey) },
      body,
      signal: AbortSignal.timeout(this.#deadlineMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`turnkey ${path} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  async signTransaction(tx: TxRequest): Promise<string> {
    const unsigned = serializeTransaction(unsignedOf(tx)).slice(2); // Turnkey takes it without 0x
    const until = Date.now() + this.#deadlineMs;
    let r = await this.post('/public/v1/submit/sign_transaction', {
      type: 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2',
      timestampMs: String(Date.now()),
      organizationId: this.organizationId,
      parameters: { signWith: this.address, unsignedTransaction: unsigned, type: 'TRANSACTION_TYPE_ETHEREUM' },
    });
    while (TK_WAIT.has(r?.activity?.status)) {
      if (Date.now() > until) throw new Error(`turnkey: activity ${r.activity.id} not completed within ${this.#deadlineMs} ms`);
      await new Promise((ok) => setTimeout(ok, this.#pollMs));
      r = await this.post('/public/v1/query/get_activity', { organizationId: this.organizationId, activityId: r.activity.id });
    }
    const a = r?.activity;
    if (a?.status !== TK_DONE) throw new Error(`turnkey: activity ${a?.id ?? '?'} ended ${a?.status ?? 'without a status'}${a?.failure?.message ? `: ${String(a.failure.message).slice(0, 200)}` : ''}`);
    const signed = a?.result?.signTransactionResult?.signedTransaction;
    if (typeof signed !== 'string' || !signed) throw new Error('turnkey: completed activity has no signedTransaction');
    return checkSigned('turnkey', signed.startsWith('0x') ? signed : `0x${signed}`, tx, this.address);
  }

  toJSON() {
    return { kind: this.kind, address: this.address, organizationId: this.organizationId };
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `TurnkeySigner(${this.address})`;
  }
}

// ------------------------------------------------------------------ AWS KMS

export interface AwsCredentials {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** default https://kms.<region>.amazonaws.com */
  endpoint?: string;
}

export function checkAwsCredentials(c: Partial<AwsCredentials>): string | null {
  if (!c.region || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(c.region)) return 'AWS_REGION must be an AWS region such as us-east-1';
  if (!c.accessKeyId) return 'AWS_ACCESS_KEY_ID is required for an aws-kms signer';
  if (!c.secretAccessKey) return 'AWS_SECRET_ACCESS_KEY is required for an aws-kms signer';
  if (c.endpoint && !/^https?:\/\/\S+$/.test(c.endpoint)) return 'KMS_ENDPOINT must be an http(s) URL';
  return null;
}

const sha256hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();

/** AWS Signature Version 4 for one request (headers must include host and x-amz-date). */
export function sigv4(o: { method: string; path: string; query?: string; headers: Record<string, string>; body: string; region: string; service: string; accessKeyId: string; secretAccessKey: string; amzDate: string }) {
  const names = Object.keys(o.headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(o.headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')]));
  const canonical = [o.method, o.path, o.query ?? '', names.map((n) => `${n}:${lower[n]}`).join('\n') + '\n', names.join(';'), sha256hex(o.body)].join('\n');
  const date = o.amzDate.slice(0, 8);
  const scope = `${date}/${o.region}/${o.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', o.amzDate, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, date), o.region), o.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return { authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`, signature };
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** DER ECDSA-Sig-Value (SEQUENCE { INTEGER r, INTEGER s }) -> r, s. */
export function derToRs(der: Buffer): { r: bigint; s: bigint } {
  let i = 0;
  const fail = () => {
    throw new Error('kms: signature is not a DER ECDSA signature');
  };
  if (der[i++] !== 0x30) fail();
  let len = der[i++]!;
  if (len & 0x80) i += len & 0x7f; // long form length (not expected for 2 x 33 bytes)
  const int = () => {
    if (der[i++] !== 0x02) fail();
    const n = der[i++]!;
    const v = der.subarray(i, i + n);
    i += n;
    return BigInt('0x' + (v.toString('hex') || '0'));
  };
  const r = int();
  const s = int();
  return { r, s };
}

export class KmsSigner implements RemoteSigner {
  readonly kind = 'aws-kms' as const;
  readonly address: string;
  readonly keyId: string;
  #creds: AwsCredentials;
  #fetch: typeof fetch;
  #now: () => Date;
  constructor(keyId: string, address: string, creds: AwsCredentials, opts: { fetch?: typeof fetch; now?: () => Date } = {}) {
    if (!keyId) throw new Error('aws-kms signer: key id is required');
    if (!ADDR.test(address)) throw new Error('aws-kms signer: the key address must be a 0x address');
    const bad = checkAwsCredentials(creds);
    if (bad) throw new Error(bad);
    this.keyId = keyId;
    this.address = address;
    this.#creds = creds;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? (() => new Date());
  }

  private async kms(action: string, payload: unknown): Promise<any> {
    const url = new URL(this.#creds.endpoint ?? `https://kms.${this.#creds.region}.amazonaws.com/`);
    const body = JSON.stringify(payload);
    const amzDate = this.#now().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const headers: Record<string, string> = { host: url.host, 'content-type': 'application/x-amz-json-1.1', 'x-amz-date': amzDate, 'x-amz-target': `TrentService.${action}`, ...(this.#creds.sessionToken ? { 'x-amz-security-token': this.#creds.sessionToken } : {}) };
    const { authorization } = sigv4({ method: 'POST', path: url.pathname || '/', headers, body, region: this.#creds.region, service: 'kms', accessKeyId: this.#creds.accessKeyId, secretAccessKey: this.#creds.secretAccessKey, amzDate });
    const { host: _host, ...sendHeaders } = headers;
    const res = await this.#fetch(url, { method: 'POST', headers: { ...sendHeaders, authorization }, body, signal: AbortSignal.timeout(6_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`kms ${action} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  async signTransaction(tx: TxRequest): Promise<string> {
    const unsigned = unsignedOf(tx);
    const hash = keccak256(serializeTransaction(unsigned));
    const out = await this.kms('Sign', { KeyId: this.keyId, Message: Buffer.from(hash.slice(2), 'hex').toString('base64'), MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256' });
    if (typeof out?.Signature !== 'string') throw new Error('kms: Sign returned no Signature');
    let { r, s } = derToRs(Buffer.from(out.Signature, 'base64'));
    if (s > SECP256K1_N / 2n) s = SECP256K1_N - s; // Ethereum requires low-s
    const hex = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
    for (const yParity of [0, 1] as const) {
      const sig = { r: hex(r), s: hex(s), yParity };
      if (sameAddr(await recoverAddress({ hash, signature: sig }), this.address)) return checkSigned('aws-kms', serializeTransaction(unsigned, sig), tx, this.address);
    }
    throw new Error(`aws-kms: key ${this.keyId} does not sign as the declared ${this.address}; refused`);
  }

  toJSON() {
    return { kind: this.kind, address: this.address, keyId: this.keyId };
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `KmsSigner(${this.address})`;
  }
}
