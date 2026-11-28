/**
 * Deleting a Bank Account's Transactions keeps two counters right (#799):
 * each No-document Category's count, and the month's Transaction count of the
 * quota, which only ever counted the Transactions imported in the month it
 * tracks, and never a finAPI sync's.
 *
 * The `deleteTransactionsBySource` callable runs in-process as the User
 * against the self-host in-memory database.
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

// REAL application code, unmodified:
import { deleteTransactionsBySourceCallable } from "../transactions/deleteTransactionsBySource";
import { syncFinapiTransactions } from "../finapi/syncCallable";

const db = getFirestore();
const ME = "counts-me";
const OTHER = "counts-other";
const AUTH = { uid: ME, token: {} };

const at = (iso: string) => Timestamp.fromDate(new Date(iso));

/** The month the quota counter tracks in these tests, and the one before it. */
const COUNTED_MONTH = "2026-11";
const IMPORTED_THIS_MONTH = at("2026-11-12T09:30:00Z");
const IMPORTED_EARLIER = at("2026-10-28T09:30:00Z");

async function seedTx(id: string, extra: Record<string, unknown> = {}) {
  await db.collection("transactions").doc(id).set({
    userId: ME,
    sourceId: "s-1",
    amount: -4990,
    date: at("2026-09-10T00:00:00Z"),
    name: `Line ${id}`,
    fileIds: [],
    createdAt: IMPORTED_THIS_MONTH,
    ...extra,
  });
}

async function seedCategory(id: string, transactionCount: number, userId = ME) {
  await db.collection("noReceiptCategories").doc(id).set({ userId, name: id, templateId: id, transactionCount });
}

async function categoryCount(id: string): Promise<number> {
  return (await db.collection("noReceiptCategories").doc(id).get()).data()!.transactionCount as number;
}

/** How many of the User's stored Transactions hold the Category. */
async function holding(id: string): Promise<number> {
  const snap = await db.collection("transactions").where("userId", "==", ME).where("noReceiptCategoryId", "==", id).get();
  return snap.size;
}

async function seedQuota(count: number, month = COUNTED_MONTH) {
  await db.collection("subscriptions").doc(ME).set({ plan: "free", transactionCountCurrentMonth: count, transactionCountMonth: month });
}

async function quota() {
  const sub = (await db.collection("subscriptions").doc(ME).get()).data()!;
  return { count: sub.transactionCountCurrentMonth, month: sub.transactionCountMonth };
}

function deleteAccount(sourceId = "s-1") {
  return deleteTransactionsBySourceCallable.run({ data: { sourceId }, auth: AUTH } as never) as Promise<{ deleted: number }>;
}

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  await db.collection("sources").doc("s-1").set({ userId: ME, name: "Giro" });
  await db.collection("sources").doc("s-2").set({ userId: ME, name: "Savings" });
});

describe("the No-document Category counts after a Bank Account's Transactions are deleted", () => {
  it("each Category's count equals the Transactions still holding it", async () => {
    await seedCategory("bank-fees", 3);
    await seedCategory("private", 1);
    await seedCategory("untouched", 4);
    await seedTx("t-fee-1", { noReceiptCategoryId: "bank-fees" });
    await seedTx("t-fee-2", { noReceiptCategoryId: "bank-fees" });
    await seedTx("t-private", { noReceiptCategoryId: "private" });
    await seedTx("t-plain");
    // On another Bank Account: stays, and stays counted.
    await seedTx("t-fee-kept", { sourceId: "s-2", noReceiptCategoryId: "bank-fees" });

    const res = await deleteAccount();

    expect(res.deleted).toBe(4);
    expect(await categoryCount("bank-fees")).toBe(1);
    expect(await categoryCount("bank-fees")).toBe(await holding("bank-fees"));
    expect(await categoryCount("private")).toBe(0);
    expect(await categoryCount("private")).toBe(await holding("private"));
    expect(await categoryCount("untouched")).toBe(4);
  });

  it("a Category that is gone or another User's is left alone, and the delete still runs", async () => {
    await seedCategory("foreign", 5, OTHER);
    await seedTx("t-gone", { noReceiptCategoryId: "deleted-category" });
    await seedTx("t-foreign", { noReceiptCategoryId: "foreign" });

    const res = await deleteAccount();

    expect(res.deleted).toBe(2);
    expect(await categoryCount("foreign")).toBe(5);
    expect((await db.collection("noReceiptCategories").doc("deleted-category").get()).exists).toBe(false);
  });
});

describe("the month's Transaction count after a Bank Account's Transactions are deleted", () => {
  it("is unchanged by Transactions imported in an earlier month", async () => {
    await seedQuota(10);
    await seedTx("t-old-1", { createdAt: IMPORTED_EARLIER });
    await seedTx("t-old-2", { createdAt: IMPORTED_EARLIER });

    const res = await deleteAccount();

    expect(res.deleted).toBe(2);
    expect(await quota()).toEqual({ count: 10, month: COUNTED_MONTH });
  });

  it("is lowered by the number of Transactions imported in the month it tracks", async () => {
    await seedQuota(10);
    await seedTx("t-new-1");
    await seedTx("t-new-2");
    await seedTx("t-new-3");
    await seedTx("t-old", { createdAt: IMPORTED_EARLIER });
    // Imported this month over the limit: never counted.
    await seedTx("t-over", { quotaExceeded: true });

    const res = await deleteAccount();

    expect(res.deleted).toBe(5);
    expect(await quota()).toEqual({ count: 7, month: COUNTED_MONTH });
  });

  it("never goes below zero, and a counter of an earlier month is left alone", async () => {
    await seedQuota(1);
    await seedTx("t-new-1");
    await seedTx("t-new-2");
    await deleteAccount();
    expect(await quota()).toEqual({ count: 0, month: COUNTED_MONTH });

    // The counter still tracks October; these rows were imported in November.
    await seedQuota(6, "2026-10");
    await seedTx("t-new-3");
    await deleteAccount();
    expect(await quota()).toEqual({ count: 6, month: "2026-10" });
  });
});

describe("Transactions the quota never counted", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a finAPI sync's rows give nothing back: neither finAPI sync counts what it stores", async () => {
    // What each of the two finAPI syncs stores as a row's import id.
    await seedTx("t-sync-1", { importJobId: "sync_s-1_1762940000000" });
    await seedTx("t-sync-2", { importJobId: "finapi_sync_s-1_1762940000000" });
    await seedTx("t-csv", { importJobId: "import_1762940000000_ab12cd3" });
    await seedTx("t-truelayer", { importJobId: null });
    await seedQuota(10);

    const res = await deleteAccount();

    expect(res.deleted).toBe(4);
    expect(await quota()).toEqual({ count: 8, month: COUNTED_MONTH });
  });

  it("rows the finAPI connection sync really stored leave the count where it was", async () => {
    process.env.FINAPI_CLIENT_ID = "test-client";
    process.env.FINAPI_CLIENT_SECRET = "test-secret";
    const year = new Date().getUTCFullYear();
    const month = new Date().toISOString().slice(0, 7);
    await db.collection("sources").doc("fin-1").set({
      userId: ME,
      name: "Bank",
      type: "api",
      isActive: true,
      apiConfig: {
        provider: "finapi",
        accountId: "7",
        userAccessToken: "token",
        tokenExpiresAt: Timestamp.fromDate(new Date(Date.now() + 3_600_000)),
      },
    });
    const lines = [1, 2, 3].map((id) => ({
      id,
      accountId: 7,
      valueDate: `${year}-01-0${id}`,
      bankBookingDate: `${year}-01-0${id}`,
      amount: -10 * id,
      counterpartName: `Line ${id}`,
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        json: async () =>
          String(url).includes("/transactions")
            ? { transactions: lines, paging: { page: 1, perPage: 500, totalPages: 1, totalCount: lines.length } }
            : { balance: 100 },
      }))
    );
    await seedQuota(10, month);

    const synced = (await syncFinapiTransactions.run({ data: { sourceId: "fin-1" }, auth: AUTH } as never)) as { imported: number };
    expect(synced.imported).toBe(3);
    expect(await quota()).toEqual({ count: 10, month });

    const res = await deleteAccount("fin-1");

    expect(res.deleted).toBe(3);
    expect(await quota()).toEqual({ count: 10, month });
  });
});

describe("a Bank Account with more Transactions than one batch deletes", () => {
  it("deletes them all and lowers both counts by every batch", async () => {
    await seedCategory("bank-fees", 300);
    await seedQuota(400);
    for (let i = 0; i < 260; i++) await seedTx(`t-${i}`, { noReceiptCategoryId: "bank-fees" });

    const res = await deleteAccount();

    expect(res.deleted).toBe(260);
    expect((await db.collection("transactions").where("userId", "==", ME).get()).size).toBe(0);
    expect(await categoryCount("bank-fees")).toBe(40);
    expect(await quota()).toEqual({ count: 140, month: COUNTED_MONTH });
  }, 120_000);
});
