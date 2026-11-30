/**
 * #880: a Platform is learned from the User's own connections.
 *
 * A marketplace seller's receipt often names no marketplace. A Partner whose
 * Files the User connected to a Platform's charges at least twice gets that
 * Platform for its next File, which then connects by itself on an exact
 * amount and a close date. Automation's own connections teach nothing (the
 * Connection Origin rule), and an Unlink takes the lesson back.
 *
 * Driven from the outside: Files, Transactions and File Connections in, File
 * Connections out.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { connectFile, unlinkFile } from "../fileConnections/writer";
import { refreshTransactionMatchesCallable } from "../matching/refreshTransactionMatchesCallable";

const db = getFirestore();
const ME = "platform-learn-me";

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
describe("#880: a Platform is learned from the User's own connections", () => {
  /** A receipt of the seller that names no Platform at all. */
  async function seedQuietReceipt(id: string, date: string, amount: number) {
    await seedFile(id, {
      extractedAmount: amount,
      extractedDate: day(date),
      extractedPartner: "Kleiner Versandhandel GmbH",
      partnerId: "p-quiet",
    });
  }

  async function seedTaught(origin: "manual" | "auto") {
    await seedPartner("p-quiet", "Kleiner Versandhandel GmbH");
    await seedQuietReceipt("f-1", "2025-05-02", 1299);
    await seedLine("t-1", "2025-05-03", -1299, { name: "AMZN Mktp DE*111", partnerId: "p-amzn" });
    await connectFile(db, ME, { fileId: "f-1", transactionId: "t-1" }, { origin });
    await seedQuietReceipt("f-2", "2025-05-20", 4590);
    await seedLine("t-2", "2025-05-21", -4590, { name: "AMZN Mktp DE*222", partnerId: "p-amzn" });
    await connectFile(db, ME, { fileId: "f-2", transactionId: "t-2" }, { origin });
    await seedQuietReceipt("f-3", "2025-06-10", 2399);
    await seedLine("t-3", "2025-06-11", -2399, { name: "AMZN Mktp DE*333", partnerId: "p-amzn" });
  }

  it("after two User-connected AMZN Mktp charges, the Partner's third File connects by itself", async () => {
    await seedTaught("manual");

    await refresh("f-3");

    expect(await connectedLines("f-3")).toEqual(["t-3"]);
    expect((await recordOf("f-3", "t-3"))?.scoreBreakdown?.platform).toBe("Amazon");
  });

  it("is learned for the taught Partner only, never for a File that mentions the Platform in its text (#889)", async () => {
    await seedTaught("manual");
    await seedPartner("p-huber", "Elektro Huber e.U.");
    await seedFile("f-huber", {
      extractedAmount: 2399,
      extractedDate: day("2025-06-10"),
      extractedPartner: "Elektro Huber e.U.",
      extractedText: "Rechnung\nAmazon Basics Kabel, wie bei Kleiner Versandhandel GmbH",
      partnerId: "p-huber",
    });

    await refresh("f-huber");

    expect(await connectedLines("f-huber")).toEqual([]);
    expect((await suggestionsOf("f-huber"))[0]?.matchSources ?? []).not.toContain("platform");
  });

  it("one connection is not yet a pattern", async () => {
    await seedTaught("manual");
    await unlinkFile(db, ME, { fileId: "f-2", transactionId: "t-2" });

    await refresh("f-3");

    expect(await connectedLines("f-3")).toEqual([]);
  });

  it("auto-connections alone never teach a Platform", async () => {
    await seedTaught("auto");

    await refresh("f-3");

    expect(await connectedLines("f-3")).toEqual([]);
    expect((await suggestionsOf("f-3"))[0]?.matchSources ?? []).not.toContain("platform");
  });

  it("unlinking the teaching connections stops the learned Platform from applying", async () => {
    await seedTaught("manual");
    await unlinkFile(db, ME, { fileId: "f-1", transactionId: "t-1" });
    await unlinkFile(db, ME, { fileId: "f-2", transactionId: "t-2" });

    await refresh("f-3");

    expect(await connectedLines("f-3")).toEqual([]);
  });
});
