// Public, read-only view of the onchain Attesta verifier (AttestaRegistry on Robinhood Chain): one rental's
// verdict with its commit and reveal status, recent verdicts, and the verifier's seats, fees and subsidy.
// Reads only: no key, no transaction. Served over MCP (get_verdict, list_verdicts, get_verifier_config)
// and REST (GET /v1/verdicts, /v1/verdicts/:id, /v1/verifier/config).
import { createPublicClient, http, type Hex } from 'viem';
import { addressesFor, attestaFeesAbi, attestaRegistryAbi, attestaSubsidyAbi, attestaValidatorsAbi, DEPLOYMENTS, LOG_SPAN } from '@attesta/contracts';
import { FIELD_NAMES, FLAG, skuById, skuTable } from '@attesta/core';
import { bad, conflict, notFound } from '../lib/util.ts';
import type { Store } from '../lib/store.ts';
import { LINK_COLL, type LinkRecord } from './link.ts';

export const VERDICT_NAMES = ['Match', 'Insufficient Evidence', 'Mismatch'] as const;
const VERDICT_CODES = ['match', 'insufficient_evidence', 'mismatch'] as const;
const RESULT_NAMES = ['match', 'mismatch', 'insufficient'] as const;
const STATUS = ['none', 'open', 'closed', 'finalized'] as const;
const ZERO32 = '0x' + '0'.repeat(64);

type Contract = 'registry' | 'fees' | 'subsidy' | 'validators';
export interface EventLog {
  args: Record<string, any>;
  transactionHash: string;
  blockNumber: bigint;
}
/** The chain reads this module needs; the live one is viem over the public RPC, tests pass a fake. */
export interface VerifierReads {
  chainId: number;
  addresses: Record<Contract, string>;
  read(c: Contract, fn: string, args?: unknown[]): Promise<any>;
  /** Registry events, optionally for one job key, oldest first. */
  events(name: string, jobKey?: string): Promise<EventLog[]>;
}

const ABIS: Record<Contract, any> = { registry: attestaRegistryAbi, fees: attestaFeesAbi, subsidy: attestaSubsidyAbi, validators: attestaValidatorsAbi };

export function viemVerifierReads(chainId: number, rpcUrl: string): VerifierReads {
  const a = addressesFor(chainId);
  const addresses = { registry: a.registry, fees: a.fees, subsidy: a.subsidy, validators: a.validators } as Record<Contract, string>;
  const c = createPublicClient({ transport: http(rpcUrl) });
  const from = BigInt((DEPLOYMENTS as any)[chainId]?.block ?? 0);
  return {
    chainId,
    addresses,
    read: (k, fn, args = []) => c.readContract({ address: addresses[k] as Hex, abi: ABIS[k], functionName: fn, args } as any),
    async events(name, jobKey) {
      const latest = await c.getBlockNumber();
      const out: EventLog[] = [];
      for (let lo = from; lo <= latest; lo += LOG_SPAN) {
        const hi = lo + LOG_SPAN - 1n < latest ? lo + LOG_SPAN - 1n : latest;
        const logs = await c.getContractEvents({ address: addresses.registry as Hex, abi: attestaRegistryAbi, eventName: name as any, ...(jobKey ? { args: { jobKey: jobKey as Hex } } : {}), fromBlock: lo, toBlock: hi } as any);
        for (const l of logs as any[]) out.push({ args: l.args, transactionHash: l.transactionHash, blockNumber: l.blockNumber });
      }
      return out;
    },
  };
}

const num = (v: unknown) => Number(v);
const skuName = (id: number) => skuById(id)?.sku ?? (id ? `sku ${id}` : null);

function verdictView(v: { state: unknown; field: unknown; results: unknown; independent: unknown; deviating: unknown; missing?: unknown; flags: unknown }) {
  const state = num(v.state);
  const results = num(v.results);
  const flags = num(v.flags);
  return {
    verdict: VERDICT_NAMES[state] ?? `state ${state}`,
    code: VERDICT_CODES[state] ?? null,
    deciding_field: state === 0 ? null : (FIELD_NAMES[num(v.field)] ?? null),
    fields: Object.fromEntries(FIELD_NAMES.map((f, i) => [f, RESULT_NAMES[(results >> (2 * i)) & 3]])),
    independent_validators: num(v.independent),
    flags: Object.entries(FLAG)
      .filter(([, bit]) => (flags & (bit as number)) !== 0)
      .map(([k]) => k),
  };
}

/** One rental's verdict. `jobKey` is the registry's bytes32 job key. */
export async function getVerdict(r: VerifierReads, jobKey: string) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(jobKey)) throw bad('bad_job_key', 'job_key must be a 0x-prefixed bytes32');
  const [meta, terms, commits] = await Promise.all([r.read('registry', 'jobMeta', [jobKey]), r.read('registry', 'jobTerms', [jobKey]), r.read('registry', 'commitsOf', [jobKey])]);
  const status = num(meta[5]);
  if (status === 0) throw notFound(`no rental with job key ${jobKey} on the verifier registry ${r.addresses.registry}`);
  const [registered, committed, revealed, finalized] = await Promise.all([r.events('JobRegistered', jobKey), r.events('Committed', jobKey), r.events('Revealed', jobKey), r.events('VerdictFinalized', jobKey)]);
  const mask = num(commits[2]);
  const side = (party: number, digest: string) => ({
    committed: digest !== ZERO32,
    commit_tx: committed.find((e) => num(e.args.party) === party)?.transactionHash ?? null,
    revealed: (mask & (1 << party)) !== 0,
    reveal_tx: revealed.find((e) => num(e.args.party) === party)?.transactionHash ?? null,
  });
  const fin = finalized.at(-1);
  const reg = registered[0];
  return {
    job_key: jobKey,
    chain_id: r.chainId,
    registry: r.addresses.registry,
    market_id: num(meta[0]),
    marketplace_job_id: reg?.args.jobId ?? null,
    node_index: num(meta[1]),
    buyer: meta[2],
    status: STATUS[status] ?? `status ${status}`,
    gpu: skuName(num(terms[2])),
    gpu_count: num(terms[3]),
    policy_version: num(terms[0]),
    validated: Boolean(terms[5]),
    registered_tx: reg?.transactionHash ?? null,
    closed_at: num(meta[4]) ? new Date(num(meta[4]) * 1000).toISOString() : null,
    reports: { provider: side(0, commits[0]), buyer: side(1, commits[1]) },
    result: fin ? { ...verdictView(fin.args as any), tx_hash: fin.transactionHash, block: Number(fin.blockNumber) } : null,
  };
}

/** Recent finalized verdicts, newest first, optionally for one provider (node agent address) or GPU. */
export async function listVerdicts(r: VerifierReads, o: { limit?: number; provider?: string; gpu?: string } = {}) {
  const limit = o.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw bad('bad_limit', 'limit must be a whole number from 1 to 100');
  let skuId: number | undefined;
  if (o.gpu) {
    const hit = skuTable().find((s) => s.sku.toLowerCase() === o.gpu!.toLowerCase());
    if (!hit) throw bad('bad_gpu', `gpu must be one of ${skuTable().map((s) => s.sku).join(', ')}`);
    skuId = hit.skuId;
  }
  const provider = o.provider?.toLowerCase();
  if (provider && !/^0x[0-9a-f]{40}$/.test(provider)) throw bad('bad_provider', 'provider must be the 0x address of the node agent');
  const logs = (await r.events('VerdictFinalized')).reverse();
  const out = [];
  const agents = new Map<number, string>();
  for (const l of logs) {
    if (out.length >= limit) break;
    const k = l.args.jobKey as string;
    const [meta, terms] = await Promise.all([r.read('registry', 'jobMeta', [k]), r.read('registry', 'jobTerms', [k])]);
    const nodeIdx = num(meta[1]);
    if (skuId !== undefined && num(terms[2]) !== skuId) continue;
    if (provider) {
      if (!agents.has(nodeIdx)) agents.set(nodeIdx, String((await r.read('registry', 'nodeOf', [nodeIdx]))[0]?.agent ?? '').toLowerCase());
      if (agents.get(nodeIdx) !== provider) continue;
    }
    out.push({ job_key: k, market_id: num(meta[0]), node_index: nodeIdx, gpu: skuName(num(terms[2])), gpu_count: num(terms[3]), ...verdictView(l.args as any), tx_hash: l.transactionHash, block: Number(l.blockNumber) });
  }
  return { chain_id: r.chainId, registry: r.addresses.registry, count: out.length, verdicts: out };
}

const attesta = (wei: unknown) => {
  const w = BigInt(wei as bigint);
  const whole = w / 10n ** 18n;
  const frac = (w % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
};

/** Verifier seats, fees (in ATTESTA) and the subsidy split, read from the deployed contracts. */
export async function verifierConfig(r: VerifierReads) {
  const [schedule, params, balance, panel, genesis, open, seatsOpen, independent, active, marketCount, policy] = await Promise.all([
    r.read('fees', 'schedule'),
    r.read('subsidy', 'params'),
    r.read('subsidy', 'balance'),
    r.read('validators', 'PANEL'),
    r.read('validators', 'GENESIS_SEATS'),
    r.read('validators', 'OPEN_SEATS'),
    r.read('validators', 'seatsOpen'),
    r.read('validators', 'independentActive'),
    r.read('validators', 'activeValidators'),
    r.read('registry', 'marketCount'),
    r.read('registry', 'policy'),
  ]);
  const rate = num(params.rateBps);
  return {
    chain_id: r.chainId,
    contracts: r.addresses,
    seats: { panel_size: num(panel), genesis_seats: num(genesis), open_seats: num(open), open_seats_free: num(seatsOpen), active_validators: (active as unknown[]).length, independent_active: num(independent) },
    fees_attesta: { base_fee: attesta(schedule.baseFee), live_add_on: attesta(schedule.liveAddOn), dispute_fee: attesta(schedule.disputeFee), marketplace_deposit: attesta(schedule.marketDeposit), burn_bps: num(schedule.burnBps) },
    subsidy: {
      rate_bps: rate,
      new_marketplace_bps: num(params.newMarketBps),
      split_of_base_fee_attesta: { subsidy_pays: attesta((BigInt(schedule.baseFee) * BigInt(rate)) / 10000n), marketplace_pays: attesta(BigInt(schedule.baseFee) - (BigInt(schedule.baseFee) * BigInt(rate)) / 10000n) },
      vault_balance_attesta: attesta(balance),
      market_cap_attesta: attesta(params.marketCap),
      global_cap_attesta: attesta(params.globalCap),
    },
    registry: { marketplaces: num(marketCount), policy_version: num(policy.version), commit_window_s: num(policy.commitWindowS), reveal_window_s: num(policy.revealWindowS) },
  };
}

/** A small TTL cache in front of the chain: MCP and REST callers share it, so a burst costs one read. */
export function cachedReads(inner: VerifierReads, ttlMs = 15_000, now: () => number = Date.now): VerifierReads {
  const memo = new Map<string, { at: number; v: Promise<any> }>();
  const hit = <T>(key: string, f: () => Promise<T>): Promise<T> => {
    const m = memo.get(key);
    if (m && now() - m.at < ttlMs) return m.v;
    const v = f();
    memo.set(key, { at: now(), v });
    v.catch(() => memo.delete(key));
    if (memo.size > 2000) memo.clear();
    return v;
  };
  return {
    chainId: inner.chainId,
    addresses: inner.addresses,
    read: (c, fn, args = []) => hit(`r:${c}:${fn}:${JSON.stringify(args, (_, x) => (typeof x === 'bigint' ? String(x) : x))}`, () => inner.read(c, fn, args)),
    events: (name, jobKey) => hit(`e:${name}:${jobKey ?? ''}`, () => inner.events(name, jobKey)),
  };
}

// one cached reader per Market (tests swap in a fake with setVerdictReads)
const readers = new WeakMap<object, VerifierReads>();
export function setVerdictReads(m: object, r: VerifierReads) {
  readers.set(m, r);
}
export function verdictReads(m: { d: { cfg: { rpcUrl: string } } }, chainId: number): VerifierReads {
  let r = readers.get(m);
  if (!r) {
    if (!(DEPLOYMENTS as any)[chainId]) throw conflict('verifier_not_deployed', `the Attesta verifier is not deployed on chain ${chainId}`);
    r = cachedReads(viemVerifierReads(chainId, m.d.cfg.rpcUrl));
    readers.set(m, r);
  }
  return r;
}

/** A job id (job_…) through this marketplace's link record, or a raw 0x job key. */
export function resolveJobKey(store: Store, id: string): string {
  if (/^0x[0-9a-fA-F]{64}$/.test(id)) return id;
  if (!/^job_[A-Za-z0-9_-]+$/.test(id)) throw bad('bad_job', 'give a job id (job_…) or a 0x job key');
  const rec = store.get<LinkRecord>(LINK_COLL, id);
  if (!rec?.jobKey) throw notFound(`verifier record for ${id} (it is not registered on the onchain verifier)`);
  return rec.jobKey;
}
