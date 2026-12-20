// The Attesta marketplace engine. Pure orchestration over the store, Bull, the executor and
// the verifier panel. The REST API, MCP server and tests all drive this one class.
//
// Settlement per job (brief §3.2 Conflict A, §5.1.2):
//   - one Attesta fee stream for the planned duration (buyer -> treasury), refundable on early close
//   - one provider stream per interval (buyer -> provider payout), opened only after the previous
//     interval verified; buyer exposure is never more than one interval
//   - the executor is the arbiter on every stream: it pauses within seconds of a failed check,
//     the buyer cancels to recover unvested USDG. Attesta never holds funds.
import { randomBytes } from 'node:crypto';
import { LOCKED, skuList, type Config } from '../config.ts';
import { fromRaw, sum, toRaw, type Raw } from '../lib/money.ts';
import type { Store } from '../lib/store.ts';
import { AppError, bad, conflict, forbidden, hashOf, isAddress, newId, notFound, sameAddr, sha256, utcMs, utcS, type Clock } from '../lib/util.ts';
import { MAX_HOURS, plan, planIntervals, takeBps } from '../domain/pricing.ts';
import { defaultPolicy, effectiveJobCap, evaluate, isTightening, policyHash } from '../domain/policy.ts';
import { isTerminal, transition } from '../domain/stateMachine.ts';
import type {
  ApiKey, Credit, Interval, Job, JobState, Meter, Policy, Preview, PreviewAction, Provider, ProviderNode, Quote, Sku, StreamRef, TrustClass, Vote, Workload,
  GpuInterface,
} from '../domain/types.ts';
import { isOpen } from '../settlement/creditPayout.ts';
import { verifyFundedStream, type BullClient, type BullStream } from '../settlement/bull.ts';
import type { Executor } from '../settlement/executor.ts';
import { asBullStream, type StreamIndex } from '../settlement/indexer.ts';
import type { TxOutcome } from '../settlement/confirmer.ts';
import type { Observability } from '../lib/observability.ts';
import { checkAttestation, type AttestationReport } from '../trust/attestation.ts';
import { meterHash } from '../trust/metering.ts';
import { PANEL_DISCLOSURE, type VerifierPanel } from '../trust/panel.ts';
import type { LiveEvidence } from '../trust/verdict.ts';
import { geoBlocked as geoDecision, screenWallet, type SanctionsSource } from '../trust/screening.ts';
import { verifyText } from '../trust/signing.ts';
import { describe as describePrice, flopxGpu, judge, perGpuHour, priceKey, rebase, type FlopxIndex, type PriceCheck, type PriceCheckMode } from '../priceIndex/flopx.ts';

const C = { jobs: 'jobs', quotes: 'quotes', previews: 'previews', providers: 'providers', policies: 'policies', keys: 'api_keys', challenges: 'challenges', credits: 'credits', receipts: 'receipts', mutations: 'mutations', meterNonces: 'meter_nonces', usedStreams: 'used_streams' };
const METER_GRACE_S = 90;
/** How long a request waits for another instance to release a job/node lock before answering 409. */
const LOCK_WAIT_MS = 10_000;
/** Policy changes as signed and compared: keys sorted, values as validated. */
const canonicalChanges = (c: Partial<Policy>) => JSON.stringify(Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b))));
/** Spend previews one wallet may create per hour (close previews are never limited: closing only stops spending). */
export const PREVIEWS_PER_HOUR = 120;
/** A failover candidate was taken by someone else between listing and taking it: try the next one. */
class NodeTaken extends Error {}

export interface Deps {
  cfg: Config;
  store: Store;
  clock: Clock;
  bull: BullClient;
  executor: Executor;
  panel: VerifierPanel;
  sanctions: SanctionsSource;
  /** Source of truth for stream funding (the Ponder index of the pinned Bull contracts). */
  index: StreamIndex;
  log?: (msg: string, extra?: unknown) => void;
  /** Operator paging hook (Sev-0: a stream that should be paused may still be vesting). */
  onAlert?: (a: Alert) => void;
  /** Metrics, structured logs and Sentry (no-op recorder when not wired). */
  obs?: Observability;
  /** FLOPX GPU price index (src/priceIndex); without it every price check is skipped */
  priceIndex?: FlopxIndex;
}

export interface Alert {
  severity: 'sev0';
  kind: 'pause_failed' | 'pause_broadcast_failed';
  job_id: string;
  stream_id: string;
  message: string;
  at_utc: string;
}

export interface Caller {
  key: ApiKey;
  country?: string | null;
}

export class Market {
  d: Deps;
  constructor(d: Deps) {
    this.d = d;
    this.bindExecutor(d.executor);
  }

  /** Use this executor and listen for its pause outcomes (mined, late, or not mined in time). */
  bindExecutor(e: Executor) {
    this.d.executor = e;
    e.onOutcome?.((o) => {
      if (e !== this.d.executor) return;
      void this.pauseOutcome(o).catch((err) => this.log(`pause outcome for ${o.streamId} failed: ${(err as Error).message}`));
    });
  }

  /** When each alert (kind, job, stream, message) was last raised: the same one at most once a minute. */
  private alertedAt = new Map<string, number>();

  /** Sev-0: logged, kept in the audit log, and sent to the onAlert hook (the same alert at most once a minute). */
  alert(a: Omit<Alert, 'severity' | 'at_utc'>) {
    const key = `${a.kind}|${a.job_id}|${a.stream_id}|${a.message}`;
    const last = this.alertedAt.get(key);
    if (last !== undefined && this.now - last < 60_000) return;
    for (const [k, at] of this.alertedAt) if (this.now - at >= 60_000) this.alertedAt.delete(k);
    this.alertedAt.set(key, this.now);
    const full: Alert = { severity: 'sev0', ...a, at_utc: new Date(this.now).toISOString() };
    this.log(`SEV0 ${a.kind} for stream ${a.stream_id} on ${a.job_id}: ${a.message}`);
    this.d.store.audit('executor', 'alert.sev0', a.job_id, full);
    this.d.obs?.sev0(a.kind, a.message, { job_id: a.job_id, stream_id: a.stream_id });
    try {
      this.d.onAlert?.(full);
    } catch (e) {
      this.log(`onAlert hook failed: ${(e as Error).message}`);
    }
  }

  private async pauseOutcome(o: TxOutcome) {
    if (o.kind !== 'pause') return;
    const owner = this.d.store.list<Job>(C.jobs, (j) => j.streams.some((s) => s.streamId === o.streamId))[0];
    if (!owner) return;
    await this.locked(`job:${owner.id}`, async () => {
      const job = this.getJobDoc(owner.id);
      const s = job.streams.find((x) => x.streamId === o.streamId);
      if (!s) return;
      if (o.ok) {
        this.d.obs?.observe('attesta_pause_lag_seconds', (o.at - o.sentAt) / 1000);
        this.d.store.audit('executor', o.late ? 'stream.pause_confirmed_late' : 'stream.pause_confirmed', job.id, { stream: o.streamId, tx: o.hash, nonce: o.nonce });
        if (o.late) this.log(`pause for stream ${o.streamId} on ${job.id} was mined late (${o.hash})`);
        if (s.status === 'active') s.status = 'paused';
      } else {
        this.d.store.audit('executor', 'stream.pause_failed', job.id, { stream: o.streamId, error: o.reason, nonce: o.nonce, final: o.final });
        this.alert({ kind: 'pause_failed', job_id: job.id, stream_id: o.streamId, message: o.reason || 'pause not confirmed (the confirmer gave no error text)' });
        // not known to be paused: the next pauseAll will act on it again (a still-pending copy is reused)
        if (s.status === 'paused') s.status = 'active';
      }
      this.d.store.put(C.jobs, job);
    });
  }
  get now() {
    return this.d.clock.now();
  }
  get nowS() {
    return Math.floor(this.d.clock.now() / 1000);
  }
  log(msg: string, extra?: unknown) {
    this.d.log?.(msg, extra);
  }

  // ------------------------------------------------------------------ auth (sign-in with wallet)
  /**
   * A message for the wallet to sign. Sign-in by default. With `loosen`, a policy-change challenge
   * instead: its message states the exact changes, it only approves those changes on PUT /v1/policy,
   * and it can never be used to sign in (nor a sign-in message to loosen a policy).
   */
  challenge(wallet: string, kind: 'buyer' | 'provider' = 'buyer', loosen?: { changes: unknown }) {
    if (!isAddress(wallet)) throw bad('bad_wallet', 'wallet must be a 0x address');
    const nonce = randomBytes(16).toString('hex');
    const tail = `Chain ID: ${LOCKED.chainId}\nNonce: ${nonce}\nIssued At: ${new Date(this.now).toISOString()}`;
    if (loosen) {
      const changes = canonicalChanges(this.policyChanges(loosen.changes));
      if (changes === '{}') throw bad('bad_policy', 'changes must name at least one policy field');
      const message = `Attesta: loosen spend policy\nWallet: ${wallet}\nChanges: ${changes}\n${tail}`;
      this.d.store.put(C.challenges, { id: nonce, wallet, kind, purpose: 'loosen_policy', changes, message, expiresAt: this.now + 10 * 60_000 });
      return { nonce, message };
    }
    const message = `Attesta sign-in\nWallet: ${wallet}\nRole: ${kind}\n${tail}`;
    this.d.store.put(C.challenges, { id: nonce, wallet, kind, message, expiresAt: this.now + 10 * 60_000 });
    return { nonce, message };
  }

  async login(nonce: string, signature: string, label = 'default') {
    const ch = this.d.store.get<{ id: string; wallet: string; kind: 'buyer' | 'provider'; purpose?: string; message: string; expiresAt: number }>(C.challenges, nonce);
    if (!ch || ch.expiresAt < this.now) throw bad('challenge_expired', 'sign-in challenge missing or expired');
    if (ch.purpose) throw bad('wrong_challenge', 'this challenge approves a policy change; get a sign-in challenge to sign in');
    if (!(await verifyText(ch.message, signature, ch.wallet))) throw forbidden('bad_signature', 'signature does not match wallet');
    this.d.store.delete(C.challenges, nonce);
    const secret = `atk_${randomBytes(24).toString('base64url')}`;
    const key: ApiKey = { id: sha256(secret), wallet: ch.wallet.toLowerCase(), label, kind: ch.kind, createdAt: this.now };
    this.d.store.put(C.keys, key);
    if (!this.d.store.get(C.policies, key.wallet)) this.d.store.put(C.policies, defaultPolicy(key.wallet));
    return { api_key: secret, wallet: key.wallet, kind: key.kind };
  }

  authenticate(secret: string | undefined): ApiKey {
    const key = secret ? this.d.store.get<ApiKey>(C.keys, sha256(secret)) : undefined;
    if (!key || key.revoked) throw new AppError(401, 'unauthorized', 'missing or invalid API key');
    return key;
  }

  /** Test/dev helper: issue a key without a signature. Never exposed over HTTP. */
  issueKeyUnsafe(wallet: string, kind: 'buyer' | 'provider' = 'buyer') {
    const secret = `atk_${randomBytes(24).toString('base64url')}`;
    const key: ApiKey = { id: sha256(secret), wallet: wallet.toLowerCase(), label: 'dev', kind, createdAt: this.now };
    this.d.store.put(C.keys, key);
    if (!this.d.store.get(C.policies, key.wallet)) this.d.store.put(C.policies, defaultPolicy(key.wallet));
    return { secret, key };
  }

  // ------------------------------------------------------------------ policy
  getPolicy(wallet: string): Policy {
    const p = this.d.store.get<Policy>(C.policies, wallet.toLowerCase()) ?? defaultPolicy(wallet);
    // policies stored before the price check existed get its defaults
    return { ...p, priceCheck: p.priceCheck ?? 'flag', priceTolerancePct: p.priceTolerancePct ?? this.d.cfg.flopx.defaultTolerancePct };
  }

  /**
   * Tightening is immediate. Loosening needs a fresh wallet signature: get a challenge from
   * POST /v1/auth/challenge, sign its message, and pass { reauth: { nonce, signature } }.
   */
  async setPolicy(caller: Caller, input: Record<string, unknown>): Promise<Policy> {
    const cur = this.getPolicy(caller.key.wallet);
    const next = this.policyChanges(input);
    if (!isTightening(cur, next)) {
      const re = input.reauth as { nonce?: string; signature?: string } | undefined;
      const how = 'loosening a policy needs a fresh wallet signature: POST /v1/auth/challenge { wallet, purpose: "loosen_policy", changes } for exactly these changes, sign its message, and pass reauth: { nonce, signature }';
      if (!re?.nonce || !re.signature) throw forbidden('reauth_required', how);
      const ch = this.d.store.get<{ id: string; wallet: string; purpose?: string; changes?: string; message: string; expiresAt: number }>(C.challenges, re.nonce);
      if (!ch || ch.expiresAt < this.now || !sameAddr(ch.wallet, caller.key.wallet)) throw forbidden('reauth_required', 'reauth challenge missing or expired');
      // a sign-in signature never approves a policy change, and an approval covers only the changes it names
      if (ch.purpose !== 'loosen_policy' || ch.changes !== canonicalChanges(next)) throw forbidden('reauth_required', `the signed challenge does not approve these changes; ${how}`);
      if (!(await verifyText(ch.message, re.signature, ch.wallet))) throw forbidden('bad_signature', 'reauth signature does not match wallet');
      this.d.store.delete(C.challenges, re.nonce);
    }
    const merged: Policy = { ...cur, ...next, id: cur.id, requirePreview: true };
    return this.d.store.put(C.policies, merged);
  }

  /** The policy fields a caller asked to change, validated (unknown keys such as reauth are ignored). */
  private policyChanges(raw: unknown): Partial<Policy> {
    const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const next: Partial<Policy> = {};
    const money = ['hourlyCapUsdg', 'sessionCapUsdg', 'dailyCapUsdg', 'maxUsdgPerJob'] as const;
    for (const k of money) {
      if (input[k] === undefined) continue;
      if (typeof input[k] !== 'string') throw bad('bad_policy', `${k} must be a decimal string`);
      toRaw(input[k] as string);
      next[k] = input[k] as string;
    }
    if (input.maxHoursPerJob !== undefined) {
      if (typeof input.maxHoursPerJob !== 'number' || !(input.maxHoursPerJob > 0)) throw bad('bad_policy', 'maxHoursPerJob must be positive');
      next.maxHoursPerJob = input.maxHoursPerJob;
    }
    if (input.maxMutationsPerHour !== undefined) {
      if (!Number.isInteger(input.maxMutationsPerHour) || (input.maxMutationsPerHour as number) < 1 || (input.maxMutationsPerHour as number) > this.d.cfg.maxMutationsPerHour) throw bad('bad_policy', `maxMutationsPerHour must be 1-${this.d.cfg.maxMutationsPerHour}`);
      next.maxMutationsPerHour = input.maxMutationsPerHour as number;
    }
    if (input.allowTrustClasses !== undefined) {
      const v = input.allowTrustClasses;
      if (!Array.isArray(v) || !v.every((t) => (LOCKED.trustClasses as readonly string[]).includes(t))) throw bad('bad_policy', 'allowTrustClasses has an unknown class');
      next.allowTrustClasses = v as TrustClass[];
    }
    if (input.allowSkus !== undefined) {
      const v = input.allowSkus;
      if (!Array.isArray(v) || !v.every((t) => (LOCKED.skus as readonly string[]).includes(t))) throw bad('bad_policy', 'allowSkus has an unknown SKU');
      next.allowSkus = v as Sku[];
    }
    // the FLOPX price check settings (snake_case accepted too, as documented)
    const mode = input.priceCheck ?? input.price_check;
    if (mode !== undefined) {
      if (mode !== 'off' && mode !== 'flag' && mode !== 'block') throw bad('bad_policy', 'price_check must be off, flag or block');
      next.priceCheck = mode;
    }
    const tol = input.priceTolerancePct ?? input.price_tolerance_pct;
    if (tol !== undefined) {
      if (typeof tol !== 'number' || !(tol >= 0 && tol <= 100)) throw bad('bad_policy', 'price_tolerance_pct must be a number 0-100');
      next.priceTolerancePct = tol;
    }
    return next;
  }

  // ------------------------------------------------------------------ providers
  async registerProvider(caller: Caller, body: { payout_wallet: string; agent_key: string; trust_class: TrustClass; region: string; nodes: { node_id: string; sku: Sku; gpus: number; gpu_uuids: string[]; price_net_usdg_per_gpu_hour: string; measurement: string; gpu_interface?: GpuInterface }[] }) {
    if (caller.key.kind !== 'provider') throw forbidden('wrong_role', 'sign in as a provider');
    if (!isAddress(body.payout_wallet) || !isAddress(body.agent_key)) throw bad('bad_wallet', 'payout_wallet and agent_key must be addresses');
    if (sameAddr(body.payout_wallet, this.d.executor.address) || sameAddr(body.payout_wallet, this.d.cfg.treasuryAddress)) throw bad('bad_wallet', 'payout wallet cannot be an Attesta wallet');
    if (body.trust_class === 'aggregated') throw bad('bad_trust_class', 'direct providers list as bonded_attested or confidential');
    if (body.trust_class === 'confidential' && !this.d.cfg.confidentialEnabled) throw bad('confidential_disabled', 'the confidential class is not enabled yet');
    if (!LOCKED.trustClasses.includes(body.trust_class)) throw bad('bad_trust_class', 'unknown trust class');
    if (!Array.isArray(body.nodes) || !body.nodes.length || body.nodes.length > 64) throw bad('no_nodes', 'nodes must be a list of 1-64 nodes');
    if (typeof body.region !== 'string' || !body.region || body.region.length > 64) throw bad('bad_region', 'region is required');
    if (body.nodes.some((n) => !n || typeof n !== 'object')) throw bad('bad_node', 'each node must be an object');
    // build the new record from the CURRENT one, on the row-locked copy when it exists, so a launch or
    // heartbeat from another instance can never be overwritten (a busy node stays busy)
    const build = (existing: Provider | undefined): Provider => {
    const ids = new Set<string>();
    const nodes: ProviderNode[] = body.nodes.map((n) => {
      if (typeof n.node_id !== 'string' || !n.node_id || ids.has(n.node_id)) throw bad('bad_node', 'node_id must be unique and non-empty');
      ids.add(n.node_id);
      if (!LOCKED.skus.includes(n.sku)) throw bad('bad_sku', `only ${skuList()} are listed`);
      const maxNode = LOCKED.maxGpusPerSku[n.sku];
      if (!(Number.isInteger(n.gpus) && n.gpus >= 1 && n.gpus <= maxNode) || !Array.isArray(n.gpu_uuids) || n.gpu_uuids.length !== n.gpus) throw bad('bad_gpus', `gpus must be 1-${maxNode} and match gpu_uuids`);
      if (typeof n.measurement !== 'string' || !n.measurement) throw bad('bad_measurement', 'measurement is required');
      if (n.gpu_interface != null && !['sxm', 'pcie', 'nvl'].includes(n.gpu_interface)) throw bad('bad_gpu_interface', 'gpu_interface is sxm, pcie or nvl');
      const price = fromRaw(toRaw(n.price_net_usdg_per_gpu_hour)); // normalized like every other amount
      if (toRaw(price) <= 0n) throw bad('bad_price', 'price must be above zero');
      const prev = existing?.nodes.find((x) => x.nodeId === n.node_id);
      if (prev?.busyJobId && (prev.measurement !== n.measurement || prev.gpuUuids.join() !== n.gpu_uuids.join())) throw conflict('node_busy', `node ${n.node_id} is running a job; hardware cannot change now`);
      const same = prev && prev.measurement === n.measurement && prev.gpuUuids.join() === n.gpu_uuids.join();
      return {
        nodeId: n.node_id, sku: n.sku, gpus: n.gpus, gpuUuids: n.gpu_uuids, priceNetPerGpuHour: price, available: true, measurement: n.measurement,
        ...(n.gpu_interface ? { gpuInterface: n.gpu_interface } : {}),
        // keep live state: a busy node stays busy, and an attestation stays valid only for unchanged hardware
        ...(prev?.busyJobId ? { busyJobId: prev.busyJobId } : {}),
        ...(same && prev?.lastAttestation ? { lastAttestation: prev.lastAttestation } : {}),
      };
    });
    for (const old of existing?.nodes ?? []) if (old.busyJobId && !ids.has(old.nodeId)) throw conflict('node_busy', `node ${old.nodeId} is running a job and cannot be removed`);
    if (existing && !sameAddr(existing.agentKey, body.agent_key) && existing.nodes.some((n) => n.busyJobId)) throw conflict('node_busy', 'agent key cannot change while a job is running');
    const p: Provider = {
      id: existing?.id ?? newId('prv'),
      wallet: caller.key.wallet,
      payoutWallet: body.payout_wallet,
      agentKey: body.agent_key,
      source: 'direct',
      trustClass: body.trust_class,
      region: body.region,
      listed: false,
      nodes,
      score: existing?.score ?? { verifiedIntervals: 0, failedIntervals: 0, failovers: 0, slashes: 0 },
      createdAt: existing?.createdAt ?? this.now,
      ...(existing?.bond ? { bond: existing.bond } : {}),
      ...(existing?.lastHeartbeatAt ? { lastHeartbeatAt: existing.lastHeartbeatAt } : {}),
    };
    return p;
    };
    const existingId = this.d.store.list<Provider>(C.providers, (x) => sameAddr(x.wallet, caller.key.wallet))[0]?.id;
    const p = existingId
      ? this.updateProvider(existingId, (cur) => {
          const next = build(cur);
          for (const k of Object.keys(cur)) delete (cur as unknown as Record<string, unknown>)[k];
          Object.assign(cur, next);
        })
      : this.d.store.put(C.providers, build(undefined));
    const floor = this.bondFloor(p);
    const needBond = !p.bond || toRaw(p.bond.amountUsdg) < toRaw(floor);
    const bond = !needBond ? null : await this.d.bull.createBond({
      payer: p.wallet,
      payee: this.d.cfg.treasuryAddress,
      arbiter: this.d.executor.address,
      amountUsdg: floor,
      terms: `Attesta provider bond ${p.id}. Default = failed attestation, spoofed meter, or abandoned job as decided by the Attesta 2-of-3 verifier panel.`,
      expiryHours: 24 * 90,
    });
    await this.refreshListing(p);
    return { provider: this.getProvider(p.id), bond_required_usdg: floor, bond_transactions: bond?.steps ?? [] };
  }

  bondFloor(p: Provider): string {
    const f = this.d.cfg.bondFloorUsdg;
    if (p.trustClass === 'confidential') return f.confidential;
    return p.nodes.some((n) => n.gpus > 1) ? f.multi : f.single;
  }

  myProvider(caller: Caller): Provider {
    const p = this.d.store.list<Provider>(C.providers, (x) => sameAddr(x.wallet, caller.key.wallet))[0];
    if (!p) throw notFound('provider');
    return p;
  }

  async confirmBond(caller: Caller, agreementId: string) {
    return this.attachBond(this.myProvider(caller).id, agreementId);
  }

  /** Verify a Bull performance bond against a provider and attach it (also used for Akash's account-level bond). */
  async attachBond(providerId: string, agreementId: string) {
    const p = this.d.store.get<Provider>(C.providers, providerId);
    if (!p) throw notFound('provider');
    const a = await this.d.bull.getAgreement(agreementId);
    const problems: string[] = [];
    if (!sameAddr(a.payer, p.wallet)) problems.push('bond payer is not the provider wallet');
    if (!sameAddr(a.payee, this.d.cfg.treasuryAddress)) problems.push('bond payee is not the Attesta make-good treasury');
    if (!sameAddr(a.asset, LOCKED.usdg)) problems.push('bond asset is not USDG');
    if (toRaw(a.amount) < toRaw(this.bondFloor(p))) problems.push(`bond below floor ${this.bondFloor(p)} USDG`);
    if (['released', 'refunded', 'expired'].includes(a.status)) problems.push(`bond is ${a.status}`);
    if (a.expiresAt < this.nowS + 7 * 86400) problems.push('bond expires within 7 days');
    if (!a.conditions.some((c) => c.type === 'attest' && sameAddr(c.target, this.d.executor.address))) problems.push('bond arbiter is not the Attesta executor');
    if (problems.length) throw bad('bond_invalid', problems.join('; '));
    const used = this.d.store.list<Provider>(C.providers, (x) => x.id !== p.id && x.bond?.agreementId === agreementId);
    if (used.length) throw conflict('bond_in_use', 'this bond already backs another provider');
    const fp = this.updateProvider(p.id, (x) => (x.bond = { agreementId, amountUsdg: a.amount, verifiedAt: this.now }));
    await this.refreshListing(fp);
    return this.getProvider(p.id);
  }

  async attestNode(caller: Caller, report: AttestationReport, signature: string) {
    const p = this.myProvider(caller);
    if (!report || typeof signature !== 'string') throw bad('bad_attestation', 'report and signature are required');
    const node = p.nodes.find((n) => n.nodeId === report.node_id);
    if (!node) throw notFound('node');
    let rec;
    try {
      rec = await checkAttestation(p, node, p.trustClass, report, signature, null, this.nowS, 600);
    } catch (e) {
      throw bad('bad_attestation', `malformed attestation report: ${(e as Error).message}`);
    }
    const fp = this.updateProvider(p.id, (x) => {
      const n = x.nodes.find((y) => y.nodeId === node.nodeId);
      if (n) n.lastAttestation = rec;
    });
    await this.refreshListing(fp);
    return { verified: rec.verified, reason: rec.reason ?? null, hash: rec.hash, listed: this.d.store.get<Provider>(C.providers, p.id)!.listed };
  }

  async heartbeat(caller: Caller, nodes?: { node_id: string; available?: boolean; price_net_usdg_per_gpu_hour?: string }[]) {
    if (nodes !== undefined && (!Array.isArray(nodes) || nodes.length > 64 || nodes.some((u) => !u || typeof u !== 'object'))) throw bad('bad_nodes', 'nodes must be a list of up to 64 objects');
    let down: string[] = [];
    const p = this.updateProvider(this.myProvider(caller).id, (fp) => {
      fp.lastHeartbeatAt = this.now;
      down = (nodes ?? []).filter((u) => u.available === false).map((u) => fp.nodes.find((x) => x.nodeId === u.node_id)?.busyJobId).filter((x): x is string => !!x);
      for (const u of nodes ?? []) {
        const n = fp.nodes.find((x) => x.nodeId === u.node_id);
        if (!n) continue;
        if (u.available !== undefined) {
          if (typeof u.available !== 'boolean') throw bad('bad_nodes', 'available must be true or false');
          n.available = u.available;
        }
        if (u.price_net_usdg_per_gpu_hour) {
          const raw = toRaw(u.price_net_usdg_per_gpu_hour);
          if (raw <= 0n) throw bad('bad_price', 'price must be above zero');
          n.priceNetPerGpuHour = fromRaw(raw);
        }
      }
    });
    // a host that says its node is down mid-job: pause now, in this request, not on a later tick
    for (const jobId of down) await this.locked(`job:${jobId}`, () => this.liveFailureLocked(jobId, 'node reported unavailable'));
    return { ok: true, listed: p.listed, assignments: this.assignments(p) };
  }

  /** Liveness facts for the panel: last heartbeat (direct) or lease reading (aggregated), and node state. */
  private liveEvidence(job: Job, reason: string): LiveEvidence {
    const fresh = this.d.store.get<Provider>(C.providers, job.providerId);
    const lastSeen = fresh?.source === 'direct' ? fresh.lastHeartbeatAt : job.lastLiveAt;
    const node = fresh?.nodes.find((n) => n.nodeId === job.nodeId);
    return { kind: 'live', lastSeenMs: lastSeen ?? null, timeoutSeconds: this.d.cfg.heartbeatTimeoutSeconds, nodeAvailable: fresh?.source === 'direct' ? !!node?.available : true, reason };
  }

  private async liveFailureLocked(jobId: string, reason: string) {
    const job = this.getJobDoc(jobId);
    if (job.state !== 'streaming') return;
    const iv = job.intervals.at(-1)!;
    const d = await this.d.panel.decide({ subject: `live:${job.id}:${iv.index}:${this.nowS}`, okKind: 'resume_stream', failKind: 'pause_stream', evidence: this.liveEvidence(job, reason) });
    job.liveVotes.push(...d.votes);
    if (!d.passed) {
      await this.pauseAll(job, reason);
      transition(job, 'paused', 'panel', `2-of-3 pause_stream: ${reason}`, this.now);
      await this.failover(job, reason);
    }
    this.d.store.put(C.jobs, job);
  }

  async refreshListing(p: Provider) {
    const sanctioned = (await screenWallet(this.d.sanctions, p.wallet)) || (await screenWallet(this.d.sanctions, p.payoutWallet));
    // re-read after the await: a heartbeat may have landed meanwhile
    this.updateProvider(p.id, (fp) => {
      const reasons: string[] = [];
      if (!fp.bond) reasons.push('no bond');
      else if (toRaw(fp.bond.amountUsdg) < toRaw(this.bondFloor(fp))) reasons.push('bond below floor');
      if (sanctioned) reasons.push('sanctions');
      if (fp.source === 'direct') {
        const fresh = fp.nodes.some((n) => n.lastAttestation?.verified && this.now - n.lastAttestation.at <= this.d.cfg.attestationMaxAgeSeconds * 1000);
        if (!fresh) reasons.push('no fresh attestation');
      } else {
        // aggregated supply is attested per job (lease evidence); listing needs live inventory
        if (!fp.lastHeartbeatAt || this.now - fp.lastHeartbeatAt > 5 * 60_000) reasons.push('inventory not refreshed');
        if (!fp.nodes.length) reasons.push('no capacity');
      }
      fp.listed = reasons.length === 0;
      if (reasons.length) fp.delistReason = reasons.join(', ');
      else delete fp.delistReason;
    });
  }

  /** Work the provider agent must do now. */
  assignments(p: Provider) {
    return this.d.store
      .list<Job>(C.jobs, (j) => j.providerId === p.id && !isTerminal(j.state))
      .map((j) => {
        const cur = j.intervals.at(-1);
        const run = ['provisioning', 'attesting', 'running', 'streaming', 'slice_verified'].includes(j.state);
        return {
          job_id: j.id,
          node_id: j.nodeId,
          action: run ? 'run' : j.state === 'closing' || j.state === 'paused' || j.state === 'failover' ? 'stop' : 'wait',
          state: j.state,
          attestation_nonce: j.attestationNonce,
          attested: !!j.attestation?.verified,
          attestation_hash: j.attestation?.verified ? j.attestation.hash : null,
          workload: j.workload,
          // start/end stay Unix seconds (UTC): the agent signs them into the meter. *_utc are for humans.
          interval: cur && cur.start !== undefined ? { index: cur.index, start: cur.start, end: cur.end, start_utc: utcS(cur.start), end_utc: utcS(cur.end), state: cur.state, metered: !!cur.meter } : null,
        };
      });
  }

  publicProvider(p: Provider) {
    return {
      id: p.id,
      source: p.source,
      trust_class: p.trustClass,
      region: p.region,
      listed: p.listed,
      delist_reason: p.delistReason ?? null,
      skus: [...new Set(p.nodes.map((n) => n.sku))],
      bond_usdg: p.bond?.amountUsdg ?? '0',
      bond_agreement_id: p.bond?.agreementId ?? null,
      last_attested_at: utcMs(p.nodes.map((n) => n.lastAttestation?.at ?? 0).reduce((a, b) => Math.max(a, b), 0) || null),
      last_heartbeat_at: utcMs(p.lastHeartbeatAt),
      score: p.score,
    };
  }

  getProvider(id: string) {
    const p = this.d.store.get<Provider>(C.providers, id);
    if (!p) throw notFound('provider');
    return this.publicProvider(p);
  }

  // ------------------------------------------------------------------ catalog
  /** Every enabled SKU, with `available`: how many offers GET /v1/offers would list for it right now (any GPU count). */
  skus() {
    return LOCKED.skus.map((id) => ({ id, vram_gb: LOCKED.vramGb[id], gpus_min: 1, gpus_max: LOCKED.maxGpusPerSku[id], available: this.offers({ sku: id, limit: Infinity }).length }));
  }

  offers(q: { sku?: Sku; gpus?: number; region?: string; trust_class?: TrustClass; max_usd_per_hour?: string; limit?: number } = {}) {
    const out: ReturnType<Market['offerView']>[] = [];
    for (const p of this.d.store.list<Provider>(C.providers, (x) => x.listed)) {
      if (q.trust_class && p.trustClass !== q.trust_class) continue;
      if (q.region && p.region !== q.region) continue;
      if (p.lastHeartbeatAt === undefined || this.now - p.lastHeartbeatAt > this.d.cfg.heartbeatTimeoutSeconds * 1000) continue;
      for (const n of p.nodes) {
        if (!n.available || n.busyJobId || (n.reservedUntil && n.reservedUntil > this.now)) continue;
        if (p.source === 'direct' && (!n.lastAttestation?.verified || this.now - n.lastAttestation.at > this.d.cfg.attestationMaxAgeSeconds * 1000)) continue;
        if (q.sku && n.sku !== q.sku) continue;
        if (q.gpus && n.gpus !== q.gpus) continue;
        const v = this.offerView(p, n);
        if (q.max_usd_per_hour && toRaw(v.price_usdg_per_gpu_hour) > toRaw(q.max_usd_per_hour)) continue;
        out.push(v);
      }
    }
    // rank: price incl. fees, then reputation (verified intervals), then attestation freshness
    out.sort((a, b) => {
      const pa = toRaw(a.price_usdg_per_gpu_hour), pb = toRaw(b.price_usdg_per_gpu_hour);
      if (pa !== pb) return pa < pb ? -1 : 1;
      return b.reputation.verifiedIntervals - a.reputation.verifiedIntervals;
    });
    return out.slice(0, q.limit ?? 20);
  }

  offerView(p: Provider, n: ProviderNode) {
    const bps = takeBps(p.source, p.trustClass);
    const net = toRaw(n.priceNetPerGpuHour);
    const gross = net + (net * BigInt(bps) + 9_999n) / 10_000n;
    return {
      id: `${p.id}:${n.nodeId}`,
      provider_id: p.id,
      node_id: n.nodeId,
      sku: n.sku,
      /** sxm, pcie or nvl when the provider said so; null is the SKU's default (SXM) */
      gpu_interface: n.gpuInterface ?? null,
      gpus: n.gpus,
      trust_class: p.trustClass,
      source: p.source,
      region: p.region,
      price_net_usdg_per_gpu_hour: n.priceNetPerGpuHour,
      attesta_fee_bps: bps,
      price_usdg_per_gpu_hour: fromRaw(gross),
      last_attested_at: utcMs(n.lastAttestation?.at),
      reputation: p.score,
    };
  }

  // ------------------------------------------------------------------ quotes and previews
  /** Prices and stores a quote with its FLOPX price check (information on the quote: block applies from the preview on). */
  async createQuote(req: { sku: Sku; gpus: number; trust_class: TrustClass; hours?: number; cap_usdg?: string; region?: string; offer_id?: string }): Promise<Quote> {
    const q = this.buildQuote(req);
    q.priceCheck = await this.priceCheck(q.sku, perGpuHour(q.netPerHourUsdg, q.feePerHourUsdg, q.gpus), 'flag', this.d.cfg.flopx.defaultTolerancePct, q.gpuInterface);
    return this.d.store.put(C.quotes, q);
  }

  // ------------------------------------------------------------------ FLOPX price index
  /** One price check for a SKU (in a form factor, if known) at a price per GPU-hour (USDG, Attesta fee included). Never throws. */
  async priceCheck(sku: Sku, perGpuHourUsdg: string, mode: PriceCheckMode, tolerancePct: number, iface?: GpuInterface | null): Promise<PriceCheck> {
    const gpu = flopxGpu(sku, iface);
    const base = { gpu, quoted: perGpuHourUsdg, tolerancePct, mode, now: this.now };
    const pi = this.d.priceIndex;
    if (mode === 'off') return judge({ ...base, fetched: null, skippedReason: 'the price check is off in this policy' });
    if (!pi?.enabled) return judge({ ...base, fetched: null, skippedReason: 'the FLOPX price check is off on this server' });
    if (!gpu) return judge({ ...base, fetched: null });
    try {
      const { fetched, oracle } = await pi.read(gpu, priceKey(perGpuHourUsdg));
      return judge({ ...base, fetched, oracle });
    } catch (e) {
      return judge({ ...base, fetched: { ok: false, reason: errorText(e) } });
    }
  }

  /** The wallet's price check settings (policy), or the defaults for an anonymous caller. */
  priceSettings(wallet?: string): { mode: PriceCheckMode; tolerancePct: number } {
    const p = wallet ? this.getPolicy(wallet) : undefined;
    return { mode: p?.priceCheck ?? 'flag', tolerancePct: p?.priceTolerancePct ?? this.d.cfg.flopx.defaultTolerancePct };
  }

  /** block mode refuses above the index and, strictly, without a reading. */
  private priceDenial(c: PriceCheck): string | null {
    if (c.mode !== 'block') return null;
    if (c.status === 'above_index') return `price_above_index: ${describePrice(c)}`;
    if (c.status === 'unavailable') return `price_check_unavailable: ${describePrice(c)}`;
    return null;
  }

  /** GET /v1/offers and search_offers: each offer with a price check, one FLOPX reading per GPU (cached 60 s). */
  async offersWithPriceCheck(q: Parameters<Market['offers']>[0] = {}) {
    const list = this.offers(q);
    const tol = this.d.cfg.flopx.defaultTolerancePct;
    const byGpu = new Map<string, PriceCheck>();
    const key = (o: (typeof list)[number]) => flopxGpu(o.sku, o.gpu_interface) ?? o.sku;
    // offers are sorted by price: read the index at each GPU's cheapest offer (an H100 PCIe is its own GPU), the others are compared to that index
    await Promise.all(
      [...new Set(list.map(key))].map(async (k) => {
        const first = list.find((o) => key(o) === k)!;
        byGpu.set(k, await this.priceCheck(first.sku, first.price_usdg_per_gpu_hour, 'flag', tol, first.gpu_interface));
      }),
    );
    return list.map((o) => ({ ...o, price_check: rebase(byGpu.get(key(o))!, o.price_usdg_per_gpu_hour) }));
  }

  /** MCP price_check: a SKU at a given price, or a listed offer at its price. */
  async priceCheckFor(input: { sku: Sku; price_per_gpu_hour?: string | number; offer_id?: string; gpu_interface?: GpuInterface }, wallet?: string): Promise<PriceCheck> {
    if (!LOCKED.skus.includes(input.sku)) throw bad('bad_sku', `sku must be ${skuList('or')}`);
    if (input.gpu_interface != null && !['sxm', 'pcie', 'nvl'].includes(input.gpu_interface)) throw bad('bad_gpu_interface', 'gpu_interface is sxm, pcie or nvl');
    let price: string;
    let iface = input.gpu_interface ?? null;
    if (input.offer_id) {
      const o = this.offers({ sku: input.sku, limit: Infinity }).find((x) => x.id === input.offer_id);
      if (!o) throw notFound('offer');
      price = o.price_usdg_per_gpu_hour;
      iface = o.gpu_interface;
    } else {
      const v = input.price_per_gpu_hour;
      if (v === undefined || !(Number(v) > 0)) throw bad('bad_price', 'give price_per_gpu_hour (USDG per GPU-hour) or offer_id');
      price = String(v);
    }
    const st = this.priceSettings(wallet);
    return this.priceCheck(input.sku, price, st.mode === 'off' ? 'flag' : st.mode, st.tolerancePct, iface);
  }

  /** Validates a quote request and prices it without storing anything (x402 checks a request this way before payment). */
  buildQuote(req: { sku: Sku; gpus: number; trust_class: TrustClass; hours?: number; cap_usdg?: string; region?: string; offer_id?: string }): Quote {
    if (!req || typeof req !== 'object') throw bad('bad_request', 'JSON body required');
    if (!LOCKED.skus.includes(req.sku)) throw bad('bad_sku', `sku must be ${skuList('or')}`);
    const maxGpus = LOCKED.maxGpusPerSku[req.sku];
    if (!(Number.isInteger(req.gpus) && req.gpus >= 1 && req.gpus <= maxGpus)) throw bad('bad_gpus', `gpus must be a whole number 1-${maxGpus}`);
    if (req.hours != null && typeof req.hours !== 'number') throw bad('bad_duration', 'hours must be a number');
    if (!LOCKED.trustClasses.includes(req.trust_class)) throw bad('bad_trust_class', 'unknown trust class');
    if ((req.hours == null) === (req.cap_usdg == null)) throw bad('bad_duration', 'give exactly one of hours or cap_usdg');
    if (req.hours != null && !(req.hours > 0)) throw bad('bad_duration', 'hours must be positive');
    const candidates = this.offers({ sku: req.sku, gpus: req.gpus, trust_class: req.trust_class, ...(req.region ? { region: req.region } : {}), limit: 100 });
    const offer = req.offer_id ? candidates.find((o) => o.id === req.offer_id) : candidates[0];
    if (!offer) throw conflict('inventory_unavailable', 'no matching offer is available right now');
    const pl = plan({ netPerGpuHour: offer.price_net_usdg_per_gpu_hour, gpus: req.gpus, feeBps: offer.attesta_fee_bps, intervalSeconds: this.d.cfg.intervalSeconds, hours: req.hours ?? null, capUsdg: req.cap_usdg ?? null });
    const q: Quote = {
      id: newId('qt'),
      providerId: offer.provider_id,
      nodeId: offer.node_id,
      sku: req.sku,
      ...(offer.gpu_interface ? { gpuInterface: offer.gpu_interface } : {}),
      gpus: req.gpus,
      trustClass: req.trust_class,
      source: offer.source,
      region: offer.region,
      hours: req.hours ?? null,
      capUsdg: req.cap_usdg ?? null,
      feeBps: offer.attesta_fee_bps,
      netPerHourUsdg: fromRaw(pl.netPerHour),
      feePerHourUsdg: fromRaw(pl.feePerHour),
      intervalSeconds: this.d.cfg.intervalSeconds,
      plannedIntervals: pl.plannedIntervals,
      lineItems: pl.lineItems,
      maxExposureUsdg: fromRaw(pl.maxExposure),
      createdAt: this.now,
      expiresAt: this.now + this.d.cfg.quoteTtlSeconds * 1000,
    };
    return q;
  }

  quoteView(q: Quote) {
    return {
      quote_id: q.id,
      expires_at: new Date(q.expiresAt).toISOString(),
      offer_id: `${q.providerId}:${q.nodeId}`,
      sku: q.sku,
      gpus: q.gpus,
      trust_class: q.trustClass,
      region: q.region,
      hours: q.hours,
      cap_usdg: q.capUsdg,
      interval_minutes: q.intervalSeconds / 60,
      planned_intervals: q.plannedIntervals,
      line_items: q.lineItems,
      max_exposure_usdg: q.maxExposureUsdg,
      /** FLOPX price check of the price per GPU-hour (fee included); information here, block applies from the preview on */
      price_check: q.priceCheck ?? null,
      notes: [
        'Timotheia charges no protocol fee on streams; you pay only network gas in ETH on Robinhood Chain.',
        `You fund one ${q.intervalSeconds / 60}-minute provider stream at a time; exposure never exceeds max_exposure_usdg.`,
      ],
    };
  }

  private getQuote(id: string): Quote {
    const q = this.d.store.get<Quote>(C.quotes, id);
    if (!q) throw notFound('quote');
    return q;
  }

  getJobDoc(id: string): Job {
    const j = this.d.store.get<Job>(C.jobs, id);
    if (!j) throw notFound('job');
    return j;
  }

  private ownJob(caller: Caller, id: string): Job {
    const j = this.getJobDoc(id);
    if (!sameAddr(j.buyer, caller.key.wallet)) throw notFound('job');
    return j;
  }

  private spendSoFar(caller: Caller) {
    // launches that never got funded (expired/blocked) spent nothing and don't count against caps
    const mine = this.d.store.list<Job>(C.jobs, (j) => sameAddr(j.buyer, caller.key.wallet) && j.state !== 'expired' && j.state !== 'blocked');
    const session = sum(...mine.filter((j) => j.apiKeyId === caller.key.id).map((j) => toRaw(j.authorizedUsdg)));
    // the daily cap counts each authorization (launch, extension, failover) by when it was made, so
    // extending a job launched yesterday still counts today; jobs from before this record count by launch time
    const auths = (j: Job) => j.authorizations ?? [{ at: j.createdAt, usdg: j.authorizedUsdg }];
    const daily = sum(...mine.flatMap((j) => auths(j).filter((a) => this.now - a.at < 86_400_000).map((a) => toRaw(a.usdg))));
    const mutations = this.d.store.list<{ id: string; wallet: string; at: number }>(C.mutations, (m) => sameAddr(m.wallet, caller.key.wallet) && this.now - m.at < 3_600_000).length;
    return { session, daily, mutations };
  }

  private recordMutation(caller: Caller, action: string) {
    this.d.store.put(C.mutations, { id: newId('mut'), wallet: caller.key.wallet, action, at: this.now });
  }

  /** Live money modes: an unknown request country is blocked, not waved through. */
  get strictGeo() {
    // a local testnet run without Cloudflare has no trusted country at all (TESTNET_LOCAL_UNTRUSTED_EDGE)
    if (this.d.cfg.testnetUntrustedEdge) return false;
    return this.d.cfg.bullMode === 'http' || this.d.cfg.x402.mode === 'http';
  }

  /**
   * Screens a paying wallet and the request region before any money moves. The treasury (the fee
   * payee) is screened with it; a screener error or timeout counts as sanctioned (fail closed).
   */
  async screenBuyer(wallet: string, country: string | null | undefined) {
    const fc = this.d.cfg.sanctionsFailClosed;
    const sanctioned = (await screenWallet(this.d.sanctions, wallet, fc)) || (await screenWallet(this.d.sanctions, this.d.cfg.treasuryAddress, fc));
    return { sanctioned, geoBlocked: geoDecision(country, this.d.cfg.blockedCountries, this.strictGeo) };
  }

  async preview(caller: Caller, req: { action: PreviewAction; quote_id?: string; job_id?: string; extra_hours?: number }): Promise<Preview> {
    if (!['reserve', 'launch', 'extend', 'close'].includes(req.action)) throw bad('bad_action', 'action must be reserve, launch, extend or close');
    if (req.action !== 'close') {
      const recent = this.d.store.list<Preview>(C.previews, (p) => sameAddr(p.wallet, caller.key.wallet) && p.action !== 'close' && this.now - p.createdAt < 3_600_000).length;
      if (recent >= PREVIEWS_PER_HOUR) throw new AppError(429, 'rate_limited', `at most ${PREVIEWS_PER_HOUR} spend previews per hour per wallet (closing a job is never limited)`);
    }
    const policy = this.getPolicy(caller.key.wallet);
    const spent = this.spendSoFar(caller);
    const { sanctioned, geoBlocked } = await this.screenBuyer(caller.key.wallet, caller.country);
    let denials: string[] = [];
    let lineItems: Preview['lineItems'] = null;
    let maxExposure: Raw = 0n;
    let summary = '';
    let context: unknown;
    let priceCheck: PriceCheck | undefined;

    if (req.action === 'reserve' || req.action === 'launch') {
      if (!req.quote_id) throw bad('quote_required', 'quote_id is required');
      const q = this.getQuote(req.quote_id);
      if (this.quoteValidUntil(q, caller.key.wallet) < this.now) throw bad('quote_expired', 'quote expired; create a new one');
      lineItems = q.lineItems;
      maxExposure = toRaw(q.maxExposureUsdg);
      // the provider being paid is screened too (listing refresh also screens it every tick)
      const payout = this.d.store.get<Provider>(C.providers, q.providerId)?.payoutWallet;
      const payeeSanctioned = !payout || (await screenWallet(this.d.sanctions, payout, this.d.cfg.sanctionsFailClosed));
      const grossPerHour = toRaw(q.netPerHourUsdg) + toRaw(q.feePerHourUsdg);
      denials = evaluate({ policy, action: req.action, sku: q.sku, trustClass: q.trustClass, hours: (q.plannedIntervals * q.intervalSeconds) / 3600, amount: toRaw(q.lineItems.totalUsdg), grossPerHour, jobAuthorizedSoFar: 0n, sessionSpent: spent.session, dailySpent: spent.daily, mutationsLastHour: spent.mutations, minJob: toRaw(this.d.cfg.minJobUsdg), sanctioned: sanctioned || payeeSanctioned, geoBlocked });
      // FLOPX price check with this wallet's settings: block refuses here, before anything is reserved or funded
      const ps = this.priceSettings(caller.key.wallet);
      priceCheck = await this.priceCheck(q.sku, perGpuHour(q.netPerHourUsdg, q.feePerHourUsdg, q.gpus), ps.mode, ps.tolerancePct, q.gpuInterface);
      const priceDenied = this.priceDenial(priceCheck);
      if (priceDenied) denials.push(priceDenied);
      summary = `${req.action === 'launch' ? 'Launch' : 'Reserve'} ${q.gpus}x ${q.sku} (${q.trustClass}) for ${q.plannedIntervals} x ${q.intervalSeconds / 60} min: up to ${q.lineItems.totalUsdg} USDG (provider ${q.lineItems.providerNetUsdg} + Attesta fee ${q.lineItems.attestaFeeUsdg}), plus network gas in ETH (Timotheia charges no stream fee). At most ${q.maxExposureUsdg} USDG is at risk at any time.`;
      context = { action: req.action, quote: q };
    } else {
      if (!req.job_id) throw bad('job_required', 'job_id is required');
      const j = this.ownJob(caller, req.job_id);
      if (req.action === 'extend') {
        const extra = req.extra_hours ?? 0;
        const pl = this.extensionPlan(j, extra);
        lineItems = pl.lineItems;
        maxExposure = pl.maxExposure;
        denials = evaluate({ policy, action: 'extend', sku: j.sku, trustClass: j.trustClass, hours: (j.plannedIntervals * j.intervalSeconds) / 3600 + extra, amount: toRaw(pl.lineItems.totalUsdg), grossPerHour: toRaw(j.netPerHourUsdg) + toRaw(j.feePerHourUsdg), jobAuthorizedSoFar: toRaw(j.authorizedUsdg), sessionSpent: spent.session, dailySpent: spent.daily, mutationsLastHour: spent.mutations, minJob: 0n, sanctioned, geoBlocked });
        if (isTerminal(j.state) || j.state === 'closing') denials.push('job_not_running: job is not running');
        summary = `Extend job by ${extra}h: up to ${pl.lineItems.totalUsdg} USDG more.`;
        context = { action: 'extend', job: j.id, extra, lineItems };
      } else {
        // Closing only ever stops spending: never block it on rate limits, caps or screening.
        if (isTerminal(j.state)) denials.push('job_not_running: job already finished');
        summary = 'Close the job now: streams are paused immediately; you cancel them to recover all unvested USDG, including unused Attesta fee.';
        context = { action: 'close', job: j.id };
      }
    }
    const p: Preview = {
      id: newId('pv'),
      wallet: caller.key.wallet,
      apiKeyId: caller.key.id,
      action: req.action,
      ...(req.quote_id ? { quoteId: req.quote_id } : {}),
      ...(req.job_id ? { jobId: req.job_id } : {}),
      ...(req.extra_hours ? { extraHours: req.extra_hours } : {}),
      policyHash: policyHash(policy, context),
      allowed: denials.length === 0,
      denials,
      lineItems,
      maxExposureUsdg: fromRaw(maxExposure),
      summary,
      ...(priceCheck ? { priceCheck } : {}),
      createdAt: this.now,
      expiresAt: Math.min(this.now + this.d.cfg.previewTtlSeconds * 1000, req.quote_id ? this.quoteValidUntil(this.getQuote(req.quote_id), caller.key.wallet) : Infinity),
    };
    this.d.store.put(C.previews, p);
    return p;
  }

  /** Validate a preview without spending it. Call markPreviewUsed only after the action succeeds. */
  private checkPreview(caller: Caller, previewId: string | undefined, action: PreviewAction, match: { quoteId?: string; jobId?: string }): Preview {
    if (!previewId) throw bad('preview_required', 'a preview_id from POST /v1/spend/preview is required');
    const p = this.d.store.get<Preview>(C.previews, previewId);
    if (!p || !sameAddr(p.wallet, caller.key.wallet)) throw bad('preview_required', 'unknown preview_id');
    if (p.usedAt) throw bad('preview_used', 'preview already used');
    if (p.expiresAt < this.now) throw bad('preview_expired', 'preview expired');
    if (p.action !== action) throw bad('preview_mismatch', `preview is for ${p.action}, not ${action}`);
    if (match.quoteId && p.quoteId !== match.quoteId) throw bad('preview_mismatch', 'preview is for another quote');
    if (match.jobId && p.jobId !== match.jobId) throw bad('preview_mismatch', 'preview is for another job');
    if (!p.allowed) throw forbidden('policy_denied', p.denials.join('; '), { preview_id: p.id, denials: p.denials });
    return p;
  }
  private markPreviewUsed(p: Preview) {
    p.usedAt = this.now;
    this.d.store.put(C.previews, p);
  }

  // Per-key async mutex. The worker tick and API calls interleave across awaits (Bull, chain);
  // every job mutation runs under its job's lock so updates are never lost. Across instances the
  // same key is also held as a Postgres advisory lock (always granted on SQLite, one process).
  private locks = new Map<string, Promise<void>>();
  async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.locks.set(key, tail);
    await prev;
    try {
      const deadline = Date.now() + LOCK_WAIT_MS;
      while (!this.d.store.tryLock(key)) {
        if (Date.now() > deadline) throw conflict('busy', `another Attesta instance is working on this ${key.split(':')[0]}; retry`);
        await new Promise((r) => setTimeout(r, 25));
      }
      try {
        return await fn();
      } finally {
        this.d.store.unlock(key);
      }
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  // ------------------------------------------------------------------ reserve / launch
  reserve(caller: Caller, previewId: string, quoteId: string) {
    const q = this.getQuote(quoteId);
    const pv = this.checkPreview(caller, previewId, 'reserve', { quoteId });
    const until = this.now + this.d.cfg.reserveTtlSeconds * 1000;
    const p = this.d.store.update<Provider>(C.providers, q.providerId, (fp) => {
      const n = fp.nodes.find((x) => x.nodeId === q.nodeId);
      if (!n || !fp.listed) throw conflict('inventory_unavailable', 'provider is no longer listed');
      if (n.busyJobId || (n.reservedUntil && n.reservedUntil > this.now && n.reservedFor !== quoteId)) throw conflict('inventory_unavailable', 'node is no longer available');
      n.reservedUntil = until;
      n.reservedFor = quoteId;
      n.reservedBy = caller.key.wallet;
    });
    if (!p) throw conflict('inventory_unavailable', 'provider is no longer listed');
    this.markPreviewUsed(pv);
    this.recordMutation(caller, 'reserve');
    return { reserve_id: quoteId, quote_id: quoteId, expires_at: new Date(until).toISOString() };
  }

  /** A quote stays valid past its 60 s TTL while its node is held for this wallet (reserve or x402 hold). */
  quoteValidUntil(q: Quote, wallet: string): number {
    const n = this.d.store.get<Provider>(C.providers, q.providerId)?.nodes.find((x) => x.nodeId === q.nodeId);
    const held = n && n.reservedFor === q.id && n.reservedUntil && n.reservedUntil > this.now && (!n.reservedBy || sameAddr(n.reservedBy, wallet));
    return held ? Math.max(q.expiresAt, n.reservedUntil!) : q.expiresAt;
  }

  /** x402 holds: is this quote's node free to hold right now? Throws 4xx if not (before payment). */
  checkHoldable(quoteId: string) {
    const q = this.getQuote(quoteId);
    if (q.expiresAt < this.now) throw bad('quote_expired', 'quote expired; create a new one');
    const p = this.d.store.get<Provider>(C.providers, q.providerId);
    const n = p?.nodes.find((x) => x.nodeId === q.nodeId);
    if (!p || !n || !p.listed || n.busyJobId || (n.reservedUntil && n.reservedUntil > this.now && n.reservedFor !== quoteId)) throw conflict('inventory_unavailable', 'node is no longer available');
    return { q, p, n };
  }

  /** x402 holds: hold a quote's node for the paying wallet (no account needed). */
  holdForWallet(quoteId: string, wallet: string) {
    const { q } = this.checkHoldable(quoteId);
    const until = this.now + this.d.cfg.reserveTtlSeconds * 1000;
    this.updateProvider(q.providerId, (p) => {
      const n = p.nodes.find((x) => x.nodeId === q.nodeId);
      if (!n || !p.listed || n.busyJobId || (n.reservedUntil && n.reservedUntil > this.now && n.reservedFor !== quoteId)) throw conflict('inventory_unavailable', 'node is no longer available');
      n.reservedUntil = until;
      n.reservedFor = quoteId;
      n.reservedBy = wallet.toLowerCase();
    });
    this.d.store.audit(wallet, 'x402.hold', quoteId, { until });
    return { reserve_id: quoteId, quote_id: quoteId, held_for: wallet.toLowerCase(), expires_at: new Date(until).toISOString() };
  }

  async launch(caller: Caller, req: { preview_id?: string; quote_id?: string; reserve_id?: string; workload?: Workload }) {
    const quoteId = req.quote_id ?? req.reserve_id;
    if (!quoteId) throw bad('quote_required', 'quote_id or reserve_id is required');
    const w = req.workload ?? {};
    if (w.image !== undefined && (typeof w.image !== 'string' || w.image.length > 200 || !/^[\w.\-/:@]+$/.test(w.image))) throw bad('bad_workload', 'workload.image must be a container image reference');
    if (w.command !== undefined && (typeof w.command !== 'string' || w.command.length > 2000)) throw bad('bad_workload', 'workload.command must be a string up to 2000 chars');
    if (w.ports !== undefined && (!Array.isArray(w.ports) || w.ports.length > 5 || !w.ports.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535))) throw bad('bad_workload', 'workload.ports must be up to 5 port numbers');
    req.workload = { ...(w.image ? { image: w.image } : {}), ...(w.command ? { command: w.command } : {}), ...(w.ports?.length ? { ports: w.ports } : {}) };
    const q = this.getQuote(quoteId);
    return this.locked(`node:${q.providerId}:${q.nodeId}`, () => this.launchLocked(caller, req, q));
  }

  private async launchLocked(caller: Caller, req: { preview_id?: string; workload?: Workload }, q: Quote) {
    const quoteId = q.id;
    const preview = this.checkPreview(caller, req.preview_id, 'launch', { quoteId });
    // FLOPX price check again right before funding, with the policy as it is now. It runs before the node is
    // taken or any Bull stream is prepared, so a block leaves nothing half done.
    const ps = this.priceSettings(caller.key.wallet);
    const preFunding = await this.priceCheck(q.sku, perGpuHour(q.netPerHourUsdg, q.feePerHourUsdg, q.gpus), ps.mode, ps.tolerancePct, q.gpuInterface);
    const priceDenied = this.priceDenial(preFunding);
    if (priceDenied) throw forbidden(priceDenied.split(':')[0]!, describePrice(preFunding), { price_check: preFunding });
    const jobId = newId('job');
    // check and take the node on the row-locked copy: no other instance can take it in between
    const p = this.d.store.update<Provider>(C.providers, q.providerId, (fp) => {
      const n = fp.nodes.find((x) => x.nodeId === q.nodeId);
      if (!n || !fp.listed) throw conflict('inventory_unavailable', 'provider is no longer listed');
      if (n.busyJobId || (n.reservedUntil && n.reservedUntil > this.now && n.reservedFor !== quoteId)) throw conflict('inventory_unavailable', 'node is no longer available');
      if (n.reservedUntil && n.reservedUntil > this.now && n.reservedBy && !sameAddr(n.reservedBy, caller.key.wallet)) throw conflict('inventory_unavailable', 'node is held for another wallet');
      if (!fp.bond) throw conflict('inventory_unavailable', 'provider bond missing');
      n.busyJobId = jobId;
      delete n.reservedUntil;
      delete n.reservedFor;
      delete n.reservedBy;
    });
    if (!p) throw conflict('inventory_unavailable', 'provider is no longer listed');
    const n = p.nodes.find((x) => x.nodeId === q.nodeId)!;

    const job: Job = {
      id: jobId,
      state: 'reserved',
      buyer: caller.key.wallet,
      apiKeyId: caller.key.id,
      providerId: p.id,
      nodeId: n.nodeId,
      sku: q.sku,
      gpus: q.gpus,
      trustClass: q.trustClass,
      region: q.region,
      feeBps: q.feeBps,
      netPerHourUsdg: q.netPerHourUsdg,
      feePerHourUsdg: q.feePerHourUsdg,
      intervalSeconds: q.intervalSeconds,
      plannedIntervals: q.plannedIntervals,
      authorizedUsdg: q.lineItems.totalUsdg,
      authorizations: [{ at: this.now, usdg: q.lineItems.totalUsdg }],
      policyHash: preview.policyHash,
      previewIds: [preview.id],
      quoteId: q.id,
      priceChecks: { quote: q.priceCheck ?? null, pre_funding: preFunding },
      workload: req.workload ?? {},
      streams: [],
      intervals: [],
      attestationNonce: randomBytes(16).toString('hex'),
      attestVotes: [],
      liveVotes: [],
      history: [{ at: this.now, from: null, to: 'reserved', actor: caller.key.wallet, reason: 'launch' }],
      failovers: [],
      creditsUsdg: '0',
      createdAt: this.now,
      updatedAt: this.now,
    };
    transition(job, 'bond_ready', 'attesta', `provider bond ${p.bond!.agreementId} verified`, this.now);
    // the node is already held for this job (above); release it if preparing the streams fails
    try {
      const feeTotal = toRaw(q.lineItems.attestaFeeUsdg);
      job.streams.push(await this.prepareStream(job, 'fee', this.d.cfg.treasuryAddress, fromRaw(feeTotal), q.plannedIntervals * q.intervalSeconds));
      const netPerInterval = toRaw(q.lineItems.providerNetUsdg) / BigInt(q.plannedIntervals);
      job.intervals.push({ index: 0, providerId: p.id, netUsdg: fromRaw(netPerInterval), state: 'awaiting_funding', votes: [] });
      job.streams.push(await this.prepareStream(job, 'slice:0', p.payoutWallet, fromRaw(netPerInterval), q.intervalSeconds, 0));
    } catch (e) {
      this.updateProvider(p.id, (fp) => {
        const fn = fp.nodes.find((x) => x.nodeId === n.nodeId);
        if (fn?.busyJobId === job.id) delete fn.busyJobId;
      });
      throw e;
    }
    this.d.store.put(C.jobs, job);
    this.markPreviewUsed(preview);
    this.recordMutation(caller, 'launch');
    this.d.store.audit(caller.key.wallet, 'job.launch', job.id, { policyHash: job.policyHash, quote: q.id });
    return this.jobView(job);
  }

  private async prepareStream(job: Job, key: string, payee: string, amountUsdg: string, durationSeconds: number, intervalIndex?: number): Promise<StreamRef> {
    const res = await this.d.bull.createStream({ payer: job.buyer, payee, arbiter: this.d.executor.address, amountUsdg, durationSeconds });
    return {
      key,
      kind: key === 'fee' || key.startsWith('fee:') ? 'fee' : 'provider',
      ...(intervalIndex !== undefined ? { intervalIndex } : {}),
      payee,
      amountUsdg,
      durationSeconds,
      steps: res.steps,
      bullFeeUsd: res.feeUsd,
      quoteExpiresAt: res.quoteExpiresAt,
      deadline: Math.min(res.quoteExpiresAt * 1000, this.now + this.d.cfg.fundingGraceSeconds * 1000),
      preparedAt: this.now,
      status: 'awaiting_funding',
    };
  }

  // ------------------------------------------------------------------ funding (buyer reports, Bull confirms)
  async confirmFunded(caller: Caller, jobId: string, body: { stream_key: string; stream_id: string; tx_hashes?: string[] }) {
    this.ownJob(caller, jobId);
    if (typeof body.stream_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(body.stream_id)) throw bad('bad_stream_id', 'stream_id is required');
    return this.locked(`job:${jobId}`, async () => {
      const job = this.getJobDoc(jobId);
      const s = job.streams.find((x) => x.key === body.stream_key);
      if (!s) throw bad('unknown_stream', `no stream ${body.stream_key} on this job`);
      if (s.status !== 'awaiting_funding') throw conflict('already_funded', 'stream already confirmed');
      if (s.deadline < this.now) throw conflict('funding_deadline_passed', 'funding window closed');
      // a stream id can back exactly one Attesta stream, across all jobs
      if (this.d.store.get(C.usedStreams, body.stream_id)) throw conflict('stream_reused', 'stream id already used');
      // the chain, as indexed from the pinned Streams contract, decides; Bull's HTTP view is not consulted
      let lag: number;
      try {
        lag = await this.d.index.lagSeconds();
      } catch {
        lag = Number.POSITIVE_INFINITY;
      }
      this.d.obs?.gauge('attesta_indexer_lag_seconds', Number.isFinite(lag) ? lag : -1);
      if (lag > this.d.cfg.indexerMaxLagSeconds) throw new AppError(503, 'indexer_lagging', `the stream index is ${Number.isFinite(lag) ? `${Math.round(lag)} s` : 'too far'} behind the chain (max ${this.d.cfg.indexerMaxLagSeconds} s); retry shortly`);
      const indexed = await this.d.index.stream(body.stream_id);
      if (!indexed) throw bad('stream_not_found', `no stream ${body.stream_id} on the pinned Timotheia Streams contract (${LOCKED.bull.stream}) yet; retry once the transaction is mined`);
      const onchain: BullStream = asBullStream(indexed);
      const problem = verifyFundedStream(onchain, { payer: job.buyer, payee: s.payee, arbiter: this.d.executor.address, amountUsdg: s.amountUsdg, durationSeconds: s.durationSeconds });
      if (problem) throw bad('stream_mismatch', `stream ${body.stream_id} does not match: ${problem}`);
      // it must be the stream Attesta prepared, not an older one that happens to match
      if (s.preparedAt && onchain.start < Math.floor(s.preparedAt / 1000) - 60) throw bad('stream_mismatch', 'stream started before Attesta prepared it');
      // claim the stream id atomically (insert-only): two jobs, on any instance, can never both claim it
      if (!this.d.store.create(C.usedStreams, { id: body.stream_id, jobId: job.id, key: s.key })) throw conflict('stream_reused', 'stream id already used');
      s.status = onchain.paused ? 'paused' : 'active';
      s.streamId = body.stream_id;
      s.txHashes = body.tx_hashes ?? [];
      s.fundedAt = this.now;
      s.start = onchain.start;
      s.end = onchain.end;
      s.steps = [];
      try {
        await this.onStreamFunded(job, s);
        this.d.store.put(C.jobs, job);
      } catch (e) {
        // nothing was recorded for the job: release the claim so the buyer can confirm this stream again
        this.d.store.delete(C.usedStreams, body.stream_id);
        throw e;
      }
      return this.jobView(job);
    });
  }

  /** Read-modify-write a provider synchronously so concurrent heartbeats are never overwritten. */
  /** For supply adapters: synchronous read-modify-write of a provider record. */
  updateProviderDoc(id: string, fn: (p: Provider) => void): Provider {
    return this.updateProvider(id, fn);
  }

  /** For supply adapters: provisioning failed before the workload ran. Credits vested funds, closes the job. */
  async abortProvisioning(jobId: string, reason: string) {
    await this.locked(`job:${jobId}`, async () => {
      const job = this.getJobDoc(jobId);
      if (job.state !== 'provisioning') return;
      await this.pauseAll(job, reason);
      await this.provisionFailed(job, reason);
      this.d.store.put(C.jobs, job);
    });
  }

  /** Atomic read-modify-write of a provider (row-locked on Postgres): no instance overwrites another's change. */
  private updateProvider(id: string, fn: (p: Provider) => void): Provider {
    const p = this.d.store.update<Provider>(C.providers, id, fn);
    if (!p) throw notFound('provider');
    return p;
  }

  private async onStreamFunded(job: Job, s: StreamRef) {
    const aggregated = this.isAggregated(job);
    // Aggregated supply: nothing may vest before the panel has verified the running lease, so each
    // stream is paused the moment it is confirmed, not once the last one is
    if (aggregated && job.state === 'bond_ready') await this.pauseStream(job, s, 'waiting for the aggregated backend to start');
    if (s.kind === 'fee') {
      // extension fee streams wait (paused) until the earlier fee stream is used up, so the fee
      // never vests faster than compute is delivered
      if (s.key !== 'fee') await this.pauseStream(job, s, 'extension fee waits its turn');
    } else {
      const iv = job.intervals[s.intervalIndex!]!;
      iv.start = s.start!;
      iv.end = s.end!;
      iv.state = 'streaming';
    }
    if (job.state === 'bond_ready') {
      const ready = job.streams.filter((x) => x.key === 'fee' || x.key === 'slice:0').every((x) => x.status === 'active' || (aggregated && x.status === 'paused'));
      if (ready) {
        transition(job, 'funded', 'indexer', 'fee stream and first interval confirmed onchain', this.now);
        transition(job, 'provisioning', 'attesta', 'assigned to provider', this.now);
        await this.enterProvisioning(job);
      }
    } else if (job.state === 'slice_verified' && s.kind === 'provider') {
      transition(job, 'streaming', 'indexer', `interval ${s.intervalIndex} funded`, this.now);
      await this.resumeFee(job);
    } else if (job.state === 'failover' && s.kind === 'provider') {
      transition(job, 'provisioning', 'indexer', `replacement interval ${s.intervalIndex} funded`, this.now);
      await this.enterProvisioning(job);
    }
  }

  private isAggregated(job: Job) {
    return this.d.store.get<Provider>(C.providers, job.providerId)?.source === 'akash';
  }

  private async enterProvisioning(job: Job) {
    const aggregated = this.isAggregated(job);
    // Aggregated supply can take minutes to spin up (bids, image pull): hold every stream paused so
    // the buyer pays nothing until the panel has verified the running lease.
    if (aggregated) await this.pauseAll(job, 'waiting for the aggregated backend to start');
    job.provisionDeadline = this.now + (aggregated ? this.d.cfg.akash.provisionTimeoutSeconds : this.d.cfg.provisionTimeoutSeconds) * 1000;
  }

  // ------------------------------------------------------------------ provider: job attestation and meters
  async attestJob(caller: Caller, jobId: string, report: AttestationReport, signature: string) {
    const p = this.myProvider(caller);
    if (!report || typeof signature !== 'string') throw bad('bad_attestation', 'report and signature are required');
    return this.locked(`job:${jobId}`, () => this.attestJobLocked(p, jobId, report, signature));
  }

  private async attestJobLocked(p: Provider, jobId: string, report: AttestationReport, signature: string) {
    const job = this.getJobDoc(jobId);
    if (job.providerId !== p.id) throw notFound('job');
    if (job.state !== 'provisioning') throw conflict('bad_state', `job is ${job.state}`);
    const node = p.nodes.find((n) => n.nodeId === job.nodeId)!;
    transition(job, 'attesting', p.wallet, 'attestation submitted', this.now);
    job.attestation = await checkAttestation(p, node, job.trustClass, report, signature, job.attestationNonce, this.nowS, 600);
    const decision = await this.d.panel.decide({
      subject: `attest:${job.id}:${job.attestationNonce}`,
      okKind: 'attest_ok',
      failKind: 'attest_fail',
      evidence: { kind: 'attest', provider: { agentKey: p.agentKey, nodes: p.nodes }, node, trustClass: job.trustClass, report, signature, expectedNonce: job.attestationNonce, maxAgeS: 600 },
    });
    job.attestVotes.push(...decision.votes);
    if (!decision.passed) {
      transition(job, 'degraded', 'panel', `attestation failed: ${decision.reason}`, this.now);
      await this.pauseAll(job, 'attestation failed');
      await this.failover(job, `attestation failed: ${decision.reason}`);
    } else {
      const rec = job.attestation!;
      this.updateProvider(p.id, (fp) => {
        const fn = fp.nodes.find((n) => n.nodeId === node.nodeId);
        if (fn) fn.lastAttestation = rec;
      });
      transition(job, 'running', 'panel', '2-of-3 attest_ok', this.now);
      transition(job, 'streaming', 'attesta', 'interval stream live', this.now);
      const cur = job.intervals.at(-1)!;
      const slice = job.streams.find((x) => x.key === `slice:${cur.index}`)!;
      if (slice.status === 'paused') await this.resumeStream(job, slice);
      await this.resumeFee(job);
      delete job.provisionDeadline;
    }
    this.d.store.put(C.jobs, job);
    return this.jobView(job);
  }

  async pushMeter(caller: Caller, jobId: string, body: { meter: Meter; signature: string }) {
    const p = this.myProvider(caller);
    if (!body?.meter || typeof body.signature !== 'string' || !Number.isInteger(body.meter.interval_index)) throw bad('bad_meter', 'meter and signature are required');
    await this.locked(`job:${jobId}`, async () => {
      const job = this.getJobDoc(jobId);
      if (job.providerId !== p.id) throw notFound('job');
      const iv = job.intervals[body.meter.interval_index];
      if (!iv || iv.providerId !== p.id) throw bad('bad_interval', 'unknown interval');
      if (iv.state !== 'streaming') throw conflict('interval_not_open', `interval is ${iv.state}`);
      if (iv.meter) throw conflict('already_metered', 'interval already has a meter');
      iv.meter = { meter: body.meter, signature: body.signature, signer: p.agentKey, hash: meterHash(body.meter, body.signature), receivedAt: this.now };
      this.d.store.put(C.jobs, job);
    });
    await this.tickJob(jobId);
    return { accepted: true };
  }

  // ------------------------------------------------------------------ buyer: close / extend
  async close(caller: Caller, jobId: string, previewId: string | undefined, reason = 'buyer early close') {
    this.ownJob(caller, jobId);
    return this.locked(`job:${jobId}`, async () => {
      const job = this.getJobDoc(jobId);
      const pv = this.checkPreview(caller, previewId, 'close', { jobId });
      if (isTerminal(job.state)) throw conflict('job_finished', `job is ${job.state}`);
      await this.beginClose(job, reason);
      this.d.store.put(C.jobs, job);
      this.markPreviewUsed(pv);
      this.recordMutation(caller, 'close');
      return this.jobView(job);
    });
  }

  async extend(caller: Caller, jobId: string, previewId: string | undefined, extraHours: number) {
    this.ownJob(caller, jobId);
    return this.locked(`job:${jobId}`, async () => {
      const job = this.getJobDoc(jobId);
      const pv = this.checkPreview(caller, previewId, 'extend', { jobId });
      if (pv.extraHours !== extraHours) throw bad('preview_mismatch', 'extra_hours differs from the preview');
      if (isTerminal(job.state) || job.state === 'closing') throw conflict('job_finished', `job is ${job.state}`);
      const pl = this.extensionPlan(job, extraHours);
      const add = pl.plannedIntervals;
      const n = job.streams.filter((s) => s.kind === 'fee').length;
      const feeStream = await this.prepareStream(job, `fee:${n}`, this.d.cfg.treasuryAddress, pl.lineItems.attestaFeeUsdg, add * job.intervalSeconds);
      job.plannedIntervals += add;
      this.authorize(job, toRaw(pl.lineItems.totalUsdg));
      job.previewIds.push(pv.id);
      job.streams.push(feeStream);
      // if the job is waiting at a verified interval with nothing open, open the next one now
      if (job.state === 'slice_verified') await this.openNextInterval(job);
      this.d.store.put(C.jobs, job);
      this.markPreviewUsed(pv);
      this.recordMutation(caller, 'extend');
      return this.jobView(job);
    });
  }

  /** Adds to what the job is authorized to spend, recording when (for the daily cap). */
  private authorize(job: Job, amount: Raw) {
    job.authorizations ??= [{ at: job.createdAt, usdg: job.authorizedUsdg }];
    job.authorizations.push({ at: this.now, usdg: fromRaw(amount) });
    job.authorizedUsdg = fromRaw(toRaw(job.authorizedUsdg) + amount);
  }

  /** Extension priced at the job's exact per-interval amount, identical in preview and execution. */
  private extensionPlan(job: Job, extraHours: number) {
    if (typeof extraHours !== 'number' || !Number.isFinite(extraHours) || extraHours <= 0 || extraHours > MAX_HOURS) throw bad('bad_duration', `extra_hours must be > 0 and at most ${MAX_HOURS}`);
    const add = Math.max(1, Math.ceil(Math.round(extraHours * 3600) / job.intervalSeconds));
    return planIntervals(toRaw(job.intervals[0]!.netUsdg), job.feeBps, job.intervalSeconds, add);
  }

  // ------------------------------------------------------------------ worker tick
  async tick() {
    for (const j of this.d.store.list<Job>(C.jobs, (x) => !isTerminal(x.state))) {
      try {
        await this.tickJob(j.id);
      } catch (e) {
        this.log(`tick ${j.id} failed: ${(e as Error).message}`);
      }
    }
    // credited jobs whose streams are still open on Bull: follow the chain until every stream is done
    for (const j of this.d.store.list<Job>(C.jobs, (x) => x.state === 'credit_issued' && x.streams.some((s) => s.streamId && s.status !== 'cancelled' && s.status !== 'completed'))) {
      try {
        await this.locked(`job:${j.id}`, () => this.reconcileCredit(j.id));
      } catch (e) {
        this.log(`reconcile ${j.id} failed: ${errorText(e)}`);
      }
    }
    for (const p of this.d.store.list<Provider>(C.providers, (x) => x.listed)) {
      try {
        await this.refreshListing(p);
      } catch (e) {
        this.log(`listing refresh ${p.id} failed: ${(e as Error).message}`);
      }
    }
    // housekeeping, at most every 10 minutes (each pass reads whole collections)
    if (this.now - this.lastHousekeeping >= 600_000) {
      this.lastHousekeeping = this.now;
      this.housekeeping();
    }
    this.d.store.pruneHits(Math.floor(this.now / 60_000) - 2); // free-tier rate-limit windows
  }

  private lastHousekeeping = Number.NEGATIVE_INFINITY;
  /**
   * Deletes records nothing needs any more: expired challenges; quotes, spend-action counts, unused
   * previews, idempotency replies and x402 nonce claims older than a day. Used previews are kept
   * (jobs and receipts cite them); x402 refund records are never deleted. An x402 nonce can be dropped
   * after a day: its signed deadline has long passed, and Permit2 itself refuses a used nonce.
   */
  housekeeping() {
    for (const c of this.d.store.list<{ id: string; expiresAt: number }>(C.challenges, (x) => x.expiresAt < this.now)) this.d.store.delete(C.challenges, c.id);
    const day = 86_400_000;
    for (const q of this.d.store.list<Quote>(C.quotes, (x) => x.expiresAt < this.now - day)) this.d.store.delete(C.quotes, q.id);
    for (const m of this.d.store.list<{ id: string; at: number }>(C.mutations, (x) => x.at < this.now - day)) this.d.store.delete(C.mutations, m.id);
    for (const p of this.d.store.list<Preview>(C.previews, (x) => !x.usedAt && x.expiresAt < this.now - day)) this.d.store.delete(C.previews, p.id);
    // an idempotency reply without a time predates this cleanup: old enough to go
    for (const r of this.d.store.list<{ id: string; at?: number }>('idempotency', (x) => (x.at ?? 0) < this.now - day)) this.d.store.delete('idempotency', r.id);
    for (const n of this.d.store.list<{ id: string; at: number }>('x402_nonces', (x) => x.at < this.now - day)) this.d.store.delete('x402_nonces', n.id);
  }

  tickJob(id: string) {
    return this.locked(`job:${id}`, () => this.tickJobLocked(id));
  }

  private async tickJobLocked(id: string) {
    const job = this.getJobDoc(id);
    const before = JSON.stringify(job);
    const now = this.now;
    switch (job.state) {
      case 'reserved':
      case 'bond_ready': {
        if (job.streams.some((s) => s.status === 'awaiting_funding' && s.deadline < now)) {
          transition(job, 'expired', 'attesta', 'not funded in time', now);
          this.freeNode(job);
        }
        break;
      }
      case 'provisioning': {
        if (this.isAggregated(job)) await this.holdPaused(job);
        if (job.provisionDeadline && now > job.provisionDeadline) {
          await this.pauseAll(job, 'provisioning timed out');
          await this.provisionFailed(job, 'provider did not attest in time');
        }
        break;
      }
      case 'streaming': {
        const iv = job.intervals.at(-1)!;
        // Direct hosts prove liveness by agent heartbeats; aggregated jobs by their lease (adapter sets lastLiveAt).
        const lastSeen = () => {
          const fresh = this.d.store.get<Provider>(C.providers, job.providerId)!;
          return fresh.source === 'direct' ? fresh.lastHeartbeatAt : job.lastLiveAt;
        };
        const isStale = () => {
          const t = lastSeen();
          return !t || this.now - t > this.d.cfg.heartbeatTimeoutSeconds * 1000;
        };
        if (isStale() && iv.end !== undefined && this.nowS < iv.end) {
          const d = await this.d.panel.decide({ subject: `live:${job.id}:${iv.index}:${this.nowS}`, okKind: 'resume_stream', failKind: 'pause_stream', evidence: this.liveEvidence(job, 'missed heartbeat / backend not live') });
          job.liveVotes.push(...d.votes);
          if (!d.passed) {
            await this.pauseAll(job, 'missed heartbeat');
            transition(job, 'paused', 'panel', '2-of-3 pause_stream: missed heartbeat', now);
            await this.failover(job, 'missed heartbeat');
          }
          break;
        }
        if (iv.end !== undefined && this.nowS >= iv.end && (iv.meter || this.nowS >= iv.end + METER_GRACE_S)) await this.verifyInterval(job, iv);
        break;
      }
      case 'slice_verified':
      case 'failover': {
        const pending = job.streams.find((s) => s.kind === 'provider' && s.status === 'awaiting_funding');
        if (pending && pending.deadline < now) {
          pending.status = 'abandoned';
          const iv = job.intervals[pending.intervalIndex!];
          if (iv) iv.state = 'cancelled';
          await this.beginClose(job, 'buyer did not fund the next interval');
        }
        break;
      }
      case 'closing': {
        await this.trySettle(job);
        break;
      }
    }
    if (JSON.stringify(job) !== before) this.d.store.put(C.jobs, job);
  }

  private async verifyInterval(job: Job, iv: Interval) {
    const p = this.d.store.get<Provider>(C.providers, iv.providerId)!;
    const d = await this.d.panel.decide({
      subject: `interval:${job.id}:${iv.index}`,
      okKind: 'meter_ok',
      failKind: 'meter_fail',
      evidence: {
        kind: 'meter',
        job: { id: job.id, gpus: job.gpus, sku: job.sku, nodeId: job.nodeId, ...(job.attestation ? { attestation: job.attestation } : {}) },
        interval: { index: iv.index, ...(iv.start !== undefined ? { start: iv.start } : {}), ...(iv.end !== undefined ? { end: iv.end } : {}) },
        provider: { agentKey: p.agentKey, nodes: p.nodes },
        meter: iv.meter?.meter ?? null,
        signature: iv.meter?.signature ?? null,
        nonceSeen: !!(iv.meter && this.d.store.get(C.meterNonces, iv.meter.meter.nonce)),
      },
    });
    iv.votes.push(...d.votes);
    if (iv.meter) this.d.store.put(C.meterNonces, { id: iv.meter.meter.nonce });
    const slice = job.streams.find((s) => s.key === `slice:${iv.index}`)!;
    if (slice.status === 'active') slice.status = 'completed';
    if (d.passed) {
      iv.state = 'verified';
      this.updateProvider(p.id, (x) => x.score.verifiedIntervals++);
      transition(job, 'slice_verified', 'panel', `2-of-3 meter_ok on interval ${iv.index}`, this.now);
      const verified = job.intervals.filter((x) => x.state === 'verified').length;
      if (verified >= job.plannedIntervals) await this.beginClose(job, 'planned duration complete');
      else await this.openNextInterval(job);
    } else {
      iv.state = 'failed';
      this.updateProvider(p.id, (x) => x.score.failedIntervals++);
      // the interval already vested to the provider: credit the buyer, to be covered by the bond
      this.issueCredit(job, toRaw(iv.netUsdg), `interval ${iv.index} failed verification (${d.reason}); recoverable from provider bond`);
      await this.pauseAll(job, 'meter failed');
      transition(job, 'paused', 'panel', `2-of-3 meter_fail on interval ${iv.index}: ${d.reason}`, this.now);
      await this.failover(job, `meter failed: ${d.reason}`);
    }
  }

  private async openNextInterval(job: Job) {
    const verified = job.intervals.filter((x) => x.state === 'verified').length;
    if (verified >= job.plannedIntervals) return;
    if (job.intervals.some((x) => x.state === 'awaiting_funding')) return;
    await this.pauseFee(job); // fee only vests while compute is being delivered
    const p = this.d.store.get<Provider>(C.providers, job.providerId)!;
    const index = job.intervals.length;
    const net = job.intervals[0]!.netUsdg;
    job.intervals.push({ index, providerId: p.id, netUsdg: net, state: 'awaiting_funding', votes: [] });
    job.streams.push(await this.prepareStream(job, `slice:${index}`, p.payoutWallet, net, job.intervalSeconds, index));
  }

  private async failover(job: Job, reason: string) {
    const old = this.updateProvider(job.providerId, (x) => x.score.failovers++);
    const oldNode = job.nodeId;
    this.freeNode(job);
    const curNet = toRaw(job.netPerHourUsdg);
    const rank = { aggregated: 0, bonded_attested: 1, confidential: 2 } as const;
    const options = this.offers({ sku: job.sku, gpus: job.gpus, limit: 100 }).filter(
      // never the slot that just failed; aggregated supply (Akash) may move to another slot of the same provider
      (o) => o.id !== `${old.id}:${oldNode}` && (o.provider_id !== old.id || old.source !== 'direct') && rank[o.trust_class] >= rank[job.trustClass] && toRaw(o.price_net_usdg_per_gpu_hour) * BigInt(job.gpus) <= curNet,
    );
    const verified = job.intervals.filter((x) => x.state === 'verified').length;
    const remaining = job.plannedIntervals - verified;
    // An interrupted interval may have partly vested; its unvested part comes back on cancel. Count the
    // replacement as one more interval of spend, cumulatively, so repeated failovers can never push the
    // job past its policy/job cap.
    const policy = this.getPolicy(job.buyer);
    const interrupted = job.intervals.at(-1)!;
    const extra = interrupted.state === 'streaming' ? toRaw(interrupted.netUsdg) : 0n;
    const fits = toRaw(job.authorizedUsdg) + extra <= effectiveJobCap(policy);
    // take the first option that is still free on the row-locked copy (another instance may have taken it)
    let next: (typeof options)[number] | undefined;
    let np: Provider | undefined;
    for (const o of remaining > 0 && fits ? options : []) {
      let taken: Provider | undefined;
      try {
        taken = this.d.store.update<Provider>(C.providers, o.provider_id, (x) => {
          const n = x.nodes.find((y) => y.nodeId === o.node_id);
          if (!n || !x.listed || n.busyJobId || (n.reservedUntil && n.reservedUntil > this.now)) throw new NodeTaken();
          n.busyJobId = job.id;
        });
      } catch (e) {
        if (e instanceof NodeTaken) continue;
        throw e;
      }
      if (taken) {
        next = o;
        np = taken;
        break;
      }
    }
    if (!next || !np) {
      if (job.state !== 'paused' && job.state !== 'degraded') transition(job, 'paused', 'attesta', reason, this.now);
      await this.beginClose(job, `${reason}; no qualifying replacement host`);
      return;
    }
    if (job.state === 'paused' || job.state === 'degraded') transition(job, 'failover', 'attesta', `${reason}; moving to ${next.provider_id}`, this.now);
    job.failovers.push({ from: job.providerId, to: np.id, at: this.now, reason });
    if (extra > 0n) this.authorize(job, extra);
    job.providerId = np.id;
    job.nodeId = next.node_id;
    job.attestationNonce = randomBytes(16).toString('hex');
    delete job.attestation;
    // the interrupted interval: buyer cancels it (unvested returns); a fresh interval goes to the new host.
    // An interval that was offered but never funded is withdrawn so it cannot be paid to the old host.
    const cur = job.intervals.at(-1)!;
    if (cur.state === 'streaming' || cur.state === 'awaiting_funding') cur.state = 'cancelled';
    for (const s of job.streams) if (s.status === 'awaiting_funding' && s.kind === 'provider') s.status = 'abandoned';
    const index = job.intervals.length;
    const net = job.intervals[0]!.netUsdg;
    job.intervals.push({ index, providerId: np.id, netUsdg: net, state: 'awaiting_funding', votes: [] });
    try {
      job.streams.push(await this.prepareStream(job, `slice:${index}`, np.payoutWallet, net, job.intervalSeconds, index));
    } catch (e) {
      job.intervals.at(-1)!.state = 'cancelled';
      await this.beginClose(job, `${reason}; could not prepare replacement payment: ${(e as Error).message}`);
    }
  }

  private async provisionFailed(job: Job, reason: string) {
    // anything that vested while nothing was delivered is banked as a credit; the buyer cancels to recover the rest
    let vested = 0n;
    const states: BullStream[] = [];
    for (const s of job.streams.filter((x) => x.streamId)) {
      const st = await this.d.bull.getStream(s.streamId!);
      states.push(st);
      s.vestedUsdg = st.vested;
      s.unvestedUsdg = st.unvested;
      s.status = streamStatus(st);
      vested += toRaw(st.vested);
    }
    job.reconciledAt = this.now;
    for (const s of job.streams) if (s.status === 'awaiting_funding') s.status = 'abandoned';
    if (vested > 0n) this.issueCredit(job, vested, `provisioning failed: ${reason}`);
    job.closeReason = reason;
    transition(job, 'credit_issued', 'attesta', reason, this.now);
    this.freeNode(job);
    this.writeReceipt(job, states);
  }

  /**
   * A credit_issued job whose streams are not all cancelled or finished (at most once a minute): re-read
   * every stream from Bull, credit whatever vested since the last reading (one audited credit per top-up),
   * and rewrite the receipt so the refund and stream statuses match the chain. Stops once every stream
   * is cancelled or finished. The job stays credit_issued.
   */
  private async reconcileCredit(id: string) {
    const job = this.getJobDoc(id);
    if (job.state !== 'credit_issued') return;
    const funded = job.streams.filter((s) => s.streamId);
    if (funded.every((s) => s.status === 'cancelled' || s.status === 'completed')) return;
    if (job.reconciledAt !== undefined && this.now - job.reconciledAt < 60_000) return;
    const states: BullStream[] = [];
    let grew = 0n;
    let changed = false;
    for (const s of funded) {
      const st = await this.d.bull.getStream(s.streamId!);
      states.push(st);
      const before = toRaw(s.vestedUsdg ?? '0');
      if (toRaw(st.vested) > before) grew += toRaw(st.vested) - before;
      const status = streamStatus(st);
      if (s.vestedUsdg !== st.vested || s.unvestedUsdg !== st.unvested || s.status !== status) changed = true;
      s.vestedUsdg = st.vested;
      s.unvestedUsdg = st.unvested;
      s.status = status;
    }
    job.reconciledAt = this.now;
    if (grew > 0n) this.issueCredit(job, grew, 'vested after provisioning failed (reconciled with Timotheia)');
    if (changed) this.writeReceipt(job, states);
    this.d.store.put(C.jobs, job);
  }

  private async beginClose(job: Job, reason: string) {
    if (job.state === 'closing' || isTerminal(job.state)) return;
    await this.pauseAll(job, reason);
    for (const s of job.streams) if (s.status === 'awaiting_funding') s.status = 'abandoned';
    for (const iv of job.intervals) if (iv.state === 'awaiting_funding') iv.state = 'cancelled';
    job.closeReason = reason;
    if (['degraded', 'failover', 'paused', 'slice_verified', 'streaming', 'running'].includes(job.state)) {
      transition(job, 'closing', 'attesta', reason, this.now);
    } else if (job.state === 'provisioning') {
      await this.provisionFailed(job, reason);
      return;
    } else if (job.state === 'bond_ready' || job.state === 'reserved') {
      transition(job, 'expired', 'attesta', reason, this.now);
    }
    this.freeNode(job);
    await this.trySettle(job);
  }

  private async trySettle(job: Job) {
    if (job.state !== 'closing') return;
    const funded = job.streams.filter((s) => s.streamId);
    const states: BullStream[] = [];
    for (const s of funded) states.push(await this.d.bull.getStream(s.streamId!));
    const done = states.every((st) => st.status === 'cancelled' || toRaw(st.unvested) === 0n);
    funded.forEach((s, i) => {
      const st = states[i]!;
      s.vestedUsdg = st.vested;
      s.unvestedUsdg = st.unvested;
      if (st.status === 'cancelled') s.status = 'cancelled';
      else if (toRaw(st.unvested) === 0n) s.status = 'completed';
    });
    if (!done) return; // waiting for the buyer to send cancel transactions
    const net = sum(...funded.filter((s) => s.kind === 'provider').map((s) => toRaw(s.vestedUsdg ?? '0')));
    const totalVested = sum(...funded.map((s) => toRaw(s.vestedUsdg ?? '0')));
    const verifiedNet = sum(...job.intervals.filter((i) => i.state === 'verified').map((i) => toRaw(i.netUsdg)));
    transition(job, totalVested === 0n && verifiedNet === 0n && net === 0n ? 'refunded' : 'settled', 'indexer', 'all streams finished or cancelled', this.now);
    this.writeReceipt(job, states);
  }

  // ------------------------------------------------------------------ helpers
  private issueCredit(job: Job, amount: Raw, reason: string) {
    const c: Credit = { id: newId('cr'), wallet: job.buyer, amountUsdg: fromRaw(amount), reason, jobId: job.id, createdAt: this.now };
    this.d.store.put(C.credits, c);
    job.creditsUsdg = fromRaw(toRaw(job.creditsUsdg) + amount);
    this.d.store.audit('attesta', 'credit.issue', job.id, c);
  }

  private freeNode(job: Job) {
    for (const p of this.d.store.list<Provider>(C.providers, (x) => x.nodes.some((n) => n.busyJobId === job.id))) {
      this.updateProvider(p.id, (fp) => {
        for (const n of fp.nodes) if (n.busyJobId === job.id) delete n.busyJobId;
      });
    }
  }

  private async pauseStream(job: Job, s: StreamRef, why: string) {
    if (!s.streamId || s.status !== 'active') return;
    try {
      const st = await this.d.bull.getStream(s.streamId);
      if (st.status === 'cancelled' || toRaw(st.unvested) === 0n) {
        s.status = st.status === 'cancelled' ? 'cancelled' : 'completed';
        s.vestedUsdg = st.vested;
        s.unvestedUsdg = st.unvested;
        return;
      }
      if (st.paused || this.d.executor.pauseInFlight?.(s.streamId)) {
        s.status = 'paused';
        return;
      }
      // returns once the RPC accepted the tx; the confirmer reports mined / late / not mined in 15 s
      s.pauseTriedAt = this.now;
      const tx = await this.d.executor.pause(s.streamId);
      // 'noop': Bull gave no pause transaction for a stream it reports as vesting, so nothing was sent
      if (tx === 'noop') throw new Error(`nothing was sent: Timotheia returned no pause transaction for stream ${s.streamId} while it is still vesting (executor returned 'noop')`);
      s.status = 'paused';
      this.d.store.audit('executor', 'stream.pause', job.id, { stream: s.streamId, why, tx });
    } catch (e) {
      // Sev-0: a stream that should be paused may still be vesting
      const msg = errorText(e);
      this.d.store.audit('executor', 'stream.pause_failed', job.id, { stream: s.streamId, error: msg });
      this.alert({ kind: 'pause_broadcast_failed', job_id: job.id, stream_id: s.streamId, message: msg });
    }
  }

  /**
   * Aggregated jobs while provisioning: every tick, re-read each stream from Bull, record what it says,
   * and pause again any stream that is still vesting (at most once every 15 s per stream). A failure
   * raises the Sev-0 alert again (the same alert at most once a minute).
   */
  private async holdPaused(job: Job) {
    for (const s of job.streams) {
      if (!s.streamId || s.status === 'cancelled' || s.status === 'completed' || s.status === 'abandoned') continue;
      let st: BullStream;
      try {
        st = await this.d.bull.getStream(s.streamId);
      } catch (e) {
        this.log(`could not read stream ${s.streamId} of ${job.id}: ${errorText(e)}`);
        continue;
      }
      s.vestedUsdg = st.vested;
      s.unvestedUsdg = st.unvested;
      if (st.status === 'cancelled') s.status = 'cancelled';
      else if (toRaw(st.unvested) === 0n) s.status = 'completed';
      else if (st.paused) s.status = 'paused';
      else if (this.d.executor.pauseInFlight?.(s.streamId)) continue; // broadcast, not mined yet: the confirmer owns it
      else {
        s.status = 'active'; // Bull says it is vesting, whatever we recorded
        if (s.pauseTriedAt !== undefined && this.now - s.pauseTriedAt < 15_000) continue;
        await this.pauseStream(job, s, 'held paused while the aggregated backend starts');
      }
    }
  }
  private async resumeStream(job: Job, s: StreamRef) {
    if (!s.streamId || s.status !== 'paused') return;
    await this.d.executor.resume(s.streamId);
    s.status = 'active';
    this.d.store.audit('executor', 'stream.resume', job.id, { stream: s.streamId });
    // A paused stream's clock stopped, so its interval now ends later: recompute the window from
    // what is still unvested, whatever Bull reports as `end`.
    if (s.kind === 'provider' && s.intervalIndex !== undefined) {
      const iv = job.intervals[s.intervalIndex];
      const st = await this.d.bull.getStream(s.streamId);
      const deposit = toRaw(st.deposit);
      if (iv && deposit > 0n) {
        const remaining = Number((BigInt(s.durationSeconds) * toRaw(st.unvested) + deposit - 1n) / deposit);
        iv.end = this.nowS + remaining;
        iv.start = iv.end - s.durationSeconds;
      }
    }
  }
  private async pauseAll(job: Job, why: string) {
    for (const s of job.streams) await this.pauseStream(job, s, why);
  }
  private async pauseFee(job: Job) {
    for (const s of job.streams.filter((x) => x.kind === 'fee')) await this.pauseStream(job, s, 'between intervals');
  }
  private async resumeFee(job: Job) {
    // exactly one fee stream may vest at a time: if one is already running with something left, keep it
    for (const s of job.streams.filter((x) => x.kind === 'fee' && x.streamId && x.status === 'active')) {
      const st = await this.d.bull.getStream(s.streamId!);
      if (st.status !== 'cancelled' && toRaw(st.unvested) > 0n && !st.paused) return;
      s.status = st.status === 'cancelled' ? 'cancelled' : toRaw(st.unvested) === 0n ? 'completed' : 'paused';
      s.vestedUsdg = st.vested;
      s.unvestedUsdg = st.unvested;
    }
    // otherwise resume the oldest fee stream that still has something to vest
    for (const s of job.streams.filter((x) => x.kind === 'fee' && x.streamId && x.status === 'paused')) {
      const st = await this.d.bull.getStream(s.streamId!);
      if (toRaw(st.unvested) > 0n) {
        await this.resumeStream(job, s);
        return;
      }
    }
  }

  private writeReceipt(job: Job, states: BullStream[]) {
    const funded = job.streams.filter((s) => s.streamId);
    const vested = (k: 'provider' | 'fee') => sum(...funded.filter((s) => s.kind === k).map((s) => toRaw(s.vestedUsdg ?? '0')));
    const refunded = sum(...states.map((st) => (st.status === 'cancelled' ? toRaw(st.deposit) - toRaw(st.vested) : 0n)));
    const body = {
      version: 'attesta.receipt.v1',
      job_id: job.id,
      state: job.state,
      sku: job.sku,
      gpus: job.gpus,
      region: job.region,
      trust_class: job.trustClass,
      buyer: job.buyer,
      providers: [...new Set(job.intervals.map((i) => i.providerId))].map((id) => {
        const p = this.d.store.get<Provider>(C.providers, id)!;
        return { id, payout_wallet: p.payoutWallet, bond_agreement_id: p.bond?.agreementId ?? null };
      }),
      amounts: {
        provider_net_usdg: fromRaw(vested('provider')),
        attesta_fee_usdg: fromRaw(vested('fee')),
        attesta_fee_bps: job.feeBps,
        refunded_usdg: fromRaw(refunded),
        credits_issued_usdg: job.creditsUsdg,
        bull_fee_quoted_usd: fromRaw(sum(...funded.map((s) => toRaw(s.bullFeeUsd)))),
      },
      bull: {
        chain: LOCKED.chain,
        streams_contract: LOCKED.bull.stream,
        streams: funded.map((s) => ({ key: s.key, stream_id: s.streamId, tx_hashes: s.txHashes ?? [], payee: s.payee, deposit_usdg: s.amountUsdg, vested_usdg: s.vestedUsdg, status: s.status, bull_url: `https://api.timotheia.com/api/v1/streams/${s.streamId}?chain=${LOCKED.chain}` })),
      },
      attestation: job.attestation ? { hash: job.attestation.hash, platform: job.attestation.platform, verified: job.attestation.verified, verified_at: utcMs(job.attestation.at), votes: job.attestVotes.map(voteView) } : null,
      // meter bodies stay exactly as signed (Unix seconds, UTC); start/end here are ISO UTC
      intervals: job.intervals.map((i) => ({ index: i.index, provider_id: i.providerId, state: i.state, start: utcS(i.start), end: utcS(i.end), net_usdg: i.netUsdg, meter: i.meter ? { hash: i.meter.hash, signer: i.meter.signer, signature: i.meter.signature, received_at: utcMs(i.meter.receivedAt), body: i.meter.meter } : null, votes: i.votes.map(voteView) })),
      live_votes: job.liveVotes.map(voteView),
      panel: { size: LOCKED.panel.size, threshold: LOCKED.panel.threshold, seats: this.d.panel.seats.map((s) => ({ address: s.address, seat: s.seat })), executor: this.d.executor.address, disclosure: PANEL_DISCLOSURE },
      policy_hash: job.policyHash,
      preview_ids: job.previewIds,
      ...(job.priceChecks ? { price_check: job.priceChecks } : {}),
      failovers: job.failovers.map((f) => ({ ...f, at: utcMs(f.at) })),
      close_reason: job.closeReason ?? null,
      history: job.history.map((h) => ({ ...h, at: utcMs(h.at) })),
      created_at: utcMs(job.createdAt),
      settled_at: utcMs(this.now),
    };
    const receipt_hash = hashOf(body);
    job.receiptHash = receipt_hash;
    this.d.store.put(C.receipts, { id: job.id, receipt_hash, ...body });
  }

  receipt(jobId: string) {
    const r = this.d.store.get<Record<string, unknown>>(C.receipts, jobId);
    if (!r) throw notFound('receipt');
    const { id: _id, ...rest } = r;
    return rest;
  }

  credits(wallet: string) {
    const list = this.d.store.list<Credit>(C.credits, (c) => sameAddr(c.wallet, wallet));
    // balance_usdg: what Attesta still owes this wallet. Credits are paid back in USDG from the treasury
    // (src/settlement/creditPayout.ts), never applied to a later job.
    const open = isOpen;
    return {
      wallet: wallet.toLowerCase(),
      balance_usdg: fromRaw(sum(...list.filter(open).map((c) => toRaw(c.amountUsdg)))),
      credits: list.map((c) => ({ id: c.id, amount_usdg: c.amountUsdg, reason: c.reason, job_id: c.jobId, at: utcMs(c.createdAt), status: open(c) ? 'open' : 'paid', paid_tx: c.paid?.tx ?? null, paid_at: utcMs(c.paid?.at), consumed_by: c.consumedBy ?? null })),
    };
  }

  listJobs(caller: Caller) {
    return Promise.all(this.d.store.list<Job>(C.jobs, (j) => sameAddr(j.buyer, caller.key.wallet)).map((j) => this.jobView(j, false)));
  }
  async getJob(caller: Caller, id: string) {
    return this.jobView(this.ownJob(caller, id));
  }

  /** Job as the buyer sees it, including the exact transactions they need to send next. */
  async jobView(job: Job, withActions = true) {
    // Per-stream amounts: a single-job view reads every open stream from Bull now (a stream that is
    // cancelled or finished keeps its final reading); a list of jobs shows the last reading. If a read
    // fails, the last reading is shown.
    const live = new Map<string, BullStream>();
    if (withActions) {
      for (const s of job.streams.filter((x) => x.streamId && x.status !== 'cancelled' && x.status !== 'completed')) {
        try {
          live.set(s.streamId!, await this.d.bull.getStream(s.streamId!));
        } catch (e) {
          this.log(`job view ${job.id}: could not read stream ${s.streamId}: ${errorText(e)}`);
        }
      }
    }
    const actions: { kind: 'fund' | 'cancel'; stream_key: string; stream_id?: string; amount_usdg?: string; bull_fee_usd?: string; deadline?: string; steps?: unknown[]; transaction?: unknown; why: string }[] = [];
    if (withActions) {
      for (const s of job.streams) {
        if (s.status === 'awaiting_funding') {
          actions.push({ kind: 'fund', stream_key: s.key, amount_usdg: s.amountUsdg, bull_fee_usd: s.bullFeeUsd, deadline: utcMs(s.deadline)!, steps: s.steps, why: s.kind === 'fee' ? 'Attesta fee stream (refundable if you stop early)' : `provider stream for interval ${s.intervalIndex}` });
        }
      }
      // Cancel actions: every funded stream once the job is closing/credited, and — at any time —
      // the stream of an interval that was interrupted by a failover (its unvested part is the buyer's).
      const all = job.state === 'closing' || job.state === 'credit_issued';
      for (const s of job.streams.filter((x) => x.streamId && x.status !== 'cancelled' && x.status !== 'completed')) {
        const iv = s.kind === 'provider' ? job.intervals.find((i) => i.index === s.intervalIndex) : undefined;
        if (!all && iv?.state !== 'cancelled') continue;
        // the reading taken above; a stream Timotheia could not be read for just now is skipped (a second
        // call here would fail the whole view) and offered again on the next read
        const st = live.get(s.streamId!);
        if (!st) continue;
        if (st.status !== 'cancelled' && toRaw(st.unvested) > 0n && st.cancelTransaction) {
          actions.push({ kind: 'cancel', stream_key: s.key, stream_id: s.streamId!, transaction: st.cancelTransaction, why: `recover ${st.unvested} unvested USDG` });
        }
      }
    }
    const cur = job.intervals.at(-1);
    // While the job is billing (streaming): funded_until = when the interval already paid into Bull ends;
    // planned_until = when the planned duration ends if it keeps running (each later interval is funded in
    // turn). Both null otherwise: nothing vests while paused, provisioning or between intervals.
    const billing = job.state === 'streaming' && cur?.state === 'streaming' && cur.end !== undefined;
    const verified = job.intervals.filter((i) => i.state === 'verified').length;
    const plannedLeft = Math.max(0, job.plannedIntervals - verified - 1); // after the current interval
    return {
      id: job.id,
      state: job.state,
      sku: job.sku,
      gpus: job.gpus,
      trust_class: job.trustClass,
      region: job.region,
      provider_id: job.providerId,
      buyer: job.buyer,
      interval_seconds: job.intervalSeconds,
      planned_intervals: job.plannedIntervals,
      verified_intervals: job.intervals.filter((i) => i.state === 'verified').length,
      current_interval: cur ? { index: cur.index, state: cur.state, start: utcS(cur.start), end: utcS(cur.end), net_usdg: cur.netUsdg, metered: !!cur.meter } : null,
      authorized_usdg: job.authorizedUsdg,
      credits_usdg: job.creditsUsdg,
      /** What the job costs per hour while it runs, provider net plus Attesta fee, all GPUs (nothing vests while paused). */
      spend_per_hour_usdg: fromRaw(toRaw(job.netPerHourUsdg) + toRaw(job.feePerHourUsdg)),
      funded_until: billing ? utcS(cur.end) : null,
      planned_until: billing ? utcS(cur.end! + plannedLeft * job.intervalSeconds) : null,
      policy_hash: job.policyHash,
      /** FLOPX price checks (information, and a block before funding if the policy says so; never part of a verdict) */
      price_check: job.priceChecks ?? null,
      streams: job.streams.map((s) => {
        const st = s.streamId ? live.get(s.streamId) : undefined;
        // vested = already paid to the payee; unvested = still the buyer's (recoverable by cancelling). null until funded
        return { key: s.key, kind: s.kind, status: s.status, stream_id: s.streamId ?? null, amount_usdg: s.amountUsdg, vested_usdg: st?.vested ?? s.vestedUsdg ?? null, unvested_usdg: st?.unvested ?? s.unvestedUsdg ?? null, payee: s.payee };
      }),
      next_actions: actions,
      access: job.access ?? null,
      backend: job.akash ? { kind: 'akash', phase: job.akash.phase, dseq: job.akash.dseq ?? null, provider: job.akash.provider ?? null } : null,
      backend_error: job.provisionError ? { step: job.provisionError.step, message: job.provisionError.message, first_at: utcMs(job.provisionError.firstAt), last_at: utcMs(job.provisionError.lastAt), count: job.provisionError.count } : null,
      close_reason: job.closeReason ?? null,
      receipt_url: job.receiptHash ? `/v1/receipts/${job.id}` : null,
      history: job.history.map((h) => ({ ...h, at: utcMs(h.at) })),
      created_at: utcMs(job.createdAt),
      updated_at: utcMs(job.updatedAt),
    };
  }
}

/** A stream's status as Bull reports it. */
function streamStatus(st: BullStream): StreamRef['status'] {
  if (st.status === 'cancelled') return 'cancelled';
  if (toRaw(st.unvested) === 0n) return 'completed';
  return st.paused ? 'paused' : 'active';
}

/** An error's text, never empty (a timeout or a non-Error throw still says what happened). */
function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name || 'unknown error';
  return String(e) || 'unknown error';
}

/** Panel votes are signed with `at` (epoch ms) in the signed body: keep it, add the UTC form. */
const voteView = (v: Vote) => ({ ...v, at_utc: utcMs(v.at) });

export type JobView = Awaited<ReturnType<Market['jobView']>>;
export type { JobState };
