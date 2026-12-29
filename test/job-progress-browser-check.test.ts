import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Browser } from "playwright";
import { expect, it } from "vitest";
import { type PipelineJob, PipelineJobStatus } from "../src/pipeline/types";
import { createTcpProxy, getFreePort, launchChromium, startCliServer, stopChildProcess, withStore, writeTestConfig } from "./test-helpers";

it("checks task timeline layout, disconnected state and reconnect", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "job-progress-browser-"));
  const config = writeTestConfig(directory);
  const base: PipelineJob = { id: "browser-history", library: "progress-browser", version: "1", status: PipelineJobStatus.RUNNING, phase: "github_collecting", createdAt: new Date(), startedAt: new Date(), finishedAt: null, sourceUrl: "https://example.com/docs?token=hidden", scraperOptions: null, progress: null, error: null };
  await withStore(directory, async service => {
    for (let i = 0; i < 105; i++) service.jobProgress.observe(base, { action: `Observed step ${i}`, actor: "github", remoteObservedAt: Date.now() });
    service.jobProgress.observe({ ...base, status: PipelineJobStatus.COMPLETED, finishedAt: new Date() });
    service.jobProgress.observe({ ...base, id: "browser-queued", library: "queued-browser", status: PipelineJobStatus.QUEUED, phase: "local_collecting" });
  }, { configPath: config });
  const server = await startCliServer(["server", "--protocol", "http", "--host", "127.0.0.1", "--port", String(await getFreePort()), "--store-path", directory, "--config", config], { LOG_LEVEL: "info", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" });
  const proxy = createTcpProxy(Number(new URL(server.url).port));
  let browser: Browser | undefined;
  try {
    const port = await proxy.listen();
    browser = await launchChromium();
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    let timelineRequests = 0;
    page.on("request", request => { if (request.url().includes("getJobHistory")) timelineRequests++; });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`http://127.0.0.1:${port}/jobs`);
    await page.getByText("queued-browser", { exact: true }).waitFor();
    expect(timelineRequests).toBe(0);
    const details = page.locator("tr").filter({ hasText: "progress-browser" }).locator("details");
    await details.locator("summary").click();
    await details.getByText("Observed step 0", { exact: false }).waitFor();
    await details.getByRole("button", { name: "Load more" }).click();
    await details.getByText("Publication committed", { exact: false }).waitFor();
    await page.screenshot({ path: path.join(directory, "wide.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: path.join(directory, "narrow.png"), fullPage: true });
    await page.getByText(/Live connection unavailable/).waitFor({ state: "hidden" });
    await proxy.cut();
    await page.getByText(/Live connection unavailable/).waitFor();
    await proxy.listen(port);
    await page.getByText(/Live connection unavailable/).waitFor({ state: "hidden" });
    expect(errors).toEqual([]);
    console.log(JSON.stringify({ result: "passed", viewports: [1440, 390], timelineRequests, screenshots: directory }));
  } finally {
    await browser?.close();
    await proxy.cut();
    await stopChildProcess(server.process);
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
