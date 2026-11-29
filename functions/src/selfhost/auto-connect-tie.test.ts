/**
 * #667: two same-amount charges tied at the auto-connect threshold connect
 * neither. When two or more uncovered Transactions of the same amount, in the
 * same currency, would be auto-connected to one File, none is: they stay
 * suggestions, each with a refusal naming the tie. Held at the matcher's
 * selection first, then through every surface that auto-connects a File.
 *
 * The real-score fixture is the review's case on PR #662, moved to a 30-day
 * month: an invoice dated 01.04 with a net-30 Due Date, paid by card on 01.04,
 * the same amount charged again on 01.05. The 30-day match window keeps the
 * 01.04 charge out of a 01.03 File's reach on main (#614 widens it), so the
 * April/May pair is the shape that is reachable today. With a Partner match
 * both charges reach the threshold.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { connectFile } from "../fileConnections/writer";
import {
  autoConnectJudgements,
  isHeldBack,
  selectAutoConnects,
  storedSuggestionsOf,
  transactionsForFile,
  type Match,
  type MatcherFile,
  type TransactionsForFileResult,
} from "../matching/matcher";
import { SCORING_CONFIG } from "../matching/transactionScoring";
import { refreshTransactionMatchesCallable } from "../matching/refreshTransactionMatchesCallable";
import { matchFilesForPartnerInternal } from "../matching/matchFilesForPartner";
import { findReceiptForTransactionCallable } from "../workflows/findReceiptForTransactionCallable";
import type { FindReceiptResult } from "../workflows/findReceiptForTransaction";

const db = getFirestore();
const ME = "tie-me";
const THRESHOLD = SCORING_CONFIG.AUTO_MATCH_THRESHOLD;

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

async function seedInvoice(id: string, extra: Record<string, unknown> = {}) {
  await db.collection("files").doc(id).set({
    userId: ME,
    fileName: `${id}.pdf`,
    fileType: "application/pdf",
    extractionComplete: true,
    extractedAmount: 4990,
    extractedCurrency: "EUR",
    extractedDate: day("2026-04-01"),
    extractedDueDate: day("2026-05-01"),
    partnerId: "p",
    transactionIds: [],
    ...extra,
  });
}

async function seedCharge(id: string, date: string, extra: Record<string, unknown> = {}) {
  await db.collection("transactions").doc(id).set({
    userId: ME,
    sourceId: "src-1",
    amount: -4990,
    currency: "EUR",
    date: day(date),
    name: "ACME SAAS",
    partnerId: "p",
    fileIds: [],
    ...extra,
  });
}

/** The review's case: this month's charge and next month's, same amount. */
async function seedTie() {
  await seedInvoice("f");
  await seedCharge("t-apr", "2026-04-01");
  await seedCharge("t-may", "2026-05-01");
}

async function file(id: string): Promise<MatcherFile> {
  return { id, data: (await db.collection("files").doc(id).get()).data()! };
}

const connectionsOf = async (fileId: string) =>
  (await db.collection("fileConnections").where("fileId", "==", fileId).get()).docs.map((d) => d.data());

/** A Match at a chosen Confidence, for the cases a real score cannot pin to the point. */
function match(transactionId: string, confidence: number, amount = -4990, currency = "EUR"): Match {
  return {
    transactionId,
    fileId: "f",
    confidence,
    matchSources: ["amount_exact"],
    breakdown: { amount: 40, date: 25, partner: 0, iban: 0, reference: 0, hint: 0, hardFacts: 0 },
    preview: { date: day("2026-04-01"), amount, currency, name: "ACME SAAS", partner: null },
  } as unknown as Match;
}

function resultOf(matches: Match[], documentedAmounts = new Map<string, number>()): TransactionsForFileResult {
  return {
    ineligible: null,
    matches,
    totalCandidates: matches.length,
    windowSize: matches.length,
    connectedFiles: new Map(),
    documentedAmounts,
  };
}

const picked = (picks: Array<{ match: Match }>) => picks.map((p) => p.match.transactionId).sort();

beforeEach(async () => {
  await __resetFirestoreShim();
  await db.collection("partners").doc("p").set({ userId: ME, name: "Acme SaaS GmbH" });
});

describe("the matcher's auto-connect selection (#667)", () => {
  it("connects neither of two same-amount charges at the threshold, and keeps both as suggestions", async () => {
    await seedTie();
    const f = await file("f");
    const result = await transactionsForFile(db, ME, f);
    const scored = Object.fromEntries(result.matches.map((m) => [m.transactionId, m.confidence]));
    expect(scored["t-apr"]).toBeGreaterThanOrEqual(THRESHOLD);
    expect(scored["t-may"]).toBeGreaterThanOrEqual(THRESHOLD);

    const { picks, refusals } = await selectAutoConnects(db, ME, f, result);

    expect(picks).toEqual([]);
    expect(refusals.map((r) => r.transactionId).sort()).toEqual(["t-apr", "t-may"]);
    for (const r of refusals) expect(r.reason).toMatch(/tie/);
    expect(storedSuggestionsOf(result.matches).map((s) => s.transactionId).sort()).toEqual(["t-apr", "t-may"]);
  });

  it("connects the one at the threshold when the other same-amount charge is a point below it", async () => {
    await seedInvoice("f");
    const { picks, refusals } = await selectAutoConnects(
      db,
      ME,
      await file("f"),
      resultOf([match("t-85", THRESHOLD), match("t-84", THRESHOLD - 1)])
    );
    expect(picked(picks)).toEqual(["t-85"]);
    expect(refusals).toEqual([]);
  });

  it("connects both of two different amounts at the threshold, as before", async () => {
    await seedInvoice("f");
    const { picks } = await selectAutoConnects(
      db,
      ME,
      await file("f"),
      resultOf([match("t-a", THRESHOLD), match("t-b", THRESHOLD, -5990)])
    );
    expect(picked(picks)).toEqual(["t-a", "t-b"]);
  });

  it("is no tie across currencies", async () => {
    await seedInvoice("f");
    const { picks } = await selectAutoConnects(
      db,
      ME,
      await file("f"),
      resultOf([match("t-eur", THRESHOLD), match("t-usd", THRESHOLD, -4990, "USD")])
    );
    expect(picked(picks)).toEqual(["t-eur", "t-usd"]);
  });

  it("does not count a Transaction its Files already cover towards a tie", async () => {
    await seedInvoice("f");
    const { picks, refusals } = await selectAutoConnects(
      db,
      ME,
      await file("f"),
      resultOf([match("t-open", THRESHOLD), match("t-covered", THRESHOLD)], new Map([["t-covered", 4990]]))
    );
    expect(picked(picks)).toEqual(["t-open"]);
    expect(refusals).toEqual([expect.objectContaining({ transactionId: "t-covered", reason: expect.stringMatching(/covered/) })]);
  });
});

describe("every surface that auto-connects a File applies the tie rule (#667)", () => {
  it("the upload trigger, run as refresh matches", async () => {
    await seedTie();
    await (
      refreshTransactionMatchesCallable as unknown as { run: (req: unknown) => Promise<unknown> }
    ).run({ data: { fileId: "f" }, auth: { uid: ME, token: {} } });

    expect(await connectionsOf("f")).toEqual([]);
    const stored = (await db.collection("files").doc("f").get()).data()!.transactionSuggestions as Array<{
      transactionId: string;
    }>;
    expect(stored.map((s) => s.transactionId).sort()).toEqual(["t-apr", "t-may"]);
  });

  it("the upload trigger queues no agentic search for a File without a Partner that ties", async () => {
    // Without a Partner the trigger queues a per-file agentic search when
    // nothing connected; that worker connects a strong suggestion itself, so
    // on a tie it would pick one of the charges and undo the rule.
    await seedInvoice("f", { partnerId: null, extractedPartner: "Acme SaaS GmbH" });
    await seedCharge("t-apr", "2026-04-01", { partnerId: null });
    await seedCharge("t-may", "2026-05-01", { partnerId: null });
    await (
      refreshTransactionMatchesCallable as unknown as { run: (req: unknown) => Promise<unknown> }
    ).run({ data: { fileId: "f" }, auth: { uid: ME, token: {} } });

    expect(await connectionsOf("f")).toEqual([]);
    const stored = (await db.collection("files").doc("f").get()).data()!.transactionSuggestions as Array<{
      transactionId: string;
      confidence: number;
    }>;
    expect(stored.filter((s) => s.confidence >= THRESHOLD).map((s) => s.transactionId).sort()).toEqual([
      "t-apr",
      "t-may",
    ]);
    expect((await db.collection(`users/${ME}/workerRequests`).get()).size).toBe(0);
  });

  it("Partner matching", async () => {
    await seedTie();
    const result = await matchFilesForPartnerInternal(ME, "p", ["t-apr", "t-may"]);
    expect(result.autoMatched).toBe(0);
    expect(await connectionsOf("f")).toEqual([]);
  });

  it("the find-receipt workflow, from either charge", async () => {
    await seedTie();
    for (const transactionId of ["t-apr", "t-may"]) {
      const result = await (
        findReceiptForTransactionCallable as unknown as { run: (req: unknown) => Promise<FindReceiptResult> }
      ).run({ data: { transactionId }, auth: { uid: ME, token: {} } });
      expect(result.status).not.toBe("connected");
    }
    expect(await connectionsOf("f")).toEqual([]);
  });

  it("Partner matching still connects a File whose one charge is alone at the threshold", async () => {
    await seedInvoice("f");
    await seedCharge("t-apr", "2026-04-01");
    const result = await matchFilesForPartnerInternal(ME, "p", ["t-apr"]);
    expect(result.autoMatched).toBe(1);
    expect(await connectionsOf("f")).toEqual([expect.objectContaining({ transactionId: "t-apr" })]);
  });
});

describe("a Receipt whose invoice is already on the charge of this month (#667, #571)", () => {
  // Stefan, 2026-10-05: the paired charge keeps the Receipt, and a same-amount
  // second charge at the threshold is refused as a tie. Before, it took both.
  const receiptFields = {
    extractedSelfDesignation: "Receipt",
    extractedInvoiceNumber: "INV-1",
    extractedPaidInvoiceNumber: "INV-1",
  };

  const seedInvoiceOnApril = async () => {
    await seedInvoice("f-inv", { extractedInvoiceNumber: "INV-1" });
    await seedCharge("t-apr", "2026-04-01");
    await seedCharge("t-may", "2026-05-01");
    await connectFile(db as never, ME, { fileId: "f-inv", transactionId: "t-apr" }, { origin: "manual" });
  };

  const refresh = (fileId: string) =>
    (refreshTransactionMatchesCallable as unknown as { run: (req: unknown) => Promise<unknown> }).run({
      data: { fileId },
      auth: { uid: ME, token: {} },
    });

  it("connects only the paired charge and refuses the twin as a tie", async () => {
    await seedInvoiceOnApril();
    await seedInvoice("f-rec", { ...receiptFields, receiptLink: { fileId: "f-inv", setBy: "manual" } });
    const f = await file("f-rec");
    const result = await transactionsForFile(db, ME, f);
    const scored = Object.fromEntries(result.matches.map((m) => [m.transactionId, m.confidence]));
    expect(scored["t-apr"]).toBeGreaterThanOrEqual(THRESHOLD);
    expect(scored["t-may"]).toBeGreaterThanOrEqual(THRESHOLD);

    const { picks, refusals } = await selectAutoConnects(db, ME, f, result);

    expect(picks.map((p) => [p.match.transactionId, p.autoConnectReason])).toEqual([["t-apr", "paired"]]);
    expect(refusals).toEqual([expect.objectContaining({ transactionId: "t-may", tie: true })]);
    expect((await autoConnectJudgements(db, ME, [f])).get("f-rec")?.held).toEqual(new Set(["t-may"]));

    await refresh("f-rec");
    expect((await connectionsOf("f-rec")).map((c) => c.transactionId)).toEqual(["t-apr"]);
  });

  it("without a pairing, a covered charge does not count and the open one connects, as before", async () => {
    await seedInvoiceOnApril();
    await seedInvoice("f-rec", receiptFields);

    await refresh("f-rec");
    expect((await connectionsOf("f-rec")).map((c) => c.transactionId)).toEqual(["t-may"]);
  });

  it("an unpaired same-amount tie still connects neither", async () => {
    await seedTie();
    const f = await file("f");
    const { picks } = await selectAutoConnects(db, ME, f, await transactionsForFile(db, ME, f));
    expect(picks).toEqual([]);
    await refresh("f");
    expect(await connectionsOf("f")).toEqual([]);
  });
});

describe("Felix's case on #662: a net-30 invoice paid on issue, the same amount charged next month (#618, #667)", () => {
  // Invoice 01.03.2026 with a net-30 Due Date (31.03), paid by card on 01.03;
  // next month's charge on 01.04 is one day after the Due Date, a Due Date hit
  // under #618's settlement lag. No Partner on either side and no learned
  // cycle: the shape a new Partner has in its first months. #614 stretches
  // the window to the Due Date + 7, so 01.04 is a candidate.
  async function seedNet30() {
    await seedInvoice("f", {
      partnerId: null,
      extractedDate: day("2026-03-01"),
      extractedDueDate: day("2026-03-31"),
    });
    await seedCharge("t-mar", "2026-03-01", { partnerId: null });
    await seedCharge("t-apr", "2026-04-01", { partnerId: null });
  }

  it("scores both charges at the threshold, and connects neither", async () => {
    await seedNet30();
    const f = await file("f");
    const result = await transactionsForFile(db, ME, f);
    const scored = Object.fromEntries(result.matches.map((m) => [m.transactionId, m.confidence]));
    expect(scored["t-mar"]).toBeGreaterThanOrEqual(THRESHOLD);
    expect(scored["t-apr"]).toBeGreaterThanOrEqual(THRESHOLD);

    const { picks, refusals } = await selectAutoConnects(db, ME, f, result);
    expect(picks).toEqual([]);
    expect(refusals.map((r) => r.transactionId).sort()).toEqual(["t-apr", "t-mar"]);
  });

  it("leaves both as suggestions through refresh matches, with no File Connection", async () => {
    await seedNet30();
    await (refreshTransactionMatchesCallable as unknown as { run: (req: unknown) => Promise<unknown> }).run({
      data: { fileId: "f" },
      auth: { uid: ME, token: {} },
    });
    expect(await connectionsOf("f")).toEqual([]);
    const stored = (await db.collection("files").doc("f").get()).data()!.transactionSuggestions as Array<{
      transactionId: string;
    }>;
    expect(stored.map((s) => s.transactionId).sort()).toEqual(expect.arrayContaining(["t-apr", "t-mar"]));
  });
});

describe("a File already on last month's same-amount charge (#669)", () => {
  // Stefan, 2026-10-05: a surface that starts from a Transaction never
  // auto-connects a File that already holds a File Connection to another
  // Transaction. The usual monthly sequence: the invoice is connected to
  // April's charge, May's same-amount charge of the same Partner is imported
  // later. The tie rule never sees it, since April's charge is no candidate
  // of the File any more.
  async function seedInvoiceOnAprilThenMay() {
    await seedInvoice("f");
    await seedCharge("t-apr", "2026-04-01");
    await connectFile(db as never, ME, { fileId: "f", transactionId: "t-apr" }, { origin: "manual" });
    await seedCharge("t-may", "2026-05-01");
  }

  const findReceipt = (transactionId: string) =>
    (
      findReceiptForTransactionCallable as unknown as { run: (req: unknown) => Promise<FindReceiptResult> }
    ).run({ data: { transactionId }, auth: { uid: ME, token: {} } });

  it("find-receipt from the new charge keeps the File a suggestion, score unchanged, and connects nothing", async () => {
    await seedInvoiceOnAprilThenMay();
    const f = await file("f");
    const [scored] = (await transactionsForFile(db, ME, f)).matches.filter((m) => m.transactionId === "t-may");
    expect(scored.confidence).toBeGreaterThanOrEqual(THRESHOLD);

    const result = await findReceipt("t-may");

    expect(result.status).toBe("needs_review");
    expect(result.candidates).toEqual([
      expect.objectContaining({ source: "local_file", fileId: "f", score: scored.confidence }),
    ]);
    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-apr"]);
    const may = (await db.collection("transactions").doc("t-may").get()).data()!;
    expect(may.fileIds).toEqual([]);
    expect(may.automationHistory ?? []).toEqual([]);
  });

  it("the matcher holds every other Transaction back for a surface that starts from one", async () => {
    // The evidence for Partner matching too: it asks the same judgement.
    await seedInvoiceOnAprilThenMay();
    const judgement = (await autoConnectJudgements(db, ME, [await file("f")])).get("f");
    expect(judgement?.connected).toBe(true);
    expect(isHeldBack(judgement, "t-may")).toBe(true);
  });

  it("holds a Transaction the File's own window never scored", async () => {
    // The hold is read from the File, not from its matches: a charge a year
    // on is outside the File-side pool (as one cut off by the window's row
    // cap would be) and is held all the same.
    await seedInvoiceOnAprilThenMay();
    await seedCharge("t-far", "2027-05-01");
    const f = await file("f");
    expect((await transactionsForFile(db, ME, f)).matches.map((m) => m.transactionId)).not.toContain("t-far");
    expect(isHeldBack((await autoConnectJudgements(db, ME, [f])).get("f"), "t-far")).toBe(true);
  });

  it("holds nothing for a File without a File Connection", async () => {
    await seedInvoice("f");
    await seedCharge("t-may", "2026-05-01");
    const judgement = (await autoConnectJudgements(db, ME, [await file("f")])).get("f");
    expect(judgement?.connected).toBe(false);
    expect(isHeldBack(judgement, "t-may")).toBe(false);
  });

  it("a paired connect (#571) still goes through for a Receipt that already holds a File Connection", async () => {
    // The paired connect is the upload trigger's (`selectAutoConnects`),
    // which never reads the judgement's `connected`: only surfaces that
    // start from a Transaction do.
    await seedInvoice("f-inv", { extractedInvoiceNumber: "INV-1" });
    await seedCharge("t-apr", "2026-04-01");
    await connectFile(db as never, ME, { fileId: "f-inv", transactionId: "t-apr" }, { origin: "manual" });
    await seedInvoice("f-rec", {
      extractedSelfDesignation: "Receipt",
      extractedInvoiceNumber: "INV-1",
      extractedPaidInvoiceNumber: "INV-1",
      receiptLink: { fileId: "f-inv", setBy: "manual" },
    });
    await seedCharge("t-other", "2026-04-02", { amount: -100 });
    await connectFile(db as never, ME, { fileId: "f-rec", transactionId: "t-other" }, { origin: "manual" });

    await (refreshTransactionMatchesCallable as unknown as { run: (req: unknown) => Promise<unknown> }).run({
      data: { fileId: "f-rec" },
      auth: { uid: ME, token: {} },
    });

    expect(await connectionsOf("f-rec")).toEqual(
      expect.arrayContaining([expect.objectContaining({ transactionId: "t-apr", autoConnectReason: "paired" })])
    );
  });

  it("Partner matching started from the new charge connects nothing", async () => {
    // A regression guard only: this passes without #669 too, because Partner
    // matching already leaves a connected File out of its candidates. The
    // rule itself is held by the matcher-level cases above.
    await seedInvoiceOnAprilThenMay();
    const result = await matchFilesForPartnerInternal(ME, "p", ["t-may"]);
    expect(result.autoMatched).toBe(0);
    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-apr"]);
  });

  it("find-receipt still connects a File that holds no File Connection", async () => {
    await seedInvoice("f");
    await seedCharge("t-may", "2026-05-01");

    const result = await findReceipt("t-may");

    expect(result).toMatchObject({ status: "connected", fileId: "f" });
    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-may"]);
  });

});

describe("the File side and two runs at once (#841)", () => {
  // #669 held a connected File back on the surfaces that start from a
  // Transaction. The same File refreshed from its own side, and two runs
  // that both judge it unconnected before either writes, are the two other
  // ways to a second File Connection. A further instalment on printed
  // evidence still connects (outstanding-matching.test.ts holds that through
  // refresh matches and find-receipt), and so does a paired connect (#571,
  // the case above).
  async function seedInvoiceOnAprilThenMay() {
    await seedInvoice("f");
    await seedCharge("t-apr", "2026-04-01");
    await connectFile(db as never, ME, { fileId: "f", transactionId: "t-apr" }, { origin: "manual" });
    await seedCharge("t-may", "2026-05-01");
  }

  const refresh = (fileId: string) =>
    (refreshTransactionMatchesCallable as unknown as { run: (req: unknown) => Promise<unknown> }).run({
      data: { fileId },
      auth: { uid: ME, token: {} },
    });

  const findReceipt = (transactionId: string) =>
    (
      findReceiptForTransactionCallable as unknown as { run: (req: unknown) => Promise<FindReceiptResult> }
    ).run({ data: { transactionId }, auth: { uid: ME, token: {} } });

  /**
   * The other run's connect lands between this run's check and its write:
   * right before the File Connection writer opens this run's Firestore
   * transaction, after this run has read the File and judged it unconnected.
   */
  async function withOtherRunFirst<T>(otherRun: () => Promise<void>, run: () => Promise<T>): Promise<T> {
    const real = db.runTransaction.bind(db);
    let raced = false;
    (db as unknown as { runTransaction: typeof real }).runTransaction = (async (...args: Parameters<typeof real>) => {
      if (!raced && String(args[0]).includes("planConnects")) {
        raced = true;
        await otherRun();
      }
      return real(...args);
    }) as typeof real;
    try {
      return await run();
    } finally {
      (db as unknown as { runTransaction: typeof real }).runTransaction = real;
    }
  }

  /**
   * Another run puts the File on April's charge. Of another amount, so the
   * tie rule cannot be what keeps May's charge free, whenever this run reads.
   */
  const otherRunConnectsApril = async () => {
    await seedCharge("t-apr", "2026-04-01", { amount: -1990 });
    await connectFile(db as never, ME, { fileId: "f", transactionId: "t-apr", matchConfidence: 95 }, { origin: "auto" });
  };

  it("the matcher's selection takes no second Transaction for a File already connected", async () => {
    await seedInvoiceOnAprilThenMay();
    const f = await file("f");
    const result = await transactionsForFile(db, ME, f);
    const [scored] = result.matches.filter((m) => m.transactionId === "t-may");
    expect(scored.confidence).toBeGreaterThanOrEqual(THRESHOLD);

    const { picks, refusals } = await selectAutoConnects(db, ME, f, result);

    expect(picks).toEqual([]);
    expect(refusals).toEqual([
      expect.objectContaining({ transactionId: "t-may", reason: expect.stringMatching(/already connected/) }),
    ]);
  });

  it("refresh matches on that File connects nothing new and keeps May's charge a suggestion, score unchanged", async () => {
    await seedInvoiceOnAprilThenMay();
    const f = await file("f");
    const [scored] = (await transactionsForFile(db, ME, f)).matches.filter((m) => m.transactionId === "t-may");

    await refresh("f");

    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-apr"]);
    const may = (await db.collection("transactions").doc("t-may").get()).data()!;
    expect(may.fileIds).toEqual([]);
    expect(may.automationHistory ?? []).toEqual([]);
    const stored = (await file("f")).data.transactionSuggestions as Array<{ transactionId: string; confidence: number }>;
    expect(stored).toEqual([expect.objectContaining({ transactionId: "t-may", confidence: scored.confidence })]);
  });

  it("two find-receipt runs over the same File end with one File Connection", async () => {
    await seedInvoice("f");
    await seedCharge("t-may", "2026-05-01");

    const result = await withOtherRunFirst(otherRunConnectsApril, () => findReceipt("t-may"));

    expect(result.status).toBe("needs_review");
    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-apr"]);
    const may = (await db.collection("transactions").doc("t-may").get()).data()!;
    expect(may.fileIds).toEqual([]);
  });

  it("refresh matches and another run over the same File end with one File Connection", async () => {
    await seedInvoice("f");
    await seedCharge("t-may", "2026-05-01");

    await withOtherRunFirst(otherRunConnectsApril, () => refresh("f"));

    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-apr"]);
  });

  it("refresh matches that loses the race queues no worker for a File without a Partner", async () => {
    // The worker connects a strong suggestion itself, through tools that do
    // not hold a connected File back: it would put the File on May's charge.
    await seedInvoice("f", { partnerId: null });
    await seedCharge("t-may", "2026-05-01");
    const [scored] = (await transactionsForFile(db, ME, await file("f"))).matches;
    expect(scored.confidence).toBeGreaterThanOrEqual(THRESHOLD);

    await withOtherRunFirst(otherRunConnectsApril, () => refresh("f"));

    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-apr"]);
    expect((await db.collection(`users/${ME}/workerRequests`).get()).docs).toEqual([]);
  });

  it("Partner matching and another run over the same File end with one File Connection", async () => {
    await seedInvoice("f");
    await seedCharge("t-may", "2026-05-01");

    const result = await withOtherRunFirst(otherRunConnectsApril, () => matchFilesForPartnerInternal(ME, "p", ["t-may"]));

    expect(result.autoMatched).toBe(0);
    expect((await connectionsOf("f")).map((c) => c.transactionId)).toEqual(["t-apr"]);
  });
});
