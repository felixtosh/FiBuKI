import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { getFirestore } from "firebase-admin/firestore";
import {
  matchTransactionToCategories,
  isEligibleForCategoryMatching,
  CategoryData,
  TransactionData,
} from "../utils/category-matcher";
import { AutomationMeta } from "../automation/types";
import { categoryMatchWriter } from "../noReceiptCategories/categories";
import { automationScope } from "../fiscalYears/settings";

// =============================================================================
// AUTOMATION METADATA
// =============================================================================

export const AUTOMATION_META: AutomationMeta = {
  id: "onCategoryUpdate",
  name: "Re-match on Category Update",
  description:
    "Re-evaluates unmatched transactions when category patterns or matched partners change",
  trigger: {
    type: "document_update",
    collection: "noReceiptCategories",
  },
  effects: [
    {
      entity: "transaction",
      fields: [
        "noReceiptCategoryId",
        "noReceiptCategoryTemplateId",
        "noReceiptCategoryConfidence",
        "noReceiptCategoryMatchedBy",
        "categorySuggestions",
        "isComplete",
      ],
      action: "update",
    },
  ],
  config: {
    autoApplyThreshold: 89,
    maxTransactionsPerRun: 500,
  },
  icon: "FolderOpen",
  category: "matching",
};

// =============================================================================
// IMPLEMENTATION
// =============================================================================

const db = getFirestore();

/**
 * Triggered when a no-receipt category is updated.
 * Re-matches unmatched transactions when patterns or partners are modified.
 */
export const onCategoryUpdate = onDocumentUpdated(
  {
    document: "noReceiptCategories/{categoryId}",
    region: "europe-west1",
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    const categoryId = event.params.categoryId;

    if (!before || !after) return;

    // Check if matchedPartnerIds or learnedPatterns changed
    const partnersChanged =
      JSON.stringify(before.matchedPartnerIds || []) !==
      JSON.stringify(after.matchedPartnerIds || []);

    const patternsChanged =
      JSON.stringify(before.learnedPatterns || []) !==
      JSON.stringify(after.learnedPatterns || []);

    if (!partnersChanged && !patternsChanged) {
      return;
    }

    const userId = after.userId;
    console.log(
      `Category ${after.name} (${categoryId}) updated: partners=${partnersChanged}, patterns=${patternsChanged}`
    );

    try {
      // Get transactions without category and without files for this user
      const unmatchedSnapshot = await db
        .collection("transactions")
        .where("userId", "==", userId)
        .where("noReceiptCategoryId", "==", null)
        .limit(500)
        .get();

      if (unmatchedSnapshot.empty) {
        console.log(`No unmatched transactions found for user ${userId}`);
        return;
      }

      console.log(`Found ${unmatchedSnapshot.size} unmatched transactions to re-match`);

      // Get all active categories for matching
      const categoriesSnapshot = await db
        .collection("noReceiptCategories")
        .where("userId", "==", userId)
        .where("isActive", "==", true)
        .get();

      // Build map of categoryId -> Set<transactionIds> for manual removals
      const categoryManualRemovals = new Map<string, Set<string>>();

      const categories: CategoryData[] = categoriesSnapshot.docs.map((doc) => {
        const data = doc.data();

        const removals = data.manualRemovals || [];
        if (removals.length > 0) {
          categoryManualRemovals.set(
            doc.id,
            new Set(removals.map((r: { transactionId: string }) => r.transactionId))
          );
        }

        return {
          id: doc.id,
          userId: data.userId,
          templateId: data.templateId,
          name: data.name,
          matchedPartnerIds: data.matchedPartnerIds || [],
          learnedPatterns: data.learnedPatterns || [],
          manualRemovals: removals,
          transactionCount: data.transactionCount || 0,
          isActive: data.isActive,
        };
      });

      // Process each unmatched transaction
      const writer = categoryMatchWriter(db, categories, "a changed category");
      let autoMatched = 0;
      let suggestionsUpdated = 0;

      // #803: a changed Category is matched onto open Transactions only.
      for (const txDoc of await automationScope(db, userId).openTransactions(unmatchedSnapshot.docs)) {
        const txData = txDoc.data();
        const transaction: TransactionData = {
          id: txDoc.id,
          partner: txData.partner || null,
          partnerId: txData.partnerId || null,
          name: txData.name || "",
          reference: txData.reference || null,
          noReceiptCategoryId: txData.noReceiptCategoryId || null,
          fileIds: txData.fileIds || [],
          amount: txData.amount ?? 0,
        };

        // Skip if has files attached
        if (!isEligibleForCategoryMatching(transaction)) {
          continue;
        }

        const matches = matchTransactionToCategories(
          transaction,
          categories,
          categoryManualRemovals
        );

        const stored = await writer.write(txDoc.ref, txData, matches);
        if (stored === "assigned") autoMatched++;
        else if (stored === "suggested") suggestionsUpdated++;
      }

      await writer.flush();

      console.log(
        `Category ${after.name} update: auto-matched ${autoMatched} transactions, updated suggestions for ${suggestionsUpdated}`
      );
    } catch (error) {
      console.error(
        `Error re-matching transactions for category ${categoryId}:`,
        error
      );
    }
  }
);
