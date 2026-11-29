/**
 * No-document Categories, as the browser uses them: it reads the table, and
 * every write is a callable of the server's module
 * (functions/src/noReceiptCategories, #629, ADR-0016).
 */
import {
  collection,
  query,
  orderBy,
  where,
  getDocs,
  getDoc,
  doc,
} from "firebase/firestore";
import { callFunction } from "@/lib/firebase/callable";
import {
  UserNoReceiptCategory,
  NoReceiptCategoryId,
} from "@/types/no-receipt-category";
import { OperationsContext } from "./types";

const CATEGORIES_COLLECTION = "noReceiptCategories";
const TRANSACTIONS_COLLECTION = "transactions";

// ============ Category Management ============

/**
 * List all active no-receipt categories for the current user
 */
export async function listUserCategories(
  ctx: OperationsContext
): Promise<UserNoReceiptCategory[]> {
  const q = query(
    collection(ctx.db, CATEGORIES_COLLECTION),
    where("userId", "==", ctx.userId),
    where("isActive", "==", true),
    orderBy("name", "asc")
  );

  const snapshot = await getDocs(q);

  return snapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  })) as UserNoReceiptCategory[];
}

/**
 * Get a single category by ID
 */
export async function getUserCategory(
  ctx: OperationsContext,
  categoryId: string
): Promise<UserNoReceiptCategory | null> {
  const docRef = doc(ctx.db, CATEGORIES_COLLECTION, categoryId);
  const snapshot = await getDoc(docRef);

  if (!snapshot.exists()) return null;

  const data = snapshot.data();
  if (data.userId !== ctx.userId) return null;

  return { id: snapshot.id, ...data } as UserNoReceiptCategory;
}

/**
 * Stop a Partner's Transactions from going to a category by themselves.
 */
export async function removePartnerFromCategory(categoryId: string, partnerId: string): Promise<void> {
  await callFunction<{ categoryId: string; partnerId: string }, { success: boolean }>(
    "removePartnerFromNoReceiptCategory",
    { categoryId, partnerId }
  );
}

/**
 * Get a category by template ID
 */
export async function getCategoryByTemplateId(
  ctx: OperationsContext,
  templateId: NoReceiptCategoryId
): Promise<UserNoReceiptCategory | null> {
  const q = query(
    collection(ctx.db, CATEGORIES_COLLECTION),
    where("userId", "==", ctx.userId),
    where("templateId", "==", templateId),
    where("isActive", "==", true)
  );

  const snapshot = await getDocs(q);
  if (snapshot.empty) return null;

  return { id: snapshot.docs[0].id, ...snapshot.docs[0].data() } as UserNoReceiptCategory;
}

/**
 * Give the User a category for every template they have none for. The server
 * seeds, idempotently, and not while a data import is running (`importing`).
 */
export async function initializeUserCategories(): Promise<{ created: number; skipped: number; importing: boolean }> {
  return callFunction<Record<string, never>, { created: number; skipped: number; importing: boolean }>(
    "seedNoReceiptCategories",
    {}
  );
}

// ============ Transaction Category Assignment ============

/**
 * Assign a category to a Transaction: the User picked it, or accepted a
 * suggestion. The server marks the Transaction complete, counts it, reads the
 * confidence from the row and teaches the category matcher (#164, #629, #838).
 */
export async function assignCategoryToTransaction(
  transactionId: string,
  categoryId: string,
  matchedBy: "manual" | "suggestion"
): Promise<void> {
  await callFunction<
    { transactionId: string; categoryId: string; matchedBy: "manual" | "suggestion" },
    { success: boolean; transactionId: string; categoryId: string; categoryName: string }
  >("assignNoReceiptCategory", { transactionId, categoryId, matchedBy });
}

/**
 * Mark a Transaction "receipt lost", with the required reason. The server
 * finds the User's Receipt Lost category.
 */
export async function assignReceiptLostCategory(
  transactionId: string,
  reason: string,
  description: string
): Promise<void> {
  await callFunction<{ transactionId: string; reason: string; description: string }, { success: boolean }>(
    "assignReceiptLostCategory",
    { transactionId, reason, description }
  );
}

/**
 * Remove a Transaction's category. The server clears it, records what the
 * removal teaches and matches the Transaction again.
 */
export async function removeCategoryFromTransaction(transactionId: string): Promise<void> {
  await callFunction<{ transactionId: string }, { removed: boolean }>("removeNoReceiptCategory", { transactionId });
}

/**
 * Trigger category matching for ALL unmatched transactions via Cloud Function.
 * Use this to populate categorySuggestions for existing transactions.
 * Returns the results from the Cloud Function.
 */
export async function triggerCategoryMatchingForAll(): Promise<{
  processed: number;
  autoMatched: number;
  withSuggestions: number;
}> {
  console.log("[Category Match All] Triggering category matching for all unmatched transactions...");
  // matchAll: false = only unmatched
  const result = await callFunction<
    { matchAll?: boolean },
    { processed: number; autoMatched: number; withSuggestions: number }
  >("matchCategories", { matchAll: false });
  console.log(
    `[Category Match All] Processed ${result.processed}, auto-matched ${result.autoMatched}, suggestions ${result.withSuggestions}`
  );
  return result;
}

// ============ Admin Functions ============

/**
 * Repair the caller's categories on the server: create any missing from the
 * templates, re-point Transactions whose category is gone, and recount.
 */
export async function retriggerUserCategories(): Promise<{ created: number; migrated: number; recalculated: number }> {
  return callFunction<Record<string, never>, { created: number; migrated: number; recalculated: number }>(
    "retriggerNoReceiptCategories",
    {}
  );
}

/**
 * Check if user has initialized their categories
 */
export async function hasUserCategories(ctx: OperationsContext): Promise<boolean> {
  const categories = await listUserCategories(ctx);
  return categories.length > 0;
}

/**
 * Get category statistics for admin view
 */
export async function getCategoryStats(
  ctx: OperationsContext
): Promise<
  Array<{
    category: UserNoReceiptCategory;
    actualTransactionCount: number;
    matchedPartnersCount: number;
    patternsCount: number;
  }>
> {
  const categories = await listUserCategories(ctx);

  const stats = await Promise.all(
    categories.map(async (category) => {
      // Get actual transaction count
      const countQuery = query(
        collection(ctx.db, TRANSACTIONS_COLLECTION),
        where("userId", "==", ctx.userId),
        where("noReceiptCategoryId", "==", category.id)
      );
      const countSnapshot = await getDocs(countQuery);

      return {
        category,
        actualTransactionCount: countSnapshot.size,
        matchedPartnersCount: category.matchedPartnerIds.length,
        patternsCount: category.learnedPatterns.length,
      };
    })
  );

  return stats;
}
