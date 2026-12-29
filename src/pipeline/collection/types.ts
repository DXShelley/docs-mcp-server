import { createHash } from "node:crypto";
import { z } from "zod";
import type { CollectionFailure } from "../../scraper/failures";
import { PageOutcome, ScrapeMode, type ScraperOptions } from "../../scraper/types";
import { getEffectiveExclusionPatterns } from "../../scraper/utils/defaultPatterns";
import type { AppConfig } from "../../utils/config";

/** Fixed v1 resource budgets, enforced on actual streamed bytes. */
export const COLLECTION_LIMITS = {
  request: 48 * 1024,
  manifest: 1024 * 1024,
  line: 16 * 1024 * 1024,
  zip: 512 * 1024 * 1024,
  expanded: 2 * 1024 * 1024 * 1024,
} as const;

const publicUrl = z
  .string()
  .url()
  .max(16384)
  .refine((value) => {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      ![...url.searchParams.keys()].some((key) =>
        /^(access_token|token|api_key|apikey|password|secret|authorization)$/i.test(key),
      )
    );
  }, "Only public HTTP(S) URLs without credentials are accepted");
const count = z.number().int().nonnegative().safe();
const positive = count.min(1);
const strings = z.array(z.string().max(16384)).max(1024);
const optionsSchema = z
  .object({
    maxPages: positive,
    maxDepth: count,
    scope: z.enum(["subpages", "hostname", "domain"]),
    followRedirects: z.boolean(),
    maxConcurrency: positive.max(100),
    scrapeMode: z.nativeEnum(ScrapeMode),
    preserveHashes: z.boolean(),
    includePatterns: strings,
    excludePatterns: strings,
    excludeSelectors: strings,
  })
  .strict();

/** Explicit options whitelist shared by local normalization and runner validation. */
export type PublicCollectionOptions = z.infer<typeof optionsSchema>;

/** The network policy excludes local paths and always denies private destinations. */
export const collectionRequestSchema = z
  .object({
    schemaVersion: z.literal(1),
    jobId: z.string().uuid(),
    attemptId: z.string().uuid(),
    sourceUrl: publicUrl,
    library: z.string().min(1).max(1024),
    version: z.string().max(1024),
    options: optionsSchema,
    networkPolicy: z
      .object({
        mode: z.enum(["open", "allowlist"]),
        allowedHosts: strings,
        allowedCidrs: strings,
        allowPrivateNetworks: z.literal(false),
        allowInvalidTls: z.literal(false),
      })
      .strict(),
  })
  .strict();

/** A v1 request contains no database IDs, credentials or run-only state. */
export type CollectionRequest = z.infer<typeof collectionRequestSchema>;

/** Portable error schema; consumer errors never include raw server responses. */
export const collectionFailureSchema = z
  .object({
    code: z.enum([
      "DNS",
      "CONNECTION",
      "TIMEOUT",
      "PUBLIC_FORBIDDEN",
      "CHALLENGE",
      "AUTH_REQUIRED",
      "NOT_FOUND",
      "RATE_LIMITED",
      "PARSE",
      "POLICY",
      "GITHUB_CONFIG",
      "GITHUB_PERMISSION",
      "REMOTE_EXECUTION",
      "DISPATCH_UNKNOWN",
      "ARTIFACT_INVALID",
      "ARTIFACT_EXPIRED",
      "EMPTY_COLLECTION",
      "SHRINKAGE",
      "INCOMPLETE",
      "RESOURCE_LIMIT",
      "EMBEDDING",
      "INDEX",
      "UNKNOWN",
    ]),
    message: z.string().max(1024),
    stage: z.enum(["source", "github", "delivery", "import"]),
    retryable: z.boolean(),
    statusCode: positive.max(599).optional(),
  })
  .strict();
const summarySchema = z
  .object({
    rejections: z
      .array(
        z
          .object({
            count: count,
            rejection: z.union([
              z
                .object({
                  check: z.literal("scope"),
                  scope: z.enum(["subpages", "hostname", "domain"]),
                })
                .strict(),
              z
                .object({ check: z.literal("exclude"), pattern: z.string().max(16384) })
                .strict(),
              z
                .object({
                  check: z.enum([
                    "include",
                    "llms-companion",
                    "hidden",
                    "symlink",
                    "gitignore",
                  ]),
                })
                .strict(),
            ]),
          })
          .strict(),
      )
      .max(10000)
      .optional(),
    reason: z.enum(["queue-exhausted", "max-pages", "failed", "cancelled"]),
    outcomes: z.partialRecord(z.nativeEnum(PageOutcome), count),
    failures: z.array(collectionFailureSchema).max(10000),
  })
  .strict();

/** Fixed manifest schema; unknown fields and protocol versions are rejected. */
export const collectionManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    producerVersion: z.string().min(1).max(100),
    jobId: z.string().uuid(),
    attemptId: z.string().uuid(),
    library: z.string().max(1024),
    version: z.string().max(1024),
    sourceUrl: publicUrl,
    requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    runId: count,
    runAttempt: positive,
    headSha: z.string().regex(/^[a-f0-9]{40,64}$/),
    startedAt: z.string().datetime(),
    completedAt: z.string().datetime(),
    result: z.enum(["complete", "failed"]),
    summary: summarySchema,
    payload: z
      .object({
        file: z.literal("pages.ndjson"),
        bytes: count.max(COLLECTION_LIMITS.expanded),
        records: count,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    failure: collectionFailureSchema.optional(),
  })
  .strict();

/** A manifest binds the payload to the original request and exact GitHub run. */
export type CollectionManifest = z.infer<typeof collectionManifestSchema>;
const chunkSchema = z
  .object({
    content: z.string(),
    types: z.array(
      z.enum([
        "text",
        "code",
        "table",
        "heading",
        "structural",
        "frontmatter",
        "list",
        "blockquote",
        "media",
      ]),
    ),
    section: z.object({ level: count, path: strings }).strict(),
  })
  .strict();

/** Page records preserve canonical identity, retrieval location and existing chunks. */
export const collectionPageSchema = z
  .object({
    url: publicUrl,
    contentUrl: publicUrl.optional(),
    depth: count,
    title: z.string(),
    sourceContentType: z.string().nullable(),
    contentType: z.string().nullable(),
    etag: z.string().nullable(),
    lastModified: z.string().nullable(),
    isAdditionalRepresentation: z.boolean().optional(),
    chunks: z.array(chunkSchema),
  })
  .strict();
/** A parsed page or an empty page; no Error objects, raw bytes or embeddings. */
export type CollectionPage = z.infer<typeof collectionPageSchema>;

/** A phase augments existing job statuses without changing their meaning. */
export type CollectionPhase =
  | "local_collecting"
  | "waiting_github"
  | "github_collecting"
  | "downloading"
  | "importing"
  | "publishing";

/** A safe protocol/client failure that can be projected into job responses. */
export class CollectionError extends Error {
  constructor(public readonly failure: CollectionFailure) {
    super(failure.message);
    this.name = "CollectionError";
  }
}

/**
 * Validates a bounded request without returning input values in validation errors.
 * @param text Request JSON.
 * @returns A validated v1 request.
 */
export function parseCollectionRequest(text: string): CollectionRequest {
  try {
    if (Buffer.byteLength(text) > COLLECTION_LIMITS.request) throw new Error();
    return collectionRequestSchema.parse(JSON.parse(text));
  } catch {
    throw new CollectionError({
      code: "ARTIFACT_INVALID",
      stage: "delivery",
      retryable: false,
      message:
        "Invalid collection v1 request: check schema, public URL, options and 48 KiB limit.",
    });
  }
}

/**
 * Normalizes effective collection settings using the same deployment defaults.
 * @param options Current scraper request.
 * @param config Effective service configuration.
 * @returns Only explicitly permitted, reproducible public options.
 */
export function publicCollectionOptions(
  options: ScraperOptions,
  config: AppConfig,
): PublicCollectionOptions {
  return optionsSchema.parse({
    maxPages: options.maxPages ?? config.scraper.maxPages,
    maxDepth: options.maxDepth ?? config.scraper.maxDepth,
    maxConcurrency: options.maxConcurrency ?? config.scraper.maxConcurrency,
    scope: options.scope ?? "subpages",
    followRedirects: options.followRedirects ?? true,
    scrapeMode: options.scrapeMode ?? ScrapeMode.Auto,
    preserveHashes: options.preserveHashes ?? config.scraper.preserveHashes,
    includePatterns: options.includePatterns ?? [],
    excludePatterns: getEffectiveExclusionPatterns(options.excludePatterns),
    excludeSelectors: options.excludeSelectors ?? [],
  });
}

/**
 * Fingerprints normalized request settings while allowing a later import job to reuse them.
 * @param request A validated request.
 * @returns SHA-256 of the source, target, options and network policy.
 */
export function collectionFingerprint(request: CollectionRequest): string {
  const {
    jobId: _jobId,
    attemptId: _attemptId,
    ...settings
  } = collectionRequestSchema.parse(request);
  return createHash("sha256").update(JSON.stringify(settings)).digest("hex");
}
