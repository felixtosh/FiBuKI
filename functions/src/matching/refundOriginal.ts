/**
 * Which side of the bank a File is paid on, and when a purchase File is the
 * original of a refund line (#882, ADR-0010 D9). Pure: stored fields in,
 * verdicts out. The matcher is the only caller; it applies these rules to
 * the pairs it proposes and connects.
 *
 * - A purchase File is paid by money going out. A money-in line is never
 *   its payment: it reaches one only as a refund's original (D9), through
 *   `refundFitOf`, never through the scorer.
 * - An Invoice Correction of a purchase is paid by money coming in, the
 *   refund. A money-out line is never its payment.
 *
 * A sale File, and a File whose direction is not known, keep the sign-blind
 * rule they had before.
 */

import { classifyCorrectionDocument } from "../corrections/classifyCorrectionDocument";
import { toDateSafe } from "../utils/toDateSafe";

type Data = FirebaseFirestore.DocumentData;

/** How far after a purchase File's date a refund of it is looked for, in days. */
export const REFUND_WINDOW_DAYS = 90;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Whether the File reads as an Invoice Correction (D8) or carries a correction link. */
export function isCorrectionFile(fileData: Data): boolean {
  if (typeof fileData.correctionLink?.fileId === "string") return true;
  return classifyCorrectionDocument(fileData).kind === "invoice-correction";
}

/**
 * The side of the bank the File's payment is on: "out" for a purchase,
 * "in" for an Invoice Correction of a purchase, null when the File's
 * direction does not say (a sale, an unknown direction).
 */
export function paymentSideOf(fileData: Data): "out" | "in" | null {
  if (fileData.invoiceDirection !== "incoming") return null;
  return isCorrectionFile(fileData) ? "in" : "out";
}

/** Whether this bank line cannot be the File's payment: it is on the other side. */
export function isOtherSide(fileData: Data, txAmount: unknown): boolean {
  if (typeof txAmount !== "number" || txAmount === 0) return false;
  const side = paymentSideOf(fileData);
  if (side === "out") return txAmount > 0;
  if (side === "in") return txAmount < 0;
  return false;
}

/**
 * How a money-in line fits a purchase File as its refund (D9): "full" when
 * it gives back the File's total, "partial" when it gives back one of its
 * line items or a whole multiple of one, null otherwise. The File is dated
 * on or before the refund's day, at most REFUND_WINDOW_DAYS before. Whether the File is
 * paid and whose it is are the caller's to check.
 */
export function refundFitOf(fileData: Data, txData: Data): "full" | "partial" | null {
  if (paymentSideOf(fileData) !== "out") return null;
  const refund = txData.amount;
  if (typeof refund !== "number" || refund <= 0) return null;
  const total = typeof fileData.extractedAmount === "number" ? Math.abs(fileData.extractedAmount) : null;
  if (!total) return null;

  const fileDate = toDateSafe(fileData.extractedDate);
  const txDate = toDateSafe(txData.date);
  if (!fileDate || !txDate) return null;
  // Whole days, rounded as the matcher rounds a stored day (UTC midnight of
  // the Vienna day, or a legacy row's local midnight). The same day counts:
  // an order refunded in part the day it was charged.
  const days = Math.round((txDate.getTime() - fileDate.getTime()) / MS_PER_DAY);
  if (days < 0 || days > REFUND_WINDOW_DAYS) return null;

  if (refund === total) return "full";
  if (refund > total) return null;
  const items: unknown[] = Array.isArray(fileData.extractedLineItems) ? fileData.extractedLineItems : [];
  for (const item of items) {
    const amount = Math.abs((item as { amount?: unknown })?.amount as number);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    if (refund % amount === 0) return "partial";
  }
  return null;
}
