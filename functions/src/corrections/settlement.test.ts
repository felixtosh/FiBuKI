/**
 * An Invoice Correction settled with its original in one payment (#895).
 *
 * A subscription invoice of 14,04 and its credit note of -11,70 are charged
 * together as one 2,34 card payment. Both Files sit on that Transaction, and
 * the credit note is linked to the invoice. The Transaction pays the original
 * net of its correction: the original's Vorsteuer is claimed and the
 * correction's share of it reversed on the same line.
 */

import { describe, it, expect } from "vitest";
import { resolveCorrections, type CorrectionFileRecord } from "./resolveCorrections";
import { calculateUva, RECONCILE_TOLERANCE_CENTS } from "../uva/calculateUva";
import { SETTLEMENT_TOLERANCE_CENTS, settledPair } from "./settledPair";
import { summarizeConnectedFiles } from "../matching/coverage";
import { buildUvaTransactions, type TransactionRecord } from "../uva/adapter";
import { deriveTransactionVat } from "../uva/transactionVat";
import { bookingSide } from "../uva/correction";

const day = (iso: string) => ({ toDate: () => new Date(`${iso}T00:00:00Z`) });

const tx = (id: string, date: string, amount: number, fileIds: string[]): TransactionRecord => ({
  id,
  date: day(date),
  amount,
  fileIds,
});

const invoice = (over: Partial<CorrectionFileRecord> = {}): CorrectionFileRecord => ({
  id: "f-invoice",
  extractedAmount: 1404,
  extractedVatAmount: 234,
  extractedVatPercent: 20,
  extractedDate: day("2025-06-29"),
  invoiceDirection: "incoming",
  partnerId: "p-soft",
  transactionIds: ["t-charge"],
  ...over,
});

const creditNote = (over: Partial<CorrectionFileRecord> = {}): CorrectionFileRecord => ({
  id: "f-credit",
  extractedAmount: -1170,
  extractedVatAmount: -195,
  extractedVatPercent: 20,
  extractedDate: day("2025-07-29"),
  extractedReferencedInvoiceNumber: "INV-1",
  invoiceDirection: "incoming",
  partnerId: "p-soft",
  correctionLink: { fileId: "f-invoice", setBy: "manual" },
  transactionIds: ["t-charge"],
  ...over,
});

const charge = tx("t-charge", "2025-08-04", -234, ["f-invoice", "f-credit"]);

function resolve(transactions: TransactionRecord[], files: CorrectionFileRecord[], others: TransactionRecord[] = []) {
  return resolveCorrections({
    transactions,
    filesById: new Map(files.map((f) => [f.id, f])),
    transactionsById: new Map(others.map((t) => [t.id, t])),
  });
}

function uvaFor(transactions: TransactionRecord[], files: CorrectionFileRecord[], others: TransactionRecord[] = []) {
  const corrections = resolve(transactions, files, others);
  return calculateUva({
    period: { year: 2025, period: 3, type: "quarterly" },
    transactions: buildUvaTransactions(transactions, {
      filesById: new Map(files.map((f) => [f.id, f])),
      categoriesById: new Map(),
      correctionByTransactionId: corrections,
    }),
  });
}

describe("an Invoice Correction settled with its original in one charge (#895)", () => {
  it("settles the pair on the charge: the original is paid by it, at its full total", () => {
    const c = resolve([charge], [invoice(), creditNote()]).get("t-charge");
    expect(c).toEqual({
      status: "linked",
      kind: "purchase",
      basis: "link",
      original: {
        fileId: "f-invoice",
        paidByTransactionIds: ["t-charge"],
        gross: 1404,
        claimed: [{ rate: 20, net: 1170, vat: 234 }],
      },
      priorCorrected: [],
      printedVat: 195,
      correctionFileId: "f-credit",
      settlement: { correctionGross: 1170, correctionFileIds: ["f-credit"] },
    });
  });

  it("claims the net Vorsteuer in KZ 060, nothing in KZ 067, and lists nothing unresolved", () => {
    const report = uvaFor([charge], [invoice(), creditNote()]);
    expect(report.kennzahlen["060"].value).toBe(39);
    expect(report.kennzahlen["067"]).toBeUndefined();
    expect(report.totalInputVat).toBe(39);
    expect(report.unresolved).toEqual([]);
    // Nothing claimed was ever corrected: the original was never paid alone.
    expect(report.corrections).toEqual([]);
  });

  it("books the charge as a purchase of what is left, for the export and the per-line VAT", () => {
    const [uvaTx] = buildUvaTransactions([charge], {
      filesById: new Map([invoice(), creditNote()].map((f) => [f.id, f])),
      categoriesById: new Map(),
      correctionByTransactionId: resolve([charge], [invoice(), creditNote()]),
    });
    expect(bookingSide(uvaTx)).toBe("purchase");
    const vat = deriveTransactionVat(uvaTx);
    expect(vat).toMatchObject({ kind: "groups", groups: [{ rate: 20, net: 195, vat: 39, gross: 234 }] });
  });

  it("settles whichever order the Files sit on the charge in", () => {
    const reversed = tx("t-charge", "2025-08-04", -234, ["f-credit", "f-invoice"]);
    expect(resolve([reversed], [invoice(), creditNote()]).get("t-charge")).toMatchObject({
      status: "linked",
      settlement: { correctionGross: 1170 },
    });
  });

  it("keeps a credit note with no original linked as correction-unlinked", () => {
    const alone = tx("t-charge", "2025-08-04", -234, ["f-invoice", "f-credit"]);
    const report = uvaFor([alone], [invoice(), creditNote({ correctionLink: null })]);
    expect(report.unresolved).toEqual([expect.objectContaining({ transactionId: "t-charge", reason: "correction-unlinked" })]);
  });

  it("keeps a credit note whose original is connected nowhere as correction-unlinked", () => {
    const onlyCredit = tx("t-charge", "2025-08-04", -234, ["f-credit"]);
    const files = [invoice({ transactionIds: [] }), creditNote()];
    expect(resolve([onlyCredit], files).get("t-charge")).toMatchObject({
      status: "unlinked",
      reason: "original-unpaid",
      originalFileId: "f-invoice",
    });
    expect(uvaFor([onlyCredit], files).unresolved).toEqual([
      expect.objectContaining({ transactionId: "t-charge", reason: "correction-unlinked" }),
    ]);
  });

  it("settles only documents in EUR, the bank's unit", () => {
    const files = [invoice({ extractedCurrency: "USD" }), creditNote({ extractedCurrency: "USD" })];
    expect(resolve([charge], files).get("t-charge")).not.toHaveProperty("settlement");
    expect(resolve([charge], [invoice({ extractedCurrency: "EUR" }), creditNote({ extractedCurrency: "EUR" })]).get("t-charge")).toHaveProperty("settlement");
  });

  it("settles only an invoice and a correction of the same Partner, as matching proposes them", () => {
    expect(resolve([charge], [invoice(), creditNote({ partnerId: "p-other" })]).get("t-charge")).not.toHaveProperty("settlement");
    expect(resolve([charge], [invoice({ partnerId: null }), creditNote({ partnerId: null })]).get("t-charge")).not.toHaveProperty("settlement");
  });

  it("settles with the invoice's payment Receipt beside it, counted once with the invoice", () => {
    const receipt: CorrectionFileRecord = {
      id: "f-receipt",
      extractedAmount: 1404,
      documentType: "receipt",
      receiptLink: { fileId: "f-invoice" },
      partnerId: "p-soft",
      transactionIds: ["t-charge"],
    } as CorrectionFileRecord;
    const line = tx("t-charge", "2025-08-04", -234, ["f-invoice", "f-receipt", "f-credit"]);
    expect(resolve([line], [invoice(), receipt, creditNote()]).get("t-charge")).toHaveProperty("settlement");
    expect(
      summarizeConnectedFiles(
        [
          { fileId: "f-invoice", payment: 1404, extractionPending: false, partnerId: "p-soft", transactionIds: ["t-charge"] },
          { fileId: "f-receipt", payment: 1404, extractionPending: false, receiptOfFileId: "f-invoice", partnerId: "p-soft" },
          { fileId: "f-credit", payment: -1170, extractionPending: false, correctsFileId: "f-invoice", partnerId: "p-soft" },
        ],
        -234
      ).documentedAmount
    ).toBe(234);
  });

  it("does not settle a line carrying a third, unrelated File", () => {
    const other: CorrectionFileRecord = {
      id: "f-other",
      extractedAmount: 500,
      extractedVatAmount: 83,
      extractedVatPercent: 20,
      invoiceDirection: "incoming",
      transactionIds: ["t-charge"],
    };
    const three = tx("t-charge", "2025-08-04", -734, ["f-invoice", "f-credit", "f-other"]);
    expect(resolve([three], [invoice(), creditNote(), other]).get("t-charge")).toMatchObject({
      status: "unlinked",
      reason: "original-unpaid",
    });
  });

  it("does not settle a charge whose amount is not the original's total less the correction", () => {
    const wrong = tx("t-charge", "2025-08-04", -500, ["f-invoice", "f-credit"]);
    expect(resolve([wrong], [invoice(), creditNote()]).get("t-charge")).toMatchObject({ status: "unlinked" });
  });

  it("reduces a settled 0% sale in KZ 000 rather than dropping it", () => {
    // The User's own export invoice of 100,00 at 0%, its Invoice Correction
    // of -40,00, and the customer paying the 60,00 left.
    const sale: CorrectionFileRecord = {
      id: "f-sale",
      extractedAmount: 10000,
      extractedVatAmount: 0,
      extractedVatPercent: 0,
      invoiceDirection: "outgoing",
      partnerId: "p-customer",
      transactionIds: ["t-paid"],
    };
    const correction: CorrectionFileRecord = {
      id: "f-sale-correction",
      extractedAmount: -4000,
      extractedVatAmount: 0,
      extractedVatPercent: 0,
      extractedReferencedInvoiceNumber: "AR-1",
      invoiceDirection: "outgoing",
      partnerId: "p-customer",
      correctionLink: { fileId: "f-sale", setBy: "manual" },
      transactionIds: ["t-paid"],
    };
    const paid = tx("t-paid", "2025-08-04", 6000, ["f-sale", "f-sale-correction"]);
    const report = uvaFor([paid], [sale, correction]);
    expect(resolve([paid], [sale, correction]).get("t-paid")).toHaveProperty("settlement");
    expect(report.kennzahlen["000"].value).toBe(6000);
    expect(report.kennzahlen["011"].value).toBe(6000);
  });

  it("settles only through a stored correction link, not an Invoice Correction FiBuKI issued", () => {
    const sale: CorrectionFileRecord = {
      id: "f-sale",
      extractedAmount: 12000,
      extractedVatAmount: 2000,
      extractedVatPercent: 20,
      invoiceId: "inv-1",
      partnerId: "p-customer",
      transactionIds: ["t-paid"],
    };
    const issued: CorrectionFileRecord = {
      id: "f-issued",
      extractedAmount: -3000,
      extractedVatAmount: -500,
      extractedVatPercent: 20,
      invoiceId: "inv-2",
      partnerId: "p-customer",
      transactionIds: ["t-paid"],
    };
    const paid = tx("t-paid", "2025-08-04", 9000, ["f-sale", "f-issued"]);
    const c = resolveCorrections({
      transactions: [paid],
      filesById: new Map([sale, issued].map((f) => [f.id, f])),
      transactionsById: new Map(),
      invoicesById: new Map([
        ["inv-1", { id: "inv-1", fileId: "f-sale" }],
        ["inv-2", { id: "inv-2", fileId: "f-issued", correctsInvoice: { invoiceId: "inv-1" } }],
      ]),
    }).get("t-paid");
    expect(c).toMatchObject({ status: "unlinked", reason: "original-unpaid" });
  });

  it("reads a Partner nobody stated as not settled, in the shared predicate", () => {
    const docs = [
      { fileId: "f-invoice", payment: 1404, transactionIds: ["t-charge"] },
      { fileId: "f-credit", payment: -1170, correctsFileId: "f-invoice" },
    ];
    expect(settledPair(-234, docs)).toBeNull();
    expect(settledPair(-234, docs.map((d) => ({ ...d, partnerId: "p-soft" })))).not.toBeNull();
  });

  it("reads the settlement with the UVA's reconcile tolerance", () => {
    expect(SETTLEMENT_TOLERANCE_CENTS).toBe(RECONCILE_TOLERANCE_CENTS);
  });

  it("does not settle when the original is connected to any other Transaction, on either side", () => {
    // Paid in full in June, then connected again with its credit note: June
    // claimed the Vorsteuer, August must not claim it a second time.
    const paid = tx("t-paid", "2025-06-30", -1404, ["f-invoice"]);
    const files = [invoice({ transactionIds: ["t-paid", "t-charge"] }), creditNote()];
    const c = resolve([charge], files, [paid]).get("t-charge");
    expect(c).not.toHaveProperty("settlement");
    expect(uvaFor([charge], files, [paid]).kennzahlen["060"]).toBeUndefined();
  });

  it("leaves a refund line carrying both Files a refund when the original was paid elsewhere", () => {
    const paid = tx("t-paid", "2025-07-01", -1404, ["f-invoice"]);
    const refund = tx("t-refund", "2025-08-04", 1170, ["f-invoice", "f-credit"]);
    const files = [invoice({ transactionIds: ["t-paid", "t-refund"] }), creditNote({ transactionIds: ["t-refund"] })];
    const c = resolve([refund], files, [paid]).get("t-refund");
    expect(c).toMatchObject({ status: "linked", original: { paidByTransactionIds: ["t-paid"] } });
    expect(c).not.toHaveProperty("settlement");
  });
});
