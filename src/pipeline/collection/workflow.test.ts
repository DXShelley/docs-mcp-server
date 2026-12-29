import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "yaml";

describe("GitHub hosted collection workflow", () => {
  it("pins actions, executes the actual collector and limits runtime/retention/credentials", async () => {
    const text = await readFile(".github/workflows/collect-docs.yml", "utf8");
    const workflow = yaml.parse(text);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.collect["runs-on"]).toBe("ubuntu-latest");
    expect(workflow.jobs.collect["timeout-minutes"]).toBe(60);
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    const steps = workflow.jobs.collect.steps;
    for (const step of steps.filter((s: { uses?: string }) => s.uses))
      expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    expect(steps[0].with["persist-credentials"]).toBe(false);
    expect(steps.at(-1).with["retention-days"]).toBe(7);
    expect(text).not.toMatch(
      /secrets\.|server-url|self-hosted|@latest|GITHUB_TOKEN|OPENAI_API_KEY/,
    );
    expect(
      steps.find((s: { name?: string }) => s.name === "Collect on GitHub runner").run,
    ).toContain("node dist/index.js collect");
  });
  it("passes hostile input solely as environment data rather than shell source", async () => {
    const workflow = yaml.parse(
      await readFile(".github/workflows/collect-docs.yml", "utf8"),
    );
    const step = workflow.jobs.collect.steps.find(
      (s: { name?: string }) => s.name === "Write request data",
    );
    expect(step.env.REQUEST_JSON).toBe(`\${{ inputs.request_json }}`);
    expect(step.run).not.toContain("${{");
    const source = step.run.split("\n").slice(1, -2).join("\n");
    const root = await mkdtemp(path.join(os.tmpdir(), "workflow-input-"));
    const input = JSON.stringify({
      options: {
        includePatterns: ["$(touch injected); `echo injected`", "'\nNODE\n$HOME"],
      },
    });
    try {
      execFileSync(process.execPath, ["--input-type=module", "-e", source], {
        cwd: root,
        env: { ...process.env, REQUEST_JSON: input },
      });
      expect(await readFile(path.join(root, "collection-request.json"), "utf8")).toBe(
        input,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
