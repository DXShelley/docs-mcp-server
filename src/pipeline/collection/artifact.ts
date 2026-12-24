import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import yauzl from "yauzl";
import type { ScrapeCompletion } from "../../scraper/failures";
import {
  COLLECTION_LIMITS,
  CollectionError,
  type CollectionManifest,
  type CollectionPage,
  type CollectionRequest,
  collectionFingerprint,
  collectionManifestSchema,
  collectionPageSchema,
} from "./types";

const invalid = (): CollectionError =>
  new CollectionError({
    code: "ARTIFACT_INVALID",
    stage: "delivery",
    retryable: false,
    message:
      "Collection artifact is invalid, incomplete, oversized or does not match this request.",
  });

/** Writes parsed pages sequentially without retaining the library in memory. */
export class CollectionArtifactWriter {
  private bytes = 0;
  private records = 0;
  private readonly hash = createHash("sha256");
  private pending = Promise.resolve();
  private finished = false;
  private constructor(
    private readonly directory: string,
    private readonly file: Awaited<ReturnType<typeof open>>,
  ) {}

  /**
   * Creates a private output directory and a fresh payload.
   * @param directory The trusted output location.
   * @returns A sequential writer.
   */
  static async create(directory: string): Promise<CollectionArtifactWriter> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return new CollectionArtifactWriter(
      directory,
      await open(path.join(directory, "pages.ndjson"), "wx", 0o600),
    );
  }

  /**
   * Appends one validated page, preserving event order across concurrent callbacks.
   * @param page Canonical page metadata and already parsed chunks.
   * @returns Completion of the durable write.
   */
  append(page: CollectionPage): Promise<void> {
    if (this.finished) throw invalid();
    const line = Buffer.from(`${JSON.stringify(collectionPageSchema.parse(page))}\n`);
    if (line.length > COLLECTION_LIMITS.line) throw invalid();
    this.pending = this.pending.then(async () => {
      if (this.bytes + line.length > COLLECTION_LIMITS.expanded) throw invalid();
      await this.file.writeFile(line);
      this.hash.update(line);
      this.bytes += line.length;
      this.records++;
    });
    return this.pending;
  }

  /**
   * Closes the payload and atomically writes its bound manifest, including failed attempts.
   * @param request Original validated request.
   * @param provenance Producer and exact run identity.
   * @param summary Complete outcome accounting.
   * @returns The finalized manifest.
   */
  async finish(
    request: CollectionRequest,
    provenance: Pick<
      CollectionManifest,
      "producerVersion" | "runId" | "runAttempt" | "headSha" | "startedAt"
    >,
    summary: ScrapeCompletion,
  ): Promise<CollectionManifest> {
    if (this.finished) throw invalid();
    this.finished = true;
    try {
      await this.pending;
    } finally {
      await this.file.close();
    }
    const complete =
      ["queue-exhausted", "max-pages"].includes(summary.reason) &&
      summary.failures.length === 0;
    const manifest = collectionManifestSchema.parse({
      schemaVersion: 1,
      jobId: request.jobId,
      attemptId: request.attemptId,
      library: request.library,
      version: request.version,
      sourceUrl: request.sourceUrl,
      requestFingerprint: collectionFingerprint(request),
      ...provenance,
      completedAt: new Date().toISOString(),
      result: complete ? "complete" : "failed",
      summary,
      payload: {
        file: "pages.ndjson",
        bytes: this.bytes,
        records: this.records,
        sha256: this.hash.digest("hex"),
      },
      ...(summary.failures[0] ? { failure: summary.failures[0] } : {}),
    });
    const json = JSON.stringify(manifest);
    if (Buffer.byteLength(json) > COLLECTION_LIMITS.manifest) throw invalid();
    const temporary = path.join(this.directory, "manifest.json.tmp");
    await writeFile(temporary, json, { mode: 0o600 });
    await rename(temporary, path.join(this.directory, "manifest.json"));
    return manifest;
  }
}

async function openZip(file: string): Promise<yauzl.ZipFile> {
  if ((await stat(file)).size > COLLECTION_LIMITS.zip) throw invalid();
  return new Promise((resolve, reject) => {
    yauzl.open(
      file,
      { lazyEntries: true, autoClose: false, strictFileNames: true },
      (error, zip) => {
        if (error || !zip) reject(invalid());
        else resolve(zip);
      },
    );
  });
}

async function entries(zip: yauzl.ZipFile): Promise<Map<string, yauzl.Entry>> {
  return new Promise((resolve, reject) => {
    const found = new Map<string, yauzl.Entry>();
    let size = 0;
    zip.on("error", () => reject(invalid()));
    zip.on("entry", (entry: yauzl.Entry) => {
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      size += entry.uncompressedSize;
      if (
        !["manifest.json", "pages.ndjson"].includes(entry.fileName) ||
        found.has(entry.fileName) ||
        (mode !== 0 && mode !== 0x8000) ||
        entry.isEncrypted() ||
        size > COLLECTION_LIMITS.expanded ||
        (entry.fileName === "manifest.json" &&
          entry.uncompressedSize > COLLECTION_LIMITS.manifest)
      ) {
        reject(invalid());
        return;
      }
      found.set(entry.fileName, entry);
      zip.readEntry();
    });
    zip.on("end", () => (found.size === 2 ? resolve(found) : reject(invalid())));
    zip.readEntry();
  });
}

async function streamEntry(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry | undefined,
): Promise<Readable> {
  if (!entry) throw invalid();
  return new Promise((resolve, reject) =>
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) reject(invalid());
      else resolve(stream);
    }),
  );
}

async function* lines(stream: Readable, signal?: AbortSignal): AsyncGenerator<Buffer> {
  let pending = Buffer.alloc(0);
  let bytes = 0;
  for await (const value of stream) {
    signal?.throwIfAborted();
    const chunk = Buffer.from(value);
    bytes += chunk.length;
    if (bytes > COLLECTION_LIMITS.expanded) throw invalid();
    pending = Buffer.concat([pending, chunk]);
    let end = pending.indexOf(10);
    while (end !== -1) {
      if (end + 1 > COLLECTION_LIMITS.line || end === 0) throw invalid();
      yield pending.subarray(0, end + 1);
      pending = pending.subarray(end + 1);
      end = pending.indexOf(10);
    }
    if (pending.length >= COLLECTION_LIMITS.line) throw invalid();
  }
  if (pending.length !== 0) throw invalid();
}

/**
 * Scans every byte and record before any import, validating exact run/request association.
 * @param file Private downloaded ZIP.
 * @param request The bound original request.
 * @param run Exact run and an optional explicitly pinned producer version.
 * @param signal Cancels validation.
 * @returns The complete, verified manifest (failed results remain available for diagnosis).
 */
export async function validateCollectionArtifact(
  file: string,
  request: CollectionRequest,
  run: Pick<CollectionManifest, "runId" | "runAttempt" | "headSha"> &
    Partial<Pick<CollectionManifest, "producerVersion">>,
  signal?: AbortSignal,
): Promise<CollectionManifest> {
  const zip = await openZip(file);
  try {
    const members = await entries(zip);
    const buffers: Buffer[] = [];
    let manifestSize = 0;
    for await (const value of await streamEntry(zip, members.get("manifest.json"))) {
      signal?.throwIfAborted();
      const buffer = Buffer.from(value);
      manifestSize += buffer.length;
      if (manifestSize > COLLECTION_LIMITS.manifest) throw invalid();
      buffers.push(buffer);
    }
    const manifest = collectionManifestSchema.parse(
      JSON.parse(Buffer.concat(buffers).toString("utf8")),
    );
    if (
      manifest.jobId !== request.jobId ||
      manifest.attemptId !== request.attemptId ||
      manifest.library !== request.library ||
      manifest.version !== request.version ||
      manifest.sourceUrl !== request.sourceUrl ||
      manifest.requestFingerprint !== collectionFingerprint(request) ||
      Object.entries(run).some(
        ([key, value]) => manifest[key as keyof CollectionManifest] !== value,
      ) ||
      Date.parse(manifest.completedAt) < Date.parse(manifest.startedAt) ||
      (manifest.result === "complete" &&
        (manifest.failure ||
          manifest.summary.failures.length ||
          !["queue-exhausted", "max-pages"].includes(manifest.summary.reason)))
    )
      throw invalid();
    const hash = createHash("sha256");
    let bytes = 0;
    let records = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const line of lines(
      await streamEntry(zip, members.get("pages.ndjson")),
      signal,
    )) {
      collectionPageSchema.parse(JSON.parse(decoder.decode(line)));
      hash.update(line);
      bytes += line.length;
      records++;
    }
    if (
      hash.digest("hex") !== manifest.payload.sha256 ||
      bytes !== manifest.payload.bytes ||
      records !== manifest.payload.records
    )
      throw invalid();
    return manifest;
  } catch (error) {
    if (signal?.aborted) throw error;
    throw invalid();
  } finally {
    zip.close();
  }
}

/**
 * Streams validated records on a second pass into isolated staging tables.
 * @param file Previously validated private ZIP.
 * @param signal Cancels import.
 * @returns Parsed pages in producer event order.
 */
export async function* readCollectionPages(
  file: string,
  signal?: AbortSignal,
): AsyncGenerator<CollectionPage> {
  const zip = await openZip(file);
  try {
    const members = await entries(zip);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const line of lines(
      await streamEntry(zip, members.get("pages.ndjson")),
      signal,
    )) {
      yield collectionPageSchema.parse(JSON.parse(decoder.decode(line)));
    }
  } finally {
    zip.close();
  }
}

/**
 * Reads a bounded request file without exposing its contents on validation failure.
 * @param file Trusted local input path.
 * @returns Bounded UTF-8 JSON text.
 */
export async function readCollectionRequestFile(file: string): Promise<string> {
  if ((await stat(file)).size > COLLECTION_LIMITS.request) throw invalid();
  const buffer = await readFile(file);
  if (buffer.length > COLLECTION_LIMITS.request) throw invalid();
  return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
}
