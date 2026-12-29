/** Repeatable thousand-page refresh benchmark with the repository's offline embedding fixture. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, freemem, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { parseCollectionRequest } from "../../src/pipeline/collection/types";
import type { CollectionLease, CollectionState } from "../../src/store/CollectionStore";
import { DocumentRetrieverService } from "../../src/store/DocumentRetrieverService";
import { DocumentStore } from "../../src/store/DocumentStore";
import { openDatabase } from "../../src/store/openDatabase";
import { loadConfig } from "../../src/utils/config";
import { server } from "../../test/mock-server";

const directory = mkdtempSync(path.join(tmpdir(), "docs-refresh-benchmark-"));
const dbPath = path.join(directory, "store.db");
const config = loadConfig({}, { configPath: path.join(directory, "absent-config.yaml") });
config.app.embeddingModel = "openai:text-embedding-3-small";
config.app.storePath = dbPath;
process.env.OPENAI_API_KEY = "offline-fixture-only";
server.listen({ onUnhandledRequest: "error" });
const store = new DocumentStore(dbPath, config);
const retriever = new DocumentRetrieverService(store, config);
const ref = { library: "refresh-benchmark", version: "1" };
const fixture = parseCollectionRequest(readFileSync("test/fixtures/github-collection/request.json", "utf8"));
const terms = ["installation", "authentication", "routing", "caching", "database", "streaming", "migration", "configuration", "deployment", "testing"];
let versionId = 0;
let errors = 0;
let queryNumber = 0;
let generatedCharacters = 0;
const peak = { rss: 0, heap: 0, database: 0, wal: 0, staging: 0, downloads: 0 };
let observer: ReturnType<typeof openDatabase> | undefined;
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();

function size(file: string): number {
  try { return statSync(file).size; } catch { return 0; }
}

function sample(): void {
  const memory = process.memoryUsage();
  peak.rss = Math.max(peak.rss, memory.rss);
  peak.heap = Math.max(peak.heap, memory.heapUsed);
  peak.database = Math.max(peak.database, size(dbPath));
  peak.wal = Math.max(peak.wal, size(`${dbPath}-wal`));
  const row = observer?.prepare(`SELECT COALESCE(sum(length(CAST(content AS BLOB)) + length(metadata) + COALESCE(length(embedding), 0) + 128), 0) AS bytes FROM collection_chunks`).get() as { bytes: number } | undefined;
  peak.staging = Math.max(peak.staging, row?.bytes ?? 0);
}

async function startCandidate(): Promise<CollectionLease> {
  const state: CollectionState = {
    request: { ...fixture, ...ref, jobId: randomUUID(), attemptId: randomUUID() },
    scraperOptions: fixture.options, refresh: false, phase: "importing", localOnly: true,
    staged: true, attempts: [], completion: { reason: "queue-exhausted", outcomes: {}, failures: [] },
  };
  versionId = (await store.claimVersion(ref.library, ref.version, "replace", { collection: state })).versionId;
  const lease = store.collections.acquire(state.request.jobId, "benchmark", 3600_000);
  assert(lease);
  return lease;
}

async function collect(lease: CollectionLease, revision: number): Promise<void> {
  for (let page = 0; page < 1000; page++) {
    store.stageCollectionPage(lease, {
      url: `https://benchmark.example/docs/page-${page}`, title: `Guide ${page}`, depth: 1,
      sourceContentType: "text/markdown", contentType: "text/markdown", etag: null, lastModified: null,
      chunks: Array.from({ length: 10 }, (_, section) => ({
        content: `Guide ${page}, revision ${revision}, section ${section}. The ${terms[page % terms.length]} reference explains options, error handling, examples and recommended settings for a documentation client. `.repeat(3),
        types: ["text"], section: { level: 1, path: [`Section ${section}`] },
      })),
    });
    if (revision === 1) generatedCharacters += Array.from({ length: 10 }, (_, section) =>
      `Guide ${page}, revision ${revision}, section ${section}. The ${terms[page % terms.length]} reference explains options, error handling, examples and recommended settings for a documentation client. `.repeat(3).length).reduce((a, b) => a + b, 0);
    await immediate();
  }
}

async function query(): Promise<number> {
  const term = terms[queryNumber++ % terms.length];
  const began = performance.now();
  try {
    const result = await retriever.searchWithMetadata(ref.library, ref.version, `${term} settings examples`, 5);
    assert.equal(result.metadata.searchMode, "hybrid");
    assert(result.results.length > 0);
    assert(result.results.every(hit => hit.batchId === result.metadata.batchId));
  } catch (error) { errors++; throw error; }
  return performance.now() - began;
}

async function querySet(count: number): Promise<number[]> {
  const values: number[] = [];
  for (let index = 0; index < count; index++) { values.push(await query()); await delay(5); }
  return values;
}

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, p50Ms: sorted[Math.ceil(sorted.length * .5) - 1], p95Ms: sorted[Math.ceil(sorted.length * .95) - 1], maxMs: sorted.at(-1) };
}

let timer: ReturnType<typeof setInterval> | undefined;
try {
  await store.initialize();
  observer = openDatabase(dbPath, { readonly: true });
  timer = setInterval(sample, 100);
  const initial = await startCandidate();
  await collect(initial, 1);
  await store.prepareStagedVersion(initial, new AbortController().signal);
  store.publishStagedVersion(initial);
  assert.equal(await store.countChunksByVersionId(versionId), 10000);
  await querySet(40);
  const before = distribution(await querySet(200));
  const cpu = process.cpuUsage();
  const began = performance.now();
  const update = await startCandidate();
  let complete = false;
  let updateError: unknown;
  const stages = { collectMs: 0, indexMs: 0, assessMs: 0, publishMs: 0 };
  const refresh = (async () => {
    let beganStage = performance.now();
    await collect(update, 2);
    stages.collectMs = performance.now() - beganStage;
    beganStage = performance.now();
    await store.prepareStagedVersion(update, new AbortController().signal, async () => { await immediate(); });
    stages.indexMs = performance.now() - beganStage;
    sample();
    beganStage = performance.now();
    store.assessStagedVersion(update);
    stages.assessMs = performance.now() - beganStage;
    beganStage = performance.now();
    store.publishStagedVersion(update);
    stages.publishMs = performance.now() - beganStage;
    sample();
  })().catch(error => { updateError = error; }).finally(() => { complete = true; });
  const duringValues: number[] = [];
  while (!complete) { duringValues.push(await query()); await delay(5); }
  await refresh;
  if (updateError) throw updateError;
  const elapsedMs = performance.now() - began;
  const usedCpu = process.cpuUsage(cpu);
  const during = distribution(duringValues);
  const after = distribution(await querySet(200));
  sample();
  const report = {
    timestamp: new Date().toISOString(), node: process.version, platform: process.platform,
    hardware: { cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalRam: totalmem(), freeRam: freemem() },
    dataset: { pages: 1000, chunks: 10000, dimensions: 1536, model: "repository deterministic trigram fixture (offline, not real model inference)", generatedCharacters },
    scope: "Same process, SQLite on disk, real vector/FTS indexes and atomic update; excludes HTTP crawling, Chromium and real model inference. Before/during/after compare this implementation, not a separate historical binary.",
    before, during, after, p95IncreasePercent: (during.p95Ms / before.p95Ms - 1) * 100,
    p95TargetMet: during.p95Ms <= before.p95Ms * 1.3, errors, elapsedMs, stages,
    cpuMs: { user: usedCpu.user / 1000, system: usedCpu.system / 1000 }, peakBytes: peak,
    maxEventLoopDelayMs: loop.max / 1e6, publishedChunks: await store.countChunksByVersionId(versionId),
  };
  assert.equal(report.publishedChunks, 10000);
  assert.equal(errors, 0);
  mkdirSync("docs/infrastructure", { recursive: true });
  writeFileSync("docs/infrastructure/refresh-performance-evidence.json", `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  clearInterval(timer);
  loop.disable();
  observer?.close();
  await store.shutdown();
  server.close();
  rmSync(directory, { recursive: true, force: true });
}
