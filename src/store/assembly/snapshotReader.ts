import type { DocumentStore } from "../DocumentStore";
import type { DbPageChunk } from "../types";

/** The existing assembly operations, restricted to content captured with the search hits. */
export type ChunkReader = Pick<
  DocumentStore,
  | "findChunksByUrl"
  | "findChunksByIds"
  | "findParentChunk"
  | "findChildChunks"
  | "findPrecedingSiblingChunks"
  | "findSubsequentSiblingChunks"
>;

/**
 * Provides the existing assembly strategies with immutable, matched-page context.
 * @param chunks All chunks of the matched pages, captured in one read transaction.
 * @returns An assembly reader that never returns to the live database.
 */
export function snapshotReader(chunks: DbPageChunk[]): ChunkReader {
  const byId = new Map(chunks.map((chunk) => [String(chunk.id), chunk]));
  const peers = (id: string) =>
    chunks.filter((chunk) => chunk.url === byId.get(String(id))?.url);
  const samePath = (a: DbPageChunk, b: DbPageChunk) =>
    JSON.stringify(a.metadata.path) === JSON.stringify(b.metadata.path);
  return {
    findChunksByUrl: async (_library, _version, url) =>
      chunks.filter((chunk) => chunk.url === url),
    findChunksByIds: async (_library, _version, ids) =>
      [...new Set(ids)]
        .flatMap((id) => byId.get(String(id)) ?? [])
        .sort((a, b) => a.sort_order - b.sort_order),
    findParentChunk: async (_library, _version, id) => {
      const ref = byId.get(String(id));
      const path = ref?.metadata.path?.slice(0, -1);
      return !ref || !path?.length
        ? null
        : (peers(id)
            .filter(
              (chunk) =>
                chunk.sort_order < ref.sort_order &&
                JSON.stringify(chunk.metadata.path) === JSON.stringify(path),
            )
            .at(-1) ?? null);
    },
    findChildChunks: async (_library, _version, id, limit) => {
      const ref = byId.get(String(id));
      return !ref
        ? []
        : peers(id)
            .filter(
              (chunk) =>
                chunk.sort_order > ref.sort_order &&
                chunk.metadata.path?.length === (ref.metadata.path?.length ?? 0) + 1 &&
                JSON.stringify(chunk.metadata.path.slice(0, -1)) ===
                  JSON.stringify(ref.metadata.path ?? []),
            )
            .slice(0, limit < 0 ? undefined : limit);
    },
    findPrecedingSiblingChunks: async (_library, _version, id, limit) => {
      const ref = byId.get(String(id));
      return !ref || limit === 0
        ? []
        : peers(id)
            .filter((chunk) => chunk.sort_order < ref.sort_order && samePath(chunk, ref))
            .slice(limit < 0 ? 0 : -limit);
    },
    findSubsequentSiblingChunks: async (_library, _version, id, limit) => {
      const ref = byId.get(String(id));
      return !ref
        ? []
        : peers(id)
            .filter((chunk) => chunk.sort_order > ref.sort_order && samePath(chunk, ref))
            .slice(0, limit < 0 ? undefined : limit);
    },
  };
}
