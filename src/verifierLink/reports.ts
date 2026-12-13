// Usage reports for the onchain verifier: the provider's and the buyer's own account of a rental, committed (hidden)
// within 10 minutes of the job closing on the verifier, then revealed. The verifier compares the two reports field by
// field; with only one, the fields the other side would have reported stay `insufficient_evidence`.
//
// Both parties sign their commit with EIP-712 and the marketplace relays it (commitBySig), so neither needs gas on
// Robinhood Chain. Reveals are open to anyone, so the link reveals both after the commit window. Built on
// @attesta/core (vendored from zyan90/attesta-verifier), so the encoding is the verifier's own.
import { POLICY_FILE_V1, resolveSkuId, buildReport, commitTypedData, nodeRecordTypedData, randomSalt, registryDomain, reportDigest, typedDataSigner, uptimeOf, uuidSetHash, modelHash, type NodeRecord, type Report } from '@attesta/core';
import type { Hex } from 'viem';

export const PARTY = { provider: 0, buyer: 1 } as const;
/** Verifier policy v1: commits within 600 s of the close, reveals in the 600 s after that. */
export const COMMIT_WINDOW_S = 600;
export const REVEAL_WINDOW_S = 600;

/** A report as JSON (bigints as decimal text). */
export type ReportJson = Omit<Report, 'priceMicroPerHour' | 'chargedMicro'> & { priceMicroPerHour: string; chargedMicro: string };

const B32 = /^0x[0-9a-fA-F]{64}$/;
const U = (v: unknown, max: number) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max;

export const reportToJson = (r: Report): ReportJson => ({ ...r, priceMicroPerHour: r.priceMicroPerHour.toString(), chargedMicro: r.chargedMicro.toString() });

/** Parses and checks a report sent by a party; throws with the first bad field. */
export function reportFromJson(x: any): Report {
  if (!x || typeof x !== 'object') throw new Error('report must be an object');
  for (const k of ['salt', 'uuidSetHash', 'modelHash', 'outputHash'] as const) if (typeof x[k] !== 'string' || !B32.test(x[k])) throw new Error(`report.${k} must be 32 bytes of hex`);
  const ints: [string, number][] = [['gpuCount', 255], ['digestOk', 2], ['vramMib', 2 ** 32 - 1], ['tflopsMilli', 2 ** 32 - 1], ['startedAt', 2 ** 40], ['endedAt', 2 ** 40], ['billedS', 2 ** 32 - 1], ['uptimeBps', 10_000]];
  for (const [k, max] of ints) if (!U(x[k], max)) throw new Error(`report.${k} must be a whole number from 0 to ${max}`);
  for (const k of ['priceMicroPerHour', 'chargedMicro'] as const) if (typeof x[k] !== 'string' || !/^\d{1,20}$/.test(x[k])) throw new Error(`report.${k} must be a whole number as text`);
  return {
    salt: x.salt, uuidSetHash: x.uuidSetHash, modelHash: x.modelHash, outputHash: x.outputHash,
    gpuCount: x.gpuCount, digestOk: x.digestOk, vramMib: x.vramMib, tflopsMilli: x.tflopsMilli,
    startedAt: x.startedAt, endedAt: x.endedAt, billedS: x.billedS, uptimeBps: x.uptimeBps,
    priceMicroPerHour: BigInt(x.priceMicroPerHour), chargedMicro: BigInt(x.chargedMicro),
  };
}

export const digestOf = (r: Report): Hex => reportDigest(r);

/** The EIP-712 commit a party signs (JSON-safe: no bigints). */
export function commitTypedDataFor(chainId: number, registry: Hex, jobKey: Hex, party: 0 | 1, digest: Hex) {
  return commitTypedData(registryDomain(chainId, registry), jobKey, party, digest);
}

/** Who signed a commit; null when the signature does not parse. */
export async function commitSigner(chainId: number, registry: Hex, jobKey: Hex, party: 0 | 1, digest: Hex, signature: Hex): Promise<Hex | null> {
  try {
    return (await typedDataSigner(commitTypedDataFor(chainId, registry, jobKey, party, digest) as never, signature)) as Hex | null;
  } catch {
    return null;
  }
}

/** The window both reports state: the rental's start and end on Attesta, and the listed price. */
export interface ReportWindow {
  startedAt: number;
  endedAt: number;
  priceMicroPerHour: bigint;
}

/** What the provider agent reports: billed seconds and uptime are its healthy metered intervals inside the window. */
export function providerReport(i: { window: ReportWindow; intervals: readonly { start: number; end: number; healthy: boolean }[]; uuids: readonly string[]; gpuName: string; vramMib: number; tflopsMilli?: number; salt?: Hex }): Report {
  const healthy = i.intervals.filter((m) => m.healthy).map((m) => [m.start, m.end] as const);
  const { coveredS, uptimeBps } = uptimeOf(healthy, i.window.startedAt, i.window.endedAt);
  return buildReport({ uuids: i.uuids, gpuName: gpuNameForReport(i.gpuName), vramMib: i.vramMib, tflopsMilli: i.tflopsMilli ?? 0, startedAt: i.window.startedAt, endedAt: i.window.endedAt, billedS: coveredS, uptimeBps, priceMicroPerHour: i.window.priceMicroPerHour, salt: i.salt ?? randomSalt() });
}

/** The buyer's own GPU readings from inside the rental (daemons/buyer-observer.ts). */
export interface BuyerObservation {
  uuids: string[];
  gpuName: string;
  vramMib: number;
  /** [from, to] unix seconds when the buyer saw every expected GPU */
  up: [number, number][];
  /** the buyer's own measured dense FP16 throughput, milli-TFLOPS (0: not measured) */
  tflopsMilli?: number;
}

/** What the buyer reports: the GPUs it read itself, the uptime it saw, and the billing it was given. */
export function buyerReport(i: { window: ReportWindow; observation: BuyerObservation; billedS: number; salt: Hex }): Report {
  if (!i.observation.uuids.length) throw new Error('no GPUs observed');
  const { uptimeBps } = uptimeOf(i.observation.up, i.window.startedAt, i.window.endedAt);
  return buildReport({ uuids: i.observation.uuids, gpuName: gpuNameForReport(i.observation.gpuName), vramMib: i.observation.vramMib, tflopsMilli: i.observation.tflopsMilli ?? 0, startedAt: i.window.startedAt, endedAt: i.window.endedAt, billedS: i.billedS, uptimeBps, priceMicroPerHour: i.window.priceMicroPerHour, salt: i.salt });
}

export const newSalt = (): Hex => randomSalt();

/**
 * The GPU name a report states. The registry knows a GPU only by an alias in its table, which at deployment holds
 * one name per SKU ("h100", "h200"), not the full nvidia-smi name ("NVIDIA H100 ..."). So the name is mapped with the
 * verifier's own offchain rule (resolveSkuId: an exact alias, else the SKU name inside the nvidia-smi name) to the
 * SKU's alias; a name it cannot place is kept as read, and compares as a mismatch. Once real nvidia-smi names are
 * added as aliases (setAlias, through the timelock), exact names pass through unchanged.
 */
export function gpuNameForReport(nvidiaSmiName: string): string {
  if (POLICY_FILE_V1.aliases.some((a) => modelHash(a.name) === modelHash(nvidiaSmiName))) return nvidiaSmiName; // already an alias
  const skuId = resolveSkuId(nvidiaSmiName);
  return POLICY_FILE_V1.aliases.find((a) => a.skuId === skuId)?.name ?? nvidiaSmiName;
}

/** A provider node's record on the verifier, and the typed data its agent key signs (registerNodeBySig). */
export function nodeRecordFor(i: { agent: Hex; marketId: number; uuids: readonly string[]; gpuName: string; vramMib: number; priceMicroPerHour: bigint; nonce: number }): NodeRecord {
  return { agent: i.agent, marketId: i.marketId, uuidSetHash: uuidSetHash(i.uuids), modelHash: modelHash(gpuNameForReport(i.gpuName)), gpuCount: i.uuids.length, vramMib: i.vramMib, priceMicroPerHour: i.priceMicroPerHour, nonce: i.nonce };
}
export const nodeTypedDataFor = (chainId: number, registry: Hex, n: NodeRecord) => nodeRecordTypedData(registryDomain(chainId, registry), n);
export async function nodeSigner(chainId: number, registry: Hex, n: NodeRecord, signature: Hex): Promise<Hex | null> {
  try {
    return (await typedDataSigner(nodeTypedDataFor(chainId, registry, n) as never, signature)) as Hex | null;
  } catch {
    return null;
  }
}

/** Typed data as JSON (bigints as text), for a wallet in a browser or another process to sign. */
export const typedDataJson = (td: unknown) => JSON.parse(JSON.stringify(td, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
