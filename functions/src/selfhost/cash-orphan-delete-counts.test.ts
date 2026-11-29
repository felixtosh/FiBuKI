/**
 * The two deletes that take Transactions away one by one keep the same two
 * counters right as the shared delete does (#839, after #799 and #825): each
 * No-document Category's count, and the month's Transaction count of the
 * quota, which only ever counted the Transactions a counting writer stored in
 * the month it tracks.
 *
 * - Deleting a Cash Payment (ADR-0017). Adding one counts it toward the
 *   quota, as an Import counts its rows, so deleting it gives the slot back.
 * - The orphan cleanup: Transactions whose Bank Account no longer exists. A
 *   closed orphan stays, and stays counted.
 *
 * The `addCashPayment`, `deleteCashPayment` and `cleanupOrphanedTransactions`
 * callables run in-process as the User against the self-host in-memory
 * database.
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim, drainTriggers } from "./trigger-shim";

// REAL application code, unmodified:
import { createSourceCallable } from "../sources/createSource";
import { addCashPaymentCallable, deleteCashPaymentCallable } from "../transactions/cashPayment";
import { assignNoReceiptCategoryCallable } from "../noReceiptCategories/callables";
import { cleanupOrphanedTransactionsCallable } from "../banking/cleanupOrphanedTransactions";
import { PLANS } from "../billing/config";
import { handleTool } from "../tools/handlers";

const db = getFirestore();
const ME = "delete-counts-me";
const AUTH = { uid: ME, token: {} };

const at = (iso: string) => Timestamp.fromDate(new Date(iso));

/** The month the quota counter tracks: the one a Cash Payment added now is counted in. */
const THIS_MONTH = new Date().toISOString().slice(0, 7);
const IMPORTED_THIS_MONTH = Timestamp.now();
const IMPORTED_EARLIER = at("2020-01-15T09:30:00Z");

async function seedCategory(id: string, transactionCount: number) {
  await db.collection("noReceiptCategories").doc(id).set({ userId: ME, name: id, templateId: id, transactionCount });
}

async function categoryCount(id: string): Promise<number> {
  return (await db.collection("noReceiptCategories").doc(id).get()).data()!.transactionCount as number;
}

/** How many of the User's stored Transactions hold the Category. */
async function holding(id: string): Promise<number> {
  const snap = await db.collection("transactions").where("userId", "==", ME).where("noReceiptCategoryId", "==", id).get();
  return snap.size;
}

async function seedQuota(count: number, month = THIS_MONTH) {
  await db.collection("subscriptions").doc(ME).set({ plan: "free", transactionCountCurrentMonth: count, transactionCountMonth: month });
}

async function quota() {
  const sub = (await db.collection("subscriptions").doc(ME).get()).data()!;
  return { count: sub.transactionCountCurrentMonth, month: sub.transactionCountMonth };
}

const stored = async (id: string) => (await db.collection("transactions").doc(id).get()).exists;

/** Close everything through 2024, so a Transaction dated in 2024 is in the Closed stretch. */
async function closeThrough2024() {
  await handleTool(ME, "set_fiscal_years", { trackedFrom: "2023-01", closedThrough: "2024-12" });
}

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
});

describe("deleting a Cash Payment (#839)", () => {
  let kassa: string;

  beforeEach(async () => {
    const { sourceId } = (await createSourceCallable.run({
      data: { data: { name: "Kassa", accountKind: "cash", currency: "EUR", type: "manual" } },
      auth: AUTH,
    } as never)) as { sourceId: string };
    await drainTriggers();
    kassa = sourceId;
  });

  async function addByHand(extra: Record<string, unknown> = {}) {
    const res = (await addCashPaymentCallable.run({
      data: { sourceId: kassa, date: "2026-09-10", amount: -450, name: "Café Central", ...extra },
      auth: AUTH,
    } as never)) as { transactionId: string; quotaExceeded: boolean };
    await drainTriggers();
    return res;
  }

  function remove(transactionId: string) {
    return deleteCashPaymentCallable.run({ data: { transactionId }, auth: AUTH } as never) as Promise<{
      deleted: true;
      filesDisconnected: number;
    }>;
  }

  async function assign(transactionId: string, categoryId: string) {
    await assignNoReceiptCategoryCallable.run({ data: { transactionId, categoryId }, auth: AUTH } as never);
    await drainTriggers();
  }

  it("lowers the No-document Category's count to the Transactions still holding it", async () => {
    await seedCategory("private", 0);
    const { transactionId: gone } = await addByHand();
    const { transactionId: kept } = await addByHand({ name: "Trafik" });
    await assign(gone, "private");
    await assign(kept, "private");
    expect(await categoryCount("private")).toBe(2);

    await remove(gone);

    expect(await stored(gone)).toBe(false);
    expect(await categoryCount("private")).toBe(1);
    expect(await categoryCount("private")).toBe(await holding("private"));
  });

  it("gives back the quota slot adding it took", async () => {
    await seedQuota(10);
    const { transactionId, quotaExceeded } = await addByHand();
    expect(quotaExceeded).toBe(false);
    expect(await quota()).toEqual({ count: 11, month: THIS_MONTH });

    await remove(transactionId);

    expect(await quota()).toEqual({ count: 10, month: THIS_MONTH });
  });

  it("gives nothing back for one added over the limit: the quota never counted it", async () => {
    const limit = PLANS.free.transactionLimit;
    await seedQuota(limit);
    const { transactionId, quotaExceeded } = await addByHand();
    expect(quotaExceeded).toBe(true);
    expect(await quota()).toEqual({ count: limit, month: THIS_MONTH });

    await remove(transactionId);

    expect(await stored(transactionId)).toBe(false);
    expect(await quota()).toEqual({ count: limit, month: THIS_MONTH });
  });

  it("gives nothing back for one added in an earlier month than the counter tracks", async () => {
    const { transactionId } = await addByHand();
    // Added in an earlier month: the counter has since started this one.
    await db.collection("transactions").doc(transactionId).update({ createdAt: IMPORTED_EARLIER });
    await seedQuota(4);

    await remove(transactionId);

    expect(await quota()).toEqual({ count: 4, month: THIS_MONTH });
  });

  it("removes the row's edit history and receipt searches", async () => {
    const { transactionId } = await addByHand();
    await db.collection("transactions").doc(transactionId).collection("history").doc("h-1").set({ userId: ME });
    await db.collection("transactions").doc(transactionId).collection("searches").doc("q-1").set({ userId: ME });

    await remove(transactionId);

    expect((await db.collection("transactions").doc(transactionId).collection("history").get()).size).toBe(0);
    expect((await db.collection("transactions").doc(transactionId).collection("searches").get()).size).toBe(0);
  });

  it("is still refused in a filed UVA period, and neither count moves", async () => {
    await seedCategory("private", 0);
    await seedQuota(10);
    const { transactionId } = await addByHand();
    await assign(transactionId, "private");
    await db.collection("uvaFiledRecords").doc().set({
      userId: ME,
      periodKey: "2026-Q3",
      period: { year: 2026, period: 3, type: "quarterly" },
      source: "mark-as-filed",
      filedAt: Timestamp.now(),
    });

    await expect(remove(transactionId)).rejects.toMatchObject({ message: expect.stringMatching(/2026-Q3/) });

    expect(await stored(transactionId)).toBe(true);
    expect(await categoryCount("private")).toBe(1);
    expect(await quota()).toEqual({ count: 11, month: THIS_MONTH });
  });
});

describe("the orphan cleanup (#839)", () => {
  async function seedOrphan(id: string, extra: Record<string, unknown> = {}) {
    await db.collection("transactions").doc(id).set({
      userId: ME,
      sourceId: "deleted-bank-account",
      amount: -4990,
      date: at("2026-09-10T00:00:00Z"),
      name: `Line ${id}`,
      fileIds: [],
      createdAt: IMPORTED_THIS_MONTH,
      ...extra,
    });
  }

  function cleanup() {
    return cleanupOrphanedTransactionsCallable.run({ data: { dryRun: false }, auth: AUTH } as never) as Promise<{
      deleted: number;
      keptClosed: number;
    }>;
  }

  beforeEach(async () => {
    await db.collection("sources").doc("s-live").set({ userId: ME, name: "Giro" });
  });

  it("lowers each No-document Category's count to the Transactions still holding it; a closed orphan stays counted", async () => {
    await closeThrough2024();
    await seedCategory("bank-fees", 4);
    await seedCategory("private", 1);
    await seedOrphan("t-fee-1", { noReceiptCategoryId: "bank-fees" });
    await seedOrphan("t-fee-2", { noReceiptCategoryId: "bank-fees" });
    await seedOrphan("t-private", { noReceiptCategoryId: "private" });
    // Closed: kept, and keeps its count.
    await seedOrphan("t-fee-closed", { date: at("2024-06-10T00:00:00Z"), noReceiptCategoryId: "bank-fees" });
    // On a Bank Account that exists: no orphan.
    await seedOrphan("t-fee-live", { sourceId: "s-live", noReceiptCategoryId: "bank-fees" });

    const res = await cleanup();

    expect(res).toMatchObject({ deleted: 3, keptClosed: 1 });
    expect(await stored("t-fee-closed")).toBe(true);
    expect(await categoryCount("bank-fees")).toBe(2);
    expect(await categoryCount("bank-fees")).toBe(await holding("bank-fees"));
    expect(await categoryCount("private")).toBe(0);
    expect(await categoryCount("private")).toBe(await holding("private"));
  });

  it("lowers the quota only by the orphans a counting writer stored in the month it tracks", async () => {
    await closeThrough2024();
    await seedQuota(10);
    await seedOrphan("t-new-1");
    await seedOrphan("t-new-2");
    await seedOrphan("t-old", { createdAt: IMPORTED_EARLIER });
    await seedOrphan("t-over", { quotaExceeded: true });
    await seedOrphan("t-sync", { importJobId: "sync_deleted-bank-account_1762940000000" });
    // Closed: kept, so not given back.
    await seedOrphan("t-closed", { date: at("2024-06-10T00:00:00Z") });

    const res = await cleanup();

    expect(res).toMatchObject({ deleted: 5, keptClosed: 1 });
    expect(await quota()).toEqual({ count: 8, month: THIS_MONTH });
  });
});
