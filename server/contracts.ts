// Internal contracts between server modules. Each module is built independently
// against these interfaces; server/index.ts wires them together.
import type {
  AgentInfo,
  DomainInfo,
  LossPoint,
  ModelInfo,
  NeuronInfo,
  PageRecord,
  SectorInfo,
  ServerMsg,
  SimJob,
  SimResult,
  Stats,
  Trace,
  ClientMsg,
} from '../shared/protocol.ts'

export type Emit = (msg: ServerMsg) => void

/** Spawned agents retire after this long (the hub's per-IP live-spawn limit uses the same window). */
export const SPAWN_TTL_MS = 3 * 60 * 60_000

/** Error codes CrawlerApi.spawn() attaches as `err.code`. */
export type SpawnErrorCode = 'name-taken' | 'cap'

/** server/crawler/crawler.ts — `export function createCrawler(opts): CrawlerApi` */
export interface CrawlerOptions {
  agents: number;             // genesis agent count (default 24 → 3 per arm)
  dataDir: string;            // where dataset.jsonl lives (server/data)
  pace: number;               // visual pacing multiplier for per-step min dwell (1 = default, 0 = none)
  emit: Emit;                 // broadcast to all clients: agent, trace, page, reject, discover, domain
  onText: (text: string, page: PageRecord) => void; // cleaned text of every ACCEPTED page → trainer
}

export interface CrawlerApi {
  start(): void;
  stop(): Promise<void>;
  agents(): AgentInfo[];
  /** Stats fields owned by the crawler (index.ts merges neuron/model fields). */
  stats(): Pick<Stats, 'pages' | 'tokens' | 'bytes' | 'domains' | 'frontier' | 'rejected' | 'dupes' | 'errors' | 'agentsActive' | 'agentsTotal' | 'pagesPerMin' | 'tokensPerMin' | 'uptime'>;
  sectors(): SectorInfo[];
  domains(): DomainInfo[];
  recent(n: number): PageRecord[];           // newest first
  traces(n: number): Trace[];                // newest first, global
  agentTraces(id: number, n: number): Trace[];
  searchPages(q: string, sector: number | null, n: number): PageRecord[];
  spawn(name: string, owner: string | null, sector: number): AgentInfo;
  /** Page vectors for neuron jobs (shared/vectorize.ts, VEC_DIM=256). */
  vectorCount(): number;
  /** Returns up to n [pageId, vector] pairs starting at `offset` (wraps around). */
  vectors(offset: number, n: number): { ids: string[]; vecs: Float32Array[] };
  /**
   * Newest page vectors (rows of a job), NEWEST FIRST: entry k is the page at
   * corpus index vectorCount()-1-k (the coordinator's coverage tracking relies on it).
   */
  newestVectors(n: number): { ids: string[]; vecs: Float32Array[] };
  /** Called by the coordinator when GPU neurons find a semantic near-duplicate. */
  markSemanticDup(pageId: string, dupOfId: string, sim: number): void;
}

/** server/trainer/trainer.ts — `export function createTrainer(opts): TrainerApi` */
export interface TrainerOptions {
  dataDir: string;            // checkpoint lives at <dataDir>/sepia.ckpt (binary)
  emit: Emit;                 // loss + sample messages
}

export interface TrainerApi {
  start(): void;
  stop(): Promise<void>;
  feed(text: string): void;   // append cleaned page text to the training corpus
  info(): ModelInfo;
  lossHistory(): LossPoint[]; // downsampled to <= 1000 points
  samples(): { step: number; text: string }[]; // newest first, <= 20
  generate(prompt: string, n: number, temperature: number): Promise<{ text: string; ms: number }>;
}

/** server/neurons/coordinator.ts — `export function createCoordinator(opts): CoordinatorApi` */
export interface CoordinatorOptions {
  crawler: Pick<CrawlerApi, 'vectorCount' | 'vectors' | 'newestVectors' | 'markSemanticDup'>;
  emit: Emit;                 // broadcast: neurons, ink
}

/** Opaque per-connection handle; index.ts creates one per websocket. */
export interface NeuronConn {
  id: string;
  send: (msg: ServerMsg) => void;
  /** Remote client IP (normalized; IPv6 to its /64) — strikes, cooldowns and per-IP caps key on it. */
  ip?: string;
  /** Bytes queued on the socket but not yet written (jobs are not issued while it is backed up). */
  buffered?: () => number;
  /** Close the underlying socket (used when a neuron is kicked). */
  close?: (code: number, reason: string) => void;
}

export interface CoordinatorApi {
  handle(conn: NeuronConn, msg: ClientMsg): void;   // neuron.register / job.request / job.result / neuron.leave
  disconnect(conn: NeuronConn): void;
  neurons(): NeuronInfo[];
  stats(): Pick<Stats, 'neurons' | 'gflops' | 'jobsDone' | 'jobsVerified' | 'inkIssued'>;
}

export type { SimJob, SimResult }
