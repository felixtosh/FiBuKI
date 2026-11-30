/**
 * #882: a refund bank line gets its documents connected, credit note or not
 * (ADR-0010, D9).
 *
 * The three cases seen on one real self-host account:
 *
 *  1. A refund with no credit note: the original purchase File, already on
 *     the charge it paid, is ranked as the refund line's original. Exactly
 *     one candidate at the File's full total connects by itself; a partial
 *     refund or several candidates stay suggestions.
 *  2. An Invoice Correction connects by itself to its refund line, and its
 *     original to the charge, not to the refund.
 *  3. A purchase File is never connected to a money-in line alone.
 *
 * Driven from the outside: Files and Transactions in, Matches, stored
 * suggestions, File Connections and the UVA out.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { connectFile } from "../fileConnections/writer";
import { refreshTransactionMatchesCallable } from "../matching/refreshTransactionMatchesCallable";
import { matchFilesForPartnerInternal } from "../matching/matchFilesForPartner";
import { filesForTransaction, refundOriginalsFor } from "../matching/matcher";
import { handleTool } from "../tools/handlers";
import { resolveCorrections, type CorrectionFileRecord } from "../corrections/resolveCorrections";
import { calculateUva } from "../uva/calculateUva";
import { buildUvaTransactions, type TransactionRecord } from "../uva/adapter";

const db = getFirestore();
const ME = "refund-me";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

async function seedPartner(id: string, name: string, aliases: string[] = []) {
  await db.collection("partners").doc(id).set({ userId: ME, name, aliases, isActive: true });
}

async function seedFile(id: string, fields: Record<string, unknown>) {
  await db.collection("files").doc(id).set({
    userId: ME,
    fileName: `${id}.pdf`,
    fileType: "application/pdf",
    extractionComplete: true,
    extractedCurrency: "EUR",
    invoiceDirection: "incoming",
    transactionIds: [],
    ...fields,
  });
}

async function seedLine(id: string, date: string, amount: number, fields: Record<string, unknown> = {}) {
  await db.collection("transactions").doc(id).set({
    userId: ME,
    sourceId: "src-1",
    amount,
    currency: "EUR",
    date: day(date),
    fileIds: [],
    ...fields,
  });
}

async function refresh(fileId: string) {
  await (refreshTransactionMatchesCallable as unknown as { run: (req: unknown) => Promise<unknown> }).run({
    data: { fileId },
    auth: { uid: ME, token: {} },
  });
}

const fileOf = async (id: string) => (await db.collection("files").doc(id).get()).data()!;
const lineOf = async (id: string) => (await db.collection("transactions").doc(id).get()).data()!;
const connectionsOf = async (fileId: string) =>
  (await db.collection("fileConnections").where("fileId", "==", fileId).get()).docs.map((d) => d.data());
const connectedLines = async (fileId: string) =>
  ((await fileOf(fileId)).transactionIds as string[]).slice().sort();
const suggestedLines = async (fileId: string) =>
  (((await fileOf(fileId)).transactionSuggestions ?? []) as Array<{ transactionId: string }>)
    .map((s) => s.transactionId)
    .sort();

beforeEach(async () => {
  await __resetFirestoreShim();
});

describe("case 3: a purchase File is never connected to a money-in line alone", () => {
  beforeEach(async () => {
    await seedPartner("p-topaz", "Topaz Labs", ["TOPAZ LABS SOFTWARE"]);
    await seedFile("f-topaz", {
      extractedAmount: 5896,
      extractedDate: day("2025-08-20"),
      extractedPartner: "Topaz Labs",
      partnerId: "p-topaz",
    });
  });

  it("connects to the charge, and to the refund line a day later only as its original", async () => {
    await seedLine("t-charge", "2025-08-20", -5896, { name: "TOPAZ LABS SOFTWARE", partnerId: "p-topaz" });
    await seedLine("t-refund", "2025-08-21", 5896, { name: "TOPAZ LABS SOFTWARE", partnerId: "p-topaz" });

    await refresh("f-topaz");

    expect(await connectedLines("f-topaz")).toEqual(["t-charge", "t-refund"]);
    const records = await connectionsOf("f-topaz");
    expect(records.find((c) => c.transactionId === "t-charge")?.autoConnectReason).toBeUndefined();
    expect(records.find((c) => c.transactionId === "t-refund")).toMatchObject({
      autoConnectReason: "refund_original",
    });
  });

  it("connects to nothing when only a money-in line is in reach", async () => {
    await seedLine("t-refund", "2025-08-21", 5896, { name: "TOPAZ LABS SOFTWARE", partnerId: "p-topaz" });

    await refresh("f-topaz");

    expect(await connectionsOf("f-topaz")).toEqual([]);
    expect(await suggestedLines("f-topaz")).toEqual([]);
  });
});

describe("case 2: an Invoice Correction connects to its refund line, its original to the payment", () => {
  const IBAN = "AT48 3200 0000 1234 5864";

  beforeEach(async () => {
    await seedPartner("p-free", "Freelancer", ["FREELANCER"]);
    await seedFile("f-fee", {
      extractedAmount: 336000,
      extractedVatAmount: 56000,
      extractedVatPercent: 20,
      extractedDate: day("2025-06-30"),
      extractedInvoiceNumber: "RE 4-2025",
      extractedIban: IBAN,
      extractedPartner: "Freelancer",
      partnerId: "p-free",
    });
    await seedLine("t-pay", "2025-07-01", -336000, {
      name: "FREELANCER",
      partnerIban: IBAN,
      reference: "RE 4-2025",
      partnerId: "p-free",
    });
    await seedLine("t-back", "2025-07-14", 336000, { name: "FREELANCER", partnerIban: IBAN, partnerId: "p-free" });
  });

  /** The cancellation note, linked to the fee note as its original. */
  async function seedStorno() {
    await seedFile("f-storno", {
      extractedAmount: -336000,
      extractedVatAmount: -56000,
      extractedVatPercent: 20,
      extractedDate: day("2025-07-10"),
      extractedSelfDesignation: "Stornorechnung",
      extractedReferencedInvoiceNumber: "RE 4-2025",
      extractedIban: IBAN,
      extractedPartner: "Freelancer",
      partnerId: "p-free",
      correctionLink: { fileId: "f-fee", setBy: "auto" },
    });
  }

  it("connects the cancellation note to the money-in line and the fee note to its payment", async () => {
    await seedStorno();
    await refresh("f-fee");
    await refresh("f-storno");

    expect(await connectedLines("f-fee")).toEqual(["t-pay"]);
    expect(await connectedLines("f-storno")).toEqual(["t-back"]);
    expect((await connectionsOf("f-storno"))[0]).toMatchObject({ connectionType: "auto_matched" });
    expect(await suggestedLines("f-fee")).not.toContain("t-back");
    expect(await suggestedLines("f-storno")).not.toContain("t-pay");
  });

  it("is the same in the other order", async () => {
    await seedStorno();
    await refresh("f-storno");
    await refresh("f-fee");

    expect(await connectedLines("f-fee")).toEqual(["t-pay"]);
    expect(await connectedLines("f-storno")).toEqual(["t-back"]);
  });

  it("moves the refund line from the fee note to its cancellation note when the note is found later", async () => {
    await refresh("f-fee");
    // Until a credit note turns up, the fee note is the refund's original (D9).
    expect(await connectedLines("f-fee")).toEqual(["t-back", "t-pay"]);

    await seedStorno();
    await refresh("f-storno");

    expect(await connectedLines("f-fee")).toEqual(["t-pay"]);
    expect(await connectedLines("f-storno")).toEqual(["t-back"]);
    expect((await lineOf("t-back")).fileIds).toEqual(["f-storno"]);
    expect(await kz067Of("t-back", 3)).toBe(-56000);
  });
});

/** The refund line's KZ 067 in the UVA, resolved from the stored records as the period run does. */
async function kz067Of(refundId: string, quarter: number): Promise<number | undefined> {
  const files = (await db.collection("files").where("userId", "==", ME).get()).docs.map(
    (d) => ({ id: d.id, ...d.data() }) as CorrectionFileRecord
  );
  const lines = (await db.collection("transactions").where("userId", "==", ME).get()).docs.map(
    (d) => ({ id: d.id, ...d.data() }) as unknown as TransactionRecord
  );
  const refund = lines.find((t) => t.id === refundId)!;
  const filesById = new Map(files.map((f) => [f.id, f]));
  const corrections = resolveCorrections({
    transactions: [refund],
    filesById,
    transactionsById: new Map(lines.map((t) => [t.id, t])),
  });
  const report = calculateUva({
    period: { year: 2025, period: quarter, type: "quarterly" },
    transactions: buildUvaTransactions([refund], {
      filesById,
      categoriesById: new Map(),
      correctionByTransactionId: corrections,
    }),
  });
  return report.kennzahlen["067"]?.value;
}

describe("case 1: a refund with no credit note gets its original purchase File (D9)", () => {
  beforeEach(async () => {
    await seedPartner("p-amzn", "Amazon", ["AMZN Mktp DE"]);
  });

  /** A paid Amazon order: the File on the charge it paid. */
  async function seedPaidOrder(fileId: string, chargeId: string, date: string, amount: number, extra = {}) {
    await seedFile(fileId, {
      extractedAmount: amount,
      extractedVatAmount: Math.round(amount / 6),
      extractedVatPercent: 20,
      extractedDate: day(date),
      extractedPartner: "Amazon",
      partnerId: "p-amzn",
      transactionMatchComplete: true,
      ...extra,
    });
    await seedLine(chargeId, date, -amount, { name: `AMZN Mktp DE*${chargeId}`, partnerId: "p-amzn" });
    await connectFile(db, ME, { fileId, transactionId: chargeId }, { origin: "manual" });
  }

  it("connects the only paid order at the refund's full amount by itself, and the UVA reverses its Vorsteuer", async () => {
    await seedPaidOrder("f-order", "t-charge", "2025-11-13", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-order")).toEqual(["t-charge", "t-refund"]);
    const record = (await connectionsOf("f-order")).find((c) => c.transactionId === "t-refund");
    expect(record).toMatchObject({ connectionType: "auto_matched", autoConnectReason: "refund_original" });
    const history = ((await lineOf("t-refund")).automationHistory ?? []) as Array<{ actor?: string }>;
    expect(history.some((e) => e.actor === "auto")).toBe(true);
    // 30.08 at 20%: 5.01 Vorsteuer claimed on the charge, all of it taken back.
    expect(await kz067Of("t-refund", 4)).toBe(-501);
  });

  it("never gives one order back twice: a second refund line of the same amount connects nothing", async () => {
    await seedPaidOrder("f-order", "t-charge", "2025-11-13", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });
    await matchFilesForPartnerInternal(ME, "p-amzn");
    expect(await connectedLines("f-order")).toEqual(["t-charge", "t-refund"]);

    await seedLine("t-refund-2", "2025-12-12", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });
    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-order")).toEqual(["t-charge", "t-refund"]);
    expect(await refundOriginalsFor(db as never, ME, await db.collection("transactions").doc("t-refund-2").get())).toEqual([]);
  });

  it("connects it from the File's side too, when the order is matched after the refund arrived", async () => {
    await seedFile("f-order", {
      extractedAmount: 3008,
      extractedVatAmount: 501,
      extractedVatPercent: 20,
      extractedDate: day("2025-11-13"),
      extractedPartner: "Amazon",
      partnerId: "p-amzn",
    });
    await seedLine("t-charge", "2025-11-13", -3008, { name: "AMZN Mktp DE*482T24AF5", partnerId: "p-amzn" });
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await refresh("f-order");

    expect(await connectedLines("f-order")).toEqual(["t-charge", "t-refund"]);
  });

  it("suggests a partial refund of one line item, connects nothing, and accepting it reverses only that share", async () => {
    await seedPaidOrder("f-order", "t-charge", "2025-06-11", 9828, {
      extractedVatAmount: 1638,
      extractedLineItems: [
        { description: "Item", vatPercent: 20, vatAmount: 767, amount: 4599 },
        { description: "Item", vatPercent: 20, vatAmount: 767, amount: 4599 },
        { description: "Versand", vatPercent: 20, vatAmount: 105, amount: 630 },
      ],
    });
    await seedLine("t-refund", "2025-06-11", 4599, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-order")).toEqual(["t-charge"]);
    expect(await suggestedLines("f-order")).toEqual(["t-refund"]);
    const offered = await filesForTransaction(db, ME, await db.collection("transactions").doc("t-refund").get());
    expect(offered.matches.map((m) => m.fileId)).toEqual(["f-order"]);

    await connectFile(db, ME, { fileId: "f-order", transactionId: "t-refund" }, { origin: "manual" });
    // 45.99 of 98.28 gives back 45.99 / 98.28 of the 16.38 claimed: 7.66 or 7.67.
    const kz067 = (await kz067Of("t-refund", 2))!;
    expect(kz067).toBeLessThanOrEqual(-766);
    expect(kz067).toBeGreaterThanOrEqual(-767);
  });

  it("suggests both of two paid orders at the refund's amount and connects neither", async () => {
    await seedPaidOrder("f-a", "t-a", "2025-11-01", 3008);
    await seedPaidOrder("f-b", "t-b", "2025-11-20", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-a")).toEqual(["t-a"]);
    expect(await connectedLines("f-b")).toEqual(["t-b"]);
    expect(await suggestedLines("f-a")).toEqual(["t-refund"]);
    expect(await suggestedLines("f-b")).toEqual(["t-refund"]);
  });

  it("proposes no order that is unpaid, dated after the refund, or more than 90 days before it", async () => {
    await seedFile("f-unpaid", {
      extractedAmount: 3008,
      extractedDate: day("2025-11-13"),
      extractedPartner: "Amazon",
      partnerId: "p-amzn",
    });
    await seedPaidOrder("f-late", "t-late", "2025-12-15", 3008);
    await seedPaidOrder("f-old", "t-old", "2025-08-01", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect((await lineOf("t-refund")).fileIds).toEqual([]);
    const offered = await filesForTransaction(db, ME, await db.collection("transactions").doc("t-refund").get());
    expect(offered.matches.filter((m) => m.confidence >= 50)).toEqual([]);
  });

  it("connects no order dated in the Closed stretch, and suggests it instead", async () => {
    await seedPaidOrder("f-order", "t-charge", "2025-11-13", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });
    await handleTool(ME, "set_fiscal_years", { trackedFrom: "2025-01", closedThrough: "2025-11" });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-order")).toEqual(["t-charge"]);
    expect(await suggestedLines("f-order")).toEqual(["t-refund"]);
  });

  it("leaves a pair the User declined alone", async () => {
    await seedPaidOrder("f-order", "t-charge", "2025-11-13", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, {
      name: "AMZN Mktp DE",
      partnerId: "p-amzn",
      rejectedFileIds: ["f-order"],
    });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-order")).toEqual(["t-charge"]);
    expect(await suggestedLines("f-order")).toEqual([]);
  });
});

const AMAZON_EU = { name: "Amazon EU S.à r.l.", vatId: "LU20260743", address: null };

describe("#888: a Platform's refund line gets the seller's document", () => {
  beforeEach(async () => {
    await seedPartner("p-amzn", "Amazon", ["AMZN Mktp DE"]);
    await seedPartner("p-seller", "Shenzhen Lianchuang Trading Co., Ltd.");
  });

  /** A marketplace seller's receipt Amazon wrote in the seller's name, on the AMZN Mktp charge it paid. */
  async function seedPaidSellerOrder(fileId: string, chargeId: string, date: string, amount: number, extra = {}) {
    await seedFile(fileId, {
      extractedAmount: amount,
      extractedVatAmount: Math.round(amount / 6),
      extractedVatPercent: 20,
      extractedDate: day(date),
      extractedPartner: "Shenzhen Lianchuang Trading Co., Ltd.",
      extractedText: "Rechnung\nVerkauft von Shenzhen Lianchuang Trading Co., Ltd.\nAusgestellt von Amazon EU S.à r.l.",
      extractedInvoicingAgent: AMAZON_EU,
      partnerId: "p-seller",
      transactionMatchComplete: true,
      ...extra,
    });
    await seedLine(chargeId, date, -amount, { name: `AMZN Mktp DE*${chargeId}`, partnerId: "p-amzn" });
    await connectFile(db, ME, { fileId, transactionId: chargeId }, { origin: "manual" });
  }

  const txDoc = (id: string) => db.collection("transactions").doc(id).get();

  it("offers an Amazon refund line the seller's paid receipt, giving the Platform as the reason", async () => {
    await seedPaidSellerOrder("f-seller", "t-charge", "2025-11-13", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    const [original] = await refundOriginalsFor(db as never, ME, await txDoc("t-refund"));

    expect(original?.match.fileId).toBe("f-seller");
    expect(original?.fit).toBe("full");
    expect(original?.match.matchSources).toContain("platform");
    expect(original?.match.matchSources).not.toContain("partner");
    expect(original?.match.breakdown.platform).toBe("Amazon");
  });

  it("connects the only seller receipt at the refund's full amount by itself, and the UVA reverses its Vorsteuer", async () => {
    await seedPaidSellerOrder("f-seller", "t-charge", "2025-11-13", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-seller")).toEqual(["t-charge", "t-refund"]);
    const record = (await connectionsOf("f-seller")).find((c) => c.transactionId === "t-refund");
    expect(record).toMatchObject({ connectionType: "auto_matched", autoConnectReason: "refund_original" });
    expect(record?.matchSources).toContain("platform");
    expect((await fileOf("f-seller")).partnerId).toBe("p-seller");
    expect((await lineOf("t-refund")).partnerId).toBe("p-amzn");
    expect(await kz067Of("t-refund", 4)).toBe(-501);
  });

  it("connects it from the receipt's side too, when the receipt is matched after the refund arrived", async () => {
    await seedFile("f-seller", {
      extractedAmount: 3008,
      extractedVatAmount: 501,
      extractedVatPercent: 20,
      extractedDate: day("2025-11-13"),
      extractedPartner: "Shenzhen Lianchuang Trading Co., Ltd.",
      extractedText: "Verkauft von Shenzhen Lianchuang Trading Co., Ltd.\nAusgestellt von Amazon EU S.à r.l.",
      extractedInvoicingAgent: AMAZON_EU,
      partnerId: "p-seller",
    });
    await seedLine("t-charge", "2025-11-14", -3008, { name: "AMZN Mktp DE*482T24AF5", partnerId: "p-amzn" });
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await refresh("f-seller");

    expect(await connectedLines("f-seller")).toEqual(["t-charge", "t-refund"]);
  });

  it("finds the receipt of a seller the User always pays through Amazon, though it names no Platform (#880)", async () => {
    const plain = {
      extractedText: "Rechnung\nVerkauft von Shenzhen Lianchuang Trading Co., Ltd.\nBestellt über Amazon.de",
      extractedInvoicingAgent: null,
    };
    await seedPaidSellerOrder("f-old-1", "t-old-1", "2025-10-01", 1299, plain);
    await seedPaidSellerOrder("f-old-2", "t-old-2", "2025-10-08", 4550, plain);
    await seedPaidSellerOrder("f-seller", "t-charge", "2025-11-13", 3008, plain);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    const originals = await refundOriginalsFor(db as never, ME, await txDoc("t-refund"));

    expect(originals.map((o) => o.match.fileId)).toEqual(["f-seller"]);
    expect(originals[0].match.breakdown.platform).toBe("Amazon");
  });

  it("learns no Platform from a Partner another User owns, as the purchase side does not (#411)", async () => {
    await db.collection("partners").doc("p-seller").set({ userId: "someone-else", name: "Shenzhen Lianchuang", aliases: [] });
    const plain = {
      extractedText: "Rechnung\nVerkauft von Shenzhen Lianchuang Trading Co., Ltd.\nBestellt über Amazon.de",
      extractedInvoicingAgent: null,
    };
    await seedPaidSellerOrder("f-old-1", "t-old-1", "2025-10-01", 1299, plain);
    await seedPaidSellerOrder("f-old-2", "t-old-2", "2025-10-08", 4550, plain);
    await seedPaidSellerOrder("f-seller", "t-charge", "2025-11-13", 3008, plain);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    expect(await refundOriginalsFor(db as never, ME, await txDoc("t-refund"))).toEqual([]);
  });

  it("finds a driver company's receipt for an Uber refund line that has no Partner", async () => {
    await seedPartner("p-taxi", "Taxi Muster GmbH");
    await seedFile("f-ride", {
      extractedAmount: 1870,
      extractedDate: day("2025-07-03"),
      extractedPartner: "Taxi Muster GmbH",
      extractedInvoicingAgent: { name: "Uber B.V.", vatId: "NL852071589B01", address: null },
      partnerId: "p-taxi",
    });
    await seedLine("t-ride", "2025-07-04", -1870, { name: "UBR* PENDING.UBER.COM" });
    await connectFile(db, ME, { fileId: "f-ride", transactionId: "t-ride" }, { origin: "manual" });
    await seedLine("t-back", "2025-07-09", 1870, { name: "UBR* PENDING.UBER.COM" });

    const offered = await filesForTransaction(db, ME, await txDoc("t-back"));

    const match = offered.matches.find((m) => m.fileId === "f-ride");
    expect(match?.matchSources).toContain("platform");
    expect(match?.breakdown.platform).toBe("Uber");
  });

  it("suggests both of two seller receipts at the refund's amount and connects neither", async () => {
    await seedPaidSellerOrder("f-a", "t-a", "2025-11-01", 3008);
    await seedPaidSellerOrder("f-b", "t-b", "2025-11-20", 3008);
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-a")).toEqual(["t-a"]);
    expect(await connectedLines("f-b")).toEqual(["t-b"]);
    expect(await suggestedLines("f-a")).toEqual(["t-refund"]);
    expect(await suggestedLines("f-b")).toEqual(["t-refund"]);
  });

  it("connects a seller's credit note to the Amazon refund line by itself, naming the Platform", async () => {
    await seedPaidSellerOrder("f-seller", "t-charge", "2025-11-13", 3008);
    await seedFile("f-credit", {
      extractedAmount: -3008,
      extractedVatAmount: -501,
      extractedVatPercent: 20,
      extractedDate: day("2025-12-10"),
      extractedSelfDesignation: "Gutschrift",
      extractedPartner: "Shenzhen Lianchuang Trading Co., Ltd.",
      extractedText: "Gutschrift\nVerkauft von Shenzhen Lianchuang Trading Co., Ltd.\nAusgestellt von Amazon EU S.à r.l.",
      extractedInvoicingAgent: AMAZON_EU,
      partnerId: "p-seller",
      correctionLink: { fileId: "f-seller", setBy: "auto" },
    });
    await seedLine("t-refund", "2025-12-11", 3008, { name: "AMZN Mktp DE", partnerId: "p-amzn" });

    await refresh("f-credit");

    expect(await connectedLines("f-credit")).toEqual(["t-refund"]);
    expect((await connectionsOf("f-credit"))[0]?.matchSources).toContain("platform");
    expect(await connectedLines("f-seller")).toEqual(["t-charge"]);
  });

  it("keeps a refund line whose payee is no Platform to its own Partner's Files", async () => {
    await seedPaidSellerOrder("f-seller", "t-charge", "2025-11-13", 3008);
    await seedPartner("p-topaz", "Topaz Labs", ["TOPAZ LABS SOFTWARE"]);
    await seedLine("t-topaz-back", "2025-12-11", 3008, { name: "TOPAZ LABS SOFTWARE", partnerId: "p-topaz" });

    expect(await refundOriginalsFor(db as never, ME, await txDoc("t-topaz-back"))).toEqual([]);
    await refresh("f-seller");
    expect(await connectedLines("f-seller")).toEqual(["t-charge"]);
    expect(await suggestedLines("f-seller")).not.toContain("t-topaz-back");
  });
});
