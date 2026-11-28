/**
 * A TrueLayer sync's write: the lines TrueLayer returned for one Bank Account,
 * stored through the server's Admin SDK (#813), never the client SDK. The two
 * TrueLayer routes (a sync, and the first sync after linking an account) both
 * write here, through the Import writer's splits: rows before Tracked From are
 * skipped and counted per fiscal year (#794), and a line the Bank Account
 * already stores, by External Row Id or by hash, is skipped (#804). What is
 * written counts against the plan's monthly quota, as in the CSV Import.
 *
 * Server only: it reaches `firebase-admin`, never `firebase-functions`.
 */

import { Timestamp, type Firestore } from "firebase-admin/firestore";
import type { TrueLayerTransaction } from "@/types/truelayer";
import { transactionTypeFromRawRow } from "@/functions/src/imports/transactionType";
import { computeDedupeHash, createTransactions, splitDuplicates } from "@/functions/src/imports/dedupe";
import { splitUntracked } from "@/functions/src/fiscalYears/settings";
import { viennaToday } from "@/functions/src/utils/storedDay";
import { checkTransactionQuota, incrementTransactionCount } from "@/functions/src/billing/checkTransactionQuota";

const BATCH_SIZE = 500;

export interface TrueLayerImportResult {
  /** Rows written. */
  imported: number;
  /** Rows the Bank Account already stores; not written. */
  skipped: number;
  /** Lines TrueLayer returned. */
  total: number;
  /** Rows before Tracked From (#794); not written. */
  untrackedCount: number;
  /** The same rows per fiscal year (`2023`, or `2023/24`). */
  untrackedByFiscalYear: Record<string, number>;
  /** Rows written past the plan's monthly quota, marked `quotaExceeded`. */
  overLimitCount: number;
}

export async function importTrueLayerTransactions(
  db: Firestore,
  input: {
    userId: string;
    sourceId: string;
    /** What the dedupe hash names the Bank Account by: its IBAN, or what the caller stands in for it. */
    sourceIdentifier: string;
    transactions: TrueLayerTransaction[];
    /** An admin has no quota, as in the CSV Import. */
    isAdmin: boolean;
  }
): Promise<TrueLayerImportResult> {
  const { userId, sourceId, sourceIdentifier, transactions, isAdmin } = input;
  const now = Timestamp.now();

  // A line is stored, and judged against the Fiscal Years, on the Vienna
  // calendar day of TrueLayer's instant, as UTC midnight.
  const { tracked, untrackedCount, untrackedByFiscalYear } = await splitUntracked(
    db,
    userId,
    transactions,
    (tx) => viennaToday(new Date(tx.timestamp))
  );

  const candidates = tracked.map((tx) => {
    // TrueLayer returns whole currency units (42.50); amounts are stored in cents (4250).
    const cents = Math.round(Math.abs(tx.amount) * 100);
    const amount = tx.transaction_type === "CREDIT" ? cents : -cents;
    const instant = new Date(tx.timestamp);
    const reference = tx.meta?.provider_reference || tx.transaction_id;
    // The hash keeps TrueLayer's instant (its UTC day), as every TrueLayer row
    // stored so far: rows stored before External Row Ids are found only by it.
    const dedupeHash = computeDedupeHash({ date: instant, amount, sourceIdentifier, reference });
    // TrueLayer's transaction id is the External Row Id (#804).
    return { tx, amount, storedDay: viennaToday(instant), reference, dedupeHash, externalRowId: tx.transaction_id };
  });

  const { fresh, duplicates } = await splitDuplicates(db, userId, sourceId, candidates);

  // Soft limit, as the CSV Import: every row is written, the ones past the
  // plan's monthly quota marked, and only the others counted.
  const quota = await checkTransactionQuota(userId, fresh.length, isAdmin);
  const withinQuota = quota.allowed ? fresh.length : quota.remainingSlots;

  // A line another sync stored since the check above is refused by the store and
  // counted as skipped (createTransactions, #809).
  let imported = 0;
  let overLimit = 0;
  for (let i = 0; i < fresh.length; i += BATCH_SIZE) {
    const docs = fresh.slice(i, i + BATCH_SIZE).map(({ tx, amount, storedDay, reference, dedupeHash, externalRowId }, j) => ({
      sourceId,
      importJobId: null,
      userId,
      date: Timestamp.fromDate(storedDay),
      amount,
      currency: tx.currency,
      name: tx.description,
      partner: tx.merchant_name || null,
      partnerIban: null,
      transactionType: transactionTypeFromRawRow(tx as unknown as Record<string, unknown>),
      description: null,
      reference,
      dedupeHash,
      externalRowId,
      _original: {
        date: tx.timestamp,
        amount: tx.amount.toString(),
        rawRow: tx as unknown as Record<string, string>,
      },
      // The defaults every Import writer stores.
      fileIds: [],
      isComplete: false,
      partnerId: null,
      partnerType: null,
      partnerMatchConfidence: null,
      partnerMatchedBy: null,
      noReceiptCategoryId: null,
      ...(i + j >= withinQuota ? { quotaExceeded: true } : {}),
      createdAt: now,
      updatedAt: now,
    }));
    (await createTransactions(db, docs)).forEach((id, j) => {
      if (!id) return;
      imported++;
      if (i + j >= withinQuota) overLimit++;
    });
  }

  await db.collection("sources").doc(sourceId).update({
    "apiConfig.lastSyncAt": now,
    updatedAt: now,
  });

  // Only rows written within the quota count, as the CSV Import.
  if (imported - overLimit > 0) {
    incrementTransactionCount(userId, imported - overLimit).catch((err) =>
      console.error("[importTrueLayerTransactions] Failed to increment transaction count:", err)
    );
  }

  return {
    imported,
    skipped: duplicates.length + fresh.length - imported,
    total: transactions.length,
    untrackedCount,
    untrackedByFiscalYear,
    overLimitCount: overLimit,
  };
}
