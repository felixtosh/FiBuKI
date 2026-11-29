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

import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { assertTransactionEditable } from "../transactions/writableFields";
import { fiscalYearsGuard, stretchOf } from "../fiscalYears/fiscalYears";
import { HttpsError } from "../utils/createCallable";
import { activityEntry, logActivity, type ActivityActor } from "../utils/activity";
import { toDateSafe } from "../utils/toDateSafe";
import { shouldAutoApplyCategory, type CategoryData, type CategorySuggestion } from "../utils/category-matcher";
import { categoryMatchActivity } from "../matching/categoryActivity";
import { NO_RECEIPT_CATEGORY_TEMPLATES } from "./templates";

type Db = FirebaseFirestore.Firestore;
type Data = Record<string, unknown>;

const CATEGORIES = "noReceiptCategories";
const TRANSACTIONS = "transactions";
const PARTNERS = "partners";

// ============ What an assign or a remove teaches, after the write ============

/**
 * What a run of assigns and removes has to teach, collected while the rows
 * are written and taught once afterwards: a Partner's stored removals in
 * order, each Partner and category pair's learning once however many rows
 * named it, and one re-match for every Transaction that lost its category.
 */
export interface CategoryLessons {
  partnerRemovals: Array<{
    kind: "store" | "clear";
    partnerId: string;
    categoryId: string;
    transactionId: string;
    tx: Data;
  }>;
  learn: Map<string, { partnerId: string; categoryId: string; transactionId: string }>;
  rematch: Set<string>;
}

export function newCategoryLessons(): CategoryLessons {
  return { partnerRemovals: [], learn: new Map(), rematch: new Set() };
}

/**
 * How a write teaches: by default on its own, right after it; into the
 * caller's `lessons` when many rows are written in one request; not at all
 * with `false`, for a row that is going away rather than being corrected.
 */
export interface TeachOptions {
  lessons?: CategoryLessons | false;
}

/**
 * How long one lesson (a Partner's stored removal, one Partner and category
 * pair's learning, one re-match) may take. Learning makes two or three model
 * calls, each without a timeout of its own; one that never answers is given
 * up on here, logged, and the next lesson runs. The work it started is not
 * cancelled, only no longer waited for.
 */
export const CATEGORY_LESSON_TIMEOUT_MS = 90_000;
let lessonTimeoutMs = CATEGORY_LESSON_TIMEOUT_MS;

/** For tests: a shorter lesson timeout. No argument restores `CATEGORY_LESSON_TIMEOUT_MS`. */
export function setCategoryLessonTimeoutForTest(ms: number = CATEGORY_LESSON_TIMEOUT_MS): void {
  lessonTimeoutMs = ms;
}

/**
 * Each User's teaching runs, one after the other: learning calls a model and
 * re-matches a Partner's Transactions, so a User's runs do not overlap. One
 * chain per User, dropped when it empties, so nobody waits behind another
 * User's bulk edit or behind a model call that hangs for them.
 */
const teachingByUser = new Map<string, Promise<void>>();

/**
 * Teach what was collected, after the writes, without holding the caller, as
 * the browser did. A failure or a timeout is logged; the assigns and removes
 * it follows stay done, and the User's next run still runs.
 */
export function teachCategoryLessons(db: Db, userId: string, lessons: CategoryLessons): void {
  if (lessons.partnerRemovals.length === 0 && lessons.learn.size === 0 && lessons.rematch.size === 0) return;
  const before = teachingByUser.get(userId) ?? Promise.resolve();
  const run: Promise<void> = before
    .catch(() => undefined)
    .then(() => runLessons(db, userId, lessons))
    .catch((error) => console.error("[categories] teaching run failed:", error))
    .finally(() => {
      if (teachingByUser.get(userId) === run) teachingByUser.delete(userId);
    });
  teachingByUser.set(userId, run);
}

/** One lesson, given up on after the timeout. Never rejects. */
async function lesson(label: string, work: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), lessonTimeoutMs);
  });
  try {
    const outcome = await Promise.race([work().then(() => "done" as const), timedOut]);
    if (outcome === "timeout") {
      console.error(`[categories] ${label} did not finish within ${lessonTimeoutMs} ms: skipped`);
    }
  } catch (error) {
    console.error(`[categories] ${label} failed:`, error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runLessons(db: Db, userId: string, lessons: CategoryLessons): Promise<void> {
  for (const r of lessons.partnerRemovals) {
    await lesson("partner category removal", () =>
      r.kind === "store"
        ? storePartnerCategoryRemoval(db, userId, r.partnerId, r.categoryId, r.transactionId, r.tx)
        : clearPartnerCategoryRemoval(db, userId, r.partnerId, r.categoryId, r.transactionId)
    );
  }
  for (const pair of lessons.learn.values()) {
    await lesson("partner category learning", () =>
      learnPartnerCategory(userId, pair.partnerId, pair.categoryId, pair.transactionId)
    );
  }
  if (lessons.rematch.size > 0) {
    await lesson("category re-matching", () => rematchTransactions(userId, [...lessons.rematch]));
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
 * Transactions from it apply above the threshold.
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

  const written = await db.runTransaction(async (t) => {
    const [txSnap, categorySnap] = await t.getAll(txRef, categoryRef);
    if (!txSnap.exists || txSnap.data()?.userId !== userId) throw new Error(notFound.transaction);
    if (!categorySnap.exists || categorySnap.data()?.userId !== userId) throw new Error(notFound.category);
    const txData = txSnap.data()!;
    const categoryData = categorySnap.data()!;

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
    const partnerAdded =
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

    return {
      partnerId: partnerId ?? null,
      partnerAdded,
      categoryName: categoryData.name as string,
      categoryTemplateId: (categoryData.templateId as string | undefined) ?? null,
      tx: txData,
    };
  });

  const { lessons, own } = lessonsFor(options);
  if (lessons && written.partnerId && (matchedBy === "manual" || matchedBy === "suggestion")) {
    lessons.partnerRemovals.push({ kind: "clear", partnerId: written.partnerId, categoryId, transactionId, tx: written.tx });
    lessons.learn.set(`${written.partnerId}|${categoryId}`, { partnerId: written.partnerId, categoryId, transactionId });
  }
  if (lessons && own) teachCategoryLessons(db, userId, lessons);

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
    if (!categoryId) return { removed: false, ...said, isComplete: !!tx.isComplete, tx };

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
    return { removed: true, ...said, isComplete: hasFiles, tx };
  });

  const { tx, ...said } = result;
  if (lessons && said.removed && said.categoryId) {
    const taught = said.matchedBy === "auto" || said.matchedBy === "suggestion" || said.matchedBy === "manual";
    if (said.partnerId && taught) {
      lessons.partnerRemovals.push({ kind: "store", partnerId: said.partnerId, categoryId: said.categoryId, transactionId, tx });
      lessons.learn.set(`${said.partnerId}|${said.categoryId}`, {
        partnerId: said.partnerId,
        categoryId: said.categoryId,
        transactionId,
      });
    }
    lessons.rematch.add(transactionId);
  }
  if (lessons && ownLessons) teachCategoryLessons(db, userId, lessons);
  return said;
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
  teachCategoryLessons(db, userId, lessons);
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
 * An assignment is its own transaction that reads the Transaction and the
 * category: it happens, and counts, only while the row still has no category
 * and no File and the category is still the User's. So a Transaction matched
 * twice, or assigned by someone else since the caller read it, is counted
 * once. Suggestions alone are batched.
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

      if (!shouldAutoApplyCategory(top.confidence)) {
        const updates: Data = { categorySuggestions: suggestionsOf(matches), updatedAt: FieldValue.serverTimestamp() };
        const logged = categoryMatchActivity(before, updates, categories, via);
        if (logged) updates.automationHistory = FieldValue.arrayUnion(logged);
        batch.update(ref, updates);
        if (++writes >= 400) await flush();
        return "suggested";
      }

      const categoryRef = db.collection(CATEGORIES).doc(top.categoryId);
      const linkedPartner = await db.runTransaction(async (t) => {
        const [txSnap, categorySnap] = await t.getAll(ref, categoryRef);
        if (!txSnap.exists) return undefined;
        const tx = txSnap.data()!;
        // Assigned, or given a File, since the caller read it: it is not automation's to change.
        if (tx.noReceiptCategoryId || (Array.isArray(tx.fileIds) && tx.fileIds.length > 0)) return undefined;
        if (!categorySnap.exists || categorySnap.data()?.userId !== tx.userId) return undefined;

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
        const known: string[] = categorySnap.data()?.matchedPartnerIds || [];
        const link = partnerId && !known.includes(partnerId) ? partnerId : null;
        t.update(categoryRef, {
          transactionCount: FieldValue.increment(1),
          ...(link ? { matchedPartnerIds: FieldValue.arrayUnion(link) } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return partnerId;
      });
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
