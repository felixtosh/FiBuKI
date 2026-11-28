/**
 * External Row Id (#796, spec #800): an importer's own id for one bank line,
 * unique per Bank Account. A row whose id the Bank Account already stores is
 * skipped whatever the import job, so a retried or resumed Import never
 * writes a bank line twice. Rows without one keep today's duplicate check.
 *
 * Driven through import_transactions against the self-host in-memory
 * database; asserted on the stored rows and the Import result.
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { getFirestore, FieldValue, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

// REAL application code, unmodified:
import { handleTool } from "../tools/handlers";
import { bulkCreateTransactionsCallable } from "../imports/bulkCreateTransactions";
import { transactionIdForExternalRowId } from "../imports/dedupe";
import { TOOL_DEFINITIONS } from "../tools/definitions";

const db = getFirestore();
const USER = "eri-user";

// Both Import writers ask the quota between their duplicate check and their
// write. `atOnce` holds each call there until all of them have arrived, so
// every call has passed the check before any of them writes (#809).
let together = 0;
let arrived: Array<() => void> = [];
vi.mock("../billing/checkTransactionQuota", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../billing/checkTransactionQuota")>();
  return {
    ...actual,
    checkTransactionQuota: async (...args: Parameters<typeof actual.checkTransactionQuota>) => {
      if (together > 1) {
        await new Promise<void>((release) => {
          arrived.push(release);
          if (arrived.length < together) return;
          arrived.forEach((go) => go());
          arrived = [];
        });
      }
      return actual.checkTransactionQuota(...args);
    },
  };
});

async function atOnce<T>(calls: Array<() => Promise<T>>): Promise<T[]> {
  together = calls.length;
  try {
    return await Promise.all(calls.map((call) => call()));
  } finally {
    together = 0;
  }
}

type ImportResult = { count: number; duplicateCount: number; transactionIds: string[] };

const line = (externalRowId: string | undefined, extra: Record<string, unknown> = {}) => ({
  date: "2026-07-06",
  amount: -450,
  currency: "EUR",
  name: "Cafe Central",
  ...(externalRowId === undefined ? {} : { externalRowId }),
  ...extra,
});

function importRows(rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}, sourceId = "src-1") {
  return handleTool(USER, "import_transactions", { sourceId, transactions: rows, ...extra }) as Promise<ImportResult>;
}

async function storedIds(sourceId = "src-1") {
  const snap = await db.collection("transactions").where("sourceId", "==", sourceId).get();
  return snap.docs.map((d) => d.data().externalRowId ?? null).sort();
}

beforeEach(async () => {
  together = 0;
  arrived = [];
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  for (const id of ["src-1", "src-2"]) {
    await db.collection("sources").doc(id).set({ userId: USER, name: id, type: "manual", isActive: true });
  }
});

describe("import_transactions stores an External Row Id per row", () => {
  it("stores it on the Transaction", async () => {
    const res = await importRows([line("bank-1")]);

    expect(res.count).toBe(1);
    expect((await db.collection("transactions").doc(res.transactionIds[0]).get()).data()!.externalRowId).toBe("bank-1");
  });

  it("refuses one that is not a string, or longer than 256 characters", async () => {
    await expect(importRows([{ ...line(undefined), externalRowId: 42 }])).rejects.toThrow(/externalRowId/);
    await expect(importRows([line("x".repeat(257))])).rejects.toThrow(/externalRowId/);
    expect(await storedIds()).toEqual([]);
  });

  it("reads an empty or blank one as no id", async () => {
    const res = await importRows([line(""), line("   ", { date: "2026-07-07" })]);

    expect(res.count).toBe(2);
    expect(await storedIds()).toEqual([null, null]);
  });

  it("trims it, and keeps its case: ids differing only in case are two lines", async () => {
    await importRows([line("  bank-1  ")]);

    const res = await importRows([line("bank-1"), line("BANK-1")]);

    expect(res).toMatchObject({ count: 1, duplicateCount: 1 });
    expect(await storedIds()).toEqual(["BANK-1", "bank-1"]);
  });

  it("finds stored ids beyond the first 30 of a call", async () => {
    const ids = Array.from({ length: 45 }, (_, i) => `bank-${i}`);
    await importRows(ids.map((id, i) => line(id, { amount: -100 - i })));

    const res = await importRows(ids.map((id, i) => line(id, { amount: -100 - i })));

    expect(res).toMatchObject({ count: 0, duplicateCount: 45 });
  });
});

describe("a stored External Row Id is skipped whatever the import job", () => {
  it("from a different import job", async () => {
    await importRows([line("bank-1")]);

    const res = await importRows([line("bank-1"), line("bank-2")]);

    expect(res).toMatchObject({ count: 1, duplicateCount: 1 });
    expect(await storedIds()).toEqual(["bank-1", "bank-2"]);
  });

  it("within the same import job: a resume", async () => {
    await importRows([line("bank-1")], { importJobId: "job-a" });

    const res = await importRows([line("bank-1"), line("bank-2")], { importJobId: "job-a" });

    expect(res).toMatchObject({ count: 1, duplicateCount: 1 });
    expect(await storedIds()).toEqual(["bank-1", "bank-2"]);
  });

  it("twice in one call: the second is skipped", async () => {
    const res = await importRows([line("bank-1"), line("bank-1")]);

    expect(res).toMatchObject({ count: 1, duplicateCount: 1 });
  });

  it("keeps two lines of the same day and amount with different ids, across jobs too", async () => {
    await importRows([line("bank-1")]);

    const res = await importRows([line("bank-2"), line("bank-3")]);

    expect(res).toMatchObject({ count: 2, duplicateCount: 0 });
    expect(await storedIds()).toEqual(["bank-1", "bank-2", "bank-3"]);
  });

  it("the same id on another Bank Account is not a duplicate", async () => {
    await importRows([line("bank-1")]);

    const res = await importRows([line("bank-1")], {}, "src-2");

    expect(res).toMatchObject({ count: 1, duplicateCount: 0 });
    expect(await storedIds("src-2")).toEqual(["bank-1"]);
  });

  it("another User's id on the same-named row is not a duplicate", async () => {
    await db.collection("transactions").doc("foreign").set({ userId: "someone-else", sourceId: "src-1", externalRowId: "bank-1" });

    const res = await importRows([line("bank-1")]);

    expect(res).toMatchObject({ count: 1, duplicateCount: 0 });
  });
});

describe("rows without an External Row Id keep today's duplicate check", () => {
  it("skips a line an earlier import stored, and keeps identical lines of one job", async () => {
    await importRows([line(undefined)]);

    const again = await importRows([line(undefined)]);
    expect(again).toMatchObject({ count: 0, duplicateCount: 1 });

    const twins = await importRows([line(undefined, { date: "2026-07-07" }), line(undefined, { date: "2026-07-07" })], {
      importJobId: "job-b",
    });
    expect(twins).toMatchObject({ count: 2, duplicateCount: 0 });
    expect(await storedIds()).toEqual([null, null, null]);
  });

  it("stays the backstop for a row with an id against a stored row without one, which keeps no id", async () => {
    await importRows([line(undefined)]);

    const same = await importRows([line("bank-1")]);
    expect(same).toMatchObject({ count: 0, duplicateCount: 1 });
    expect(await storedIds()).toEqual([null]);

    const other = await importRows([line("bank-2", { amount: -460 })]);
    expect(other).toMatchObject({ count: 1, duplicateCount: 0 });
  });

  it("the backstop skips no more rows than there are stored lines without an id", async () => {
    await importRows([line(undefined)]);

    const res = await importRows([line("b1"), line("b2")]);

    expect(res).toMatchObject({ count: 1, duplicateCount: 1 });
    expect(await storedIds()).toEqual([null, "b2"].sort());
  });

  it("the backstop holds within one import job too: a resume that adds ids", async () => {
    await importRows([line(undefined)], { importJobId: "job-c" });

    const res = await importRows([line("b1")], { importJobId: "job-c" });

    expect(res).toMatchObject({ count: 0, duplicateCount: 1 });
  });
});

describe("the web CSV Import shares the Bank Account's External Row Ids (#804)", () => {
  it("skips a CSV row whose line import_transactions already stored by id, and stores its new one", async () => {
    await importRows([line("bank-1")]);
    // A CSV id finds a stored line on the same day and amount: the first row is that line.
    const csv = (i: number, externalRowId: string) => ({
      sourceId: "src-1",
      date: i === 1 ? "2026-07-06T00:00:00.000Z" : "2026-07-09T00:00:00.000Z",
      amount: i === 1 ? -450 : -200 - i,
      currency: "EUR",
      name: `CSV ${i}`,
      reference: externalRowId,
      externalRowId,
      importJobId: "job-web",
      csvRowIndex: i,
      _original: { date: "09.07.2026", amount: "-2", rawRow: {} },
    });

    const res = (await bulkCreateTransactionsCallable.run({
      data: { sourceId: "src-1", transactions: [csv(1, "bank-1"), csv(2, "bank-2")] },
      auth: { uid: USER, token: {} },
    } as never)) as { count: number; duplicateCount: number };

    expect(res).toMatchObject({ count: 1, duplicateCount: 1 });
    expect(await storedIds()).toEqual(["bank-1", "bank-2"]);
  });
});

describe("the store holds one row per Bank Account and External Row Id (#809)", () => {
  const sum = (results: ImportResult[], key: "count" | "duplicateCount") => results.reduce((n, r) => n + r[key], 0);

  it("two identical calls at the same time store each row once; the other call reports it as a duplicate", async () => {
    const rows = [line("bank-1"), line("bank-2", { amount: -460 }), line("bank-3", { amount: -470 })];

    const results = await atOnce([() => importRows(rows), () => importRows(rows)]);

    expect(await storedIds()).toEqual(["bank-1", "bank-2", "bank-3"]);
    expect(sum(results, "count")).toBe(3);
    expect(sum(results, "duplicateCount")).toBe(3);
    // A call returns the ids of the rows it wrote, and no others.
    const returned = results.flatMap((r) => r.transactionIds);
    const stored = await db.collection("transactions").where("sourceId", "==", "src-1").get();
    expect(returned.sort()).toEqual(stored.docs.map((d) => d.id).sort());
    // Each under the document id derived from Bank Account and id, which only one create can take.
    expect(returned.sort()).toEqual(["bank-1", "bank-2", "bank-3"].map((id) => transactionIdForExternalRowId("src-1", id)).sort());
  });

  it("the tool description no longer warns against parallel calls", () => {
    const description = TOOL_DEFINITIONS.find((t) => t.name === "import_transactions")!.description;

    expect(description).toMatch(/externalRowId/);
    expect(description).not.toMatch(/parallel/i);
  });

  it("a row the other call stored first does not hold back the call's other rows", async () => {
    const results = await atOnce([
      () => importRows([line("bank-1"), line("bank-2", { amount: -460 })]),
      () => importRows([line("bank-1"), line("bank-3", { amount: -470 }), line(undefined, { amount: -480 })]),
    ]);

    expect(await storedIds()).toEqual([null, "bank-1", "bank-2", "bank-3"].sort());
    expect(sum(results, "count")).toBe(4);
    expect(sum(results, "duplicateCount")).toBe(1);
  });

  it("the same id at the same time on two Bank Accounts is two rows", async () => {
    const results = await atOnce([() => importRows([line("bank-1")]), () => importRows([line("bank-1")], {}, "src-2")]);

    expect(sum(results, "count")).toBe(2);
    expect(await storedIds()).toEqual(["bank-1"]);
    expect(await storedIds("src-2")).toEqual(["bank-1"]);
  });

  it("rows without an id are unaffected: two calls of one import job at the same time keep their identical lines", async () => {
    const results = await atOnce([
      () => importRows([line(undefined)], { importJobId: "job-p" }),
      () => importRows([line(undefined)], { importJobId: "job-p" }),
    ]);

    expect(sum(results, "count")).toBe(2);
    expect(sum(results, "duplicateCount")).toBe(0);
    expect(await storedIds()).toEqual([null, null]);
  });

  it("a row stored before, under any document id, still makes its id a duplicate", async () => {
    await db.collection("transactions").doc("stored-before-809").set({ userId: USER, sourceId: "src-1", externalRowId: "bank-1" });

    const res = await importRows([line("bank-1"), line("bank-2", { amount: -460 })]);

    expect(res).toMatchObject({ count: 1, duplicateCount: 1 });
    expect(await storedIds()).toEqual(["bank-1", "bank-2"]);
  });

  it("a stored row that no longer carries the id does not hold its line back", async () => {
    const first = await importRows([line("bank-1")]);
    // What an import remap does when the new mapping gives the row no id.
    await db
      .collection("transactions")
      .doc(first.transactionIds[0])
      .update({ externalRowId: FieldValue.delete(), dedupeHash: "moved" });

    const res = await importRows([line("bank-1")]);

    expect(res).toMatchObject({ count: 1, duplicateCount: 0 });
    expect(await storedIds()).toEqual(["bank-1", null]);
    // And the id is a duplicate again from then on.
    expect(await importRows([line("bank-1")])).toMatchObject({ count: 0, duplicateCount: 1 });
  });

  it("two CSV Imports at the same time store a shared line once", async () => {
    const csv = (importJobId: string, i: number, externalRowId: string) => ({
      sourceId: "src-1",
      date: "2026-07-09T00:00:00.000Z",
      amount: -200 - i,
      currency: "EUR",
      name: `CSV ${i}`,
      reference: externalRowId,
      externalRowId,
      importJobId,
      csvRowIndex: i,
      _original: { date: "09.07.2026", amount: "-2", rawRow: {} },
    });
    const upload = (importJobId: string) =>
      bulkCreateTransactionsCallable.run({
        data: { sourceId: "src-1", transactions: [csv(importJobId, 1, "ref-1"), csv(importJobId, 2, "ref-2")] },
        auth: { uid: USER, token: {} },
      } as never) as Promise<ImportResult>;

    const results = await atOnce([() => upload("job-x"), () => upload("job-y")]);

    expect(await storedIds()).toEqual(["ref-1", "ref-2"]);
    expect(sum(results, "count")).toBe(2);
    expect(sum(results, "duplicateCount")).toBe(2);
  });

  it("two CSV Imports at the same time whose shared id is a reference on another date keep both lines, one without the id", async () => {
    const csv = (importJobId: string, date: string) => ({
      sourceId: "src-1",
      date,
      amount: -999,
      currency: "EUR",
      name: "Miete",
      reference: "CONTRACT-7",
      externalRowId: "CONTRACT-7",
      importJobId,
      csvRowIndex: 0,
      _original: { date, amount: "-9,99", rawRow: {} },
    });
    const upload = (importJobId: string, date: string) =>
      bulkCreateTransactionsCallable.run({
        data: { sourceId: "src-1", transactions: [csv(importJobId, date)] },
        auth: { uid: USER, token: {} },
      } as never) as Promise<ImportResult & { reusedIdCount: number }>;

    const results = await atOnce([
      () => upload("job-jun", "2026-06-01T00:00:00.000Z"),
      () => upload("job-jul", "2026-07-01T00:00:00.000Z"),
    ]);

    expect(await storedIds()).toEqual(["CONTRACT-7", null]);
    expect(sum(results, "count")).toBe(2);
    expect(results.reduce((n, r) => n + r.reusedIdCount, 0)).toBe(1);
  });
});
