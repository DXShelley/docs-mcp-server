import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaults } from "../../utils/config";
import {
  COLLECTION_LIMITS,
  collectionFingerprint,
  collectionPageSchema,
  parseCollectionRequest,
  publicCollectionOptions,
} from "./types";

const fixture = readFileSync("test/fixtures/github-collection/request.json", "utf8");
describe("collection v1 protocol", () => {
  it("normalizes the public whitelist and fingerprints settings independently of job identity", () => {
    const request = parseCollectionRequest(fixture);
    const options = publicCollectionOptions(
      {
        url: request.sourceUrl,
        library: "example",
        version: "1.0",
        headers: { Authorization: "secret" },
        signal: new AbortController().signal,
        initialQueue: [{ url: "file:///private", depth: 0 }],
        ...request.options,
      },
      defaults,
    );
    expect(options).toEqual(request.options);
    expect(collectionFingerprint(request)).toBe(
      collectionFingerprint({
        ...request,
        jobId: "1c090b58-3702-4531-98c0-fd88c4f94925",
      }),
    );
    expect(
      collectionFingerprint({ ...request, options: { ...options, maxPages: 2 } }),
    ).not.toBe(collectionFingerprint(request));
  });

  it.each([
    { schemaVersion: 2 },
    { token: "secret" },
    { sourceUrl: "https://user:secret@docs.example.com" },
    { sourceUrl: "file:///private" },
    { sourceUrl: "https://example.com/?access_token=secret" },
    { options: { headers: { Cookie: "secret" } } },
  ])(
    "rejects incompatible or credential-bearing input without leaking it: %j",
    (patch) => {
      expect(() =>
        parseCollectionRequest(JSON.stringify({ ...JSON.parse(fixture), ...patch })),
      ).toThrow("Invalid collection v1 request");
      try {
        parseCollectionRequest(JSON.stringify({ ...JSON.parse(fixture), ...patch }));
      } catch (error) {
        expect(String(error)).not.toContain("secret");
      }
    },
  );

  it("rejects oversized input and page runtime/embedding fields", () => {
    expect(() =>
      parseCollectionRequest(" ".repeat(COLLECTION_LIMITS.request + 1)),
    ).toThrow();
    const page = JSON.parse(
      readFileSync("test/fixtures/github-collection/pages.ndjson", "utf8").split("\n")[0],
    );
    expect(collectionPageSchema.parse(page).contentUrl).toBe(
      "https://docs.example.com/guide.md",
    );
    expect(() => collectionPageSchema.parse({ ...page, embedding: [1] })).toThrow();
    expect(() => collectionPageSchema.parse({ ...page, errors: ["raw body"] })).toThrow();
  });
});
