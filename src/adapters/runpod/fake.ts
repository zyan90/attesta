// In-memory RunPod for tests and local runs: the same shapes as the v2 API, on the app's clock.
import type { Clock } from '../../lib/util.ts';
import { RunpodError, type CreatePod, type RunpodClient, type RunpodGpuType, type RunpodPod } from './client.ts';

interface FakePod extends RunpodPod {
  createdS: number;
}

export class FakeRunpod implements RunpodClient {
  clock: Clock;
  /** seconds from create to RUNNING */
  startSeconds = 60;
  /** GPU utilization the fake reports while RUNNING */
  util = 92;
  memoryUtil = 71;
  catalog: RunpodGpuType[] = [
    { id: 'NVIDIA H100 80GB HBM3', name: 'H100 SXM', memory: 80, secure: true, maxCount: 8, price: { secure: 2.99, community: 2.69 }, availability: 'HIGH' },
    { id: 'NVIDIA H100 PCIe', name: 'H100 PCIe', memory: 80, secure: true, maxCount: 8, price: { secure: 2.39 }, availability: 'LOW' },
    { id: 'NVIDIA H200', name: 'H200 SXM', memory: 141, secure: true, maxCount: 8, price: { secure: 3.59 }, availability: 'MEDIUM' },
    { id: 'NVIDIA GeForce RTX 4090', name: 'RTX 4090', memory: 24, secure: true, maxCount: 8, price: { secure: 0.44 }, availability: 'HIGH' },
  ];
  pods = new Map<string, FakePod>();
  created: CreatePod[] = [];
  deleted: string[] = [];
  private seq = 0;
  constructor(clock: Clock) {
    this.clock = clock;
  }
  private nowS() {
    return Math.floor(this.clock.now() / 1000);
  }
  async gpuTypes() {
    return this.catalog.map((g) => ({ ...g }));
  }
  async createPod(req: CreatePod) {
    if (req.cloud !== 'SECURE') throw new RunpodError(400, 'runpod_error', 'fake: only SECURE is offered');
    if (!this.catalog.some((g) => g.id === req.gpu.id)) throw new RunpodError(400, 'runpod_error', `fake: no capacity for ${req.gpu.id}`);
    this.created.push(req);
    const id = `pod${++this.seq}fake`;
    const g = this.catalog.find((x) => x.id === req.gpu.id)!;
    const p: FakePod = { id, name: req.name, status: 'PROVISIONING', cloud: 'SECURE', gpu: { id: req.gpu.id, count: req.gpu.count, memory: g.memory ?? 0 }, cost: (g.price?.secure ?? 0) * req.gpu.count, createdS: this.nowS(), runtime: null };
    this.pods.set(id, p);
    return this.view(p);
  }
  async getPod(id: string) {
    const p = this.pods.get(id);
    return p ? this.view(p) : null;
  }
  async deletePod(id: string) {
    const p = this.pods.get(id);
    if (!p) throw new RunpodError(404, 'runpod_error', 'fake: no such pod');
    p.status = 'TERMINATED';
    this.deleted.push(id);
  }
  /** Test helper: the pod dies (host failure). */
  kill(id: string) {
    const p = this.pods.get(id);
    if (p) p.status = 'EXITED';
  }
  private view(p: FakePod): RunpodPod {
    if ((p.status === 'PROVISIONING' || p.status === 'STARTING') && this.nowS() - p.createdS >= this.startSeconds) {
      p.status = 'RUNNING';
      p.startedAt = new Date(this.clock.now()).toISOString();
    }
    const running = p.status === 'RUNNING';
    const count = p.gpu?.count ?? 0;
    const { createdS: _c, ...out } = p;
    return { ...out, runtime: running ? { uptime: this.nowS() - p.createdS, gpus: Array.from({ length: count }, () => ({ util: this.util, memoryUtil: this.memoryUtil })), ports: [] } : null };
  }
}
