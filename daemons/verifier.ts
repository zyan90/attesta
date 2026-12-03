// One verifier seat of the 2-of-3 panel, as its own service with its own persistent key.
//
//   VERIFIER_SEAT=0|1|2  VERIFIER_PRIVATE_KEY=0x...  [PORT=8081]  [VERIFIER_TOKEN=...]
//   [AKASH_API_KEY=... to re-read Akash leases itself]           node daemons/verifier.ts
//
// Seat 0 is the disclosed Attesta seat. Private network only (no public domain):
//   GET  /health -> { address, seat, seat_label, akash_leases }
//   POST /vote   -> a Vote signed by this seat, after re-running the attestation / meter / liveness
//                   checks itself on the raw evidence, with its own clock (src/trust/verdict.ts)
// It holds no funds and sends no transactions. The key never leaves the process and is never logged.
process.env.TZ = 'UTC';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { signerFromKey, type Signer } from '../src/trust/signing.ts';
import { signVote, type VoteRequest } from '../src/trust/verdict.ts';
import { registerEvidenceVerifier } from '../src/trust/attestation.ts';
import { NrasGpuVerifier } from '../src/trust/nras.ts';
import { HttpRunpod, type RunpodClient } from '../src/adapters/runpod/client.ts';
import { verifyRunpodPod } from '../src/adapters/runpod/adapter.ts';
import { HttpAkash, type AkashClient } from '../src/adapters/akash/client.ts';
import { isEligibleAkashProvider, verifyAkashLease, type EligibilityRules } from '../src/adapters/akash/lease.ts';
import { systemClock, type Clock } from '../src/lib/util.ts';

const KINDS = ['attest_ok', 'attest_fail', 'meter_ok', 'meter_fail', 'pause_stream', 'resume_stream'];
const PAIRS: Record<string, string> = { attest_ok: 'attest_fail', meter_ok: 'meter_fail', resume_stream: 'pause_stream' };

export interface VerifierOptions {
  seat: number;
  privateKey: string;
  token?: string;
  clock?: Clock;
  /** Akash access so this seat re-reads leases itself; without it, lease evidence is voted down. */
  akash?: { client: AkashClient; rules: EligibilityRules };
  /** NVIDIA GPU attestation: this seat sends GPU evidence to NRAS itself (GPU_ATTESTATION=nras). */
  nras?: { url?: string; serviceKey?: string };
  /** RunPod access so this seat re-reads pods itself; without it, RunPod pod evidence is voted down. */
  runpod?: RunpodClient;
  log?: (m: string) => void;
}

/** Build the seat (exported for tests: three fake seats run in one process). */
export function createVerifier(o: VerifierOptions): { server: Server; signer: Signer; seat: number } {
  if (![0, 1, 2].includes(o.seat)) throw new Error('VERIFIER_SEAT must be 0, 1 or 2');
  // a seat's identity must survive restarts: no generated keys here, ever
  const signer = signerFromKey(o.privateKey);
  const clock = o.clock ?? systemClock;
  const seatLabel = o.seat === 0 ? 'attesta' : 'independent';
  const log = o.log ?? ((m: string) => console.log(JSON.stringify({ at_utc: new Date().toISOString(), seat: o.seat, msg: m })));

  if (o.nras) registerEvidenceVerifier(new NrasGpuVerifier({ ...o.nras, now: () => clock.now() }));
  if (o.runpod) {
    const rp = o.runpod;
    registerEvidenceVerifier({ platforms: ['runpod_pod'], verify: (r, ctx) => verifyRunpodPod(r, ctx, rp) });
  }
  if (o.akash) {
    let eligible: string[] = [];
    let at = 0;
    const owners = async () => {
      if (Date.now() - at > 5 * 60_000) {
        eligible = (await o.akash!.client.providers()).filter((p) => isEligibleAkashProvider(p, o.akash!.rules)).map((p) => p.owner);
        at = Date.now();
      }
      return eligible;
    };
    registerEvidenceVerifier({
      platforms: ['akash_lease'],
      verify: async (r) => {
        const list = await owners();
        return verifyAkashLease(r, o.akash!.client, (owner) => list.includes(owner));
      },
    });
  }

  const authorized = (req: IncomingMessage) => {
    if (!o.token) return true;
    const got = Buffer.from(String(req.headers.authorization ?? ''));
    const want = Buffer.from(`Bearer ${o.token}`);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const send = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));

  const server = createServer(async (req, res) => {
    try {
      if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && req.url === '/health') return send(res, 200, { address: signer.address, seat: o.seat, seat_label: seatLabel, akash_leases: !!o.akash, time_utc: new Date(clock.now()).toISOString() });
      if (req.method === 'POST' && req.url === '/vote') {
        let raw = '';
        for await (const c of req) {
          raw += c;
          if (raw.length > 512_000) return send(res, 413, { error: 'too_large' });
        }
        let r: VoteRequest;
        try {
          r = JSON.parse(raw);
        } catch {
          return send(res, 400, { error: 'bad_json' });
        }
        if (!r || typeof r.subject !== 'string' || !r.subject || r.subject.length > 300 || !KINDS.includes(r.okKind) || PAIRS[r.okKind] !== r.failKind || !r.evidence || typeof r.evidence !== 'object') return send(res, 400, { error: 'bad_request' });
        const vote = await signVote(signer, seatLabel, r, clock.now());
        log(`${vote.kind} ${r.subject}${vote.reason ? ` (${vote.reason})` : ''}`);
        return send(res, 200, vote);
      }
      return send(res, 404, { error: 'not_found' });
    } catch (e) {
      log(`error: ${(e as Error).message}`);
      return send(res, 500, { error: 'internal' });
    }
  });
  return { server, signer, seat: o.seat };
}

async function main() {
  const seat = Number(process.env.VERIFIER_SEAT);
  const key = process.env.VERIFIER_PRIVATE_KEY ?? '';
  if (!key) throw new Error('VERIFIER_PRIVATE_KEY is required: each seat keeps one persistent key (its address is its identity on receipts)');
  const token = process.env.VERIFIER_TOKEN ?? '';
  // a seat signs whatever evidence it is sent: only the API (holding the shared token) may ask it
  if (token.length < 24 && process.env.VERIFIER_ALLOW_NO_TOKEN !== 'local-only') throw new Error('VERIFIER_TOKEN is required (24+ random characters, the same on the API and all three seats)');
  const akashKey = process.env.AKASH_API_KEY ?? '';
  const v = createVerifier({
    seat,
    privateKey: key,
    ...(token ? { token } : {}),
    ...(process.env.RUNPOD_API_KEY ? { runpod: new HttpRunpod(process.env.RUNPOD_API_BASE || 'https://api.runpod.io', process.env.RUNPOD_API_KEY) } : {}),
    ...(process.env.GPU_ATTESTATION === 'nras' ? { nras: { ...(process.env.NRAS_GPU_URL ? { url: process.env.NRAS_GPU_URL } : {}), ...(process.env.NVIDIA_ATTESTATION_SERVICE_KEY ? { serviceKey: process.env.NVIDIA_ATTESTATION_SERVICE_KEY } : {}) } } : {}),
    ...(akashKey
      ? { akash: { client: new HttpAkash(process.env.AKASH_API_BASE || 'https://console-api.akash.network', akashKey), rules: { minUptime7d: Number(process.env.AKASH_MIN_UPTIME_7D || 0.9), allowlist: (process.env.AKASH_PROVIDER_ALLOWLIST ?? '').split(',').filter(Boolean), auditors: (process.env.AKASH_AUDITORS ?? 'akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63').split(',').filter(Boolean) } } }
      : {}),
  });
  const port = Number(process.env.PORT || 8081);
  await new Promise<void>((ok) => v.server.listen(port, '0.0.0.0', ok));
  console.log(JSON.stringify({ at_utc: new Date().toISOString(), msg: `verifier seat ${seat} (${seat === 0 ? 'Attesta' : 'independent'}) ${v.signer.address} on :${port}${akashKey ? ', re-reads Akash leases' : ', no Akash access: lease evidence is voted down'}` }));
  const stop = () => v.server.close(() => process.exit(0));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`verifier failed to start: ${(e as Error).message}`);
    process.exit(1);
  });
}
