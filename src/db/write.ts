import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { all, nowCoreData, openDatabase, resolveDataFile } from "./coredata.js";
import { getTransaction, matchCategories, type Category, type TagIndex } from "./read.js";
import type { Schema } from "./schema.js";
import { appendChange, backupDataFile, type ChangeRecord, type FieldChange } from "../storage.js";
import { openInQuicken, openState, quitQuicken, type OpenState } from "../quicken/process.js";

/**
 * HOW EDITS STAY IN SYNC WITH QUICKEN CLOUD
 *
 * Tested on Quicken 9.3.1 with sync on: when Quicken syncs, the cloud sends back recently
 * changed records and Quicken keeps whichever copy has the newer ZMODIFICATIONTIMESTAMP.
 * So every edit must, in one SQLite transaction while Quicken is closed:
 *   1. change the field,
 *   2. bump Z_OPT on every changed row (and on the parent transaction),
 *   3. set ZMODIFICATIONTIMESTAMP = now on those rows, and ZUSERMODIFIEDTIMESTAMP = now on the transaction.
 * Skip step 3 and sync silently reverts the edit. Done right, Quicken pushes it to the cloud.
 */

export interface Plan {
  summary: string;
  changes: FieldChange[];
  preview: Array<Record<string, unknown>>;
  skipped: Array<{ transactionId: number; reason: string }>;
}

export function resolveCategory(tags: TagIndex, input: string | number): Category {
  if (typeof input === "number" || /^\d+$/.test(String(input))) {
    const c = tags.categories.get(Number(input));
    if (!c) throw new Error(`No category with id ${input}.`);
    return c;
  }
  const q = String(input).trim().toLowerCase();
  const all = [...tags.categories.values()];
  const exact = all.filter((c) => c.path.toLowerCase() === q);
  const matches = exact.length ? exact : all.filter((c) => c.name.toLowerCase() === q);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`"${input}" is ambiguous: ${matches.map((c) => c.path).join(", ")}. Use the full path.`);
  }
  const near = matchCategories(tags, q.split(":")[0]!).slice(0, 8).map((c) => c.path);
  throw new Error(
    `No category "${input}".${near.length ? ` Did you mean: ${near.join(", ")}?` : " Use list_categories to see the names."} New categories must be created in Quicken.`,
  );
}

export function planRecategorize(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  args: { transactionIds: number[]; category: string | number; splitId?: number },
): Plan {
  const target = resolveCategory(tags, args.category);
  if (target.kind === "transfer" || target.kind === "investment") {
    throw new Error(`"${target.path}" is a transfer/investment category. Those can't be assigned with this tool.`);
  }
  const plan: Plan = { summary: `Recategorize to ${target.path}`, changes: [], preview: [], skipped: [] };

  for (const id of [...new Set(args.transactionIds)]) {
    const t = getTransaction(db, schema, tags, id);
    if (!t) {
      plan.skipped.push({ transactionId: id, reason: "not found (or not a register transaction)" });
      continue;
    }
    let split = t.splits[0];
    if (t.splits.length > 1) {
      split = args.splitId !== undefined ? t.splits.find((s) => s.id === args.splitId) : undefined;
      if (!split) {
        plan.skipped.push({
          transactionId: id,
          reason: `split transaction with ${t.splits.length} lines; pass split_id (one of ${t.splits.map((s) => s.id).join(", ")})`,
        });
        continue;
      }
    }
    if (!split) {
      plan.skipped.push({ transactionId: id, reason: "transaction has no category line" });
      continue;
    }
    if (split.categoryKind === "transfer" || split.categoryKind === "investment") {
      plan.skipped.push({ transactionId: id, reason: `it's a ${split.categoryKind} (${split.category}); change it in Quicken` });
      continue;
    }
    if (split.categoryId === target.id) {
      plan.skipped.push({ transactionId: id, reason: `already ${target.path}` });
      continue;
    }
    plan.changes.push({
      table: "ZCASHFLOWTRANSACTIONENTRY",
      pk: split.id,
      column: "ZCATEGORYTAG",
      before: split.categoryId,
      after: target.id,
      transactionId: id,
    });
    plan.preview.push({
      transactionId: id,
      date: t.date,
      account: t.account,
      payee: t.payee,
      amount: split.amount,
      from: split.category ?? "(none)",
      to: target.path,
    });
  }
  return plan;
}

export function planMemo(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  args: { transactionIds: number[]; memo: string; mode?: "replace" | "append" },
): Plan {
  const plan: Plan = { summary: `Set memo`, changes: [], preview: [], skipped: [] };
  for (const id of [...new Set(args.transactionIds)]) {
    const t = getTransaction(db, schema, tags, id);
    if (!t) {
      plan.skipped.push({ transactionId: id, reason: "not found (or not a register transaction)" });
      continue;
    }
    const before = t.memo ?? null;
    const raw = args.mode === "append" && before ? `${before} ${args.memo}` : args.memo;
    const after = raw.trim() === "" ? null : raw;
    if (after === before) {
      plan.skipped.push({ transactionId: id, reason: "memo already matches" });
      continue;
    }
    plan.changes.push({ table: "ZTRANSACTION", pk: id, column: "ZNOTE", before, after, transactionId: id });
    plan.preview.push({ transactionId: id, date: t.date, payee: t.payee, amount: t.amount, from: before, to: after });
  }
  return plan;
}

/** The reverse of a logged change set. Applied with the same steps, so the undo syncs too. */
export function planUndo(rec: ChangeRecord): Plan {
  return {
    summary: `Undo: ${rec.summary}`,
    changes: rec.changes.map((c) => ({ ...c, before: c.after, after: c.before })).reverse(),
    preview: rec.changes.map((c) => ({ transactionId: c.transactionId, field: c.column, restore: c.before })),
    skipped: [],
  };
}

export interface ApplyOptions {
  /** Ask Quicken to quit (normally) if it has the file open. Only works for the same macOS user. */
  quitQuicken?: boolean;
  /** Reopen the file in Quicken afterwards if this call quit it. */
  reopen?: boolean;
  /** For tests: replaces the "is Quicken open?" check. */
  checkOpen?: (bundle: string) => Promise<OpenState>;
  undoOf?: string;
}

export interface ApplyResult {
  applied: number;
  changeId: string;
  backup: string;
  quitQuicken: boolean;
  reopenedQuicken: boolean;
}

export async function applyPlan(filePath: string, plan: Plan, opts: ApplyOptions = {}): Promise<ApplyResult> {
  if (!plan.changes.length) throw new Error("Nothing to change.");
  const { bundle, dataFile } = resolveDataFile(filePath);

  // 1. Quicken must not have the file open: it keeps the data in memory and would overwrite us.
  const state = await (opts.checkOpen ?? openState)(bundle);
  let quit = false;
  if (state.fileInUse) {
    if (!opts.quitQuicken || !state.canQuit || !state.holder) {
      throw new QuickenOpenError(state);
    }
    await quitQuicken(state.holder);
    quit = true;
  }

  // 2. Back up first.
  const backup = backupDataFile(bundle, dataFile);

  // 3. Apply all changes in one transaction, checking each row still holds the previewed value.
  const db = openDatabase(dataFile, { write: true });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = nowCoreData();
      const touchedRows = new Map<string, { table: string; pk: number }>();
      const touchedTxns = new Set<number>();

      for (const c of plan.changes) {
        const res = db
          .prepare(`UPDATE ${c.table} SET ${c.column} = ? WHERE Z_PK = ? AND ${c.column} IS ?`)
          .run(c.after as never, c.pk, c.before as never);
        if (Number(res.changes) !== 1) {
          throw new Error(
            `Transaction ${c.transactionId} changed since the preview (or no longer exists). Nothing was saved; preview again.`,
          );
        }
        touchedRows.set(`${c.table}:${c.pk}`, { table: c.table, pk: c.pk });
        touchedTxns.add(c.transactionId);
      }
      for (const id of touchedTxns) touchedRows.set(`ZTRANSACTION:${id}`, { table: "ZTRANSACTION", pk: id });

      for (const { table, pk } of touchedRows.values()) {
        db.prepare(`UPDATE ${table} SET Z_OPT = coalesce(Z_OPT, 0) + 1, ZMODIFICATIONTIMESTAMP = ? WHERE Z_PK = ?`).run(now, pk);
      }
      for (const id of touchedTxns) {
        db.prepare(`UPDATE ZTRANSACTION SET ZUSERMODIFIEDTIMESTAMP = ? WHERE Z_PK = ?`).run(now, id);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    const check = all<{ quick_check: string }>(db, "PRAGMA quick_check");
    if (check[0]?.quick_check !== "ok") {
      throw new Error(`Database check failed after the edit (${JSON.stringify(check)}). Restore from backup: ${backup}`);
    }
  } finally {
    db.close();
  }

  // 4. Log for list_changes / undo.
  const changeId = randomUUID().slice(0, 8);
  appendChange({
    id: changeId,
    at: new Date().toISOString(),
    file: bundle,
    summary: plan.summary,
    backup,
    changes: plan.changes,
    ...(opts.undoOf ? { undoOf: opts.undoOf } : {}),
  });

  // 5. Reopen Quicken if we closed it; it will push the edits to Quicken Cloud on its next sync.
  let reopened = false;
  if (quit && opts.reopen !== false) {
    await openInQuicken(bundle);
    reopened = true;
  }
  return { applied: plan.changes.length, changeId, backup, quitQuicken: quit, reopenedQuicken: reopened };
}

export class QuickenOpenError extends Error {
  constructor(public state: OpenState) {
    super(
      state.canQuit
        ? `${state.message} Call again with quit_quicken: true to have it quit Quicken normally (it saves first), apply the change, and reopen it.`
        : state.message,
    );
  }
}
