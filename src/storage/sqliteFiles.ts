// Keeps report files and history points gzipped in a SQLite database instead of one file each.
//
// A report holds thousands of small JSON files (two per test, ~0.4-3 KB). On a filesystem each one takes a
// whole block (4 KB on ext4), so a report takes about twice its size on disk; gzipped in SQLite pages it
// takes about a fifth of that. Shared assets (the plugins' scripts, stored once per Allure version) and files above
// MAX_BLOB_BYTES stay in the wrapped store.
//
// Off unless REPORT_FILES_STORE=sqlite. Reads fall back to the wrapped store, so reports written before the
// flag was turned on keep working until retention removes them. When the flag is turned off again, the database
// stays open but takes no new files: they go to the wrapped store, and the reports and history points written
// while the flag was on stay readable until retention removes them.

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { gunzip as gunzipCallback, gzip as gzipCallback } from "node:zlib";

import type { StaticFileData, StaticFileStore, StaticFileWriteOptions } from "../model.js";
import { createErrorLog } from "../utils/error.js";

// Larger files (videos, big attachments) gain little from avoiding block rounding and would be buffered
// in memory, so they go to the wrapped store.
const MAX_BLOB_BYTES = 8 * 1024 * 1024;

const BUSY_TIMEOUT_MS = 5000;

// Deleting a row reads its whole overflow chain, and the vacuum moves pages, both synchronously. Doing either for a
// large report in one go stalls every request, so both run in steps with an event-loop turn in between.
const DELETE_BYTES_PER_STEP = 8 * 1024 * 1024;
const VACUUM_PAGES_PER_STEP = 1024;

// Remembers where the database is, so it is still found after REPORT_FILES_STORE and REPORT_FILES_DATABASE_PATH
// are both removed.
const DATABASE_PATH_MARKER = ".report-files-database";

// Compression runs on the libuv thread pool, so other requests are served while a large file is (de)compressed.
const gzip = promisify(gzipCallback);
const gunzip = promisify(gunzipCallback);

const readAll = async (data: StaticFileData): Promise<Uint8Array> => {
  if (data instanceof Uint8Array) {
    return data;
  }

  if (data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }

  if ("getReader" in data && typeof data.getReader === "function") {
    return new Uint8Array(await new Response(data as ReadableStream<Uint8Array>).arrayBuffer());
  }

  const chunks: Buffer[] = [];

  for await (const chunk of data as Readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }

  return Buffer.concat(chunks);
};

const toArrayBufferView = (data: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(data);

// A write that awaits its body or gzip before its INSERT; a delete of the same report in the meantime cancels it.
interface PendingWrite {
  kind: "file" | "history";
  cancelled: boolean;
}

export class SqliteFilesStore implements StaticFileStore {
  private pendingReclaim: Promise<void> | null = null;
  private readonly pendingWrites = new Map<string, Set<PendingWrite>>();

  private constructor(
    private readonly db: DatabaseSync,
    private readonly fallback: StaticFileStore,
    private readonly storeNewFiles: boolean,
    private readonly deleteBytesPerStep: number,
    private readonly vacuumPagesPerStep: number,
  ) {}

  static open(
    databasePath: string,
    fallback: StaticFileStore,
    {
      storeNewFiles = true,
      deleteBytesPerStep = DELETE_BYTES_PER_STEP,
      vacuumPagesPerStep = VACUUM_PAGES_PER_STEP,
    }: { storeNewFiles?: boolean; deleteBytesPerStep?: number; vacuumPagesPerStep?: number } = {},
  ): SqliteFilesStore {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });

    const db = new DatabaseSync(databasePath);

    // auto_vacuum only takes effect on a new database, before the first table exists.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.exec("PRAGMA journal_mode = WAL");
    // FULL would fsync the WAL on the main thread for every uploaded file. NORMAL fsyncs at checkpoints only; in
    // WAL mode it cannot corrupt the database, and a power loss can at most lose the last uploads.
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS report_files (
        report_id TEXT NOT NULL,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (report_id, path)
      );
      CREATE TABLE IF NOT EXISTS report_history (
        report_id TEXT PRIMARY KEY,
        data BLOB NOT NULL
      );
    `);

    return new SqliteFilesStore(db, fallback, storeNewFiles, deleteBytesPerStep, vacuumPagesPerStep);
  }

  async put(
    reportId: string,
    relativePath: string,
    data: StaticFileData,
    options?: StaticFileWriteOptions,
  ): Promise<void> {
    // Multipart uploads arrive as a Blob without a contentLength; its size is known without reading it.
    const declaredSize = options?.contentLength ?? (data instanceof Blob ? data.size : undefined);

    if (!this.storeNewFiles || (declaredSize !== undefined && declaredSize > MAX_BLOB_BYTES)) {
      return this.putInFallback(reportId, relativePath, data, options);
    }

    const write = this.startWrite(reportId, "file");

    try {
      const bytes = await readAll(data);

      if (options?.contentLength !== undefined && bytes.byteLength !== options.contentLength) {
        throw new Error(`uploaded file size mismatch: expected ${options.contentLength}, received ${bytes.byteLength}`);
      }

      if (bytes.byteLength > MAX_BLOB_BYTES) {
        return await this.putInFallback(reportId, relativePath, bytes, options);
      }

      const compressed = await gzip(bytes);

      if (write.cancelled) {
        return;
      }

      this.db
        .prepare("INSERT OR REPLACE INTO report_files (report_id, path, size, data) VALUES (?, ?, ?, ?)")
        .run(reportId, relativePath, bytes.byteLength, compressed);
    } finally {
      this.finishWrite(reportId, write);
    }
  }

  async get(reportId: string, relativePath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const row = this.db
      .prepare("SELECT data FROM report_files WHERE report_id = ? AND path = ?")
      .get(reportId, relativePath) as { data: Uint8Array } | undefined;

    return row ? toArrayBufferView(await gunzip(row.data)) : this.fallback.get(reportId, relativePath);
  }

  async exists(reportId: string, relativePath: string): Promise<boolean> {
    const row = this.db
      .prepare("SELECT 1 FROM report_files WHERE report_id = ? AND path = ?")
      .get(reportId, relativePath);

    return row !== undefined || this.fallback.exists(reportId, relativePath);
  }

  async list(reportId: string): Promise<string[]> {
    const rows = this.db.prepare("SELECT path FROM report_files WHERE report_id = ?").all(reportId) as {
      path: string;
    }[];

    return [...new Set([...rows.map((row) => row.path), ...(await this.fallback.list(reportId))])];
  }

  async delete(reportId: string): Promise<void> {
    this.cancelWrites(reportId, "file");
    await Promise.all([
      this.fallback.delete(reportId),
      this.deleteFileRows(reportId).then(() => this.reclaimSpaceSoon()),
    ]);
  }

  async putHistory(reportId: string, data: StaticFileData): Promise<void> {
    if (!this.storeNewFiles) {
      await this.fallback.putHistory(reportId, data);
      this.db.prepare("DELETE FROM report_history WHERE report_id = ?").run(reportId);

      return;
    }

    const write = this.startWrite(reportId, "history");

    try {
      const compressed = await gzip(await readAll(data));

      if (write.cancelled) {
        return;
      }

      this.db
        .prepare("INSERT OR REPLACE INTO report_history (report_id, data) VALUES (?, ?)")
        .run(reportId, compressed);
    } finally {
      this.finishWrite(reportId, write);
    }
  }

  async getHistory(reportId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const row = this.db.prepare("SELECT data FROM report_history WHERE report_id = ?").get(reportId) as
      | { data: Uint8Array }
      | undefined;

    return row ? toArrayBufferView(await gunzip(row.data)) : this.fallback.getHistory(reportId);
  }

  async deleteHistory(reportId: string): Promise<void> {
    this.cancelWrites(reportId, "history");
    this.db.prepare("DELETE FROM report_history WHERE report_id = ?").run(reportId);
    await Promise.all([this.fallback.deleteHistory(reportId), this.reclaimSpaceSoon()]);
  }

  async putAsset(relativePath: string, data: StaticFileData, options?: StaticFileWriteOptions): Promise<void> {
    return this.fallback.putAsset(relativePath, data, options);
  }

  async getAsset(relativePath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    return this.fallback.getAsset(relativePath);
  }

  close(): void {
    this.db.close();
  }

  // Reads prefer the database, so a row left from an earlier, smaller upload of the same path would hide the
  // new file.
  private async putInFallback(
    reportId: string,
    relativePath: string,
    data: StaticFileData,
    options?: StaticFileWriteOptions,
  ): Promise<void> {
    await this.fallback.put(reportId, relativePath, data, options);
    this.db.prepare("DELETE FROM report_files WHERE report_id = ? AND path = ?").run(reportId, relativePath);
  }

  private startWrite(reportId: string, kind: PendingWrite["kind"]): PendingWrite {
    const write: PendingWrite = { kind, cancelled: false };
    const writes = this.pendingWrites.get(reportId) ?? new Set<PendingWrite>();

    writes.add(write);
    this.pendingWrites.set(reportId, writes);

    return write;
  }

  private finishWrite(reportId: string, write: PendingWrite): void {
    const writes = this.pendingWrites.get(reportId);

    writes?.delete(write);

    if (writes?.size === 0) {
      this.pendingWrites.delete(reportId);
    }
  }

  private cancelWrites(reportId: string, kind: PendingWrite["kind"]): void {
    for (const write of this.pendingWrites.get(reportId) ?? []) {
      if (write.kind === kind) {
        write.cancelled = true;
      }
    }
  }

  private async deleteFileRows(reportId: string): Promise<void> {
    const select = this.db.prepare("SELECT rowid AS id, size FROM report_files WHERE report_id = ? LIMIT 1000");
    const remove = this.db.prepare("DELETE FROM report_files WHERE rowid IN (SELECT value FROM json_each(?))");

    for (;;) {
      const rows = select.all(reportId) as { id: number; size: number }[];

      if (rows.length === 0) {
        return;
      }

      const ids: number[] = [];
      let bytes = 0;

      for (const row of rows) {
        ids.push(row.id);
        bytes += row.size;

        if (bytes >= this.deleteBytesPerStep) {
          break;
        }
      }

      remove.run(JSON.stringify(ids));
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // Deletes that happen while a reclaim is pending or running join it: the vacuum loop picks up their pages, and
  // the checkpoint runs once for the batch. Reclaiming is best effort: the rows are already gone, so a failure
  // (another connection holding the write lock, a full disk) is logged and the next delete tries again.
  private reclaimSpaceSoon(): Promise<void> {
    this.pendingReclaim ??= this.reclaimSpace()
      .catch((error: unknown) => {
        console.error(createErrorLog("report files space reclaim failed", error));
      })
      .finally(() => {
        this.pendingReclaim = null;
      });

    return this.pendingReclaim;
  }

  // Returns the pages freed by deleted reports and history points to the filesystem, so the volume shrinks with
  // retention. The vacuum runs in steps with an event-loop turn between them, and then the checkpoint truncates the
  // WAL, which otherwise keeps its size. Both run without a busy timeout: waiting for another connection (a
  // backup, a sqlite3 shell) would block the event loop, so they fail at once and the next delete tries again.
  private async reclaimSpace(): Promise<void> {
    let freePages = Number.POSITIVE_INFINITY;

    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));

      const { freelist_count: remaining } = this.db.prepare("PRAGMA freelist_count").get() as {
        freelist_count: number;
      };

      // Stops when nothing is left, or when the vacuum frees nothing (a database without auto_vacuum).
      if (remaining === 0 || remaining >= freePages) {
        break;
      }

      freePages = remaining;
      this.withoutBusyTimeout(() => this.db.exec(`PRAGMA incremental_vacuum(${this.vacuumPagesPerStep})`));
    }

    this.withoutBusyTimeout(() => this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
  }

  private withoutBusyTimeout(run: () => void): void {
    this.db.exec("PRAGMA busy_timeout = 0");

    try {
      run();
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }
}

const missingDatabaseError = (databasePath: string, markerPath: string): Error =>
  new Error(
    `The report files database ${databasePath} is missing. ` +
      "Restore it: without it, history cleanup deletes the reports whose files it held. " +
      `If those reports are gone, delete ${markerPath} and unset REPORT_FILES_DATABASE_PATH.`,
  );

// Wraps the configured store when REPORT_FILES_STORE=sqlite. Without the flag it returns the store unchanged,
// unless a database from an earlier run with the flag exists: then it wraps the store without taking new files.
// Returning the plain store would hide the history points kept in the database, and history cleanup deletes the
// reports behind a missing history point, along with older ones on the same branch. For the same reason it
// refuses to start, with or without the flag, when the database an earlier run used has gone missing or the flag
// points at a different one.
// markerDir should be where the reports database lives: the marker has to survive restarts exactly as long as the
// report records it protects.
export const withSqliteReportFiles = (
  store: StaticFileStore,
  { dataDir, markerDir = dataDir }: { dataDir: string; markerDir?: string },
  env: (name: string) => string | undefined = (name) => process.env[name],
): StaticFileStore => {
  const mode = (env("REPORT_FILES_STORE") ?? "").trim().toLowerCase();
  const configuredPath = env("REPORT_FILES_DATABASE_PATH")?.trim() || undefined;
  const defaultPath = path.join(dataDir, "report-files.sqlite");
  const markerPath = path.join(markerDir, DATABASE_PATH_MARKER);
  const rememberedPath = fs.existsSync(markerPath)
    ? fs.readFileSync(markerPath, "utf8").trim() || undefined
    : undefined;

  if (mode === "" || mode === "default") {
    const databasePath = rememberedPath ?? configuredPath ?? defaultPath;

    if (fs.existsSync(databasePath)) {
      return SqliteFilesStore.open(databasePath, store, { storeNewFiles: false });
    }

    if (rememberedPath !== undefined) {
      throw missingDatabaseError(databasePath, markerPath);
    }

    return store;
  }

  if (mode !== "sqlite") {
    throw new Error(`Unsupported REPORT_FILES_STORE value: ${mode} (use sqlite, or leave it unset)`);
  }

  const databasePath = configuredPath ?? defaultPath;

  if (rememberedPath !== undefined && rememberedPath !== path.resolve(databasePath)) {
    throw new Error(
      `REPORT_FILES_DATABASE_PATH points to ${databasePath}, but an earlier run stored reports in ${rememberedPath}. ` +
        "Move that database to the new path, or set REPORT_FILES_DATABASE_PATH back to it.",
    );
  }

  if (rememberedPath !== undefined && !fs.existsSync(rememberedPath)) {
    throw missingDatabaseError(rememberedPath, markerPath);
  }

  const sqliteStore = SqliteFilesStore.open(databasePath, store);

  fs.mkdirSync(markerDir, { recursive: true });
  fs.writeFileSync(markerPath, path.resolve(databasePath));

  return sqliteStore;
};
