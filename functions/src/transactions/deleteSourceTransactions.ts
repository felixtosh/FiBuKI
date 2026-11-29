/**
 * Deleting Transactions together: every Transaction of a Bank Account (the
 * `deleteTransactionsBySource` callable, a bank sync whose start year changed
 * (#810), and deleting the Bank Account itself, sources/deleteSource.ts), or
 * every Transaction of one Import (imports/deleteImportRecord.ts). Individual
 * Transactions are never deleted (accounting integrity). All four run
 * `deleteTransactionDocs`, so they leave the same state behind (#825).
 *
 * - Refused whole when one of them is dated in the Closed stretch (#794).
 * - Every File comes off them first, through the File Connection writer
 *   (#612): no File keeps listing or suggesting a deleted Transaction, no
 *   File Connection record points at one, and no Rejection is recorded.
 * - Each No-document Category's count goes down by the deleted Transactions
 *   that held it, in the batch that deletes them (#799).
 * - The quota's Transaction count goes down only by the Transactions it
 *   counted: stored by a writer that counts, within the limit, in the month
 *   it tracks (#799). After each batch, so a later failure loses none of it.
 *
 * The two count helpers are shared with the API twin repair
 * (repairApiTwins.ts), which deletes one row at a time.
 */

import { FieldValue } from "firebase-admin/firestore";
import { detachTransactions, type DetachTransactionsOptions } from "../fileConnections/writer";
import { assertNotClosed } from "../fiscalYears/fiscalYears";
import { toDateSafe } from "../utils/toDateSafe";
import { deleteTransactionLeftovers } from "./deleteTransactionLeftovers";

type Db = FirebaseFirestore.Firestore;
type Data = FirebaseFirestore.DocumentData;

/**
 * Half of Firestore's 500 writes per batch: each deleted Transaction can
 * bring at most one Category count with it.
 */
const BATCH_SIZE = 250;

/**
 * The import ids the two finAPI syncs give their rows:
 * `sync_<Bank Account>_<ms>` (banking/syncBankTransactions.ts) and
 * `finapi_sync_<Bank Account>_<ms>` (finapi/syncCallable.ts).
 */
const FINAPI_SYNC_IMPORT = /^(?:finapi_)?sync_.+_\d+$/;

/**
 * Whether the quota ever counted this Transaction. Every writer of
 * Transactions counts the rows it stores within the limit (a CSV Import, the
 * MCP import tool, a Cash Payment, the TrueLayer sync) and marks the rest
 * `quotaExceeded`, except the two finAPI syncs, which count nothing. Their
 * rows are known by the import id only they give, which stays on the row for
 * its whole life (nothing rewrites `importJobId`), with or without an Import
 * record: one of the two writes none, and a start year change deletes them.
 * Should another writer ever store such an id, its rows keep their slots: the
 * count stays too high for the rest of the month, never too low.
 */
export function wasCountedTowardQuota(row: Data): boolean {
  if (row.quotaExceeded) return false;
  return !(typeof row.importJobId === "string" && FINAPI_SYNC_IMPORT.test(row.importJobId));
}

/**
 * The month (`YYYY-MM`, UTC, as the quota counter names it) a Transaction was
 * imported in, or "" when it carries no import time.
 */
export function importMonth(createdAt: unknown): string {
  return toDateSafe(createdAt)?.toISOString().slice(0, 7) ?? "";
}

/**
 * Take deleted Transactions off the quota's count. The count is per month of
 * import, so only the ones imported in the month it tracks come off; a
 * Transaction of an earlier month was never in it, and one the quota never
 * counted (`wasCountedTowardQuota`) has nothing to give back. Returns how
 * many came off.
 */
export async function lowerTransactionCount(db: Db, userId: string, deleted: Data[]): Promise<number> {
  const months = deleted.filter(wasCountedTowardQuota).map((row) => importMonth(row.createdAt));
  if (!months.some(Boolean)) return 0;
  const ref = db.collection("subscriptions").doc(userId);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists) return 0;
    const tracked = snap.data()!.transactionCountMonth;
    const counted = typeof tracked === "string" && tracked ? months.filter((month) => month === tracked).length : 0;
    if (counted === 0) return 0;
    const current = (snap.data()!.transactionCountCurrentMonth as number) || 0;
    t.update(ref, {
      transactionCountCurrentMonth: Math.max(0, current - counted),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return counted;
  });
}

/** How many of these Transactions hold each of the User's own No-document Categories. */
async function categoryHolders(db: Db, userId: string, rows: Data[]): Promise<Map<string, number>> {
  const held = new Map<string, number>();
  for (const row of rows) {
    const id = row.noReceiptCategoryId;
    if (typeof id === "string" && id && !id.includes("/")) held.set(id, (held.get(id) ?? 0) + 1);
  }
  if (held.size === 0) return held;
  // A Category that is gone, or not this User's, has no count to lower.
  const snaps = await db.getAll(...[...held.keys()].map((id) => db.collection("noReceiptCategories").doc(id)));
  for (const snap of snaps) {
    if (!snap.exists || snap.data()?.userId !== userId) held.delete(snap.id);
  }
  return held;
}

export interface DeletedSourceTransactions {
  deleted: number;
  /** How many of them the quota's month counted, and gave back. */
  countedTowardQuota: number;
}

/**
 * Delete every Transaction of one of the User's Bank Accounts. The caller has
 * checked that the Bank Account is the User's. `detach` words each File's
 * activity entry.
 */
export async function deleteSourceTransactions(
  db: Db,
  userId: string,
  sourceId: string,
  detach: DetachTransactionsOptions = {},
  options: DeleteTransactionDocsOptions = {}
): Promise<DeletedSourceTransactions> {
  const snapshot = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .where("sourceId", "==", sourceId)
    .get();
  return deleteTransactionDocs(db, userId, snapshot.docs, "A Transaction of this Bank Account", detach, options);
}

export interface DeleteTransactionDocsOptions {
  /**
   * False leaves what the Transactions keep under their own documents
   * (deleteTransactionLeftovers) to the caller. Only for a caller deleting
   * the Bank Account too: no document id of its rows is ever taken again, so
   * the cleanup can wait until the Bank Account is gone.
   */
  leftovers?: boolean;
}

/**
 * Delete these Transactions of the User: the whole set a caller read, a Bank
 * Account's or an Import's. `closedSubject` starts the refusal when one of
 * them is dated in the Closed stretch. A caller that takes anything else
 * apart first (an Import's CSV file, a Bank Account's Imports) checks the
 * Closed stretch itself before that.
 */
export async function deleteTransactionDocs(
  db: Db,
  userId: string,
  docs: FirebaseFirestore.QueryDocumentSnapshot[],
  closedSubject: string,
  detach: DetachTransactionsOptions = {},
  { leftovers = true }: DeleteTransactionDocsOptions = {}
): Promise<DeletedSourceTransactions> {
  if (docs.length === 0) return { deleted: 0, countedTowardQuota: 0 };

  // Filed years keep their evidence (#794): refused whole, before anything is taken apart.
  await assertNotClosed(
    db,
    userId,
    docs.map((d) => toDateSafe(d.data().date)),
    closedSubject
  );

  let deleted = 0;
  let countedTowardQuota = 0;
  for (let i = 0; i < docs.length; i += BATCH_SIZE) {
    const chunk = docs.slice(i, i + BATCH_SIZE);
    const rows = chunk.map((d) => d.data());
    const holders = await categoryHolders(db, userId, rows);

    // Take every File off these Transactions first, through the File
    // Connection writer (#612), so no File keeps listing a deleted one.
    await detachTransactions(
      db,
      userId,
      chunk.map((d) => ({ id: d.id, data: d.data() })),
      detach
    );

    // The rows and the counts that held them go in one batch: a count never
    // disagrees with the Transactions still stored.
    const batch = db.batch();
    for (const docSnap of chunk) batch.delete(docSnap.ref);
    for (const [categoryId, count] of holders) {
      batch.update(db.collection("noReceiptCategories").doc(categoryId), {
        transactionCount: FieldValue.increment(-count),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
    deleted += chunk.length;
    countedTowardQuota += await lowerTransactionCount(db, userId, rows);
    // Last, so a failure here leaves the counts of this batch right (#809).
    if (leftovers) await deleteTransactionLeftovers(db, chunk.map((d) => d.id));
  }

  return { deleted, countedTowardQuota };
}
