/**
 * Changing a bank sync's start year (#810) replaces the Bank Account's
 * Transactions. They go the way a Bank Account's Transactions always go
 * (deleteSourceTransactions): every File comes off them first, through the
 * File Connection writer, the counts follow (#799), and a Transaction in the
 * Closed stretch refuses the whole change (#794).
 *
 * The `syncBankTransactions` callable runs in-process as the User against the
 * self-host in-memory database; only finAPI's HTTP answers are stubbed. The
 * Files are connected through the File Connection writer, as the product
 * connects them.
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

// REAL application code, unmodified:
import { handleTool } from "../tools/handlers";
import { connectFiles } from "../fileConnections/writer";
import { syncBankTransactionsCallable } from "../banking/syncBankTransactions";
import { transactionIdForExternalRowId } from "../imports/dedupe";

const db = getFirestore();
const USER = "year-user";
const AUTH = { uid: USER, token: {} };
const SOURCE = "api-1";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

type FinapiLine = { id: number; bankBookingDate: string; amount: number; purpose?: string };

/** What finAPI answers for the account from now on. */
function stubFinapi(lines: FinapiLine[]) {
  const full = lines.map((l) => ({ accountId: 7, valueDate: l.bankBookingDate, ...l }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("/transactions")
          ? { transactions: full, paging: { page: 1, perPage: 500, totalPages: 1, totalCount: full.length } }
          : { balance: 100 },
    }))
  );
}

function sync(fromYear?: number) {
  return syncBankTransactionsCallable.run({
    data: fromYear === undefined ? { sourceId: SOURCE } : { sourceId: SOURCE, fromYear },
    auth: AUTH,
  } as never) as Promise<{ imported: number }>;
}

async function seedTx(id: string, date: string, extra: Record<string, unknown> = {}) {
  await db.collection("transactions").doc(id).set({
    userId: USER,
    sourceId: SOURCE,
    importJobId: "sync_api-1_1759651200000",
    amount: -4990,
    currency: "EUR",
    date: day(date),
    name: `Line ${id}`,
    fileIds: [],
    createdAt: Timestamp.fromDate(new Date("2026-10-05T08:00:00Z")),
    ...extra,
  });
}

async function seedFile(id: string, extra: Record<string, unknown> = {}) {
  await db.collection("files").doc(id).set({
    userId: USER,
    fileName: `${id}.pdf`,
    fileType: "application/pdf",
    extractionComplete: true,
    transactionIds: [],
    ...extra,
  });
}

async function stored(collection: string, id: string): Promise<FirebaseFirestore.DocumentData> {
  return (await db.collection(collection).doc(id).get()).data()!;
}

const file = (id: string) => stored("files", id);

async function connectionRecords() {
  const snap = await db.collection("fileConnections").where("userId", "==", USER).get();
  return snap.docs.map((d) => ({ fileId: d.data()!.fileId as string, transactionId: d.data()!.transactionId as string }));
}

async function storedIds() {
  const snap = await db.collection("transactions").where("userId", "==", USER).get();
  return new Set(snap.docs.map((d) => d.id));
}

/**
 * A finAPI Bank Account synced from 2025, holding two Transactions with a
 * File each (one File on both), one more only suggested, and one Transaction
 * on another Bank Account that shares a File with it.
 */
async function connectedAccount() {
  await db.collection("sources").doc(SOURCE).set({
    userId: USER,
    name: "Bank",
    type: "api",
    isActive: true,
    apiConfig: { provider: "finapi", accountId: "7", userAccessToken: "token", syncFromYear: 2025 },
  });
  await db.collection("sources").doc("other-1").set({ userId: USER, name: "Savings", type: "manual", isActive: true });
  await db.collection("imports").doc("sync_api-1_1759651200000").set({ userId: USER, sourceId: SOURCE, fileName: "Bank sync" });
  await db.collection("imports").doc("imp-other").set({ userId: USER, sourceId: "other-1", fileName: "savings.csv" });

  await seedTx("t-1", "2025-03-03");
  await seedTx("t-2", "2025-04-04");
  await seedTx("t-kept", "2025-05-05", { sourceId: "other-1", importJobId: "imp-other" });
  await seedFile("f-1");
  await seedFile("f-both");
  await seedFile("f-suggested", { transactionSuggestions: [{ transactionId: "t-2", confidence: 81, matchSources: ["amount"] }] });

  const outcomes = await connectFiles(
    db as never,
    USER,
    [
      { fileId: "f-1", transactionId: "t-1" },
      { fileId: "f-both", transactionId: "t-1" },
      { fileId: "f-both", transactionId: "t-2" },
      { fileId: "f-both", transactionId: "t-kept" },
    ],
    { origin: "manual" }
  );
  expect(outcomes.map((o) => o.status)).toEqual(["connected", "connected", "connected", "connected"]);
}

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  process.env.FINAPI_CLIENT_ID = "test-client";
  process.env.FINAPI_CLIENT_SECRET = "test-secret";
  await handleTool(USER, "set_fiscal_years", { trackedFrom: "2024-01" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a bank sync whose start year changed", () => {
  it("leaves no File listing a deleted Transaction and no File Connection record pointing at one", async () => {
    await connectedAccount();
    stubFinapi([{ id: 900, bankBookingDate: "2024-02-02", amount: -12, purpose: "From the new start year" }]);

    await sync(2024);

    const ids = await storedIds();
    expect(ids.has("t-1")).toBe(false);
    expect(ids.has("t-2")).toBe(false);
    expect(ids.has("t-kept")).toBe(true);

    for (const record of await connectionRecords()) expect(ids.has(record.transactionId)).toBe(true);
    expect(await connectionRecords()).toEqual([{ fileId: "f-both", transactionId: "t-kept" }]);

    const files = await db.collection("files").where("userId", "==", USER).get();
    for (const doc of files.docs) {
      for (const transactionId of (doc.data()!.transactionIds ?? []) as string[]) expect(ids.has(transactionId)).toBe(true);
      for (const s of (doc.data()!.transactionSuggestions ?? []) as Array<{ transactionId: string }>) {
        expect(ids.has(s.transactionId)).toBe(true);
      }
    }
    // The connection to the other Bank Account's Transaction is untouched.
    expect((await file("f-both")).transactionIds).toEqual(["t-kept"]);
    expect((await stored("transactions", "t-kept")).fileIds).toEqual(["f-both"]);
  });

  it("puts each affected File back to needing a Transaction, with no Rejection, and says so in its activity log", async () => {
    await connectedAccount();
    stubFinapi([]);

    await sync(2024);

    const f1 = await file("f-1");
    expect(f1.transactionIds).toEqual([]);
    expect(f1.dismissedTransactions ?? []).toEqual([]);
    expect((await file("f-both")).dismissedTransactions ?? []).toEqual([]);
    expect((await file("f-suggested")).dismissedTransactions ?? []).toEqual([]);
    expect((await file("f-suggested")).transactionSuggestions).toEqual([]);

    const gone = (f1.automationHistory as Array<{ type: string; transactionId?: string; actor: string; summary: string }>).filter(
      (e) => e.type === "transaction_disconnected"
    );
    expect(gone).toHaveLength(1);
    expect(gone[0]).toMatchObject({ transactionId: "t-1", actor: "manual" });
    expect(gone[0].summary).toMatch(/start year/);
    const both = ((await file("f-both")).automationHistory as Array<{ type: string; transactionId?: string }>)
      .filter((e) => e.type === "transaction_disconnected")
      .map((e) => e.transactionId)
      .sort();
    expect(both).toEqual(["t-1", "t-2"]);
  });

  it("replaces the Bank Account's Import records and stores the rows of the new range", async () => {
    await connectedAccount();
    stubFinapi([{ id: 900, bankBookingDate: "2024-02-02", amount: -12, purpose: "From the new start year" }]);

    const res = await sync(2024);

    expect(res.imported).toBe(1);
    expect((await db.collection("imports").doc("sync_api-1_1759651200000").get()).exists).toBe(false);
    expect((await db.collection("imports").doc("imp-other").get()).exists).toBe(true);
    const rows = await db.collection("transactions").where("userId", "==", USER).where("sourceId", "==", SOURCE).get();
    expect(rows.docs.map((d) => d.data()!.name)).toEqual(["From the new start year"]);
    expect((await stored("sources", SOURCE)).apiConfig.syncFromYear).toBe(2024);
  });

  it("a line synced again takes its Transaction's document id back without the edit history or receipt searches (#809)", async () => {
    await connectedAccount();
    // A line an earlier sync stored by finAPI's id, edited and searched since.
    const id = transactionIdForExternalRowId(SOURCE, "900");
    await seedTx(id, "2025-06-06", { externalRowId: "900" });
    const ref = db.collection("transactions").doc(id);
    await ref.collection("history").doc("h1").set({ previousValues: { name: "Edited" }, changedFields: ["name"] });
    await ref.collection("searches").doc("s1").set({ precisionSearchQueueId: "q1", status: "completed" });
    stubFinapi([{ id: 900, bankBookingDate: "2025-06-06", amount: -49.9, purpose: "The same line" }]);

    await sync(2024);

    expect((await ref.get()).data()!.name).toBe("The same line");
    expect((await ref.collection("history").get()).size).toBe(0);
    expect((await ref.collection("searches").get()).size).toBe(0);
  });

  it("lowers each No-document Category's count as deleting the Bank Account's Transactions does (#799)", async () => {
    await connectedAccount();
    await db.collection("noReceiptCategories").doc("bank-fees").set({ userId: USER, name: "Bank fees", templateId: "bank-fees", transactionCount: 2 });
    await seedTx("t-fee", "2025-06-06", { noReceiptCategoryId: "bank-fees", isComplete: true });
    await seedTx("t-fee-kept", "2025-06-07", { sourceId: "other-1", noReceiptCategoryId: "bank-fees", isComplete: true });
    stubFinapi([]);

    await sync(2024);

    expect((await stored("noReceiptCategories", "bank-fees")).transactionCount).toBe(1);
  });
});

describe("the quota's Transaction count after a start year change", () => {
  /** The month the bank sync stores its rows in: now. */
  const thisMonth = () => new Date().toISOString().slice(0, 7);

  async function quota() {
    const sub = await stored("subscriptions", USER);
    return { count: sub.transactionCountCurrentMonth, month: sub.transactionCountMonth };
  }

  /** The Bank Account as the real sync fills it this month: three rows, none of them counted. */
  async function syncedAccount() {
    await db.collection("sources").doc(SOURCE).set({
      userId: USER,
      name: "Bank",
      type: "api",
      isActive: true,
      apiConfig: { provider: "finapi", accountId: "7", userAccessToken: "token", syncFromYear: 2025 },
    });
    // Counted this month on other Bank Accounts.
    await db.collection("subscriptions").doc(USER).set({ plan: "free", transactionCountCurrentMonth: 9, transactionCountMonth: thisMonth() });
    stubFinapi([
      { id: 1, bankBookingDate: "2025-03-03", amount: -10, purpose: "A" },
      { id: 2, bankBookingDate: "2025-04-04", amount: -20, purpose: "B" },
      { id: 3, bankBookingDate: "2025-05-05", amount: -30, purpose: "C" },
    ]);
    expect((await sync(2025)).imported).toBe(3);
    // The bank sync counts nothing toward the quota.
    expect(await quota()).toEqual({ count: 9, month: thisMonth() });
  }

  it("is unchanged by the bank-synced Transactions it deletes: the sync never counted them", async () => {
    await syncedAccount();
    stubFinapi([]);

    await sync(2024);

    expect((await storedIds()).size).toBe(0);
    expect(await quota()).toEqual({ count: 9, month: thisMonth() });
  });

  it("is lowered only by the Bank Account's counted Transactions: a CSV Import's rows of this month", async () => {
    await syncedAccount();
    const now = Timestamp.now();
    await seedTx("t-csv-1", "2025-06-06", { importJobId: "import_1764000000000_ab12cd3", createdAt: now });
    await seedTx("t-csv-2", "2025-06-07", { importJobId: "import_1764000000000_ab12cd3", createdAt: now });
    await seedTx("t-csv-over", "2025-06-08", { importJobId: "import_1764000000000_ab12cd3", createdAt: now, quotaExceeded: true });
    await seedTx("t-csv-earlier", "2025-06-09", {
      importJobId: "import_1700000000000_zz99yy8",
      createdAt: Timestamp.fromDate(new Date("2024-02-02T08:00:00Z")),
    });
    stubFinapi([]);

    await sync(2024);

    expect((await storedIds()).size).toBe(0);
    expect(await quota()).toEqual({ count: 7, month: thisMonth() });
  });
});

describe("a bank sync that may not, or need not, replace the Bank Account's Transactions", () => {
  it("a start year change is refused whole while a Transaction of the Bank Account is in the Closed stretch (#794)", async () => {
    await connectedAccount();
    await handleTool(USER, "set_fiscal_years", { closedThrough: "2025-03" });
    stubFinapi([{ id: 900, bankBookingDate: "2024-02-02", amount: -12, purpose: "From the new start year" }]);

    await expect(sync(2024)).rejects.toMatchObject({ message: expect.stringMatching(/Closed Through is 2025-03/) });

    const ids = await storedIds();
    expect([...ids].sort()).toEqual(["t-1", "t-2", "t-kept"]);
    expect((await file("f-1")).transactionIds).toEqual(["t-1"]);
    expect((await file("f-both")).transactionIds.slice().sort()).toEqual(["t-1", "t-2", "t-kept"]);
    expect(await connectionRecords()).toHaveLength(4);
    expect((await db.collection("imports").doc("sync_api-1_1759651200000").get()).exists).toBe(true);
    expect((await stored("sources", SOURCE)).apiConfig.syncFromYear).toBe(2025);
  });

  it("a sync with the stored start year deletes nothing and keeps every File Connection", async () => {
    await connectedAccount();
    stubFinapi([]);

    await sync(2025);
    await sync();

    expect([...(await storedIds())].sort()).toEqual(["t-1", "t-2", "t-kept"]);
    expect(await connectionRecords()).toHaveLength(4);
    expect((await file("f-1")).transactionIds).toEqual(["t-1"]);
  });
});
