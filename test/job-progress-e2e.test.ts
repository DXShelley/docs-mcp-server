import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PipelineJobStatus, type PipelineJob } from "../src/pipeline/types";
import { createApiClient } from "../src/services/apiClient";
import { getFreePort, runCli, startCliServer, stopChildProcess, storeFingerprint, withStore, writeTestConfig } from "./test-helpers";

const id = "0fddc9ef-f910-49b2-b3ca-3239be402761";
let directory: string;
let configPath: string;
const job: PipelineJob = { id, library: "progress-example", version: "1", status: PipelineJobStatus.COMPLETED, phase: "publishing", createdAt: new Date(), startedAt: new Date(), finishedAt: new Date(), sourceUrl: "https://user:password@example.com/docs?token=secret#private", scraperOptions: null, progress: null, error: null };

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "job-progress-e2e-"));
  configPath = writeTestConfig(directory);
  await withStore(directory, async service => {
    service.jobProgress.observe({ ...job, status: PipelineJobStatus.RUNNING, finishedAt: null }, { action: "Installing dependencies", actor: "github", source: job.sourceUrl ?? "" });
    service.jobProgress.observe(job);
  }, { configPath });
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

describe("job progress across interfaces", () => {
  it("reads durable history from the local CLI without writing to the store", async () => {
    const before = storeFingerprint(path.join(directory, "documents.db"));
    const output = await runCli(["jobs", id, "--store-path", directory, "--config", configPath, "--output", "json"]);
    expect(output.code, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({ job: { id, activity: { action: "Publication committed" } }, history: [{ action: "Installing dependencies" }, { action: "Publication committed" }] });
    expect(output.stdout).not.toMatch(/password|token|secret|private/);
    expect(storeFingerprint(path.join(directory, "documents.db"))).toBe(before);
  });

  it("exposes the same bounded history through API, remote CLI, MCP text and resources", async () => {
    const server = await startCliServer(["server", "--protocol", "http", "--host", "127.0.0.1", "--port", String(await getFreePort()), "--store-path", directory, "--config", configPath], { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", LOG_LEVEL: "info" });
    const apiUrl = new URL("/api", server.url).href;
    const { api, close } = createApiClient(apiUrl, { subscriptions: false });
    const client = new Client({ name: "progress-test", version: "1" });
    try {
      const history = await api.getJobHistory.query({ id, after: 0 });
      expect(history).toHaveLength(2);
      expect(await api.getJobHistory.query({ id, after: history[0].sequence })).toHaveLength(1);
      const output = await runCli(["jobs", id, "--server-url", apiUrl, "--output", "json"]);
      expect(output.code, output.stderr).toBe(0);
      expect(JSON.parse(output.stdout).history).toEqual(history);
      await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", server.url)));
      const result = await client.callTool({ name: "get_job_info", arguments: { jobId: id } });
      expect(result.structuredContent).toMatchObject({ job: { id, activity: { action: "Publication committed" } }, history });
      expect(JSON.stringify(result.content)).toContain("Installing dependencies");
      const resource = await client.readResource({ uri: `docs://jobs/${id}` });
      expect(JSON.stringify(resource)).toContain("Installing dependencies");
      const listed = await client.callTool({ name: "list_jobs", arguments: {} });
      expect(JSON.stringify(listed.content)).toContain("Publication committed");
    } finally { await client.close(); close(); await stopChildProcess(server.process); }
  });
});
