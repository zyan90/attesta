// Test harness: real API over HTTP, FakeBull + ManualClock so 15-minute intervals run instantly.
import type { AddressInfo } from 'node:net';
import { createApp, type App } from '../src/app.ts';
import type { Store } from '../src/lib/store.ts';
import { buildApi } from '../src/api/server.ts';
import { ManualClock } from '../src/lib/util.ts';
import { createClient, type AttestaClient } from '../src/sdk/client.ts';
import { signerFromKey, type Signer } from '../src/trust/signing.ts';
import type { FakeBull } from '../src/settlement/fakeBull.ts';
import { signedMeter, signedReport, simulatedSamples } from '../daemons/agent-core.ts';
import { registerEvidenceVerifier } from '../src/trust/attestation.ts';

/** Test stand-in for NVIDIA's attestation service: evidence "test-gpu:<ueid>,..." proves the hardware. */
export const testGpuEvidence = (ueids: string[]) => Buffer.from(`test-gpu:${ueids.join(',')}`).toString('base64');
registerEvidenceVerifier({
  platforms: ['gpu'],
  verify: async (r, ctx) => {
    const s = Buffer.from(r.evidence ?? '', 'base64').toString('utf8');
    if (!s.startsWith('test-gpu:')) return { ok: false, reason: 'test GPU evidence rejected' };
    const ids = s.slice('test-gpu:'.length).split(',').filter(Boolean);
    if (ids.length !== ctx.node.gpus) return { ok: false, reason: `evidence for ${ids.length} GPU(s), node registered ${ctx.node.gpus}` };
    return { ok: true, hardware: true, gpuIds: ids.sort() };
  },
});

export interface World {
  app: App;
  clock: ManualClock;
  bull: FakeBull;
  url: string;
  close(): Promise<void>;
  buyer: { signer: Signer; client: AttestaClient };
  providers: Prov[];
  /** hardware (default true): the node's GPUs are verified (test GPU evidence), so it is bonded_attested at 3% */
  addProvider(opts?: { price?: string; trust?: 'bonded_attested'; region?: string; hardware?: boolean }): Promise<Prov>;
  fund(jobId: string, view?: any): Promise<any>;
  cancelAll(jobId: string): Promise<any>;
  tick(): Promise<void>;
}

export interface Prov {
  id: string;
  wallet: Signer;
  agent: Signer;
  client: AttestaClient;
  nodeId: string;
  uuids: string[];
  measurement: string;
  heartbeat(): Promise<any>;
  attestJob(jobId: string, opts?: { measurement?: string }): Promise<any>;
  meter(jobId: string, opts?: { ecc?: number }): Promise<any>;
}

let seq = 0;

export async function world(cfg: Record<string, unknown> = {}, opts: { store?: Store } = {}): Promise<World> {
  const clock = new ManualClock();
  const app = createApp({ clock, ...(opts.store ? { store: opts.store } : { dbPath: ':memory:' }), cfg: { bullMode: 'fake', intervalSeconds: 900, ...cfg } as any });
  await app.init();
  const api = buildApi(app.market, app.fakeBull, app.x402, app.x402Chain);
  const server = api.server();
  await new Promise<void>((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bull = app.fakeBull!;

  const login = async (signer: Signer, role: 'buyer' | 'provider') => {
    const c = createClient({ baseUrl: url });
    const ch = await c.auth.challenge(signer.address, role);
    await c.auth.login(ch.nonce, await signer.signText(ch.message));
    return c;
  };

  const buyerSigner = signerFromKey(undefined, { allowEphemeral: true });
  const w: World = {
    app,
    clock,
    bull,
    url,
    close: () => new Promise<void>((r) => server.close(() => r())).then(() => app.store.close()),
    buyer: { signer: buyerSigner, client: await login(buyerSigner, 'buyer') },
    providers: [],
    async addProvider(opts = {}) {
      const n = ++seq;
      const wallet = signerFromKey(undefined, { allowEphemeral: true });
      const agent = signerFromKey(undefined, { allowEphemeral: true });
      const client = await login(wallet, 'provider');
      const nodeId = `node-${n}`;
      const uuids = [`GPU-${n}-0000`];
      const measurement = `sha256:measure-${n}`;
      const reg: any = await client.providers.register({
        payout_wallet: wallet.address,
        agent_key: agent.address,
        trust_class: opts.trust ?? 'bonded_attested',
        region: opts.region ?? 'us-east',
        nodes: [{ node_id: nodeId, sku: 'H100', gpus: 1, gpu_uuids: uuids, price_net_usdg_per_gpu_hour: opts.price ?? '2.00', measurement }],
      });
      const agreementId = bull.sendBond(reg.bond_transactions[0].ref);
      await client.providers.confirmBond(agreementId);
      const evidence = opts.hardware === false ? {} : { evidence: testGpuEvidence([`ueid-${n}`]) };
      const nodeReport = await signedReport(agent, { node_id: nodeId, platform: 'gpu', gpu_uuids: uuids, measurement, nonce: 'node', ...evidence }, Math.floor(clock.now() / 1000));
      await client.providers.attestNode(nodeReport.report, nodeReport.signature);
      const p: Prov = {
        id: reg.provider.id,
        wallet,
        agent,
        client,
        nodeId,
        uuids,
        measurement,
        heartbeat: () => client.providers.heartbeat([{ node_id: nodeId, available: true }]),
        async attestJob(jobId, o = {}) {
          const hb: any = await p.heartbeat();
          const a = hb.assignments.find((x: any) => x.job_id === jobId);
          const r = await signedReport(agent, { node_id: nodeId, platform: 'gpu', gpu_uuids: uuids, measurement: o.measurement ?? measurement, nonce: a.attestation_nonce, ...evidence }, Math.floor(clock.now() / 1000));
          return client.providers.attestJob(jobId, r.report, r.signature);
        },
        async meter(jobId, o = {}) {
          const hb: any = await p.heartbeat();
          const a = hb.assignments.find((x: any) => x.job_id === jobId);
          const samples = simulatedSamples(uuids, 'H100').map((s) => ({ ...s, eccUncorrected: o.ecc ?? 0 }));
          const m = await signedMeter(agent, { job_id: jobId, interval_index: a.interval.index, interval_start: a.interval.start, interval_end: a.interval.end, gpu_uuids: uuids, attestation_quote_hash: a.attestation_hash }, samples);
          return client.providers.pushMeter(jobId, m.meter, m.signature);
        },
      };
      await p.heartbeat();
      w.providers.push(p);
      return p;
    },
    /** Buyer's wallet sends every pending "fund" action and reports the stream ids. */
    async fund(jobId, view) {
      let v = view ?? (await w.buyer.client.jobs.get(jobId));
      for (const a of v.next_actions.filter((x: any) => x.kind === 'fund')) {
        const { streamId, txHashes } = bull.sendStreamSteps(a.steps);
        v = await w.buyer.client.jobs.funded(jobId, a.stream_key, streamId, txHashes);
      }
      return v;
    },
    /** Buyer's wallet sends every pending "cancel" action (recovering unvested USDG). */
    async cancelAll(jobId) {
      const v: any = await w.buyer.client.jobs.get(jobId);
      for (const a of v.next_actions.filter((x: any) => x.kind === 'cancel')) bull.cancel(a.stream_id, w.buyer.signer.address);
      await w.tick();
      return w.buyer.client.jobs.get(jobId);
    },
    async tick() {
      await app.tick();
    },
  };
  return w;
}

/** quote -> preview -> launch as the buyer. */
export async function launch(w: World, req: { hours?: number; cap_usdg?: string } = { hours: 6 }) {
  const q: any = await w.buyer.client.quotes.create({ sku: 'H100', gpus: 1, trust_class: 'bonded_attested', ...req });
  const pv: any = await w.buyer.client.spend.preview({ action: 'launch', quote_id: q.quote_id });
  const job: any = await w.buyer.client.jobs.launch({ preview_id: pv.preview_id, quote_id: q.quote_id, workload: { image: 'pytorch/pytorch:latest' } });
  return { q, pv, job };
}
