/**
 * Whether the documents on one bank line are an original and its Invoice
 * Corrections settled in one payment (#895, ADR-0010 rule 5): a supplier
 * credits part of an invoice it never charged and charges the difference
 * once.
 *
 * The one predicate. The UVA (`settlementOf`) and Coverage both ask it, so a
 * line is never documented to the cent in the panel while the UVA reads it as
 * something else. Dependency-free: Coverage is read by the browser.
 */

/** The UVA's reconcile tolerance (`RECONCILE_TOLERANCE_CENTS`), the same 2 cents. */
export const SETTLEMENT_TOLERANCE_CENTS = 2;

/** One document on the line, as the predicate reads it. */
export interface SettlementDocument {
  fileId: string;
  /** Its payment total as extracted: positive for the original, negative for a correction. */
  payment: number | null | undefined;
  /** The File it corrects through its stored correction link; an Invoice Correction FiBuKI issued never settles. */
  correctsFileId?: string | null;
  /** The Transactions it is connected to, when the caller knows them. */
  transactionIds?: string[] | null;
  /** Its currency; a missing one reads as EUR. */
  currency?: string | null;
  /** Its Partner. Left out (undefined) when the caller does not know it. */
  partnerId?: string | null;
}

export interface SettledPair {
  originalFileId: string;
  correctionFileIds: string[];
  /** The original's total, cents (positive). */
  originalGross: number;
  /** What the corrections take off it, cents (positive). */
  correctionGross: number;
}

/**
 * The settlement on a line, or null. All of these must hold:
 *  - the line carries one original and nothing but corrections of it;
 *  - the original is connected to no other Transaction (where known): one on
 *    the other side makes the line a refund, one on the same side already
 *    paid it;
 *  - every document is in EUR, the unit the bank's cents are compared in;
 *  - every document has the same Partner, where the caller knows it (the
 *    rule the matcher proposes a pair by);
 *  - the line's amount is the original's total less the corrections', to
 *    SETTLEMENT_TOLERANCE_CENTS.
 */
export function settledPair(lineAmount: number, documents: SettlementDocument[]): SettledPair | null {
  if (!lineAmount || documents.length < 2) return null;
  const corrections = documents.filter((d) => d.correctsFileId);
  const originalFileId = corrections[0]?.correctsFileId;
  const original = documents.find((d) => d.fileId === originalFileId);
  if (!originalFileId || !original || original.correctsFileId) return null;
  if (corrections.length !== documents.length - 1) return null;
  if (corrections.some((c) => c.correctsFileId !== originalFileId)) return null;
  if ((original.transactionIds ?? []).length > 1) return null;
  if (documents.some((d) => (d.currency || "EUR").toUpperCase() !== "EUR")) return null;
  if (documents.some((d) => d.partnerId !== undefined)) {
    const partner = original.partnerId;
    if (!partner || documents.some((d) => d.partnerId !== partner)) return null;
  }

  const originalGross = original.payment ?? 0;
  if (originalGross <= 0) return null;
  let correctionGross = 0;
  for (const c of corrections) {
    if (c.payment == null) return null;
    correctionGross += Math.abs(c.payment);
  }
  if (correctionGross === 0 || correctionGross >= originalGross) return null;
  if (Math.abs(Math.abs(lineAmount) - (originalGross - correctionGross)) > SETTLEMENT_TOLERANCE_CENTS) return null;
  return {
    originalFileId,
    correctionFileIds: corrections.map((c) => c.fileId),
    originalGross,
    correctionGross,
  };
}
