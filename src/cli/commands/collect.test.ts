import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockSite } from "../../../test/mock-site";
import { parseCollectionRequest } from "../../pipeline/collection/types";
import * as database from "../../store/openDatabase";
import { createCli } from "../index";
import { collectDocuments } from "./collect";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
}));

describe("standalone collect CLI", () => {
  const site = mockSite("https://docs.example.com");
  let root: string;
  const run = {
    runId: 123,
    runAttempt: 1,
    headSha: "a".repeat(40),
    producerVersion: "3.7.1",
  };
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "collect-cli-"));
    vi.stubEnv("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "1");
    vi.stubEnv("OPENAI_API_KEY", "must-not-use-this");
    vi.spyOn(database, "openDatabase");
  });
  afterEach(async () => {
    process.exitCode = 0;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  async function request() {
    return parseCollectionRequest(
      await readFile("test/fixtures/github-collection/request.json", "utf8"),
    );
  }
  it("runs the registered CLI against public content without a database or embedding service", async () => {
    site.page(
      "/guide",
      "# Original guide\n\nA complete public page retains its URL and chunks.",
      { type: "text/markdown" },
    );
    const input = path.join(root, "request.json");
    await writeFile(input, JSON.stringify(await request()));
    await createCli([
      "node",
      "docs-mcp-server",
      "collect",
      "--request-file",
      input,
      "--output-dir",
      path.join(root, "output"),
      "--store-path",
      path.join(root, "unused"),
      "--no-telemetry",
    ]).parse();
    expect(database.openDatabase).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual(["output", "request.json"]);
    const manifest = JSON.parse(
      await readFile(path.join(root, "output/manifest.json"), "utf8"),
    );
    expect(manifest.result).toBe("complete");
    const page = JSON.parse(
      (await readFile(path.join(root, "output/pages.ndjson"), "utf8")).trim(),
    );
    expect(page.url).toBe(site.url("/guide"));
    expect(page.chunks[0].content).toContain("Original guide");
    expect(page).not.toHaveProperty("embedding");
    expect(process.exitCode).not.toBe(1);
  });
  it("returns a failed manifest for a missing entry and the CLI sets a failing exit status", async () => {
    site.notFound("/guide");
    const input = path.join(root, "request.json");
    await writeFile(input, JSON.stringify(await request()));
    await createCli([
      "node",
      "docs-mcp-server",
      "collect",
      "--request-file",
      input,
      "--output-dir",
      path.join(root, "output"),
      "--no-telemetry",
    ]).parse();
    expect(process.exitCode).toBe(1);
    const manifest = JSON.parse(
      await readFile(path.join(root, "output/manifest.json"), "utf8"),
    );
    expect(manifest).toMatchObject({ result: "failed", failure: { code: "NOT_FOUND" } });
  });
  it("writes a cancelled manifest without fetching or indexing", async () => {
    const controller = new AbortController();
    controller.abort();
    const manifest = await collectDocuments(
      await request(),
      path.join(root, "output"),
      run,
      controller.signal,
    );
    expect(manifest).toMatchObject({
      result: "failed",
      summary: { reason: "cancelled" },
      payload: { records: 0 },
    });
    expect(site.requests).toEqual([]);
    expect(database.openDatabase).not.toHaveBeenCalled();
  });
  it("rejects credentials before creating any output or opening a backend", async () => {
    const input = path.join(root, "invalid.json");
    await writeFile(
      input,
      JSON.stringify({ ...(await request()), headers: { Authorization: "secret" } }),
    );
    await expect(
      createCli([
        "node",
        "docs-mcp-server",
        "collect",
        "--request-file",
        input,
        "--output-dir",
        path.join(root, "output"),
      ]).parse(),
    ).rejects.toThrow("Invalid collection v1 request");
    expect(await readdir(root)).toEqual(["invalid.json"]);
    expect(database.openDatabase).not.toHaveBeenCalled();
  });
});
