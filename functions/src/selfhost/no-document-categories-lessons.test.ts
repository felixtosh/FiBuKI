/**
 * No-document Category teaching as stored jobs, and automatic assigns that do
 * not contend (#848), against the self-host database.
 *
 * The contention cases only show on real Postgres (CI's "Self-host suite (real
 * Postgres + real S3)"): there 177 of 200 rows stayed unassigned while each
 * row's transaction read the category. The in-memory PGlite runs one statement
 * at a time and passes either way.
 *
 * A lesson (a Partner's stored removal, the Partner's category learning, the
 * re-match) is stored with the assign or remove that causes it, in the same
 * transaction, then run once by the User's teaching queue; a run that fails or
 * times out leaves it for a bounded number of retries, and the five-minute
 * sweep resumes what a restart left behind. The model call behind learning is
 * the one thing stubbed.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/no-document-categories-lessons.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

const learn = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 })));
vi.mock("../matching/learnPartnerCategoryPatterns", () => ({ learnPartnerCategoryPatternsFor: learn }));

import {
  CATEGORY_LESSON_MAX_ATTEMPTS,
  categoryMatchWriter,
  setCategoryLessonTimeoutForTest,
  setCategoryLessonRetryDelayForTest,
  __forgetCategoryTeachingForTest,
  __pauseCategoryTeachingForTest,
  whenCategoryTeachingSettles,
} from "../noReceiptCategories/categories";
import {
  assignNoReceiptCategoryCallable,
  removeNoReceiptCategoryCallable,
  setNoReceiptCategoryForTransactionsCallable,
} from "../noReceiptCategories/callables";
import { processCategoryLessons } from "../noReceiptCategories/lessons";
import { deleteUserData } from "../user/deleteUserAccountCallable";

const db = getFirestore();
const USER = "lessons-user";

type Callable = { run: (r: never) => Promise<unknown> };
const call = (callable: unknown, data: Record<string, unknown>) =>
  (callable as Callable).run({ data, auth: { uid: USER, token: {} } } as never);

const tx = async (id: string) => (await db.collection("transactions").doc(id).get()).data()!;
const category = async (id: string) => (await db.collection("noReceiptCategories").doc(id).get()).data()!;
const partner = async (id: string) => (await db.collection("partners").doc(id).get()).data()!;
const lessons = async () => (await db.collection(`users/${USER}/categoryLessons`).get()).docs;
const answer = { patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 };

async function seedTransaction(id: string, data: Record<string, unknown> = {}) {
  await db.collection("transactions").doc(id).set({
    userId: USER,
    sourceId: "src-1",
    date: Timestamp.fromDate(new Date("2026-03-03T00:00:00Z")),
    amount: -1000,
    currency: "EUR",
    name: "Kontofuehrung",
    partner: "Erste Bank",
    partnerId: "p-1",
    fileIds: [],
    isComplete: false,
    noReceiptCategoryId: null,
    ...data,
  });
}

/** Each category's stored count against the Transactions that name it. */
async function counts() {
  const categories = await db.collection("noReceiptCategories").where("userId", "==", USER).get();
  const rows = await db.collection("transactions").where("userId", "==", USER).get();
  return categories.docs.map((c) => ({
    id: c.id,
    stored: c.data().transactionCount,
    actual: rows.docs.filter((r) => r.data().noReceiptCategoryId === c.id).length,
  }));
}

beforeEach(async () => {
  await whenCategoryTeachingSettles();
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  learn.mockReset();
  learn.mockResolvedValue(answer);
  await db.collection("partners").doc("p-1").set({ userId: USER, name: "Erste Bank" });
  await db.collection("noReceiptCategories").doc("c-fees").set({
    userId: USER,
    name: "Bank fees",
    templateId: "bank-fees",
    matchedPartnerIds: [],
    learnedPatterns: [],
    transactionCount: 0,
    isActive: true,
  });
  await seedTransaction("t1");
  await seedTransaction("t2");
});

afterEach(async () => {
  __pauseCategoryTeachingForTest(false);
  await whenCategoryTeachingSettles();
  setCategoryLessonTimeoutForTest();
  setCategoryLessonRetryDelayForTest();
});

describe("a lesson is stored with its write and run once (#848)", () => {
  it("the assign stores its lesson before it is taught, and the lesson goes once it ran", async () => {
    let release!: () => void;
    learn.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(answer))));

    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await vi.waitFor(() => expect(learn).toHaveBeenCalledTimes(1));

    const stored = await lessons();
    expect(stored).toHaveLength(1);
    expect(stored[0].data()).toMatchObject({ userId: USER, status: "running", attempts: 1, learn: { partnerId: "p-1", categoryId: "c-fees", transactionId: "t1" } });

    release();
    await whenCategoryTeachingSettles();
    expect(await lessons()).toHaveLength(0);
    expect(learn).toHaveBeenCalledTimes(1);
  });

  it("a lesson queued before a restart runs after it: one the process never started", async () => {
    // The process goes away right after the write: nothing teaches in it.
    __pauseCategoryTeachingForTest(true);
    await db.collection("transactions").doc("t2").update({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true });
    await db.collection("noReceiptCategories").doc("c-fees").update({ transactionCount: 1 });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await call(removeNoReceiptCategoryCallable, { transactionId: "t2" });
    await whenCategoryTeachingSettles();
    expect(learn).not.toHaveBeenCalled();
    expect((await lessons()).map((d) => d.data().status)).toEqual(["pending", "pending"]);

    // A new process: the sweep finds them.
    __forgetCategoryTeachingForTest();
    __pauseCategoryTeachingForTest(false);
    await processCategoryLessons.run();

    expect(learn).toHaveBeenCalledTimes(2);
    expect((await partner("p-1")).categoryManualRemovals).toEqual([expect.objectContaining({ transactionId: "t2", categoryId: "c-fees" })]);
    expect(await lessons()).toHaveLength(0);
    for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
  });

  it("a lesson queued before a restart runs after it: one the process was running", async () => {
    learn.mockImplementationOnce(() => new Promise<never>(() => undefined)); // the process dies in the model call
    setCategoryLessonTimeoutForTest(2_000); // so the dead run's timer ends with this test
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await vi.waitFor(() => expect(learn).toHaveBeenCalledTimes(1));
    const dead = __forgetCategoryTeachingForTest();

    // Not yet: the claim is fresh, the old process may still be at it.
    await processCategoryLessons.run();
    expect(learn).toHaveBeenCalledTimes(1);

    // Later: the claim is stale, and the new process takes the lesson over.
    const [stuck] = await lessons();
    await stuck.ref.update({ claimedAt: Timestamp.fromMillis(Date.now() - 60 * 60 * 1000) });
    await processCategoryLessons.run();

    expect(learn).toHaveBeenCalledTimes(2);
    expect(await lessons()).toHaveLength(0);

    // The old run gives up later; the lesson it held is already done and stays so.
    await dead;
    expect(await lessons()).toHaveLength(0);
    errors.mockRestore();
  });

  it("a timed-out model call leaves the lesson waiting for a retry, not done", async () => {
    learn.mockImplementation(() => new Promise<never>(() => undefined));
    setCategoryLessonTimeoutForTest(50);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await whenCategoryTeachingSettles();

    const [waiting] = await lessons();
    expect(waiting.data()).toMatchObject({ status: "pending", attempts: 1 });
    expect((waiting.data().notBefore as Timestamp).toMillis()).toBeGreaterThan(Date.now());
    expect(String(waiting.data().error)).toContain("did not finish");
    // Its retry is not due yet: the sweep leaves it.
    await processCategoryLessons.run();
    expect(learn).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it("a lesson that keeps failing is retried a bounded number of times, then kept as failed", async () => {
    learn.mockRejectedValue(new Error("model said no"));
    setCategoryLessonRetryDelayForTest(0);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await whenCategoryTeachingSettles();
    for (let i = 0; i < CATEGORY_LESSON_MAX_ATTEMPTS + 2; i++) await processCategoryLessons.run();

    expect(learn).toHaveBeenCalledTimes(CATEGORY_LESSON_MAX_ATTEMPTS);
    const [failed] = await lessons();
    expect(failed.data()).toMatchObject({ status: "failed", attempts: CATEGORY_LESSON_MAX_ATTEMPTS });
    // The write it follows stays done.
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: "c-fees" });
    errors.mockRestore();
  });

  it("a lesson run twice is harmless", async () => {
    __pauseCategoryTeachingForTest(true);
    await db.collection("transactions").doc("t2").update({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "manual", isComplete: true });
    await db.collection("noReceiptCategories").doc("c-fees").update({ transactionCount: 1 });
    await call(removeNoReceiptCategoryCallable, { transactionId: "t2" });
    await whenCategoryTeachingSettles();
    const [original] = await lessons();
    await db.collection(`users/${USER}/categoryLessons`).doc("copy").set(original.data());

    __pauseCategoryTeachingForTest(false);
    await processCategoryLessons.run();

    expect((await partner("p-1")).categoryManualRemovals).toHaveLength(1);
    expect(await lessons()).toHaveLength(0);
    for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
  });
});

describe("an older lesson cannot undo a newer choice (#848 review)", () => {
  const removals = async () => ((await partner("p-1")).categoryManualRemovals ?? []) as Array<{ transactionId: string }>;

  it("a removal's retry does not store the removal again after the User put the row back", async () => {
    await db.collection("transactions").doc("t2").update({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true });
    await db.collection("noReceiptCategories").doc("c-fees").update({ transactionCount: 1 });
    learn.mockImplementationOnce(() => new Promise<never>(() => undefined));
    setCategoryLessonTimeoutForTest(50);
    setCategoryLessonRetryDelayForTest(0);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    // The removal's lesson stores the Partner's removal, then its learning times out.
    await call(removeNoReceiptCategoryCallable, { transactionId: "t2" });
    await whenCategoryTeachingSettles();
    const [older] = await lessons();
    expect(older.data()).toMatchObject({ status: "pending", removal: { kind: "store" } });
    // The User puts it back: the removal goes again.
    await call(assignNoReceiptCategoryCallable, { transactionId: "t2", categoryId: "c-fees" });
    await whenCategoryTeachingSettles();
    expect(await removals()).toEqual([]);

    // The older lesson's retry, also one that slipped past being replaced, stores nothing.
    await db.collection(`users/${USER}/categoryLessons`).doc("older-copy").set({ ...older.data(), status: "pending", notBefore: null });
    await processCategoryLessons.run();
    expect(await removals()).toEqual([]);
    expect(await tx("t2")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "manual" });
    errors.mockRestore();
  });

  it("an assign's retry does not take back a removal the User made after it", async () => {
    learn.mockImplementationOnce(() => new Promise<never>(() => undefined));
    setCategoryLessonTimeoutForTest(50);
    setCategoryLessonRetryDelayForTest(0);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await whenCategoryTeachingSettles();
    const [older] = await lessons();
    expect(older.data()).toMatchObject({ status: "pending", removal: { kind: "clear" } });
    await call(removeNoReceiptCategoryCallable, { transactionId: "t1" });
    await whenCategoryTeachingSettles();
    expect((await removals()).map((r) => r.transactionId)).toEqual(["t1"]);

    await db.collection(`users/${USER}/categoryLessons`).doc("older-copy").set({ ...older.data(), status: "pending", notBefore: null });
    await processCategoryLessons.run();
    expect((await removals()).map((r) => r.transactionId)).toEqual(["t1"]);
    errors.mockRestore();
  });
});

describe("what a lesson leaves behind (#848 review)", () => {
  it("the account deletion deletes the User's lessons", async () => {
    __pauseCategoryTeachingForTest(true);
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    expect(await lessons()).toHaveLength(1);

    await deleteUserData(db as never, USER);

    expect(await lessons()).toHaveLength(0);
  });

  it("a lesson whose Partner is gone is done, not retried", async () => {
    __pauseCategoryTeachingForTest(true);
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await db.collection("partners").doc("p-1").delete();
    __pauseCategoryTeachingForTest(false);

    await processCategoryLessons.run();

    expect(learn).not.toHaveBeenCalled();
    expect(await lessons()).toHaveLength(0);
  });

  it("a failed lesson is dropped by the sweep once it expired", async () => {
    const col = db.collection(`users/${USER}/categoryLessons`);
    const failed = { userId: USER, batchId: "b", writeId: "w", status: "failed", attempts: 3, createdAt: Timestamp.now() };
    await col.doc("expired").set({ ...failed, expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await col.doc("kept").set({ ...failed, expiresAt: Timestamp.fromMillis(Date.now() + 60_000) });

    await processCategoryLessons.run();

    expect((await lessons()).map((d) => d.id)).toEqual(["kept"]);
  });
});

describe("a request's lessons are claimed when they run (#848 review)", () => {
  it("a later request waits unclaimed while an earlier one teaches", async () => {
    await db.collection("partners").doc("p-2").set({ userId: USER, name: "Bawag" });
    await db.collection("transactions").doc("t2").update({ partnerId: "p-2" });
    let release!: () => void;
    learn.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(answer))));

    // Two requests' lessons, both waiting when the run starts.
    __pauseCategoryTeachingForTest(true);
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t2", categoryId: "c-fees" });
    __pauseCategoryTeachingForTest(false);
    const sweep = processCategoryLessons.run();
    await vi.waitFor(() => expect(learn).toHaveBeenCalledTimes(1));

    // The first request teaches; the second is not claimed until its turn.
    const statuses = Object.fromEntries((await lessons()).map((d) => [d.id, d.data().status]));
    expect(Object.values(statuses).sort()).toEqual(["pending", "running"]);

    release();
    await sweep;
    await whenCategoryTeachingSettles();
    expect(learn).toHaveBeenCalledTimes(2);
    expect(await lessons()).toHaveLength(0);
  });

  it("a bulk edit above 500 rows learns each Partner and category once", async () => {
    const ids = Array.from({ length: 600 }, (_, i) => `bulk-${String(i).padStart(3, "0")}`);
    for (const id of ids) await seedTransaction(id);

    const result = await call(setNoReceiptCategoryForTransactionsCallable, { ids, categoryId: "c-fees" });
    await whenCategoryTeachingSettles();

    expect(result).toMatchObject({ success: 600, failed: 0 });
    expect(learn).toHaveBeenCalledTimes(1);
    expect(await lessons()).toHaveLength(0);
  }, 300_000);
});

describe("automatic assigns to one category do not contend (#848)", () => {
  it("200 Transactions matched at once all land in the category, counted", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `imp-${String(i).padStart(3, "0")}`);
    for (const id of ids) await seedTransaction(id);
    const match = [{ categoryId: "c-fees", templateId: "bank-fees" as const, confidence: 95, source: "partner" as const }];

    // As after an import: each row's own trigger runs its own writer, all at once.
    const results = await Promise.allSettled(
      ids.map(async (id) => {
        const writer = categoryMatchWriter(db, [], "category matching");
        const stored = await writer.write(db.collection("transactions").doc(id), await tx(id), match);
        await writer.flush();
        return stored;
      })
    );

    const rows = await Promise.all(ids.map(tx));
    const unassigned = rows.filter((r) => r.noReceiptCategoryId !== "c-fees").length;
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
    expect(unassigned).toBe(0);
    expect((await category("c-fees")).transactionCount).toBe(200);
    expect((await category("c-fees")).matchedPartnerIds).toEqual(["p-1"]);
    for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
  }, 120_000);

  it("the same rows matched twice at once are counted once", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `dup-${i}`);
    for (const id of ids) await seedTransaction(id);
    const match = [{ categoryId: "c-fees", templateId: "bank-fees" as const, confidence: 95, source: "partner" as const }];
    const before = await Promise.all(ids.map(tx));

    await Promise.allSettled(
      [...ids, ...ids].map(async (id, i) => {
        const writer = categoryMatchWriter(db, [], "category matching");
        await writer.write(db.collection("transactions").doc(id), before[i % ids.length], match);
        await writer.flush();
      })
    );

    expect((await category("c-fees")).transactionCount).toBe(40);
    for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
  }, 120_000);
});
