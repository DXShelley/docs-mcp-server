import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import { HttpResponse, http } from "msw";
import { onTestFinished } from "vitest";
import { CollectionArtifactWriter } from "../src/pipeline/collection/artifact";
import { type CollectionRequest, parseCollectionRequest } from "../src/pipeline/collection/types";
import { server } from "./mock-server";
import type { ScrapeCompletion } from "../src/scraper/failures";

/** A completed runner result served through the real GitHub client and artifact reader. */
export interface MockCollectionRun {
  request: CollectionRequest;
  zip: Buffer;
  completedAt: string;
}

/**
 * Serves collection v1 artifacts at the same API boundary as the real runner.
 * @param onDispatch Observes the persisted dispatch intent before GitHub accepts it.
 * @param behavior Overrides the remote completion for failure and retry scenarios.
 * @returns Captured requests and completed runs for recovery and failure assertions.
 */
export async function mockCollectionRunner(onDispatch?: (request: CollectionRequest) => Promise<void>, behavior: { completion?: ScrapeCompletion } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "collection-runner-test-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const requests: CollectionRequest[] = [];
  const runs = new Map<number, MockCollectionRun>();
  const api = "https://api.github.com/repos/owner/collection";
  const workflowPath = ".github/workflows/collect-docs.yml";
  const metadata = (id: number, run: MockCollectionRun) => ({
    id, name: `docs-collection-${run.request.attemptId}`, size_in_bytes: run.zip.length,
    expired: false, expires_at: new Date(Date.parse(run.completedAt) + 7 * 24 * 60 * 60_000).toISOString(),
    digest: `sha256:${createHash("sha256").update(run.zip).digest("hex")}`,
    workflow_run: { id, head_sha: "a".repeat(40), head_branch: "collection-v1" },
  });
  const runResponse = (id: number, run: MockCollectionRun) => ({
    id, workflow_id: 9, path: workflowPath, event: "workflow_dispatch", head_branch: "collection-v1",
    head_sha: "a".repeat(40), run_attempt: 1, status: "completed", conclusion: "success",
    display_title: `docs-collection-${run.request.jobId}-${run.request.attemptId}`,
    created_at: run.completedAt, updated_at: run.completedAt,
  });
  server.use(
    http.get(`${api}/actions/workflows/collect-docs.yml`, () => HttpResponse.json({ id: 9, path: workflowPath, state: "active" })),
    http.post(`${api}/actions/workflows/collect-docs.yml/dispatches`, async ({ request: incoming }) => {
      const input = await incoming.json() as { inputs: { request_json: string } };
      const request = parseCollectionRequest(input.inputs.request_json);
      await onDispatch?.(request);
      requests.push(request);
      const id = 100 + requests.length;
      const outputDir = path.join(directory, String(id));
      const writer = await CollectionArtifactWriter.create(outputDir);
      for (const [depth, url] of [request.sourceUrl, `${request.sourceUrl}/guide`].entries())
        await writer.append({ url, contentUrl: `${url}.md`, depth, title: "Remote guide",
          sourceContentType: "text/markdown", contentType: "text/markdown", etag: '"remote"', lastModified: null,
          chunks: [{ content: `remotequartz complete content ${depth}`, types: ["text"], section: { level: 1, path: ["Remote guide"] } }],
        });
      const completedAt = new Date().toISOString();
      await writer.finish(request, { producerVersion: "fixture-v1", runId: id, runAttempt: 1, headSha: "a".repeat(40), startedAt: completedAt },
        behavior.completion ?? { reason: "queue-exhausted", outcomes: { stored: 2 }, failures: [] });
      const zipPath = path.join(directory, `${id}.zip`);
      const output = createWriteStream(zipPath);
      const archive = new ZipArchive({ zlib: { level: 1 } });
      const closed = new Promise<void>((resolve, reject) => {
        output.on("close", resolve);
        output.on("error", reject);
        archive.on("error", reject);
      });
      archive.pipe(output);
      archive.file(path.join(outputDir, "manifest.json"), { name: "manifest.json" });
      archive.file(path.join(outputDir, "pages.ndjson"), { name: "pages.ndjson" });
      await archive.finalize();
      await closed;
      runs.set(id, { request, zip: await readFile(zipPath), completedAt });
      return HttpResponse.json({ workflow_run_id: id });
    }),
    http.get(`${api}/actions/workflows/9/runs`, () => HttpResponse.json({ total_count: runs.size,
      workflow_runs: [...runs].map(([id, run]) => runResponse(id, run)) })),
    http.get(`${api}/actions/runs/:id`, ({ params }) => {
      const id = Number(params.id);
      const run = runs.get(id);
      return run ? HttpResponse.json(runResponse(id, run)) : new HttpResponse(null, { status: 404 });
    }),
    http.get(`${api}/actions/runs/:id/attempts/1/jobs`, ({ params }) => {
      const run = runs.get(Number(params.id));
      const names = ["Set up job", "Check out source", "Set up Node.js", "Install dependencies", "Build application", "Prepare browser", "Write request data", "Collect on GitHub runner", "Upload collection result"];
      return HttpResponse.json({ jobs: run ? [{ name: "collect", started_at: run.completedAt, steps: names.map((name, index) => ({ name, number: index + 1, status: "completed", conclusion: "success", started_at: run.completedAt, completed_at: run.completedAt })) }] : [] });
    }),
    http.get(`${api}/actions/runs/:id/artifacts`, ({ params }) => {
      const id = Number(params.id);
      const run = runs.get(id);
      return HttpResponse.json({ total_count: run ? 1 : 0, artifacts: run ? [metadata(id, run)] : [] });
    }),
    http.get(`${api}/actions/artifacts/:id`, ({ params }) => {
      const id = Number(params.id);
      const run = runs.get(id);
      return run ? HttpResponse.json(metadata(id, run)) : new HttpResponse(null, { status: 404 });
    }),
    http.get(`${api}/actions/artifacts/:id/zip`, ({ params }) => HttpResponse.redirect(`https://collection.blob.core.windows.net/${params.id}.zip`, 302)),
    http.get("https://collection.blob.core.windows.net/:file", ({ params }) => {
      const run = runs.get(Number(String(params.file).replace(".zip", "")));
      return run ? new HttpResponse(new Uint8Array(run.zip)) : new HttpResponse(null, { status: 404 });
    }),
    http.post(`${api}/actions/runs/:id/cancel`, () => new HttpResponse(null, { status: 409 })),
  );
  return { requests, runs };
}
