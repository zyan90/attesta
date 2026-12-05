// Akash SDL for one GPU workload. GPU and audit syntax per the Akash SDL docs
// (gpu.attributes.vendor.nvidia[{model, ram}], placement.signedBy.anyOf).
import { LOCKED } from '../../config.ts';
import type { Sku } from '../../domain/types.ts';

const ALL_GPUS: Record<Sku, { model: string; ram: string }> = {
  H100: { model: 'h100', ram: '80Gi' },
  H200: { model: 'h200', ram: '141Gi' },
  RTX4090: { model: 'rtx4090', ram: '24Gi' }, // test GPU (ENABLE_TEST_SKU=1)
};

/** Akash GPU attributes for the enabled SKUs only (LOCKED.skus): RTX4090 is absent unless ENABLE_TEST_SKU=1. */
export const AKASH_GPU: Readonly<Partial<Record<Sku, { model: string; ram: string }>>> = Object.fromEntries(LOCKED.skus.map((s) => [s, ALL_GPUS[s]]));

/** The RTX4090 test GPU gets its own smaller resources and one GPU per node; H100/H200 use AKASH_* settings. */
export const TEST_SKU_RESOURCES = { cpuPerGpu: 4, memGiPerGpu: 16, storageGi: 50, maxGpusPerNode: 1 } as const;

export function akashResources(sku: Sku, cfg: { cpuPerGpu: number; memGiPerGpu: number; storageGi: number }): { cpuPerGpu: number; memGiPerGpu: number; storageGi: number; maxGpusPerNode: number } {
  if (sku === 'RTX4090') return { ...TEST_SKU_RESOURCES };
  return { cpuPerGpu: cfg.cpuPerGpu, memGiPerGpu: cfg.memGiPerGpu, storageGi: cfg.storageGi, maxGpusPerNode: LOCKED.maxGpus };
}

/** Run when the buyer gives neither an image nor a command, so the default image stays up (sh -c "sleep 86400"). */
export const KEEP_ALIVE_COMMAND = 'sleep 86400';

export interface SdlInput {
  sku: Sku;
  gpus: number;
  image: string;
  command?: string;
  ports: number[];
  auditors: string[];
  maxUactPerBlock: number;
  cpuPerGpu: number;
  memGiPerGpu: number;
  storageGi: number;
}

const q = (s: string) => JSON.stringify(s); // YAML accepts JSON strings

export function buildSdl(i: SdlInput): string {
  if (!/^[\w.\-/:@]+$/.test(i.image)) throw new Error('invalid image reference');
  const gpu = AKASH_GPU[i.sku];
  if (!gpu) throw new Error(`sku ${i.sku} is not enabled`);
  const lines: string[] = [];
  lines.push('version: "2.0"', 'services:', '  job:', `    image: ${q(i.image)}`);
  if (i.command) lines.push('    command:', '      - "sh"', '      - "-c"', '    args:', `      - ${q(i.command)}`);
  if (i.ports.length) {
    lines.push('    expose:');
    for (const p of i.ports) lines.push(`      - port: ${p}`, `        as: ${p}`, '        to:', '          - global: true');
  }
  lines.push(
    'profiles:',
    '  compute:',
    '    job:',
    '      resources:',
    '        cpu:',
    `          units: ${i.cpuPerGpu * i.gpus}`,
    '        memory:',
    `          size: ${i.memGiPerGpu * i.gpus}Gi`,
    '        storage:',
    `          - size: ${i.storageGi}Gi`,
    '        gpu:',
    `          units: ${i.gpus}`,
    '          attributes:',
    '            vendor:',
    '              nvidia:',
    `                - model: ${gpu.model}`,
    `                  ram: ${gpu.ram}`,
    '  placement:',
    '    audited:',
  );
  if (i.auditors.length) {
    lines.push('      signedBy:', '        anyOf:');
    for (const a of i.auditors) lines.push(`          - ${q(a)}`);
  }
  lines.push(
    '      pricing:',
    '        job:',
    '          denom: uact',
    `          amount: ${Math.max(1, Math.floor(i.maxUactPerBlock))}`,
    'deployment:',
    '  job:',
    '    audited:',
    '      profile: job',
    '      count: 1',
  );
  return lines.join('\n') + '\n';
}
