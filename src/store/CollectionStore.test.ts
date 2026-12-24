import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Database } from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCollectionRequest } from "../pipeline/collection/types";
import { applyMigrations } from "./applyMigrations";
import {
  CollectionLeaseError,
  type CollectionState,
  CollectionStore,
} from "./CollectionStore";
import { openDatabase } from "./openDatabase";

const fixture = parseCollectionRequest(
  readFileSync("test/fixtures/github-collection/request.json", "utf8"),
);
function state(): CollectionState {
  return {
    request: { ...fixture, jobId: randomUUID(), attemptId: randomUUID() },
    scraperOptions: fixture.options,
    refresh: false,
    phase: "local_collecting",
    attempts: [],
  };
}
function target(db: Database): number {
  const library = db
    .prepare("INSERT INTO libraries(name, display_name) VALUES ('lib', 'lib')")
    .run().lastInsertRowid;
  return Number(
    db.prepare("INSERT INTO versions(library_id, name) VALUES (?, '1')").run(library)
      .lastInsertRowid,
  );
}
function open(file = ":memory:"): Database {
  const db = openDatabase(file);
  sqliteVec.load(db);
  db.pragma("foreign_keys = ON");
  return db;
}

describe("durable collection execution", () => {
  let db: Database;
  let store: CollectionStore;
  let versionId: number;
  beforeEach(async () => {
    db = open();
    await applyMigrations(db);
    store = new CollectionStore(db);
    versionId = target(db);
  });
  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
  });

  it("keeps remote attempts and artifact association across a closed connection", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "collection-persistence-"));
    const file = path.join(directory, "store.db");
    let connection = open(file);
    try {
      await applyMigrations(connection);
      const first = new CollectionStore(connection);
      const initial = state();
      const job = first.create(target(connection), initial);
      const lease = first.acquire(job.id, "first", 60_000);
      if (!lease) throw new Error("Lease was not acquired");
      const checkpoint = first.save(lease, {
        phase: "downloading",
        attempts: [
          {
            request: initial.request,
            dispatchPending: true,
            runId: 123,
            runAttempt: 1,
            workflowId: 9,
            headSha: "a".repeat(40),
          },
        ],
        artifact: {
          repository: "owner/repo",
          request: initial.request,
          artifactId: 456,
          workflowId: 9,
          runId: 123,
          runAttempt: 1,
          headSha: "a".repeat(40),
          producerVersion: "3.7.1",
          completedAt: Date.now(),
          expiresAt: Date.now() + 7 * 86400_000,
        },
      });
      connection.close();
      connection = open(file);
      expect(new CollectionStore(connection).get(job.id)).toEqual(checkpoint);
    } finally {
      connection.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("allows only one active collection per target", () => {
    const first = store.create(versionId, state());
    expect(() => store.create(versionId, state())).toThrow(/UNIQUE/);
    store.cancel(first.id, "superseded");
    expect(store.create(versionId, state()).status).toBe("queued");
    expect(store.get(first.id)?.state.cancellationReason).toBe("superseded");
  });

  it("fences an expired owner after another connection takes over", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "collection-lease-"));
    const firstDb = open(path.join(directory, "store.db"));
    const secondDb = open(path.join(directory, "store.db"));
    try {
      await applyMigrations(firstDb);
      const first = new CollectionStore(firstDb);
      const second = new CollectionStore(secondDb);
      const job = first.create(target(firstDb), state());
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const oldLease = first.acquire(job.id, "old", 1000);
      if (!oldLease) throw new Error("Lease was not acquired");
      expect(second.acquire(job.id, "new", 1000)).toBeNull();
      now += 1001;
      const newLease = second.acquire(job.id, "new", 1000);
      if (!newLease) throw new Error("Lease was not taken over");
      expect(() => first.save(oldLease, { phase: "publishing" })).toThrow(
        CollectionLeaseError,
      );
      expect(first.renew(oldLease, 1000)).toBe(false);
      second.save(newLease, { phase: "downloading" });
      expect(first.get(job.id)?.state.phase).toBe("downloading");
    } finally {
      secondDb.close();
      firstDb.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("extends an active lease without changing its token", () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const job = store.create(versionId, state());
    const lease = store.acquire(job.id, "owner", 1000);
    if (!lease) throw new Error("Lease was not acquired");
    now += 900;
    expect(store.renew(lease, 1000)).toBe(true);
    now += 200;
    expect(store.save(lease, { phase: "waiting_github" }).state.phase).toBe(
      "waiting_github",
    );
  });

  it("persists cancellation before rejecting late writes and preserves it through display cleanup", () => {
    const job = store.create(versionId, state());
    const lease = store.acquire(job.id, "owner", 60_000);
    if (!lease) throw new Error("Lease was not acquired");
    store.cancel(job.id);
    store.hideFinished();
    expect(store.list()).toEqual([]);
    expect(new CollectionStore(db).get(job.id)).toMatchObject({
      status: "cancelled",
      state: { cancellationReason: "user" },
    });
    expect(() => store.save(lease, { phase: "publishing" })).toThrow(
      CollectionLeaseError,
    );
    expect(store.acquire(job.id, "late", 60_000)).toBeNull();
  });

  it("keeps a cancelled tombstone after target deletion and cannot recreate the target", () => {
    const job = store.create(versionId, state());
    const lease = store.acquire(job.id, "owner", 60_000);
    if (!lease) throw new Error("Lease was not acquired");
    db.prepare("DELETE FROM versions WHERE id = ?").run(versionId);
    expect(store.get(job.id)).toMatchObject({
      versionId: null,
      status: "cancelled",
      state: { cancellationReason: "target-deleted" },
    });
    expect(() =>
      store.transaction(lease, () =>
        db.prepare("INSERT INTO versions(library_id, name) VALUES (1, '1')").run(),
      ),
    ).toThrow(CollectionLeaseError);
    expect(db.prepare("SELECT id FROM versions").all()).toEqual([]);
  });

  it("releases a normal shutdown for recovery without recording user cancellation", () => {
    const job = store.create(versionId, state());
    const lease = store.acquire(job.id, "owner", 60_000);
    if (!lease) throw new Error("Lease was not acquired");
    store.release(lease);
    expect(store.get(job.id)).toMatchObject({
      status: "running",
      cancelRequestedAt: null,
    });
    expect(() => store.save(lease, { phase: "publishing" })).toThrow(
      CollectionLeaseError,
    );
    expect(store.acquire(job.id, "restart", 60_000)).not.toBeNull();
  });

  it("retains import failure checkpoints for a later artifact reuse", () => {
    const initial = state();
    const job = store.create(versionId, initial);
    const lease = store.acquire(job.id, "owner", 60_000);
    if (!lease) throw new Error("Lease was not acquired");
    store.save(lease, {
      importProgress: { pagesProcessed: 3, pagesTotal: 5, chunksIndexed: 12 },
    });
    store.fail(lease, {
      code: "EMBEDDING",
      stage: "import",
      retryable: true,
      message: "Embedding failed; retry import.",
    });
    expect(store.get(job.id)).toMatchObject({
      status: "failed",
      state: { importProgress: { pagesProcessed: 3 }, failure: { code: "EMBEDDING" } },
    });
    expect(store.acquire(job.id, "late", 60_000)).toBeNull();
  });
});
