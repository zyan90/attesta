// Key-vault signers with mocked Turnkey and AWS KMS endpoints. The mocks verify the request
// authentication (Turnkey X-Stamp, AWS SigV4 header) and sign with a real secp256k1 key, so the
// returned transactions are real. Whatever a vault returns is checked before use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify, ECDH } from 'node:crypto';
import { parseTransaction, recoverTransactionAddress, type Hex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { LOCKED } from '../src/config.ts';
import { streamCalldata } from '../src/settlement/bull.ts';
import { KmsSigner, TurnkeySigner, derToRs, sigv4, turnkeyStamp } from '../src/settlement/vault.ts';
import { restrictSigner, type TxRequest } from '../src/settlement/signerPort.ts';
import { TURNKEY_TEST } from './vaultkeys.ts';

const WALLET_KEY = `0x${'7a'.repeat(32)}` as Hex;
const OTHER_KEY = `0x${'7b'.repeat(32)}` as Hex;
const wallet = privateKeyToAccount(WALLET_KEY);
const other = privateKeyToAccount(OTHER_KEY);
const TX: TxRequest = { to: LOCKED.bull.stream, data: streamCalldata(LOCKED.bull.pauseSelector, '5'), value: 0n, nonce: 3, gas: 100_000n, fees: { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }, chainId: LOCKED.chainId };

// ---------------------------------------------------------------- Turnkey
function verifyStamp(body: string, stampB64: string) {
  const stamp = JSON.parse(Buffer.from(stampB64, 'base64url').toString('utf8'));
  assert.equal(stamp.scheme, 'SIGNATURE_SCHEME_TK_API_P256');
  assert.equal(stamp.publicKey, TURNKEY_TEST.apiPublicKey);
  const unc = ECDH.convertKey(stamp.publicKey, 'prime256v1', 'hex', 'hex', 'uncompressed') as string;
  const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(unc.slice(2, 66), 'hex').toString('base64url'), y: Buffer.from(unc.slice(66), 'hex').toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(body), pub, Buffer.from(stamp.signature, 'hex')), 'the stamp is a valid P-256 DER signature over the exact body');
}

type TkMode = 'ok' | 'pending' | 'failed' | 'wrong_key' | 'tampered';
function turnkeyApi(mode: TkMode) {
  const calls: { path: string; body: any }[] = [];
  let polls = 0;
  const signedFor = async (unsignedNo0x: string) => {
    const p = parseTransaction(`0x${unsignedNo0x}` as Hex) as any;
    if (mode === 'tampered') p.to = '0x000000000000000000000000000000000000dEaD';
    return (await (mode === 'wrong_key' ? other : wallet).signTransaction(p)).slice(2); // Turnkey returns it without 0x
  };
  const f = (async (url: string, init: any) => {
    const path = new URL(url).pathname;
    verifyStamp(init.body, init.headers['X-Stamp']);
    const body = JSON.parse(init.body);
    calls.push({ path, body });
    if (path === '/public/v1/submit/sign_transaction') {
      assert.equal(body.type, 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2');
      assert.match(body.timestampMs, /^\d+$/);
      assert.equal(body.organizationId, 'org-1');
      assert.equal(body.parameters.signWith, wallet.address);
      assert.equal(body.parameters.type, 'TRANSACTION_TYPE_ETHEREUM');
      assert.doesNotMatch(body.parameters.unsignedTransaction, /^0x/);
      if (mode === 'failed') return Response.json({ activity: { id: 'act-1', status: 'ACTIVITY_STATUS_FAILED', failure: { message: 'policy denied' } } });
      if (mode === 'pending') return Response.json({ activity: { id: 'act-1', status: 'ACTIVITY_STATUS_PENDING', _u: body.parameters.unsignedTransaction } });
      return Response.json({ activity: { id: 'act-1', status: 'ACTIVITY_STATUS_COMPLETED', result: { signTransactionResult: { signedTransaction: await signedFor(body.parameters.unsignedTransaction) } } } });
    }
    if (path === '/public/v1/query/get_activity') {
      assert.deepEqual(body, { organizationId: 'org-1', activityId: 'act-1' });
      polls++;
      const unsigned = calls[0]!.body.parameters.unsignedTransaction;
      return Response.json({ activity: polls < 2 ? { id: 'act-1', status: 'ACTIVITY_STATUS_PENDING' } : { id: 'act-1', status: 'ACTIVITY_STATUS_COMPLETED', result: { signTransactionResult: { signedTransaction: await signedFor(unsigned) } } } });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls, polls: () => polls };
}
const tk = (f: typeof fetch) => new TurnkeySigner('org-1', wallet.address, { ...TURNKEY_TEST, baseUrl: 'https://turnkey.test' }, { fetch: f, pollMs: 1 });

test('turnkey: a stamped sign_transaction returns the exact transaction, signed by the wallet account', async () => {
  const api = turnkeyApi('ok');
  const signed = await tk(api.f).signTransaction(TX);
  assert.equal(api.calls.length, 1);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signed as any }), wallet.address);
  const p = parseTransaction(signed as Hex);
  assert.equal(p.to!.toLowerCase(), LOCKED.bull.stream.toLowerCase());
  assert.equal(p.data, TX.data);
  assert.equal(p.nonce, 3);
});

test('turnkey: a pending activity is polled until it completes', async () => {
  const api = turnkeyApi('pending');
  const signed = await tk(api.f).signTransaction(TX);
  assert.equal(api.polls(), 2);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signed as any }), wallet.address);
});

test('turnkey: a failed activity, a different signer or a different transaction is refused', async () => {
  await assert.rejects(tk(turnkeyApi('failed').f).signTransaction(TX), /ACTIVITY_STATUS_FAILED: policy denied/);
  await assert.rejects(tk(turnkeyApi('wrong_key').f).signTransaction(TX), /signs as .* not the declared/);
  await assert.rejects(tk(turnkeyApi('tampered').f).signTransaction(TX), /signed a different transaction than requested/);
});

test('turnkey: a zero priority fee (Robinhood Chain) is accepted; tampering is still refused', async () => {
  // viem's parseTransaction leaves zero-valued fields out (undefined, not 0n): they must still compare equal
  const zero: TxRequest = { ...TX, fees: { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 0n } };
  const signed = await tk(turnkeyApi('ok').f).signTransaction(zero);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signed as any }), wallet.address);
  const p = parseTransaction(signed as Hex);
  assert.equal(p.maxPriorityFeePerGas ?? 0n, 0n);
  assert.equal(p.maxFeePerGas, 2_000_000_000n);
  await assert.rejects(tk(turnkeyApi('tampered').f).signTransaction(zero), /signed a different transaction than requested/);
});

test('turnkey: the stamp matches the published construction and the keys never leave the signer', () => {
  const body = '{"a":1}';
  verifyStamp(body, turnkeyStamp(body, TURNKEY_TEST.apiPublicKey, TURNKEY_TEST.apiPrivateKey));
  const s = tk(turnkeyApi('ok').f);
  for (const out of [JSON.stringify(s), String(Object.keys(s))]) assert.ok(!out.includes(TURNKEY_TEST.apiPrivateKey), out);
});

test('safe-send runs before the vault: a non-pinned target or ETH never reaches Turnkey', async () => {
  const api = turnkeyApi('ok');
  const guarded = restrictSigner(tk(api.f), { to: [LOCKED.bull.stream], label: 'executor' });
  await assert.rejects(guarded.signTransaction({ ...TX, to: '0x000000000000000000000000000000000000dEaD' }), /not an allowed contract/);
  await assert.rejects(guarded.signTransaction({ ...TX, value: 1n }), /carries ETH/);
  assert.equal(api.calls.length, 0, 'the vault was never called');
  assert.match(await guarded.signTransaction(TX), /^0x02/);
});

// ---------------------------------------------------------------- AWS KMS
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function derInt(n: bigint) {
  let b = Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
  while (b.length > 1 && b[0] === 0) b = b.subarray(1);
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return Buffer.concat([Buffer.from([0x02, b.length]), b]);
}
const der = (r: bigint, s: bigint) => {
  const body = Buffer.concat([derInt(r), derInt(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
};

function kmsApi(key: Hex, highS: boolean) {
  const seen: { headers: Record<string, string>; body: any }[] = [];
  const f = (async (url: URL, init: any) => {
    const body = JSON.parse(init.body);
    seen.push({ headers: init.headers, body });
    assert.equal(String(url), 'https://kms.us-east-1.amazonaws.com/');
    assert.equal(init.headers['x-amz-target'], 'TrentService.Sign');
    assert.equal(init.headers['content-type'], 'application/x-amz-json-1.1');
    assert.match(init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/kms\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/);
    assert.equal(body.KeyId, 'alias/attesta-executor');
    assert.equal(body.MessageType, 'DIGEST');
    assert.equal(body.SigningAlgorithm, 'ECDSA_SHA_256');
    const hash = `0x${Buffer.from(body.Message, 'base64').toString('hex')}` as Hex;
    const sig = await sign({ hash, privateKey: key });
    let s = BigInt(sig.s);
    if (highS) s = N - s; // KMS does not normalize s; the signer must
    return Response.json({ KeyId: body.KeyId, Signature: der(BigInt(sig.r), s).toString('base64'), SigningAlgorithm: 'ECDSA_SHA_256' });
  }) as unknown as typeof fetch;
  return { f, seen };
}
const AWS = { region: 'us-east-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-only-secret' };

test('kms: a SigV4-signed Sign(DIGEST) yields a valid transaction from the key address (low-s, right parity)', async () => {
  for (const highS of [false, true]) {
    const api = kmsApi(WALLET_KEY, highS);
    const signed = await new KmsSigner('alias/attesta-executor', wallet.address, AWS, { fetch: api.f }).signTransaction(TX);
    assert.equal(await recoverTransactionAddress({ serializedTransaction: signed as any }), wallet.address);
    const p = parseTransaction(signed as Hex);
    assert.ok(BigInt(p.s!) <= N / 2n, 'low-s');
    assert.equal(p.data, TX.data);
  }
});

test('kms: a key that is not the declared address is refused', async () => {
  await assert.rejects(new KmsSigner('alias/attesta-executor', wallet.address, AWS, { fetch: kmsApi(OTHER_KEY, false).f }).signTransaction(TX), /does not sign as the declared/);
});

test('kms: DER parsing and the SigV4 test vector (AWS get-vanilla)', () => {
  assert.deepEqual(derToRs(der(5n, 7n)), { r: 5n, s: 7n });
  assert.throws(() => derToRs(Buffer.from([0x31, 0])), /not a DER ECDSA signature/);
  const { signature } = sigv4({ method: 'GET', path: '/', headers: { host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z' }, body: '', region: 'us-east-1', service: 'service', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', amzDate: '20150830T123600Z' });
  assert.equal(signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});
