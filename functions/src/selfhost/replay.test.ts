/**
 * The replay suite (docs/replay.md) end to end on the shim: export a small
 * account to a set, load it into a clean database, build the sheet, and diff
 * it against a sheet where the "branch" decided differently.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { exportReplaySet, loadReplaySet, parseReplaySet } from "../replay/set";
import { buildSheet, type Sheet } from "../replay/sheet";
import { diffSheets, renderDiffMarkdown } from "../replay/diff";

const db = getFirestore();
const ME = "replay-me";
const OTHER = "replay-other";
const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

async function seed() {
  await db.collection("partners").doc("p-hetzner").set({
    userId: ME,
    name: "Hetzner Online GmbH",
    aliases: ["HETZNER ONLINE"],
    ibans: ["DE12500105170648489890"],
    isActive: true,
    manualRemovals: [],
  });
  await db.collection("transactions").doc("t-hetzner").set({
    userId: ME,
    amount: -1990,
    currency: "EUR",
    date: day("2026-03-12"),
    name: "HETZNER ONLINE GMBH",
    partnerIban: "DE12500105170648489890",
    fileIds: ["f-hetzner"],
    partnerId: "p-hetzner",
    partnerMatchedBy: "manual",
  });
  await db.collection("transactions").doc("t-decoy").set({
    userId: ME,
    amount: -1990,
    currency: "EUR",
    date: day("2026-04-12"),
    name: "HETZNER ONLINE GMBH",
    partnerIban: "DE12500105170648489890",
    fileIds: [],
  });
  await db.collection("transactions").doc("t-theirs").set({
    userId: OTHER,
    amount: -1990,
    currency: "EUR",
    date: day("2026-03-12"),
    name: "HETZNER ONLINE GMBH",
  });
  await db.collection("files").doc("f-hetzner").set({
    userId: ME,
    fileName: "hetzner-march.pdf",
    extractionComplete: true,
    extractedAmount: 1990,
    extractedCurrency: "EUR",
    extractedDate: day("2026-03-10"),
    extractedPartner: "Hetzner Online GmbH",
    extractedText: "a very long OCR text that the matcher never reads",
    partnerId: "p-hetzner",
    transactionIds: ["t-hetzner"],
    dismissedTransactions: [{ transactionId: "t-decoy" }],
  });
  await db.collection("fileConnections").doc("c-1").set({
    userId: ME,
    fileId: "f-hetzner",
    transactionId: "t-hetzner",
    connectionType: "manual",
  });
}

beforeEach(async () => {
  await __resetFirestoreShim();
});

describe("replay", () => {
  it("exports one User's inputs, loads them fresh, and the sheet reproduces the hand decisions", async () => {
    await seed();
    const set = await exportReplaySet(db, ME, { label: "Felix", now: () => new Date("2026-10-05T00:00:00Z") });
    expect(set.collections.transactions.map((l) => l.id).sort()).toEqual(["t-decoy", "t-hetzner"]);
    expect(set.collections.files[0].data.extractedText).toBeUndefined();
    // A Timestamp survives the round trip in the dump wire shape.
    expect(set.collections.files[0].data.extractedDate).toEqual({ __ts: [Date.UTC(2026, 2, 10) / 1000, 0] });

    const json = parseReplaySet(JSON.parse(JSON.stringify(set)));
    await __resetFirestoreShim();
    await loadReplaySet(db, json);

    const sheet = await buildSheet(ME, { label: "main", gitSha: "abc1234", setLabel: json.label, setExportedAt: json.exportedAt });
    const file = sheet.files["f-hetzner"];
    expect(file.ineligible).toBeNull();
    // Scored as a fresh upload: its own connection is a candidate again, the Rejection still holds.
    expect(file.autoConnect).toEqual(["t-hetzner"]);
    expect(file.suggestionIds).not.toContain("t-decoy");
    expect(file.truth).toEqual({ manualConnections: ["t-hetzner"], automatedConnections: [], rejected: ["t-decoy"] });

    const tx = sheet.transactions["t-hetzner"];
    expect(tx.wouldAssign).toBe("p-hetzner");
    expect(tx.top?.source).toBe("iban");
    expect(tx.truth).toEqual({ partnerId: "p-hetzner", partnerMatchedBy: "manual", manualFileIds: ["f-hetzner"] });
    expect(sheet.transactions["t-theirs"]).toBeUndefined();
  });

  it("months keeps the recent window: Transactions by date, Files by document date or upload", async () => {
    await seed();
    await db.collection("transactions").doc("t-old").set({ userId: ME, amount: -500, currency: "EUR", date: day("2025-01-15"), name: "OLD" });
    await db.collection("files").doc("f-old").set({ userId: ME, fileName: "old.pdf", extractionComplete: true, extractedDate: day("2025-01-10") });
    await db.collection("files").doc("f-undated-new").set({ userId: ME, fileName: "new.pdf", extractionComplete: true, createdAt: day("2026-03-01") });
    await db.collection("files").doc("f-undated-old").set({ userId: ME, fileName: "older.pdf", extractionComplete: true, createdAt: day("2025-02-01") });

    const set = await exportReplaySet(db, ME, { months: 12, now: () => new Date("2026-10-05T12:00:00Z") });
    // The window starts on the first of the month 12 months ago: 2025-10-01.
    expect(set.collections.transactions.map((l) => l.id).sort()).toEqual(["t-decoy", "t-hetzner"]);
    expect(set.collections.files.map((l) => l.id).sort()).toEqual(["f-hetzner", "f-undated-new"]);
    // Everything else is taken whole.
    expect(set.collections.fileConnections).toHaveLength(1);
    expect(set.collections.partners).toHaveLength(1);

    const everything = await exportReplaySet(db, ME, { now: () => new Date("2026-10-05T12:00:00Z") });
    expect(everything.collections.transactions).toHaveLength(3);
    expect(everything.collections.files).toHaveLength(4);
  });

  it("the diff names what changed and whether it agrees with the owner", async () => {
    await seed();
    const set = await exportReplaySet(db, ME);
    await __resetFirestoreShim();
    await loadReplaySet(db, set);
    const meta = { setLabel: set.label, setExportedAt: set.exportedAt };
    const base = await buildSheet(ME, { label: "main", ...meta });

    // Same data, same code: no change at all.
    const same = diffSheets(base, await buildSheet(ME, { label: "again", ...meta }));
    expect(same.files.rows).toEqual([]);
    expect(same.transactions.rows).toEqual([]);
    expect(renderDiffMarkdown(same)).toContain("No behaviour change");

    // A "branch" that auto-connects the rejected decoy and drops the Partner.
    const head: Sheet = JSON.parse(JSON.stringify(base));
    head.meta.label = "pr-999";
    head.files["f-hetzner"].autoConnect = ["t-decoy"];
    head.files["f-hetzner"].suggestionIds = ["t-decoy"];
    head.transactions["t-hetzner"].wouldAssign = null;

    const diff = diffSheets(base, head);
    expect(diff.counts).toEqual({ now_agrees: 0, now_disagrees: 1, contradicts: 1, unverified: 0 });
    expect(diff.files.rows[0]).toMatchObject({ id: "f-hetzner", verdict: "contradicts" });
    expect(diff.transactions.rows[0]).toMatchObject({ id: "t-hetzner", verdict: "now_disagrees" });
    const md = renderDiffMarkdown(diff);
    expect(md).toContain("Something got worse");
    expect(md).toContain("❌");

    // A person reads Transactions by name, date and amount, not by id.
    const decoy = base.transactions["t-decoy"];
    expect(diff.labels.transactions["t-decoy"]).toBe(`${decoy.name} · ${decoy.date} · ${(decoy.amount! / 100).toFixed(2)}`);
    expect(md).toContain(diff.labels.transactions["t-decoy"]);
    expect(md).not.toContain("t-decoy");

    // And the branch that comes back to the owner's decision reads as an improvement.
    const fixed = diffSheets(head, base);
    expect(fixed.counts.now_agrees).toBe(2);
  });

  it("keeps only the sold-through phrase of a File's text, so the copy has the File's Platform (#889)", async () => {
    await db.collection("transactions").doc("t-amzn").set({
      userId: ME,
      amount: -2399,
      currency: "EUR",
      date: day("2026-03-12"),
      name: "AMZN Mktp DE*2K4LX7Q15",
      fileIds: [],
    });
    await db.collection("files").doc("f-footer").set({
      userId: ME,
      fileName: "f-footer.pdf",
      extractionComplete: true,
      extractedAmount: 2399,
      extractedCurrency: "EUR",
      extractedDate: day("2026-03-11"),
      extractedPartner: "Shenzhen Beispiel Handel Co., Ltd.",
      extractedIssuer: { name: "Shenzhen Beispiel Handel Co., Ltd.", vatId: null, address: null },
      extractedText:
        "Rechnung 4711\nUSB-C Ladekabel 2m\nUm unseren Kundenservice zu kontaktieren, besuche www.amazon.de/contact-us",
      invoiceDirection: "incoming",
      transactionIds: [],
    });

    const set = await exportReplaySet(db, ME);
    expect(set.collections.files.find((l) => l.id === "f-footer")?.data.extractedText).toBe("www.amazon.de/contact-us");

    await __resetFirestoreShim();
    await loadReplaySet(db, set);
    const sheet = await buildSheet(ME, { label: "pr-889", setLabel: set.label, setExportedAt: set.exportedAt });
    expect(sheet.files["f-footer"].autoConnect).toEqual(["t-amzn"]);
  });

  it("judges each Transaction's Combined Match as if its Files had just arrived, and counts the several-Files lines (#881)", async () => {
    await db.collection("transactions").doc("t-amzn").set({
      userId: ME,
      amount: -3383,
      currency: "EUR",
      date: day("2026-03-12"),
      name: "AMZN Mktp DE*2K4LX7Q15",
      fileIds: ["f-1655", "f-1728"],
    });
    for (const [id, amount] of [["f-1655", 1655], ["f-1728", 1728]] as const) {
      await db.collection("files").doc(id).set({
        userId: ME,
        fileName: `${id}.pdf`,
        extractionComplete: true,
        extractedAmount: amount,
        extractedCurrency: "EUR",
        extractedDate: day("2026-03-11"),
        extractedText: "Rechnung, USB-C Ladekabel",
        extractedInvoicingAgent: { name: "Amazon EU S.à r.l.", vatId: "LU20260743", address: null },
        invoiceDirection: "incoming",
        transactionIds: ["t-amzn"],
      });
      await db.collection("fileConnections").doc(`c-${id}`).set({
        userId: ME,
        fileId: id,
        transactionId: "t-amzn",
        connectionType: "manual",
      });
    }
    const set = await exportReplaySet(db, ME);
    // The text goes; the Invoicing Agent that makes Amazon the Platform stays (#889).
    const copy = set.collections.files.find((l) => l.id === "f-1655")?.data;
    expect(copy?.extractedText).toBeUndefined();
    expect(copy?.extractedInvoicingAgent).toMatchObject({ name: "Amazon EU S.à r.l." });
    await __resetFirestoreShim();
    await loadReplaySet(db, set);
    const meta = { setLabel: set.label, setExportedAt: set.exportedAt };

    const head = await buildSheet(ME, { label: "pr-881", ...meta });
    const row = head.transactions["t-amzn"];
    expect(row.combined).toEqual({ autoConnect: ["f-1655", "f-1728"], suggested: [["f-1655", "f-1728"]] });
    expect(row.truth.manualFileIds).toEqual(["f-1655", "f-1728"]);

    // A main sheet from before #881 has no Combined Match answer.
    const base: Sheet = JSON.parse(JSON.stringify(head));
    base.meta.label = "main";
    for (const tx of Object.values(base.transactions)) delete tx.combined;

    const diff = diffSheets(base, head);
    expect(diff.combined.rows).toMatchObject([{ id: "t-amzn", verdict: "now_agrees" }]);
    expect(diff.counts.now_agrees).toBe(1);
    expect(diff.combined.lines).toEqual({ total: 1, autoConnected: 1, suggested: 0, disagree: 0, missed: 0 });
    expect(renderDiffMarkdown(diff)).toContain("Connects the owner's set by itself: 1");
  });
});
