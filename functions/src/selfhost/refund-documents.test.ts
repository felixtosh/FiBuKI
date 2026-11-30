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
import { filesForTransaction } from "../matching/matcher";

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

  it("connects to the charge, not to the refund line a day later", async () => {
    await seedLine("t-charge", "2025-08-20", -5896, { name: "TOPAZ LABS SOFTWARE", partnerId: "p-topaz" });
    await seedLine("t-refund", "2025-08-21", 5896, { name: "TOPAZ LABS SOFTWARE", partnerId: "p-topaz" });

    await refresh("f-topaz");

    expect(await connectedLines("f-topaz")).toEqual(["t-charge"]);
    expect(await suggestedLines("f-topaz")).not.toContain("t-refund");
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
    await seedLine("t-pay", "2025-07-01", -336000, {
      name: "FREELANCER",
      partnerIban: IBAN,
      reference: "RE 4-2025",
      partnerId: "p-free",
    });
    await seedLine("t-back", "2025-07-14", 336000, { name: "FREELANCER", partnerIban: IBAN, partnerId: "p-free" });
  });

  it("connects the cancellation note to the money-in line and the fee note to its payment", async () => {
    await refresh("f-fee");
    await refresh("f-storno");

    expect(await connectedLines("f-fee")).toEqual(["t-pay"]);
    expect(await connectedLines("f-storno")).toEqual(["t-back"]);
    expect((await connectionsOf("f-storno"))[0]).toMatchObject({ connectionType: "auto_matched" });
    expect(await suggestedLines("f-fee")).not.toContain("t-back");
    expect(await suggestedLines("f-storno")).not.toContain("t-pay");
  });

  it("is the same in the other order", async () => {
    await refresh("f-storno");
    await refresh("f-fee");

    expect(await connectedLines("f-fee")).toEqual(["t-pay"]);
    expect(await connectedLines("f-storno")).toEqual(["t-back"]);
  });
});
