/**
 * Who made a category write is the server's to say (#838, #665): each surface
 * that reaches the No-document Categories module, and what the Transaction's
 * log and the teaching record for it. Nothing in a request body says who
 * called.
 *
 *   the screens (a callable, the User's session)      manual (an accepted suggestion: suggestion)
 *   the chat agent (runTool) and MCP (handleTool)     ai
 *   automatic category matching (server only)         auto, and it teaches nothing
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/no-document-categories-callers.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

const learn = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 })));
vi.mock("../matching/learnPartnerCategoryPatterns", () => ({ learnPartnerCategoryPatternsFor: learn }));

import { whenCategoryTeachingSettles } from "../noReceiptCategories/categories";
import {
  assignNoReceiptCategoryCallable,
  setNoReceiptCategoryForTransactionsCallable,
} from "../noReceiptCategories/callables";
import { runToolCallable } from "../tools/runToolCallable";
import { handleTool } from "../tools/handlers";
import { matchCategoriesForUser } from "../matching/matchCategories";

const db = getFirestore();
const USER = "callers-user";

type Callable = { run: (r: never) => Promise<unknown> };
const call = (callable: unknown, data: Record<string, unknown>) =>
  (callable as Callable).run({ data, auth: { uid: USER, token: {} } } as never);

const tx = async (id: string) => (await db.collection("transactions").doc(id).get()).data()!;
const lastLog = async (id: string) => ((await tx(id)).automationHistory as Array<Record<string, unknown>> | undefined)?.at(-1);
const category = async (id: string) => (await db.collection("noReceiptCategories").doc(id).get()).data()!;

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

beforeEach(async () => {
  await whenCategoryTeachingSettles();
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  learn.mockClear();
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

describe("the screens' assign: the User's, whatever the body says", () => {
  it("refuses matchedBy auto from a request: nothing is written, nothing skips teaching", async () => {
    await expect(
      call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy: "auto", confidence: 91 })
    ).rejects.toMatchObject({ code: "invalid-argument" });
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: null, isComplete: false });
    expect(await lastLog("t1")).toBeUndefined();
    expect((await category("c-fees")).transactionCount).toBe(0);
  });

  it("refuses a matchedBy that is no User's choice", async () => {
    for (const matchedBy of ["ai", "AUTO", 7]) {
      await expect(
        call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy })
      ).rejects.toMatchObject({ code: "invalid-argument" });
    }
    expect((await tx("t1")).noReceiptCategoryId).toBeNull();
  });

  it("a pick is logged manual and teaches; a confidence in the body is ignored", async () => {
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy: "manual", confidence: 3 });
    await whenCategoryTeachingSettles();

    expect(await tx("t1")).toMatchObject({ noReceiptCategoryMatchedBy: "manual", noReceiptCategoryConfidence: 100 });
    expect(await lastLog("t1")).toMatchObject({ type: "category_assigned", actor: "manual" });
    expect(learn).toHaveBeenCalledTimes(1);
  });

  it("an accepted suggestion keeps the stored suggestion's confidence, not the body's", async () => {
    await db.collection("transactions").doc("t1").update({
      categorySuggestions: [{ categoryId: "c-fees", templateId: "bank-fees", confidence: 72, source: "partner" }],
    });
    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy: "suggestion", confidence: 5 });
    await whenCategoryTeachingSettles();

    expect(await tx("t1")).toMatchObject({ noReceiptCategoryMatchedBy: "suggestion", noReceiptCategoryConfidence: 72 });
    expect(await lastLog("t1")).toMatchObject({ type: "category_assigned", actor: "suggestion", confidence: 72 });
    expect(learn).toHaveBeenCalledTimes(1);
  });

  it("confirming an automatic category makes it the User's and keeps its confidence", async () => {
    await db.collection("noReceiptCategories").doc("c-fees").update({ matchedPartnerIds: ["p-1"] });
    await matchCategoriesForUser(USER, ["t1"], false);
    const auto = await tx("t1");
    expect(auto.noReceiptCategoryMatchedBy).toBe("auto");

    await call(assignNoReceiptCategoryCallable, { transactionId: "t1", categoryId: "c-fees", matchedBy: "manual", confidence: 1 });
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryMatchedBy: "manual", noReceiptCategoryConfidence: auto.noReceiptCategoryConfidence });
    expect((await category("c-fees")).transactionCount).toBe(1);
  });
});

describe("the bulk edit: the User's from the screens, the assistant's through runTool", () => {
  it("the bulk callable, called with the User's session, logs every row manual", async () => {
    await call(setNoReceiptCategoryForTransactionsCallable, { ids: ["t1", "t2"], categoryId: "c-fees" });
    for (const id of ["t1", "t2"]) expect(await lastLog(id), id).toMatchObject({ type: "category_assigned", actor: "manual" });

    await call(setNoReceiptCategoryForTransactionsCallable, { ids: ["t1"], categoryId: null });
    expect(await lastLog("t1")).toMatchObject({ type: "category_removed", actor: "manual" });
  });

  it("the chat agent's bulk edit, through runTool, logs every row ai and teaches once", async () => {
    const result = await call(runToolCallable, {
      tool: "set_no_receipt_category_for_transactions",
      arguments: { transactionIds: ["t1", "t2", "t-none"], categoryId: "c-fees" },
    });
    await whenCategoryTeachingSettles();

    expect(result).toEqual({ success: 2, failed: 1, errors: [{ id: "t-none", error: "Not found" }] });
    for (const id of ["t1", "t2"]) {
      expect(await tx(id), id).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "manual" });
      expect(await lastLog(id), id).toMatchObject({ type: "category_assigned", actor: "ai" });
    }
    expect((await category("c-fees")).transactionCount).toBe(2);
    expect(learn).toHaveBeenCalledTimes(1);

    await call(runToolCallable, {
      tool: "set_no_receipt_category_for_transactions",
      arguments: { transactionIds: ["t2"], categoryId: null },
    });
    expect(await tx("t2")).toMatchObject({ noReceiptCategoryId: null });
    const removed = ((await tx("t2")).automationHistory as Array<{ type: string; actor: string }>).filter((e) => e.type === "category_removed");
    expect(removed).toEqual([expect.objectContaining({ actor: "ai" })]);
  });

  it("an actor or a matchedBy in the tool's arguments is just an argument", async () => {
    await call(runToolCallable, {
      tool: "set_no_receipt_category_for_transactions",
      arguments: { transactionIds: ["t1"], categoryId: "c-fees", actor: "manual", matchedBy: "auto" },
    });
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryMatchedBy: "manual" });
    expect(await lastLog("t1")).toMatchObject({ actor: "ai" });
  });

  it("MCP's bulk edit is ai too, and refuses bad input", async () => {
    await handleTool(USER, "set_no_receipt_category_for_transactions", { transactionIds: ["t1"], categoryId: "c-fees" });
    expect(await lastLog("t1")).toMatchObject({ type: "category_assigned", actor: "ai" });

    await expect(handleTool(USER, "set_no_receipt_category_for_transactions", { transactionIds: [], categoryId: "c-fees" })).rejects.toThrow();
    await expect(handleTool(USER, "set_no_receipt_category_for_transactions", { transactionIds: ["t2"] })).rejects.toThrow();
    await expect(handleTool(USER, "set_no_receipt_category_for_transactions", { transactionIds: ["t2"], categoryId: "c-gone" })).rejects.toThrow(/not found/i);
    expect((await tx("t2")).noReceiptCategoryId).toBeNull();
  });
});

describe("single assigns from the assistant and from matching", () => {
  it("MCP and the chat agent's single assign are ai; a matchedBy argument changes nothing", async () => {
    await handleTool(USER, "assign_no_receipt_category", { transactionId: "t1", categoryId: "c-fees", matchedBy: "auto", confidence: 91 });
    expect(await tx("t1")).toMatchObject({ noReceiptCategoryMatchedBy: "manual", noReceiptCategoryConfidence: 100 });
    expect(await lastLog("t1")).toMatchObject({ actor: "ai" });

    await call(runToolCallable, { tool: "assign_no_receipt_category", arguments: { transactionId: "t2", categoryId: "c-fees", matchedBy: "auto" } });
    expect(await tx("t2")).toMatchObject({ noReceiptCategoryMatchedBy: "manual" });
    expect(await lastLog("t2")).toMatchObject({ actor: "ai" });
  });

  it("automatic matching assigns as auto, on the server, and teaches nothing", async () => {
    await db.collection("noReceiptCategories").doc("c-fees").update({ matchedPartnerIds: ["p-1"] });
    await matchCategoriesForUser(USER, ["t1"], false);
    await whenCategoryTeachingSettles();

    expect(await tx("t1")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto" });
    expect(await lastLog("t1")).toMatchObject({ actor: "auto" });
    expect(learn).not.toHaveBeenCalled();
  });
});
