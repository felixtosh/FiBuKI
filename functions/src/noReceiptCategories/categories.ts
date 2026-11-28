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
 * Every assign and remove moves the category's `transactionCount`, so the count
 * equals the category's Transactions whichever surface made the change. The
 * browser reads these tables and writes neither.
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

const teaching = new Set<Promise<void>>();

/**
 * Learning calls a model and re-matches the Partner's Transactions, so it runs
 * after the write without holding the caller, as it did from the browser. A
 * failure is logged; the assign or remove it follows stays done.
 */
function teach(label: string, work: () => Promise<unknown>): void {
  const run: Promise<void> = work()
    .then(() => undefined)
    .catch((error) => console.error(`[categories] ${label} failed:`, error))
    .finally(() => teaching.delete(run));
  teaching.add(run);
}

/** Resolves once every teaching run started so far has finished (tests, one-off scripts). */
export async function whenCategoryTeachingSettles(): Promise<void> {
  while (teaching.size > 0) await Promise.all([...teaching]);
}

// Loaded when used: both modules import this one.
async function learnPartnerCategory(userId: string, partnerId: string, categoryId: string, transactionId: string) {
  const { learnPartnerCategoryPatternsFor } = await import("../matching/learnPartnerCategoryPatterns");
  await learnPartnerCategoryPatternsFor(userId, { partnerId, categoryId, transactionId });
}

async function rematchTransaction(userId: string, transactionId: string) {
  const { matchCategoriesForUser } = await import("../matching/matchCategories");
  await matchCategoriesForUser(userId, [transactionId], false);
}

interface PartnerCategoryRemoval {
  transactionId: string;
  categoryId: string;
  removedAt: Timestamp;
  partner: string | null;
  name: string;
  reference: string | null;
}

/** The User's own Partner, or null: a Global Partner learns nothing here. */
async function ownPartner(db: Db, userId: string, partnerId: string) {
  const ref = db.collection(PARTNERS).doc(partnerId);
  const snap = await ref.get();
  return snap.exists && snap.data()?.userId === userId ? { ref, data: snap.data()! } : null;
}

/** Store a category removal on the Partner: a negative example for its category rules. */
async function storePartnerCategoryRemoval(
  db: Db,
  userId: string,
  partnerId: string,
  categoryId: string,
  transactionId: string,
  tx: Data
): Promise<void> {
  const partner = await ownPartner(db, userId, partnerId);
  if (!partner) return;
  const existing: PartnerCategoryRemoval[] = partner.data.categoryManualRemovals || [];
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
  await partner.ref.update({ categoryManualRemovals: [...others, ...same, removal], updatedAt: Timestamp.now() });
}

/** The User put the Transaction back in the category: the Partner's stored removal goes. */
async function clearPartnerCategoryRemoval(
  db: Db,
  userId: string,
  partnerId: string,
  categoryId: string,
  transactionId: string
): Promise<void> {
  const partner = await ownPartner(db, userId, partnerId);
  if (!partner) return;
  const existing: PartnerCategoryRemoval[] = partner.data.categoryManualRemovals || [];
  const kept = existing.filter((r) => !(r.transactionId === transactionId && r.categoryId === categoryId));
  if (kept.length !== existing.length) {
    await partner.ref.update({ categoryManualRemovals: kept, updatedAt: Timestamp.now() });
  }
}

// ============ Seed ============

const ACTIVE_USER_IMPORT = ["pending", "validating", "wiping", "importing"];

/**
 * Give the User a category for every template they have none for. Safe to call
 * again, and twice at once: a seeded category's id is the User and the template,
 * so two runs write the same rows. Nothing is seeded while a data import runs,
 * which brings its own categories.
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
  if (missing.length === 0) return { created: 0, skipped: NO_RECEIPT_CATEGORY_TEMPLATES.length, importing: false };

  const now = Timestamp.now();
  const batch = db.batch();
  for (const template of missing) {
    const seeded = db.collection(CATEGORIES).doc(`${userId}_${template.id}`);
    // Taken only by a category that is no longer active: it keeps its row, the new one gets its own.
    const ref = (await seeded.get()).exists ? db.collection(CATEGORIES).doc() : seeded;
    batch.set(ref, {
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
    });
  }
  await batch.commit();
  return { created: missing.length, skipped: NO_RECEIPT_CATEGORY_TEMPLATES.length - missing.length, importing: false };
}

// ============ Assign ============

export type NoReceiptCategoryMatchedBy = "manual" | "suggestion" | "auto";

export interface AssignNoReceiptCategoryParams {
  transactionId: string;
  categoryId: string;
  matchedBy: NoReceiptCategoryMatchedBy;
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

/** The count update for the category a Transaction leaves, when it is the User's. */
async function leaveCategory(db: Db, userId: string, batch: FirebaseFirestore.WriteBatch, categoryId: unknown, now: Timestamp) {
  if (typeof categoryId !== "string" || !categoryId) return;
  const ref = db.collection(CATEGORIES).doc(categoryId);
  const snap = await ref.get();
  if (snap.exists && snap.data()?.userId === userId) {
    batch.update(ref, { transactionCount: FieldValue.increment(-1), updatedAt: now });
  }
}

/**
 * Assign a category: marks the Transaction complete with it, moves the count
 * (off the category it had, onto this one), and, when the Transaction has a
 * Partner and the assignment is confirmed (manual or auto, not a bare
 * suggestion), adds that Partner to the category's matchedPartnerIds so later
 * Transactions from it apply above the threshold.
 *
 * A recorded removal of this Transaction from the category is taken back, on
 * the category and on the Partner, and a manual or accepted assignment re-runs
 * the Partner's category learning.
 */
export async function assignNoReceiptCategoryToTransaction(
  db: Db,
  userId: string,
  params: AssignNoReceiptCategoryParams
): Promise<AssignNoReceiptCategoryResult> {
  const { transactionId, categoryId, matchedBy, confidence, actor } = params;

  const txRef = db.collection(TRANSACTIONS).doc(transactionId);
  const categoryRef = db.collection(CATEGORIES).doc(categoryId);

  const [txSnap, categorySnap] = await Promise.all([txRef.get(), categoryRef.get()]);

  if (!txSnap.exists || txSnap.data()?.userId !== userId) {
    throw new Error(`Transaction ${transactionId} not found or access denied`);
  }
  await assertTransactionEditable(db, userId, txSnap.data()!);
  if (!categorySnap.exists || categorySnap.data()?.userId !== userId) {
    throw new Error(`Category ${categoryId} not found or access denied`);
  }

  const txData = txSnap.data()!;
  const categoryData = categorySnap.data()!;
  const now = Timestamp.now();
  const batch = db.batch();

  batch.update(txRef, {
    noReceiptCategoryId: categoryId,
    noReceiptCategoryTemplateId: categoryData.templateId ?? null,
    noReceiptCategoryMatchedBy: matchedBy,
    noReceiptCategoryConfidence: confidence ?? (matchedBy === "manual" ? 100 : null),
    isComplete: true,
    updatedAt: now,
    ...logActivity(activityEntry({
      type: "category_assigned",
      actor: actor ?? (matchedBy === "auto" ? "auto" : matchedBy === "suggestion" ? "suggestion" : "manual"),
      categoryName: (categoryData.name as string | undefined) ?? categoryId,
      confidence: confidence ?? null,
      summary: `Category "${categoryData.name ?? categoryId}" assigned`,
    }, now)),
  });

  const partnerId: string | undefined = txData.partnerId;
  const existingMatchedPartnerIds: string[] = categoryData.matchedPartnerIds || [];
  const partnerAdded =
    !!partnerId &&
    (matchedBy === "manual" || matchedBy === "auto") &&
    !existingMatchedPartnerIds.includes(partnerId);

  // Confirming the category the Transaction already has (the check mark on
  // an automatic one) re-assigns it as the User's own; it is not one more
  // Transaction in the category.
  const alreadyThisCategory = txData.noReceiptCategoryId === categoryId;
  const categoryUpdate: Data = {
    ...(alreadyThisCategory ? {} : { transactionCount: FieldValue.increment(1) }),
    updatedAt: now,
  };
  if (partnerAdded) {
    categoryUpdate.matchedPartnerIds = FieldValue.arrayUnion(partnerId);
  }
  const removals: Array<{ transactionId?: string }> = categoryData.manualRemovals || [];
  if (removals.some((r) => r.transactionId === transactionId)) {
    categoryUpdate.manualRemovals = removals.filter((r) => r.transactionId !== transactionId);
  }
  batch.update(categoryRef, categoryUpdate);
  if (!alreadyThisCategory) await leaveCategory(db, userId, batch, txData.noReceiptCategoryId, now);

  await batch.commit();

  if (partnerId && (matchedBy === "manual" || matchedBy === "suggestion")) {
    teach("partner category learning", async () => {
      await clearPartnerCategoryRemoval(db, userId, partnerId, categoryId, transactionId);
      await learnPartnerCategory(userId, partnerId, categoryId, transactionId);
    });
  }

  return {
    transactionId,
    categoryId,
    categoryName: categoryData.name,
    categoryTemplateId: categoryData.templateId ?? null,
    partnerAdded,
  };
}

// ============ Receipt Lost ============

async function ownTransaction(db: Db, userId: string, transactionId: unknown) {
  if (typeof transactionId !== "string" || !transactionId || transactionId.includes("/")) {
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
 * written here and nowhere else.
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

  const now = Timestamp.now();
  const batch = db.batch();
  const alreadyThisCategory = tx.data.noReceiptCategoryId === category.id;
  batch.update(tx.ref, {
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
  batch.update(category.ref, {
    ...(alreadyThisCategory ? {} : { transactionCount: FieldValue.increment(1) }),
    updatedAt: now,
  });
  if (!alreadyThisCategory) await leaveCategory(db, userId, batch, tx.data.noReceiptCategoryId, now);
  await batch.commit();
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
 * Lost entry, one log line, and the count. Nothing assigned is no change.
 *
 * What the removal teaches (skipped with `teach: false`, for a row that is
 * going away rather than being corrected): an automatic or suggested category
 * the User took off is recorded on the category as a manual removal, so
 * matching does not put it back; the Partner stores the removal and re-runs
 * its category learning; and category matching runs again for the Transaction.
 */
export async function removeNoReceiptCategoryFromTransaction(
  db: Db,
  userId: string,
  transactionId: string,
  actor: ActivityActor,
  options: { teach?: boolean } = {}
): Promise<RemovedNoReceiptCategory> {
  const tx = await ownTransaction(db, userId, transactionId);
  const categoryId: string | null = tx.data.noReceiptCategoryId ?? null;
  const hasFiles = Array.isArray(tx.data.fileIds) && tx.data.fileIds.length > 0;
  const said = {
    categoryId,
    matchedBy: (tx.data.noReceiptCategoryMatchedBy as string | undefined) ?? null,
    partnerId: (tx.data.partnerId as string | undefined) ?? null,
    partner: (tx.data.partner as string | undefined) ?? null,
    name: (tx.data.name as string | undefined) ?? "",
  };
  if (!categoryId) return { removed: false, ...said, isComplete: !!tx.data.isComplete };

  const shouldTeach = options.teach !== false;
  const wasRecommended = said.matchedBy === "auto" || said.matchedBy === "suggestion";
  const categoryRef = db.collection(CATEGORIES).doc(categoryId);
  const category = await categoryRef.get();
  const categoryName = (category.data()?.name as string | undefined) ?? categoryId;
  const now = Timestamp.now();
  const batch = db.batch();
  batch.update(tx.ref, {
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
    const record = shouldTeach && wasRecommended && !removals.some((r) => r.transactionId === transactionId);
    batch.update(categoryRef, {
      transactionCount: FieldValue.increment(-1),
      updatedAt: now,
      ...(record
        ? { manualRemovals: FieldValue.arrayUnion({ transactionId, removedAt: now, partner: said.partner, name: said.name }) }
        : {}),
    });
  }
  await batch.commit();

  if (shouldTeach) {
    const partnerId = said.partnerId;
    if (partnerId && (wasRecommended || said.matchedBy === "manual")) {
      teach("partner category learning", async () => {
        await storePartnerCategoryRemoval(db, userId, partnerId, categoryId, transactionId, tx.data);
        await learnPartnerCategory(userId, partnerId, categoryId, transactionId);
      });
    }
    teach("category re-matching", () => rematchTransaction(userId, transactionId));
  }
  return { removed: true, ...said, isComplete: hasFiles };
}

// ============ Automatic matching ============

/**
 * What automatic category matching stores. Every caller (the matching callable
 * and its chain, the Transaction and category triggers) hands each
 * Transaction's matches to `write` and ends with `flush`: suggestions on the
 * Transaction, and above the threshold the assignment itself with its log
 * line, the category's count and the Partner linked to the category.
 *
 * `categories` is the caller's loaded list; a linked Partner is added to it,
 * so the next Transaction in the same run sees the link.
 */
export function categoryMatchWriter(db: Db, categories: CategoryData[], via: string) {
  let batch = db.batch();
  let writes = 0;
  const counted = new Map<string, number>();
  const linked = new Map<string, Set<string>>();

  const flush = async (): Promise<void> => {
    for (const id of new Set([...counted.keys(), ...linked.keys()])) {
      const partners = linked.get(id);
      batch.update(db.collection(CATEGORIES).doc(id), {
        ...(counted.get(id) ? { transactionCount: FieldValue.increment(counted.get(id)!) } : {}),
        ...(partners?.size ? { matchedPartnerIds: FieldValue.arrayUnion(...partners) } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
      writes++;
    }
    counted.clear();
    linked.clear();
    if (writes > 0) await batch.commit();
    batch = db.batch();
    writes = 0;
  };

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
      const updates: Data = {
        categorySuggestions: matches.map((m) => ({
          categoryId: m.categoryId,
          templateId: m.templateId,
          confidence: m.confidence,
          source: m.source,
        })),
        updatedAt: FieldValue.serverTimestamp(),
      };
      const assigned = shouldAutoApplyCategory(top.confidence);
      if (assigned) {
        updates.noReceiptCategoryId = top.categoryId;
        updates.noReceiptCategoryTemplateId = top.templateId;
        updates.noReceiptCategoryConfidence = top.confidence;
        updates.noReceiptCategoryMatchedBy = "auto";
        updates.isComplete = true;
        if (before.noReceiptCategoryId !== top.categoryId) {
          counted.set(top.categoryId, (counted.get(top.categoryId) ?? 0) + 1);
          const previous = before.noReceiptCategoryId;
          if (typeof previous === "string" && previous) counted.set(previous, (counted.get(previous) ?? 0) - 1);
        }
        const partnerId = typeof before.partnerId === "string" && before.partnerId ? before.partnerId : null;
        const category = categories.find((c) => c.id === top.categoryId);
        if (partnerId && category && !category.matchedPartnerIds.includes(partnerId)) {
          linked.set(top.categoryId, (linked.get(top.categoryId) ?? new Set()).add(partnerId));
          category.matchedPartnerIds.push(partnerId);
        }
      }
      const logged = categoryMatchActivity(before, updates, categories, via);
      if (logged) updates.automationHistory = FieldValue.arrayUnion(logged);
      batch.update(ref, updates);
      if (++writes >= 400) await flush();
      return assigned ? "assigned" : "suggested";
    },
    flush,
  };
}

/**
 * Take an automatic category off Transactions a learned rule no longer covers.
 * The caller decides which; this writes the fields, the log line and the count.
 */
export async function unassignAutomaticCategory(
  db: Db,
  docs: FirebaseFirestore.QueryDocumentSnapshot[],
  summary: string
): Promise<number> {
  if (docs.length === 0) return 0;
  const counted = new Map<string, number>();
  let batch = db.batch();
  let writes = 0;
  for (const doc of docs) {
    const data = doc.data();
    const categoryId = data.noReceiptCategoryId;
    if (typeof categoryId !== "string" || !categoryId) continue;
    counted.set(categoryId, (counted.get(categoryId) ?? 0) + 1);
    batch.update(doc.ref, {
      noReceiptCategoryId: null,
      noReceiptCategoryTemplateId: null,
      noReceiptCategoryMatchedBy: null,
      noReceiptCategoryConfidence: null,
      isComplete: Array.isArray(data.fileIds) && data.fileIds.length > 0,
      updatedAt: FieldValue.serverTimestamp(),
      ...logActivity(activityEntry({
        type: "category_removed",
        actor: "auto",
        categoryName: (data.noReceiptCategoryTemplateId as string | undefined) ?? null,
        summary,
      })),
    });
    if (++writes >= 400) {
      await batch.commit();
      batch = db.batch();
      writes = 0;
    }
  }
  for (const [id, n] of counted) {
    batch.update(db.collection(CATEGORIES).doc(id), {
      transactionCount: FieldValue.increment(-n),
      updatedAt: FieldValue.serverTimestamp(),
    });
    writes++;
  }
  if (writes > 0) await batch.commit();
  return [...counted.values()].reduce((a, b) => a + b, 0);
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
