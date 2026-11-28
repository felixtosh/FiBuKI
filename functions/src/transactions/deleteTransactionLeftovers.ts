/**
 * Remove what a deleted Transaction leaves behind under its own document (#809).
 *
 * Deleting a Transaction removes the document only; the subcollections under
 * it stay, in Firestore and in the self-host store alike. A Transaction with
 * an External Row Id has a document id derived from its Bank Account and that
 * id (imports/dedupe.ts), so importing the same bank line again after a delete
 * creates the same document id, and the new Transaction would show the deleted
 * one's edit history, offer its edits for rollback and list its receipt
 * searches.
 *
 * Call it with the ids of Transactions already deleted, by every path that
 * deletes Transactions and keeps their Bank Account. It removes subcollections
 * only: what other documents store about a Transaction id (a File's rejected
 * suggestions, a Partner's manual removals) is theirs to keep or clear.
 */

import type { Firestore } from "firebase-admin/firestore";

/** The subcollections kept under `transactions/{id}`. A new one goes here. */
export const TRANSACTION_SUBCOLLECTIONS = ["history", "searches"] as const;

/** How many Transactions are cleaned at once. */
const AT_ONCE = 25;

export async function deleteTransactionLeftovers(db: Firestore, transactionIds: string[]): Promise<void> {
  for (let i = 0; i < transactionIds.length; i += AT_ONCE) {
    await Promise.all(
      transactionIds.slice(i, i + AT_ONCE).flatMap((id) =>
        TRANSACTION_SUBCOLLECTIONS.map((name) =>
          db.recursiveDelete(db.collection("transactions").doc(id).collection(name))
        )
      )
    );
  }
}
