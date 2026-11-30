"use client";

import { useState, useEffect, useCallback, useMemo, startTransition, useRef } from "react";
import { collection, query, orderBy, onSnapshot, where } from "firebase/firestore";
import { db } from "@/lib/firebase/config";
import {
  UserNoReceiptCategory,
  NoReceiptCategoryId,
  CategorySuggestion,
} from "@/types/no-receipt-category";
import { Transaction } from "@/types/transaction";
import {
  initializeUserCategories,
  assignCategoryToTransaction,
  removeCategoryFromTransaction,
  assignReceiptLostCategory,
  retriggerUserCategories,
  removePartnerFromCategory as removePartnerFromCategoryOp,
  triggerCategoryMatchingForAll,
} from "@/lib/operations";
import { useAuth } from "@/components/auth";
import { NO_RECEIPT_CATEGORY_TEMPLATES } from "@/lib/data/no-receipt-category-templates";
// Category suggestions now come from transaction.categorySuggestions (computed on backend)
// No client-side matching functions needed

const CATEGORIES_COLLECTION = "noReceiptCategories";

export function useNoReceiptCategories() {
  const { userId } = useAuth();
  const [categories, setCategories] = useState<UserNoReceiptCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [initializing, setInitializing] = useState(false);

  // Realtime listener for user categories
  useEffect(() => {
    if (!userId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- realtime listener: with nothing to subscribe to, it clears its state instead
      setCategories([]);
      setLoading(false);
      return;
    }

    setLoading(true);

    const q = query(
      collection(db, CATEGORIES_COLLECTION),
      where("userId", "==", userId),
      where("isActive", "==", true),
      orderBy("name", "asc")
    );

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const data = snapshot.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
        })) as UserNoReceiptCategory[];

        // Use startTransition to batch updates and prevent flicker
        // where loading=false but categories is still empty
        startTransition(() => {
          setCategories(data);
          setLoading(false);
        });
      },
      (err) => {
        console.error("Error fetching categories:", err);
        setError(err);
        setLoading(false);
      }
    );

    return () => unsubscribe();
  }, [userId]);

  // Track if we've already attempted initialization to avoid repeated checks
  const initAttemptedRef = useRef(false);

  // A template the User has no category for: none yet, or one added since they
  // were seeded (#883).
  const missingTemplate = useMemo(() => {
    const have = new Set(categories.map((c) => c.templateId));
    return NO_RECEIPT_CATEGORY_TEMPLATES.some((t) => !have.has(t.id));
  }, [categories]);

  // Auto-initialize what is missing (but not during active imports)
  useEffect(() => {
    if (!loading && missingTemplate && !initializing && userId && !initAttemptedRef.current) {
      // Mark that we've attempted to avoid repeated queries
      initAttemptedRef.current = true;

      const checkAndInitialize = async () => {
        try {
          // The server seeds (#629), and not while a data import is running:
          // the import brings its own categories.
          setInitializing(true);
          const seeded = await initializeUserCategories();
          if (seeded.importing) {
            console.log("[Categories] Skipping auto-init - active import in progress");
            initAttemptedRef.current = false; // Allow retry after import completes
            return;
          }
          console.log("[Categories] Auto-initialized user categories");
        } catch (err) {
          console.error("[Categories] Failed to auto-initialize:", err);
          initAttemptedRef.current = false; // Allow retry on error
        } finally {
          setInitializing(false);
        }
      };

      checkAndInitialize();
    }
  }, [loading, missingTemplate, initializing, userId]);

  // Reset init attempted flag when userId changes
  useEffect(() => {
    initAttemptedRef.current = false;
  }, [userId]);

  /**
   * Assign a category to a transaction
   */
  const assignToTransaction = useCallback(
    async (
      transactionId: string,
      categoryId: string,
      matchedBy: "manual" | "suggestion" = "manual"
    ): Promise<void> => {
      await assignCategoryToTransaction(transactionId, categoryId, matchedBy);
    },
    []
  );

  /**
   * Remove category from a transaction
   */
  const removeFromTransaction = useCallback(
    async (transactionId: string): Promise<void> => {
      await removeCategoryFromTransaction(transactionId);
    },
    []
  );

  /**
   * Assign "Receipt Lost" category with required documentation
   */
  const assignReceiptLost = useCallback(
    async (
      transactionId: string,
      reason: string,
      description: string
    ): Promise<void> => {
      await assignReceiptLostCategory(transactionId, reason, description);
    },
    []
  );

  /**
   * Get a category by its ID
   */
  const getCategoryById = useCallback(
    (categoryId: string): UserNoReceiptCategory | undefined => {
      return categories.find((c) => c.id === categoryId);
    },
    [categories]
  );

  /**
   * Get a category by template ID
   */
  const getCategoryByTemplateId = useCallback(
    (templateId: NoReceiptCategoryId): UserNoReceiptCategory | undefined => {
      return categories.find((c) => c.templateId === templateId);
    },
    [categories]
  );

  /**
   * Get category suggestions for a transaction (from stored backend results)
   */
  const getSuggestionsForTransaction = useCallback(
    (transaction: Transaction): CategorySuggestion[] => {
      // Return stored suggestions from transaction (computed by backend)
      return transaction.categorySuggestions || [];
    },
    []
  );

  /**
   * Retrigger categories (admin function)
   */
  const retrigger = useCallback(async () => {
    return retriggerUserCategories();
  }, []);

  /**
   * Stop a Partner's Transactions from going to a category by themselves
   */
  const removePartnerFromCategory = useCallback(
    async (categoryId: string, partnerId: string): Promise<void> => {
      await removePartnerFromCategoryOp(categoryId, partnerId);
    },
    []
  );

  /**
   * Trigger category matching for all unmatched transactions.
   * Populates categorySuggestions on transactions via Cloud Function.
   */
  const matchAllTransactions = useCallback(async () => {
    return triggerCategoryMatchingForAll();
  }, []);

  return {
    categories,
    loading: loading || initializing,
    error,
    assignToTransaction,
    removeFromTransaction,
    assignReceiptLost,
    getCategoryById,
    getCategoryByTemplateId,
    getSuggestionsForTransaction,
    retrigger,
    removePartnerFromCategory,
    matchAllTransactions,
  };
}

/**
 * Hook to get category suggestions for a specific transaction.
 * Returns stored suggestions from backend (no client-side computation).
 */
export function useCategorySuggestions(
  transaction: Transaction | null,
  _categories: UserNoReceiptCategory[]
): CategorySuggestion[] {
  return useMemo(() => {
    if (!transaction) {
      return [];
    }

    // Suggestions are pre-computed by backend and stored on transaction
    return transaction.categorySuggestions || [];
  }, [transaction]);
}
