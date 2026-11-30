/**
 * #895: an invoice and its Invoice Correction settled in one smaller charge.
 *
 * A subscription invoice of 14,04 (11,70 net, 2,34 VAT) and its credit note
 * of -11,70 (-9,75 net, -1,95 VAT) are charged together once, as 2,34. Driven
 * from the outside: Files and Transactions as stored, then the period run,
 * the correction view, Coverage and the matcher.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";
import { runUvaForPeriod } from "../reports/uvaPeriodRun";
import { handleTool } from "../tools/handlers";
import { combinedMatchesForTransaction, selectCombinedConnect } from "../matching/matcher";
import { documentedAmountsOf, loadConnectedFiles } from "../matching/documentedAmounts";
import { deriveCoverage, deriveOutstanding, filePaymentTotal } from "../matching/coverage";

const db = getFirestore();
const ME = "settle-me";
const Q3 = { year: 2025, period: 3, type: "quarterly" as const };

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00.000Z`));

async function seedInvoice(transactionIds: string[] = []) {
  await db.collection("files").doc("f-invoice").set({
    userId: ME,
    fileName: "invoice.pdf",
    extractionComplete: true,
    extractedAmount: 1404,
    extractedVatAmount: 234,
    extractedVatPercent: 20,
    extractedCurrency: "EUR",
    extractedDate: day("2025-06-29"),
    extractedInvoiceNumber: "INV-1",
    invoiceDirection: "incoming",
    partnerId: "p-soft",
    transactionIds,
  });
}

async function seedCreditNote(transactionIds: string[] = [], link: string | null = "f-invoice") {
  await db.collection("files").doc("f-credit").set({
    userId: ME,
    fileName: "credit.pdf",
    extractionComplete: true,
    extractedAmount: -1170,
    extractedVatAmount: -195,
    extractedVatPercent: 20,
    extractedCurrency: "EUR",
    extractedDate: day("2025-07-29"),
    extractedReferencedInvoiceNumber: "INV-1",
    extractedSelfDesignation: "Gutschrift",
    invoiceDirection: "incoming",
    partnerId: "p-soft",
    transactionIds,
    ...(link ? { correctionLink: { fileId: link, setBy: "manual" } } : {}),
  });
}

async function seedCharge(fileIds: string[] = [], fields: Record<string, unknown> = {}) {
  await db.collection("transactions").doc("t-charge").set({
    userId: ME,
    sourceId: "src-1",
    date: day("2025-08-04"),
    amount: -234,
    currency: "EUR",
    name: "SOFTWARE SUBSCRIPTION",
    partner: "Software",
    fileIds,
    isComplete: fileIds.length > 0,
    ...fields,
  });
}

/** Both Files connected to the charge, the credit note linked to the invoice. */
async function seedSettled() {
  await seedInvoice(["t-charge"]);
  await seedCreditNote(["t-charge"]);
  await seedCharge(["f-invoice", "f-credit"]);
  for (const fileId of ["f-invoice", "f-credit"]) {
    await db.collection("fileConnections").doc(`c-${fileId}`).set({
      userId: ME,
      fileId,
      transactionId: "t-charge",
    });
  }
}

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
});

describe("an invoice and its credit note settled in one charge (#895)", () => {
  it("the period run claims the invoice's Vorsteuer, reverses the credit note's share, and lists nothing unresolved", async () => {
    await seedSettled();
    const { result } = await runUvaForPeriod(db as never, ME, Q3);
    expect(result.kennzahlen["060"].value).toBe(234);
    expect(result.kennzahlen["067"].value).toBe(-195);
    expect(result.unresolved.filter((u) => u.transactionId === "t-charge")).toEqual([]);
    expect(result.corrections).toEqual([
      expect.objectContaining({ transactionId: "t-charge", status: "linked", paidByTransactionIds: ["t-charge"] }),
    ]);
  });

  it("the correction view names the charge as what paid the original", async () => {
    await seedSettled();
    const view = (await handleTool(ME, "get_correction", { fileId: "f-credit" })) as {
      original: { fileId: string; paidBy: Array<{ id: string }> };
    };
    expect(view.original.fileId).toBe("f-invoice");
    expect(view.original.paidBy.map((t) => t.id)).toEqual(["t-charge"]);
  });

  it("names only the earlier payment when the invoice was also paid on another line", async () => {
    await seedSettled();
    await db.collection("files").doc("f-invoice").update({ transactionIds: ["t-paid", "t-charge"] });
    await db.collection("transactions").doc("t-paid").set({
      userId: ME,
      sourceId: "src-1",
      date: day("2025-06-30"),
      amount: -1404,
      currency: "EUR",
      fileIds: ["f-invoice"],
    });
    const view = (await handleTool(ME, "get_correction", { fileId: "f-credit" })) as {
      original: { paidBy: Array<{ id: string }> };
    };
    expect(view.original.paidBy.map((t) => t.id)).toEqual(["t-paid"]);
  });

  it("shows the charge as fully documented, and the invoice as paid in full", async () => {
    await seedSettled();
    const connected = await loadConnectedFiles(["t-charge"]);
    const documented = documentedAmountsOf(connected).get("t-charge") ?? 0;
    expect(documented).toBe(234);
    expect(deriveCoverage(-234, documented).remainder).toBe(0);

    const outstanding = deriveOutstanding(
      { fileId: "f-invoice", payment: filePaymentTotal(1404, null) },
      [{ transactionAmount: -234, files: connected.get("t-charge")! }]
    );
    expect(outstanding).toMatchObject({ outstanding: 0 });
  });

  it("leaves a line with a third File neither settled in the UVA nor documented to the cent", async () => {
    await seedSettled();
    await db.collection("files").doc("f-other").set({
      userId: ME,
      extractionComplete: true,
      extractedAmount: 500,
      extractedCurrency: "EUR",
      invoiceDirection: "incoming",
      transactionIds: ["t-charge"],
    });
    await db.collection("fileConnections").doc("c-f-other").set({ userId: ME, fileId: "f-other", transactionId: "t-charge" });
    await db.collection("transactions").doc("t-charge").update({ amount: -734, fileIds: ["f-invoice", "f-credit", "f-other"] });

    const { result } = await runUvaForPeriod(db as never, ME, Q3);
    expect(result.unresolved).toEqual([
      expect.objectContaining({ transactionId: "t-charge", reason: "correction-unlinked" }),
    ]);
    const documented = documentedAmountsOf(await loadConnectedFiles(["t-charge"])).get("t-charge");
    expect(documented).toBe(3074);
  });

  it("leaves a refund line carrying the invoice and its credit note documented in full", async () => {
    await seedSettled();
    await db.collection("transactions").doc("t-charge").update({ amount: 1170 });
    expect(documentedAmountsOf(await loadConnectedFiles(["t-charge"])).get("t-charge")).toBe(2574);
  });

  it("keeps a credit note whose original is connected nowhere as correction-unlinked", async () => {
    await seedInvoice([]);
    await seedCreditNote(["t-charge"]);
    await seedCharge(["f-credit"]);
    const { result } = await runUvaForPeriod(db as never, ME, Q3);
    expect(result.unresolved).toEqual([
      expect.objectContaining({ transactionId: "t-charge", reason: "correction-unlinked" }),
    ]);
  });

  it("keeps a credit note with no original linked as correction-unlinked", async () => {
    await seedInvoice(["t-charge"]);
    await seedCreditNote(["t-charge"], null);
    await seedCharge(["f-invoice", "f-credit"]);
    const { result } = await runUvaForPeriod(db as never, ME, Q3);
    expect(result.unresolved).toEqual([
      expect.objectContaining({ transactionId: "t-charge", reason: "correction-unlinked" }),
    ]);
  });
});

describe("the pair is suggested for the charge (#895)", () => {
  async function seedUnconnected() {
    await seedInvoice();
    await seedCreditNote();
    await seedCharge();
  }

  it("suggests the invoice and its credit note as a Combined Match for the charge", async () => {
    await seedUnconnected();
    const matches = await combinedMatchesForTransaction(db, ME, await db.collection("transactions").doc("t-charge").get());
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      fileIds: ["f-credit", "f-invoice"],
      sum: 234,
      settlesOriginalFileId: "f-invoice",
    });
    expect(matches[0].files).toEqual(
      expect.arrayContaining([
        { fileId: "f-invoice", amount: 1404 },
        { fileId: "f-credit", amount: -1170 },
      ])
    );
  });

  it("never connects the pair by itself", async () => {
    await seedUnconnected();
    const judged = await selectCombinedConnect(db, ME, await db.collection("transactions").doc("t-charge").get());
    expect(judged.matches).toHaveLength(1);
    expect(judged.pick).toBeNull();
    expect(judged.refusal).toMatch(/suggestion only/);
  });

  it("connects both Files when the User accepts the pair, and the period run then settles it", async () => {
    await seedUnconnected();
    await handleTool(ME, "accept_combined_match", { transactionId: "t-charge", fileIds: ["f-invoice", "f-credit"] });
    await __whenShimIdle();
    const charge = (await db.collection("transactions").doc("t-charge").get()).data();
    expect([...((charge?.fileIds as string[] | undefined) ?? [])].sort()).toEqual(["f-credit", "f-invoice"]);
    const { result } = await runUvaForPeriod(db as never, ME, Q3);
    expect(result.kennzahlen["060"].value).toBe(234);
    expect(result.kennzahlen["067"].value).toBe(-195);
  });

  it("suggests nothing when the credit note is not linked to the invoice, or another Partner issued it", async () => {
    await seedInvoice();
    await seedCreditNote([], null);
    await seedCharge();
    const tx = () => db.collection("transactions").doc("t-charge").get();
    expect(await combinedMatchesForTransaction(db, ME, await tx())).toEqual([]);

    await seedCreditNote();
    await db.collection("files").doc("f-credit").update({ partnerId: "p-other" });
    expect(await combinedMatchesForTransaction(db, ME, await tx())).toEqual([]);
  });

  it("suggests nothing when the amounts do not settle to the charge", async () => {
    await seedInvoice();
    await seedCreditNote();
    await seedCharge([], { amount: -300 });
    expect(
      await combinedMatchesForTransaction(db, ME, await db.collection("transactions").doc("t-charge").get())
    ).toEqual([]);
  });

  it("leaves a rejected pair rejected", async () => {
    await seedUnconnected();
    await handleTool(ME, "reject_combined_match", {
      transactionId: "t-charge",
      fileIds: ["f-invoice", "f-credit"],
      reason: "not this one",
    });
    expect(
      await combinedMatchesForTransaction(db, ME, await db.collection("transactions").doc("t-charge").get())
    ).toEqual([]);
    expect((await db.collection("files").doc("f-credit").get()).data()?.correctionLink).toEqual({
      fileId: "f-invoice",
      setBy: "manual",
    });
  });
});
