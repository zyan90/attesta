// Provider-agent logic, shared by the daemon and the demo. Builds and signs attestation
// reports and meter_v1 records, and reads GPU telemetry from nvidia-smi when present.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import type { Signer } from '../src/trust/signing.ts';
import type { AttestationReport } from '../src/trust/attestation.ts';
import type { Meter } from '../src/domain/types.ts';

const run = promisify(execFile);

export interface GpuSample {
  uuid: string;
  name: string;
  util: number;
  memUsedMiB: number;
  powerW: number;
  eccUncorrected: number;
}

/** One telemetry sample per GPU via nvidia-smi (DCGM exporter is the production source). */
export async function sampleGpus(): Promise<GpuSample[] | null> {
  try {
    const { stdout } = await run('nvidia-smi', ['--query-gpu=uuid,name,utilization.gpu,memory.used,power.draw,ecc.errors.uncorrected.volatile.total', '--format=csv,noheader,nounits'], { timeout: 10_000 });
    return stdout.trim().split('\n').filter(Boolean).map((l) => {
      const [uuid, name, util, mem, power, ecc] = l.split(',').map((x) => x.trim());
      const n = (v?: string) => (v && !/N\/A|Not Supported/i.test(v) ? Number(v) : 0);
      return { uuid: uuid!, name: name!, util: n(util), memUsedMiB: n(mem), powerW: n(power), eccUncorrected: n(ecc) };
    });
  } catch {
    return null;
  }
}

export function simulatedSamples(uuids: string[], model: string): GpuSample[] {
  return uuids.map((uuid) => ({ uuid, name: `NVIDIA ${model} 80GB HBM3`, util: 85 + Math.random() * 10, memUsedMiB: 60_000, powerW: 600, eccUncorrected: 0 }));
}

export async function signedReport(signer: Signer, r: Omit<AttestationReport, 'issued_at'>, nowS: number) {
  const report: AttestationReport = { ...r, issued_at: nowS };
  return { report, signature: await signer.sign('attestation_v1', report) };
}

export async function signedMeter(signer: Signer, m: Omit<Meter, 'nonce' | 'utilization_sm_avg' | 'hbm_used_avg' | 'power_avg_w' | 'ecc_uncorrected' | 'health' | 'gpu_model'>, samples: GpuSample[]) {
  const mine = samples.filter((s) => m.gpu_uuids.includes(s.uuid));
  const avg = (f: (s: GpuSample) => number) => (mine.length ? mine.reduce((a, s) => a + f(s), 0) / mine.length : 0);
  const ecc = mine.reduce((a, s) => a + s.eccUncorrected, 0);
  const meter: Meter = {
    ...m,
    gpu_model: mine[0]?.name ?? 'unknown',
    utilization_sm_avg: Math.round(avg((s) => s.util) * 10) / 10,
    hbm_used_avg: Math.round(avg((s) => s.memUsedMiB)),
    power_avg_w: Math.round(avg((s) => s.powerW)),
    ecc_uncorrected: ecc,
    health: !mine.length ? 'fail' : ecc > 0 ? 'fail' : 'pass',
    nonce: randomBytes(16).toString('hex'),
  };
  return { meter, signature: await signer.sign('meter_v1', meter) };
}
