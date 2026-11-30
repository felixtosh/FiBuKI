/**
 * #882: which side of the bank a File is paid on, and when a money-in line
 * is a refund of a purchase File (D9). Stored fields in, verdicts out.
 */

import { describe, it, expect } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { paymentSideOf, refundFitOf } from "../refundOriginal";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

describe("paymentSideOf", () => {
  it("pays a purchase by money out and a linked or clear correction by money in", () => {
    expect(paymentSideOf({ invoiceDirection: "incoming", extractedAmount: 5000 })).toBe("out");
    expect(paymentSideOf({ invoiceDirection: "incoming", correctionLink: { fileId: "f-1" } })).toBe("in");
    expect(
      paymentSideOf({ invoiceDirection: "incoming", extractedSelfDesignation: "Storno", extractedAmount: -5000 })
    ).toBe("in");
  });

  it("stays sign-blind for a correction whose signals disagree", () => {
    // A positive final invoice citing an earlier one's number.
    expect(
      paymentSideOf({ invoiceDirection: "incoming", extractedReferencedInvoiceNumber: "AR-12", extractedAmount: 5000 })
    ).toBeNull();
    // Negative figures and nothing else.
    expect(paymentSideOf({ invoiceDirection: "incoming", extractedAmount: -5000 })).toBeNull();
  });

  it("says nothing for a sale or an unknown direction", () => {
    expect(paymentSideOf({ invoiceDirection: "outgoing", extractedAmount: 5000 })).toBeNull();
    expect(paymentSideOf({ extractedAmount: 5000 })).toBeNull();
  });
});

describe("refundFitOf", () => {
  const purchase = {
    invoiceDirection: "incoming",
    extractedAmount: 9828,
    extractedCurrency: "EUR",
    extractedDate: day("2025-06-11"),
    extractedLineItems: [
      { description: "Item", amount: 4599, vatAmount: 0, vatPercent: 20 },
      { description: "Item", amount: 4599, vatAmount: 0, vatPercent: 20 },
      { description: "Shipping", amount: 188, vatAmount: 0, vatPercent: 20 },
      { description: "Fee", amount: 442, vatAmount: 0, vatPercent: 20 },
    ],
  };
  const line = (amount: number, currency = "EUR", date = "2025-06-20") => ({ amount, currency, date: day(date) });

  it("fits the full total, one item, or as many items as the File lists", () => {
    expect(refundFitOf(purchase, line(9828))).toBe("full");
    expect(refundFitOf(purchase, line(4599))).toBe("partial");
    expect(refundFitOf(purchase, line(9198))).toBe("partial");
  });

  it("never fits more of an item than the File lists", () => {
    // 188 x 16 = 3008: the shipping row is printed once.
    expect(refundFitOf(purchase, line(3008))).toBeNull();
    expect(refundFitOf(purchase, line(4599 * 3))).toBeNull();
  });

  it("never fits a line in another currency", () => {
    expect(refundFitOf(purchase, line(9828, "USD"))).toBeNull();
  });

  it("fits only on or after the File's day, within 90 days", () => {
    expect(refundFitOf(purchase, line(9828, "EUR", "2025-06-11"))).toBe("full");
    expect(refundFitOf(purchase, line(9828, "EUR", "2025-06-10"))).toBeNull();
    expect(refundFitOf(purchase, line(9828, "EUR", "2025-09-10"))).toBeNull();
  });
});
