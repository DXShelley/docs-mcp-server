import type { Argv } from "yargs";
import {
  CollectionArtifactWriter,
  readCollectionRequestFile,
} from "../../pipeline/collection/artifact";
import {
  CollectionError,
  type CollectionManifest,
  type CollectionRequest,
  parseCollectionRequest,
} from "../../pipeline/collection/types";
import { completionFromError, type ScrapeCompletion } from "../../scraper/failures";
import { ScraperRegistry } from "../../scraper/ScraperRegistry";
import { ScraperService } from "../../scraper/ScraperService";
import { PageOutcome } from "../../scraper/types";
import { defaults } from "../../utils/config";
import { registerGlobalServices } from "../services";
import { ensurePlaywrightBrowsersInstalled } from "../utils";

/**
 * Collects parsed content without initializing a database, embedding provider or worker client.
 * @param request Validated, credential-free v1 request.
 * @param outputDir Private output directory.
 * @param provenance Producer and runner identity.
 * @param signal Explicit cancellation.
 * @returns A complete or failed manifest; partial content is never labeled complete.
 */
export async function collectDocuments(
  request: CollectionRequest,
  outputDir: string,
  provenance: Pick<
    CollectionManifest,
    "runId" | "runAttempt" | "headSha" | "producerVersion"
  >,
  signal?: AbortSignal,
): Promise<CollectionManifest> {
  const config = structuredClone(defaults);
  config.app.embeddingModel = "";
  config.app.telemetryEnabled = false;
  config.scraper.security = {
    publicOnly: true,
    network: request.networkPolicy,
    fileAccess: {
      mode: "disabled",
      allowedRoots: [],
      followSymlinks: false,
      includeHidden: false,
    },
  };
  const scraper = new ScraperService(new ScraperRegistry(config));
  const writer = await CollectionArtifactWriter.create(outputDir);
  const startedAt = new Date().toISOString();
  const deadline = AbortSignal.timeout(60 * 60 * 1000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let completion: ScrapeCompletion;
  try {
    combined.throwIfAborted();
    const summary = await scraper.scrape(
      {
        ...request.options,
        url: request.sourceUrl,
        library: request.library,
        version: request.version,
        ignoreErrors: true,
      },
      async (event) => {
        combined.throwIfAborted();
        if (event.outcome === PageOutcome.Stored && event.result) {
          const result = event.result;
          await writer.append({
            url: result.url,
            contentUrl: result.contentUrl,
            depth: event.depth,
            title: result.title,
            sourceContentType: result.sourceContentType,
            contentType: result.contentType,
            etag: result.etag ?? null,
            lastModified: result.lastModified ?? null,
            isAdditionalRepresentation: result.isAdditionalRepresentation,
            chunks: result.chunks,
          });
        } else if (event.emptyPage && !event.emptyPage.pipelineFailed) {
          const { pipelineFailed: _pipelineFailed, ...page } = event.emptyPage;
          await writer.append({ ...page, depth: event.depth, chunks: [] });
        }
      },
      combined,
    );
    completion = summary.completion
      ? { ...summary.completion, rejections: summary.rejections }
      : completionFromError(undefined);
  } catch (error) {
    completion = completionFromError(error);
    if (combined.aborted)
      completion = {
        reason: "cancelled",
        outcomes: completion.outcomes,
        failures: deadline.aborted
          ? [
              {
                code: "REMOTE_EXECUTION",
                stage: "github",
                retryable: true,
                message: "Remote collection exceeded its execution limit.",
              },
            ]
          : [],
      };
  }
  return writer.finish(request, { ...provenance, startedAt }, completion);
}

/**
 * Registers the isolated runner command using the existing CLI command factory.
 * @param cli Root CLI instance.
 * @returns Nothing; registration mutates yargs.
 */
export function createCollectCommand(cli: Argv): void {
  cli.command(
    "collect",
    "Collect public documentation into a v1 delivery artifact",
    (args) =>
      args
        .option("request-file", {
          type: "string",
          demandOption: true,
          description: "Collection v1 request JSON",
        })
        .option("output-dir", {
          type: "string",
          demandOption: true,
          description: "New private artifact directory",
        }),
    async (args) => {
      const controller = new AbortController();
      const terminate = (): void => controller.abort();
      registerGlobalServices({ collectionAbort: controller });
      process.once("SIGTERM", terminate);
      try {
        const request = parseCollectionRequest(
          await readCollectionRequestFile(args.requestFile as string),
        );
        ensurePlaywrightBrowsersInstalled();
        const manifest = await collectDocuments(
          request,
          args.outputDir as string,
          {
            producerVersion: __APP_VERSION__,
            runId: Number(process.env.GITHUB_RUN_ID ?? 0),
            runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? 1),
            headSha: process.env.GITHUB_SHA ?? "0".repeat(40),
          },
          controller.signal,
        );
        if (manifest.result !== "complete") process.exitCode = 1;
        console.log(
          JSON.stringify({
            result: manifest.result,
            records: manifest.payload.records,
            jobId: manifest.jobId,
            attemptId: manifest.attemptId,
          }),
        );
      } catch (error) {
        if (error instanceof CollectionError) throw error;
        throw new CollectionError({
          code: "ARTIFACT_INVALID",
          stage: "delivery",
          retryable: false,
          message:
            "Collection failed: check the request file and writable, empty output directory.",
        });
      } finally {
        process.removeListener("SIGTERM", terminate);
        registerGlobalServices({ collectionAbort: null });
      }
    },
  );
}
