/**
 * The callables of the No-document Categories module (#629, #630): what the
 * screens and the chat agent call. Each one takes the caller from the session
 * and only ids; the module checks that every id is the caller's.
 */

import { createCallable, HttpsError } from "../utils/createCallable";
import {
  assignNoReceiptCategoryToTransaction,
  assignReceiptLost,
  migrateNoReceiptCategoryRefs,
  newCategoryLessons,
  removeNoReceiptCategoryFromTransaction,
  removePartnerFromCategory,
  retriggerCategories,
  seedCategories,
  teachCategoryLessons,
  type AssignNoReceiptCategoryResult,
  type NoReceiptCategoryMatchedBy,
  type RemovedNoReceiptCategory,
} from "./categories";

function notFoundAsHttps(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof HttpsError) && message.includes("not found or access denied")) {
    throw new HttpsError("not-found", message);
  }
  throw error;
}

interface AssignNoReceiptCategoryRequest {
  transactionId: string;
  categoryId: string;
  matchedBy?: NoReceiptCategoryMatchedBy;
  confidence?: number | null;
}

interface AssignNoReceiptCategoryResponse {
  success: boolean;
  transactionId: string;
  categoryId: string;
  categoryName: string;
}

export const assignNoReceiptCategoryCallable = createCallable<
  AssignNoReceiptCategoryRequest,
  AssignNoReceiptCategoryResponse
>(
  { name: "assignNoReceiptCategory" },
  async (ctx, request) => {
    const { transactionId, categoryId, confidence } = request;
    const matchedBy = request.matchedBy ?? "manual";

    if (!transactionId || !categoryId) {
      throw new HttpsError("invalid-argument", "transactionId and categoryId are required");
    }

    let result: AssignNoReceiptCategoryResult;
    try {
      result = await assignNoReceiptCategoryToTransaction(ctx.db, ctx.userId, {
        transactionId,
        categoryId,
        matchedBy,
        confidence,
      });
    } catch (error) {
      notFoundAsHttps(error);
    }

    return {
      success: true,
      transactionId: result.transactionId,
      categoryId: result.categoryId,
      categoryName: result.categoryName,
    };
  }
);

export const assignReceiptLostCategoryCallable = createCallable<
  { transactionId: string; reason: string; description?: string },
  { success: boolean }
>({ name: "assignReceiptLostCategory" }, async (ctx, request) => {
  await assignReceiptLost(ctx.db, ctx.userId, {
    transactionId: request.transactionId,
    reason: request.reason,
    description: request.description,
  });
  return { success: true };
});

export const removeNoReceiptCategoryCallable = createCallable<{ transactionId: string }, RemovedNoReceiptCategory>(
  { name: "removeNoReceiptCategory" },
  async (ctx, request) => removeNoReceiptCategoryFromTransaction(ctx.db, ctx.userId, request.transactionId, "manual")
);

export const migrateNoReceiptCategoryRefsCallable = createCallable<
  { targets?: Record<string, string> },
  { migrated: number; cleared: number; keptClosed: number }
>({ name: "migrateNoReceiptCategoryRefs" }, async (ctx, request) => {
  const targets = request.targets && typeof request.targets === "object" ? request.targets : {};
  return migrateNoReceiptCategoryRefs(ctx.db, ctx.userId, targets);
});

/** The screens' "seed when the User has none". Idempotent. */
export const seedNoReceiptCategoriesCallable = createCallable<
  Record<string, never>,
  { created: number; skipped: number; importing: boolean }
>({ name: "seedNoReceiptCategories" }, async (ctx) => seedCategories(ctx.db, ctx.userId));

/** The admin categories page's repair of the caller's own categories: seed, re-point, recount. */
export const retriggerNoReceiptCategoriesCallable = createCallable<
  Record<string, never>,
  { created: number; migrated: number; recalculated: number }
>({ name: "retriggerNoReceiptCategories", timeoutSeconds: 120 }, async (ctx) => retriggerCategories(ctx.db, ctx.userId));

/** The category panel's "remove this Partner": its Transactions stop going to the category by themselves. */
export const removePartnerFromNoReceiptCategoryCallable = createCallable<
  { categoryId: string; partnerId: string },
  { success: boolean }
>({ name: "removePartnerFromNoReceiptCategory" }, async (ctx, request) => {
  await removePartnerFromCategory(ctx.db, ctx.userId, request.categoryId, request.partnerId);
  return { success: true };
});

interface SetCategoryForTransactionsRequest {
  ids: string[];
  /** The category to assign to every row, or null to remove each row's category. */
  categoryId: string | null;
}

interface SetCategoryForTransactionsResponse {
  success: number;
  failed: number;
  errors: Array<{ id: string; error: string }>;
}

/**
 * Assign or remove a category on many Transactions: the chat agent's bulk edit
 * (#630), its only caller, so every row is logged as the assistant's. Each row
 * goes through the module's assign or remove, so it counts as a single one
 * does, and a row that fails says why.
 *
 * What the rows teach is collected and taught once after all of them are
 * written: one learning run per Partner and category, not one per row.
 */
export const setNoReceiptCategoryForTransactionsCallable = createCallable<
  SetCategoryForTransactionsRequest,
  SetCategoryForTransactionsResponse
>({ name: "setNoReceiptCategoryForTransactions", timeoutSeconds: 120, memory: "512MiB" }, async (ctx, request) => {
  const { categoryId } = request;
  if (!Array.isArray(request.ids) || request.ids.length === 0) {
    throw new HttpsError("invalid-argument", "Transaction IDs array is required");
  }
  if (request.ids.length > 1000) {
    throw new HttpsError("invalid-argument", "Cannot update more than 1000 transactions at once");
  }
  if (categoryId !== null && (typeof categoryId !== "string" || !categoryId || categoryId.includes("/"))) {
    throw new HttpsError("invalid-argument", "categoryId must be a category id, or null to remove");
  }
  if (categoryId !== null) {
    // Every row gets the same category: checked once, and not usable answers like not found.
    const category = await ctx.db.collection("noReceiptCategories").doc(categoryId).get();
    if (!category.exists || category.data()?.userId !== ctx.userId) {
      throw new HttpsError("not-found", "No-receipt category not found");
    }
  }
  // A row named twice is one row.
  const ids = [...new Set(request.ids)];

  const lessons = newCategoryLessons();
  const result: SetCategoryForTransactionsResponse = { success: 0, failed: 0, errors: [] };
  for (const id of ids) {
    try {
      if (typeof id !== "string" || !id || id.includes("/")) throw new Error("Not found");
      if (categoryId === null) {
        await removeNoReceiptCategoryFromTransaction(ctx.db, ctx.userId, id, "ai", { lessons });
      } else {
        await assignNoReceiptCategoryToTransaction(
          ctx.db,
          ctx.userId,
          { transactionId: id, categoryId, matchedBy: "manual", actor: "ai" },
          { lessons }
        );
      }
      result.success++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A row that is not the caller's reads like one that does not exist.
      const notTheirs = message.includes("not found or access denied");
      result.failed++;
      result.errors.push({ id: String(id), error: notTheirs ? "Not found" : message });
    }
  }
  teachCategoryLessons(ctx.db, ctx.userId, lessons);
  return result;
});
