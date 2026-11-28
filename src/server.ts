import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, resolveDataFile } from "./db/coredata.js";
import { loadSchema, type Schema } from "./db/schema.js";
import {
  cashFlowByMonth,
  fileInfo,
  getTransaction,
  listAccounts,
  loadTags,
  runReadOnlyQuery,
  searchTransactions,
  spendingByCategory,
  topPayees,
  type TagIndex,
  type TransactionFilter,
} from "./db/read.js";
import { applyPlan, planMemo, planRecategorize, planUndo, QuickenOpenError, type Plan } from "./db/write.js";
import { openState } from "./quicken/process.js";
import { readChanges } from "./storage.js";
import { checkForUpdate } from "./update.js";
import { packageVersion, resolveQuickenFile, type Config } from "./config.js";

interface Ctx {
  db: DatabaseSync;
  schema: Schema;
  tags: TagIndex;
  file: string;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(e: unknown): ToolResult {
  return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

const filterShape = {
  text: z.string().optional().describe("Matches payee or memo (contains, case-insensitive)"),
  payee: z.string().optional().describe("Payee contains"),
  memo: z.string().optional().describe("Memo contains"),
  account: z.string().optional().describe("Account name contains"),
  category: z.string().optional().describe('Category path or name, e.g. "Food & Dining" or "Groceries". Includes subcategories.'),
  uncategorized_only: z.boolean().optional().describe("Only transactions that are Uncategorized"),
  tag: z.string().optional().describe("Tag name"),
  from: date.optional().describe("Start date, inclusive"),
  to: date.optional().describe("End date, inclusive"),
  min_amount: z.number().optional().describe("Minimum signed amount (spending is negative)"),
  max_amount: z.number().optional().describe("Maximum signed amount (spending is negative)"),
};

type FilterArgs = { [K in keyof typeof filterShape]?: z.infer<(typeof filterShape)[K]> };

function toFilter(a: FilterArgs): TransactionFilter {
  return {
    text: a.text,
    payee: a.payee,
    memo: a.memo,
    account: a.account,
    category: a.category,
    uncategorizedOnly: a.uncategorized_only,
    tag: a.tag,
    from: a.from,
    to: a.to,
    minAmount: a.min_amount,
    maxAmount: a.max_amount,
  };
}

const writeShape = {
  confirm: z
    .boolean()
    .optional()
    .describe("false or omitted: return a preview only. true: apply the change. Always preview and show the user first."),
  quit_quicken: z
    .boolean()
    .optional()
    .describe("If Quicken has the file open, quit it normally (it saves first), apply, then reopen it. Ask the user before setting this."),
};

export function createServer(cfg: Config): McpServer {
  const server = new McpServer(
    { name: "quicken", version: packageVersion() },
    {
      instructions: [
        "Reads and edits a Quicken for Mac data file.",
        "Amounts are signed: spending/withdrawals are negative, income/deposits positive. Dates are YYYY-MM-DD.",
        "For totals use the report tools (spending_by_category, cash_flow_by_month, top_payees) instead of adding up search results.",
        "Edits: call the edit tool without confirm to get a preview, show it to the user, and only call again with confirm: true after they approve.",
        "Edits need Quicken to be closed. If a tool says Quicken has the file open, ask the user whether to quit it (quit_quicken: true) or to quit it themselves.",
        "Edits sync to Quicken Cloud normally the next time Quicken opens.",
      ].join("\n"),
    },
  );

  let cachedFile: string | null = null;
  async function withDb<T>(fn: (ctx: Ctx) => T | Promise<T>): Promise<T> {
    cachedFile ??= await resolveQuickenFile(cfg);
    const db = openDatabase(cachedFile);
    try {
      const schema = loadSchema(db);
      return await fn({ db, schema, tags: loadTags(db, schema), file: cachedFile });
    } finally {
      db.close();
    }
  }

  const read = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool(
    "quicken_status",
    {
      title: "Quicken file status",
      description:
        "Which Quicken file is in use, its size and date range, Quicken Cloud sync status, whether Quicken currently has it open, whether editing is supported, and whether a newer version of this tool is available.",
      inputSchema: {},
      annotations: read,
    },
    async () => {
      try {
        return ok(
          await withDb(async (c) => {
            const { bundle } = resolveDataFile(c.file);
            const [state, update] = await Promise.all([openState(bundle), cfg.checkUpdates ? checkForUpdate() : null]);
            return {
              file: bundle,
              ...fileInfo(c.db, c.schema),
              quicken: { message: state.message, fileOpenInQuicken: state.fileInUse },
              readOnlyMode: cfg.readOnly,
              toolVersion: packageVersion(),
              ...(update?.updateAvailable ? { update: { latest: update.latest, download: update.downloadUrl } } : {}),
            };
          }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description: "Accounts with type and register balance (sum of transactions; investment accounts show null because holdings aren't included).",
      inputSchema: { include_closed: z.boolean().optional() },
      annotations: read,
    },
    async (a) => {
      try {
        return ok(await withDb((c) => listAccounts(c.db, c.schema, { includeClosed: a.include_closed })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_categories",
    {
      title: "List categories",
      description: "All categories with full path (Parent:Child), kind (expense, income, transfer, ...) and id. Use these exact paths when recategorizing.",
      inputSchema: {
        kind: z.enum(["expense", "income", "transfer", "uncategorized", "investment", "other"]).optional(),
        include_hidden: z.boolean().optional(),
      },
      annotations: read,
    },
    async (a) => {
      try {
        return ok(
          await withDb((c) =>
            [...c.tags.categories.values()]
              .filter((x) => (!a.kind || x.kind === a.kind) && (a.include_hidden || !x.hidden))
              .sort((x, y) => x.path.localeCompare(y.path))
              .map(({ id, path, kind }) => ({ id, path, kind })),
          ),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_tags",
    { title: "List tags", description: "User tags defined in Quicken.", inputSchema: {}, annotations: read },
    async () => {
      try {
        return ok(await withDb((c) => [...c.tags.userTags.values()].sort((x, y) => x.name.localeCompare(y.name))));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "search_transactions",
    {
      title: "Search transactions",
      description: "Find register transactions by text, payee, memo, account, category, tag, date range or amount. Newest first. Returns total matches plus one page.",
      inputSchema: {
        ...filterShape,
        limit: z.number().int().min(1).max(500).optional().describe("Default 50"),
        offset: z.number().int().min(0).optional(),
      },
      annotations: read,
    },
    async (a) => {
      try {
        return ok(
          await withDb((c) => searchTransactions(c.db, c.schema, c.tags, { ...toFilter(a), limit: a.limit, offset: a.offset })),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_transaction",
    {
      title: "Get transaction",
      description: "One transaction in full, including split lines and tags.",
      inputSchema: { id: z.number().int() },
      annotations: read,
    },
    async (a) => {
      try {
        const t = await withDb((c) => getTransaction(c.db, c.schema, c.tags, a.id));
        return t ? ok(t) : fail(`No transaction ${a.id}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  const rangeShape = {
    from: date.optional(),
    to: date.optional(),
    account: z.string().optional().describe("Limit to accounts whose name contains this"),
  };

  server.registerTool(
    "spending_by_category",
    {
      title: "Spending by category",
      description: "Totals by category for a date range. Transfers and investment activity are excluded.",
      inputSchema: {
        ...rangeShape,
        level: z.enum(["top", "full"]).optional().describe('"top" (default) groups by top-level category; "full" by subcategory'),
        include_income: z.boolean().optional(),
      },
      annotations: read,
    },
    async (a) => {
      try {
        return ok(
          await withDb((c) =>
            spendingByCategory(c.db, c.schema, c.tags, {
              from: a.from,
              to: a.to,
              account: a.account,
              level: a.level,
              includeIncome: a.include_income,
            }),
          ),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "cash_flow_by_month",
    {
      title: "Cash flow by month",
      description: "Income, expenses and net per month. Transfers and investment activity are excluded.",
      inputSchema: rangeShape,
      annotations: read,
    },
    async (a) => {
      try {
        return ok(await withDb((c) => cashFlowByMonth(c.db, c.schema, c.tags, a)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "top_payees",
    {
      title: "Top payees",
      description: "Where the money went: payees ranked by spending in a date range, optionally within a category.",
      inputSchema: {
        ...rangeShape,
        category: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional().describe("Default 20"),
      },
      annotations: read,
    },
    async (a) => {
      try {
        return ok(await withDb((c) => topPayees(c.db, c.schema, c.tags, a)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "run_query",
    {
      title: "Run read-only SQL",
      description:
        "Advanced: one read-only SELECT against the Quicken database for questions the other tools can't answer. Main tables: ZTRANSACTION (Z_ENT, ZENTEREDDATE, ZAMOUNT, ZNOTE, ZACCOUNT, ZUSERPAYEE), ZCASHFLOWTRANSACTIONENTRY (split lines: ZPARENT, ZAMOUNT, ZCATEGORYTAG), ZTAG (categories: ZNAME, ZPARENTCATEGORY, ZTYPE), ZACCOUNT (ZNAME, ZTYPENAME), ZUSERPAYEE (ZNAME). Max 500 rows.",
      inputSchema: { sql: z.string() },
      annotations: read,
    },
    async (a) => {
      try {
        return ok(await withDb((c) => runReadOnlyQuery(c.db, a.sql)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (cfg.readOnly) return server;

  // -------------------------------------------------------------------------
  // Editing tools
  // -------------------------------------------------------------------------

  const edit = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

  async function previewOrApply(plan: Plan, a: { confirm?: boolean; quit_quicken?: boolean }, undoOf?: string) {
    if (!plan.changes.length) {
      return ok({ status: "nothing to change", skipped: plan.skipped });
    }
    if (!a.confirm) {
      return ok({
        status: "preview",
        summary: plan.summary,
        changes: plan.preview,
        skipped: plan.skipped,
        next: "Show this to the user. If they approve, call again with the same arguments and confirm: true.",
      });
    }
    if (a.quit_quicken && !cfg.allowQuit) {
      return fail("Quitting Quicken is turned off in this tool's settings. Ask the user to quit Quicken, then try again.");
    }
    try {
      const res = await applyPlan(cachedFile!, plan, { quitQuicken: !!a.quit_quicken, undoOf });
      return ok({
        status: "applied",
        summary: plan.summary,
        changed: res.applied,
        changes: plan.preview,
        skipped: plan.skipped,
        changeId: res.changeId,
        backup: res.backup,
        quicken: res.quitQuicken ? "Quicken was quit for the edit and has been reopened." : undefined,
        sync: "Saved. Quicken sends the change to Quicken Cloud the next time it opens and syncs.",
      });
    } catch (e) {
      if (e instanceof QuickenOpenError) {
        return ok({ status: "quicken_open", message: e.message, canQuitFromHere: e.state.canQuit && cfg.allowQuit });
      }
      throw e;
    }
  }

  server.registerTool(
    "recategorize_transactions",
    {
      title: "Recategorize transactions",
      description:
        "Change the category of specific transactions (by id). Returns a preview unless confirm is true. Transfers, investment transactions and new categories must be handled in Quicken.",
      inputSchema: {
        transaction_ids: z.array(z.number().int()).min(1).max(500),
        category: z.string().describe('Exact path from list_categories, e.g. "Food & Dining:Coffee Shops"'),
        split_id: z.number().int().optional().describe("For a split transaction: which line to change"),
        ...writeShape,
      },
      annotations: edit,
    },
    async (a) => {
      try {
        const plan = await withDb((c) =>
          planRecategorize(c.db, c.schema, c.tags, { transactionIds: a.transaction_ids, category: a.category, splitId: a.split_id }),
        );
        return await previewOrApply(plan, a);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "bulk_recategorize",
    {
      title: "Recategorize by filter",
      description:
        'Recategorize every transaction matching a filter, e.g. all payees containing "Starbucks" to "Food & Dining:Coffee Shops". Returns a preview unless confirm is true. Max 500 per call.',
      inputSchema: { ...filterShape, new_category: z.string(), ...writeShape },
      annotations: edit,
    },
    async (a) => {
      try {
        const { new_category, confirm, quit_quicken, ...filter } = a;
        const plan = await withDb((c) => {
          const found = searchTransactions(c.db, c.schema, c.tags, { ...toFilter(filter), limit: 500 });
          if (found.total > 500) {
            throw new Error(`${found.total} transactions match; narrow the filter to 500 or fewer (e.g. add a date range).`);
          }
          return planRecategorize(c.db, c.schema, c.tags, {
            transactionIds: found.transactions.map((t) => t.id),
            category: new_category,
          });
        });
        return await previewOrApply(plan, { confirm, quit_quicken });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "set_memo",
    {
      title: "Set memo",
      description: "Set, append to or clear the memo of transactions. Returns a preview unless confirm is true.",
      inputSchema: {
        transaction_ids: z.array(z.number().int()).min(1).max(500),
        memo: z.string().describe('New memo text. Empty string clears it.'),
        mode: z.enum(["replace", "append"]).optional().describe('Default "replace"'),
        ...writeShape,
      },
      annotations: edit,
    },
    async (a) => {
      try {
        const plan = await withDb((c) =>
          planMemo(c.db, c.schema, c.tags, { transactionIds: a.transaction_ids, memo: a.memo, mode: a.mode }),
        );
        return await previewOrApply(plan, a);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_changes",
    {
      title: "List changes made",
      description: "Edits this tool has made to the Quicken file, newest first, with ids for undo_change.",
      inputSchema: { limit: z.number().int().min(1).max(100).optional() },
      annotations: read,
    },
    async (a) => {
      try {
        const file = await resolveQuickenFile(cfg);
        const { bundle } = resolveDataFile(file);
        return ok(
          readChanges(bundle)
            .reverse()
            .slice(0, a.limit ?? 20)
            .map((r) => ({ id: r.id, at: r.at, summary: r.summary, count: r.changes.length, undoOf: r.undoOf })),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "undo_change",
    {
      title: "Undo a change",
      description:
        "Reverse an earlier edit (default: the most recent). Only reverts fields that still hold the value this tool set. Returns a preview unless confirm is true.",
      inputSchema: { change_id: z.string().optional(), ...writeShape },
      annotations: edit,
    },
    async (a) => {
      try {
        const file = await resolveQuickenFile(cfg);
        const { bundle } = resolveDataFile(file);
        const log = readChanges(bundle);
        const undone = new Set(log.map((r) => r.undoOf).filter(Boolean));
        const rec = a.change_id
          ? log.find((r) => r.id === a.change_id)
          : [...log].reverse().find((r) => !r.undoOf && !undone.has(r.id));
        if (!rec) return fail(a.change_id ? `No change ${a.change_id}.` : "No changes to undo.");
        if (undone.has(rec.id)) return fail(`Change ${rec.id} was already undone.`);
        await withDb(() => undefined); // make sure the file resolves before applying
        return await previewOrApply(planUndo(rec), a, rec.id);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
