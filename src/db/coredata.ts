import { DatabaseSync } from "node:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

/** Core Data timestamps count seconds from 2001-01-01T00:00:00Z. */
export const CORE_DATA_EPOCH = 978307200;

export function nowCoreData(): number {
  return Date.now() / 1000 - CORE_DATA_EPOCH;
}

/** Quicken stores a transaction's calendar date as noon UTC on that day. */
export function coreDataToDate(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined) return null;
  return new Date((seconds + CORE_DATA_EPOCH) * 1000).toISOString().slice(0, 10);
}

export function coreDataToIso(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined) return null;
  return new Date((seconds + CORE_DATA_EPOCH) * 1000).toISOString();
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Start of the given calendar day (00:00 UTC) in Core Data seconds. */
export function dateToCoreData(date: string): number {
  if (!DATE_RE.test(date)) throw new Error(`Invalid date "${date}". Use YYYY-MM-DD.`);
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms)) throw new Error(`Invalid date "${date}".`);
  return ms / 1000 - CORE_DATA_EPOCH;
}

/** Exclusive end of the given calendar day in Core Data seconds. */
export function dateEndToCoreData(date: string): number {
  return dateToCoreData(date) + 86400;
}

/** Accepts either the .quicken bundle or the data file inside it. */
export function resolveDataFile(path: string): { bundle: string; dataFile: string } {
  if (!existsSync(path)) throw new Error(`Quicken file not found: ${path}`);
  if (statSync(path).isDirectory()) {
    const dataFile = join(path, "data");
    if (!existsSync(dataFile)) {
      throw new Error(`${path} doesn't look like a Quicken for Mac file (no "data" inside).`);
    }
    return { bundle: path, dataFile };
  }
  return { bundle: join(path, ".."), dataFile: path };
}

export function openDatabase(path: string, opts: { write?: boolean } = {}): DatabaseSync {
  const { dataFile } = resolveDataFile(path);
  const db = new DatabaseSync(dataFile, { readOnly: !opts.write });
  // Quicken may be writing at the same moment; wait instead of failing immediately.
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

export type Row = Record<string, unknown>;

export function all<T = Row>(db: DatabaseSync, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as T[];
}

export function get<T = Row>(db: DatabaseSync, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as T | undefined;
}

export function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}
