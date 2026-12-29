import type { Argv } from "yargs";
import { PipelineManager } from "../../pipeline/PipelineManager";
import { createApiClient } from "../../services/apiClient";
import { DocumentManagementService } from "../../store/DocumentManagementService";
import { loadConfig } from "../../utils/config";
import { renderStructuredOutput } from "../output";
import { type CliContext, getEventBus } from "../utils";

/** Registers a read-only task snapshot/timeline query. @param cli Root CLI parser. */
export function createJobsCommand(cli: Argv): void {
  cli.command(
    "jobs [id]",
    "Read task progress and persisted timeline",
    (yargs) =>
      yargs
        .positional("id", {
          type: "string",
          description: "Task ID; omit to list summaries",
        })
        .option("after", {
          type: "number",
          default: 0,
          description: "Read up to 100 events after this sequence",
        })
        .option("server-url", {
          type: "string",
          alias: "serverUrl",
          description: "Worker API URL",
        }),
    async (argv) => {
      if (!Number.isSafeInteger(argv.after) || argv.after < 0)
        throw new Error("after must be a nonnegative safe integer");
      if (argv.serverUrl) {
        const { api, close } = createApiClient(argv.serverUrl, { subscriptions: false });
        try {
          const result = argv.id
            ? {
                job: await api.getJob.query({ id: argv.id }),
                history: await api.getJobHistory.query({
                  id: argv.id,
                  after: argv.after,
                }),
              }
            : await api.getJobs.query();
          renderStructuredOutput(result, argv);
        } finally {
          close();
        }
        return;
      }
      const appConfig = loadConfig(argv, {
        configPath: argv.config as string,
        searchDir: argv.storePath as string,
      });
      const eventBus = getEventBus(argv as CliContext);
      const service = new DocumentManagementService(eventBus, appConfig, {
        readOnly: true,
      });
      try {
        await service.initialize();
        // Querying never starts a scheduler or claims interrupted jobs.
        const pipeline = new PipelineManager(service, eventBus, {
          appConfig,
          interruptedJobs: "leave",
        });
        const result = argv.id
          ? {
              job: await pipeline.getJob(argv.id),
              history: await pipeline.getJobHistory(argv.id, argv.after),
            }
          : { jobs: await pipeline.getJobs() };
        renderStructuredOutput(result, argv);
      } finally {
        await service.shutdown();
      }
    },
  );
}
