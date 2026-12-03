// NVIDIA GPU attestation (src/trust/nras.ts) against a local stand-in for NRAS that signs real ES384
// tokens, plus what hardware verification means for fees, status and identity pinning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { NrasGpuVerifier, parseGpuEvidence, splitEat } from '../src/trust/nras.ts';
import type { AttestationReport, EvidenceContext } from '../src/trust/attestation.ts';
import { checkAttestation } from '../src/trust/attestation.ts';
import { world } from './helpers.ts';
import { signedReport } from '../daemons/agent-core.ts';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
const pub = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
const KID = 'nv-eat-kid-test-1';
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
function jwt(claims: Record<string, unknown>, o: { kid?: string; key?: typeof privateKey } = {}) {
  const h = b64u(JSON.stringify({ alg: 'ES384', kid: o.kid ?? KID }));
  const p = b64u(JSON.stringify(claims));
  return `${h}.${p}.${b64u(sign('sha384', Buffer.from(`${h}.${p}`), { key: o.key ?? privateKey, dsaEncoding: 'ieee-p1363' }))}`;
}

const NOW = Date.UTC(2026, 11, 3, 12);
const nowS = Math.floor(NOW / 1000);
type Shape = { overall?: Record<string, unknown>; gpu?: Record<string, unknown>; gpus?: number; kid?: string; status?: number };

async function fakeNras(shape: (req: any) => Shape) {
  const seen: { body?: any; auth?: string } = {};
  const server: Server = createServer(async (req, res) => {
    if (req.url === '/.well-known/jwks.json') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-384', kid: KID, x: pub.x, y: pub.y }] }));
    let raw = '';
    for await (const c of req) raw += c;
    seen.body = JSON.parse(raw);
    seen.auth = req.headers.authorization;
    const s = shape(seen.body);
    if (s.status) return void res.writeHead(s.status).end('{}');
    const n = s.gpus ?? seen.body.evidence_list.length;
    const det: Record<string, string> = {};
    for (let i = 0; i < n; i++) det[`GPU-${i}`] = jwt({ iss: 'http://127.0.0.1', iat: nowS, exp: nowS + 3600, eat_nonce: seen.body.nonce, measres: 'success', secboot: true, dbgstat: 'disabled', hwmodel: 'GH100 A01 GSP BROM', ueid: `5376052640193595877411242255314912761526${i}`, 'x-nvidia-gpu-attestation-report-nonce-match': true, ...s.gpu }, { kid: s.kid });
    const overall = jwt({ iss: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, iat: nowS, exp: nowS + 3600, eat_nonce: seen.body.nonce, 'x-nvidia-overall-att-result': true, submods: Object.fromEntries(Object.keys(det).map((k) => [k, ['DIGEST', ['SHA-256', 'ab'.repeat(32)]]])), ...s.overall }, { kid: s.kid });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([['JWT', overall], det]));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3/attest/gpu`;
  return { url, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const evidence = (n: number) => Buffer.from(JSON.stringify(Array.from({ length: n }, (_, i) => ({ evidence: `ZXZp${i}`, certificate: `Y2VydA${i}`, arch: 'HOPPER' })))).toString('base64');
const report = (o: Partial<AttestationReport> = {}): AttestationReport => ({ node_id: 'n1', platform: 'gpu', gpu_uuids: ['GPU-a'], measurement: 'sha256:m', nonce: randomBytes(32).toString('hex'), evidence: evidence(1), issued_at: nowS, ...o });
const ctx = (gpus = 1): EvidenceContext => ({ node: { nodeId: 'n1', gpus, gpuUuids: Array.from({ length: gpus }, (_, i) => `GPU-${i}`) }, trustClass: 'bonded_attested' });

test('valid evidence: NVIDIA signs our nonce, every GPU passes -> hardware attested with ueids', async () => {
  const f = await fakeNras(() => ({}));
  try {
    const v = new NrasGpuVerifier({ url: f.url, serviceKey: 'svc-key', now: () => NOW });
    const r = report({ evidence: evidence(2) });
    const out = await v.verify(r, ctx(2));
    assert.deepEqual(out.ok, true, out.reason);
    assert.equal(out.hardware, true);
    assert.equal(out.gpuIds?.length, 2);
    // the request is exactly the one NVIDIA's SDK sends
    assert.deepEqual(Object.keys(f.seen.body).sort(), ['arch', 'claims_version', 'evidence_list', 'nonce']);
    assert.equal(f.seen.body.nonce, r.nonce);
    assert.equal(f.seen.body.arch, 'HOPPER');
    assert.deepEqual(f.seen.body.evidence_list[0], { evidence: 'ZXZp0', certificate: 'Y2VydA0' });
    assert.equal(f.seen.auth, 'Bearer svc-key');
  } finally {
    await f.close();
  }
});

test('NVIDIA saying no, or answering for another nonce, is a failure', async () => {
  const cases: [Shape, RegExp][] = [
    [{ overall: { 'x-nvidia-overall-att-result': false } }, /result is false/],
    [{ overall: { eat_nonce: 'ff'.repeat(32) } }, /another nonce/],
    [{ gpu: { eat_nonce: 'ff'.repeat(32) } }, /GPU-0: token is for another nonce/],
    [{ gpu: { measres: 'fail' } }, /measurements do not match/],
    [{ gpu: { 'x-nvidia-gpu-attestation-report-nonce-match': false } }, /not made with this nonce/],
    [{ gpu: { dbgstat: 'enabled' } }, /debug mode/],
    [{ gpu: { hwmodel: 'GA100' } }, /not an H100\/H200/],
    [{ gpus: 2 }, /2 GPU token/],
    [{ overall: { exp: nowS - 10 } }, /expired/],
    [{ kid: 'nv-eat-kid-unknown' }, /unknown key/],
    [{ status: 500 }, /HTTP 500/],
  ];
  for (const [shape, why] of cases) {
    const f = await fakeNras(() => shape);
    try {
      const out = await new NrasGpuVerifier({ url: f.url, now: () => NOW }).verify(report(), ctx(1));
      assert.equal(out.ok, false, JSON.stringify(shape));
      assert.match(out.reason ?? '', why);
    } finally {
      await f.close();
    }
  }
});

test('a forged signature, a wrong GPU count or a short nonce never reaches a pass', async () => {
  const f = await fakeNras(() => ({}));
  try {
    const v = new NrasGpuVerifier({ url: f.url, now: () => NOW });
    const other = generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey;
    await assert.rejects(v.verifyToken(jwt({ eat_nonce: 'x' }, { key: other })), /signature does not verify/);
    assert.match((await v.verify(report({ evidence: evidence(1) }), ctx(2))).reason ?? '', /node registered 2/);
    assert.match((await v.verify(report({ nonce: 'node' }), ctx(1))).reason ?? '', /64 hex/);
    assert.match((await v.verify(report({ evidence: undefined }), ctx(1))).reason ?? '', /no GPU evidence/);
  } finally {
    await f.close();
  }
});

test('evidence and response parsing', () => {
  assert.throws(() => parseGpuEvidence(Buffer.from(JSON.stringify([{ evidence: 'a', certificate: 'b', arch: 'AMPERE' }])).toString('base64')), /HOPPER/);
  assert.equal(parseGpuEvidence(Buffer.from(JSON.stringify({ arch: 'HOPPER', evidence_list: [{ evidence: 'a', certificate: 'b' }] })).toString('base64')).evidence_list.length, 1);
  const nested = splitEat([['JWT', 'sdk-envelope'], { REMOTE_GPU_CLAIMS: [['JWT', 'overall'], { 'GPU-0': 'g0' }] }]);
  assert.deepEqual(nested, { overall: 'overall', detached: { 'GPU-0': 'g0' } });
  assert.throws(() => splitEat({ nope: true }), /not an EAT bundle/);
});

test('fees and status: a bonded host without verified hardware pays 5%; a verified one 3%', async () => {
  const w = await world();
  try {
    const verified = await w.addProvider({ price: '2.00' });
    const bonded = await w.addProvider({ price: '2.10', hardware: false });
    const res: any = await w.buyer.client.offers.search({ sku: 'H100' });
    const offers: any[] = res.offers ?? res;
    const a = offers.find((o) => o.provider_id === verified.id);
    const b = offers.find((o) => o.provider_id === bonded.id);
    assert.equal(a.attesta_fee_bps, 300);
    assert.equal(a.provider_status, 'bonded_attested');
    assert.equal(a.hardware_attested, true);
    assert.equal(b.attesta_fee_bps, 500, 'bonded, hardware not verified: 5%');
    assert.equal(b.provider_status, 'bonded');
    assert.equal(b.hardware_attested, false);
    const pv: any = await w.buyer.client.providers.get(bonded.id);
    assert.equal(pv.status, 'bonded');
    assert.equal(pv.nodes[0].hardware_attested, false);
    const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', hours: 1, offer_id: b.id });
    assert.equal(q.line_items.attestaFeeBps, 500);
  } finally {
    await w.close();
  }
});

test('a verified node keeps its GPU identity, and must keep proving it', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const node = w.app.market.d.store.get<any>('providers', p.id).nodes[0];
    assert.ok(node.gpuIds?.length, 'ueids pinned at the first hardware verification');
    const prov = w.app.market.d.store.get<any>('providers', p.id);
    const nowS2 = Math.floor(w.clock.now() / 1000);
    // new hardware identity on the same node: refused
    const swapped = await signedReport(p.agent, { node_id: p.nodeId, platform: 'gpu', gpu_uuids: p.uuids, measurement: p.measurement, nonce: 'n', evidence: Buffer.from('test-gpu:ueid-other').toString('base64') }, nowS2);
    const r1 = await checkAttestation(prov, node, 'bonded_attested', swapped.report, swapped.signature, null, nowS2, 600);
    assert.equal(r1.verified, false);
    assert.match(r1.reason ?? '', /GPU identity changed/);
    // the verified node comes back without evidence: refused, not quietly downgraded
    const bare = await signedReport(p.agent, { node_id: p.nodeId, platform: 'gpu', gpu_uuids: p.uuids, measurement: p.measurement, nonce: 'n' }, nowS2);
    const r2 = await checkAttestation(prov, node, 'bonded_attested', bare.report, bare.signature, null, nowS2, 600);
    assert.equal(r2.verified, false);
    assert.match(r2.reason ?? '', /must be verified again/);
  } finally {
    await w.close();
  }
});

test('confidential stays closed: GPU evidence alone never passes it', async () => {
  const w = await world();
  try {
    const p = await w.addProvider();
    const prov = w.app.market.d.store.get<any>('providers', p.id);
    const node = prov.nodes[0];
    const nowS2 = Math.floor(w.clock.now() / 1000);
    const gpu = await signedReport(p.agent, { node_id: p.nodeId, platform: 'gpu', gpu_uuids: p.uuids, measurement: p.measurement, nonce: 'n', evidence: Buffer.from('test-gpu:ueid-1').toString('base64') }, nowS2);
    assert.match((await checkAttestation(prov, node, 'confidential', gpu.report, gpu.signature, null, nowS2, 600)).reason ?? '', /TDX\/SEV-SNP/);
    const tdx = await signedReport(p.agent, { node_id: p.nodeId, platform: 'tdx', gpu_uuids: p.uuids, measurement: p.measurement, nonce: 'n', evidence: 'cXVvdGU=' }, nowS2);
    assert.match((await checkAttestation(prov, node, 'confidential', tdx.report, tdx.signature, null, nowS2, 600)).reason ?? '', /no confidential evidence verifier/);
  } finally {
    await w.close();
  }
});
