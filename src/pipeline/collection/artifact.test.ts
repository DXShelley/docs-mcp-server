import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CollectionArtifactWriter,
  readCollectionPages,
  validateCollectionArtifact,
} from "./artifact";
import {
  COLLECTION_LIMITS,
  type CollectionManifest,
  collectionPageSchema,
  parseCollectionRequest,
} from "./types";

const run = {
  runId: 123,
  runAttempt: 1,
  headSha: "a".repeat(40),
  producerVersion: "3.7.1",
};
describe("collection artifact trust boundary", () => {
  const limits = { ...COLLECTION_LIMITS };
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "collection-artifact-"));
  });
  afterEach(async () => {
    Object.assign(COLLECTION_LIMITS, limits);
    await rm(directory, { recursive: true, force: true });
  });
  it("checks actual expanded bytes and line lengths while streaming", async () => {
    const { request, manifest, payload } = await fixture();
    const file = await zip([
      { name: "manifest.json", content: JSON.stringify(manifest) },
      { name: "pages.ndjson", content: payload },
    ]);
    Object.assign(COLLECTION_LIMITS, { line: 32 });
    await expect(validateCollectionArtifact(file, request, run)).rejects.toThrow();
    Object.assign(COLLECTION_LIMITS, { line: limits.line, expanded: payload.length - 1 });
    await expect(validateCollectionArtifact(file, request, run)).rejects.toThrow();
  });

  async function fixture() {
    const request = parseCollectionRequest(
      await readFile("test/fixtures/github-collection/request.json", "utf8"),
    );
    const pages = (await readFile("test/fixtures/github-collection/pages.ndjson", "utf8"))
      .trim()
      .split("\n")
      .map((line) => collectionPageSchema.parse(JSON.parse(line)));
    const writer = await CollectionArtifactWriter.create(path.join(directory, "output"));
    await Promise.all(pages.map((page) => writer.append(page)));
    const manifest = await writer.finish(
      request,
      { ...run, startedAt: new Date().toISOString() },
      { reason: "queue-exhausted", outcomes: { stored: 1, empty: 1 }, failures: [] },
    );
    return {
      request,
      pages,
      manifest,
      payload: await readFile(path.join(directory, "output/pages.ndjson"), "utf8"),
    };
  }
  async function zip(members: Array<{ name: string; content: string; mode?: number }>) {
    const file = path.join(directory, "artifact.zip");
    const output = createWriteStream(file);
    const archive = new ZipArchive();
    await new Promise<void>((resolve, reject) => {
      output.on("close", resolve);
      output.on("error", reject);
      archive.on("error", reject);
      archive.pipe(output);
      for (const { name, content, mode } of members)
        archive.append(content, { name, mode });
      void archive.finalize();
    });
    return file;
  }
  it("round trips original chunks, empty pages, URLs and sequential concurrent writes", async () => {
    const { request, pages, manifest, payload } = await fixture();
    const file = await zip([
      { name: "manifest.json", content: JSON.stringify(manifest) },
      { name: "pages.ndjson", content: payload },
    ]);
    expect(await validateCollectionArtifact(file, request, run)).toEqual(manifest);
    const imported = [];
    for await (const page of readCollectionPages(file)) imported.push(page);
    expect(imported).toEqual(pages);
  });
  it("preserves additional representations as ordered events for the existing store precedence rule", async () => {
    const request = parseCollectionRequest(
      await readFile("test/fixtures/github-collection/request.json", "utf8"),
    );
    const page = collectionPageSchema.parse(
      JSON.parse(
        (await readFile("test/fixtures/github-collection/pages.ndjson", "utf8")).split(
          "\n",
        )[0],
      ),
    );
    const writer = await CollectionArtifactWriter.create(
      path.join(directory, "representations"),
    );
    await writer.append(page);
    await writer.append({
      ...page,
      sourceContentType: "text/html",
      isAdditionalRepresentation: true,
    });
    const manifest = await writer.finish(
      request,
      { ...run, startedAt: new Date().toISOString() },
      { reason: "max-pages", outcomes: { stored: 2 }, failures: [] },
    );
    const file = await zip([
      { name: "manifest.json", content: JSON.stringify(manifest) },
      {
        name: "pages.ndjson",
        content: await readFile(
          path.join(directory, "representations/pages.ndjson"),
          "utf8",
        ),
      },
    ]);
    expect((await validateCollectionArtifact(file, request, run)).payload.records).toBe(
      2,
    );
  });
  it.each([
    "schema",
    "attempt",
    "fingerprint",
    "run",
    "digest",
    "failed-summary",
    "extra-field",
    "truncated",
    "broken-json",
  ])("rejects %s before any consumer receives pages", async (kind) => {
    const { request, manifest, payload } = await fixture();
    const changed: Record<string, unknown> = { ...manifest };
    let data = payload;
    if (kind === "schema") changed.schemaVersion = 2;
    if (kind === "attempt") changed.attemptId = "e319a6f9-4cd5-4cc2-a6db-85630da7876b";
    if (kind === "fingerprint") changed.requestFingerprint = "0".repeat(64);
    if (kind === "run") changed.runId = 124;
    if (kind === "digest")
      changed.payload = { ...manifest.payload, sha256: "0".repeat(64) };
    if (kind === "failed-summary")
      changed.summary = { ...manifest.summary, reason: "failed" };
    if (kind === "extra-field") changed.token = "secret";
    if (kind === "truncated") data = data.trimEnd();
    if (kind === "broken-json") data = "{broken}\n";
    const file = await zip([
      { name: "manifest.json", content: JSON.stringify(changed) },
      { name: "pages.ndjson", content: data },
    ]);
    await expect(validateCollectionArtifact(file, request, run)).rejects.toThrow(
      "artifact is invalid",
    );
  });
  it.each(["duplicate", "unknown", "symlink"])("rejects %s ZIP members", async (kind) => {
    const { request, manifest, payload } = await fixture();
    const members = [
      { name: "manifest.json", content: JSON.stringify(manifest) },
      { name: "pages.ndjson", content: payload },
    ];
    if (kind === "duplicate") members.push(members[0]);
    if (kind === "unknown") members.push({ name: "unexpected.txt", content: "data" });
    const file = await zip(members);
    if (kind === "symlink") {
      const buffer = await readFile(file);
      const central = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      buffer.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
      await writeFile(file, buffer);
    }
    await expect(validateCollectionArtifact(file, request, run)).rejects.toThrow();
  });
  it("rejects traversal member names without extracting them", async () => {
    const { request, manifest, payload } = await fixture();
    const file = await zip([
      { name: "manifest.json", content: JSON.stringify(manifest) },
      { name: "pages.ndjson", content: payload },
      { name: "xxxxxxx", content: "data" },
    ]);
    const buffer = await readFile(file);
    await writeFile(
      file,
      Buffer.from(buffer.toString("binary").replaceAll("xxxxxxx", "../evil"), "binary"),
    );
    await expect(validateCollectionArtifact(file, request, run)).rejects.toThrow();
  });
  it("rejects unknown page fields even when digest and sizes are correct", async () => {
    const { request, manifest, payload } = await fixture();
    const page = JSON.parse(payload.split("\n")[0]);
    const data = `${JSON.stringify({ ...page, headers: { Authorization: "secret" } })}\n`;
    const changed: CollectionManifest = {
      ...manifest,
      payload: {
        ...manifest.payload,
        records: 1,
        bytes: Buffer.byteLength(data),
        sha256: createHash("sha256").update(data).digest("hex"),
      },
    };
    const file = await zip([
      { name: "manifest.json", content: JSON.stringify(changed) },
      { name: "pages.ndjson", content: data },
    ]);
    await expect(validateCollectionArtifact(file, request, run)).rejects.toThrow();
  });
});
