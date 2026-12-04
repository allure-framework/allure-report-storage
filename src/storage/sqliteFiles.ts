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

// Larger files (videos, big attachments) gain little from avoiding block rounding and would be buffered
// in memory, so they go to the wrapped store.
const MAX_BLOB_BYTES = 8 * 1024 * 1024;

const BUSY_TIMEOUT_MS = 5000;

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
  ) {}

  static open(
    databasePath: string,
    fallback: StaticFileStore,
    { storeNewFiles = true }: { storeNewFiles?: boolean } = {},
  ): SqliteFilesStore {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });

    const db = new DatabaseSync(databasePath);

    // auto_vacuum only takes effect on a new database, before the first table exists.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.exec("PRAGMA journal_mode = WAL");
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

    return new SqliteFilesStore(db, fallback, storeNewFiles);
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
    this.db.prepare("DELETE FROM report_files WHERE report_id = ?").run(reportId);

    const reclaimed = this.reclaimSpaceSoon();

    await this.fallback.delete(reportId);
    await reclaimed;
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

    const reclaimed = this.reclaimSpaceSoon();

    await this.fallback.deleteHistory(reportId);
    await reclaimed;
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

  // Callers delete a report's files and its history point together, so deletes in the same tick share one reclaim.
  private reclaimSpaceSoon(): Promise<void> {
    this.pendingReclaim ??= new Promise((resolve, reject) => {
      setImmediate(() => {
        this.pendingReclaim = null;

        try {
          this.reclaimSpace();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });

    return this.pendingReclaim;
  }

  // Returns the pages freed by deleted reports and history points to the filesystem, so the volume shrinks with
  // retention. The vacuum itself goes through the WAL, which keeps its size across a normal checkpoint, so the
  // checkpoint truncates it. A TRUNCATE checkpoint waits for other connections' readers (a backup, a sqlite3
  // shell) through the busy handler, which would block the event loop for the whole busy timeout; without one it
  // stops short at once and the next delete tries again.
  private reclaimSpace(): void {
    this.db.exec("PRAGMA incremental_vacuum");
    this.db.exec("PRAGMA busy_timeout = 0");

    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }
}

// Wraps the configured store when REPORT_FILES_STORE=sqlite. Without the flag it returns the store unchanged,
// unless a database from an earlier run with the flag exists: then it wraps the store without taking new files.
// Returning the plain store would hide the history points kept in the database, and history cleanup deletes the
// reports behind a missing history point, along with older ones on the same branch. For the same reason it
// refuses to start when the database an earlier run used has gone missing.
export const withSqliteReportFiles = (
  store: StaticFileStore,
  dataDir: string,
  env: (name: string) => string | undefined = (name) => process.env[name],
): StaticFileStore => {
  const mode = (env("REPORT_FILES_STORE") ?? "").trim().toLowerCase();
  const configuredPath = env("REPORT_FILES_DATABASE_PATH")?.trim() || undefined;
  const defaultPath = path.join(dataDir, "report-files.sqlite");
  const markerPath = path.join(dataDir, DATABASE_PATH_MARKER);

  if (mode === "" || mode === "default") {
    const rememberedPath = fs.existsSync(markerPath)
      ? fs.readFileSync(markerPath, "utf8").trim() || undefined
      : undefined;
    const databasePath = configuredPath ?? rememberedPath ?? defaultPath;

    if (fs.existsSync(databasePath)) {
      return SqliteFilesStore.open(databasePath, store, { storeNewFiles: false });
    }

    if (configuredPath !== undefined || rememberedPath !== undefined) {
      throw new Error(
        `REPORT_FILES_STORE is off, but the report files database ${databasePath} is missing. ` +
          "Restore it: without it, history cleanup deletes the reports whose files it held. " +
          `If those reports are gone, delete ${markerPath} and unset REPORT_FILES_DATABASE_PATH.`,
      );
    }

    return store;
  }

  if (mode !== "sqlite") {
    throw new Error(`Unsupported REPORT_FILES_STORE value: ${mode} (use sqlite, or leave it unset)`);
  }

  const databasePath = configuredPath ?? defaultPath;
  const sqliteStore = SqliteFilesStore.open(databasePath, store);

  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(markerPath, path.resolve(databasePath));

  return sqliteStore;
};
