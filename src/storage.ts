import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** Where backups and the change log live. Overridable for tests. */
export function dataDir(): string {
  const dir = process.env.QUICKEN_MCP_DATA_DIR ?? join(homedir(), "Library", "Application Support", "quicken-mcp");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function fileKey(bundle: string): string {
  return basename(bundle).replace(/\.quicken$/i, "").replace(/[^\w.-]+/g, "_") || "quicken";
}

const KEEP_BACKUPS = 30;

/**
 * Copies the database before an edit. Only called while Quicken is closed and no SQLite
 * journal is present, so a plain file copy is consistent.
 */
export function backupDataFile(bundle: string, dataFile: string): string {
  if (existsSync(`${dataFile}-journal`) || existsSync(`${dataFile}-wal`)) {
    throw new Error(
      "The Quicken database has an unfinished write in progress (journal file present). Open and quit Quicken once, then try again.",
    );
  }
  const dir = join(dataDir(), "backups", fileKey(bundle));
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(dir, `${stamp}.data`);
  copyFileSync(dataFile, target);

  const backups = readdirSync(dir).filter((f) => f.endsWith(".data")).sort();
  for (const old of backups.slice(0, Math.max(0, backups.length - KEEP_BACKUPS))) rmSync(join(dir, old));
  return target;
}

// ---------------------------------------------------------------------------
// Change log (used for list_changes and undo)
// ---------------------------------------------------------------------------

export interface FieldChange {
  table: "ZTRANSACTION" | "ZCASHFLOWTRANSACTIONENTRY";
  pk: number;
  column: "ZNOTE" | "ZCATEGORYTAG";
  before: string | number | null;
  after: string | number | null;
  /** The transaction this row belongs to (its own pk for ZTRANSACTION rows). */
  transactionId: number;
}

export interface ChangeRecord {
  id: string;
  at: string;
  file: string;
  summary: string;
  backup: string;
  changes: FieldChange[];
  undoOf?: string;
}

function logPath(): string {
  return join(dataDir(), "changes.jsonl");
}

export function appendChange(rec: ChangeRecord): void {
  appendFileSync(logPath(), JSON.stringify(rec) + "\n");
}

export function readChanges(file?: string): ChangeRecord[] {
  if (!existsSync(logPath())) return [];
  return readFileSync(logPath(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ChangeRecord)
    .filter((r) => !file || r.file === file);
}
