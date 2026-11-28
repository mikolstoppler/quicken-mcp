import type { DatabaseSync } from "node:sqlite";
import { all } from "./coredata.js";

/**
 * Core Data entity numbers (Z_ENT) can change between Quicken model versions, so they
 * are looked up by name from Z_PRIMARYKEY instead of being hard-coded.
 */
export interface Schema {
  ent: {
    cashFlowTransaction: number; // ordinary register transactions
    smartCashFlowTransaction: number | null; // scheduled/reminder transactions
    categoryTag: number;
    userTag: number | null;
  };
  /** Join table linking split lines to user tags, if this model has one. */
  userTagJoin: { table: string; entryColumn: string; tagColumn: string } | null;
  /** True when every column the write recipe touches exists. */
  writeSupported: boolean;
  writeProblems: string[];
  modelVersion: number | null;
}

/** Columns the edit steps rely on (verified against Quicken 9.3.1, model 7). */
const WRITE_COLUMNS: Record<string, string[]> = {
  ZTRANSACTION: ["Z_PK", "Z_ENT", "Z_OPT", "ZNOTE", "ZMODIFICATIONTIMESTAMP", "ZUSERMODIFIEDTIMESTAMP"],
  ZCASHFLOWTRANSACTIONENTRY: ["Z_PK", "Z_OPT", "ZPARENT", "ZCATEGORYTAG", "ZMODIFICATIONTIMESTAMP"],
  ZTAG: ["Z_PK", "Z_ENT", "ZNAME", "ZPARENTCATEGORY", "ZTYPE"],
};

const READ_TABLES = ["ZTRANSACTION", "ZCASHFLOWTRANSACTIONENTRY", "ZTAG", "ZACCOUNT", "ZUSERPAYEE", "Z_PRIMARYKEY"];

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set(all<{ name: string }>(db, `SELECT name FROM pragma_table_info(?)`, table).map((r) => r.name));
}

export function loadSchema(db: DatabaseSync): Schema {
  const tables = new Set(
    all<{ name: string }>(db, `SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => r.name),
  );
  const missing = READ_TABLES.filter((t) => !tables.has(t));
  if (missing.length) {
    throw new Error(
      `This doesn't look like a Quicken for Mac data file (missing tables: ${missing.join(", ")}).`,
    );
  }

  const entities = new Map(
    all<{ Z_ENT: number; Z_NAME: string }>(db, `SELECT Z_ENT, Z_NAME FROM Z_PRIMARYKEY`).map((r) => [
      r.Z_NAME,
      r.Z_ENT,
    ]),
  );
  const need = (name: string): number => {
    const n = entities.get(name);
    if (n === undefined) throw new Error(`Unsupported Quicken data model: entity "${name}" not found.`);
    return n;
  };

  const ent = {
    cashFlowTransaction: need("CashFlowTransaction"),
    smartCashFlowTransaction: entities.get("SmartCashFlowTransaction") ?? null,
    categoryTag: need("CategoryTag"),
    userTag: entities.get("UserTag") ?? null,
  };

  // Many-to-many join table is named Z_<entryEnt>USERTAGS by Core Data.
  let userTagJoin: Schema["userTagJoin"] = null;
  const entryEnt = entities.get("CashFlowTransactionEntry");
  if (entryEnt !== undefined && ent.userTag !== null) {
    const table = `Z_${entryEnt}USERTAGS`;
    if (tables.has(table)) {
      const cols = columns(db, table);
      const entryColumn = `Z_${entryEnt}CASHFLOWTRANSACTIONENTRIES`;
      const tagColumn = `Z_${ent.userTag}USERTAGS`;
      if (cols.has(entryColumn) && cols.has(tagColumn)) userTagJoin = { table, entryColumn, tagColumn };
    }
  }

  const writeProblems: string[] = [];
  for (const [table, cols] of Object.entries(WRITE_COLUMNS)) {
    const have = columns(db, table);
    for (const c of cols) if (!have.has(c)) writeProblems.push(`${table}.${c}`);
  }

  let modelVersion: number | null = null;
  try {
    modelVersion = all<{ Z_VERSION: number }>(db, `SELECT Z_VERSION FROM Z_METADATA LIMIT 1`)[0]?.Z_VERSION ?? null;
  } catch {
    // Z_METADATA is optional for our purposes.
  }

  return {
    ent,
    userTagJoin,
    writeSupported: writeProblems.length === 0,
    writeProblems: writeProblems.map((p) => `missing column ${p}`),
    modelVersion,
  };
}
