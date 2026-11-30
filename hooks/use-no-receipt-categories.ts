"use client";

import { useState, useEffect, useCallback, useMemo, startTransition } from "react";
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

/** The first pause before seeding is asked again, doubled after each miss up to the cap. */
const SEED_RETRY_BASE_MS = 15_000;
const SEED_RETRY_MAX_MS = 5 * 60_000;

/** Seeding, per User, for this page: shared by every mounted copy of the hook. */
interface SeedState {
  inFlight: Promise<void> | null;
  done: boolean;
  misses: number;
  retryAt: number;
}
const seedStates = new Map<string, SeedState>();

function seedStateFor(userId: string): SeedState {
  let state = seedStates.get(userId);
  if (!state) {
    state = { inFlight: null, done: false, misses: 0, retryAt: 0 };
    seedStates.set(userId, state);
  }
  return state;
}

function seedFailed(state: SeedState): void {
  const pause = Math.min(SEED_RETRY_BASE_MS * 2 ** state.misses, SEED_RETRY_MAX_MS);
  state.misses++;
  state.retryAt = Date.now() + pause;
}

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

  // A template the User has no category for: none yet, or one added since they
  // were seeded (#883).
  const missingTemplate = useMemo(() => {
    const have = new Set(categories.map((c) => c.templateId));
    return NO_RECEIPT_CATEGORY_TEMPLATES.some((t) => !have.has(t.id));
  }, [categories]);

  // Seed what is missing: one call per User shared by every open panel, done
  // once it succeeded; during an import or after a failure it waits longer
  // before each next try (#883).
  const [seedTick, setSeedTick] = useState(0);
  useEffect(() => {
    if (loading || !missingTemplate || !userId) return;
    const state = seedStateFor(userId);
    if (state.done) return;
    let cancelled = false;
    const recheck = () => {
      if (!cancelled) setSeedTick((t) => t + 1);
    };
    if (state.inFlight) {
      state.inFlight.then(recheck);
      return () => {
        cancelled = true;
      };
    }
    const wait = state.retryAt - Date.now();
    if (wait > 0) {
      const timer = setTimeout(recheck, wait);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }

    const seed = async () => {
      setInitializing(true);
      try {
        // The server seeds (#629), and not while a data import is running:
        // the import brings its own categories.
        const seeded = await initializeUserCategories();
        if (seeded.importing) {
          console.log("[Categories] Skipping auto-init - active import in progress");
          seedFailed(state);
        } else {
          state.done = true;
        }
      } catch (err) {
        console.error("[Categories] Failed to auto-initialize:", err);
        seedFailed(state);
      } finally {
        state.inFlight = null;
        // Always: a re-run of this effect (the new categories arriving before
        // the answer) cancels the recheck, not the end of the loading state.
        setInitializing(false);
      }
    };
    state.inFlight = seed();
    state.inFlight.then(recheck);
    return () => {
      cancelled = true;
    };
  }, [loading, missingTemplate, userId, seedTick]);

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
