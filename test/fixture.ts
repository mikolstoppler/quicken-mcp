import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dateToCoreData } from "../src/db/coredata.js";

/**
 * Builds a small, made-up Quicken-shaped database (same tables, columns and entity layout
 * as Quicken 9.3.1 / model 7, but only the columns this tool uses). No real data.
 */
export function makeFixture(): { bundle: string; dataDir: string } {
  const root = mkdtempSync(join(tmpdir(), "quicken-mcp-test-"));
  const bundle = join(root, "Fixture.quicken");
  mkdirSync(join(bundle, "locks"), { recursive: true });
  const db = new DatabaseSync(join(bundle, "data"));

  db.exec(`
    CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
    CREATE TABLE Z_METADATA (Z_VERSION INTEGER PRIMARY KEY, Z_UUID VARCHAR, Z_PLIST BLOB);
    CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZNAME VARCHAR, ZTYPENAME VARCHAR,
      ZACTIVE INTEGER, ZCLOSED INTEGER, ZSYNCWITHCLOUD INTEGER);
    CREATE TABLE ZUSERPAYEE (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZNAME VARCHAR);
    CREATE TABLE ZTAG (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZNAME VARCHAR, ZINTERNALNAME VARCHAR,
      ZTYPE INTEGER, ZPARENTCATEGORY INTEGER, ZHIDDEN INTEGER);
    CREATE TABLE ZTRANSACTION (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZACCOUNT INTEGER, ZUSERPAYEE INTEGER,
      ZENTEREDDATE TIMESTAMP, ZPOSTEDDATE TIMESTAMP, ZAMOUNT DECIMAL, ZNOTE VARCHAR, ZCHECKNUMBER VARCHAR,
      ZRECONCILESTATUS INTEGER, ZSYNCID VARCHAR, ZMODIFICATIONTIMESTAMP TIMESTAMP, ZUSERMODIFIEDTIMESTAMP TIMESTAMP,
      ZDATASOURCE VARCHAR);
    CREATE TABLE ZCASHFLOWTRANSACTIONENTRY (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZPARENT INTEGER,
      ZSEQUENCENUMBER INTEGER, ZAMOUNT DECIMAL, ZCATEGORYTAG INTEGER, ZNOTE VARCHAR, ZTRANSFER VARCHAR,
      ZMODIFICATIONTIMESTAMP TIMESTAMP, ZSYNCID VARCHAR);
    CREATE TABLE Z_16USERTAGS (Z_16CASHFLOWTRANSACTIONENTRIES INTEGER, Z_77USERTAGS INTEGER);
    CREATE TABLE ZDOCUMENTPROPERTY (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZINTVALUE INTEGER,
      ZTYPE INTEGER, ZDATEVALUE TIMESTAMP, ZNAME VARCHAR, ZSTRINGVALUE VARCHAR, ZBINARYVALUE BLOB);
  `);

  const ins = (sql: string, ...rows: unknown[][]) => {
    const s = db.prepare(sql);
    for (const r of rows) s.run(...(r as never[]));
  };

  ins(
    `INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME, Z_SUPER, Z_MAX) VALUES (?,?,?,?)`,
    [1, "Account", 0, 2],
    [16, "CashFlowTransactionEntry", 0, 7],
    [74, "Tag", 0, 10],
    [75, "CashFlowTag", 74, 0],
    [76, "CategoryTag", 75, 0],
    [77, "UserTag", 75, 0],
    [79, "Transaction", 0, 7],
    [80, "CashFlowTransaction", 79, 0],
    [81, "SmartCashFlowTransaction", 80, 0],
    [83, "UserPayee", 0, 4],
  );
  db.exec(`INSERT INTO Z_METADATA (Z_VERSION) VALUES (1)`);
  ins(
    `INSERT INTO ZACCOUNT VALUES (?,?,?,?,?,?,?,?)`,
    [1, 1, 1, "Test Checking", "CHECKING", 1, 0, 1],
    [2, 1, 1, "Test Visa", "CREDITCARD", 1, 0, 1],
  );
  ins(
    `INSERT INTO ZUSERPAYEE VALUES (?,?,?,?)`,
    [1, 83, 1, "Starbucks"],
    [2, 83, 1, "Whole Foods"],
    [3, 83, 1, "Employer Inc"],
    [4, 83, 1, "Payment Thank You"],
  );
  // Categories: type 1 = expense, 2 = income, 0 = system (internal names are stable).
  ins(
    `INSERT INTO ZTAG VALUES (?,?,?,?,?,?,?,?)`,
    [1, 76, 1, "Food & Dining", null, 1, null, 0],
    [2, 76, 1, "Coffee Shops", null, 1, 1, 0],
    [3, 76, 1, "Groceries", null, 1, 1, 0],
    [4, 76, 1, "Personal Income", null, 2, null, 0],
    [5, 76, 1, "Paycheck", null, 2, 4, 0],
    [6, 76, 1, "Uncategorized", "Uncategorized", 0, null, 0],
    [7, 76, 1, "Transfer", "Transfer", 0, null, 0],
    [8, 76, 1, "Credit Card Payment", "Credit Card Payment", 0, 7, 0],
    [9, 77, 1, "Vacation", null, null, null, 0],
    [10, 76, 1, "Shopping", null, 1, null, 0],
  );

  const d = (s: string) => dateToCoreData(s) + 43200; // Quicken stores noon UTC
  const old = dateToCoreData("2026-01-01");
  // [pk, ent, opt, account, payee, date, amount, memo, syncid]
  const txns: Array<[number, number, number, number, number | null, number, number, string | null, string | null]> = [
    [1, 80, 2, 1, 1, d("2026-03-02"), -5.25, null, "s1"],
    [2, 80, 2, 1, 2, d("2026-03-10"), -84.1, "weekly shop", "s2"],
    [3, 80, 2, 1, 3, d("2026-03-15"), 2500, null, "s3"],
    [4, 80, 2, 2, 1, d("2026-04-01"), -6.5, null, "s4"],
    [5, 80, 2, 1, 4, d("2026-04-05"), -300, null, "s5"], // transfer (card payment)
    [6, 80, 2, 2, 2, d("2026-04-20"), -120, null, "s6"], // split: groceries + shopping
    [7, 81, 1, 1, 3, d("2026-05-15"), 2500, null, null], // scheduled, must be ignored
  ];
  ins(
    `INSERT INTO ZTRANSACTION (Z_PK, Z_ENT, Z_OPT, ZACCOUNT, ZUSERPAYEE, ZENTEREDDATE, ZAMOUNT, ZNOTE, ZSYNCID,
       ZMODIFICATIONTIMESTAMP, ZUSERMODIFIEDTIMESTAMP, ZRECONCILESTATUS) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)`,
    ...txns.map((t) => [...t, old, old]),
  );
  ins(
    `INSERT INTO ZCASHFLOWTRANSACTIONENTRY (Z_PK, Z_ENT, Z_OPT, ZPARENT, ZSEQUENCENUMBER, ZAMOUNT, ZCATEGORYTAG,
       ZMODIFICATIONTIMESTAMP) VALUES (?,16,?,?,?,?,?,?)`,
    [1, 2, 1, 0, -5.25, 6, old], // Starbucks, Uncategorized
    [2, 2, 2, 0, -84.1, 3, old], // Groceries
    [3, 2, 3, 0, 2500, 5, old], // Paycheck
    [4, 2, 4, 0, -6.5, 2, old], // Coffee Shops
    [5, 2, 5, 0, -300, 8, old], // Transfer:Credit Card Payment
    [6, 2, 6, 0, -80, 3, old], // split line 1: Groceries
    [7, 2, 6, 1, -40, 10, old], // split line 2: Shopping
  );
  db.exec(`INSERT INTO Z_16USERTAGS VALUES (4, 9)`); // Starbucks on the Visa tagged Vacation
  ins(
    `INSERT INTO ZDOCUMENTPROPERTY (Z_PK, ZNAME, ZSTRINGVALUE, ZDATEVALUE) VALUES (?,?,?,?)`,
    [1, "QCSDataSetName", "Fixture", null],
    [2, "QCSDataSetId", "fixture-dataset", null],
    [3, "lastSuccessfulCloudSyncTimestamp", null, old],
  );
  db.close();

  const dataDir = join(root, "app-data");
  mkdirSync(dataDir);
  return { bundle, dataDir };
}
