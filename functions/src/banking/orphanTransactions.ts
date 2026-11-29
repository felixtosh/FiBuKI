/**
 * Orphaned Transactions: a User's Transactions whose Bank Account no longer
 * exists, the leftovers of a failed delete, and the delete the
 * `cleanupOrphanedTransactions` callable runs on them. Filed years keep their
 * evidence (#794), so a closed orphan stays; the rest go through the shared
 * delete (`deleteTransactionDocs`, #839): every File comes off them first,
 * through the File Connection writer (#612), and the No-document Category
 * counts and the quota's count go down by them as for any other delete.
 */

import { readFiscalYears, stretchOf } from "../fiscalYears/settings";
import { deleteTransactionDocs } from "../transactions/deleteSourceTransactions";
import { toDateSafe } from "../utils/toDateSafe";

type Db = FirebaseFirestore.Firestore;
type Row = FirebaseFirestore.QueryDocumentSnapshot;

/** The rows naming a Bank Account outside `validSourceIds`. A row without one is no orphan. */
export function orphanRows(rows: Row[], validSourceIds: Set<string>): Row[] {
  return rows.filter((d) => {
    const sourceId = d.data().sourceId;
    return !!sourceId && !validSourceIds.has(sourceId);
  });
}

/** Delete the orphans dated outside the Closed stretch, Files detached first; keep and count the closed ones. */
export async function deleteOrphanRows(
  db: Db,
  userId: string,
  orphans: Row[]
): Promise<{ deleted: number; keptClosed: number }> {
  const fiscalYears = await readFiscalYears(db, userId);
  const deletable = orphans.filter((d) => {
    const date = toDateSafe(d.data().date);
    return !(date && stretchOf(fiscalYears, date) === "closed");
  });

  const { deleted } = await deleteTransactionDocs(db, userId, deletable, "An orphaned Transaction", {
    why: "as an orphan of a deleted bank account",
  });

  return { deleted, keptClosed: orphans.length - deletable.length };
}
