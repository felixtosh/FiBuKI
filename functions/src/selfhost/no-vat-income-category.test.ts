/**
 * Compensation & Grants (no VAT), the No-document Category for business income
 * that pays for no supply (#883): EU flight-delay compensation, insurance
 * payouts, damages, public grants. Its VAT Treatment is `exempt-class`, so the
 * UVA books it in no Kennzahl, and it is offered for money in only.
 *
 * Each case runs at the highest seam there is: the seed and the one writer a
 * User's category goes through, the real UVA period run, automatic category
 * matching, and the MCP tools, against the self-host in-memory database.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/no-vat-income-category.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

vi.mock("../matching/learnPartnerCategoryPatterns", () => ({
  learnPartnerCategoryPatternsFor: vi.fn(async () => ({ patternsLearned: 0, patterns: [], excludePatterns: [], transactionsMatched: 0 })),
}));

import {
  assignNoReceiptCategoryToTransaction,
  categoryMatchWriter,
  seedCategories,
  whenCategoryTeachingSettles,
} from "../noReceiptCategories/categories";
import { NO_RECEIPT_CATEGORY_TEMPLATES } from "../noReceiptCategories/templates";
import { seedNoReceiptCategoriesCallable } from "../noReceiptCategories/callables";
import { runUvaForPeriod } from "../reports/uvaPeriodRun";
import { matchCategoriesForUser } from "../matching/matchCategories";
import { handleTool } from "../tools/handlers";
import { learnPartnerCategoryPatternsFor } from "../matching/learnPartnerCategoryPatterns";

const db = getFirestore();
const USER = "no-vat-user";
const TEMPLATE = "compensation-grants";
const Q1 = { year: 2026, period: 1, type: "quarterly" as const };

const tx = async (id: string) => (await db.collection("transactions").doc(id).get()).data()!;

async function seedTransaction(id: string, data: Record<string, unknown> = {}) {
  await db.collection("transactions").doc(id).set({
    userId: USER,
    sourceId: "src-1",
    date: Timestamp.fromDate(new Date("2026-03-03T00:00:00Z")),
    amount: 25000,
    currency: "EUR",
    name: "AUSTRIAN 2574005126916",
    partner: "Austrian Airlines",
    fileIds: [],
    isComplete: false,
    noReceiptCategoryId: null,
    ...data,
  });
}

/** The User's category made from the template, as the seed stores it. */
async function userCategoryId(templateId = TEMPLATE): Promise<string> {
  await seedCategories(db, USER);
  const found = await db
    .collection("noReceiptCategories")
    .where("userId", "==", USER)
    .where("templateId", "==", templateId)
    .get();
  expect(found.size, `a seeded ${templateId} category`).toBe(1);
  return found.docs[0].id;
}

beforeEach(async () => {
  await whenCategoryTeachingSettles();
  vi.mocked(learnPartnerCategoryPatternsFor).mockClear();
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
});

describe("Compensation & Grants (no VAT) in the UVA (#883)", () => {
  it("a +250.00 line in it adds nothing to KZ 000, KZ 022 or the balance, and is not unresolved", async () => {
    const categoryId = await userCategoryId();
    await seedTransaction("t-flight");
    await assignNoReceiptCategoryToTransaction(db, USER, { transactionId: "t-flight", categoryId, matchedBy: "manual" });

    const { result } = await runUvaForPeriod(db as never, USER, Q1);

    expect(result.kennzahlen["000"]).toBeUndefined();
    expect(result.kennzahlen["022"]).toBeUndefined();
    expect(result.balance).toBe(0);
    expect(result.totalOutputVat).toBe(0);
    expect(result.unresolved).toEqual([]);
  });

  it("the same line left without a category is still counted as revenue at 20% (the case it fixes)", async () => {
    await seedTransaction("t-flight");
    const { result } = await runUvaForPeriod(db as never, USER, Q1);
    // 250.00 gross at 20%: 208.33 base, 41.67 output VAT.
    expect(result.kennzahlen["022"].value).toBe(20833);
    expect(result.totalOutputVat).toBe(4167);
  });
});

describe("Compensation & Grants (no VAT) is for money in only (#883)", () => {
  it("a money-out line is refused it, and keeps what it had", async () => {
    const categoryId = await userCategoryId();
    await seedTransaction("t-out", { amount: -25000 });

    await expect(
      assignNoReceiptCategoryToTransaction(db, USER, { transactionId: "t-out", categoryId, matchedBy: "manual" })
    ).rejects.toThrow(/money in/i);
    expect(await tx("t-out")).toMatchObject({ noReceiptCategoryId: null, isComplete: false });
    expect((await tx("t-out")).automationHistory).toBeUndefined();
  });

  it("a money-out line keeps every other category", async () => {
    const categoryId = await userCategoryId("bank-fees");
    await seedTransaction("t-out", { amount: -25000 });
    await assignNoReceiptCategoryToTransaction(db, USER, { transactionId: "t-out", categoryId, matchedBy: "manual" });
    expect(await tx("t-out")).toMatchObject({ noReceiptCategoryId: categoryId, isComplete: true });
  });

  it("automatic matching never offers it for a money-out line, and only suggests it for a money-in line from the same Partner", async () => {
    const categoryId = await userCategoryId();
    await db.collection("noReceiptCategories").doc(categoryId).update({ matchedPartnerIds: ["p-austrian"] });
    await seedTransaction("t-in", { partnerId: "p-austrian" });
    await seedTransaction("t-out", { partnerId: "p-austrian", amount: -25000 });

    await matchCategoriesForUser(USER, undefined, false);

    const into = await tx("t-in");
    expect(into.noReceiptCategoryId ?? null).toBeNull();
    expect(into.isComplete).toBe(false);
    expect(into.categorySuggestions[0]).toMatchObject({ categoryId, templateId: TEMPLATE });
    const out = await tx("t-out");
    expect(out.noReceiptCategoryId ?? null).toBeNull();
    expect((out.categorySuggestions ?? []).map((s: { categoryId: string }) => s.categoryId)).not.toContain(categoryId);
  });
});

describe("Compensation & Grants (no VAT) is never applied by itself (#883)", () => {
  it("even at full confidence, the writer every automatic path goes through only suggests it", async () => {
    const categoryId = await userCategoryId();
    await seedTransaction("t-in", { partnerId: "p-austrian" });
    const ref = db.collection("transactions").doc("t-in");
    const writer = categoryMatchWriter(db, [], "category matching");

    const outcome = await writer.write(ref, await tx("t-in"), [
      { categoryId, templateId: TEMPLATE, confidence: 100, source: "partner_rule" },
    ]);
    await writer.flush();

    expect(outcome).toBe("suggested");
    expect(await tx("t-in")).toMatchObject({ noReceiptCategoryId: null, isComplete: false });
    expect((await db.collection("noReceiptCategories").doc(categoryId).get()).data()).toMatchObject({
      transactionCount: 0,
      matchedPartnerIds: [],
    });
  });

  it("a manual assignment does not teach it the Partner: the next line from that Partner is left to the User", async () => {
    const categoryId = await userCategoryId();
    await seedTransaction("t-first", { partnerId: "p-sponsor", partner: "Sponsor GmbH", name: "SPONSOR" });
    await seedTransaction("t-next", { partnerId: "p-sponsor", partner: "Sponsor GmbH", name: "SPONSOR" });

    const result = await assignNoReceiptCategoryToTransaction(db, USER, {
      transactionId: "t-first",
      categoryId,
      matchedBy: "manual",
    });
    await whenCategoryTeachingSettles();
    await matchCategoriesForUser(USER, undefined, false);

    expect(result.partnerAdded).toBe(false);
    expect((await db.collection("noReceiptCategories").doc(categoryId).get()).data()!.matchedPartnerIds).toEqual([]);
    expect(learnPartnerCategoryPatternsFor).not.toHaveBeenCalled();
    expect((await tx("t-next")).noReceiptCategoryId ?? null).toBeNull();
  });

  it("another category still learns the Partner from a manual assignment", async () => {
    const categoryId = await userCategoryId("bank-fees");
    await seedTransaction("t-fee", { partnerId: "p-bank", amount: -500 });
    const result = await assignNoReceiptCategoryToTransaction(db, USER, {
      transactionId: "t-fee",
      categoryId,
      matchedBy: "manual",
    });
    expect(result.partnerAdded).toBe(true);
    expect((await db.collection("noReceiptCategories").doc(categoryId).get()).data()!.matchedPartnerIds).toEqual(["p-bank"]);
  });
});

describe("Compensation & Grants (no VAT) through MCP (#883)", () => {
  it("list_no_receipt_categories lists it, marked money in only", async () => {
    const categoryId = await userCategoryId();
    const rows = (await handleTool(USER, "list_no_receipt_categories", {})) as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.id === categoryId)).toMatchObject({
      templateId: TEMPLATE,
      name: "Compensation & Grants (no VAT)",
      vatTreatment: "exempt-class",
      direction: "in",
    });
    expect(rows.find((r) => r.templateId === "bank-fees")?.direction).toBeUndefined();
  });

  it("set_no_receipt_category_for_transactions assigns it to a money-in line, logged as the assistant's", async () => {
    const categoryId = await userCategoryId();
    await seedTransaction("t-flight");
    await seedTransaction("t-out", { amount: -25000 });

    const result = await handleTool(USER, "set_no_receipt_category_for_transactions", {
      transactionIds: ["t-flight", "t-out"],
      categoryId,
    });

    expect(result).toMatchObject({ success: 1, failed: 1, errors: [{ id: "t-out" }] });
    expect((result as { errors: Array<{ error: string }> }).errors[0].error).toMatch(/money in/i);
    expect(await tx("t-flight")).toMatchObject({
      noReceiptCategoryId: categoryId,
      noReceiptCategoryTemplateId: TEMPLATE,
      isComplete: true,
    });
    expect(((await tx("t-flight")).automationHistory as Array<Record<string, unknown>>).at(-1)).toMatchObject({
      type: "category_assigned",
      actor: "ai",
      categoryName: "Compensation & Grants (no VAT)",
    });
  });
});

describe("Compensation & Grants (no VAT) reaches existing Users (#883)", () => {
  /** A User seeded before the template existed: every other category, one of them renamed and in use. */
  async function existingUser() {
    for (const template of NO_RECEIPT_CATEGORY_TEMPLATES.filter((t) => t.id !== TEMPLATE)) {
      await db.collection("noReceiptCategories").doc(`old-${template.id}`).set({
        userId: USER,
        templateId: template.id,
        name: template.id === "bank-fees" ? "Spesen" : template.name,
        description: template.description,
        helperText: template.helperText,
        matchedPartnerIds: [],
        learnedPatterns: [],
        transactionCount: template.id === "bank-fees" ? 4 : 0,
        isActive: true,
      });
    }
  }
  const templatesOf = async () =>
    (await db.collection("noReceiptCategories").where("userId", "==", USER).get()).docs
      .map((d) => d.data().templateId as string)
      .sort();

  it("automatic matching gives a User who lacks it the new category, and keeps what they have", async () => {
    await existingUser();
    await seedTransaction("t-flight");

    await matchCategoriesForUser(USER, undefined, false);

    expect(await templatesOf()).toEqual(NO_RECEIPT_CATEGORY_TEMPLATES.map((t) => t.id).sort());
    expect((await db.collection("noReceiptCategories").doc("old-bank-fees").get()).data()).toMatchObject({
      name: "Spesen",
      transactionCount: 4,
    });
  });

  it("a User who has every category is not seeded twice", async () => {
    await existingUser();
    await matchCategoriesForUser(USER, undefined, false);
    await matchCategoriesForUser(USER, undefined, false);
    expect(await templatesOf()).toEqual(NO_RECEIPT_CATEGORY_TEMPLATES.map((t) => t.id).sort());
  });

  it("the seed the app calls gives a User who lacks it the new category, and keeps what they have", async () => {
    await existingUser();

    const result = (await seedNoReceiptCategoriesCallable.run({ data: {}, auth: { uid: USER, token: {} } } as never)) as {
      created: number;
    };

    expect(result.created).toBe(1);
    expect(await templatesOf()).toEqual(NO_RECEIPT_CATEGORY_TEMPLATES.map((t) => t.id).sort());
    expect((await db.collection("noReceiptCategories").doc("old-bank-fees").get()).data()).toMatchObject({
      name: "Spesen",
      transactionCount: 4,
    });
  });

  it("a User's own category from the template, renamed and in use, is neither overwritten nor doubled", async () => {
    await existingUser();
    await db.collection("noReceiptCategories").doc("own-compensation").set({
      userId: USER,
      templateId: TEMPLATE,
      name: "Entschädigungen",
      description: "meine",
      helperText: "meine",
      matchedPartnerIds: ["p-insurer"],
      learnedPatterns: [],
      transactionCount: 3,
      isActive: true,
    });

    await seedNoReceiptCategoriesCallable.run({ data: {}, auth: { uid: USER, token: {} } } as never);
    await matchCategoriesForUser(USER, undefined, false);

    expect(await templatesOf()).toEqual(NO_RECEIPT_CATEGORY_TEMPLATES.map((t) => t.id).sort());
    expect((await db.collection("noReceiptCategories").doc("own-compensation").get()).data()).toMatchObject({
      name: "Entschädigungen",
      description: "meine",
      matchedPartnerIds: ["p-insurer"],
      transactionCount: 3,
    });
  });
});
