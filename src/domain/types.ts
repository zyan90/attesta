import type { PriceCheck, PriceCheckMode } from '../priceIndex/flopx.ts';
/** RTX4090 is the test GPU: accepted only when ENABLE_TEST_SKU=1 (LOCKED.skus). */
export type Sku = 'H100' | 'H200' | 'RTX4090';
export type TrustClass = 'aggregated' | 'bonded_attested' | 'confidential';
export type Source = 'direct' | 'akash';

export interface AttestationRecord {
  hash: string;
  platform: 'gpu' | 'platform' | 'tdx' | 'sev_snp' | 'nvidia_cc' | 'akash_lease';
  measurement: string;
  nonce: string;
  at: number;
  verified: boolean;
  reason?: string;
}

/** GPU form factor, where it changes the price (an H100 SXM, PCIe or NVL). Unknown means the SKU's default (SXM). */
export type GpuInterface = 'sxm' | 'pcie' | 'nvl';

export interface ProviderNode {
  nodeId: string;
  sku: Sku;
  gpus: number;
  gpuUuids: string[];
  priceNetPerGpuHour: string; // USDG
  gpuInterface?: GpuInterface;
  available: boolean;
  measurement: string; // registered measurement the attestation must match
  lastAttestation?: AttestationRecord;
  busyJobId?: string;
  reservedUntil?: number;
  reservedFor?: string; // quote id
  reservedBy?: string; // wallet the hold belongs to (only it can launch on the hold)
}

export interface Provider {
  id: string;
  wallet: string;
  payoutWallet: string;
  agentKey: string; // address whose signatures we accept for meters/attestations
  source: Source;
  trustClass: TrustClass;
  region: string;
  listed: boolean;
  delistReason?: string;
  bond?: { agreementId: string; amountUsdg: string; verifiedAt: number };
  nodes: ProviderNode[];
  lastHeartbeatAt?: number;
  score: { verifiedIntervals: number; failedIntervals: number; failovers: number; slashes: number };
  createdAt: number;
}

export interface LineItems {
  providerNetUsdg: string;
  attestaFeeUsdg: string;
  attestaFeeBps: number;
  totalUsdg: string;
  bullFeeEstimateUsd: string; // paid by the buyer in ETH on top
  bullStreams: number;
}

export interface Quote {
  id: string;
  providerId: string;
  nodeId: string;
  sku: Sku;
  gpuInterface?: GpuInterface;
  gpus: number;
  trustClass: TrustClass;
  source: Source;
  region: string;
  hours: number | null;
  capUsdg: string | null;
  feeBps: number;
  netPerHourUsdg: string; // all GPUs
  feePerHourUsdg: string;
  intervalSeconds: number;
  plannedIntervals: number;
  lineItems: LineItems;
  maxExposureUsdg: string;
  createdAt: number;
  expiresAt: number;
  /** FLOPX price check at quote time (informational on the quote itself) */
  priceCheck?: PriceCheck;
}

export type PreviewAction = 'reserve' | 'launch' | 'extend' | 'close';

export interface Preview {
  id: string;
  wallet: string;
  apiKeyId: string;
  action: PreviewAction;
  quoteId?: string;
  jobId?: string;
  extraHours?: number;
  policyHash: string;
  allowed: boolean;
  denials: string[];
  lineItems: LineItems | null;
  maxExposureUsdg: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  /** FLOPX price check for reserve and launch previews */
  priceCheck?: PriceCheck;
}

export interface Policy {
  id: string; // wallet
  hourlyCapUsdg: string;
  sessionCapUsdg: string;
  dailyCapUsdg: string;
  maxHoursPerJob: number;
  maxUsdgPerJob: string;
  allowTrustClasses: TrustClass[];
  allowSkus: Sku[];
  maxMutationsPerHour: number;
  requirePreview: true;
  /** FLOPX price check before funding: off | flag (default, information only) | block (refuse above the index or without a reading) */
  priceCheck?: PriceCheckMode;
  /** percent above the FLOPX index still counted as fair, 0-100 (default FLOPX_DEFAULT_TOLERANCE_PCT) */
  priceTolerancePct?: number;
}

export interface BullStep {
  name: string;
  transaction: { chainId: number; from: string; to: string; value: string | number; data: string };
}

export type StreamStatus = 'awaiting_funding' | 'active' | 'paused' | 'cancelled' | 'completed' | 'abandoned';

export interface StreamRef {
  key: string; // 'fee' | 'slice:<n>'
  kind: 'provider' | 'fee';
  intervalIndex?: number;
  payee: string;
  amountUsdg: string;
  durationSeconds: number;
  steps: BullStep[];
  bullFeeUsd: string;
  quoteExpiresAt: number;
  deadline: number; // must be funded by
  preparedAt?: number; // when Attesta asked Bull for the transactions (a funded stream may not start earlier)
  status: StreamStatus;
  streamId?: string;
  txHashes?: string[];
  fundedAt?: number;
  start?: number;
  end?: number;
  vestedUsdg?: string;
  unvestedUsdg?: string;
  /** Last time a pause was attempted (retries are at most every 15 s). */
  pauseTriedAt?: number;
}

export interface Vote {
  voter: string;
  seat: 'attesta' | 'independent';
  kind: 'attest_ok' | 'attest_fail' | 'meter_ok' | 'meter_fail' | 'pause_stream' | 'resume_stream' | 'credit_buyer';
  subject: string; // 'attest:<hash>' | 'interval:<n>' | 'live:<ts>'
  reason?: string;
  signature: string;
  at: number;
}

export interface Meter {
  job_id: string;
  interval_index: number;
  interval_start: number; // unix seconds
  interval_end: number;
  gpu_uuids: string[];
  gpu_model: string;
  utilization_sm_avg: number;
  hbm_used_avg: number;
  power_avg_w: number;
  ecc_uncorrected: number;
  health: 'pass' | 'warn' | 'fail';
  attestation_quote_hash: string;
  nonce: string;
}

export interface SignedMeter {
  meter: Meter;
  signature: string;
  signer: string;
  hash: string;
  receivedAt: number;
}

export interface Interval {
  index: number;
  providerId: string;
  netUsdg: string;
  state: 'awaiting_funding' | 'streaming' | 'verified' | 'failed' | 'cancelled';
  start?: number;
  end?: number;
  meter?: SignedMeter;
  votes: Vote[];
}

export type JobState =
  | 'reserved' | 'bond_ready' | 'expired' | 'blocked' | 'funded' | 'provisioning' | 'attesting' | 'running'
  | 'degraded' | 'streaming' | 'slice_verified' | 'paused' | 'failover' | 'disputed' | 'closing'
  | 'settled' | 'refunded' | 'credit_issued';

export interface Transition {
  at: number;
  from: JobState | null;
  to: JobState;
  actor: string;
  reason: string;
}

export interface Job {
  /** FLOPX price checks: at quote time and again right before the streams were prepared */
  priceChecks?: { quote: PriceCheck | null; pre_funding: PriceCheck | null };
  id: string;
  state: JobState;
  buyer: string;
  apiKeyId: string;
  providerId: string;
  nodeId: string;
  sku: Sku;
  gpus: number;
  trustClass: TrustClass;
  region: string;
  feeBps: number;
  netPerHourUsdg: string;
  feePerHourUsdg: string;
  intervalSeconds: number;
  plannedIntervals: number;
  authorizedUsdg: string; // net + fee authorized by previews so far
  /** Each addition to authorizedUsdg (launch, extension, failover) with its time: the daily cap counts these. Absent on older jobs. */
  authorizations?: { at: number; usdg: string }[];
  policyHash: string;
  previewIds: string[];
  quoteId: string;
  workload: Workload;
  streams: StreamRef[];
  /** Akash adapter state when the job runs on resold Akash capacity. */
  akash?: import('../adapters/akash/adapter.ts').AkashJobState;
  /** How the buyer reaches the workload (Akash: service URIs / forwarded ports). */
  access?: { kind: 'akash'; provider: string; dseq: string; uris: string[]; forwarded_ports: Record<string, unknown> };
  /** Last time the job's backend was confirmed live (aggregated supply; direct hosts use heartbeats). */
  lastLiveAt?: number;
  intervals: Interval[];
  attestation?: AttestationRecord;
  attestationNonce: string;
  attestVotes: Vote[];
  liveVotes: Vote[];
  history: Transition[];
  failovers: { from: string; to: string; at: number; reason: string }[];
  creditsUsdg: string;
  closeReason?: string;
  provisionDeadline?: number;
  /** Last error of the aggregated backend while provisioning: the same step failing for over 120 s aborts. */
  provisionError?: { step: string; message: string; firstAt: number; lastAt: number; count: number };
  /** Last time a credit_issued job's streams were re-read from Bull. */
  reconciledAt?: number;
  receiptHash?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Workload {
  image?: string;
  command?: string;
  ports?: number[];
}

export interface Credit {
  id: string;
  wallet: string;
  amountUsdg: string;
  reason: string;
  jobId: string;
  createdAt: number;
  /** Legacy field, never set: credits are not applied to later jobs. */
  consumedBy?: string;
  /** Paid back: the verified USDG transfer from the treasury (src/settlement/creditPayout.ts). */
  paid?: { tx: string; at: number };
}

export interface ApiKey {
  id: string; // sha256 of the secret
  wallet: string;
  label: string;
  kind: 'buyer' | 'provider';
  createdAt: number;
  revoked?: boolean;
}

export const TERMINAL: ReadonlySet<JobState> = new Set(['settled', 'refunded', 'credit_issued', 'expired', 'blocked']);
