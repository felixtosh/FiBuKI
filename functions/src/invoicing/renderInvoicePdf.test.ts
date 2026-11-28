/**
 * The Invoice PDF through the REAL react and @react-pdf/renderer, nothing mocked.
 *
 * Every other invoice test stubs `renderPdf`, so without this a react or
 * react-pdf upgrade that cannot render any more passes the whole suite.
 */

import { describe, it, expect } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { PDFParse } from "pdf-parse";
import { renderInvoicePdf } from "./renderInvoicePdf";
import { computeInvoiceTotals, type Invoice, type InvoiceLineItem } from "./types";

const LINES: InvoiceLineItem[] = [
  { id: "l1", description: "Beratung", quantity: 1.5, unitPrice: 3333, vatRate: 20 },
  { id: "l2", description: "Buch", quantity: 2, unitPrice: 1999, vatRate: 10 },
];

function invoice(extra: Partial<Invoice> = {}): Invoice {
  const day = (d: number) => Timestamp.fromDate(new Date(Date.UTC(2026, 0, d)));
  return {
    id: "inv-1",
    userId: "u1",
    status: "issued",
    namePrefix: "RE",
    number: "RE-2026-0001",
    numberSeq: 1,
    issuer: { entityId: "e1", name: "Stefan EPU", iban: "AT611904300234573201" },
    recipient: { partnerId: "p1", partnerType: "user", name: "Kunde GmbH" },
    issueDate: day(10),
    dueDate: day(24),
    paymentTerms: "Zahlbar innerhalb von 14 Tagen",
    lineItems: LINES,
    currency: "EUR",
    ...computeInvoiceTotals(LINES),
    createdAt: day(10),
    updatedAt: day(10),
    ...extra,
  } as Invoice;
}

async function textOf(pdf: Buffer): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(pdf) });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}

describe("renderInvoicePdf", () => {
  it("renders an Invoice to a PDF that carries its number, recipient and lines", async () => {
    const pdf = await renderInvoicePdf(invoice());
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const text = await textOf(pdf);
    expect(text).toContain("RE-2026-0001");
    expect(text).toContain("Kunde GmbH");
    expect(text).toContain("Beratung");
  }, 30_000);
});
