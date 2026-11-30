// Akash SDL for one GPU workload. GPU and audit syntax per the Akash SDL docs
// (gpu.attributes.vendor.nvidia[{model, ram}], placement.signedBy.anyOf).
import type { Sku } from '../../domain/types.ts';

export const AKASH_GPU: Record<Sku, { model: string; ram: string }> = {
  H100: { model: 'h100', ram: '80Gi' },
  H200: { model: 'h200', ram: '141Gi' },
};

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
