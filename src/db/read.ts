import type { DatabaseSync } from "node:sqlite";
import { all, coreDataToDate, coreDataToIso, dateEndToCoreData, dateToCoreData, get, roundCents } from "./coredata.js";
import type { Schema } from "./schema.js";

// ---------------------------------------------------------------------------
// Categories and tags
// ---------------------------------------------------------------------------

export type CategoryKind = "expense" | "income" | "transfer" | "uncategorized" | "investment" | "other";

export interface Category {
  id: number;
  name: string;
  path: string; // "Food & Dining:Coffee Shops"
  parentId: number | null;
  kind: CategoryKind;
  hidden: boolean;
}

export interface UserTag {
  id: number;
  name: string;
}

export interface TagIndex {
  categories: Map<number, Category>;
  userTags: Map<number, UserTag>;
}

export function loadTags(db: DatabaseSync, schema: Schema): TagIndex {
  const rows = all<{
    Z_PK: number;
    Z_ENT: number;
    ZNAME: string | null;
    ZINTERNALNAME: string | null;
    ZTYPE: number | null;
    ZPARENTCATEGORY: number | null;
    ZHIDDEN: number | null;
  }>(db, `SELECT Z_PK, Z_ENT, ZNAME, ZINTERNALNAME, ZTYPE, ZPARENTCATEGORY, ZHIDDEN FROM ZTAG`);

  const byId = new Map(rows.map((r) => [r.Z_PK, r]));
  const categories = new Map<number, Category>();
  const userTags = new Map<number, UserTag>();

  const rootOf = (id: number) => {
    let cur = byId.get(id);
    const seen = new Set<number>();
    while (cur?.ZPARENTCATEGORY && byId.has(cur.ZPARENTCATEGORY) && !seen.has(cur.Z_PK)) {
      seen.add(cur.Z_PK);
      cur = byId.get(cur.ZPARENTCATEGORY);
    }
    return cur;
  };
  const pathOf = (id: number): string => {
    const parts: string[] = [];
    let cur = byId.get(id);
    const seen = new Set<number>();
    while (cur && !seen.has(cur.Z_PK)) {
      seen.add(cur.Z_PK);
      parts.unshift(cur.ZNAME ?? "?");
      cur = cur.ZPARENTCATEGORY ? byId.get(cur.ZPARENTCATEGORY) : undefined;
    }
    return parts.join(":");
  };

  for (const r of rows) {
    if (r.Z_ENT === schema.ent.categoryTag) {
      const root = rootOf(r.Z_PK);
      let kind: CategoryKind = "other";
      if (root?.ZTYPE === 1) kind = "expense";
      else if (root?.ZTYPE === 2) kind = "income";
      else if (root?.ZINTERNALNAME === "Transfer") kind = "transfer";
      else if (root?.ZINTERNALNAME === "Uncategorized") kind = "uncategorized";
      else if (root?.ZINTERNALNAME === "Investments") kind = "investment";
      categories.set(r.Z_PK, {
        id: r.Z_PK,
        name: r.ZNAME ?? "",
        path: pathOf(r.Z_PK),
        parentId: r.ZPARENTCATEGORY,
        kind,
        hidden: !!r.ZHIDDEN,
      });
    } else if (schema.ent.userTag !== null && r.Z_ENT === schema.ent.userTag) {
      userTags.set(r.Z_PK, { id: r.Z_PK, name: r.ZNAME ?? "" });
    }
  }
  return { categories, userTags };
}

/** Categories whose path equals `query` or sits under it (case-insensitive). Falls back to leaf-name match. */
export function matchCategories(tags: TagIndex, query: string): Category[] {
  const q = query.trim().toLowerCase();
  const list = [...tags.categories.values()];
  const byPath = list.filter((c) => {
    const p = c.path.toLowerCase();
    return p === q || p.startsWith(q + ":");
  });
  if (byPath.length) return byPath;
  const leaf = list.filter((c) => c.name.toLowerCase() === q);
  // Include children of a leaf-name match too ("Groceries" → "Food & Dining:Groceries" and below).
  return list.filter((c) => leaf.some((l) => c.path === l.path || c.path.startsWith(l.path + ":")));
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

const INVESTMENT_TYPES = /BROKERAGE|RETIREMENT|401K|403B|IRA|INVEST/i;

export interface Account {
  id: number;
  name: string;
  type: string;
  active: boolean;
  closed: boolean;
  syncsWithCloud: boolean;
  /** Sum of register transactions. Not meaningful for investment accounts (holdings aren't included). */
  registerBalance: number | null;
}

export function listAccounts(db: DatabaseSync, schema: Schema, opts: { includeClosed?: boolean } = {}): Account[] {
  const rows = all<{
    Z_PK: number;
    ZNAME: string;
    ZTYPENAME: string | null;
    ZACTIVE: number | null;
    ZCLOSED: number | null;
    ZSYNCWITHCLOUD: number | null;
    balance: number | null;
  }>(
    db,
    `SELECT a.Z_PK, a.ZNAME, a.ZTYPENAME, a.ZACTIVE, a.ZCLOSED, a.ZSYNCWITHCLOUD,
            (SELECT sum(t.ZAMOUNT) FROM ZTRANSACTION t WHERE t.ZACCOUNT = a.Z_PK AND t.Z_ENT = ?) AS balance
       FROM ZACCOUNT a
      ORDER BY a.ZTYPENAME, a.ZNAME`,
    schema.ent.cashFlowTransaction,
  );
  return rows
    .filter((r) => opts.includeClosed || !r.ZCLOSED)
    .map((r) => {
      const type = r.ZTYPENAME ?? "UNKNOWN";
      return {
        id: r.Z_PK,
        name: r.ZNAME,
        type,
        active: !!r.ZACTIVE,
        closed: !!r.ZCLOSED,
        syncsWithCloud: !!r.ZSYNCWITHCLOUD,
        registerBalance: INVESTMENT_TYPES.test(type) ? null : roundCents(r.balance ?? 0),
      };
    });
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

export interface Split {
  id: number;
  amount: number;
  categoryId: number | null;
  category: string | null;
  categoryKind: CategoryKind | null;
  memo: string | null;
  tags: string[];
}

export interface Transaction {
  id: number;
  date: string | null;
  accountId: number | null;
  account: string | null;
  payee: string | null;
  amount: number;
  memo: string | null;
  checkNumber: string | null;
  cleared: "uncleared" | "cleared" | "reconciled" | null;
  syncedToCloud: boolean;
  splits: Split[];
  /** Convenience: the single category, or "Split" when there are several. */
  category: string | null;
}

export interface TransactionFilter {
  text?: string; // payee or memo contains
  payee?: string;
  memo?: string;
  account?: string | number;
  category?: string; // path or name; includes subcategories
  uncategorizedOnly?: boolean;
  tag?: string;
  from?: string; // YYYY-MM-DD inclusive
  to?: string; // YYYY-MM-DD inclusive
  minAmount?: number;
  maxAmount?: number;
  ids?: number[];
  limit?: number;
  offset?: number;
}

const CLEARED = { 0: "uncleared", 1: "cleared", 2: "reconciled" } as const;

function like(s: string) {
  return `%${s.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
}

function buildWhere(schema: Schema, tags: TagIndex, f: TransactionFilter) {
  const where: string[] = [`t.Z_ENT = ?`];
  const params: unknown[] = [schema.ent.cashFlowTransaction];

  if (f.ids?.length) {
    where.push(`t.Z_PK IN (${f.ids.map(() => "?").join(",")})`);
    params.push(...f.ids);
  }
  if (f.text) {
    where.push(`(p.ZNAME LIKE ? ESCAPE '\\' OR t.ZNOTE LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM ZCASHFLOWTRANSACTIONENTRY e WHERE e.ZPARENT = t.Z_PK AND e.ZNOTE LIKE ? ESCAPE '\\'))`);
    params.push(like(f.text), like(f.text), like(f.text));
  }
  if (f.payee) {
    where.push(`p.ZNAME LIKE ? ESCAPE '\\'`);
    params.push(like(f.payee));
  }
  if (f.memo) {
    where.push(`t.ZNOTE LIKE ? ESCAPE '\\'`);
    params.push(like(f.memo));
  }
  if (f.account !== undefined) {
    if (typeof f.account === "number") {
      where.push(`t.ZACCOUNT = ?`);
      params.push(f.account);
    } else {
      where.push(`a.ZNAME LIKE ? ESCAPE '\\'`);
      params.push(like(f.account));
    }
  }
  if (f.category) {
    const ids = matchCategories(tags, f.category).map((c) => c.id);
    if (!ids.length) throw new Error(`No category matches "${f.category}". Use list_categories to see the names.`);
    where.push(
      `EXISTS (SELECT 1 FROM ZCASHFLOWTRANSACTIONENTRY e WHERE e.ZPARENT = t.Z_PK AND e.ZCATEGORYTAG IN (${ids.map(() => "?").join(",")}))`,
    );
    params.push(...ids);
  }
  if (f.uncategorizedOnly) {
    const ids = [...tags.categories.values()].filter((c) => c.kind === "uncategorized").map((c) => c.id);
    where.push(
      `EXISTS (SELECT 1 FROM ZCASHFLOWTRANSACTIONENTRY e WHERE e.ZPARENT = t.Z_PK AND (e.ZCATEGORYTAG IS NULL${ids.length ? ` OR e.ZCATEGORYTAG IN (${ids.join(",")})` : ""}) AND (e.ZTRANSFER IS NULL OR e.ZTRANSFER = ''))`,
    );
  }
  if (f.tag) {
    if (!schema.userTagJoin) throw new Error("This Quicken file has no tag table.");
    const tagIds = [...tags.userTags.values()].filter((t) => t.name.toLowerCase() === f.tag!.toLowerCase()).map((t) => t.id);
    if (!tagIds.length) throw new Error(`No tag named "${f.tag}".`);
    const j = schema.userTagJoin;
    where.push(
      `EXISTS (SELECT 1 FROM ZCASHFLOWTRANSACTIONENTRY e JOIN ${j.table} j ON j.${j.entryColumn} = e.Z_PK WHERE e.ZPARENT = t.Z_PK AND j.${j.tagColumn} IN (${tagIds.join(",")}))`,
    );
  }
  if (f.from) {
    where.push(`t.ZENTEREDDATE >= ?`);
    params.push(dateToCoreData(f.from));
  }
  if (f.to) {
    where.push(`t.ZENTEREDDATE < ?`);
    params.push(dateEndToCoreData(f.to));
  }
  if (f.minAmount !== undefined) {
    where.push(`t.ZAMOUNT >= ?`);
    params.push(f.minAmount);
  }
  if (f.maxAmount !== undefined) {
    where.push(`t.ZAMOUNT <= ?`);
    params.push(f.maxAmount);
  }
  return { where: where.join(" AND "), params };
}

const TXN_FROM = `
  FROM ZTRANSACTION t
  LEFT JOIN ZACCOUNT a ON a.Z_PK = t.ZACCOUNT
  LEFT JOIN ZUSERPAYEE p ON p.Z_PK = t.ZUSERPAYEE`;

export function searchTransactions(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  f: TransactionFilter,
): { total: number; transactions: Transaction[] } {
  const { where, params } = buildWhere(schema, tags, f);
  const total = get<{ n: number }>(db, `SELECT count(*) AS n ${TXN_FROM} WHERE ${where}`, ...params)?.n ?? 0;
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 1000);
  const rows = all<{
    Z_PK: number;
    ZENTEREDDATE: number | null;
    ZACCOUNT: number | null;
    account: string | null;
    payee: string | null;
    ZAMOUNT: number | null;
    ZNOTE: string | null;
    ZCHECKNUMBER: string | null;
    ZRECONCILESTATUS: number | null;
    ZSYNCID: string | null;
  }>(
    db,
    `SELECT t.Z_PK, t.ZENTEREDDATE, t.ZACCOUNT, a.ZNAME AS account, p.ZNAME AS payee, t.ZAMOUNT,
            t.ZNOTE, t.ZCHECKNUMBER, t.ZRECONCILESTATUS, t.ZSYNCID
     ${TXN_FROM}
     WHERE ${where}
     ORDER BY t.ZENTEREDDATE DESC, t.Z_PK DESC
     LIMIT ? OFFSET ?`,
    ...params,
    limit,
    f.offset ?? 0,
  );

  const splits = loadSplits(db, schema, tags, rows.map((r) => r.Z_PK));
  const transactions = rows.map((r): Transaction => {
    const s = splits.get(r.Z_PK) ?? [];
    return {
      id: r.Z_PK,
      date: coreDataToDate(r.ZENTEREDDATE),
      accountId: r.ZACCOUNT,
      account: r.account,
      payee: r.payee,
      amount: roundCents(r.ZAMOUNT ?? 0),
      memo: r.ZNOTE,
      checkNumber: r.ZCHECKNUMBER,
      cleared: r.ZRECONCILESTATUS === null ? null : (CLEARED[r.ZRECONCILESTATUS as 0 | 1 | 2] ?? null),
      syncedToCloud: r.ZSYNCID !== null,
      splits: s,
      category: s.length === 1 ? s[0]!.category : s.length > 1 ? "Split" : null,
    };
  });
  return { total, transactions };
}

function loadSplits(db: DatabaseSync, schema: Schema, tags: TagIndex, txnIds: number[]): Map<number, Split[]> {
  const out = new Map<number, Split[]>();
  if (!txnIds.length) return out;
  const marks = txnIds.map(() => "?").join(",");
  const rows = all<{ Z_PK: number; ZPARENT: number; ZAMOUNT: number | null; ZCATEGORYTAG: number | null; ZNOTE: string | null }>(
    db,
    `SELECT Z_PK, ZPARENT, ZAMOUNT, ZCATEGORYTAG, ZNOTE FROM ZCASHFLOWTRANSACTIONENTRY
      WHERE ZPARENT IN (${marks}) ORDER BY ZPARENT, ZSEQUENCENUMBER, Z_PK`,
    ...txnIds,
  );
  const tagNames = new Map<number, string[]>();
  if (schema.userTagJoin && rows.length) {
    const j = schema.userTagJoin;
    const entryMarks = rows.map(() => "?").join(",");
    for (const r of all<{ entry: number; tag: number }>(
      db,
      `SELECT ${j.entryColumn} AS entry, ${j.tagColumn} AS tag FROM ${j.table} WHERE ${j.entryColumn} IN (${entryMarks})`,
      ...rows.map((r) => r.Z_PK),
    )) {
      const name = tags.userTags.get(r.tag)?.name;
      if (name) tagNames.set(r.entry, [...(tagNames.get(r.entry) ?? []), name]);
    }
  }
  for (const r of rows) {
    const cat = r.ZCATEGORYTAG !== null ? tags.categories.get(r.ZCATEGORYTAG) : undefined;
    const split: Split = {
      id: r.Z_PK,
      amount: roundCents(r.ZAMOUNT ?? 0),
      categoryId: r.ZCATEGORYTAG,
      category: cat?.path ?? null,
      categoryKind: cat?.kind ?? null,
      memo: r.ZNOTE,
      tags: tagNames.get(r.Z_PK) ?? [],
    };
    out.set(r.ZPARENT, [...(out.get(r.ZPARENT) ?? []), split]);
  }
  return out;
}

export function getTransaction(db: DatabaseSync, schema: Schema, tags: TagIndex, id: number): Transaction | null {
  return searchTransactions(db, schema, tags, { ids: [id], limit: 1 }).transactions[0] ?? null;
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

interface SplitFact {
  date: string;
  month: string;
  amount: number;
  category: Category | undefined;
  payee: string | null;
  account: string | null;
}

/** All split lines of register transactions in a date range, with their category resolved. */
function splitFacts(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  range: { from?: string; to?: string; account?: string },
): SplitFact[] {
  const where = [`t.Z_ENT = ?`];
  const params: unknown[] = [schema.ent.cashFlowTransaction];
  if (range.from) {
    where.push(`t.ZENTEREDDATE >= ?`);
    params.push(dateToCoreData(range.from));
  }
  if (range.to) {
    where.push(`t.ZENTEREDDATE < ?`);
    params.push(dateEndToCoreData(range.to));
  }
  if (range.account) {
    where.push(`a.ZNAME LIKE ? ESCAPE '\\'`);
    params.push(like(range.account));
  }
  return all<{ d: number; amount: number | null; cat: number | null; payee: string | null; account: string | null }>(
    db,
    `SELECT t.ZENTEREDDATE AS d, e.ZAMOUNT AS amount, e.ZCATEGORYTAG AS cat, p.ZNAME AS payee, a.ZNAME AS account
       FROM ZCASHFLOWTRANSACTIONENTRY e
       JOIN ZTRANSACTION t ON t.Z_PK = e.ZPARENT
       LEFT JOIN ZACCOUNT a ON a.Z_PK = t.ZACCOUNT
       LEFT JOIN ZUSERPAYEE p ON p.Z_PK = t.ZUSERPAYEE
      WHERE ${where.join(" AND ")}`,
    ...params,
  ).map((r) => {
    const date = coreDataToDate(r.d) ?? "";
    return {
      date,
      month: date.slice(0, 7),
      amount: r.amount ?? 0,
      category: r.cat !== null ? tags.categories.get(r.cat) : undefined,
      payee: r.payee,
      account: r.account,
    };
  });
}

/** Income/expense classification used by every report. Transfers and investment moves are left out. */
function flow(f: SplitFact): "income" | "expense" | null {
  const kind = f.category?.kind ?? "uncategorized";
  if (kind === "income") return "income";
  if (kind === "expense") return "expense";
  if (kind === "uncategorized") return f.amount >= 0 ? "income" : "expense";
  return null;
}

export function spendingByCategory(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  opts: { from?: string; to?: string; account?: string; level?: "top" | "full"; includeIncome?: boolean },
) {
  const facts = splitFacts(db, schema, tags, opts);
  const groups = new Map<string, { category: string; kind: "income" | "expense"; total: number; count: number }>();
  for (const f of facts) {
    const k = flow(f);
    if (!k || (k === "income" && !opts.includeIncome)) continue;
    const path = f.category?.path ?? "Uncategorized";
    const name = opts.level === "full" ? path : path.split(":")[0]!;
    const key = `${k}|${name}`;
    const g = groups.get(key) ?? { category: name, kind: k, total: 0, count: 0 };
    g.total += f.amount;
    g.count += 1;
    groups.set(key, g);
  }
  const rows = [...groups.values()]
    .map((g) => ({ ...g, total: roundCents(g.total) }))
    .sort((a, b) => (a.kind === b.kind ? Math.abs(b.total) - Math.abs(a.total) : a.kind === "expense" ? -1 : 1));
  const totalExpenses = roundCents(rows.filter((r) => r.kind === "expense").reduce((s, r) => s + r.total, 0));
  const totalIncome = roundCents(rows.filter((r) => r.kind === "income").reduce((s, r) => s + r.total, 0));
  return {
    from: opts.from ?? null,
    to: opts.to ?? null,
    note: "Amounts are signed: spending is negative. Transfers between accounts and investment activity are excluded.",
    totalExpenses,
    ...(opts.includeIncome ? { totalIncome, net: roundCents(totalIncome + totalExpenses) } : {}),
    categories: rows,
  };
}

export function cashFlowByMonth(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  opts: { from?: string; to?: string; account?: string },
) {
  const months = new Map<string, { month: string; income: number; expenses: number }>();
  for (const f of splitFacts(db, schema, tags, opts)) {
    const k = flow(f);
    if (!k) continue;
    const m = months.get(f.month) ?? { month: f.month, income: 0, expenses: 0 };
    if (k === "income") m.income += f.amount;
    else m.expenses += f.amount;
    months.set(f.month, m);
  }
  const rows = [...months.values()]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((m) => ({
      month: m.month,
      income: roundCents(m.income),
      expenses: roundCents(m.expenses),
      net: roundCents(m.income + m.expenses),
    }));
  return {
    note: "Expenses are negative. Transfers between accounts and investment activity are excluded.",
    months: rows,
    totals: {
      income: roundCents(rows.reduce((s, r) => s + r.income, 0)),
      expenses: roundCents(rows.reduce((s, r) => s + r.expenses, 0)),
      net: roundCents(rows.reduce((s, r) => s + r.net, 0)),
    },
  };
}

export function topPayees(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  opts: { from?: string; to?: string; account?: string; limit?: number; category?: string },
) {
  const allowed = opts.category ? new Set(matchCategories(tags, opts.category).map((c) => c.id)) : null;
  if (allowed && !allowed.size) throw new Error(`No category matches "${opts.category}".`);
  const payees = new Map<string, { payee: string; total: number; count: number }>();
  for (const f of splitFacts(db, schema, tags, opts)) {
    if (flow(f) !== "expense") continue;
    if (allowed && (!f.category || !allowed.has(f.category.id))) continue;
    const name = f.payee ?? "(no payee)";
    const p = payees.get(name) ?? { payee: name, total: 0, count: 0 };
    p.total += f.amount;
    p.count += 1;
    payees.set(name, p);
  }
  return {
    note: "Spending only (negative amounts). Transfers excluded.",
    payees: [...payees.values()]
      .map((p) => ({ ...p, total: roundCents(p.total) }))
      .sort((a, b) => a.total - b.total)
      .slice(0, opts.limit ?? 20),
  };
}

// ---------------------------------------------------------------------------
// File info
// ---------------------------------------------------------------------------

export function fileInfo(db: DatabaseSync, schema: Schema) {
  const props = new Map(
    all<{ ZNAME: string; ZSTRINGVALUE: string | null; ZDATEVALUE: number | null; ZINTVALUE: number | null }>(
      db,
      `SELECT ZNAME, ZSTRINGVALUE, ZDATEVALUE, ZINTVALUE FROM ZDOCUMENTPROPERTY
        WHERE ZNAME IN ('QCSDataSetName','lastSuccessfulCloudSyncTimestamp','QCSDataSetId')`,
    ).map((r) => [r.ZNAME, r]),
  );
  const counts = get<{ txns: number; accounts: number; first: number | null; last: number | null }>(
    db,
    `SELECT (SELECT count(*) FROM ZTRANSACTION WHERE Z_ENT = ?) AS txns,
            (SELECT count(*) FROM ZACCOUNT) AS accounts,
            (SELECT min(ZENTEREDDATE) FROM ZTRANSACTION WHERE Z_ENT = ?) AS first,
            (SELECT max(ZENTEREDDATE) FROM ZTRANSACTION WHERE Z_ENT = ?) AS last`,
    schema.ent.cashFlowTransaction,
    schema.ent.cashFlowTransaction,
    schema.ent.cashFlowTransaction,
  );
  return {
    transactions: counts?.txns ?? 0,
    accounts: counts?.accounts ?? 0,
    firstTransaction: coreDataToDate(counts?.first),
    lastTransaction: coreDataToDate(counts?.last),
    cloudSync: props.has("QCSDataSetId")
      ? {
          dataset: props.get("QCSDataSetName")?.ZSTRINGVALUE ?? null,
          lastSuccessfulSync: coreDataToIso(props.get("lastSuccessfulCloudSyncTimestamp")?.ZDATEVALUE),
        }
      : null,
    modelVersion: schema.modelVersion,
    editingSupported: schema.writeSupported,
    editingProblems: schema.writeProblems,
  };
}

// ---------------------------------------------------------------------------
// Ad-hoc read-only SQL
// ---------------------------------------------------------------------------

export function runReadOnlyQuery(db: DatabaseSync, sql: string, maxRows = 500) {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (!/^(select|with)\b/i.test(trimmed) || trimmed.includes(";")) {
    throw new Error("Only a single SELECT (or WITH ... SELECT) statement is allowed.");
  }
  const stmt = db.prepare(trimmed);
  const rows: unknown[] = [];
  for (const row of stmt.iterate()) {
    rows.push(row);
    if (rows.length >= maxRows) break;
  }
  return {
    rows,
    truncated: rows.length >= maxRows,
    hint: "Dates are Core Data seconds; date(x + 978307200, 'unixepoch') converts them. Amounts: spending is negative.",
  };
}
