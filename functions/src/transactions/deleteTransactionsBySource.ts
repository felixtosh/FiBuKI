/**
 * Delete all transactions for a source (bank account)
 *
 * Used when deleting a source - all associated transactions must be deleted.
 * Individual transaction deletion is NOT allowed to maintain accounting integrity.
 * The delete itself, with the Files detached and the counts kept right, is
 * deleteSourceTransactions.ts.
 */

import { createCallable, HttpsError } from "../utils/createCallable";
import { deleteSourceTransactions } from "./deleteSourceTransactions";

interface DeleteTransactionsBySourceRequest {
  /** Source ID whose transactions should be deleted */
  sourceId: string;
}

interface DeleteTransactionsBySourceResponse {
  success: boolean;
  deleted: number;
}

export const deleteTransactionsBySourceCallable = createCallable<
  DeleteTransactionsBySourceRequest,
  DeleteTransactionsBySourceResponse
>(
  {
    name: "deleteTransactionsBySource",
    timeoutSeconds: 300, // Allow more time for large deletions
    memory: "512MiB",
  },
  async (ctx, request) => {
    const { sourceId } = request;

    if (!sourceId) {
      throw new HttpsError("invalid-argument", "Source ID is required");
    }

    // Verify source ownership
    const sourceRef = ctx.db.collection("sources").doc(sourceId);
    const sourceSnap = await sourceRef.get();

    if (!sourceSnap.exists) {
      throw new HttpsError("not-found", "Source not found");
    }

    const sourceData = sourceSnap.data();
    if (sourceData?.userId !== ctx.userId) {
      throw new HttpsError("permission-denied", "Access denied");
    }

    const { deleted, countedTowardQuota } = await deleteSourceTransactions(ctx.db, ctx.userId, sourceId);

    console.log(`[deleteTransactionsBySource] Deleted ${deleted} transactions (${countedTowardQuota} counted toward quota)`, {
      userId: ctx.userId,
      sourceId,
    });

    return { success: true, deleted };
  }
);
