/**
 * Delete an import record and its associated CSV file.
 * Uses Admin SDK to delete from Firebase Storage.
 */

import { getStorage } from "firebase-admin/storage";
import { createCallable, HttpsError } from "../utils/createCallable";
import { isOwnObject } from "../utils/storage-ownership";
import { deleteTransactionDocs } from "../transactions/deleteSourceTransactions";
import { assertNotClosed } from "../fiscalYears/fiscalYears";
import { toDateSafe } from "../utils/toDateSafe";

interface DeleteImportRecordRequest {
  importId: string;
}

interface DeleteImportRecordResponse {
  success: boolean;
  deletedTransactions: number;
}

export const deleteImportRecordCallable = createCallable<
  DeleteImportRecordRequest,
  DeleteImportRecordResponse
>(
  { name: "deleteImportRecord", timeoutSeconds: 300 },
  async (ctx, request) => {
    const { importId } = request;

    if (!importId) {
      throw new HttpsError("invalid-argument", "importId is required");
    }

    // Get the import record
    const importRef = ctx.db.collection("imports").doc(importId);
    const importSnap = await importRef.get();

    if (!importSnap.exists) {
      throw new HttpsError("not-found", "Import not found");
    }

    const importData = importSnap.data()!;

    // Verify ownership
    if (importData.userId !== ctx.userId) {
      throw new HttpsError("permission-denied", "Import access denied");
    }

    // Filed years keep their evidence (#794): refused whole, before the CSV
    // file or any File Connection goes.
    const ownRows = await ctx.db
      .collection("transactions")
      .where("importJobId", "==", importId)
      .where("userId", "==", ctx.userId)
      .get();
    await assertNotClosed(
      ctx.db,
      ctx.userId,
      ownRows.docs.map((d) => toDateSafe(d.data().date)),
      "A Transaction of this Import"
    );

    // Delete CSV file from storage if it exists
    // Only the Import owner's own object is deleted.
    if (importData.csvStoragePath && isOwnObject(ctx.userId, importData.csvStoragePath)) {
      try {
        const bucket = getStorage().bucket();
        await bucket.file(importData.csvStoragePath).delete();
        console.log(
          `[deleteImportRecord] Deleted CSV file ${importData.csvStoragePath}`
        );
      } catch (error) {
        // Log but don't fail if file doesn't exist
        console.warn(
          `[deleteImportRecord] Could not delete CSV file: ${error}`
        );
      }
    }

    // Find and delete all transactions with this importJobId
    const txQuery = ctx.db
      .collection("transactions")
      .where("importJobId", "==", importId)
      .where("userId", "==", ctx.userId);

    const txSnapshot = await txQuery.get();

    // The shared delete (#825), over this Import's rows only: every File comes
    // off them through the File Connection writer (#612), each No-document
    // Category's count and the quota go down as for a Bank Account's rows
    // (#799), and their edit history and receipt searches go too (#809).
    const { deleted: deletedTransactions } = await deleteTransactionDocs(
      ctx.db,
      ctx.userId,
      txSnapshot.docs,
      "A Transaction of this Import"
    );

    // Delete the import record
    await importRef.delete();

    console.log(`[deleteImportRecord] Deleted import ${importId}`, {
      userId: ctx.userId,
      deletedTransactions,
    });

    return {
      success: true,
      deletedTransactions,
    };
  }
);
