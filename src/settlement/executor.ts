// The executor wallet is the single onchain arbiter on every Attesta stream. It relays the
// 2-of-3 panel: it pauses or resumes a stream only after quorum. It can never move funds
// (Bull rule) and is never the payer, payee or treasury.
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { LOCKED, type Config } from '../config.ts';
import { sameAddr } from '../lib/util.ts';
import type { BullClient, BullTx } from './bull.ts';
import type { FakeBull } from './fakeBull.ts';

export interface Executor {
  address: string;
  pause(streamId: string): Promise<string>;
  resume(streamId: string): Promise<string>;
}

export class FakeExecutor implements Executor {
  address: string;
  bull: FakeBull;
  constructor(bull: FakeBull, address: string) {
    this.bull = bull;
    this.address = address;
  }
  async pause(id: string) {
    this.bull.pause(id, this.address);
    return `fake-pause-${id}`;
  }
  async resume(id: string) {
    this.bull.resume(id, this.address);
    return `fake-resume-${id}`;
  }
}

export class ChainExecutor implements Executor {
  address: string;
  bull: BullClient;
  wallet: ReturnType<typeof createWalletClient>;
  reader: ReturnType<typeof createPublicClient>;
  constructor(cfg: Config, bull: BullClient) {
    if (!cfg.executorPrivateKey) throw new Error('EXECUTOR_PRIVATE_KEY is required when BULL_MODE=http');
    const account = privateKeyToAccount(cfg.executorPrivateKey as Hex);
    this.address = account.address;
    this.bull = bull;
    const chain = defineChain({
      id: LOCKED.chainId,
      name: 'Robinhood Chain',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [cfg.rpcUrl] } },
    });
    this.wallet = createWalletClient({ account, chain, transport: http(cfg.rpcUrl) });
    this.reader = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
  }
  async send(id: string, pick: 'pauseTransaction' | 'resumeTransaction'): Promise<string> {
    const s = await this.bull.getStream(id);
    if (!sameAddr(s.arbiter, this.address)) throw new Error(`executor is not the arbiter of stream ${id}`);
    const tx = s[pick] as BullTx | null;
    if (!tx) return 'noop';
    if (!sameAddr(tx.to, LOCKED.bull.stream)) throw new Error(`refusing ${pick}: target is not the pinned Streams contract`);
    if (BigInt(tx.value ?? 0) !== 0n) throw new Error(`refusing ${pick}: carries ETH`);
    const hash = await this.wallet.sendTransaction({ account: this.wallet.account!, chain: this.wallet.chain, to: tx.to as Hex, data: tx.data as Hex, value: 0n });
    // a pause only counts once it is mined: a reverted or dropped tx means the stream is still vesting
    const receipt = await this.reader.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== 'success') throw new Error(`${pick} ${hash} reverted on chain`);
    return hash;
  }
  pause(id: string) {
    return this.send(id, 'pauseTransaction');
  }
  resume(id: string) {
    return this.send(id, 'resumeTransaction');
  }
}
