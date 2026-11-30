/**
 * The No-document Categories module (#629, #630, ADR-0016): the only code that
 * writes a No-document Category or the category fields on a Transaction.
 *
 *   seed            a User's categories from the templates, idempotent
 *   assign          a category to a Transaction (the User, a suggestion, MCP, the chat agent)
 *   Receipt Lost    the Receipt Lost category with its entry
 *   remove          a Transaction's category, with what the removal teaches
 *   match writer    what automatic category matching stores: suggestions and automatic assignments
 *   unassign        automatic assignments a learned rule no longer covers
 *   uncount         Transactions deleted with their Bank Account
 *   recount         each category's count from its Transactions (the admin action)
 *
 * Every assign and remove moves the category's `transactionCount` in the same
 * transaction that changes the row, and only when the row's category actually
 * changes, so the count equals the category's Transactions whichever surface
 * made the change and however often it is repeated. The browser reads these
 * tables and writes neither.
 * `__tests__/one-writer.test.ts` fails on a writer outside this folder.
 */

import { randomUUID } from "crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { assertTransactionEditable } from "../transactions/writableFields";
import { fiscalYearsGuard, stretchOf } from "../fiscalYears/fiscalYears";
import { HttpsError } from "../utils/createCallable";
import { activityEntry, logActivity, type ActivityActor } from "../utils/activity";
import { toDateSafe } from "../utils/toDateSafe";
import { shouldAutoApplyCategory, type CategoryData, type CategorySuggestion } from "../utils/category-matcher";
import { categoryMatchActivity } from "../matching/categoryActivity";
import { NO_RECEIPT_CATEGORY_TEMPLATES, templateFitsAmount, templateRequiresConfirmation } from "./templates";

type Db = FirebaseFirestore.Firestore;
type Data = Record<string, unknown>;

const CATEGORIES = "noReceiptCategories";
const TRANSACTIONS = "transactions";
const PARTNERS = "partners";

// ============ What an assign or a remove teaches, after the write ============

/**
 * A lesson is what one assign or remove teaches: the Partner's stored removal
 * (or its taking back), the Partner and category pair's learning, and for a
 * removal the re-match of the Transaction. It is a stored job (#848), in the
 * User's `users/{uid}/categoryLessons`, written in the same transaction as the
 * row: a write that commits has its lesson, one that rolls back has none.
 *
 * One lesson per Transaction and category (its id names both): a newer write
 * replaces the older lesson, and each step is checked against the row when it
 * runs (a removal is taken back only while the row holds the category as the
 * User's own choice, and stored only while it does not), so a retried older
 * lesson cannot undo a newer choice. A Partner, category or Transaction that is gone makes its step done.
 *
 * The User's teaching queue (below) runs it right after the write. A lesson
 * that fails or times out waits `retryDelayMs` and is tried again, at most
 * `CATEGORY_LESSON_MAX_ATTEMPTS` times, then kept as `failed` until
 * `CATEGORY_LESSON_FAILED_TTL_MS` has passed. A request's lessons are claimed
 * together right before they run and the claim is refreshed after every step,
 * so only a process that went away leaves a claim that goes stale after
 * `CATEGORY_LESSON_CLAIM_STALE_MS`. The five-minute sweep (`lessons.ts`)
 * resumes those, runs due retries and drops expired failures: the stored-job
 * pattern of the export queue (user-export/processUserExportQueue.ts). Every
 * lesson is safe to run twice. Server-only: the browser's data plane denies
 * the table (selfhost/data-policy.ts), and the account deletion deletes it.
 */
const LESSONS = "categoryLessons";

interface StoredLesson {
  userId: string;
  /** The request that wrote it: lessons of one request are taught together. */
  batchId: string;
  /** Its place in the request, so a request's lessons run in write order. */
  seq: number;
  /** This write's own token: a lesson replaced since it was claimed is not settled by the old run. */
  writeId: string;
  status: "pending" | "running" | "failed";
  attempts: number;
  createdAt: Timestamp;
  notBefore: Timestamp | null;
  claimedAt: Timestamp | null;
  expiresAt?: Timestamp;
  error?: string;
  removal?: {
    kind: "store" | "clear";
    partnerId: string;
    categoryId: string;
    transactionId: string;
    partner: string | null;
    name: string;
    reference: string | null;
  };
  learn?: { partnerId: string; categoryId: string; transactionId: string };
  rematch?: string;
}

function lessonsOf(db: Db, userId: string) {
  return db.collection("users").doc(userId).collection(LESSONS);
}

/** The one lesson of a Transaction and category. */
function lessonRefFor(db: Db, userId: string, transactionId: string, categoryId: string) {
  return lessonsOf(db, userId).doc(`${transactionId}_${categoryId}`);
}

function newLesson(
  userId: string,
  lessons: CategoryLessons,
  writeId: string,
  now: Timestamp,
  what: Pick<StoredLesson, "removal" | "learn" | "rematch">
): StoredLesson {
  return {
    userId,
    batchId: lessons.batchId,
    seq: lessons.stored,
    writeId,
    status: "pending",
    attempts: 0,
    createdAt: now,
    notBefore: null,
    claimedAt: null,
    ...what,
  };
}

/** What a stored removal keeps of the row: the Partner's negative example. */
function removalOf(kind: "store" | "clear", partnerId: string, categoryId: string, transactionId: string, row: Data) {
  return {
    kind,
    partnerId,
    categoryId,
    transactionId,
    partner: (row.partner as string | undefined) || null,
    name: (row.name as string | undefined) || "",
    reference: (row.reference as string | undefined) || null,
  };
}

/**
 * The lessons of one request: each row's lesson is stored with the row, and
 * the request starts teaching once, after its last row, so the rows of a bulk
 * edit teach together (one learning run per Partner and category).
 */
export interface CategoryLessons {
  batchId: string;
  stored: number;
}

export function newCategoryLessons(): CategoryLessons {
  return { batchId: randomUUID(), stored: 0 };
}

/**
 * How a write teaches: by default on its own, right after it; with the
 * request's `lessons` when many rows are written in one request; not at all
 * with `false`, for a row that is going away rather than being corrected.
 */
export interface TeachOptions {
  lessons?: CategoryLessons | false;
}

/**
 * How long one lesson (a Partner's stored removal, one Partner and category
 * pair's learning, one re-match) may take. Learning makes two or three model
 * calls, each without a timeout of its own; one that never answers is given
 * up on here, logged, and left for a retry. The work it started is not
 * cancelled, only no longer waited for, so the lesson is not marked done and
 * its retry can run beside it.
 */
export const CATEGORY_LESSON_TIMEOUT_MS = 90_000;
let lessonTimeoutMs = CATEGORY_LESSON_TIMEOUT_MS;

/** How often a lesson is tried before it is kept as failed. */
export const CATEGORY_LESSON_MAX_ATTEMPTS = 3;
/** How long a lesson that failed waits before its next try. */
export const CATEGORY_LESSON_RETRY_DELAY_MS = 5 * 60_000;
let retryDelayMs = CATEGORY_LESSON_RETRY_DELAY_MS;
/** A claim not refreshed for this long is a process's that went away; another run takes the lesson over. */
export const CATEGORY_LESSON_CLAIM_STALE_MS = 15 * 60_000;
/** How long a failed lesson is kept, to be looked at, before the sweep drops it. */
export const CATEGORY_LESSON_FAILED_TTL_MS = 30 * 24 * 60 * 60_000;

/** For tests: a shorter lesson timeout. No argument restores `CATEGORY_LESSON_TIMEOUT_MS`. */
export function setCategoryLessonTimeoutForTest(ms: number = CATEGORY_LESSON_TIMEOUT_MS): void {
  lessonTimeoutMs = ms;
}

/** For tests: a shorter retry delay. No argument restores `CATEGORY_LESSON_RETRY_DELAY_MS`. */
export function setCategoryLessonRetryDelayForTest(ms: number = CATEGORY_LESSON_RETRY_DELAY_MS): void {
  retryDelayMs = ms;
}

/**
 * Each User's teaching runs, one after the other: learning calls a model and
 * re-matches a Partner's Transactions, so a User's runs do not overlap. One
 * chain per User, dropped when it empties, so nobody waits behind another
 * User's bulk edit or behind a model call that hangs for them.
 */
const teachingByUser = new Map<string, Promise<void>>();
let paused = false;

/** For tests: as if the process went away right after its writes (nothing teaches in it). */
export function __pauseCategoryTeachingForTest(pause: boolean): void {
  paused = pause;
}

/** For tests: as if the process restarted. Returns the dropped runs, settled. */
export function __forgetCategoryTeachingForTest(): Promise<unknown> {
  const dropped = [...teachingByUser.values()];
  teachingByUser.clear();
  return Promise.allSettled(dropped);
}

/**
 * Run the User's stored lessons that are due, after the writes, without
 * holding the caller, as the browser did. A failure or a timeout is logged
 * and left for a retry; the assigns and removes it follows stay done, and the
 * User's next run still runs.
 */
export function teachCategoryLessons(db: Db, userId: string): void {
  if (paused) return;
  const before = teachingByUser.get(userId) ?? Promise.resolve();
  const run: Promise<void> = before
    .catch(() => undefined)
    .then(() => runStoredLessons(db, userId))
    .catch((error) => console.error("[categories] teaching run failed:", error))
    .finally(() => {
      if (teachingByUser.get(userId) === run) teachingByUser.delete(userId);
    });
  teachingByUser.set(userId, run);
}

/**
 * The sweep: failed lessons past their expiry go; every User with a lesson
 * waiting gets a run, and it resolves when those runs have finished. Returns
 * how many Users had one.
 */
export async function resumeCategoryLessons(db: Db): Promise<number> {
  const failed = await db.collectionGroup(LESSONS).where("status", "==", "failed").get();
  const now = Date.now();
  for (const doc of failed.docs) {
    const expiresAt = doc.data().expiresAt as Timestamp | undefined;
    if (!expiresAt || expiresAt.toMillis() <= now) await doc.ref.delete();
  }

  const waiting = await db.collectionGroup(LESSONS).where("status", "in", ["pending", "running"]).get();
  const users = [...new Set(waiting.docs.map((d) => d.data().userId).filter(isDocId))];
  for (const userId of users) teachCategoryLessons(db, userId);
  await Promise.all(users.map((userId) => teachingByUser.get(userId)));
  return users.length;
}

/** One lesson, given up on after the timeout. Never rejects: null when done, else why not. */
async function lesson(label: string, work: () => Promise<unknown>): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), lessonTimeoutMs);
  });
  try {
    const outcome = await Promise.race([work().then(() => "done" as const), timedOut]);
    if (outcome === "timeout") {
      const why = `${label} did not finish within ${lessonTimeoutMs} ms`;
      console.error(`[categories] ${why}: left for a retry`);
      return why;
    }
    return null;
  } catch (error) {
    console.error(`[categories] ${label} failed:`, error);
    return `${label} failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function due(stored: StoredLesson, now: number): boolean {
  if (stored.status === "pending") return !stored.notBefore || stored.notBefore.toMillis() <= now;
  if (stored.status === "running") return !stored.claimedAt || stored.claimedAt.toMillis() <= now - CATEGORY_LESSON_CLAIM_STALE_MS;
  return false;
}

type Claimed = { ref: FirebaseFirestore.DocumentReference; lesson: StoredLesson };

/** The User's due lessons, grouped by the request that wrote them, oldest request first. */
async function dueGroups(db: Db, userId: string): Promise<FirebaseFirestore.QueryDocumentSnapshot[][]> {
  const waiting = await lessonsOf(db, userId).where("status", "in", ["pending", "running"]).get();
  const now = Date.now();
  const groups = new Map<string, FirebaseFirestore.QueryDocumentSnapshot[]>();
  for (const d of waiting.docs) {
    if (!due(d.data() as StoredLesson, now)) continue;
    const batchId = d.data().batchId as string;
    groups.set(batchId, [...(groups.get(batchId) ?? []), d]);
  }
  const oldest = (g: FirebaseFirestore.QueryDocumentSnapshot[]) =>
    Math.min(...g.map((d) => (d.data().createdAt as Timestamp).toMillis()));
  const seq = (d: FirebaseFirestore.QueryDocumentSnapshot) => Number(d.data().seq ?? 0);
  for (const g of groups.values()) g.sort((a, b) => seq(a) - seq(b));
  return [...groups.values()].sort((a, b) => oldest(a) - oldest(b));
}

/** Claim one request's lessons, right before they run, each in a transaction that reads it. */
async function claimGroup(db: Db, group: FirebaseFirestore.QueryDocumentSnapshot[]): Promise<Claimed[]> {
  const claimed: Claimed[] = [];
  for (const candidate of group) {
    const lessonNow = await db.runTransaction(async (t) => {
      const snap = await t.get(candidate.ref);
      if (!snap.exists) return null;
      const stored = snap.data() as StoredLesson;
      if (!due(stored, Date.now())) return null;
      if (stored.attempts >= CATEGORY_LESSON_MAX_ATTEMPTS) {
        // Claimed that often and never settled: the process went away each time.
        t.update(candidate.ref, {
          status: "failed",
          error: stored.error ?? `not finished after ${stored.attempts} attempts`,
          expiresAt: Timestamp.fromMillis(Date.now() + CATEGORY_LESSON_FAILED_TTL_MS),
        });
        return null;
      }
      const attempts = stored.attempts + 1;
      t.update(candidate.ref, { status: "running", attempts, claimedAt: Timestamp.now() });
      return { ...stored, attempts };
    });
    if (lessonNow) claimed.push({ ref: candidate.ref, lesson: lessonNow });
  }
  return claimed;
}

async function runStoredLessons(db: Db, userId: string): Promise<void> {
  // One request at a time: a request's lessons are claimed right before they
  // run, however many there are, so its pairs learn once and no claim waits
  // behind another request's model calls.
  for (const group of await dueGroups(db, userId)) {
    const claimed = await claimGroup(db, group);
    if (claimed.length > 0) await runBatch(db, userId, claimed);
  }
}

/** The claim is still ours and fresh: written after every step, so only a dead process's goes stale. */
async function refreshClaims(db: Db, batch: Claimed[]): Promise<void> {
  try {
    let writes = db.batch();
    let n = 0;
    for (const c of batch) {
      writes.update(c.ref, { claimedAt: Timestamp.now() });
      if (++n >= 400) {
        await writes.commit();
        writes = db.batch();
        n = 0;
      }
    }
    if (n > 0) await writes.commit();
  } catch (error) {
    console.error("[categories] refreshing lesson claims failed:", error);
  }
}

/** The User's own Partner and category, both still there: else a pair has nothing to learn. */
async function pairExists(db: Db, userId: string, partnerId: string, categoryId: string): Promise<boolean> {
  const [p, c] = await db.getAll(db.collection(PARTNERS).doc(partnerId), db.collection(CATEGORIES).doc(categoryId));
  return p.exists && p.data()?.userId === userId && c.exists && c.data()?.userId === userId;
}

/**
 * One request's lessons: the Partner's stored removals in order, each Partner
 * and category pair's learning once however many rows named it, and one
 * re-match for every Transaction that lost its category. Then each lesson is
 * settled: gone when all of it ran, else left for a retry or kept as failed.
 */
async function runBatch(db: Db, userId: string, batch: Claimed[]): Promise<void> {
  const failed = new Map<string, string>();
  const fail = (refs: Claimed[], why: string | null) => {
    if (why) for (const c of refs) if (!failed.has(c.ref.path)) failed.set(c.ref.path, why);
  };

  for (const c of batch) {
    const r = c.lesson.removal;
    if (!r) continue;
    fail(
      [c],
      await lesson("partner category removal", async () => {
        // Checked against the row now, not when the lesson was written: a newer
        // choice for this Transaction wins over an older lesson's retry.
        const row = await db.collection(TRANSACTIONS).doc(r.transactionId).get();
        if (!row.exists || row.data()?.userId !== userId) return;
        // The User's own choice of this category is on the row: a removal no
        // longer holds. Matching putting it back by itself does not count.
        const matchedBy = row.data()?.noReceiptCategoryMatchedBy;
        const usersChoice =
          row.data()?.noReceiptCategoryId === r.categoryId && (matchedBy === "manual" || matchedBy === "suggestion");
        if (r.kind === "store" && !usersChoice) {
          await storePartnerCategoryRemoval(db, userId, r.partnerId, r.categoryId, r.transactionId, r);
        } else if (r.kind === "clear" && usersChoice) {
          await clearPartnerCategoryRemoval(db, userId, r.partnerId, r.categoryId, r.transactionId);
        }
      })
    );
  }
  await refreshClaims(db, batch);

  const pairs = new Map<string, { pair: NonNullable<StoredLesson["learn"]>; of: Claimed[] }>();
  for (const c of batch) {
    const pair = c.lesson.learn;
    if (!pair) continue;
    const key = `${pair.partnerId}|${pair.categoryId}`;
    pairs.set(key, { pair, of: [...(pairs.get(key)?.of ?? []), c] });
  }
  for (const { pair, of } of pairs.values()) {
    fail(
      of,
      await lesson("partner category learning", async () => {
        if (!(await pairExists(db, userId, pair.partnerId, pair.categoryId))) return;
        await learnPartnerCategory(userId, pair.partnerId, pair.categoryId, pair.transactionId);
      })
    );
    await refreshClaims(db, batch);
  }

  const rematch = batch.filter((c) => isDocId(c.lesson.rematch));
  if (rematch.length > 0) {
    const ids = [...new Set(rematch.map((c) => c.lesson.rematch as string))];
    fail(rematch, await lesson("category re-matching", () => rematchTransactions(userId, ids)));
  }

  for (const c of batch) {
    const why = failed.get(c.ref.path);
    try {
      await db.runTransaction(async (t) => {
        const snap = await t.get(c.ref);
        // Gone, or replaced by a newer write since it was claimed: that one is its own lesson.
        if (!snap.exists || snap.data()?.writeId !== c.lesson.writeId) return;
        if (!why) t.delete(c.ref);
        else if (c.lesson.attempts >= CATEGORY_LESSON_MAX_ATTEMPTS) {
          t.update(c.ref, { status: "failed", error: why, expiresAt: Timestamp.fromMillis(Date.now() + CATEGORY_LESSON_FAILED_TTL_MS) });
        } else {
          t.update(c.ref, { status: "pending", error: why, claimedAt: null, notBefore: Timestamp.fromMillis(Date.now() + retryDelayMs) });
        }
      });
    } catch (error) {
      console.error("[categories] settling a lesson failed:", error);
    }
  }
}

/** Resolves once every teaching run queued so far, for every User, has finished (tests, one-off scripts). */
export async function whenCategoryTeachingSettles(): Promise<void> {
  while (teachingByUser.size > 0) await Promise.all([...teachingByUser.values()]);
}

function lessonsFor(options: TeachOptions): { lessons: CategoryLessons | null; own: boolean } {
  if (options.lessons === false) return { lessons: null, own: false };
  return options.lessons ? { lessons: options.lessons, own: false } : { lessons: newCategoryLessons(), own: true };
}

// Loaded when used: both modules import this one.
async function learnPartnerCategory(userId: string, partnerId: string, categoryId: string, transactionId: string) {
  const { learnPartnerCategoryPatternsFor } = await import("../matching/learnPartnerCategoryPatterns");
  await learnPartnerCategoryPatternsFor(userId, { partnerId, categoryId, transactionId });
}

async function rematchTransactions(userId: string, transactionIds: string[]) {
  const { matchCategoriesForUser } = await import("../matching/matchCategories");
  await matchCategoriesForUser(userId, transactionIds, false);
}

interface PartnerCategoryRemoval {
  transactionId: string;
  categoryId: string;
  removedAt: Timestamp;
  partner: string | null;
  name: string;
  reference: string | null;
}

/**
 * Store a category removal on the User's own Partner: a negative example for
 * its category rules. One transaction on the Partner, so removals of several
 * of its Transactions all land. A Global Partner learns nothing here.
 */
async function storePartnerCategoryRemoval(
  db: Db,
  userId: string,
  partnerId: string,
  categoryId: string,
  transactionId: string,
  tx: Data
): Promise<void> {
  const ref = db.collection(PARTNERS).doc(partnerId);
  await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || snap.data()?.userId !== userId) return;
    const existing: PartnerCategoryRemoval[] = snap.data()?.categoryManualRemovals || [];
    if (existing.some((r) => r.transactionId === transactionId && r.categoryId === categoryId)) return;

    const removal: PartnerCategoryRemoval = {
      transactionId,
      categoryId,
      removedAt: Timestamp.now(),
      partner: (tx.partner as string | undefined) || null,
      name: (tx.name as string | undefined) || "",
      reference: (tx.reference as string | undefined) || null,
    };
    // At most 50 per category, the newest kept.
    const others = existing.filter((r) => r.categoryId !== categoryId);
    const same = existing.filter((r) => r.categoryId === categoryId).slice(-49);
    t.update(ref, { categoryManualRemovals: [...others, ...same, removal], updatedAt: Timestamp.now() });
  });
}

/** The User put the Transaction back in the category: the Partner's stored removal goes. */
async function clearPartnerCategoryRemoval(
  db: Db,
  userId: string,
  partnerId: string,
  categoryId: string,
  transactionId: string
): Promise<void> {
  const ref = db.collection(PARTNERS).doc(partnerId);
  await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || snap.data()?.userId !== userId) return;
    const existing: PartnerCategoryRemoval[] = snap.data()?.categoryManualRemovals || [];
    const kept = existing.filter((r) => !(r.transactionId === transactionId && r.categoryId === categoryId));
    if (kept.length !== existing.length) {
      t.update(ref, { categoryManualRemovals: kept, updatedAt: Timestamp.now() });
    }
  });
}

// ============ Seed ============

const ACTIVE_USER_IMPORT = ["pending", "validating", "wiping", "importing"];

/**
 * Give the User a category for every template they have none for. Safe to call
 * again, and twice at once: a seeded category's id is the User and the
 * template and it is only ever created, so a second run finds it there and
 * leaves it as it is. Nothing is seeded while a data import runs, which brings
 * its own categories.
 */
export async function seedCategories(
  db: Db,
  userId: string
): Promise<{ created: number; skipped: number; importing: boolean }> {
  const importing = await db
    .collection("userImports")
    .where("userId", "==", userId)
    .where("status", "in", ACTIVE_USER_IMPORT)
    .limit(1)
    .get();
  if (!importing.empty) return { created: 0, skipped: 0, importing: true };

  const existing = await db.collection(CATEGORIES).where("userId", "==", userId).where("isActive", "==", true).get();
  const have = new Set(existing.docs.map((d) => d.data().templateId as string));
  const missing = NO_RECEIPT_CATEGORY_TEMPLATES.filter((t) => !have.has(t.id));

  const now = Timestamp.now();
  let created = 0;
  for (const template of missing) {
    const row = {
      userId,
      templateId: template.id,
      name: template.name,
      description: template.description,
      helperText: template.helperText,
      ...(template.vatTreatment ? { vatTreatment: template.vatTreatment } : {}),
      matchedPartnerIds: [],
      learnedPatterns: [],
      transactionCount: 0,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    const seeded = db.collection(CATEGORIES).doc(`${userId}_${template.id}`);
    try {
      await seeded.create(row);
      created++;
    } catch (error) {
      const taken = await seeded.get();
      if (!taken.exists) throw error;
      // Another seed made it just now: done. Taken by a category that is no
      // longer active: that one keeps its row, the new one gets its own.
      if (taken.data()?.isActive !== true) {
        await db.collection(CATEGORIES).doc().create(row);
        created++;
      }
    }
  }
  return { created, skipped: NO_RECEIPT_CATEGORY_TEMPLATES.length - created, importing: false };
}

// ============ Assign ============

export type NoReceiptCategoryMatchedBy = "manual" | "suggestion" | "auto";

export interface AssignNoReceiptCategoryParams {
  transactionId: string;
  categoryId: string;
  matchedBy: NoReceiptCategoryMatchedBy;
  /**
   * Server-side callers only. Left out, it is read from the row: an accepted
   * suggestion's stored confidence, an automatic category's on its confirmation,
   * 100 for a new pick. A callable never passes one from its request (#838).
   */
  confidence?: number | null;
  /** Who assigned it, for the activity log (#752). Defaults from `matchedBy`; MCP and the agent pass `ai`. */
  actor?: ActivityActor;
}

export interface AssignNoReceiptCategoryResult {
  transactionId: string;
  categoryId: string;
  categoryName: string;
  categoryTemplateId: string | null;
  partnerAdded: boolean;
}

/** A money-in-only category (#883) refuses a Transaction that is not money in. */
function assertCategoryFitsAmount(category: Data, transaction: Data): void {
  if (templateFitsAmount(category.templateId, transaction.amount)) return;
  throw new HttpsError(
    "failed-precondition",
    `Category "${category.name ?? category.templateId}" is for money in only`
  );
}

function isDocId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && !id.includes("/");
}

/**
 * The category a Transaction leaves, read inside the write's transaction: its
 * reference when it is the User's, so its count can go down; null when it is
 * gone or not theirs, which has no count to lower.
 */
async function categoryLeft(
  db: Db,
  userId: string,
  t: FirebaseFirestore.Transaction,
  categoryId: unknown
): Promise<FirebaseFirestore.DocumentReference | null> {
  if (!isDocId(categoryId)) return null;
  const snap = await t.get(db.collection(CATEGORIES).doc(categoryId));
  return snap.exists && snap.data()?.userId === userId ? snap.ref : null;
}

/**
 * The confidence an assign stores when its caller gives none (every callable):
 * what the row itself says. An accepted suggestion keeps the suggestion's
 * confidence; confirming the category the row already has keeps the one it
 * had; anything else is null, which a pick stores as 100.
 */
function confidenceFromRow(
  row: Data,
  categoryId: string,
  matchedBy: NoReceiptCategoryMatchedBy,
  alreadyThisCategory: boolean
): number | null {
  if (matchedBy === "suggestion") {
    const suggestions = Array.isArray(row.categorySuggestions) ? (row.categorySuggestions as Array<Data>) : [];
    const suggested = suggestions.find((s) => s?.categoryId === categoryId)?.confidence;
    return typeof suggested === "number" ? suggested : null;
  }
  if (alreadyThisCategory && typeof row.noReceiptCategoryConfidence === "number") return row.noReceiptCategoryConfidence;
  return null;
}

/**
 * Assign a category: marks the Transaction complete with it, moves the count
 * (off the category it had, onto this one), and, when the Transaction has a
 * Partner and the assignment is confirmed (manual or auto, not a bare
 * suggestion), adds that Partner to the category's matchedPartnerIds so later
 * Transactions from it apply above the threshold. A category whose template
 * requires confirmation (#883) learns no Partner and no pattern from it.
 *
 * The Transaction and the counts are written in one transaction that reads
 * the Transaction itself, so the count moves only when the category on the
 * row actually changes: assigning the same category twice, one after the
 * other or at once, counts it once.
 *
 * A recorded removal of this Transaction from the category is taken back, on
 * the category and on the Partner, and a manual or accepted assignment re-runs
 * the Partner's category learning (see `TeachOptions`).
 */
export async function assignNoReceiptCategoryToTransaction(
  db: Db,
  userId: string,
  params: AssignNoReceiptCategoryParams,
  options: TeachOptions = {}
): Promise<AssignNoReceiptCategoryResult> {
  const { transactionId, categoryId, matchedBy, confidence, actor } = params;

  const txRef = db.collection(TRANSACTIONS).doc(transactionId);
  const categoryRef = db.collection(CATEGORIES).doc(categoryId);
  const notFound = {
    transaction: `Transaction ${transactionId} not found or access denied`,
    category: `Category ${categoryId} not found or access denied`,
  };

  // The Closed stretch check reads the User's settings, so it runs on the row
  // as read here; the write below reads the row again.
  const [txBefore, categoryBefore] = await Promise.all([txRef.get(), categoryRef.get()]);
  if (!txBefore.exists || txBefore.data()?.userId !== userId) throw new Error(notFound.transaction);
  await assertTransactionEditable(db, userId, txBefore.data()!);
  if (!categoryBefore.exists || categoryBefore.data()?.userId !== userId) throw new Error(notFound.category);
  assertCategoryFitsAmount(categoryBefore.data()!, txBefore.data()!);

  const { lessons, own } = lessonsFor(options);
  // The Transaction and category's one lesson; a retried callback writes the same one.
  const lessonRef = lessons ? lessonRefFor(db, userId, transactionId, categoryId) : null;
  const writeId = randomUUID();

  const written = await db.runTransaction(async (t) => {
    const [txSnap, categorySnap] = await t.getAll(txRef, categoryRef);
    if (!txSnap.exists || txSnap.data()?.userId !== userId) throw new Error(notFound.transaction);
    if (!categorySnap.exists || categorySnap.data()?.userId !== userId) throw new Error(notFound.category);
    const txData = txSnap.data()!;
    const categoryData = categorySnap.data()!;
    assertCategoryFitsAmount(categoryData, txData);

    // Confirming the category the Transaction already has (the check mark on
    // an automatic one) re-assigns it as the User's own; it is not one more
    // Transaction in the category.
    const alreadyThisCategory = txData.noReceiptCategoryId === categoryId;
    const left = alreadyThisCategory ? null : await categoryLeft(db, userId, t, txData.noReceiptCategoryId);
    const shown = confidence !== undefined ? confidence : confidenceFromRow(txData, categoryId, matchedBy, alreadyThisCategory);

    const now = Timestamp.now();
    t.update(txRef, {
      noReceiptCategoryId: categoryId,
      noReceiptCategoryTemplateId: categoryData.templateId ?? null,
      noReceiptCategoryMatchedBy: matchedBy,
      noReceiptCategoryConfidence: shown ?? (matchedBy === "manual" ? 100 : null),
      isComplete: true,
      updatedAt: now,
      ...logActivity(activityEntry({
        type: "category_assigned",
        actor: actor ?? (matchedBy === "auto" ? "auto" : matchedBy === "suggestion" ? "suggestion" : "manual"),
        categoryName: (categoryData.name as string | undefined) ?? categoryId,
        confidence: shown ?? null,
        summary: `Category "${categoryData.name ?? categoryId}" assigned`,
      }, now)),
    });

    const partnerId: string | undefined = txData.partnerId;
    const existingMatchedPartnerIds: string[] = categoryData.matchedPartnerIds || [];
    // A category the User confirms each time (#883) learns nothing from it.
    const learns = !templateRequiresConfirmation(categoryData.templateId);
    const partnerAdded =
      learns &&
      !!partnerId &&
      (matchedBy === "manual" || matchedBy === "auto") &&
      !existingMatchedPartnerIds.includes(partnerId);

    const categoryUpdate: Data = {
      ...(alreadyThisCategory ? {} : { transactionCount: FieldValue.increment(1) }),
      updatedAt: now,
    };
    if (partnerAdded) categoryUpdate.matchedPartnerIds = FieldValue.arrayUnion(partnerId);
    const removals: Array<{ transactionId?: string }> = categoryData.manualRemovals || [];
    if (removals.some((r) => r.transactionId === transactionId)) {
      categoryUpdate.manualRemovals = removals.filter((r) => r.transactionId !== transactionId);
    }
    t.update(categoryRef, categoryUpdate);
    if (left) t.update(left, { transactionCount: FieldValue.increment(-1), updatedAt: now });

    // What the User's own choice teaches, stored with it (see `TeachOptions`).
    const teaches = !!lessonRef && !!lessons && !!partnerId && (matchedBy === "manual" || matchedBy === "suggestion");
    if (teaches) {
      t.set(lessonRef!, newLesson(userId, lessons!, writeId, now, {
        removal: removalOf("clear", partnerId!, categoryId, transactionId, txData),
        ...(learns ? { learn: { partnerId: partnerId!, categoryId, transactionId } } : {}),
      }));
    }

    return {
      partnerAdded,
      categoryName: categoryData.name as string,
      categoryTemplateId: (categoryData.templateId as string | undefined) ?? null,
      teaches,
    };
  });

  if (lessons && written.teaches) lessons.stored++;
  if (lessons && own && lessons.stored > 0) teachCategoryLessons(db, userId);

  return {
    transactionId,
    categoryId,
    categoryName: written.categoryName,
    categoryTemplateId: written.categoryTemplateId,
    partnerAdded: written.partnerAdded,
  };
}

// ============ Receipt Lost ============

/** The caller's own Transaction, editable (not in the Closed stretch), as read now. */
async function ownTransaction(db: Db, userId: string, transactionId: unknown) {
  if (!isDocId(transactionId)) {
    throw new HttpsError("invalid-argument", "transactionId is required");
  }
  const ref = db.collection(TRANSACTIONS).doc(transactionId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.userId !== userId) {
    throw new HttpsError("not-found", `Transaction ${transactionId} not found or access denied`);
  }
  await assertTransactionEditable(db, userId, snap.data()!);
  return { ref, data: snap.data()! };
}

async function receiptLostCategory(db: Db, userId: string) {
  const find = () =>
    db
      .collection(CATEGORIES)
      .where("userId", "==", userId)
      .where("templateId", "==", "receipt-lost")
      .where("isActive", "==", true)
      .limit(1)
      .get();
  let found = await find();
  if (found.empty) {
    await seedCategories(db, userId);
    found = await find();
  }
  if (found.empty) throw new HttpsError("failed-precondition", "The Receipt Lost category could not be created");
  return found.docs[0];
}

/**
 * Mark a Transaction "receipt lost": the User's Receipt Lost category (seeded
 * if they have none) with its entry. The reason is required. The entry is
 * written here and nowhere else. The count moves only when the category on
 * the row changes, in the transaction that writes the row.
 */
export async function assignReceiptLost(
  db: Db,
  userId: string,
  params: { transactionId: string; reason: string; description?: string; actor?: ActivityActor }
): Promise<void> {
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  if (!reason) throw new HttpsError("invalid-argument", "A reason is required to mark a receipt as lost");
  const description = typeof params.description === "string" ? params.description.trim() : "";

  const tx = await ownTransaction(db, userId, params.transactionId);
  const category = await receiptLostCategory(db, userId);
  const categoryName = (category.data().name as string | undefined) ?? category.id;

  await db.runTransaction(async (t) => {
    const [txSnap, categorySnap] = await t.getAll(tx.ref, category.ref);
    if (!txSnap.exists || txSnap.data()?.userId !== userId) {
      throw new HttpsError("not-found", `Transaction ${params.transactionId} not found or access denied`);
    }
    if (!categorySnap.exists || categorySnap.data()?.userId !== userId) {
      throw new HttpsError("failed-precondition", "The Receipt Lost category is gone");
    }
    const alreadyThisCategory = txSnap.data()!.noReceiptCategoryId === category.id;
    const left = alreadyThisCategory ? null : await categoryLeft(db, userId, t, txSnap.data()!.noReceiptCategoryId);

    const now = Timestamp.now();
    t.update(tx.ref, {
      noReceiptCategoryId: category.id,
      noReceiptCategoryTemplateId: "receipt-lost",
      noReceiptCategoryMatchedBy: "manual",
      noReceiptCategoryConfidence: 100,
      receiptLostEntry: { reason, description, createdAt: now, confirmed: true },
      isComplete: true,
      updatedAt: now,
      ...logActivity(activityEntry({
        type: "category_assigned",
        actor: params.actor ?? "manual",
        categoryName,
        summary: `Category "${categoryName}" assigned: ${reason}`,
      }, now)),
    });
    t.update(category.ref, {
      ...(alreadyThisCategory ? {} : { transactionCount: FieldValue.increment(1) }),
      updatedAt: now,
    });
    if (left) t.update(left, { transactionCount: FieldValue.increment(-1), updatedAt: now });
  });
}

// ============ Remove ============

export interface RemovedNoReceiptCategory {
  removed: boolean;
  categoryId: string | null;
  matchedBy: string | null;
  partnerId: string | null;
  partner: string | null;
  name: string;
  isComplete: boolean;
}

/**
 * Clear a Transaction's category: the fields, the confidence and the Receipt
 * Lost entry, one log line, and the count, in one transaction that reads the
 * row. Nothing assigned is no change, so a second removal counts nothing.
 *
 * What the removal teaches (see `TeachOptions`): an automatic or suggested
 * category the User took off is recorded on the category as a manual removal,
 * so matching does not put it back; the Partner stores the removal and re-runs
 * its category learning; and category matching runs again for the Transaction.
 */
export async function removeNoReceiptCategoryFromTransaction(
  db: Db,
  userId: string,
  transactionId: string,
  actor: ActivityActor,
  options: TeachOptions = {}
): Promise<RemovedNoReceiptCategory> {
  const own = await ownTransaction(db, userId, transactionId);
  const { lessons, own: ownLessons } = lessonsFor(options);
  // The lesson is the Transaction and category's one (named in the transaction,
  // where the category is read); a retried callback writes the same one.
  const writeId = randomUUID();

  const result = await db.runTransaction(async (t) => {
    const txSnap = await t.get(own.ref);
    if (!txSnap.exists || txSnap.data()?.userId !== userId) {
      throw new HttpsError("not-found", `Transaction ${transactionId} not found or access denied`);
    }
    const tx = txSnap.data()!;
    const categoryId: string | null = isDocId(tx.noReceiptCategoryId) ? tx.noReceiptCategoryId : null;
    const hasFiles = Array.isArray(tx.fileIds) && tx.fileIds.length > 0;
    const said = {
      categoryId,
      matchedBy: (tx.noReceiptCategoryMatchedBy as string | undefined) ?? null,
      partnerId: (tx.partnerId as string | undefined) ?? null,
      partner: (tx.partner as string | undefined) ?? null,
      name: (tx.name as string | undefined) ?? "",
    };
    if (!categoryId) return { removed: false, ...said, isComplete: !!tx.isComplete };

    const categoryRef = db.collection(CATEGORIES).doc(categoryId);
    const category = await t.get(categoryRef);
    const categoryName = (category.data()?.name as string | undefined) ?? categoryId;
    const wasRecommended = said.matchedBy === "auto" || said.matchedBy === "suggestion";
    const now = Timestamp.now();
    t.update(own.ref, {
      noReceiptCategoryId: null,
      noReceiptCategoryTemplateId: null,
      noReceiptCategoryMatchedBy: null,
      noReceiptCategoryConfidence: null,
      receiptLostEntry: null,
      isComplete: hasFiles,
      updatedAt: now,
      ...logActivity(activityEntry({
        type: "category_removed",
        actor,
        categoryName,
        summary: actor === "ai" ? `Category "${categoryName}" removed by the assistant` : `Category "${categoryName}" removed`,
      }, now)),
    });
    if (category.exists && category.data()?.userId === userId) {
      const removals: Array<{ transactionId?: string }> = category.data()?.manualRemovals || [];
      const record = !!lessons && wasRecommended && !removals.some((r) => r.transactionId === transactionId);
      t.update(categoryRef, {
        transactionCount: FieldValue.increment(-1),
        updatedAt: now,
        ...(record
          ? { manualRemovals: FieldValue.arrayUnion({ transactionId, removedAt: now, partner: said.partner, name: said.name }) }
          : {}),
      });
    }
    // What the removal teaches, stored with it.
    if (lessons) {
      const taught = said.matchedBy === "auto" || said.matchedBy === "suggestion" || said.matchedBy === "manual";
      const partnerLesson = said.partnerId && taught ? said.partnerId : null;
      const learns = !templateRequiresConfirmation(category.data()?.templateId);
      t.set(lessonRefFor(db, userId, transactionId, categoryId), newLesson(userId, lessons, writeId, now, {
        ...(partnerLesson
          ? {
              removal: removalOf("store", partnerLesson, categoryId, transactionId, tx),
              ...(learns ? { learn: { partnerId: partnerLesson, categoryId, transactionId } } : {}),
            }
          : {}),
        rematch: transactionId,
      }));
    }
    return { removed: true, ...said, isComplete: hasFiles };
  });

  if (lessons && result.removed) lessons.stored++;
  if (lessons && ownLessons && lessons.stored > 0) teachCategoryLessons(db, userId);
  return result;
}

// ============ Many rows at once ============

export interface SetCategoryForTransactionsResult {
  success: number;
  failed: number;
  errors: Array<{ id: string; error: string }>;
}

/**
 * Assign one category to many Transactions, or remove each one's (`categoryId`
 * null): the screens' bulk callable (`manual`) and the assistant's bulk tool
 * (`ai`, MCP and the chat agent through runTool). The actor is the caller's
 * surface, never the request's (#838). Each row goes through the single assign
 * or remove, so it counts as one does, and a row that fails says why.
 *
 * What the rows teach is collected and taught once after all of them are
 * written: one learning run per Partner and category, not one per row.
 */
export async function setNoReceiptCategoryForTransactions(
  db: Db,
  userId: string,
  request: { ids: unknown; categoryId: unknown },
  actor: "manual" | "ai"
): Promise<SetCategoryForTransactionsResult> {
  const { categoryId } = request;
  if (!Array.isArray(request.ids) || request.ids.length === 0) {
    throw new HttpsError("invalid-argument", "Transaction IDs array is required");
  }
  if (request.ids.length > 1000) {
    throw new HttpsError("invalid-argument", "Cannot update more than 1000 transactions at once");
  }
  if (categoryId !== null && !isDocId(categoryId)) {
    throw new HttpsError("invalid-argument", "categoryId must be a category id, or null to remove");
  }
  if (categoryId !== null) {
    // Every row gets the same category: checked once, and not usable answers like not found.
    const category = await db.collection(CATEGORIES).doc(categoryId).get();
    if (!category.exists || category.data()?.userId !== userId) {
      throw new HttpsError("not-found", "No-receipt category not found");
    }
  }
  // A row named twice is one row.
  const ids = [...new Set(request.ids as unknown[])];

  const lessons = newCategoryLessons();
  const result: SetCategoryForTransactionsResult = { success: 0, failed: 0, errors: [] };
  for (const id of ids) {
    try {
      if (!isDocId(id)) throw new Error("Not found");
      if (categoryId === null) {
        await removeNoReceiptCategoryFromTransaction(db, userId, id, actor, { lessons });
      } else {
        await assignNoReceiptCategoryToTransaction(
          db,
          userId,
          { transactionId: id, categoryId, matchedBy: "manual", actor },
          { lessons }
        );
      }
      result.success++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A row that is not the caller's reads like one that does not exist.
      const notTheirs = message.includes("not found or access denied");
      result.failed++;
      result.errors.push({ id: String(id), error: notTheirs ? "Not found" : message });
    }
  }
  if (lessons.stored > 0) teachCategoryLessons(db, userId);
  return result;
}

// ============ Automatic matching ============

/**
 * What automatic category matching stores. Every caller (the matching callable
 * and its chain, the Transaction and category triggers) hands each
 * Transaction's matches to `write` and ends with `flush`: suggestions on the
 * Transaction, and above the threshold the assignment itself with its log
 * line, the category's count and the Partner linked to the category.
 *
 * An assignment is its own transaction that reads the Transaction: it
 * happens, and counts, only while the row still has no category and no File,
 * and the category (read just before) is the User's. So a Transaction matched
 * twice, or assigned by someone else since the caller read it, is counted
 * once. The category is only written in it, its count as an atomic increment,
 * so assigns to one category at once do not conflict on it (#848). A category
 * deleted meanwhile fails the update and leaves the row as it was.
 * Suggestions alone are batched.
 *
 * `categories` is the caller's loaded list; a linked Partner is added to it,
 * so the next Transaction in the same run sees the link.
 */
export function categoryMatchWriter(db: Db, categories: CategoryData[], via: string) {
  let batch = db.batch();
  let writes = 0;

  const flush = async (): Promise<void> => {
    if (writes > 0) await batch.commit();
    batch = db.batch();
    writes = 0;
  };

  const suggestionsOf = (matches: CategorySuggestion[]) =>
    matches.map((m) => ({
      categoryId: m.categoryId,
      templateId: m.templateId,
      confidence: m.confidence,
      source: m.source,
    }));

  return {
    /**
     * Store one Transaction's matches. No match writes nothing, unless
     * `clearStale` asks for the stored suggestions to be emptied.
     */
    async write(
      ref: FirebaseFirestore.DocumentReference,
      before: Data,
      matches: CategorySuggestion[],
      options: { clearStale?: boolean } = {}
    ): Promise<"assigned" | "suggested" | "none"> {
      if (matches.length === 0) {
        if (options.clearStale) {
          batch.update(ref, { categorySuggestions: [], updatedAt: FieldValue.serverTimestamp() });
          if (++writes >= 400) await flush();
        }
        return "none";
      }
      const top = matches[0];

      if (!shouldAutoApplyCategory(top.confidence, top.templateId)) {
        const updates: Data = { categorySuggestions: suggestionsOf(matches), updatedAt: FieldValue.serverTimestamp() };
        const logged = categoryMatchActivity(before, updates, categories, via);
        if (logged) updates.automationHistory = FieldValue.arrayUnion(logged);
        batch.update(ref, updates);
        if (++writes >= 400) await flush();
        return "suggested";
      }

      const categoryRef = db.collection(CATEGORIES).doc(top.categoryId);
      // The category is read here, not in the transaction (#848): every row
      // matched to it moves its count, so a transaction that read it would
      // conflict with each other row's commit, and on Postgres most rows of an
      // import gave up after the retries and stayed unassigned. In the
      // transaction the category is only written: an atomic increment under
      // the commit's lock, which does not conflict. The row is read there, so
      // it is still assigned, and counted, once.
      const categoryBefore = await categoryRef.get();
      if (!categoryBefore.exists) return "none";
      const known: string[] = categoryBefore.data()?.matchedPartnerIds || [];
      let linkedPartner: string | null | undefined;
      try {
        linkedPartner = await db.runTransaction(async (t) => {
          const txSnap = await t.get(ref);
          if (!txSnap.exists) return undefined;
          const tx = txSnap.data()!;
          // Assigned, or given a File, since the caller read it: it is not automation's to change.
          if (tx.noReceiptCategoryId || (Array.isArray(tx.fileIds) && tx.fileIds.length > 0)) return undefined;
          if (categoryBefore.data()?.userId !== tx.userId) return undefined;

          const updates: Data = {
            categorySuggestions: suggestionsOf(matches),
            noReceiptCategoryId: top.categoryId,
            noReceiptCategoryTemplateId: top.templateId,
            noReceiptCategoryConfidence: top.confidence,
            noReceiptCategoryMatchedBy: "auto",
            isComplete: true,
            updatedAt: FieldValue.serverTimestamp(),
          };
          const logged = categoryMatchActivity(tx, updates, categories, via);
          if (logged) updates.automationHistory = FieldValue.arrayUnion(logged);
          t.update(ref, updates);

          const partnerId = typeof tx.partnerId === "string" && tx.partnerId ? tx.partnerId : null;
          // arrayUnion: linking the same Partner twice links it once.
          const link = partnerId && !known.includes(partnerId) ? partnerId : null;
          t.update(categoryRef, {
            transactionCount: FieldValue.increment(1),
            ...(link ? { matchedPartnerIds: FieldValue.arrayUnion(link) } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return partnerId;
        });
      } catch (error) {
        // The category went away since it was read: the update found nothing,
        // and the whole transaction, row included, was not written.
        if (!(await categoryRef.get()).exists) return "none";
        throw error;
      }
      if (linkedPartner === undefined) return "none";

      const category = categories.find((c) => c.id === top.categoryId);
      if (linkedPartner && category && !category.matchedPartnerIds.includes(linkedPartner)) {
        category.matchedPartnerIds.push(linkedPartner);
      }
      return "assigned";
    },
    flush,
  };
}

/**
 * Take an automatic category off Transactions a learned rule no longer covers.
 * The caller decides which; this writes the fields, the log line and the
 * count, each Transaction in its own transaction that reads it: a row the User
 * confirmed or changed since is left alone, and a category that is gone or not
 * the User's has no count to lower.
 */
export async function unassignAutomaticCategory(
  db: Db,
  docs: FirebaseFirestore.QueryDocumentSnapshot[],
  summary: string
): Promise<number> {
  let unassigned = 0;
  for (const doc of docs) {
    const expected = doc.data().noReceiptCategoryId;
    if (!isDocId(expected)) continue;
    const categoryRef = db.collection(CATEGORIES).doc(expected);
    const done = await db.runTransaction(async (t) => {
      const [txSnap, categorySnap] = await t.getAll(doc.ref, categoryRef);
      if (!txSnap.exists) return false;
      const tx = txSnap.data()!;
      const matchedBy = tx.noReceiptCategoryMatchedBy;
      if (tx.noReceiptCategoryId !== expected || (matchedBy && matchedBy !== "auto")) return false;
      t.update(doc.ref, {
        noReceiptCategoryId: null,
        noReceiptCategoryTemplateId: null,
        noReceiptCategoryMatchedBy: null,
        noReceiptCategoryConfidence: null,
        isComplete: Array.isArray(tx.fileIds) && tx.fileIds.length > 0,
        updatedAt: FieldValue.serverTimestamp(),
        ...logActivity(activityEntry({
          type: "category_removed",
          actor: "auto",
          categoryName: (tx.noReceiptCategoryTemplateId as string | undefined) ?? null,
          summary,
        })),
      });
      if (categorySnap.exists && categorySnap.data()?.userId === tx.userId) {
        t.update(categoryRef, { transactionCount: FieldValue.increment(-1), updatedAt: FieldValue.serverTimestamp() });
      }
      return true;
    });
    if (done) unassigned++;
  }
  return unassigned;
}

/**
 * Transactions that are about to be deleted leave their categories' counts
 * (#799, #810): the count updates join the caller's batch, so the rows and the
 * counts that held them go together. A category that is gone, or not this
 * User's, has no count to lower.
 */
export async function uncountDeletedTransactions(
  db: Db,
  userId: string,
  batch: FirebaseFirestore.WriteBatch,
  rows: Data[]
): Promise<void> {
  const held = new Map<string, number>();
  for (const row of rows) {
    const id = row.noReceiptCategoryId;
    if (typeof id === "string" && id && !id.includes("/")) held.set(id, (held.get(id) ?? 0) + 1);
  }
  if (held.size === 0) return;
  const snaps = await db.getAll(...[...held.keys()].map((id) => db.collection(CATEGORIES).doc(id)));
  for (const snap of snaps) {
    if (!snap.exists || snap.data()?.userId !== userId) continue;
    batch.update(snap.ref, {
      transactionCount: FieldValue.increment(-held.get(snap.id)!),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
}

// ============ A category's own fields ============

/** Stop a Partner's Transactions from going to a category by themselves. */
export async function removePartnerFromCategory(db: Db, userId: string, categoryId: unknown, partnerId: unknown): Promise<void> {
  if (typeof categoryId !== "string" || !categoryId || categoryId.includes("/")) {
    throw new HttpsError("invalid-argument", "categoryId is required");
  }
  if (typeof partnerId !== "string" || !partnerId) {
    throw new HttpsError("invalid-argument", "partnerId is required");
  }
  const ref = db.collection(CATEGORIES).doc(categoryId);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.userId !== userId) {
    throw new HttpsError("not-found", `Category ${categoryId} not found or access denied`);
  }
  await ref.update({ matchedPartnerIds: FieldValue.arrayRemove(partnerId), updatedAt: Timestamp.now() });
}

// ============ Repair: orphaned references and counts ============

/**
 * Re-point every Transaction whose category no longer exists: to the User's
 * category for its template where `targets` names one, else clear it. A
 * Transaction in the Closed stretch keeps its reference.
 */
export async function migrateNoReceiptCategoryRefs(
  db: Db,
  userId: string,
  targets: Record<string, string>
): Promise<{ migrated: number; cleared: number; keptClosed: number }> {
  const categories = await db.collection(CATEGORIES).where("userId", "==", userId).get();
  const own = new Set(categories.docs.map((d) => d.id));
  const { settings } = await fiscalYearsGuard(db, userId);
  const rows = await db.collection(TRANSACTIONS).where("userId", "==", userId).where("noReceiptCategoryId", "!=", null).get();

  let migrated = 0;
  let cleared = 0;
  let keptClosed = 0;
  let batch = db.batch();
  let pending = 0;
  for (const row of rows.docs) {
    const data = row.data();
    if (own.has(data.noReceiptCategoryId)) continue;
    const date = toDateSafe(data.date);
    if (settings.closedThrough !== null && date && stretchOf(settings, date) === "closed") {
      keptClosed++;
      continue;
    }
    const target = targets[data.noReceiptCategoryTemplateId as string];
    const now = Timestamp.now();
    if (target && own.has(target)) {
      batch.update(row.ref, { noReceiptCategoryId: target, updatedAt: now });
      migrated++;
    } else {
      const hasFiles = Array.isArray(data.fileIds) && data.fileIds.length > 0;
      batch.update(row.ref, {
        noReceiptCategoryId: null,
        noReceiptCategoryTemplateId: null,
        noReceiptCategoryMatchedBy: null,
        noReceiptCategoryConfidence: null,
        isComplete: hasFiles,
        updatedAt: now,
      });
      cleared++;
    }
    if (++pending >= 450) {
      await batch.commit();
      batch = db.batch();
      pending = 0;
    }
  }
  if (pending > 0) await batch.commit();
  return { migrated, cleared, keptClosed };
}

/** Set each active category's count to the number of its Transactions. Returns how many changed. */
export async function recountCategories(db: Db, userId: string): Promise<number> {
  const categories = await db.collection(CATEGORIES).where("userId", "==", userId).where("isActive", "==", true).get();
  let recalculated = 0;
  for (const category of categories.docs) {
    const rows = await db
      .collection(TRANSACTIONS)
      .where("userId", "==", userId)
      .where("noReceiptCategoryId", "==", category.id)
      .get();
    if (category.data().transactionCount !== rows.size) {
      await category.ref.update({ transactionCount: rows.size, updatedAt: Timestamp.now() });
      recalculated++;
    }
  }
  return recalculated;
}

/**
 * The admin page's repair, for the caller's own data: seed what is missing,
 * re-point Transactions whose category is gone (by template id, then by the
 * template's name for a renamed category), and recount.
 */
export async function retriggerCategories(
  db: Db,
  userId: string
): Promise<{ created: number; migrated: number; recalculated: number }> {
  const { created } = await seedCategories(db, userId);

  const categories = await db.collection(CATEGORIES).where("userId", "==", userId).where("isActive", "==", true).get();
  const byTemplate = new Map(categories.docs.map((d) => [d.data().templateId as string, d.id]));
  const byName = new Map(categories.docs.map((d) => [String(d.data().name ?? "").toLowerCase(), d.id]));
  const targets: Record<string, string> = {};
  for (const template of NO_RECEIPT_CATEGORY_TEMPLATES) {
    const target = byTemplate.get(template.id) ?? byName.get(template.name.toLowerCase());
    if (target) targets[template.id] = target;
  }
  const { migrated } = await migrateNoReceiptCategoryRefs(db, userId, targets);
  const recalculated = await recountCategories(db, userId);
  return { created, migrated, recalculated };
}
