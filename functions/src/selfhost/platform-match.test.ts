/**
 * #873: a Platform payee (Amazon, Uber, Bolt, eDreams/Opodo, AliExpress)
 * matches the receipts sold through it.
 *
 * #876: a receipt that names its Platform (on the page, or as the Invoicing
 * Agent) connects by itself to that Platform's charge on an exact amount and
 * a close date. Two equal charges stay suggestions (the tie rule), and
 * neither side's Partner changes: the File's stays the seller (ADR-0003), the
 * Transaction's the Platform (ADR-0011).
 *
 * Driven from the outside: Files and Transactions in, File Connections and
 * stored suggestions out.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { refreshTransactionMatchesCallable } from "../matching/refreshTransactionMatchesCallable";

const db = getFirestore();
const ME = "platform-me";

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
const connectedLines = async (fileId: string) => ((await fileOf(fileId)).transactionIds as string[]).slice().sort();
const suggestionsOf = async (fileId: string) =>
  ((await fileOf(fileId)).transactionSuggestions ?? []) as Array<{
    transactionId: string;
    matchSources: string[];
    platform?: string;
  }>;
const recordOf = async (fileId: string, transactionId: string) =>
  (await db.collection("fileConnections").doc(`${fileId}__${transactionId}`).get()).data();

beforeEach(async () => {
  await __resetFirestoreShim();
  await seedPartner("p-amzn", "Amazon", ["AMZN Mktp DE"]);
  await seedPartner("p-seller", "Shenzhen Lianchuang Trading Co., Ltd.");
});

describe("#876: a receipt its Platform wrote connects to the Platform's charge", () => {
  /** A marketplace receipt Amazon wrote in the seller's name (§ 11 Abs 2 UStG). */
  async function seedSellerReceipt(id = "f-seller", fields: Record<string, unknown> = {}) {
    await seedFile(id, {
      extractedAmount: 2399,
      extractedDate: day("2025-06-10"),
      extractedPartner: "Shenzhen Lianchuang Trading Co., Ltd.",
      extractedIssuer: { name: "Shenzhen Lianchuang Trading Co., Ltd.", vatId: null, address: null },
      extractedInvoicingAgent: { name: "Amazon EU S.à r.l.", vatId: "LU20260743", address: null },
      extractedText: "Rechnung\nVerkauft von Shenzhen Lianchuang Trading Co., Ltd.\nAusgestellt von Amazon EU S.à r.l.",
      partnerId: "p-seller",
      ...fields,
    });
  }

  it("connects an Amazon seller's receipt to its AMZN Mktp charge by itself, giving the Platform as the reason", async () => {
    await seedSellerReceipt();
    await seedLine("t-amzn", "2025-06-11", -2399, { name: "AMZN Mktp DE*2K4LX7Q15", partnerId: "p-amzn" });

    await refresh("f-seller");

    expect(await connectedLines("f-seller")).toEqual(["t-amzn"]);
    const record = await recordOf("f-seller", "t-amzn");
    expect(record).toMatchObject({ connectionType: "auto_matched" });
    expect(record?.matchSources).toContain("platform");
    expect(record?.scoreBreakdown?.platform).toBe("Amazon");
  });

  it("keeps the File's Partner the seller and the Transaction's the Platform", async () => {
    await seedSellerReceipt();
    await seedLine("t-amzn", "2025-06-11", -2399, { name: "AMZN Mktp DE*2K4LX7Q15", partnerId: "p-amzn" });

    await refresh("f-seller");

    expect((await fileOf("f-seller")).partnerId).toBe("p-seller");
    expect((await lineOf("t-amzn")).partnerId).toBe("p-amzn");
  });

  it("only suggests the charge when the amount is 2% off, naming the Platform", async () => {
    await seedSellerReceipt("f-seller", { extractedAmount: 2448 });
    await seedLine("t-amzn", "2025-06-11", -2399, { name: "AMZN Mktp DE*2K4LX7Q15", partnerId: "p-amzn" });

    await refresh("f-seller");

    expect(await connectedLines("f-seller")).toEqual([]);
    const [suggestion] = await suggestionsOf("f-seller");
    expect(suggestion).toMatchObject({ transactionId: "t-amzn", platform: "Amazon" });
    expect(suggestion.matchSources).toContain("platform");
  });

  it("leaves two equal Amazon charges as suggestions (the tie rule)", async () => {
    await seedSellerReceipt();
    await seedLine("t-amzn-1", "2025-06-11", -2399, { name: "AMZN Mktp DE*AAA", partnerId: "p-amzn" });
    await seedLine("t-amzn-2", "2025-06-11", -2399, { name: "AMZN Mktp DE*BBB", partnerId: "p-amzn" });

    await refresh("f-seller");

    expect(await connectedLines("f-seller")).toEqual([]);
    expect((await suggestionsOf("f-seller")).map((s) => s.transactionId).sort()).toEqual(["t-amzn-1", "t-amzn-2"]);
  });

  it("connects an Uber receipt naming the driver's company to UBR* PENDING.UBER.COM", async () => {
    await seedPartner("p-taxi", "Taxi Muster GmbH");
    await seedFile("f-ride", {
      extractedAmount: 1870,
      extractedDate: day("2025-07-03"),
      extractedPartner: "Taxi Muster GmbH",
      extractedInvoicingAgent: { name: "Uber B.V.", vatId: "NL852071589B01", address: null },
      partnerId: "p-taxi",
    });
    await seedLine("t-uber", "2025-07-04", -1870, { name: "UBR* PENDING.UBER.COM" });

    await refresh("f-ride");

    expect(await connectedLines("f-ride")).toEqual(["t-uber"]);
  });

  it("connects an eDreams booking to its Opodo charge", async () => {
    await seedPartner("p-airline", "Austrian Airlines AG");
    await seedFile("f-flight", {
      extractedAmount: 31480,
      extractedDate: day("2025-09-01"),
      extractedPartner: "Austrian Airlines AG",
      extractedInvoicingAgent: { name: "Vacaciones eDreams S.L.", vatId: "ESB61965778", address: null },
      extractedText: "Ihre Buchungsbestätigung bei eDreams",
      partnerId: "p-airline",
    });
    await seedLine("t-opodo", "2025-09-02", -31480, { name: "OPODO LTD LONDON" });

    await refresh("f-flight");

    expect(await connectedLines("f-flight")).toEqual(["t-opodo"]);
  });
});

describe("#889: a receipt's text names its Platform only where it says the sale went through it", () => {
  it("connects a seller's invoice whose only Amazon mention is the marketplace footer, by itself", async () => {
    await seedPartner("p-beispiel", "Shenzhen Beispiel Handel Co., Ltd.");
    await seedFile("f-footer", {
      extractedAmount: 2399,
      extractedDate: day("2025-06-10"),
      extractedPartner: "Shenzhen Beispiel Handel Co., Ltd.",
      extractedIssuer: { name: "Shenzhen Beispiel Handel Co., Ltd.", vatId: null, address: null },
      extractedText:
        "Rechnung\nUSB-C Ladekabel 2m\nUm unseren Kundenservice zu kontaktieren, besuche www.amazon.de/contact-us",
      partnerId: "p-beispiel",
    });
    await seedLine("t-amzn", "2025-06-11", -2399, { name: "AMZN Mktp DE*2K4LX7Q15", partnerId: "p-amzn" });

    await refresh("f-footer");

    expect(await connectedLines("f-footer")).toEqual(["t-amzn"]);
    const record = await recordOf("f-footer", "t-amzn");
    expect(record).toMatchObject({ connectionType: "auto_matched" });
    expect(record?.matchSources).toContain("platform");
    expect(record?.scoreBreakdown?.platform).toBe("Amazon");
  });

  it("leaves a seller's invoice that mentions Amazon a suggestion on an Amazon charge, with no Platform reason", async () => {
    await seedPartner("p-huber", "Elektro Huber e.U.");
    await seedFile("f-huber", {
      extractedAmount: 2399,
      extractedDate: day("2025-06-10"),
      extractedPartner: "Elektro Huber e.U.",
      extractedIssuer: { name: "Elektro Huber e.U.", vatId: null, address: null },
      extractedText: "Rechnung\nHülle für Amazon Echo\nLadegerät, amazon basics kompatibel",
      partnerId: "p-huber",
    });
    await seedLine("t-amzn", "2025-06-11", -2399, { name: "AMZN Mktp DE*2K4LX7Q15", partnerId: "p-amzn" });

    await refresh("f-huber");

    expect(await connectedLines("f-huber")).toEqual([]);
    const [suggestion] = await suggestionsOf("f-huber");
    expect(suggestion.transactionId).toBe("t-amzn");
    expect(suggestion.matchSources).not.toContain("platform");
    expect(suggestion.platform).toBeUndefined();
  });
});
