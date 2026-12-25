import { expect, it } from "vitest";
import { HtmlPipeline } from "../src/scraper/pipelines/HtmlPipeline";
import { FetchStatus } from "../src/scraper/fetcher/types";
import { ScrapeMode } from "../src/scraper/types";
import { loadConfig } from "../src/utils/config";

it("does not publish fetched HTML when a real browser navigation is blocked by policy", async () => {
  const config = loadConfig();
  config.scraper.pageTimeoutMs = 200;
  config.scraper.browserTimeoutMs = 1500;
  config.scraper.security.network = {
    ...config.scraper.security.network,
    mode: "allowlist",
    allowedHosts: ["example.com"],
    allowPrivateNetworks: false,
  };
  const pipeline = new HtmlPipeline(config);
  const source = "https://example.com/docs";
  try {
    const result = await pipeline.process({
      source, status: FetchStatus.SUCCESS, mimeType: "text/html",
      content: '<html><head><script>location.replace("http://127.0.0.1:8999/private")</script></head><body><h1>Fetched guide</h1><p>Static content must not conceal a policy failure.</p></body></html>',
    }, { url: source, library: "blocked-navigation", version: "1", scrapeMode: ScrapeMode.Auto });
    expect(result.errors?.length ?? 0).toBeGreaterThan(0);
    expect(result.warnings ?? []).toHaveLength(0);
  } finally {
    await pipeline.close();
  }
});
