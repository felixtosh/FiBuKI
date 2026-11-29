/**
 * The callables of the No-document Categories module (#629, #630): what the
 * screens call. Each one takes the caller from the session and only ids; the
 * module checks that every id is the caller's. A callable is the signed-in
 * User's surface, so what it writes is logged as theirs (#838); the
 * assistant's writes go through the shared tools (functions/src/tools), which
 * runTool and MCP run as `ai`.
 */

import { createCallable, HttpsError } from "../utils/createCallable";
import {
  assignNoReceiptCategoryToTransaction,
  assignReceiptLost,
  migrateNoReceiptCategoryRefs,
  removeNoReceiptCategoryFromTransaction,
  removePartnerFromCategory,
  retriggerCategories,
  seedCategories,
  setNoReceiptCategoryForTransactions,
  type AssignNoReceiptCategoryResult,
  type RemovedNoReceiptCategory,
  type SetCategoryForTransactionsResult,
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
  /** What the User did: picked it (the default) or accepted a suggestion. */
  matchedBy?: "manual" | "suggestion";
}

interface AssignNoReceiptCategoryResponse {
  success: boolean;
  transactionId: string;
  categoryId: string;
  categoryName: string;
}

/**
 * The screens' assign, as the signed-in User (#838): `manual`, or `suggestion`
 * for an accepted one. Any other `matchedBy` is refused, so a request cannot
 * pass as automatic matching (logged `auto`, and it teaches nothing), which
 * runs on the server only. A `confidence` in the request is ignored: the
 * module reads it from the row.
 */
export const assignNoReceiptCategoryCallable = createCallable<
  AssignNoReceiptCategoryRequest,
  AssignNoReceiptCategoryResponse
>(
  { name: "assignNoReceiptCategory" },
  async (ctx, request) => {
    const { transactionId, categoryId } = request;
    const matchedBy: unknown = request.matchedBy ?? "manual";
    if (matchedBy !== "manual" && matchedBy !== "suggestion") {
      throw new HttpsError("invalid-argument", "matchedBy must be manual or suggestion");
    }

    if (!transactionId || !categoryId) {
      throw new HttpsError("invalid-argument", "transactionId and categoryId are required");
    }

    let result: AssignNoReceiptCategoryResult;
    try {
      result = await assignNoReceiptCategoryToTransaction(ctx.db, ctx.userId, {
        transactionId,
        categoryId,
        matchedBy,
        actor: matchedBy,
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

/**
 * Assign or remove a category on many Transactions (`categoryId` null removes),
 * as the signed-in User: every row is logged as theirs, `manual`. The
 * assistant's bulk edit is the `set_no_receipt_category_for_transactions` tool,
 * which runTool and MCP run as `ai` (#838); nothing in this request says who
 * called.
 */
export const setNoReceiptCategoryForTransactionsCallable = createCallable<
  { ids: string[]; categoryId: string | null },
  SetCategoryForTransactionsResult
>({ name: "setNoReceiptCategoryForTransactions", timeoutSeconds: 120, memory: "512MiB" }, async (ctx, request) =>
  setNoReceiptCategoryForTransactions(ctx.db, ctx.userId, { ids: request?.ids, categoryId: request?.categoryId }, "manual")
);
