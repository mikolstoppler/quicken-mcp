import "../src/warnings.js";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeFixture } from "./fixture.js";
import { dateToCoreData, openDatabase } from "../src/db/coredata.js";
import { loadSchema } from "../src/db/schema.js";
import { cashFlowByMonth, loadTags, searchTransactions, spendingByCategory, topPayees } from "../src/db/read.js";
import { applyPlan, planMemo, planRecategorize, planUndo, QuickenOpenError } from "../src/db/write.js";
import { readChanges } from "../src/storage.js";
import type { OpenState } from "../src/quicken/process.js";

let bundle: string;
const closed = async (): Promise<OpenState> => ({ running: [], holder: null, fileInUse: false, canQuit: false, message: "closed" });

before(() => {
  const f = makeFixture();
  bundle = f.bundle;
  process.env.QUICKEN_MCP_DATA_DIR = f.dataDir;
});

function ctx() {
  const db = openDatabase(bundle);
  const schema = loadSchema(db);
  return { db, schema, tags: loadTags(db, schema) };
}

function raw(sql: string, ...p: unknown[]) {
  const db = new DatabaseSync(join(bundle, "data"), { readOnly: true });
  try {
    return db.prepare(sql).get(...(p as never[])) as Record<string, number | string | null>;
  } finally {
    db.close();
  }
}

test("schema: entity numbers and tag join are discovered, editing supported", () => {
  const { db, schema } = ctx();
  assert.equal(schema.ent.cashFlowTransaction, 80);
  assert.equal(schema.ent.categoryTag, 76);
  assert.deepEqual(schema.userTagJoin, { table: "Z_16USERTAGS", entryColumn: "Z_16CASHFLOWTRANSACTIONENTRIES", tagColumn: "Z_77USERTAGS" });
  assert.equal(schema.writeSupported, true);
  db.close();
});

test("search: register transactions only, newest first, with categories, tags and dates", () => {
  const { db, schema, tags } = ctx();
  const all = searchTransactions(db, schema, tags, {});
  assert.equal(all.total, 6, "scheduled transaction excluded");
  assert.equal(all.transactions[0]!.date, "2026-04-20");
  const sb = searchTransactions(db, schema, tags, { payee: "starbucks" });
  assert.equal(sb.total, 2);
  assert.deepEqual(sb.transactions.find((t) => t.id === 4)!.splits[0]!.tags, ["Vacation"]);
  assert.equal(searchTransactions(db, schema, tags, { category: "Food & Dining" }).total, 3);
  assert.equal(searchTransactions(db, schema, tags, { category: "Groceries" }).total, 2);
  assert.equal(searchTransactions(db, schema, tags, { uncategorizedOnly: true }).total, 1);
  assert.equal(searchTransactions(db, schema, tags, { from: "2026-03-10", to: "2026-03-15" }).total, 2, "inclusive range");
  assert.equal(searchTransactions(db, schema, tags, { tag: "vacation" }).total, 1);
  assert.equal(searchTransactions(db, schema, tags, { ids: [6] }).transactions[0]!.category, "Split");
  db.close();
});

test("reports: transfers excluded, uncategorized counted, splits by line", () => {
  const { db, schema, tags } = ctx();
  const s = spendingByCategory(db, schema, tags, { includeIncome: true });
  const by = Object.fromEntries(s.categories.map((c) => [c.category, c.total]));
  assert.equal(by["Food & Dining"], -170.6); // 84.10 + 6.50 + 80
  assert.equal(by["Shopping"], -40);
  assert.equal(by["Uncategorized"], -5.25);
  assert.equal(by["Transfer"], undefined);
  assert.equal(s.totalIncome, 2500);
  assert.equal(s.totalExpenses, -215.85);

  const m = cashFlowByMonth(db, schema, tags, {});
  assert.deepEqual(m.months.map((x) => x.month), ["2026-03", "2026-04"]);
  assert.equal(m.months[1]!.expenses, -126.5);

  const p = topPayees(db, schema, tags, {});
  assert.equal(p.payees[0]!.payee, "Whole Foods");
  db.close();
});

test("recategorize: preview changes nothing, apply follows the sync-safe steps", async () => {
  const before = raw(`SELECT e.Z_OPT eo, t.Z_OPT topt, e.ZMODIFICATIONTIMESTAMP emod, t.ZMODIFICATIONTIMESTAMP tmod FROM ZCASHFLOWTRANSACTIONENTRY e JOIN ZTRANSACTION t ON t.Z_PK = e.ZPARENT WHERE e.Z_PK = 1`);
  const c = ctx();
  const plan = planRecategorize(c.db, c.schema, c.tags, { transactionIds: [1], category: "Food & Dining:Coffee Shops" });
  c.db.close();
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.preview[0]!.to, "Food & Dining:Coffee Shops");
  assert.equal(raw(`SELECT ZCATEGORYTAG c FROM ZCASHFLOWTRANSACTIONENTRY WHERE Z_PK = 1`).c, 6, "preview did not write");

  const t0 = Date.now() / 1000 - 978307200 - 1;
  const res = await applyPlan(bundle, plan, { checkOpen: closed });
  assert.equal(res.applied, 1);

  const after = raw(`SELECT e.ZCATEGORYTAG cat, e.Z_OPT eo, t.Z_OPT topt, e.ZMODIFICATIONTIMESTAMP emod, t.ZMODIFICATIONTIMESTAMP tmod, t.ZUSERMODIFIEDTIMESTAMP umod FROM ZCASHFLOWTRANSACTIONENTRY e JOIN ZTRANSACTION t ON t.Z_PK = e.ZPARENT WHERE e.Z_PK = 1`);
  assert.equal(after.cat, 2);
  assert.equal(after.eo, (before.eo as number) + 1, "split Z_OPT bumped");
  assert.equal(after.topt, (before.topt as number) + 1, "transaction Z_OPT bumped");
  for (const k of ["emod", "tmod", "umod"] as const) assert.ok((after[k] as number) > t0, `${k} set to now`);
  assert.ok((after.emod as number) > (before.emod as number));
});

test("recategorize: transfers, investment targets and split lines without split_id are skipped", () => {
  const c = ctx();
  const p1 = planRecategorize(c.db, c.schema, c.tags, { transactionIds: [5, 6], category: "Shopping" });
  assert.equal(p1.changes.length, 0);
  assert.match(p1.skipped.find((s) => s.transactionId === 5)!.reason, /transfer/);
  assert.match(p1.skipped.find((s) => s.transactionId === 6)!.reason, /split_id/);
  const p2 = planRecategorize(c.db, c.schema, c.tags, { transactionIds: [6], category: "Shopping", splitId: 6 });
  assert.equal(p2.changes[0]!.pk, 6);
  assert.throws(() => planRecategorize(c.db, c.schema, c.tags, { transactionIds: [2], category: "Transfer" }), /transfer/);
  assert.throws(() => planRecategorize(c.db, c.schema, c.tags, { transactionIds: [2], category: "Nope" }), /No category/);
  c.db.close();
});

test("memo + stale preview + undo", async () => {
  let c = ctx();
  const plan = planMemo(c.db, c.schema, c.tags, { transactionIds: [2], memo: "MCP note", mode: "append" });
  c.db.close();
  assert.equal(plan.changes[0]!.after, "weekly shop MCP note");
  await applyPlan(bundle, plan, { checkOpen: closed });
  assert.equal(raw(`SELECT ZNOTE n FROM ZTRANSACTION WHERE Z_PK = 2`).n, "weekly shop MCP note");

  // Applying the same plan again must fail: the row no longer holds the previewed value.
  await assert.rejects(applyPlan(bundle, plan, { checkOpen: closed }), /changed since the preview/);

  const rec = readChanges().at(-1)!;
  await applyPlan(bundle, planUndo(rec), { checkOpen: closed, undoOf: rec.id });
  assert.equal(raw(`SELECT ZNOTE n FROM ZTRANSACTION WHERE Z_PK = 2`).n, "weekly shop");
  assert.equal(readChanges().at(-1)!.undoOf, rec.id);
});

test("refuses to write while Quicken has the file open", async () => {
  const c = ctx();
  const plan = planMemo(c.db, c.schema, c.tags, { transactionIds: [3], memo: "x" });
  c.db.close();
  const open = async (): Promise<OpenState> => ({
    running: [{ pid: 1, user: "someone" }],
    holder: { pid: 1, user: "someone" },
    fileInUse: true,
    canQuit: false,
    message: "Quicken has this file open in another macOS account.",
  });
  await assert.rejects(applyPlan(bundle, plan, { checkOpen: open }), QuickenOpenError);
  assert.equal(raw(`SELECT ZNOTE n FROM ZTRANSACTION WHERE Z_PK = 3`).n, null);
});

test("dates: noon-UTC storage maps to the calendar day", () => {
  assert.equal(dateToCoreData("2026-11-27") + 43200, 817473600); // value seen in a real Quicken file
});
