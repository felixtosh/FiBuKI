/**
 * #881: a Combined Match connects by itself when it is the only exact set
 * (ADR-0020). All five must hold: the sum is cent-exact; every File is dated
 * within 7 days before or 3 days after the Transaction; it is the only set
 * that adds up; no File in it is wanted as much by another Transaction; its
 * Confidence clears the auto threshold. Otherwise it stays a suggestion.
 *
 * Driven from the outside, as the upload trigger and Partner matching run:
 * Files and Transactions in, File Connections and Combined Matches out.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { refreshTransactionMatchesCallable } from "../matching/refreshTransactionMatchesCallable";
import { combinedMatchesForTransaction, selectCombinedConnect } from "../matching/matcher";
import { matchFilesForPartnerInternal } from "../matching/matchFilesForPartner";
import { unlinkFile } from "../fileConnections/writer";

const db = getFirestore();
const ME = "combined-auto-me";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

async function seedPartner(id: string, name: string, aliases: string[] = []) {
  await db.collection("partners").doc(id).set({ userId: ME, name, aliases, isActive: true });
}

/** An Amazon marketplace receipt: the seller is the Partner, Amazon wrote it in the seller's name. */
async function seedMarketplaceFile(id: string, amount: number, date: string, fields: Record<string, unknown> = {}) {
  await db.collection("files").doc(id).set({
    userId: ME,
    fileName: `${id}.pdf`,
    fileType: "application/pdf",
    extractionComplete: true,
    extractedAmount: amount,
    extractedCurrency: "EUR",
    extractedDate: day(date),
    extractedText: "Rechnung\nVerkauft von einem Marketplace-Verkäufer\nAusgestellt von Amazon EU S.à r.l.",
    extractedInvoicingAgent: { name: "Amazon EU S.à r.l.", vatId: "LU20260743", address: null },
    invoiceDirection: "incoming",
    transactionIds: [],
    ...fields,
  });
}

const ALIEXPRESS = { name: "AliExpress E-Commerce One Pte. Ltd.", vatId: null, address: null };

async function seedLine(id: string, date: string, amount: number, fields: Record<string, unknown> = {}) {
  await db.collection("transactions").doc(id).set({
    userId: ME,
    sourceId: "src-1",
    amount,
    currency: "EUR",
    date: day(date),
    name: "AMZN Mktp DE*2K4LX7Q15",
    partnerId: "p-amzn",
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

/** The upload trigger for each File in turn, as they arrive. */
async function upload(...fileIds: string[]) {
  for (const id of fileIds) await refresh(id);
}

const fileOf = async (id: string) => (await db.collection("files").doc(id).get()).data()!;
const lineOf = async (id: string) => (await db.collection("transactions").doc(id).get()).data()!;
const connectedLines = async (fileId: string) => ((await fileOf(fileId)).transactionIds as string[]).slice().sort();
const recordOf = async (fileId: string, transactionId: string) =>
  (await db.collection("fileConnections").doc(`${fileId}__${transactionId}`).get()).data();
const setsFor = async (txId: string) =>
  (await combinedMatchesForTransaction(db, ME, await db.collection("transactions").doc(txId).get())).map(
    (m) => m.fileIds
  );
const refusalFor = async (txId: string) =>
  (await selectCombinedConnect(db, ME, await db.collection("transactions").doc(txId).get())).refusal;

/** #881's example: 16.55 + 17.28, the day before an AMZN Mktp DE charge of 33.83. */
async function seedAmazonOrder() {
  await seedMarketplaceFile("f-1655", 1655, "2025-06-09", { partnerId: "p-seller-a" });
  await seedMarketplaceFile("f-1728", 1728, "2025-06-09", { partnerId: "p-seller-b" });
  await seedLine("t-3383", "2025-06-10", -3383);
}

beforeEach(async () => {
  await __resetFirestoreShim();
  await seedPartner("p-amzn", "Amazon", ["AMZN Mktp DE"]);
  await seedPartner("p-seller-a", "Shenzhen Lianchuang Trading Co., Ltd.");
  await seedPartner("p-seller-b", "Guangzhou Mingrui Electronics Co., Ltd.");
});

describe("#881: the only exact set connects by itself", () => {
  it("connects two Amazon marketplace Files of 16.55 and 17.28 to an AMZN Mktp DE charge of 33.83 the day after", async () => {
    await seedAmazonOrder();

    await upload("f-1655", "f-1728");

    expect(await connectedLines("f-1655")).toEqual(["t-3383"]);
    expect(await connectedLines("f-1728")).toEqual(["t-3383"]);
    expect(((await lineOf("t-3383")).fileIds as string[]).slice().sort()).toEqual(["f-1655", "f-1728"]);
  });

  it("gives both File Connections the auto-connect origin, the combined reason and one shared set id", async () => {
    await seedAmazonOrder();

    await upload("f-1655", "f-1728");

    const a = await recordOf("f-1655", "t-3383");
    const b = await recordOf("f-1728", "t-3383");
    for (const record of [a, b]) {
      expect(record).toMatchObject({ origin: "auto", connectionType: "auto_matched", autoConnectReason: "combined_exact" });
      expect(record?.matchSources).toContain("platform");
      expect(record?.matchConfidence).toBeGreaterThanOrEqual(85);
    }
    expect(a?.combinedMatchId).toBe("t-3383:f-1655+f-1728");
    expect(b?.combinedMatchId).toBe(a?.combinedMatchId);
  });

  it("logs each connection in the Transaction's and each File's activity log, actor auto", async () => {
    await seedAmazonOrder();

    await upload("f-1655", "f-1728");

    const history = (await lineOf("t-3383")).automationHistory as Array<{ type: string; actor: string; fileId?: string }>;
    const connected = history.filter((e) => e.type === "file_connected");
    expect(connected.map((e) => e.fileId).sort()).toEqual(["f-1655", "f-1728"]);
    expect(connected.every((e) => e.actor === "auto")).toBe(true);
    for (const id of ["f-1655", "f-1728"]) {
      const fileHistory = (await fileOf(id)).automationHistory as Array<{ type: string; actor: string }>;
      expect(fileHistory.filter((e) => e.type === "transaction_connected").map((e) => e.actor)).toEqual(["auto"]);
    }
  });

  it("connects two receipts of one supplier paid in one transfer, on the Partner instead of a Platform", async () => {
    await seedPartner("p-tischler", "Tischlerei Muster GmbH", ["TISCHLEREI MUSTER"]);
    for (const [id, amount] of [["f-520", 52000], ["f-65", 6500]] as const) {
      await seedMarketplaceFile(id, amount, "2025-09-01", {
        partnerId: "p-tischler",
        extractedPartner: "Tischlerei Muster GmbH",
        extractedText: "Rechnung Tischlerei Muster GmbH",
      });
    }
    await seedLine("t-585", "2025-09-03", -58500, { name: "TISCHLEREI MUSTER GMBH", partnerId: "p-tischler" });

    await upload("f-520", "f-65");

    expect(await connectedLines("f-520")).toEqual(["t-585"]);
    expect(await connectedLines("f-65")).toEqual(["t-585"]);
    expect((await recordOf("f-520", "t-585"))?.matchSources).toContain("partner");
  });

  it("connects the set when the bank line is imported after its Files and Partner matching runs", async () => {
    await seedMarketplaceFile("f-1655", 1655, "2025-06-09", { partnerId: "p-seller-a" });
    await seedMarketplaceFile("f-1728", 1728, "2025-06-09", { partnerId: "p-seller-b" });
    await upload("f-1655", "f-1728");
    await seedLine("t-3383", "2025-06-10", -3383);

    await matchFilesForPartnerInternal(ME, "p-amzn");

    expect(await connectedLines("f-1655")).toEqual(["t-3383"]);
    expect(await connectedLines("f-1728")).toEqual(["t-3383"]);
  });
});

describe("#881: anything less stays a suggestion", () => {
  it("leaves the set a suggestion when a second set of Files also adds up to 33.83", async () => {
    await seedAmazonOrder();
    await seedMarketplaceFile("f-2000", 2000, "2025-06-09", { partnerId: "p-seller-a" });
    await seedMarketplaceFile("f-1383", 1383, "2025-06-09", { partnerId: "p-seller-b" });

    await upload("f-1655", "f-1728", "f-2000", "f-1383");

    for (const id of ["f-1655", "f-1728", "f-2000", "f-1383"]) expect(await connectedLines(id)).toEqual([]);
    expect(await setsFor("t-3383")).toEqual(
      expect.arrayContaining([
        ["f-1655", "f-1728"],
        ["f-1383", "f-2000"],
      ])
    );
    expect(await refusalFor("t-3383")).toBe("2 sets add up to the Transaction");
  });

  it("leaves the set a suggestion when a rival Transaction wants its Files as much", async () => {
    await seedAmazonOrder();
    await seedLine("t-3383-rival", "2025-06-10", -3383, { name: "AMZN Mktp DE*9ZZZZZZZZ" });

    await upload("f-1655", "f-1728");

    expect(await connectedLines("f-1655")).toEqual([]);
    expect(await connectedLines("f-1728")).toEqual([]);
    expect(await setsFor("t-3383")).toEqual([["f-1655", "f-1728"]]);
    expect(await setsFor("t-3383-rival")).toEqual([["f-1655", "f-1728"]]);
    expect(await refusalFor("t-3383")).toMatch(/another Transaction holding nothing wants/);
  });

  it("leaves the set a suggestion when one File is dated more than 7 days before the Transaction", async () => {
    // The set is dated by its latest File, the day before: its Confidence
    // clears the threshold, the earlier File's date does not.
    await seedMarketplaceFile("f-1655", 1655, "2025-06-01", { partnerId: "p-seller-a" });
    await seedMarketplaceFile("f-1728", 1728, "2025-06-09", { partnerId: "p-seller-b" });
    await seedLine("t-3383", "2025-06-10", -3383);

    await upload("f-1655", "f-1728");

    expect(await connectedLines("f-1655")).toEqual([]);
    expect(await setsFor("t-3383")).toEqual([["f-1655", "f-1728"]]);
    expect(await refusalFor("t-3383")).toMatch(/more than 7 days before or 3 days after/);
  });

  it("leaves the set a suggestion when one File only mentions Amazon in its text (#889, below the auto threshold)", async () => {
    await seedMarketplaceFile("f-1655", 1655, "2025-06-09", { partnerId: "p-seller-a" });
    await seedMarketplaceFile("f-1728", 1728, "2025-06-09", {
      partnerId: "p-seller-b",
      extractedText: "Rechnung\nGuangzhou Mingrui Electronics\nBestellt über Amazon.de",
      extractedInvoicingAgent: null,
    });
    await seedLine("t-3383", "2025-06-10", -3383);

    await upload("f-1655", "f-1728");

    expect(await connectedLines("f-1655")).toEqual([]);
    expect(await connectedLines("f-1728")).toEqual([]);
    expect(await setsFor("t-3383")).toEqual([["f-1655", "f-1728"]]);
    expect(await refusalFor("t-3383")).toMatch(/below the auto threshold/);
  });
});

describe("#881: unlinking one File of an auto-connected set", () => {
  it("leaves the other File Connection and its set id intact", async () => {
    await seedMarketplaceFile("f-a", 1427, "2025-06-09", { partnerId: "p-seller-a", extractedInvoicingAgent: ALIEXPRESS });
    await seedMarketplaceFile("f-b", 104, "2025-06-09", { partnerId: "p-seller-b", extractedInvoicingAgent: ALIEXPRESS });
    await seedMarketplaceFile("f-c", 1781, "2025-06-10", { partnerId: "p-seller-a", extractedInvoicingAgent: ALIEXPRESS });
    await seedLine("t-ali", "2025-06-11", -3312, { name: "ALIEXPRESS.COM", partnerId: null });
    await upload("f-a", "f-b", "f-c");
    expect(((await lineOf("t-ali")).fileIds as string[]).slice().sort()).toEqual(["f-a", "f-b", "f-c"]);
    const setId = (await recordOf("f-a", "t-ali"))?.combinedMatchId;
    expect(setId).toBe("t-ali:f-a+f-b+f-c");

    await unlinkFile(db, ME, { fileId: "f-b", transactionId: "t-ali" });

    expect(await recordOf("f-b", "t-ali")).toBeUndefined();
    expect((await recordOf("f-a", "t-ali"))?.combinedMatchId).toBe(setId);
    expect((await recordOf("f-c", "t-ali"))?.combinedMatchId).toBe(setId);
    expect(((await lineOf("t-ali")).fileIds as string[]).slice().sort()).toEqual(["f-a", "f-c"]);
    expect(await connectedLines("f-b")).toEqual([]);
  });
});
