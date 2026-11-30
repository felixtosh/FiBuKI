/**
 * What the Files already sitting on a Transaction explain (#239).
 *
 * The Firestore read behind Coverage, kept out of `coverage.ts` so that module
 * stays dependency-free for the detail panels. Both scorers that work from a
 * candidate set — the trigger that scores a File against Transactions, and the
 * callable behind the Connect dialog — resolve their Remainders through here,
 * so a pair cannot be judged against the full amount in one and against the
 * Remainder in the other.
 */

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import {
  deriveOutstanding,
  filePaymentTotal,
  isExtractionPending,
  summarizeConnectedFiles,
  type PaymentTowardFile,
} from "./coverage";
import type { DocumentType } from "../documents/types";

// Read when called, not at import: the matcher imports this module, and
// every module that imports the matcher must load without a Firebase app.
const db = () => getFirestore();

/** A stored document type, or null where it is not one: read as `deriveForTransaction` reads it. */
function asDocumentType(value: unknown): DocumentType | null {
  return value === "invoice" || value === "receipt" || value === "other" || value === "unknown"
    ? value
    : null;
}

/** One File already connected to a candidate Transaction. */
export interface ConnectedFile {
  fileId: string;
  /**
   * What the bank was charged for it — `filePaymentTotal`, so a printed
   * Trinkgeld counts (#172). Null when the File has no extracted amount, which
   * contributes nothing to the documented amount.
   */
  payment: number | null;
  /**
   * The File's extracted date, or null when the Extraction found none. Read by
   * the same-day rule (#242); a File with no date is never same-day.
   */
  extractedDate: Timestamp | null;
  /**
   * The File's Extraction has not finished (#246). Read through
   * `summarizeConnectedFiles`, the same helper the detail panels use.
   */
  extractionPending: boolean;
  /** Its currency and Receipt Link (#571), so a pair on the Transaction counts once. */
  currency?: string | null;
  receiptOfFileId?: string | null;
  /**
   * Its correction link's original (#564), its connections, and the line's
   * amount, so `settledPair` can tell a settlement (#895). The line's amount
   * is read only for a line holding a correction beside its original.
   */
  correctsFileId?: string | null;
  transactionIds?: string[] | null;
  partnerId?: string | null;
  lineAmount?: number | null;
  /** Its document type, from which the Transaction's Documentation State without the scored File is derived (#644). */
  documentType?: DocumentType | null;
  /** The Files it declined a Receipt Link with (#571): a declined pair counts as unlinked (#713). */
  declinedPairFileIds?: string[];
}

/**
 * The Files already connected to each candidate, keyed by transaction id.
 * Transactions holding no Files are absent from the map.
 *
 * `excludeFileId` is the File being matched: it may already be connected to a
 * candidate, and a File cannot count towards the Remainder it is being scored
 * against.
 *
 * **Reads the `fileConnections` collection, not the transaction's `fileIds`.**
 * `fileConnections` is what `isTransactionCovered` read before this was
 * extracted (#239) and it stays the record of truth for "which Files sit on
 * this Transaction". `fileIds` is a denormalised copy maintained alongside it;
 * scoring off the copy would silently answer differently wherever the two
 * drift, and picking a new source of truth is not this ticket's decision to
 * make. The batching below exists because that read was per-candidate before.
 */
export async function loadConnectedFiles(
  transactionIds: string[],
  excludeFileId?: string
): Promise<Map<string, ConnectedFile[]>> {
  const fileIdsByTransaction = new Map<string, string[]>();
  const wantedFileIds = new Set<string>();

  // Firestore 'in' takes at most 30 values, so the candidates are chunked. One
  // query per 30 candidates, rather than the one query per candidate this read
  // used to cost.
  for (let i = 0; i < transactionIds.length; i += 30) {
    const chunk = transactionIds.slice(i, i + 30);
    const connections = await db()
      .collection("fileConnections")
      .where("transactionId", "in", chunk)
      .get();

    for (const connection of connections.docs) {
      const { transactionId, fileId } = connection.data();
      // The File being scored cannot document the Remainder it is scored against.
      if (!transactionId || !fileId || fileId === excludeFileId) continue;
      const forTransaction = fileIdsByTransaction.get(transactionId) ?? [];
      if (forTransaction.includes(fileId)) continue; // duplicate connection rows
      forTransaction.push(fileId);
      fileIdsByTransaction.set(transactionId, forTransaction);
      wantedFileIds.add(fileId);
    }
  }

  const connected = new Map<string, ConnectedFile[]>();
  if (wantedFileIds.size === 0) return connected;

  // Firestore 'in' queries have a limit of 30, batch if needed
  const byFileId = new Map<string, ConnectedFile>();
  const allFileIds = Array.from(wantedFileIds);
  for (let i = 0; i < allFileIds.length; i += 30) {
    const batch = allFileIds.slice(i, i + 30);
    const filesSnapshot = await db()
      .collection("files")
      .where("__name__", "in", batch)
      .get();

    for (const fileDoc of filesSnapshot.docs) {
      const fileData = fileDoc.data();
      byFileId.set(fileDoc.id, {
        fileId: fileDoc.id,
        // Against the bank line, so a printed Trinkgeld counts (#172).
        payment: filePaymentTotal(fileData.extractedAmount, fileData.extractedTipAmount),
        extractedDate: fileData.extractedDate ?? null,
        extractionPending: isExtractionPending(fileData),
        currency: fileData.extractedCurrency ?? null,
        receiptOfFileId: fileData.receiptLink?.fileId ?? null,
        correctsFileId: fileData.correctionLink?.fileId ?? null,
        transactionIds: Array.isArray(fileData.transactionIds) ? fileData.transactionIds : null,
        partnerId: fileData.partnerId ?? null,
        documentType: asDocumentType(fileData.documentType),
        declinedPairFileIds: Array.isArray(fileData.receiptPairDeclinedFileIds)
          ? fileData.receiptPairDeclinedFileIds
          : [],
      });
    }
  }

  for (const [transactionId, fileIds] of fileIdsByTransaction) {
    const files = fileIds
      .map((id) => byFileId.get(id))
      .filter((f): f is ConnectedFile => f !== undefined);
    if (files.length > 0) connected.set(transactionId, files);
  }

  // A line holding a correction beside its original may be a settlement
  // (#895), which only its amount can tell from a refund.
  const settling = [...connected]
    .filter(([, files]) => files.some((f) => f.correctsFileId && files.some((o) => o.fileId === f.correctsFileId)))
    .map(([id]) => id);
  for (let i = 0; i < settling.length; i += 30) {
    const lines = await db()
      .collection("transactions")
      .where("__name__", "in", settling.slice(i, i + 30))
      .get();
    for (const line of lines.docs) {
      const amount = line.data().amount;
      const files = connected.get(line.id);
      if (files && typeof amount === "number") {
        connected.set(line.id, files.map((f) => ({ ...f, lineAmount: amount })));
      }
    }
  }

  return connected;
}

/**
 * Documented amount per transaction, from what `loadConnectedFiles` returned.
 * A Transaction whose Files explain nothing — every one of them without an
 * extracted amount — is absent, which callers read as zero: score against the
 * full amount.
 */
export function documentedAmountsOf(
  connected: Map<string, ConnectedFile[]>
): Map<string, number> {
  const documented = new Map<string, number>();
  for (const [transactionId, files] of connected) {
    // The panels' own reading of the same Files (#246): a File still being
    // read with nothing to count yet adds nothing, one with an amount counts.
    const total = summarizeConnectedFiles(
      files.map((f) => ({
        payment: f.payment,
        extractionPending: f.extractionPending,
        fileId: f.fileId,
        currency: f.currency,
        receiptOfFileId: f.receiptOfFileId,
        correctsFileId: f.correctsFileId,
        transactionIds: f.transactionIds,
        partnerId: f.partnerId,
      })),
      files[0]?.lineAmount
    ).documentedAmount;
    if (total > 0) documented.set(transactionId, total);
  }
  return documented;
}

/**
 * Documented amount per transaction, for the candidates that hold any Files.
 * Transactions with no Files are absent from the map, which callers read as
 * zero — nothing connected, score against the full amount.
 *
 * The two reads above in one call, for the callers that need nothing else off
 * the connected Files.
 */
export async function loadDocumentedAmounts(
  transactionIds: string[],
  excludeFileId?: string
): Promise<Map<string, number>> {
  return documentedAmountsOf(await loadConnectedFiles(transactionIds, excludeFileId));
}

/**
 * What each File with a payment connected still has Outstanding (#615,
 * ADR-0013), keyed by File id: the figure a further Transaction is scored
 * against. Zero for a File paid in full, null when no figure can be derived
 * (a payment in another currency); either way a further Transaction is scored
 * against the full total, as before. A File with nothing paid is absent:
 * nothing is Outstanding yet, and only what it prints or the bank line cites
 * can make a first payment an instalment.
 *
 * Read from each File's `transactionIds` and every File on each of those
 * Transactions (`loadConnectedFiles`, the read Coverage uses, so a Receipt
 * Link pair counts once), then `deriveOutstanding`. Not the UVA's
 * prior-instalment query: that one is bounded by the period and blind to
 * currency.
 */
export async function loadOutstandingAmounts(
  files: Array<{ id: string | null; data: FirebaseFirestore.DocumentData }>
): Promise<Map<string, number | null>> {
  const outstanding = new Map<string, number | null>();
  const paid = files.filter(
    (f): f is { id: string; data: FirebaseFirestore.DocumentData } =>
      typeof f.id === "string" && transactionIdsOf(f.data).length > 0
  );
  if (paid.length === 0) return outstanding;

  const transactionIds = [...new Set(paid.flatMap((f) => transactionIdsOf(f.data)))];
  const [transactions, connected] = await Promise.all([
    readTransactions(transactionIds),
    loadConnectedFiles(transactionIds),
  ]);

  for (const file of paid) {
    const payments: PaymentTowardFile[] = [];
    for (const transactionId of transactionIdsOf(file.data)) {
      const tx = transactions.get(transactionId);
      // Only the File owner's own Transactions pay toward it.
      if (!tx || (file.data.userId && tx.userId && tx.userId !== file.data.userId)) continue;
      payments.push({
        transactionAmount: typeof tx.amount === "number" ? tx.amount : 0,
        transactionCurrency: tx.currency ?? null,
        files: connected.get(transactionId) ?? [],
      });
    }
    const result = deriveOutstanding(
      {
        fileId: file.id,
        payment: filePaymentTotal(file.data.extractedAmount, file.data.extractedTipAmount),
        currency: file.data.extractedCurrency ?? null,
        receiptOfFileId: file.data.receiptLink?.fileId ?? null,
      },
      payments
    );
    if (!result) outstanding.set(file.id, null);
    else if (result.paid > 0) outstanding.set(file.id, result.outstanding);
  }
  return outstanding;
}

function transactionIdsOf(data: FirebaseFirestore.DocumentData): string[] {
  return Array.isArray(data.transactionIds)
    ? data.transactionIds.filter((id: unknown): id is string => typeof id === "string")
    : [];
}

async function readTransactions(ids: string[]): Promise<Map<string, FirebaseFirestore.DocumentData>> {
  const byId = new Map<string, FirebaseFirestore.DocumentData>();
  for (let i = 0; i < ids.length; i += 30) {
    const snapshot = await db()
      .collection("transactions")
      .where("__name__", "in", ids.slice(i, i + 30))
      .get();
    for (const doc of snapshot.docs) byId.set(doc.id, doc.data());
  }
  return byId;
}
