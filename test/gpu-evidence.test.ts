// Provider agent side of NVIDIA attestation: GPU_EVIDENCE_CMD gets the nonce and must print evidence NRAS accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectGpuEvidence, newGpuNonce } from '../src/trust/gpuEvidence.ts';

const node = JSON.stringify(process.execPath);
const evidenceFor = (gpus: number) => Buffer.from(JSON.stringify({ arch: 'HOPPER', evidence_list: Array.from({ length: gpus }, (_, i) => ({ evidence: `ev${i}`, certificate: `cert${i}` })) })).toString('base64');
/** A collector that echoes the nonce it got into the evidence, so the test can see it was passed. */
const cmd = (script: string) => `${node} -e ${JSON.stringify(script)}`;

test('the collector receives the nonce and its base64 evidence is returned', async () => {
  const nonce = newGpuNonce();
  assert.match(nonce, /^[0-9a-f]{64}$/);
  const script = `const n=process.env.ATTESTA_NONCE;process.stdout.write(Buffer.from(JSON.stringify({arch:'HOPPER',evidence_list:[{evidence:n,certificate:'c'}]})).toString('base64'))`;
  const b64 = await collectGpuEvidence(cmd(script), nonce, { gpus: 1 });
  assert.equal(JSON.parse(Buffer.from(b64, 'base64').toString()).evidence_list[0].evidence, nonce);
});

test('refuses a non-hex nonce, a failing command, non-base64 output, the wrong arch and the wrong GPU count', async () => {
  await assert.rejects(collectGpuEvidence(cmd('process.stdout.write("x")'), 'node:123'), /32-byte hex nonce/);
  await assert.rejects(collectGpuEvidence(cmd('process.exit(3)'), newGpuNonce()), /exited with 3/);
  await assert.rejects(collectGpuEvidence(cmd('process.stdout.write("not base64!")'), newGpuNonce()), /must print base64/);
  const ampere = Buffer.from(JSON.stringify({ arch: 'AMPERE', evidence_list: [{ evidence: 'e', certificate: 'c' }] })).toString('base64');
  await assert.rejects(collectGpuEvidence(cmd(`process.stdout.write(${JSON.stringify(ampere)})`), newGpuNonce()), /HOPPER/);
  await assert.rejects(collectGpuEvidence(cmd(`process.stdout.write(${JSON.stringify(evidenceFor(2))})`), newGpuNonce(), { gpus: 4 }), /for 2 GPUs, the node has 4/);
  assert.equal(await collectGpuEvidence(cmd(`process.stdout.write(${JSON.stringify(evidenceFor(4))})`), newGpuNonce(), { gpus: 4 }), evidenceFor(4));
});
