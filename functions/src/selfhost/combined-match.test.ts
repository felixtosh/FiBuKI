/**
 * #872: a Combined Match connects several Files that add up to one
 * Transaction. #875 (proposed and accepted as one) and #879 (rejecting it
 * suppresses exactly that set).
 *
 * Driven from the outside: Files and Transactions in, Combined Matches and
 * File Connections out, through the matcher, the callables and the MCP tools.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { combinedMatchesForTransaction, filesForTransaction, transactionsForFile } from "../matching/matcher";
import {
  acceptCombinedMatchCallable,
  getCombinedMatchesCallable,
  rejectCombinedMatchCallable,
} from "../matching/combinedMatchCallables";
import { refreshTransactionMatchesCallable } from "../matching/refreshTransactionMatchesCallable";
import { COMBINED_POOL_CAP, exactSets } from "../matching/combinedMatch";
import { deriveCoverage } from "../matching/coverage";
import { documentedAmountsOf, loadConnectedFiles } from "../matching/documentedAmounts";
import { handleTool } from "../tools/handlers";
import { connectFiles } from "../fileConnections/writer";

const db = getFirestore();
const ME = "combined-me";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

async function seedFile(id: string, amount: number, date: string, fields: Record<string, unknown> = {}) {
  await db.collection("files").doc(id).set({
    userId: ME,
    fileName: `${id}.pdf`,
    fileType: "application/pdf",
    extractionComplete: true,
    extractedAmount: amount,
    extractedCurrency: "EUR",
    extractedDate: day(date),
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
    name: "ALIEXPRESS.COM",
    fileIds: [],
    ...fields,
  });
}

type Runnable = { run: (req: unknown) => Promise<unknown> };
const call = <T>(fn: unknown, data: unknown, uid = ME) =>
  (fn as Runnable).run({ data, auth: { uid, token: {} } }) as Promise<T>;

const txDocOf = (id: string) => db.collection("transactions").doc(id).get();
const setsFor = async (txId: string) =>
  (await combinedMatchesForTransaction(db, ME, await txDocOf(txId))).map((m) => m.fileIds);

async function seedAliExpress() {
  await seedLine("t-ali", "2025-06-10", -3312);
  await seedFile("f-a", 1427, "2025-06-08");
  await seedFile("f-b", 104, "2025-06-08");
  await seedFile("f-c", 1781, "2025-06-09");
}

beforeEach(async () => {
  await __resetFirestoreShim();
});

describe("a Combined Match is proposed (#875)", () => {
  it("offers three AliExpress Files that add up to the charge as one Combined Match", async () => {
    await seedAliExpress();

    const matches = await combinedMatchesForTransaction(db, ME, await txDocOf("t-ali"));

    expect(matches).toHaveLength(1);
    expect(matches[0].fileIds).toEqual(["f-a", "f-b", "f-c"]);
    expect(matches[0].sum).toBe(3312);
    expect(matches[0].files.map((f) => f.amount).sort((a, b) => a - b)).toEqual([104, 1427, 1781]);
    expect(matches[0].confidence).toBeGreaterThanOrEqual(50);
  });

  it("is listed by the callable and the MCP tool alike", async () => {
    await seedAliExpress();

    const viaCallable = await call<{ matches: Array<{ fileIds: string[] }> }>(getCombinedMatchesCallable, {
      transactionId: "t-ali",
    });
    const viaTool = (await handleTool(ME, "list_combined_matches", { transactionId: "t-ali" })) as {
      combinedMatches: Array<{ fileIds: string[]; sum: number }>;
    };

    expect(viaCallable.matches.map((m) => m.fileIds)).toEqual([["f-a", "f-b", "f-c"]]);
    expect(viaTool.combinedMatches).toEqual([expect.objectContaining({ fileIds: ["f-a", "f-b", "f-c"], sum: 3312 })]);
  });

  it("answers another User's Transaction as not found", async () => {
    await seedAliExpress();
    await expect(call(getCombinedMatchesCallable, { transactionId: "t-ali" }, "someone-else")).rejects.toThrow(
      /not found/i
    );
  });

  it("keeps a single-File Match when one File matches the Transaction exactly", async () => {
    await seedAliExpress();
    await seedFile("f-whole", 3312, "2025-06-09");

    expect(await setsFor("t-ali")).toEqual([]);
  });

  it("offers nothing on a Transaction that already holds a File (the Remainder path)", async () => {
    await seedAliExpress();
    await db.collection("transactions").doc("t-ali").update({ fileIds: ["f-other"] });

    expect(await setsFor("t-ali")).toEqual([]);
  });

  it("never puts a File connected elsewhere, a Copy or a deleted File into a set", async () => {
    await seedLine("t-ali", "2025-06-10", -3312);
    await seedFile("f-a", 1427, "2025-06-08", { transactionIds: ["t-elsewhere"] });
    await seedFile("f-b", 104, "2025-06-08");
    await seedFile("f-c", 1781, "2025-06-09");
    // Each of these would close the set in f-a's place.
    await seedFile("f-original", 50, "2025-01-01");
    await seedFile("f-copy", 1427, "2025-06-08", { copyOfFileId: "f-original" });
    await seedFile("f-deleted", 1427, "2025-06-08", { deletedAt: day("2025-06-20") });

    expect(await setsFor("t-ali")).toEqual([]);

    await seedFile("f-fresh", 1427, "2025-06-08");
    expect(await setsFor("t-ali")).toEqual([["f-b", "f-c", "f-fresh"]]);
  });

  it("offers nothing on a Transaction in the Closed stretch", async () => {
    await seedAliExpress();
    await handleTool(ME, "set_fiscal_years", { trackedFrom: "2025-01", closedThrough: "2025-06" });

    expect(await setsFor("t-ali")).toEqual([]);
  });

  it("never forms a set across currencies", async () => {
    await seedLine("t-ali", "2025-06-10", -3312);
    await seedFile("f-a", 1427, "2025-06-08");
    await seedFile("f-b", 1885, "2025-06-08", { extractedCurrency: "USD" });

    expect(await setsFor("t-ali")).toEqual([]);
  });

  it("judges a foreign-currency set against the bank-stated original amount, and forms none without one", async () => {
    await seedLine("t-usd", "2025-06-10", -3050);
    await seedFile("f-u1", 2000, "2025-06-08", { extractedCurrency: "USD" });
    await seedFile("f-u2", 1500, "2025-06-08", { extractedCurrency: "USD" });

    expect(await setsFor("t-usd")).toEqual([]);

    await db.collection("transactions").doc("t-usd").update({
      _original: { rawRow: { "Original Amount": "35.00", "Original Currency": "USD" } },
    });
    expect(await setsFor("t-usd")).toEqual([["f-u1", "f-u2"]]);
  });

  it("only takes Files dated from 30 days before to 7 days after the Transaction, on its side", async () => {
    await seedLine("t-ali", "2025-06-10", -3312);
    await seedFile("f-a", 1427, "2025-05-10"); // 31 days before
    await seedFile("f-b", 1885, "2025-06-08");
    expect(await setsFor("t-ali")).toEqual([]);

    await seedFile("f-a2", 1427, "2025-06-17"); // 7 days after
    await seedFile("f-a3", 1427, "2025-06-09", { invoiceDirection: "outgoing" }); // money in
    expect(await setsFor("t-ali")).toEqual([["f-a2", "f-b"]]);
  });

  it("leaves out a File an exact single-File Match wants on another Transaction", async () => {
    await seedAliExpress();
    await db
      .collection("files")
      .doc("f-a")
      .update({
        transactionSuggestions: [{ transactionId: "t-exact", confidence: 80, matchSources: ["amount_exact"] }],
      });

    expect(await setsFor("t-ali")).toEqual([]);
  });

  it("counts a Receipt and the invoice it pays once", async () => {
    await seedLine("t-ali", "2025-06-10", -3312);
    await seedFile("f-inv", 1427, "2025-06-08");
    await seedFile("f-rcpt", 1427, "2025-06-08", { receiptLink: { fileId: "f-inv", setBy: "auto" } });
    await seedFile("f-c", 1885, "2025-06-09");

    // 1427 + 1885: the pair once, never 1427 twice.
    expect(await setsFor("t-ali")).toEqual([["f-c", "f-inv", "f-rcpt"]]);
  });

  it("never counts a Receipt alone when its invoice is live but outside the set's reach", async () => {
    await seedLine("t-ali", "2025-06-10", -3312);
    await seedFile("f-inv", 1427, "2025-04-01"); // outside the window
    await seedFile("f-rcpt", 1427, "2025-06-08", { receiptLink: { fileId: "f-inv", setBy: "auto" } });
    await seedFile("f-c", 1885, "2025-06-09");

    expect(await setsFor("t-ali")).toEqual([]);
  });

  it("puts the User's own credit note on a money-out line, and their sale on a money-in line", async () => {
    await seedLine("t-out", "2025-06-10", -3000);
    await seedLine("t-in", "2025-06-10", 3000, { name: "CUSTOMER" });
    const sale = { invoiceDirection: "outgoing" };
    const credit = { invoiceDirection: "outgoing", extractedSelfDesignation: "Gutschrift", correctionLink: { fileId: "f-x" } };
    await seedFile("f-s1", 1000, "2025-06-08", sale);
    await seedFile("f-s2", 2000, "2025-06-08", sale);
    await seedFile("f-c1", -1200, "2025-06-08", credit);
    await seedFile("f-c2", -1800, "2025-06-08", credit);

    expect(await setsFor("t-in")).toEqual([["f-s1", "f-s2"]]);
    expect(await setsFor("t-out")).toEqual([["f-c1", "f-c2"]]);
  });

  it("searches only the nearest Files by date, so a pool of 200 stays bounded", async () => {
    await seedLine("t-big", "2025-06-10", -999_999);
    for (let i = 0; i < 200; i++) {
      // 200 Files of distinct odd-ish amounts, none adding up to the target.
      await seedFile(`f-pool-${i}`, 1000 + i * 3, i < 100 ? "2025-06-09" : "2025-06-01");
    }
    // A pair that adds up, dated further away than the COMBINED_POOL_CAP nearest.
    await seedFile("f-far-1", 499_999, "2025-05-15");
    await seedFile("f-far-2", 500_000, "2025-05-15");

    const started = Date.now();
    const sets = await setsFor("t-big");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(sets).toEqual([]);
  });
});

describe("the subset search is bounded", () => {
  it("finds only sets of 2 to 4 that add up exactly, and stops at the cap", () => {
    const units = Array.from({ length: COMBINED_POOL_CAP }, (_, i) => ({ fileIds: [`u${i}`], amount: 100 }));
    const sets = exactSets(units, 300);
    expect(sets.length).toBeGreaterThan(0);
    expect(sets.length).toBeLessThanOrEqual(20);
    expect(sets.every((s) => s.length === 3)).toBe(true);
    expect(exactSets(units, 100)).toEqual([]);
    expect(exactSets(units, 500)).toEqual([]);
  });
});

describe("accepting a Combined Match (#875)", () => {
  it("creates one File Connection per File in one action, and the Transaction's Coverage is complete", async () => {
    await seedAliExpress();

    const result = await call<{ combinedMatchId: string; outcomes: Array<{ status: string }> }>(
      acceptCombinedMatchCallable,
      { transactionId: "t-ali", fileIds: ["f-c", "f-a", "f-b"] }
    );

    expect(result.outcomes.map((o) => o.status)).toEqual(["connected", "connected", "connected"]);
    const records = (await db.collection("fileConnections").where("transactionId", "==", "t-ali").get()).docs.map(
      (d) => d.data()
    );
    expect(records.map((r) => r.fileId).sort()).toEqual(["f-a", "f-b", "f-c"]);
    expect(new Set(records.map((r) => r.combinedMatchId))).toEqual(new Set([result.combinedMatchId]));
    expect(records.every((r) => r.origin === "suggestion")).toBe(true);

    const documented = documentedAmountsOf(await loadConnectedFiles(["t-ali"])).get("t-ali") ?? 0;
    expect(deriveCoverage(-3312, documented).isCovered).toBe(true);
    expect(await setsFor("t-ali")).toEqual([]);
  });

  it("refuses a set the matcher does not propose", async () => {
    await seedAliExpress();
    await expect(
      call(acceptCombinedMatchCallable, { transactionId: "t-ali", fileIds: ["f-a", "f-b"] })
    ).rejects.toThrow(/not a Combined Match/);
    expect((await db.collection("fileConnections").get()).docs).toHaveLength(0);
  });

  it("connects all of a set or none: one refused File leaves the others unconnected", async () => {
    await seedAliExpress();
    await db.collection("files").doc("f-b").update({ deletedAt: day("2025-06-20") });

    const outcomes = await connectFiles(
      db as unknown as FirebaseFirestore.Firestore,
      ME,
      ["f-a", "f-b", "f-c"].map((fileId) => ({ fileId, transactionId: "t-ali", combinedMatchId: "set" })),
      { origin: "suggestion", allOrNothing: true }
    );

    expect(outcomes.map((o) => o.status)).toEqual(["refused", "refused", "refused"]);
    expect((await db.collection("fileConnections").get()).docs).toHaveLength(0);
    expect((await txDocOf("t-ali")).data()!.fileIds).toEqual([]);
  });

  it("connects through the MCP tool with the MCP origin", async () => {
    await seedAliExpress();
    await handleTool(ME, "accept_combined_match", { transactionId: "t-ali", fileIds: ["f-a", "f-b", "f-c"] });
    const records = (await db.collection("fileConnections").get()).docs.map((d) => d.data());
    expect(records.map((r) => r.origin)).toEqual(["mcp", "mcp", "mcp"]);
  });
});

describe("rejecting a Combined Match (#879)", () => {
  it("removes the set, and it stays away after re-scoring", async () => {
    await seedAliExpress();

    await call(rejectCombinedMatchCallable, { transactionId: "t-ali", fileIds: ["f-a", "f-b", "f-c"] });

    expect(await setsFor("t-ali")).toEqual([]);
    await call(refreshTransactionMatchesCallable, { fileId: "f-a" });
    expect(await setsFor("t-ali")).toEqual([]);
    const tx = (await txDocOf("t-ali")).data()!;
    expect(tx.rejectedCombinedMatches).toEqual([
      expect.objectContaining({ fileIds: ["f-a", "f-b", "f-c"] }),
    ]);
  });

  it("still proposes a different set holding some of the same Files", async () => {
    await seedAliExpress();
    await seedFile("f-d", 1427, "2025-06-09"); // takes f-a's place

    expect((await setsFor("t-ali")).sort()).toEqual([
      ["f-a", "f-b", "f-c"],
      ["f-b", "f-c", "f-d"],
    ]);
    await call(rejectCombinedMatchCallable, { transactionId: "t-ali", fileIds: ["f-a", "f-b", "f-c"] });

    expect(await setsFor("t-ali")).toEqual([["f-b", "f-c", "f-d"]]);
  });

  it("records nothing on the Files: each still matches the Transaction alone", async () => {
    await seedAliExpress();
    await call(rejectCombinedMatchCallable, { transactionId: "t-ali", fileIds: ["f-a", "f-b", "f-c"] });

    for (const id of ["f-a", "f-b", "f-c"]) {
      const file = (await db.collection("files").doc(id).get()).data()!;
      expect(file.dismissedTransactions ?? []).toEqual([]);
      const { matches } = await transactionsForFile(db, ME, { id, data: file });
      expect(matches.map((m) => m.transactionId)).toContain("t-ali");
    }
    const { matches, rejectedFileIds } = await filesForTransaction(db, ME, await txDocOf("t-ali"));
    expect(rejectedFileIds).toEqual([]);
    expect(matches.map((m) => m.fileId).sort()).toEqual(["f-a", "f-b", "f-c"]);
  });

  it("is stored once in one shape, by the callable and the MCP tool alike", async () => {
    await seedAliExpress();
    await call(rejectCombinedMatchCallable, { transactionId: "t-ali", fileIds: ["f-c", "f-b", "f-a"] });
    const again = (await handleTool(ME, "reject_combined_match", {
      transactionId: "t-ali",
      fileIds: ["f-a", "f-b", "f-c"],
      reason: "two different orders",
    })) as { alreadyRejected: boolean };

    expect(again.alreadyRejected).toBe(true);
    const tx = (await txDocOf("t-ali")).data()!;
    expect(tx.rejectedCombinedMatches).toHaveLength(1);
    expect(Object.keys(tx.rejectedCombinedMatches[0]).sort()).toEqual(
      ["confidence", "fileIds", "reason", "rejectedAt"].sort()
    );
  });

  it("refuses a rejection on a Transaction in the Closed stretch, and Files that are not the User's", async () => {
    await seedAliExpress();
    await db.collection("files").doc("f-theirs").set({ userId: "someone-else", extractedAmount: 1 });
    await expect(
      call(rejectCombinedMatchCallable, { transactionId: "t-ali", fileIds: ["f-a", "f-theirs"] })
    ).rejects.toThrow(/not found/i);

    await handleTool(ME, "set_fiscal_years", { trackedFrom: "2025-01", closedThrough: "2025-06" });
    await expect(
      call(rejectCombinedMatchCallable, { transactionId: "t-ali", fileIds: ["f-a", "f-b", "f-c"] })
    ).rejects.toThrow();
  });
});
