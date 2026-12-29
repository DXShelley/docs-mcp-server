import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../utils/config";
import { DocumentStore } from "../DocumentStore";
import { snapshotReader } from "./snapshotReader";

describe("captured assembly context", () => {
  let store: DocumentStore;
  beforeEach(async () => {
    const config = loadConfig();
    config.app.embeddingModel = "";
    store = new DocumentStore(":memory:", config);
    await store.initialize();
    await store.addDocuments("context", "1", 0, {
      url: "https://example.com/reference",
      title: "Reference",
      contentType: "text/markdown",
      sourceContentType: "text/markdown",
      textContent: "reference",
      links: [],
      errors: [],
      chunks: [
        ["Topic"],
        ["Topic", "Child"],
        ["Topic", "Child"],
        ["Topic", "Other"],
        ["Topic"],
      ].map((path, index) => ({
        content: `Section ${index}`,
        types: ["text"],
        section: { level: path.length, path },
      })),
    });
  });
  afterEach(async () => {
    await store.shutdown();
  });

  it.each([-1, 0, 1, 3])(
    "preserves SQL context selection with limit %s",
    async (limit) => {
      const chunks = await store.findChunksByUrl(
        "context",
        "1",
        "https://example.com/reference",
      );
      const reader = snapshotReader(chunks);
      for (const chunk of chunks) {
        expect(await reader.findParentChunk("context", "1", chunk.id)).toEqual(
          await store.findParentChunk("context", "1", chunk.id),
        );
        for (const method of [
          "findChildChunks",
          "findPrecedingSiblingChunks",
          "findSubsequentSiblingChunks",
        ] as const)
          expect(await reader[method]("context", "1", chunk.id, limit)).toEqual(
            await store[method]("context", "1", chunk.id, limit),
          );
      }
    },
  );

  it("deduplicates requested IDs in document order", async () => {
    const chunks = await store.findChunksByUrl(
      "context",
      "1",
      "https://example.com/reference",
    );
    const ids = [chunks[2].id, chunks[0].id, chunks[2].id];
    expect(await snapshotReader(chunks).findChunksByIds("context", "1", ids)).toEqual(
      await store.findChunksByIds("context", "1", ids),
    );
  });
});
