/**
 * The No-document Categories module at its interface (#629, #630, ADR-0016):
 * seed, assign, Receipt Lost, remove, recount, and every origin a category
 * change can come from (the screens' callables, MCP, the chat agent's bulk
 * edit, automatic matching), against the self-host in-memory database.
 *
 * What is asserted is what a User or a later surface sees: the Transaction's
 * fields and log, the category's count and removals, the Partner's stored
 * removals, and that learning and re-matching ran. The model call behind
 * learning is the one thing stubbed.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/no-document-categories.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

const learn = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 })));
vi.mock("../matching/learnPartnerCategoryPatterns", () => ({ learnPartnerCategoryPatternsFor: learn }));

import {
  assignNoReceiptCategoryToTransaction,
  assignReceiptLost,
  categoryMatchWriter,
  recountCategories,
  removeNoReceiptCategoryFromTransaction,
  removePartnerFromCategory,
  seedCategories,
  setCategoryLessonTimeoutForTest,
  unassignAutomaticCategory,
  whenCategoryTeachingSettles,
} from "../noReceiptCategories/categories";
import {
  assignNoReceiptCategoryCallable,
  assignReceiptLostCategoryCallable,
  removeNoReceiptCategoryCallable,
  removePartnerFromNoReceiptCategoryCallable,
  retriggerNoReceiptCategoriesCallable,
  seedNoReceiptCategoriesCallable,
  setNoReceiptCategoryForTransactionsCallable,
} from "../noReceiptCategories/callables";
import { NO_RECEIPT_CATEGORY_TEMPLATES } from "../noReceiptCategories/templates";
import { bulkUpdateTransactionsCallable } from "../transactions/bulkUpdateTransactions";
import { matchCategoriesForUser } from "../matching/matchCategories";
import { handleTool } from "../tools/handlers";
import { runToolCallable } from "../tools/runToolCallable";

const db = getFirestore();
const USER = "cat-user";
const OTHER = "cat-other";

type Callable = { run: (r: never) => Promise<unknown> };
const call = (callable: unknown, data: Record<string, unknown>, uid = USER) =>
  (callable as Callable).run({ data, auth: { uid, token: {} } } as never);
/** The chat agent's bulk edit: the shared tool, through runTool (#838). */
const agentBulk = (transactionIds: string[], categoryId: string | null) =>
  call(runToolCallable, { tool: "set_no_receipt_category_for_transactions", arguments: { transactionIds, categoryId } });

const tx = async (id: string) => (await db.collection("transactions").doc(id).get()).data()!;
const category = async (id: string) => (await db.collection("noReceiptCategories").doc(id).get()).data()!;
const partner = async (id: string) => (await db.collection("partners").doc(id).get()).data()!;
const lastLog = async (id: string) => ((await tx(id)).automationHistory as Array<Record<string, unknown>>).at(-1);

async function seedTransaction(id: string, data: Record<string, unknown> = {}, uid = USER) {
  await db.collection("transactions").doc(id).set({
    userId: uid,
    sourceId: "src-1",
    date: Timestamp.fromDate(new Date("2026-03-03T00:00:00Z")),
    amount: -1000,
    currency: "EUR",
    name: "Kontofuehrung",
    partner: "Erste Bank",
    fileIds: [],
    isComplete: false,
    noReceiptCategoryId: null,
    ...data,
  });
}

async function seedCategory(id: string, data: Record<string, unknown> = {}, uid = USER) {
  await db.collection("noReceiptCategories").doc(id).set({
    userId: uid,
    name: "Bank fees",
    templateId: "bank-fees",
    matchedPartnerIds: [],
    learnedPatterns: [],
    transactionCount: 0,
    isActive: true,
    ...data,
  });
}

/** Each of the User's categories: its stored count against the Transactions that name it. */
async function counts(uid = USER) {
  const categories = await db.collection("noReceiptCategories").where("userId", "==", uid).get();
  const rows = await db.collection("transactions").where("userId", "==", uid).get();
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
  learn.mockClear();
});

describe("seed", () => {
  it("gives the User one category per template, and nothing the second time", async () => {
    expect(await seedCategories(db, USER)).toEqual({ created: NO_RECEIPT_CATEGORY_TEMPLATES.length, skipped: 0, importing: false });
    expect(await seedCategories(db, USER)).toEqual({ created: 0, skipped: NO_RECEIPT_CATEGORY_TEMPLATES.length, importing: false });

    const stored = await db.collection("noReceiptCategories").where("userId", "==", USER).get();
    expect(stored.docs.map((d) => d.data().templateId).sort()).toEqual(NO_RECEIPT_CATEGORY_TEMPLATES.map((t) => t.id).sort());
    expect(stored.docs[0].data()).toMatchObject({ isActive: true, transactionCount: 0, matchedPartnerIds: [], learnedPatterns: [] });
  });

  it("two seeds at once leave one set", async () => {
    await Promise.all([seedCategories(db, USER), seedCategories(db, USER), call(seedNoReceiptCategoriesCallable, {})]);
    const stored = await db.collection("noReceiptCategories").where("userId", "==", USER).get();
    expect(stored.size).toBe(NO_RECEIPT_CATEGORY_TEMPLATES.length);
  });

  it("adds only what is missing, and keeps what the User has", async () => {
    await seedCategory("mine", { name: "Spesen", templateId: "bank-fees", transactionCount: 4 });
    const result = await seedCategories(db, USER);
    expect(result).toMatchObject({ created: NO_RECEIPT_CATEGORY_TEMPLATES.length - 1, skipped: 1 });
    expect(await category("mine")).toMatchObject({ name: "Spesen", transactionCount: 4 });
  });

  it("waits while a data import is running", async () => {
    await db.collection("userImports").doc("imp-1").set({ userId: USER, status: "importing" });
    expect(await call(seedNoReceiptCategoriesCallable, {})).toEqual({ created: 0, skipped: 0, importing: true });
    expect((await db.collection("noReceiptCategories").where("userId", "==", USER).get()).size).toBe(0);
  });

  it("seeds the caller only", async () => {
    await call(seedNoReceiptCategoriesCallable, {});
    expect((await db.collection("noReceiptCategories").where("userId", "==", OTHER).get()).size).toBe(0);
  });
});

describe("assign", () => {
  beforeEach(async () => {
    await seedCategory("c-fees");
    await seedCategory("c-private", { name: "Private", templateId: "private-personal", transactionCount: 1 });
    await db.collection("partners").doc("p-1").set({ userId: USER, name: "Erste Bank" });
    await seedTransaction("t1", { partnerId: "p-1" });
  });

  it("by the User: the Transaction is complete with it, counted, logged, and the Partner linked", async () => {
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy: "manual" });
    await whenCategoryTeachingSettles();

    expect(await tx("t1")).toMatchObject({
      noReceiptCategoryId: "c-fees",
      noReceiptCategoryTemplateId: "bank-fees",
      noReceiptCategoryMatchedBy: "manual",
      noReceiptCategoryConfidence: 100,
      isComplete: true,
    });
    expect(await lastLog("t1")).toMatchObject({ type: "category_assigned", actor: "manual" });
    expect(await category("c-fees")).toMatchObject({ transactionCount: 1, matchedPartnerIds: ["p-1"] });
    expect(learn).toHaveBeenCalledWith(USER, { partnerId: "p-1", categoryId: "c-fees", transactionId: "t1" });
  });

  it("an accepted suggestion counts and teaches, without linking the Partner", async () => {
    await db.collection("transactions").doc("t1").update({
      categorySuggestions: [{ categoryId: "c-fees", templateId: "bank-fees", confidence: 72, source: "partner" }],
    });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy: "suggestion" });
    await whenCategoryTeachingSettles();

    expect(await tx("t1")).toMatchObject({ noReceiptCategoryMatchedBy: "suggestion", noReceiptCategoryConfidence: 72 });
    expect(await category("c-fees")).toMatchObject({ transactionCount: 1, matchedPartnerIds: [] });
    expect(learn).toHaveBeenCalledTimes(1);
  });

  it("an automatic one counts and links the Partner, and teaches nothing", async () => {
    await assignNoReceiptCategoryToTransaction(db, USER, { transactionId: "t1", categoryId: "c-fees", matchedBy: "auto", confidence: 91 });
    await whenCategoryTeachingSettles();

    expect(await lastLog("t1")).toMatchObject({ type: "category_assigned", actor: "auto" });
    expect(await category("c-fees")).toMatchObject({ transactionCount: 1, matchedPartnerIds: ["p-1"] });
    expect(learn).not.toHaveBeenCalled();
  });

  it("moves the count off the category the Transaction had", async () => {
    await db.collection("transactions").doc("t1").update({ noReceiptCategoryId: "c-private", noReceiptCategoryMatchedBy: "manual" });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });

    expect((await category("c-private")).transactionCount).toBe(0);
    expect((await category("c-fees")).transactionCount).toBe(1);
  });

  it("confirming the category it already has is not one more Transaction", async () => {
    await assignNoReceiptCategoryToTransaction(db, USER, { transactionId: "t1", categoryId: "c-fees", matchedBy: "auto", confidence: 91 });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy: "manual" });
    expect((await category("c-fees")).transactionCount).toBe(1);
  });

  it("takes back a recorded removal, on the category and on the Partner", async () => {
    await db.collection("noReceiptCategories").doc("c-fees").update({
      manualRemovals: [{ transactionId: "t1", name: "x" }, { transactionId: "t-else", name: "y" }],
    });
    await db.collection("partners").doc("p-1").update({
      categoryManualRemovals: [
        { transactionId: "t1", categoryId: "c-fees", name: "x" },
        { transactionId: "t1", categoryId: "c-private", name: "x" },
      ],
    });

    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await whenCategoryTeachingSettles();

    expect((await category("c-fees")).manualRemovals).toEqual([{ transactionId: "t-else", name: "y" }]);
    expect((await partner("p-1")).categoryManualRemovals).toEqual([{ transactionId: "t1", categoryId: "c-private", name: "x" }]);
  });

  it("refuses another User's Transaction or category, and changes nothing", async () => {
    await seedTransaction("t-other", {}, OTHER);
    await seedCategory("c-other", {}, OTHER);

    await expect(call(assignNoReceiptCategoryCallable, { transactionId: "t-other", categoryId: "c-fees" })).rejects.toMatchObject({ code: "not-found" });
    await expect(call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-other" })).rejects.toMatchObject({ code: "not-found" });

    expect((await tx("t-other")).noReceiptCategoryId).toBeNull();
    expect((await tx("t1")).noReceiptCategoryId).toBeNull();
    expect((await category("c-other")).transactionCount).toBe(0);
    expect((await category("c-fees")).transactionCount).toBe(0);
  });
});

describe("Receipt Lost", () => {
  beforeEach(async () => {
    await seedTransaction("t1");
  });

  it("with a reason: the entry the UI reads, the count and a log line", async () => {
    await seedCategory("c-lost", { name: "Receipt Lost", templateId: "receipt-lost" });
    await call(assignReceiptLostCategoryCallable, { transactionId: "t1", reason: " lost in the taxi ", description: " ride to the airport " });

    const row = await tx("t1");
    expect(row).toMatchObject({
      noReceiptCategoryId: "c-lost",
      noReceiptCategoryTemplateId: "receipt-lost",
      noReceiptCategoryMatchedBy: "manual",
      noReceiptCategoryConfidence: 100,
      isComplete: true,
    });
    expect(Object.keys(row.receiptLostEntry).sort()).toEqual(["confirmed", "createdAt", "description", "reason"]);
    expect(row.receiptLostEntry).toMatchObject({ reason: "lost in the taxi", description: "ride to the airport", confirmed: true });
    expect(await lastLog("t1")).toMatchObject({ type: "category_assigned", actor: "manual" });
    expect((await category("c-lost")).transactionCount).toBe(1);
  });

  it.each([
    ["no reason", {}],
    ["an empty reason", { reason: "" }],
    ["a blank reason", { reason: "   " }],
    ["a reason that is no text", { reason: 7 }],
  ])("is refused with %s, and the Transaction stays as it was", async (_label, extra) => {
    await seedCategory("c-lost", { name: "Receipt Lost", templateId: "receipt-lost" });
    await expect(
      call(assignReceiptLostCategoryCallable, { transactionId: "t1", description: "ride", ...extra })
    ).rejects.toMatchObject({ code: "invalid-argument" });

    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: null, isComplete: false });
    expect((await tx("t1")).receiptLostEntry).toBeUndefined();
    expect((await category("c-lost")).transactionCount).toBe(0);
  });

  it("seeds the User's categories when they have none", async () => {
    await assignReceiptLost(db, USER, { transactionId: "t1", reason: "lost" });
    const row = await tx("t1");
    expect(row.noReceiptCategoryTemplateId).toBe("receipt-lost");
    expect(await category(row.noReceiptCategoryId)).toMatchObject({ userId: USER, templateId: "receipt-lost", transactionCount: 1 });
  });

  it("uses the caller's own category, whatever id the request names, and never another User's Transaction", async () => {
    await seedCategory("c-lost", { name: "Receipt Lost", templateId: "receipt-lost" });
    await seedCategory("c-other-lost", { name: "Receipt Lost", templateId: "receipt-lost" }, OTHER);
    await seedTransaction("t-other", {}, OTHER);

    await call(assignReceiptLostCategoryCallable, { transactionId: "t1", categoryId: "c-other-lost", reason: "lost" });
    expect((await tx("t1")).noReceiptCategoryId).toBe("c-lost");
    expect((await category("c-other-lost")).transactionCount).toBe(0);

    await expect(call(assignReceiptLostCategoryCallable, { transactionId: "t-other", reason: "lost" })).rejects.toMatchObject({ code: "not-found" });
    expect((await tx("t-other")).noReceiptCategoryId).toBeNull();
  });
});

describe("remove", () => {
  beforeEach(async () => {
    await seedCategory("c-fees", { transactionCount: 1 });
    await db.collection("partners").doc("p-1").set({ userId: USER, name: "Erste Bank" });
  });

  const assigned = (matchedBy: string | null, extra: Record<string, unknown> = {}) =>
    seedTransaction("t1", {
      partnerId: "p-1",
      reference: "Q1",
      noReceiptCategoryId: "c-fees",
      noReceiptCategoryTemplateId: "bank-fees",
      noReceiptCategoryMatchedBy: matchedBy,
      noReceiptCategoryConfidence: 91,
      receiptLostEntry: { reason: "r", description: "d", confirmed: true },
      categorySuggestions: [{ categoryId: "c-fees", templateId: "bank-fees", confidence: 91, source: "partner" }],
      isComplete: true,
      ...extra,
    });

  it.each(["auto", "suggestion"])("of an %s category: cleared, counted, recorded as a manual removal, and taught", async (matchedBy) => {
    await assigned(matchedBy);

    const said = await call(removeNoReceiptCategoryCallable, { transactionId: "t1" });
    await whenCategoryTeachingSettles();

    expect(said).toMatchObject({ removed: true, categoryId: "c-fees", matchedBy, partnerId: "p-1" });
    expect(await tx("t1")).toMatchObject({
      noReceiptCategoryId: null,
      noReceiptCategoryTemplateId: null,
      noReceiptCategoryMatchedBy: null,
      noReceiptCategoryConfidence: null,
      receiptLostEntry: null,
      isComplete: false,
    });
    expect(((await tx("t1")).automationHistory as Array<{ type: string }>).some((e) => e.type === "category_removed")).toBe(true);
    const stored = await category("c-fees");
    expect(stored.transactionCount).toBe(0);
    expect(stored.manualRemovals).toEqual([expect.objectContaining({ transactionId: "t1", partner: "Erste Bank", name: "Kontofuehrung" })]);
    expect((await partner("p-1")).categoryManualRemovals).toEqual([
      expect.objectContaining({ transactionId: "t1", categoryId: "c-fees", partner: "Erste Bank", name: "Kontofuehrung", reference: "Q1" }),
    ]);
    expect(learn).toHaveBeenCalledWith(USER, { partnerId: "p-1", categoryId: "c-fees", transactionId: "t1" });
    // Matching ran again for the Transaction: the removed category is not suggested back.
    expect((await tx("t1")).categorySuggestions).toEqual([]);
  });

  it("of a manual category: cleared and counted, the Partner taught, no manual removal on the category", async () => {
    await assigned("manual");

    await call(removeNoReceiptCategoryCallable, { transactionId: "t1" });
    await whenCategoryTeachingSettles();

    const stored = await category("c-fees");
    expect(stored.transactionCount).toBe(0);
    expect(stored.manualRemovals).toBeUndefined();
    expect((await partner("p-1")).categoryManualRemovals).toHaveLength(1);
    expect(learn).toHaveBeenCalledTimes(1);
  });

  it("does not record the same removal twice", async () => {
    await assigned("auto");
    await db.collection("noReceiptCategories").doc("c-fees").update({ manualRemovals: [{ transactionId: "t1", name: "before" }] });
    await db.collection("partners").doc("p-1").update({ categoryManualRemovals: [{ transactionId: "t1", categoryId: "c-fees", name: "before" }] });

    await call(removeNoReceiptCategoryCallable, { transactionId: "t1" });
    await whenCategoryTeachingSettles();

    expect((await category("c-fees")).manualRemovals).toEqual([{ transactionId: "t1", name: "before" }]);
    expect((await partner("p-1")).categoryManualRemovals).toEqual([{ transactionId: "t1", categoryId: "c-fees", name: "before" }]);
  });

  it("keeps a Transaction with a File complete", async () => {
    await assigned("manual", { fileIds: ["f-1"] });
    await call(removeNoReceiptCategoryCallable, { transactionId: "t1" });
    expect((await tx("t1")).isComplete).toBe(true);
  });

  it("without a Partner there is nothing to teach", async () => {
    await assigned("auto", { partnerId: null });
    await call(removeNoReceiptCategoryCallable, { transactionId: "t1" });
    await whenCategoryTeachingSettles();
    expect(learn).not.toHaveBeenCalled();
    expect((await category("c-fees")).manualRemovals).toHaveLength(1);
  });

  it("with nothing assigned changes nothing", async () => {
    await seedTransaction("t1", { partnerId: "p-1" });
    expect(await call(removeNoReceiptCategoryCallable, { transactionId: "t1" })).toMatchObject({ removed: false, categoryId: null });
    await whenCategoryTeachingSettles();
    expect((await tx("t1")).automationHistory).toBeUndefined();
    expect((await category("c-fees")).transactionCount).toBe(1);
    expect(learn).not.toHaveBeenCalled();
  });

  it("of a row that is going away teaches nothing", async () => {
    await assigned("auto");
    await removeNoReceiptCategoryFromTransaction(db, USER, "t1", "ai", { lessons: false });
    await whenCategoryTeachingSettles();

    const stored = await category("c-fees");
    expect(stored.transactionCount).toBe(0);
    expect(stored.manualRemovals).toBeUndefined();
    expect((await partner("p-1")).categoryManualRemovals).toBeUndefined();
    expect(learn).not.toHaveBeenCalled();
    // Matching did not run again: the stored suggestions are as they were.
    expect((await tx("t1")).categorySuggestions).toHaveLength(1);
  });

  it("refuses another User's Transaction", async () => {
    await seedCategory("c-other", { transactionCount: 1 }, OTHER);
    await seedTransaction("t-other", { noReceiptCategoryId: "c-other", noReceiptCategoryMatchedBy: "auto", isComplete: true }, OTHER);

    await expect(call(removeNoReceiptCategoryCallable, { transactionId: "t-other" })).rejects.toMatchObject({ code: "not-found" });
    expect(await tx("t-other")).toMatchObject({ noReceiptCategoryId: "c-other", isComplete: true });
    expect((await category("c-other")).transactionCount).toBe(1);
  });
});

describe("a category's Partners", () => {
  it("removing one leaves the others, and another User's category is refused", async () => {
    await seedCategory("c-fees", { matchedPartnerIds: ["p-1", "p-2"] });
    await seedCategory("c-other", { matchedPartnerIds: ["p-1"] }, OTHER);

    await call(removePartnerFromNoReceiptCategoryCallable, { categoryId: "c-fees", partnerId: "p-1" });
    expect((await category("c-fees")).matchedPartnerIds).toEqual(["p-2"]);

    await expect(call(removePartnerFromNoReceiptCategoryCallable, { categoryId: "c-other", partnerId: "p-1" })).rejects.toMatchObject({ code: "not-found" });
    await expect(removePartnerFromCategory(db, USER, "c-fees", "")).rejects.toMatchObject({ code: "invalid-argument" });
    expect((await category("c-other")).matchedPartnerIds).toEqual(["p-1"]);
  });
});

describe("recount", () => {
  it("sets each count to the category's Transactions and says how many changed", async () => {
    await seedCategory("c-fees", { transactionCount: 7 });
    await seedCategory("c-private", { name: "Private", templateId: "private-personal", transactionCount: 1 });
    await seedTransaction("t1", { noReceiptCategoryId: "c-fees" });
    await seedTransaction("t2", { noReceiptCategoryId: "c-fees" });
    await seedTransaction("t3", { noReceiptCategoryId: "c-private" });
    await seedTransaction("t-other", { noReceiptCategoryId: "c-fees" }, OTHER);

    expect(await recountCategories(db, USER)).toBe(1);
    expect((await category("c-fees")).transactionCount).toBe(2);
    expect((await category("c-private")).transactionCount).toBe(1);
  });

  it("the admin page's repair seeds, re-points and recounts the caller's categories", async () => {
    await seedCategory("c-fees", { transactionCount: 0 });
    await seedTransaction("t1", { noReceiptCategoryId: "c-fees" });
    await seedTransaction("t2", { noReceiptCategoryId: "gone", noReceiptCategoryTemplateId: "bank-fees", isComplete: true });
    await seedCategory("c-other", { transactionCount: 5 }, OTHER);

    const result = await call(retriggerNoReceiptCategoriesCallable, {});

    expect(result).toEqual({ created: NO_RECEIPT_CATEGORY_TEMPLATES.length - 1, migrated: 1, recalculated: 1 });
    expect((await tx("t2")).noReceiptCategoryId).toBe("c-fees");
    expect((await category("c-fees")).transactionCount).toBe(2);
    expect((await category("c-other")).transactionCount).toBe(5);
  });
});

describe("every other origin goes through the module (#630)", () => {
  beforeEach(async () => {
    await seedCategory("c-fees");
    await seedCategory("c-private", { name: "Private", templateId: "private-personal" });
    await db.collection("partners").doc("p-1").set({ userId: USER, name: "Erste Bank" });
  });

  it("MCP: an assign counts and teaches, a remove also records and teaches", async () => {
    await seedTransaction("t1", { partnerId: "p-1" });

    await handleTool(USER, "assign_no_receipt_category", { transactionId: "t1", categoryId: "c-fees" });
    await whenCategoryTeachingSettles();
    expect(await lastLog("t1")).toMatchObject({ type: "category_assigned", actor: "ai" });
    expect(await category("c-fees")).toMatchObject({ transactionCount: 1, matchedPartnerIds: ["p-1"] });
    expect(learn).toHaveBeenCalledTimes(1);

    await db.collection("transactions").doc("t1").update({ noReceiptCategoryMatchedBy: "auto" });
    await handleTool(USER, "remove_no_receipt_category", { transactionId: "t1" });
    await whenCategoryTeachingSettles();

    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: null, noReceiptCategoryConfidence: null, receiptLostEntry: null });
    const stored = await category("c-fees");
    expect(stored.transactionCount).toBe(0);
    expect(stored.manualRemovals).toEqual([expect.objectContaining({ transactionId: "t1" })]);
    expect((await partner("p-1")).categoryManualRemovals).toHaveLength(1);
    expect(learn).toHaveBeenCalledTimes(2);
  });

  it("the chat agent's bulk edit assigns and removes row by row, logged as AI", async () => {
    await seedTransaction("t1", { partnerId: "p-1" });
    await seedTransaction("t2");
    await seedTransaction("t-other", {}, OTHER);

    const assignedRows = await agentBulk(["t1", "t2", "t-other", "t-none"], "c-fees");
    await whenCategoryTeachingSettles();

    expect(assignedRows).toEqual({
      success: 2,
      failed: 2,
      errors: [{ id: "t-other", error: "Not found" }, { id: "t-none", error: "Not found" }],
    });
    expect(await tx("t2")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "manual", isComplete: true });
    expect(await lastLog("t2")).toMatchObject({ type: "category_assigned", actor: "ai" });
    expect((await tx("t-other")).noReceiptCategoryId).toBeNull();
    expect(await category("c-fees")).toMatchObject({ transactionCount: 2, matchedPartnerIds: ["p-1"] });
    expect(learn).toHaveBeenCalledTimes(1);

    const removedRows = await agentBulk(["t1", "t2"], null);
    await whenCategoryTeachingSettles();
    expect(removedRows).toMatchObject({ success: 2, failed: 0 });
    expect(await tx("t2")).toMatchObject({ noReceiptCategoryId: null, isComplete: false });
    for (const id of ["t1", "t2"]) {
      const removed = ((await tx(id)).automationHistory as Array<{ type: string; actor: string }>).filter((e) => e.type === "category_removed");
      expect(removed, id).toEqual([expect.objectContaining({ actor: "ai" })]);
    }
    // t1's Partner is linked to the category, so matching put it back by itself, as
    // after a removal on the screen; either way the count is the category's Transactions.
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto" });
    for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
  });

  it("the bulk edit refuses another User's category whole, and bad input", async () => {
    await seedCategory("c-other", {}, OTHER);
    await seedTransaction("t1");

    await expect(call(setNoReceiptCategoryForTransactionsCallable, { ids: ["t1"], categoryId: "c-other" })).rejects.toMatchObject({ code: "not-found" });
    await expect(call(setNoReceiptCategoryForTransactionsCallable, { ids: [], categoryId: "c-fees" })).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(call(setNoReceiptCategoryForTransactionsCallable, { ids: ["t1"], categoryId: "a/b" })).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(call(setNoReceiptCategoryForTransactionsCallable, { ids: ["t1"] })).rejects.toMatchObject({ code: "invalid-argument" });

    expect((await tx("t1")).noReceiptCategoryId).toBeNull();
    expect((await category("c-other")).transactionCount).toBe(0);
  });

  it("the bulk Transaction update no longer takes category fields", async () => {
    await seedTransaction("t1");
    for (const data of [
      { noReceiptCategoryId: "c-fees" },
      { noReceiptCategoryId: null },
      { noReceiptCategoryTemplateId: "bank-fees" },
      { noReceiptCategoryMatchedBy: "manual" },
    ]) {
      await expect(call(bulkUpdateTransactionsCallable, { ids: ["t1"], data })).rejects.toMatchObject({ code: "invalid-argument" });
    }
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: null, isComplete: false });
  });

  it("automatic matching counts what it assigns", async () => {
    await db.collection("noReceiptCategories").doc("c-fees").update({ matchedPartnerIds: ["p-1"] });
    await seedTransaction("t1", { partnerId: "p-1" });
    await seedTransaction("t2", { partnerId: "p-1" });
    await seedTransaction("t3");

    const result = await matchCategoriesForUser(USER, undefined, false);

    expect(result).toMatchObject({ autoMatched: 2 });
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true });
    expect(await lastLog("t1")).toMatchObject({ type: "category_matched", actor: "auto" });
    expect((await category("c-fees")).transactionCount).toBe(2);
    expect((await tx("t3")).noReceiptCategoryId).toBeNull();
  });

  it("automatic matching seeds a User who has no categories, instead of stopping", async () => {
    await seedTransaction("t-new", {}, OTHER);
    const result = await matchCategoriesForUser(OTHER, undefined, false);

    expect((await db.collection("noReceiptCategories").where("userId", "==", OTHER).get()).size).toBe(NO_RECEIPT_CATEGORY_TEMPLATES.length);
    expect(result.processed).toBe(1);
  });

  it("an automatic category a learned rule no longer covers is taken off and uncounted", async () => {
    await db.collection("noReceiptCategories").doc("c-fees").update({ transactionCount: 2 });
    await seedTransaction("t1", { noReceiptCategoryId: "c-fees", noReceiptCategoryTemplateId: "bank-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true });
    await seedTransaction("t2", { noReceiptCategoryId: "c-fees", noReceiptCategoryTemplateId: "bank-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true, fileIds: ["f-1"] });

    const rows = await db.collection("transactions").where("userId", "==", USER).get();
    expect(await unassignAutomaticCategory(db, rows.docs, "the learned rule no longer matches")).toBe(2);

    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: null, noReceiptCategoryConfidence: null, isComplete: false });
    expect(await tx("t2")).toMatchObject({ noReceiptCategoryId: null, isComplete: true });
    expect(await lastLog("t1")).toMatchObject({ type: "category_removed", actor: "auto" });
    expect((await category("c-fees")).transactionCount).toBe(0);
  });

  it("after UI, MCP, agent and automatic changes, each category's count equals its Transactions", async () => {
    await db.collection("noReceiptCategories").doc("c-private").update({ matchedPartnerIds: ["p-1"] });
    await seedCategory("c-lost", { name: "Receipt Lost", templateId: "receipt-lost" });
    for (const id of ["u1", "u2", "m1", "m2", "a1", "a2", "a3", "x1", "x2", "l1"]) {
      await seedTransaction(id, id.startsWith("x") ? { partnerId: "p-1" } : {});
    }

    // The screens.
    await call(assignNoReceiptCategoryCallable, { transactionId: "u1", categoryId: "c-fees" });
    await call(assignNoReceiptCategoryCallable, { transactionId: "u2", categoryId: "c-fees", matchedBy: "suggestion", confidence: 70 });
    await call(assignReceiptLostCategoryCallable, { transactionId: "l1", reason: "lost" });
    // MCP.
    await handleTool(USER, "assign_no_receipt_category", { transactionId: "m1", categoryId: "c-private" });
    await handleTool(USER, "assign_no_receipt_category", { transactionId: "m2", categoryId: "c-fees" });
    // The chat agent.
    await agentBulk(["a1", "a2", "a3"], "c-private");
    // Automatic matching.
    await matchCategoriesForUser(USER, ["x1", "x2"], false);
    // And changes of mind, from each surface.
    await call(removeNoReceiptCategoryCallable, { transactionId: "u1" });
    await handleTool(USER, "remove_no_receipt_category", { transactionId: "m1" });
    await agentBulk(["a1"], null);
    // And the User's own bulk edit from a screen.
    await call(setNoReceiptCategoryForTransactionsCallable, { ids: ["a3"], categoryId: "c-fees" });
    await call(assignNoReceiptCategoryCallable, { transactionId: "a2", categoryId: "c-fees" });
    await call(assignReceiptLostCategoryCallable, { transactionId: "m2", reason: "lost too" });
    await call(removeNoReceiptCategoryCallable, { transactionId: "x1" });
    await whenCategoryTeachingSettles();

    const now = await counts();
    for (const c of now) expect(c.stored, c.id).toBe(c.actual);
    // Matching also seeded the templates this User had no category for (#883); those hold nothing.
    expect(Object.fromEntries(now.filter((c) => c.actual > 0).map((c) => [c.id, c.actual]))).toEqual({ "c-fees": 3, "c-private": 1, "c-lost": 2 });
  });
});

describe("many rows in one request teach once (review B1)", () => {
  const ROWS = Array.from({ length: 30 }, (_, i) => `r${String(i).padStart(2, "0")}`);

  beforeEach(async () => {
    await seedCategory("c-fees");
    await db.collection("partners").doc("p-1").set({ userId: USER, name: "Erste Bank" });
    await db.collection("partners").doc("p-2").set({ userId: USER, name: "Bawag" });
  });

  it("a bulk assign of one Partner's rows runs that Partner's learning once", async () => {
    for (const id of ROWS) await seedTransaction(id, { partnerId: "p-1" });
    await seedTransaction("other-partner", { partnerId: "p-2" });
    await seedTransaction("no-partner");

    const result = await call(setNoReceiptCategoryForTransactionsCallable, { ids: [...ROWS, "other-partner", "no-partner"], categoryId: "c-fees" });
    await whenCategoryTeachingSettles();

    expect(result).toMatchObject({ success: 32, failed: 0 });
    expect(learn.mock.calls.map(([, pair]) => (pair as { partnerId: string }).partnerId).sort()).toEqual(["p-1", "p-2"]);
    expect((await category("c-fees")).transactionCount).toBe(32);
  });

  it("a bulk remove stores every row's removal on the Partner, learns once and re-matches once", async () => {
    for (const id of ROWS) {
      await seedTransaction(id, { partnerId: "p-1", noReceiptCategoryId: "c-fees", noReceiptCategoryTemplateId: "bank-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true });
    }
    await db.collection("noReceiptCategories").doc("c-fees").update({ transactionCount: 30, matchedPartnerIds: ["p-1"] });

    const result = await call(setNoReceiptCategoryForTransactionsCallable, { ids: ROWS, categoryId: null });
    await whenCategoryTeachingSettles();

    expect(result).toMatchObject({ success: 30, failed: 0 });
    expect(learn).toHaveBeenCalledTimes(1);
    const stored = (await partner("p-1")).categoryManualRemovals as Array<{ transactionId: string }>;
    expect(stored.map((r) => r.transactionId).sort()).toEqual(ROWS);
    expect(((await category("c-fees")).manualRemovals as Array<{ transactionId: string }>).map((r) => r.transactionId).sort()).toEqual(ROWS);
    // The recorded removals keep matching from putting any of them back.
    for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
    expect((await category("c-fees")).transactionCount).toBe(0);
  });

  it("removals of one Partner's rows made at once all land on the Partner", async () => {
    const some = ROWS.slice(0, 12);
    for (const id of some) {
      await seedTransaction(id, { partnerId: "p-1", noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "manual", isComplete: true });
    }
    await db.collection("noReceiptCategories").doc("c-fees").update({ transactionCount: 12 });

    await Promise.all(some.map((id) => call(removeNoReceiptCategoryCallable, { transactionId: id })));
    await whenCategoryTeachingSettles();

    const stored = (await partner("p-1")).categoryManualRemovals as Array<{ transactionId: string }>;
    expect(stored.map((r) => r.transactionId).sort()).toEqual(some);
    expect((await category("c-fees")).transactionCount).toBe(0);
  });

  it("a write told not to teach teaches nothing, assign or remove", async () => {
    await seedTransaction("t1", { partnerId: "p-1" });
    await db.collection("partners").doc("p-1").update({ categoryManualRemovals: [{ transactionId: "t1", categoryId: "c-fees", name: "x" }] });

    await assignNoReceiptCategoryToTransaction(db, USER, { transactionId: "t1", categoryId: "c-fees", matchedBy: "manual" }, { lessons: false });
    await whenCategoryTeachingSettles();

    expect(learn).not.toHaveBeenCalled();
    expect((await partner("p-1")).categoryManualRemovals).toHaveLength(1);
    expect((await category("c-fees")).transactionCount).toBe(1);
  });
});

describe("a count moves only when the row's category changes (review B2, B3)", () => {
  beforeEach(async () => {
    await seedCategory("c-fees");
    await seedCategory("c-lost", { name: "Receipt Lost", templateId: "receipt-lost" });
    await db.collection("partners").doc("p-1").set({ userId: USER, name: "Erste Bank" });
    await seedTransaction("t1", { partnerId: "p-1" });
  });
  const count = async (id: string) => (await category(id)).transactionCount;

  it("assigning twice, one after the other or at once, counts once", async () => {
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    expect(await count("c-fees")).toBe(1);

    await seedTransaction("t2");
    await Promise.all(Array.from({ length: 6 }, () => call(assignNoReceiptCategoryCallable, { transactionId: "t2", categoryId: "c-fees" })));
    expect(await count("c-fees")).toBe(2);
  });

  it("Receipt Lost and a removal, each made at once several times, count once", async () => {
    await Promise.all(Array.from({ length: 5 }, () => call(assignReceiptLostCategoryCallable, { transactionId: "t1", reason: "lost" })));
    expect(await count("c-lost")).toBe(1);

    await Promise.all(Array.from({ length: 5 }, () => call(removeNoReceiptCategoryCallable, { transactionId: "t1" })));
    await whenCategoryTeachingSettles();
    expect(await count("c-lost")).toBe(0);
  });

  it("a row named several times is one row: the bulk edit, and automatic matching", async () => {
    const bulk = await call(setNoReceiptCategoryForTransactionsCallable, { ids: ["t1", "t1", "t1"], categoryId: "c-fees" });
    expect(bulk).toMatchObject({ success: 1, failed: 0 });
    expect(await count("c-fees")).toBe(1);

    await db.collection("noReceiptCategories").doc("c-fees").update({ matchedPartnerIds: ["p-1"] });
    await seedTransaction("t2", { partnerId: "p-1" });
    const matched = await matchCategoriesForUser(USER, ["t2", "t2", "t2"], false);
    expect(matched).toMatchObject({ processed: 1, autoMatched: 1 });
    expect(await count("c-fees")).toBe(2);
  });

  it("automatic matching does not count a row that got a category since it was read", async () => {
    const stale = await tx("t1");
    await call(assignReceiptLostCategoryCallable, { transactionId: "t1", reason: "lost" });

    const writer = categoryMatchWriter(db, [], "category matching");
    const stored = await writer.write(db.collection("transactions").doc("t1"), stale, [
      { categoryId: "c-fees", templateId: "bank-fees", confidence: 95, source: "partner" },
    ]);
    await writer.flush();

    expect(stored).toBe("none");
    expect((await tx("t1")).noReceiptCategoryId).toBe("c-lost");
    expect(await count("c-fees")).toBe(0);
    expect(await count("c-lost")).toBe(1);
  });

  it("automatic matching skips a category that is gone or another User's, and commits the rest", async () => {
    await seedCategory("c-other", {}, OTHER);
    await seedTransaction("t2");
    await seedTransaction("t3");
    const writer = categoryMatchWriter(db, [], "category matching");
    const match = (categoryId: string) => [{ categoryId, templateId: "bank-fees" as const, confidence: 95, source: "partner" as const }];

    expect(await writer.write(db.collection("transactions").doc("t1"), await tx("t1"), match("c-gone"))).toBe("none");
    expect(await writer.write(db.collection("transactions").doc("t2"), await tx("t2"), match("c-other"))).toBe("none");
    expect(await writer.write(db.collection("transactions").doc("t3"), await tx("t3"), match("c-fees"))).toBe("assigned");
    await writer.flush();

    expect((await tx("t1")).noReceiptCategoryId).toBeNull();
    expect((await tx("t2")).noReceiptCategoryId).toBeNull();
    expect((await tx("t3")).noReceiptCategoryId).toBe("c-fees");
    expect(await count("c-other")).toBe(0);
    expect(await count("c-fees")).toBe(1);
  });

  it("the automatic unassign survives a deleted category, and leaves a row the User confirmed since", async () => {
    const auto = { noReceiptCategoryTemplateId: "bank-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true };
    await seedTransaction("a1", { ...auto, noReceiptCategoryId: "c-gone" });
    await seedTransaction("a2", { ...auto, noReceiptCategoryId: "c-fees" });
    await seedTransaction("a3", { ...auto, noReceiptCategoryId: "c-fees" });
    await db.collection("noReceiptCategories").doc("c-fees").update({ transactionCount: 2 });
    const rows = await db.collection("transactions").where("userId", "==", USER).where("noReceiptCategoryMatchedBy", "==", "auto").get();
    // The User confirms a3 after the rows were read.
    await call(assignNoReceiptCategoryCallable, { transactionId: "a3", categoryId: "c-fees", matchedBy: "manual" });

    expect(await unassignAutomaticCategory(db, rows.docs, "the learned rule no longer matches")).toBe(2);

    expect((await tx("a1")).noReceiptCategoryId).toBeNull();
    expect((await tx("a2")).noReceiptCategoryId).toBeNull();
    expect(await tx("a3")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "manual" });
    expect(await count("c-fees")).toBe(1);
  });

  it("assigning over a category that is gone moves the row and lowers nothing", async () => {
    await db.collection("transactions").doc("t1").update({ noReceiptCategoryId: "c-gone", noReceiptCategoryMatchedBy: "manual" });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees" });
    expect((await tx("t1")).noReceiptCategoryId).toBe("c-fees");
    expect(await count("c-fees")).toBe(1);
  });
});

describe("seeding only ever creates (review B4)", () => {
  it("a seeded id that is taken by a live category is left exactly as it is", async () => {
    // The row a concurrent seed, or the User since, made: live, counted, renamed.
    const taken = { userId: USER, templateId: "bank-fees-as-renamed", name: "Spesen", transactionCount: 5, isActive: true, matchedPartnerIds: ["p-1"] };
    await db.collection("noReceiptCategories").doc(`${USER}_bank-fees`).set(taken);

    await seedCategories(db, USER);

    expect(await category(`${USER}_bank-fees`)).toEqual(taken);
  });

  it("a seeded id taken by a category that is no longer active keeps that row, and the template gets a new one", async () => {
    const retired = { userId: USER, templateId: "bank-fees", name: "Old fees", transactionCount: 9, isActive: false };
    await db.collection("noReceiptCategories").doc(`${USER}_bank-fees`).set(retired);

    expect(await seedCategories(db, USER)).toMatchObject({ created: NO_RECEIPT_CATEGORY_TEMPLATES.length });

    expect(await category(`${USER}_bank-fees`)).toEqual(retired);
    const live = await db.collection("noReceiptCategories").where("userId", "==", USER).where("isActive", "==", true).get();
    expect(live.docs.filter((d) => d.data().templateId === "bank-fees")).toHaveLength(1);
    expect(live.size).toBe(NO_RECEIPT_CATEGORY_TEMPLATES.length);
  });
});

describe("teaching is queued per User, and a lesson that hangs is given up on (review round 2)", () => {
  /** Learning for `stuckPartner` never answers; every other call answers at once. */
  function hangFor(stuckPartner: string) {
    learn.mockImplementation((...args: unknown[]) =>
      (args[1] as { partnerId: string }).partnerId === stuckPartner
        ? new Promise<never>(() => undefined)
        : Promise.resolve({ patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 })
    );
  }
  const learnedFor = () => learn.mock.calls.map(([uid, pair]) => `${uid}:${(pair as { partnerId: string }).partnerId}`);

  beforeEach(async () => {
    await seedCategory("c-fees");
    await seedCategory("c-other", {}, OTHER);
    await db.collection("partners").doc("p-stuck").set({ userId: USER, name: "Stuck" });
    await db.collection("partners").doc("p-next").set({ userId: USER, name: "Next" });
    await db.collection("partners").doc("p-theirs").set({ userId: OTHER, name: "Theirs" });
    await seedTransaction("t-stuck", { partnerId: "p-stuck" });
    await seedTransaction("t-next", { partnerId: "p-next" });
    await seedTransaction("t-theirs", { partnerId: "p-theirs" }, OTHER);
  });

  afterEach(async () => {
    // The hung lesson is given up on after its timeout, so no run outlives its test.
    await whenCategoryTeachingSettles();
    setCategoryLessonTimeoutForTest();
    learn.mockReset();
    learn.mockResolvedValue({ patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 });
  });

  it("a lesson that never settles does not block another User's lesson", async () => {
    hangFor("p-stuck");
    // Long enough that everything below happens while the lesson still hangs.
    setCategoryLessonTimeoutForTest(1_500);
    await call(assignNoReceiptCategoryCallable, { transactionId: "t-stuck", categoryId: "c-fees" });
    await vi.waitFor(() => expect(learnedFor()).toEqual([`${USER}:p-stuck`]));

    await call(assignNoReceiptCategoryCallable, { transactionId: "t-theirs", categoryId: "c-other" }, OTHER);

    // The other User's learning ran while the first User's is still hanging.
    await vi.waitFor(() => expect(learnedFor()).toEqual([`${USER}:p-stuck`, `${OTHER}:p-theirs`]));
    // The same User's next lesson waits behind the hung one.
    await call(assignNoReceiptCategoryCallable, { transactionId: "t-next", categoryId: "c-fees" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(learnedFor()).toEqual([`${USER}:p-stuck`, `${OTHER}:p-theirs`]);
  });

  it("after the timeout the same User's next lesson runs", async () => {
    hangFor("p-stuck");
    setCategoryLessonTimeoutForTest(80);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await call(assignNoReceiptCategoryCallable, { transactionId: "t-stuck", categoryId: "c-fees" });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t-next", categoryId: "c-fees" });
    await whenCategoryTeachingSettles();

    expect(learnedFor()).toEqual([`${USER}:p-stuck`, `${USER}:p-next`]);
    expect(errors.mock.calls.map((c) => String(c[0])).some((line) => line.includes("did not finish within 80 ms"))).toBe(true);
    errors.mockRestore();
  });

  it("a lesson that throws does not skip the ones after it, in its run or the next", async () => {
    learn.mockImplementation((...args: unknown[]) =>
      (args[1] as { partnerId: string }).partnerId === "p-stuck"
        ? Promise.reject(new Error("model said no"))
        : Promise.resolve({ patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 })
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await call(setNoReceiptCategoryForTransactionsCallable, { ids: ["t-stuck", "t-next"], categoryId: "c-fees" });
    await seedTransaction("t-later", { partnerId: "p-next" });
    await call(removeNoReceiptCategoryCallable, { transactionId: "t-next" });
    await whenCategoryTeachingSettles();

    expect(learnedFor()).toEqual([`${USER}:p-stuck`, `${USER}:p-next`, `${USER}:p-next`]);
    expect((await partner("p-next")).categoryManualRemovals).toHaveLength(1);
    errors.mockRestore();
  });
});
