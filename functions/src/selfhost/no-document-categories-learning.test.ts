/**
 * What an assign and a remove teach, run for real (#629, #630): the Partner's
 * category learning, its cascade and the re-match, from each surface, against
 * the self-host in-memory database. Only the model is stubbed: it answers the
 * pattern engine's prompts with one fixed pattern, and everything the answer
 * sets off (the dry run, the rule on the Partner, the automatic unassign, the
 * re-match, the counts) is the application's own code.
 *
 * no-document-categories.test.ts covers the module's rules with learning
 * replaced by a spy; this file is where "teaches" means it happened.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/no-document-categories-learning.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";
process.env.GOOGLE_CLOUD_PROJECT = process.env.GOOGLE_CLOUD_PROJECT || "learning-test";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

const model = vi.hoisted(() => ({
  prompts: [] as string[],
  // What the model proposes for the Partner's Transactions in the category.
  pattern: "*kontofuehrung*",
}));
vi.mock("@google-cloud/vertexai", () => ({
  VertexAI: class {
    getGenerativeModel() {
      return {
        generateContent: async (request: { contents: Array<{ parts: Array<{ text: string }> }> }) => {
          model.prompts.push(request.contents[0].parts[0].text);
          const text = JSON.stringify({ patterns: [{ pattern: model.pattern, confidence: 95, reasoning: "the bank's fee line" }] });
          return { response: { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } };
        },
      };
    }
  },
}));

import { whenCategoryTeachingSettles } from "../noReceiptCategories/categories";
import {
  assignNoReceiptCategoryCallable,
  removeNoReceiptCategoryCallable,
  setNoReceiptCategoryForTransactionsCallable,
} from "../noReceiptCategories/callables";
import { handleTool } from "../tools/handlers";
import { runToolCallable } from "../tools/runToolCallable";

const db = getFirestore();
const USER = "learn-chain-user";

type Callable = { run: (r: never) => Promise<unknown> };
const call = (callable: unknown, data: Record<string, unknown>) =>
  (callable as Callable).run({ data, auth: { uid: USER, token: {} } } as never);

const tx = async (id: string) => (await db.collection("transactions").doc(id).get()).data()!;
const partner = async () => (await db.collection("partners").doc("p-1").get()).data()!;
const category = async (id: string) => (await db.collection("noReceiptCategories").doc(id).get()).data()!;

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

async function seedTransaction(id: string, name: string) {
  await db.collection("transactions").doc(id).set({
    userId: USER,
    sourceId: "src-1",
    date: Timestamp.fromDate(new Date("2026-03-03T00:00:00Z")),
    amount: -490,
    currency: "EUR",
    name,
    partner: "Erste Bank",
    partnerId: "p-1",
    partnerType: "user",
    fileIds: [],
    isComplete: false,
    noReceiptCategoryId: null,
  });
}

beforeEach(async () => {
  await whenCategoryTeachingSettles();
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  model.prompts.length = 0;
  model.pattern = "*kontofuehrung*";
  await db.collection("partners").doc("p-1").set({ userId: USER, name: "Erste Bank", isActive: true });
  await db.collection("noReceiptCategories").doc("c-fees").set({
    userId: USER,
    name: "Bank fees",
    templateId: "bank-fees",
    matchedPartnerIds: [],
    learnedPatterns: [],
    transactionCount: 0,
    isActive: true,
  });
  await seedTransaction("fee-1", "Kontofuehrung Q1");
  await seedTransaction("fee-2", "Kontofuehrung Q2");
  await seedTransaction("fee-3", "Kontofuehrung Q3");
  await seedTransaction("rent", "Miete Buero");
});

/** What every surface's assign must leave behind once it has taught. */
async function expectLearnedAndRematched() {
  await whenCategoryTeachingSettles();
  // The model was asked, and its pattern is the Partner's rule for the category.
  expect(model.prompts.length).toBeGreaterThan(0);
  const rules = (await partner()).categoryMatchRules as Array<{ categoryId: string; patterns: string[]; sourceTransactionIds: string[] }>;
  expect(rules).toEqual([expect.objectContaining({ categoryId: "c-fees", patterns: ["*kontofuehrung*"], sourceTransactionIds: ["fee-1"] })]);
  // The re-match that follows learning put the Partner's other fee lines in the
  // category by the rule, and left the line the rule does not cover alone.
  for (const id of ["fee-2", "fee-3"]) {
    expect(await tx(id), id).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto", isComplete: true });
    expect((await tx(id)).categorySuggestions[0], id).toMatchObject({ categoryId: "c-fees", source: "partner_rule" });
  }
  expect((await tx("rent")).noReceiptCategoryId).toBeNull();
  expect((await category("c-fees")).transactionCount).toBe(3);
  for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
}

describe("an assign teaches the Partner, and the lesson matches its other Transactions", () => {
  it("from the screen", async () => {
    await call(assignNoReceiptCategoryCallable, { transactionId: "fee-1", categoryId: "c-fees", matchedBy: "manual" });
    await expectLearnedAndRematched();
  });

  it("from MCP", async () => {
    await handleTool(USER, "assign_no_receipt_category", { transactionId: "fee-1", categoryId: "c-fees" });
    await expectLearnedAndRematched();
  });

  it("from the chat agent's bulk edit", async () => {
    await call(runToolCallable, { tool: "set_no_receipt_category_for_transactions", arguments: { transactionIds: ["fee-1"], categoryId: "c-fees" } });
    await expectLearnedAndRematched();
  });

  it("from the User's bulk edit", async () => {
    await call(setNoReceiptCategoryForTransactionsCallable, { ids: ["fee-1"], categoryId: "c-fees" });
    await expectLearnedAndRematched();
  });
});

describe("a removal teaches the Partner, and the lesson takes the automatic ones back", () => {
  beforeEach(async () => {
    await call(assignNoReceiptCategoryCallable, { transactionId: "fee-1", categoryId: "c-fees", matchedBy: "manual" });
    await expectLearnedAndRematched();
    model.prompts.length = 0;
  });

  /**
   * The User says an automatic fee line was wrong. The Partner stores it as a
   * counter-example; the model's pattern now matches a counter-example, so the
   * engine rejects it and the rule goes; with no rule left, the automatic
   * assignments the rule made are taken off, through the module, counted.
   */
  async function expectUnlearned() {
    await whenCategoryTeachingSettles();
    expect(model.prompts.length).toBeGreaterThan(0);
    expect(((await partner()).categoryManualRemovals as Array<{ transactionId: string }>).map((r) => r.transactionId)).toEqual(["fee-2"]);
    expect((await partner()).categoryMatchRules).toEqual([]);
    expect(((await category("c-fees")).manualRemovals as Array<{ transactionId: string }>).map((r) => r.transactionId)).toEqual(["fee-2"]);
    expect(await tx("fee-2")).toMatchObject({ noReceiptCategoryId: null, isComplete: false });
    // fee-3 lost the rule's assignment in the cascade (its log says so). The
    // Partner is still linked to the category, so the re-match assigned it again.
    const log = ((await tx("fee-3")).automationHistory as Array<{ type: string; summary?: string }>).map((e) => e.type);
    expect(log.filter((type) => type === "category_removed")).toHaveLength(1);
    expect(await tx("fee-3")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto" });
    expect((await tx("fee-3")).categorySuggestions[0]).toMatchObject({ source: "partner" });
    // The User's own assignment stays.
    expect(await tx("fee-1")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "manual" });
    // With the rule gone the category falls back to "this Partner's Transactions",
    // as it did before this change: the re-match now takes the rent line too.
    expect(await tx("rent")).toMatchObject({ noReceiptCategoryId: "c-fees", noReceiptCategoryMatchedBy: "auto" });
    for (const c of await counts()) expect(c.stored, c.id).toBe(c.actual);
    expect((await category("c-fees")).transactionCount).toBe(3);
  }

  it("from the screen", async () => {
    await call(removeNoReceiptCategoryCallable, { transactionId: "fee-2" });
    await expectUnlearned();
  });

  it("from MCP", async () => {
    await handleTool(USER, "remove_no_receipt_category", { transactionId: "fee-2" });
    await expectUnlearned();
  });

  it("from the chat agent's bulk edit", async () => {
    await call(runToolCallable, { tool: "set_no_receipt_category_for_transactions", arguments: { transactionIds: ["fee-2"], categoryId: null } });
    await expectUnlearned();
  });
});
