import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Report } from "../../../src/model.js";
import type { ReportRepository } from "../../../src/repositories/api.js";
import { FsStore } from "../../../src/storage/fs.js";
import { SqliteFilesStore, withSqliteReportFiles } from "../../../src/storage/sqliteFiles.js";
import { resolveSerializedHistoryDataPoints } from "../../../src/utils/history.js";

const tempDirs: string[] = [];
const openStores: SqliteFilesStore[] = [];

const createStores = (
  options?: Parameters<typeof SqliteFilesStore.open>[2],
): { root: string; fallback: FsStore; store: SqliteFilesStore } => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-files-test-"));
  const fallback = new FsStore(path.join(root, "files"));
  const store = SqliteFilesStore.open(path.join(root, "report-files.sqlite"), fallback, options);

  tempDirs.push(root);
  openStores.push(store);

  return { root, fallback, store };
};

const text = (data: Uint8Array | null): string | null => (data ? new TextDecoder().decode(data) : null);

afterEach(() => {
  for (const store of openStores.splice(0)) {
    store.close();
  }

  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, { force: true, recursive: true });
  }
});

describe("SqliteFilesStore", () => {
  it("stores report files in the database, not on the filesystem", async () => {
    const { root, store } = createStores();
    const json = JSON.stringify({ labels: Array.from({ length: 50 }, (_, i) => ({ name: "tag", value: `v${i}` })) });

    await store.put("r1", "awesome/data/test-results/a.json", new TextEncoder().encode(json));

    expect(text(await store.get("r1", "awesome/data/test-results/a.json"))).toBe(json);
    expect(await store.exists("r1", "awesome/data/test-results/a.json")).toBe(true);
    expect(await store.list("r1")).toEqual(["awesome/data/test-results/a.json"]);
    expect(fs.existsSync(path.join(root, "files", "r1"))).toBe(false);
  });

  it("does not fsync every uploaded file", () => {
    const { store } = createStores();
    const db = (store as unknown as { db: DatabaseSync }).db;

    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
  });

  it("accepts every upload body type and checks the declared length", async () => {
    const { store } = createStores();

    await store.put("r1", "a.json", Readable.from(["node ", "stream"]), { contentLength: 11 });
    await store.put("r1", "b.json", new Blob(["blob"]));
    await store.put("r1", "c.json", new Response("web stream").body!);

    expect(text(await store.get("r1", "a.json"))).toBe("node stream");
    expect(text(await store.get("r1", "b.json"))).toBe("blob");
    expect(text(await store.get("r1", "c.json"))).toBe("web stream");
    await expect(store.put("r1", "d.json", Readable.from(["short"]), { contentLength: 99 })).rejects.toThrow(
      "uploaded file size mismatch",
    );
    expect(await store.exists("r1", "d.json")).toBe(false);
  });

  it("replaces a file that is uploaded again", async () => {
    const { store } = createStores();

    await store.put("r1", "index.html", new TextEncoder().encode("original"));
    await store.put("r1", "index.html", new TextEncoder().encode("replacement"));

    expect(text(await store.get("r1", "index.html"))).toBe("replacement");
    expect(await store.list("r1")).toEqual(["index.html"]);
  });

  it("reads reports written before the flag from the wrapped store", async () => {
    const { fallback, store } = createStores();

    await fallback.put("old", "index.html", new TextEncoder().encode("from disk"));
    await fallback.putHistory("old", new TextEncoder().encode('{"uuid":"old"}'));

    expect(text(await store.get("old", "index.html"))).toBe("from disk");
    expect(await store.exists("old", "index.html")).toBe(true);
    expect(text(await store.getHistory("old"))).toBe('{"uuid":"old"}');
    expect(await store.get("old", "missing.json")).toBeNull();
  });

  it("deletes a report from both places", async () => {
    const { fallback, store } = createStores();

    await store.put("r1", "a.json", new TextEncoder().encode("db"));
    await fallback.put("r1", "b.json", new TextEncoder().encode("disk"));
    await store.putHistory("r1", new TextEncoder().encode("history"));

    await store.delete("r1");
    await store.deleteHistory("r1");

    expect(await store.list("r1")).toEqual([]);
    expect(await store.getHistory("r1")).toBeNull();
  });

  it("compresses and decompresses without blocking the event loop", async () => {
    const { store } = createStores();
    const data = randomBytes(4 * 1024 * 1024);
    const letsCallbacksRun = async (work: () => Promise<unknown>): Promise<boolean> => {
      let ran = false;

      setImmediate(() => {
        ran = true;
      });
      await work();

      return ran;
    };

    expect(await letsCallbacksRun(() => store.put("r1", "attachments/a.bin", data))).toBe(true);
    expect(await letsCallbacksRun(() => store.get("r1", "attachments/a.bin"))).toBe(true);
    expect(await letsCallbacksRun(() => store.putHistory("r1", data))).toBe(true);
    expect(await letsCallbacksRun(() => store.getHistory("r1"))).toBe(true);
    expect(Buffer.from((await store.get("r1", "attachments/a.bin"))!).equals(data)).toBe(true);
    expect(Buffer.from((await store.getHistory("r1"))!).equals(data)).toBe(true);
  });

  it("drops a write that is still compressing when its report is deleted", async () => {
    const { store } = createStores();
    const file = store.put("r1", "attachments/a.bin", randomBytes(2 * 1024 * 1024));
    const history = store.putHistory("r1", randomBytes(2 * 1024 * 1024));

    await Promise.all([store.delete("r1"), store.deleteHistory("r1")]);
    await Promise.all([file, history]);

    expect(await store.list("r1")).toEqual([]);
    expect(await store.get("r1", "attachments/a.bin")).toBeNull();
    expect(await store.getHistory("r1")).toBeNull();

    await store.put("r1", "index.html", new TextEncoder().encode("new draft"));

    expect(text(await store.get("r1", "index.html"))).toBe("new draft");
  });

  it("returns the space of deleted reports and history points to the volume while open", async () => {
    const { root, store } = createStores();
    const databasePath = path.join(root, "report-files.sqlite");
    const sizeOf = (file: string) => (fs.existsSync(file) ? fs.statSync(file).size : 0);
    const onDisk = () => sizeOf(databasePath) + sizeOf(`${databasePath}-wal`);

    for (let index = 0; index < 4; index += 1) {
      await store.put("r1", `attachments/${index}.bin`, randomBytes(4 * 1024 * 1024));
    }
    await store.putHistory("r1", randomBytes(1024 * 1024));

    expect(onDisk()).toBeGreaterThan(17 * 1024 * 1024);

    await Promise.all([store.delete("r1"), store.deleteHistory("r1")]);

    expect(sizeOf(databasePath)).toBeLessThan(256 * 1024);
    expect(sizeOf(`${databasePath}-wal`)).toBe(0);
  });

  it("does not wait for another connection's reader when reclaiming space", async () => {
    const { root, store } = createStores();
    const databasePath = path.join(root, "report-files.sqlite");
    const reader = new DatabaseSync(databasePath);

    try {
      await store.put("r1", "attachments/a.bin", randomBytes(1024 * 1024));
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM report_files").get();

      const started = performance.now();

      await Promise.all([store.delete("r1"), store.deleteHistory("r1")]);

      expect(performance.now() - started).toBeLessThan(1000);
      expect(await store.list("r1")).toEqual([]);
    } finally {
      reader.close();
    }

    await store.delete("r1");

    expect(fs.statSync(`${databasePath}-wal`).size).toBe(0);
  });

  it("reclaims the space of a large report in steps that let other callbacks run", async () => {
    const { root, store } = createStores({ deleteBytesPerStep: 512 * 1024, vacuumPagesPerStep: 64 });
    const databasePath = path.join(root, "report-files.sqlite");

    for (let index = 0; index < 8; index += 1) {
      await store.put("r1", `attachments/${index}.bin`, randomBytes(512 * 1024));
    }

    const reader = new DatabaseSync(databasePath, { readOnly: true });
    const rowCounts = new Set<number>();
    // Only sampled once every row is gone: the vacuum of a concurrent deleteHistory also runs between delete steps.
    const pageCountsAfterDelete = new Set<number>();
    let sampling = true;
    const sample = () => {
      if (!sampling) {
        return;
      }

      const rows = (reader.prepare("SELECT count(*) AS n FROM report_files").get() as { n: number }).n;

      rowCounts.add(rows);

      if (rows === 0) {
        pageCountsAfterDelete.add((reader.prepare("PRAGMA page_count").get() as { page_count: number }).page_count);
      }

      setImmediate(sample);
    };

    try {
      setImmediate(sample);
      await Promise.all([store.delete("r1"), store.deleteHistory("r1")]);
    } finally {
      sampling = false;
      reader.close();
    }

    expect(fs.statSync(databasePath).size).toBeLessThan(256 * 1024);
    // A callback that ran mid-reclaim saw a partial delete and a partial vacuum, not only before and after.
    expect(rowCounts.size).toBeGreaterThan(2);
    expect(pageCountsAfterDelete.size).toBeGreaterThan(2);
  });

  it("logs a failed space reclaim instead of failing the delete", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-files-test-"));
    const slowFallback = new (class extends FsStore {
      override async delete(reportId: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await super.delete(reportId);
      }
    })(path.join(root, "files"));
    const store = SqliteFilesStore.open(path.join(root, "report-files.sqlite"), slowFallback);
    const db = (store as unknown as { db: DatabaseSync }).db;
    const exec = db.exec.bind(db);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    tempDirs.push(root);
    openStores.push(store);
    db.exec = (sql: string) => {
      if (sql.includes("incremental_vacuum")) {
        throw new Error("database is locked");
      }

      exec(sql);
    };

    try {
      await store.put("r1", "attachments/a.bin", randomBytes(1024 * 1024));
      await expect(Promise.all([store.delete("r1"), store.deleteHistory("r1")])).resolves.toBeDefined();

      expect(await store.list("r1")).toEqual([]);
      expect(logged).toHaveBeenCalledWith(expect.objectContaining({ event: "report files space reclaim failed" }));
    } finally {
      logged.mockRestore();
    }
  });

  it("keeps shared assets in the wrapped store", async () => {
    const { root, store } = createStores();

    await store.putAsset("app-123.js", new TextEncoder().encode("console.log(1)"));

    expect(text(await store.getAsset("app-123.js"))).toBe("console.log(1)");
    expect(fs.existsSync(path.join(root, "assets", "app-123.js"))).toBe(true);
  });

  it("leaves files above the size limit in the wrapped store", async () => {
    const { root, store } = createStores();
    const big = new Uint8Array(9 * 1024 * 1024);

    await store.put("r1", "attachments/video.webm", big, { contentLength: big.byteLength });

    expect(fs.existsSync(path.join(root, "files", "r1", "attachments", "video.webm"))).toBe(true);
    expect((await store.get("r1", "attachments/video.webm"))?.byteLength).toBe(big.byteLength);
  });

  it("passes a Blob above the size limit to the wrapped store without buffering it", async () => {
    const { root, store } = createStores();
    const blob = new Blob([new Uint8Array(9 * 1024 * 1024)]);

    blob.arrayBuffer = () => Promise.reject(new Error("the Blob was buffered"));

    await store.put("r1", "attachments/video.webm", blob);

    expect(fs.statSync(path.join(root, "files", "r1", "attachments", "video.webm")).size).toBe(blob.size);
  });

  it("serves a replacement above the size limit instead of the earlier small file", async () => {
    const { store } = createStores();
    const big = new Uint8Array(8 * 1024 * 1024 + 1);

    await store.put("r1", "attachments/a.bin", new TextEncoder().encode("original"));
    await store.put("r1", "attachments/a.bin", big, { contentLength: big.byteLength });

    expect((await store.get("r1", "attachments/a.bin"))?.byteLength).toBe(big.byteLength);

    await store.put("r1", "attachments/b.bin", new TextEncoder().encode("original"));
    await store.put("r1", "attachments/b.bin", Readable.from([Buffer.from(big)]));

    expect((await store.get("r1", "attachments/b.bin"))?.byteLength).toBe(big.byteLength);
    expect((await store.list("r1")).sort()).toEqual(["attachments/a.bin", "attachments/b.bin"]);
  });
});

describe("withSqliteReportFiles", () => {
  it("returns the configured store when the flag is not set", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));

    tempDirs.push(root);

    expect(withSqliteReportFiles(fallback, { dataDir: root }, () => undefined)).toBe(fallback);
    expect(fs.existsSync(path.join(root, "report-files.sqlite"))).toBe(false);
  });

  it("starts without the flag when only REPORT_FILES_DATABASE_PATH is set", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));

    tempDirs.push(root);

    expect(
      withSqliteReportFiles(fallback, { dataDir: root }, (name) =>
        name === "REPORT_FILES_DATABASE_PATH" ? path.join(root, "report-files.sqlite") : undefined,
      ),
    ).toBe(fallback);
  });

  it("keeps the database readable after the flag is turned off again", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));
    const point = (id: string) => new TextEncoder().encode(JSON.stringify({ uuid: id }));
    const report = (id: string) => ({ id, branch: "main" }) as Report;
    const deleted: string[] = [];
    const reports = { delete: async (id: string) => deleted.push(id) > 0 } as unknown as ReportRepository;

    tempDirs.push(root);

    await fallback.putHistory("r1", point("r1"));
    await fallback.put("r1", "index.html", new TextEncoder().encode("r1"));

    const enabled = withSqliteReportFiles(fallback, { dataDir: root }, (name) =>
      name === "REPORT_FILES_STORE" ? "sqlite" : undefined,
    ) as SqliteFilesStore;

    openStores.push(enabled);
    await enabled.putHistory("r2", point("r2"));
    await enabled.put("r2", "index.html", new TextEncoder().encode("r2"));
    enabled.close();
    openStores.splice(openStores.indexOf(enabled), 1);

    const disabled = withSqliteReportFiles(fallback, { dataDir: root }, () => undefined) as SqliteFilesStore;

    openStores.push(disabled);
    await disabled.putHistory("r3", point("r3"));
    await disabled.put("r3", "index.html", new TextEncoder().encode("r3"));

    const history = await resolveSerializedHistoryDataPoints(
      disabled,
      reports,
      [report("r3"), report("r2"), report("r1")],
      "main",
    );

    expect(history.map((dataPoint) => text(dataPoint))).toEqual(["r3", "r2", "r1"].map((id) => `{"uuid":"${id}"}`));
    expect(deleted).toEqual([]);
    expect(text(await disabled.get("r2", "index.html"))).toBe("r2");
    expect(fs.existsSync(path.join(root, "files", "r3", "index.html"))).toBe(true);
    expect(text(await fallback.getHistory("r3"))).toBe('{"uuid":"r3"}');
  });

  it("finds a database at a custom path after both variables are removed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));
    const databasePath = path.join(root, "elsewhere", "files.sqlite");

    tempDirs.push(root);

    const enabled = withSqliteReportFiles(fallback, { dataDir: root }, (name) =>
      name === "REPORT_FILES_STORE" ? "sqlite" : name === "REPORT_FILES_DATABASE_PATH" ? databasePath : undefined,
    ) as SqliteFilesStore;

    openStores.push(enabled);
    await enabled.putHistory("r1", new TextEncoder().encode('{"uuid":"r1"}'));
    enabled.close();
    openStores.splice(openStores.indexOf(enabled), 1);

    const disabled = withSqliteReportFiles(fallback, { dataDir: root }, () => undefined) as SqliteFilesStore;

    openStores.push(disabled);

    expect(disabled).toBeInstanceOf(SqliteFilesStore);
    expect(text(await disabled.getHistory("r1"))).toBe('{"uuid":"r1"}');
  });

  it("refuses to start without the flag when the database an earlier run used is missing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));
    const databasePath = path.join(root, "elsewhere", "files.sqlite");

    tempDirs.push(root);

    const enabled = withSqliteReportFiles(fallback, { dataDir: root }, (name) =>
      name === "REPORT_FILES_STORE" ? "sqlite" : name === "REPORT_FILES_DATABASE_PATH" ? databasePath : undefined,
    ) as SqliteFilesStore;

    enabled.close();
    fs.rmSync(path.dirname(databasePath), { recursive: true, force: true });

    expect(() => withSqliteReportFiles(fallback, { dataDir: root }, () => undefined)).toThrow("report files database");

    fs.rmSync(path.join(root, ".report-files-database"));

    expect(withSqliteReportFiles(fallback, { dataDir: root }, () => undefined)).toBe(fallback);
  });

  it("keeps the marker next to the reports database, not in the data directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));
    const databasePath = path.join(root, "volume", "files.sqlite");
    const markerDir = path.join(root, "volume");

    tempDirs.push(root);

    const enabled = withSqliteReportFiles(fallback, { dataDir: path.join(root, "container-1"), markerDir }, (name) =>
      name === "REPORT_FILES_STORE" ? "sqlite" : name === "REPORT_FILES_DATABASE_PATH" ? databasePath : undefined,
    ) as SqliteFilesStore;

    openStores.push(enabled);
    await enabled.putHistory("r1", new TextEncoder().encode('{"uuid":"r1"}'));
    enabled.close();
    openStores.splice(openStores.indexOf(enabled), 1);

    const disabled = withSqliteReportFiles(
      fallback,
      { dataDir: path.join(root, "container-2"), markerDir },
      () => undefined,
    ) as SqliteFilesStore;

    openStores.push(disabled);

    expect(fs.existsSync(path.join(root, "container-1", ".report-files-database"))).toBe(false);
    expect(text(await disabled.getHistory("r1"))).toBe('{"uuid":"r1"}');
  });

  it("refuses to start with the flag when the database moved or went missing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));
    const enabledAt = (databasePath?: string) => (name: string) =>
      name === "REPORT_FILES_STORE" ? "sqlite" : name === "REPORT_FILES_DATABASE_PATH" ? databasePath : undefined;

    tempDirs.push(root);
    (withSqliteReportFiles(fallback, { dataDir: root }, enabledAt()) as SqliteFilesStore).close();

    expect(() => withSqliteReportFiles(fallback, { dataDir: root }, enabledAt(path.join(root, "new.sqlite")))).toThrow(
      "an earlier run stored reports in",
    );
    expect(fs.existsSync(path.join(root, "new.sqlite"))).toBe(false);

    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(path.join(root, `report-files.sqlite${suffix}`), { force: true });
    }

    expect(() => withSqliteReportFiles(fallback, { dataDir: root }, enabledAt())).toThrow("report files database");
  });

  it("writes to the configured store while the flag is off, replacing rows from when it was on", async () => {
    const { root, fallback, store } = createStores();

    await store.put("r1", "index.html", new TextEncoder().encode("from the database"));
    await store.putHistory("r1", new TextEncoder().encode("old point"));
    store.close();
    openStores.splice(openStores.indexOf(store), 1);

    const readOnly = SqliteFilesStore.open(path.join(root, "report-files.sqlite"), fallback, { storeNewFiles: false });

    openStores.push(readOnly);
    await readOnly.put("r1", "index.html", new TextEncoder().encode("from disk"));
    await readOnly.putHistory("r1", new TextEncoder().encode("new point"));

    expect(text(await readOnly.get("r1", "index.html"))).toBe("from disk");
    expect(text(await readOnly.getHistory("r1"))).toBe("new point");
    expect(text(await fallback.get("r1", "index.html"))).toBe("from disk");
  });

  it("wraps the store when REPORT_FILES_STORE=sqlite", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-storage-sqlite-flag-test-"));
    const fallback = new FsStore(path.join(root, "files"));

    tempDirs.push(root);

    const store = withSqliteReportFiles(fallback, { dataDir: root }, (name) =>
      name === "REPORT_FILES_STORE" ? "sqlite" : undefined,
    ) as SqliteFilesStore;

    openStores.push(store);

    expect(store).toBeInstanceOf(SqliteFilesStore);
    expect(fs.existsSync(path.join(root, "report-files.sqlite"))).toBe(true);
  });

  it("rejects an unknown value", () => {
    expect(() =>
      withSqliteReportFiles(new FsStore(os.tmpdir()), { dataDir: os.tmpdir() }, (name) =>
        name === "REPORT_FILES_STORE" ? "postgres" : undefined,
      ),
    ).toThrow("Unsupported REPORT_FILES_STORE value");
  });
});
