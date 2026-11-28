/**
 * Duplicate detection for imported Transactions. Server side only, one copy.
 *
 * Every import path (the web CSV import through bulkCreateTransactions, the
 * MCP/REST import_transactions tool) computes the hash and asks the question
 * here, so the formula cannot drift between surfaces and no client has to know
 * it. The formula is the one the web import has always used, so rows already
 * stored keep matching. The bank syncs (finAPI, TrueLayer) ask `splitDuplicates`
 * too, with their own connector hash and the provider's transaction id as the
 * External Row Id (#804).
 *
 * What counts as a duplicate: a row whose hash was already stored for the same
 * Bank Account by an EARLIER import. Rows of the same import (same importJobId)
 * never count against each other: two identical coffees on one day with no
 * reference are two real payments, and must survive even when they land in
 * different chunks of one file.
 *
 * A row with an External Row Id (#796) is decided by its id instead: it is a
 * duplicate when the Bank Account already stores that id, whatever the import
 * job (a resume included), or when the same call carries the id twice. The
 * hash stays its backstop only against stored rows that have no id, of any
 * import job, and counts: N stored lines without an id hold back at most N
 * rows with an id of the same hash, so two identical lines with different
 * ids beside one stored line keep one of them.
 *
 * An id read from a CSV column (`idIsLineOnlyOnSameDayAndAmount`) is weaker: a
 * contract or mandate reference can be unique within each monthly file and
 * still repeat every month. Such an id finds a stored line only when that line
 * has the same day and amount too; otherwise the row is written without the
 * id, decided like any row without one, and counted.
 *
 * The question is asked before writing, so two Imports running at once could
 * both hear "fresh". The store answers that (#809): every Import path writes
 * through `createTransactions`, which gives a row with an id a document id
 * derived from Bank Account and id and creates it, so the second create fails
 * and its row is a duplicate.
 */

import { createHash } from "crypto";
import type { Firestore } from "firebase-admin/firestore";

/** Firestore limits an `in` query to 30 values. */
const IN_QUERY_LIMIT = 30;

export interface DedupeHashInput {
  /** Any date string or Date; reduced to its UTC calendar day. */
  date: string | Date;
  /** Integer cents. */
  amount: number;
  /** The Bank Account's IBAN, or its id when it has none (credit cards). */
  sourceIdentifier: string;
  reference?: string | null;
}

/** The UTC calendar day (YYYY-MM-DD), as stored on every Transaction. */
export function utcDay(date: string | Date): string {
  const parsed = date instanceof Date ? date : new Date(date);
  if (isNaN(parsed.getTime())) {
    throw new Error(`Invalid date: ${String(date)}`);
  }
  return parsed.toISOString().slice(0, 10);
}

/** sha256 of `day|amount|IBAN-without-spaces-uppercased|REFERENCE-trimmed-uppercased`. */
export function computeDedupeHash({ date, amount, sourceIdentifier, reference }: DedupeHashInput): string {
  const identifier = sourceIdentifier.replace(/\s+/g, "").toUpperCase();
  const ref = (reference ?? "").trim().toUpperCase();
  return createHash("sha256").update(`${utcDay(date)}|${amount}|${identifier}|${ref}`).digest("hex");
}

/**
 * The hashes in `hashes` that an earlier import already stored for this Bank
 * Account. `currentImportJobId` excludes the rows of the import in progress.
 */
export async function findEarlierImportHashes(
  db: Firestore,
  userId: string,
  sourceId: string,
  hashes: string[],
  currentImportJobId?: string
): Promise<Set<string>> {
  return (await earlierImportHashes(db, userId, sourceId, hashes, currentImportJobId)).all;
}

/**
 * The earlier hashes, and how many stored rows without an External Row Id
 * carry each hash, whatever their import job.
 */
async function earlierImportHashes(
  db: Firestore,
  userId: string,
  sourceId: string,
  hashes: string[],
  currentImportJobId?: string
): Promise<{ all: Set<string>; withoutId: Map<string, number> }> {
  const existing = new Set<string>();
  const withoutId = new Map<string, number>();
  const unique = [...new Set(hashes)];

  for (let i = 0; i < unique.length; i += IN_QUERY_LIMIT) {
    const snapshot = await db
      .collection("transactions")
      .where("userId", "==", userId)
      .where("sourceId", "==", sourceId)
      .where("dedupeHash", "in", unique.slice(i, i + IN_QUERY_LIMIT))
      .get();

    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (!data.dedupeHash) continue;
      const hash = data.dedupeHash as string;
      if (!currentImportJobId || data.importJobId !== currentImportJobId) existing.add(hash);
      if (!data.externalRowId) withoutId.set(hash, (withoutId.get(hash) ?? 0) + 1);
    }
  }

  return { all: existing, withoutId };
}

/** A stored line's day (YYYY-MM-DD) and amount in cents. */
type StoredLine = { day: string | null; amount: unknown };

/**
 * The External Row Ids in `ids` this Bank Account already stores, from any
 * import job, with the day and amount of each line that stores it.
 */
async function findStoredExternalRowIds(
  db: Firestore,
  userId: string,
  sourceId: string,
  ids: string[]
): Promise<Map<string, StoredLine[]>> {
  const stored = new Map<string, StoredLine[]>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += IN_QUERY_LIMIT) {
    const snapshot = await db
      .collection("transactions")
      .where("userId", "==", userId)
      .where("sourceId", "==", sourceId)
      .where("externalRowId", "in", unique.slice(i, i + IN_QUERY_LIMIT))
      .get();
    for (const doc of snapshot.docs) {
      const data = doc.data();
      const date = typeof data.date?.toDate === "function" ? data.date.toDate() : data.date;
      let day: string | null = null;
      try {
        day = date ? utcDay(date) : null;
      } catch {
        day = null;
      }
      const id = data.externalRowId as string;
      stored.set(id, [...(stored.get(id) ?? []), { day, amount: data.amount }]);
    }
  }
  return stored;
}

export interface SplitDuplicatesOptions {
  /**
   * The ids are a CSV column's values (#804): an id finds a stored line only
   * when that line has the same day and amount. Every row then needs its
   * `date` and `amount`.
   */
  idIsLineOnlyOnSameDayAndAmount?: boolean;
}

/**
 * Split rows into those to write and those an earlier import already holds.
 * `reusedIds` counts the rows written without their id because the id is
 * stored on a line of another day or amount (CSV ids only).
 */
export async function splitDuplicates<
  T extends { dedupeHash: string; externalRowId?: string | null; date?: unknown; amount?: unknown }
>(
  db: Firestore,
  userId: string,
  sourceId: string,
  rows: T[],
  currentImportJobId?: string,
  options: SplitDuplicatesOptions = {}
): Promise<{ fresh: T[]; duplicates: T[]; reusedIds: number }> {
  const [earlier, storedIds] = await Promise.all([
    earlierImportHashes(db, userId, sourceId, rows.map((r) => r.dedupeHash), currentImportJobId),
    findStoredExternalRowIds(db, userId, sourceId, rows.flatMap((r) => (r.externalRowId ? [r.externalRowId] : []))),
  ]);
  const fresh: T[] = [];
  const duplicates: T[] = [];
  const seenIds = new Set<string>();
  const backstop = new Map(earlier.withoutId);
  let reusedIds = 0;
  for (const original of rows) {
    let row = original;
    const lines = row.externalRowId ? storedIds.get(row.externalRowId) : undefined;
    if (lines && options.idIsLineOnlyOnSameDayAndAmount) {
      const day = typeof row.date === "string" || row.date instanceof Date ? utcDay(row.date) : null;
      if (!lines.some((line) => line.day === day && line.amount === row.amount)) {
        row = { ...row, externalRowId: null };
        reusedIds++;
      }
    }
    const id = row.externalRowId;
    let duplicate: boolean;
    if (!id) {
      duplicate = earlier.all.has(row.dedupeHash);
    } else if (storedIds.has(id) || seenIds.has(id)) {
      duplicate = true;
    } else {
      const left = backstop.get(row.dedupeHash) ?? 0;
      duplicate = left > 0;
      if (duplicate) backstop.set(row.dedupeHash, left - 1);
    }
    if (id) seenIds.add(id);
    (duplicate ? duplicates : fresh).push(row);
  }
  return { fresh, duplicates, reusedIds };
}

/** What firebase-admin and the self-host store throw on a create of a document that exists. */
const ALREADY_EXISTS = 6;
/** Firestore's limit of writes in one batch. */
const WRITE_BATCH_SIZE = 500;

/**
 * The document id of a Transaction that carries an External Row Id (#809):
 * derived from its Bank Account and the id, so the store itself holds one row
 * per pair. Rows stored before this, and rows without an id, have random ids.
 */
export function transactionIdForExternalRowId(sourceId: string, externalRowId: string): string {
  return `xr_${createHash("sha256").update(JSON.stringify([sourceId, externalRowId])).digest("hex").slice(0, 40)}`;
}

/**
 * Write the rows `splitDuplicates` found fresh, the one write of every Import
 * path. Returns each row's document id, or null where the store already holds
 * the row's External Row Id for its Bank Account: a duplicate, not written.
 *
 * `splitDuplicates` is a check made before writing, so two Imports of one Bank
 * Account running at once can both find an id fresh. A row with an id is
 * therefore created under the id derived from the pair, and the create fails
 * when that document exists, in Firestore and in the self-host store alike. A
 * batch is all or nothing, so a failed batch drops the rows the store already
 * holds and is sent again with the others. A row without an id is written
 * under a random id, as before.
 *
 * The same Bank Account and id twice in one call is written once; the later
 * row is a duplicate.
 *
 * One case stays with the check before writing alone. The derived document
 * can be held by a row that is no longer that Bank Account's line with that
 * id: an import remap removed its id (applyImportRemap, #804), or the bank
 * sync moved an orphaned row to another Bank Account (syncBankTransactions,
 * the orphan reassignment). That row is no duplicate, so the new row is
 * written under a random id, which the store cannot refuse: two Imports
 * running at once can then both write it. From then on `splitDuplicates`
 * finds it.
 */
export async function createTransactions(
  db: Firestore,
  rows: Array<Record<string, unknown>>
): Promise<Array<string | null>> {
  const collection = db.collection("transactions");
  const ids: Array<string | null> = rows.map(() => null);
  const taken = new Set<string>();
  const all = rows.flatMap((data, index) => {
    const keyed = typeof data.sourceId === "string" && typeof data.externalRowId === "string" && !!data.externalRowId;
    const ref = keyed
      ? collection.doc(transactionIdForExternalRowId(data.sourceId as string, data.externalRowId as string))
      : collection.doc();
    // The pair a second time in this call: not written.
    if (keyed && taken.has(ref.id)) return [];
    if (keyed) taken.add(ref.id);
    return [{ index, data, ref, keyed }];
  });

  for (let start = 0; start < all.length; start += WRITE_BATCH_SIZE) {
    let pending = all.slice(start, start + WRITE_BATCH_SIZE);

    while (pending.length > 0) {
      const batch = db.batch();
      for (const row of pending) {
        if (row.keyed) batch.create(row.ref, row.data);
        else batch.set(row.ref, row.data);
      }
      try {
        await batch.commit();
        for (const row of pending) ids[row.index] = row.ref.id;
        break;
      } catch (error) {
        if ((error as { code?: unknown })?.code !== ALREADY_EXISTS) throw error;
        const keyed = pending.filter((row) => row.keyed);
        const held = await db.getAll(...keyed.map((row) => row.ref));
        const stored = new Set<number>();
        let found = false;
        keyed.forEach((row, k) => {
          if (!held[k].exists) return;
          found = true;
          const holder = held[k].data()!;
          if (holder.sourceId === row.data.sourceId && holder.externalRowId === row.data.externalRowId) {
            stored.add(row.index);
          } else {
            row.ref = collection.doc();
            row.keyed = false;
          }
        });
        // Nothing explains the refusal: not ours to retry.
        if (!found) throw error;
        pending = pending.filter((row) => !stored.has(row.index));
      }
    }
  }

  return ids;
}
